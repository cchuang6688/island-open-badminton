#!/usr/bin/env node
/**
 * Zero-Human / Zero-LLM M6 End-to-End Automation Orchestrator (`scripts/m6-auto.mjs`)
 *
 * 5-Stage Pipeline:
 *   Stage 1: Scan `raw_videos/` (and optional `raw_opencap/` or ephemeral `--yt-dlp` queue)
 *   Stage 2: Run deterministic CV+Audio extractor (`tools/m6-auto/extract_timing.py`)
 *   Stage 3: Enforce deterministic QC gate (`tools/m6-auto/qc_filter.py`) into master CSV
 *   Stage 2/3 also emit footwork kinematics rows (footwork_kinematics.py) into
 *            docs/timing/footwork-kinematics-data.csv through their own QC gate
 *   Stage 4: Transactional calibration + regression suite (auto-rollback on ANY failure):
 *              1) npm run m6:apply
 *                 + node scripts/calibrate-footwork.mjs (only when that script exists)
 *              2) npm run m6:verify
 *              3) node tools/motion/check-stroke-curves.mjs
 *                 + node tools/motion/check-footwork.mjs (fails only if fewer checks pass than
 *                   before this run, since the baseline is not all-pass)
 *              4) npm run build
 *   Stage 5: Conditional auto-commit / push / Cloud Run deploy when materiality gate is met
 *            (max param delta >= 3 ms OR >= 5 new measured samples)
 *
 * Examples:
 *   npm run m6:auto
 *   node scripts/m6-auto.mjs --in-csv ./batch_raw.csv
 *   node scripts/m6-auto.mjs --commit --push --min-delta-ms 3 --min-new-samples 5
 *   node scripts/m6-auto.mjs --yt-dlp --max-videos 1 --commit --push --deploy
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const CSV_PATH = path.join(ROOT, 'docs/timing/video-timing-data.csv');
const REPORT_PATH = path.join(ROOT, 'docs/timing/calibration-report.md');
const PARAMS_PATH = path.join(ROOT, 'src/characters/M6TimingParams.ts');
const SOURCES_MD = path.join(ROOT, 'docs/timing/match-sources.md');
const STATE_PATH = path.join(ROOT, 'docs/timing/.m6-auto-state.json');
const FOOTWORK_CSV = path.join(ROOT, 'docs/timing/footwork-kinematics-data.csv');
const FOOTWORK_PARAMS = path.join(ROOT, 'src/characters/M6FootworkParams.ts');
const FOOTWORK_REPORT = path.join(ROOT, 'docs/timing/footwork-calibration-report.md');
const CALIBRATE_FOOTWORK = path.join(ROOT, 'scripts/calibrate-footwork.mjs');
const CHECK_FOOTWORK = path.join(ROOT, 'tools/motion/check-footwork.mjs');

const RAW_VIDEOS_DIR = path.join(ROOT, 'raw_videos');
const RAW_OPENCAP_DIR = path.join(ROOT, 'raw_opencap');
const EXTRACT_PY = path.join(ROOT, 'tools/m6-auto/extract_timing.py');
const QC_PY = path.join(ROOT, 'tools/m6-auto/qc_filter.py');
const BROWSER_CAP = path.join(ROOT, 'tools/m6-auto/browser_capture.mjs');
const VENV_PY = path.join(ROOT, 'tools/m6-auto/.venv/bin/python');

const TRACKED_SNAPSHOT_FILES = [CSV_PATH, REPORT_PATH, PARAMS_PATH, FOOTWORK_CSV, FOOTWORK_PARAMS, FOOTWORK_REPORT];

const HELP = `Usage: node scripts/m6-auto.mjs [options]

Options:
  --videos-dir <dir>       Directory of local videos to process [raw_videos]
  --opencap-dir <dir>      Directory of local OpenCap .mot/.bvh files [raw_opencap]
  --in-csv <file>          Optional pre-extracted candidate CSV/JSON to run through Stage 3 QC
  --browser                Zero-LLM Chrome CDP mode: read docs/timing/match-sources.md, open
                           YouTube in local Chrome, capture frames, run CV+QC+calibration
  --start-sec <n>          Browser mode start timestamp in seconds [600]
  --duration-sec <n>       Browser mode capture window duration in seconds [12]
  --keep-frames            Keep browser-captured frames under data/video-frames/ for re-analysis
  --headful                Show Chrome window during --browser capture
  --yt-dlp                 Ephemerally fetch unprocessed URLs from docs/timing/match-sources.md,
                           extract timings, and immediately rm -f the video file
  --source-b-only          Only run Source B (match-sources.md yt-dlp queue), skip raw_videos/
  --list-queue             Print Source B match-sources.md queue status (pending/done) and exit
  --section <range>        Optional yt-dlp --download-sections slice (e.g. "*08:00-18:00")
  --cookies-from-browser <b> Optional yt-dlp browser cookies (e.g. chrome, safari)
  --max-videos <n>         Max new videos to process per run [3]
  --max-seconds <n>        Optional max seconds per video for quick scans
  --python <bin>           Python interpreter [auto: tools/m6-auto/.venv/bin/python or python3]
  --license <text>         License string when importing from raw_opencap/
  --recorded-by <name>     Recorder name for raw_opencap/ [auto]
  --force                  Re-process videos already recorded in .m6-auto-state.json
  --min-delta-ms <n>       Materiality threshold: max parameter delta in ms [3]
  --min-new-samples <n>    Materiality threshold: minimum newly added measured rows [5]
  --commit                 Auto-commit when Stage 4 passes and materiality threshold is met
  --push                   Push commit to origin/main (implies --commit)
  --deploy                 Run gcloud run deploy after push (implies --push)
  --force-commit           Bypass materiality threshold check when --commit is set
  --dry-run                Run extraction/QC in dry-run without committing or mutating master files
  -h, --help               Show this help
`;

function parseFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') {
      flags.help = true;
      continue;
    }
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith('--')) {
      flags[key] = true;
    } else {
      flags[key] = next;
      i++;
    }
  }
  return flags;
}

function resolvePython(flagVal) {
  if (flagVal) return String(flagVal);
  if (fs.existsSync(VENV_PY)) return VENV_PY;
  return 'python3';
}

function loadState() {
  if (!fs.existsSync(STATE_PATH)) return { processedVideos: {}, processedUrls: {} };
  try {
    return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
  } catch {
    return { processedVideos: {}, processedUrls: {} };
  }
}

function saveState(state) {
  fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true });
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2) + '\n', 'utf8');
}

function parseParamsSnapshot(tsPath) {
  if (!fs.existsSync(tsPath)) return { measuredRows: 0, calibratedMs: {} };
  const src = fs.readFileSync(tsPath, 'utf8');
  const mRows = src.match(/"measuredRows":\s*(\d+)/);
  const measuredRows = mRows ? Number(mRows[1]) : 0;
  const calibratedMs = {};
  const re = /"([a-zA-Z0-9_]+)":\s*\{[\s\S]*?"calibratedMs":\s*(\d+)/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    calibratedMs[m[1]] = Number(m[2]);
  }
  return { measuredRows, calibratedMs };
}

function computeMateriality(before, after) {
  const addedMeasuredRows = after.measuredRows - before.measuredRows;
  let maxParamDeltaMs = 0;
  const deltas = {};
  const keys = new Set([...Object.keys(before.calibratedMs), ...Object.keys(after.calibratedMs)]);
  for (const k of keys) {
    const a = before.calibratedMs[k] ?? 0;
    const b = after.calibratedMs[k] ?? 0;
    const d = Math.abs(b - a);
    deltas[k] = b - a;
    if (d > maxParamDeltaMs) maxParamDeltaMs = d;
  }
  return { addedMeasuredRows, maxParamDeltaMs, deltas };
}

function captureRollbackSnapshot() {
  const snap = new Map();
  for (const p of TRACKED_SNAPSHOT_FILES) {
    snap.set(p, fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null);
  }
  return snap;
}

function restoreRollbackSnapshot(snap) {
  for (const [p, content] of snap.entries()) {
    if (content === null) {
      if (fs.existsSync(p)) fs.unlinkSync(p);
    } else {
      fs.writeFileSync(p, content, 'utf8');
    }
  }
  console.error('[m6-auto] ROLLBACK complete: restored timing + footwork CSVs, reports and params files.');
}

/** Run tools/motion/check-footwork.mjs and parse its "N/M checks pass" line (it exits 1 if any check fails). */
function runFootworkCheck(label) {
  if (!fs.existsSync(CHECK_FOOTWORK)) return null;
  console.log(`\n[m6-auto] >>> ${label}: node ${path.relative(ROOT, CHECK_FOOTWORK)}`);
  let out = '';
  try {
    out = execFileSync(process.execPath, [CHECK_FOOTWORK], { cwd: ROOT, encoding: 'utf8' });
  } catch (err) {
    out = String(err.stdout || '');
  }
  const m = out.match(/(\d+)\/(\d+) checks pass/);
  const fails = out.split('\n').filter((l) => l.startsWith('FAIL'));
  for (const l of fails) console.log(`[m6-auto]   ${l}`);
  if (!m) throw new Error('check-footwork.mjs did not report "N/M checks pass"');
  const res = { pass: Number(m[1]), total: Number(m[2]) };
  console.log(`[m6-auto]   -> footwork checks ${res.pass}/${res.total}`);
  return res;
}

function runCmd(bin, args, label) {
  console.log(`\n[m6-auto] >>> ${label}: ${bin} ${args.join(' ')}`);
  execFileSync(bin, args, { cwd: ROOT, stdio: 'inherit' });
}

function parsePlayersFromTitle(title) {
  const clean = (s) =>
    s
      .replace(/\|.*$/, '')
      .replace(/\([^)]*\)/g, '')
      .replace(/\[[^\]]*\]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  const parts = String(title || '').split(/\bvs\.?\s+/i);
  if (parts.length >= 2) {
    return {
      nearPlayer: clean(parts[0]) || 'Near Player',
      farPlayer: clean(parts[1]) || 'Far Player',
    };
  }
  return { nearPlayer: 'Near Player', farPlayer: 'Far Player' };
}

function parseMatchSourcesUrls() {
  if (!fs.existsSync(SOURCES_MD)) return [];
  const txt = fs.readFileSync(SOURCES_MD, 'utf8');
  const lines = txt.split('\n');
  const entries = [];
  let curGender = 'M';
  let lastTitle = '';
  for (const line of lines) {
    if (/Women's Singles/i.test(line)) curGender = 'W';
    else if (/Men's Singles/i.test(line)) curGender = 'M';
    const tm = line.match(/Title:\s*`([^`]+)`/);
    if (tm) lastTitle = tm[1];
    const um = line.match(/URL:\s*(https:\/\/www\.youtube\.com\/watch\?v=[\w-]+)/);
    if (um) {
      const title = lastTitle || um[1];
      const { nearPlayer, farPlayer } = parsePlayersFromTitle(title);
      entries.push({ url: um[1], title, gender: curGender, nearPlayer, farPlayer });
      lastTitle = '';
    }
  }
  return entries;
}

function ensureCommandExists(bin, installHint) {
  try {
    execFileSync('which', [bin], { stdio: 'ignore' });
  } catch {
    throw new Error(`Required CLI "${bin}" not found on PATH. ${installHint}`);
  }
}

function main() {
  const flags = parseFlags(process.argv.slice(2));
  if (flags.help) {
    console.log(HELP);
    process.exit(0);
  }

  const pyBin = resolvePython(flags.python);
  const videosDir = path.resolve(flags['videos-dir'] || RAW_VIDEOS_DIR);
  const opencapDir = path.resolve(flags['opencap-dir'] || RAW_OPENCAP_DIR);
  const maxVideos = Number(flags['max-videos'] || 3);
  const minDeltaMs = Number(flags['min-delta-ms'] ?? 3);
  const minNewSamples = Number(flags['min-new-samples'] ?? 5);
  const dryRun = Boolean(flags['dry-run']);
  const force = Boolean(flags.force);
  const wantDeploy = Boolean(flags.deploy);
  const wantPush = Boolean(flags.push || wantDeploy);
  const wantCommit = Boolean(flags.commit || wantPush);

  const state = loadState();
  if (flags['list-queue']) {
    const queue = parseMatchSourcesUrls();
    console.log(`Source B Queue (${path.relative(ROOT, SOURCES_MD)}): ${queue.length} matches`);
    for (const [idx, item] of queue.entries()) {
      const doneAt = state.processedUrls[item.url];
      const status = doneAt ? `DONE (${doneAt})` : 'PENDING';
      console.log(`  ${String(idx + 1).padStart(2, ' ')}. [${item.gender}] [${status}] ${item.nearPlayer} vs ${item.farPlayer} -> ${item.url}`);
    }
    process.exit(0);
  }

  const beforeParams = parseParamsSnapshot(PARAMS_PATH);
  const snapshot = captureRollbackSnapshot();
  const footworkBaseline = runFootworkCheck('Stage 0: footwork check baseline');

  let stage123Accepted = 0;
  let footworkAccepted = 0;

  try {
    // -----------------------------------------------------------------------
    // Stage 1-3A: Optional pre-extracted candidate CSV/JSON -> Stage 3 QC
    // -----------------------------------------------------------------------
    if (flags['in-csv']) {
      const inCsv = path.resolve(String(flags['in-csv']));
      const qcArgs = [QC_PY, '--in', inCsv, '--csv', CSV_PATH, '--json'];
      if (!dryRun) qcArgs.push('--write');
      else qcArgs.push('--dry-run');
      const out = execFileSync(pyBin, qcArgs, { cwd: ROOT, encoding: 'utf8' });
      const res = JSON.parse(out);
      stage123Accepted += res.accepted || 0;
      console.log(
        `[m6-auto] Stage 3 QC (${path.basename(inCsv)}): candidates=${res.candidates}, accepted=${res.accepted}, duplicates=${res.duplicates}, rejected=${res.rejected}`
      );
    }

    // -----------------------------------------------------------------------
    // Stage 1-3B: Local `raw_videos/` scan -> extract_timing.py + QC
    // -----------------------------------------------------------------------
    if (!flags['source-b-only'] && fs.existsSync(videosDir)) {
      const videoFiles = fs
        .readdirSync(videosDir)
        .filter((f) => /\.(mp4|mkv|webm|mov)$/i.test(f))
        .sort();
      let processedCount = 0;
      for (const file of videoFiles) {
        if (processedCount >= maxVideos) break;
        const fullPath = path.join(videosDir, file);
        const st = fs.statSync(fullPath);
        const sig = `${st.size}:${Math.floor(st.mtimeMs)}`;
        if (!force && state.processedVideos[file] === sig) {
          console.log(`[m6-auto] Skipping already-processed video: ${file}`);
          continue;
        }
        const gender = /(?:^|[_-])(ws|women|female|f)(?:[_-]|$)/i.test(file) ? 'W' : 'M';
        const exArgs = [
          EXTRACT_PY,
          '--video',
          fullPath,
          '--title',
          path.basename(file, path.extname(file)),
          '--channel',
          'local',
          '--url',
          `local://${file}`,
          '--gender',
          gender,
          '--merge-csv',
          CSV_PATH,
          '--footwork-csv',
          FOOTWORK_CSV,
          '--json',
        ];
        if (flags['max-seconds']) exArgs.push('--max-seconds', String(flags['max-seconds']));
        if (!dryRun) exArgs.push('--write');
        console.log(`[m6-auto] Stage 2+3 extracting: ${file} (python=${pyBin})`);
        const out = execFileSync(pyBin, exArgs, { cwd: ROOT, encoding: 'utf8' });
        const res = JSON.parse(out);
        stage123Accepted += res.accepted || 0;
        footworkAccepted += res.footwork?.accepted || 0;
        console.log(
          `[m6-auto]   -> accepted=${res.accepted}, duplicates=${res.duplicates}, rejected=${res.rejected}; ` +
            `footwork accepted=${res.footwork?.accepted ?? 0} (${res.footwork?.view_quality ?? 'n/a'})`
        );
        if (!dryRun) state.processedVideos[file] = sig;
        processedCount++;
      }
    }

    // -----------------------------------------------------------------------
    // Stage 1-3B2: Source B Browser CDP mode (Zero-yt-dlp, Zero-LLM)
    //   docs/timing/match-sources.md -> Chrome CDP -> extract_timing.py -> QC
    // -----------------------------------------------------------------------
    if (flags.browser) {
      const queue = parseMatchSourcesUrls();
      const startSec = Number(flags['start-sec'] || 600);
      const durationSec = Number(flags['duration-sec'] || 12);
      const keepFrames = Boolean(flags['keep-frames']);
      let captured = 0;
      for (const item of queue) {
        if (captured >= maxVideos) break;
        if (!force && state.processedUrls[item.url]) continue;
        const vidId = (item.url.match(/v=([\w-]+)/) || [, `vid_${captured}`])[1];
        const frameDir = keepFrames
          ? path.join(ROOT, 'data/video-frames', `browser-${vidId}-${Date.now()}`)
          : fs.mkdtempSync(path.join(os.tmpdir(), 'island-m6-browser-'));
        try {
          console.log(`[m6-auto] Source B (Browser CDP): [${item.gender}] ${item.nearPlayer} vs ${item.farPlayer} (${item.url})`);
          const capArgs = [
            BROWSER_CAP,
            '--url', item.url,
            '--out-dir', frameDir,
            '--title', item.title,
            '--channel', 'BWF TV',
            '--near-player', item.nearPlayer,
            '--far-player', item.farPlayer,
            '--gender', item.gender,
            '--start-sec', String(startSec),
            '--duration-sec', String(durationSec),
          ];
          if (flags.headful) capArgs.push('--headful');
          const capOut = execFileSync(process.execPath, capArgs, { cwd: ROOT, encoding: 'utf8' });
          const capRes = JSON.parse(capOut.trim());
          console.log(`[m6-auto]   -> Captured ${capRes.frames} frames @ ${capRes.fps} fps -> running deterministic CV+QC...`);

          const exArgs = [
            EXTRACT_PY,
            '--frames-manifest', capRes.manifest,
            '--merge-csv', CSV_PATH,
            '--footwork-csv', FOOTWORK_CSV,
            '--json',
          ];
          if (!dryRun) exArgs.push('--write');
          const out = execFileSync(pyBin, exArgs, { cwd: ROOT, encoding: 'utf8' });
          const res = JSON.parse(out);
          stage123Accepted += res.accepted || 0;
          footworkAccepted += res.footwork?.accepted || 0;
          console.log(
            `[m6-auto]   -> CV+QC accepted=${res.accepted}, duplicates=${res.duplicates}, rejected=${res.rejected}; ` +
              `footwork accepted=${res.footwork?.accepted ?? 0}`
          );
          if (!dryRun) state.processedUrls[item.url] = new Date().toISOString();
          captured++;
        } catch (videoErr) {
          console.error(`[m6-auto]   ! Skipped ${item.url} due to capture/extract error: ${videoErr.message || videoErr}`);
        } finally {
          if (!keepFrames) fs.rmSync(frameDir, { recursive: true, force: true });
        }
      }
      if (captured === 0) {
        console.log('[m6-auto] Source B (Browser CDP): no pending URLs remaining (use --force to re-scan).');
      }
    }

    // -----------------------------------------------------------------------
    // Stage 1-3C: Source B ephemeral `--yt-dlp` queue (extract then rm -rf)
    // -----------------------------------------------------------------------
    if (flags['yt-dlp'] || (flags['source-b-only'] && !flags.browser)) {
      ensureCommandExists('yt-dlp', 'Install on macOS via: brew install yt-dlp');
      const queue = parseMatchSourcesUrls();
      let fetched = 0;
      for (const item of queue) {
        if (fetched >= maxVideos) break;
        if (!force && state.processedUrls[item.url]) continue;
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'island-m6-yt-'));
        const tmpMp4 = path.join(tmpDir, 'match.mp4');
        try {
          console.log(`[m6-auto] Source B ephemeral fetch: [${item.gender}] ${item.nearPlayer} vs ${item.farPlayer} (${item.url})`);
          const ytArgs = [
            '-f',
            'bestvideo[height<=720][ext=mp4]+bestaudio[ext=m4a]/best[height<=720][ext=mp4]/best',
            '--no-playlist',
            '--merge-output-format',
            'mp4',
            '-o',
            tmpMp4,
          ];
          if (flags.section) {
            ytArgs.push('--download-sections', String(flags.section), '--force-keyframes-at-cuts');
          }
          if (flags['cookies-from-browser']) {
            ytArgs.push('--cookies-from-browser', String(flags['cookies-from-browser']));
          }
          ytArgs.push(item.url);
          execFileSync('yt-dlp', ytArgs, { cwd: ROOT, stdio: 'inherit' });
          const exArgs = [
            EXTRACT_PY,
            '--video',
            tmpMp4,
            '--title',
            item.title,
            '--channel',
            'BWF TV',
            '--url',
            item.url,
            '--near-player',
            item.nearPlayer,
            '--far-player',
            item.farPlayer,
            '--gender',
            item.gender,
            '--merge-csv',
            CSV_PATH,
            '--footwork-csv',
            FOOTWORK_CSV,
            '--json',
          ];
          if (flags['max-seconds']) exArgs.push('--max-seconds', String(flags['max-seconds']));
          if (!dryRun) exArgs.push('--write');
          const out = execFileSync(pyBin, exArgs, { cwd: ROOT, encoding: 'utf8' });
          const res = JSON.parse(out);
          stage123Accepted += res.accepted || 0;
          footworkAccepted += res.footwork?.accepted || 0;
          console.log(
            `[m6-auto]   -> Source B accepted=${res.accepted}, duplicates=${res.duplicates}, rejected=${res.rejected}; ` +
              `footwork accepted=${res.footwork?.accepted ?? 0}`
          );
          if (!dryRun) state.processedUrls[item.url] = new Date().toISOString();
          fetched++;
        } finally {
          // Strict compliance: never retain downloaded YouTube video files
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      }
      if (fetched === 0) {
        console.log('[m6-auto] Source B queue: no pending URLs remaining (use --force to re-scan).');
      }
    }

    // -----------------------------------------------------------------------
    // Stage 1-3D: Optional `raw_opencap/` batch import
    // -----------------------------------------------------------------------
    if (fs.existsSync(opencapDir)) {
      const mocapFiles = fs.readdirSync(opencapDir).filter((f) => /\.(mot|sto|bvh)$/i.test(f));
      if (mocapFiles.length > 0 && flags.license) {
        const impArgs = [
          path.join(ROOT, 'scripts/m6-pipeline.mjs'),
          'import',
          '--in',
          opencapDir,
          '--recorded-by',
          String(flags['recorded-by'] || 'auto'),
          '--license',
          String(flags.license),
        ];
        if (dryRun) impArgs.push('--dry-run');
        runCmd(process.execPath, impArgs, 'Stage 1D: Batch OpenCap import');
      }
    }

    // -----------------------------------------------------------------------
    // Stage 4: Transactional Calibration + Regression Gate (4 mandatory checks)
    // -----------------------------------------------------------------------
    if (!dryRun) {
      runCmd('npm', ['run', 'm6:apply'], 'Stage 4.1: Apply M6 CSV -> M6TimingParams.ts');
      if (fs.existsSync(CALIBRATE_FOOTWORK)) {
        runCmd(
          process.execPath,
          [
            CALIBRATE_FOOTWORK,
            '--write-params',
            path.relative(ROOT, FOOTWORK_PARAMS),
            '--write-report',
            path.relative(ROOT, FOOTWORK_REPORT),
          ],
          'Stage 4.1b: Calibrate footwork CSV -> M6FootworkParams.ts'
        );
      } else {
        console.log('[m6-auto] Stage 4.1b skipped: scripts/calibrate-footwork.mjs not present on this branch.');
      }
    }
    runCmd('npm', ['run', 'm6:verify'], 'Stage 4.2: Verify M6 mocap clips & smoke test');
    runCmd(process.execPath, [path.join(ROOT, 'tools/motion/check-stroke-curves.mjs')], 'Stage 4.3: M1/M2 stroke curve regression check');
    const footworkAfter = runFootworkCheck('Stage 4.3b: footwork check (no regression vs baseline)');
    if (footworkBaseline && footworkAfter && footworkAfter.pass < footworkBaseline.pass) {
      throw new Error(
        `footwork check regressed: ${footworkAfter.pass}/${footworkAfter.total} pass (baseline ${footworkBaseline.pass}/${footworkBaseline.total})`
      );
    }
    runCmd('npm', ['run', 'build'], 'Stage 4.4: TypeScript + Vite production build');

    if (!dryRun) saveState(state);
  } catch (err) {
    console.error(`\n[m6-auto] ERROR: ${err.message || err}`);
    if (!dryRun) restoreRollbackSnapshot(snapshot);
    process.exit(1);
  }

  // -------------------------------------------------------------------------
  // Stage 5: Materiality Check + Conditional Commit / Push / Deploy
  // -------------------------------------------------------------------------
  const afterParams = parseParamsSnapshot(PARAMS_PATH);
  const mat = computeMateriality(beforeParams, afterParams);
  const isMaterial =
    mat.maxParamDeltaMs >= minDeltaMs || mat.addedMeasuredRows >= minNewSamples || footworkAccepted >= minNewSamples;

  console.log('\n=== M6 Auto Summary ===');
  console.log(`- New QC-accepted rows this run : ${stage123Accepted}`);
  console.log(`- New footwork rows this run    : ${footworkAccepted}`);
  console.log(`- Measured rows (before -> after): ${beforeParams.measuredRows} -> ${afterParams.measuredRows} (Δ${mat.addedMeasuredRows})`);
  console.log(`- Max parameter delta            : ${mat.maxParamDeltaMs} ms (threshold >= ${minDeltaMs} ms or >= ${minNewSamples} new samples)`);
  console.log(`- Material change                : ${isMaterial ? 'YES' : 'NO'}`);

  if (wantCommit && !dryRun) {
    if (!isMaterial && !flags['force-commit']) {
      console.log('[m6-auto] Stage 5 skipped commit: below materiality threshold (use --force-commit to override).');
      return;
    }
    const stageTargets = [
      'docs/timing/video-timing-data.csv',
      'docs/timing/calibration-report.md',
      'src/characters/M6TimingParams.ts',
      ...[FOOTWORK_CSV, FOOTWORK_PARAMS, FOOTWORK_REPORT].filter((p) => fs.existsSync(p)).map((p) => path.relative(ROOT, p)),
    ];
    runCmd('git', ['add', ...stageTargets], 'Stage 5.1: git add');
    const msg = `chore(m6): auto-calibrate timing parameters (+${mat.addedMeasuredRows} samples, max delta ${mat.maxParamDeltaMs}ms)`;
    runCmd('git', ['commit', '-m', msg], 'Stage 5.2: git commit');
    if (wantPush) {
      runCmd('git', ['push', 'origin', 'main'], 'Stage 5.3: git push');
    }
    if (wantDeploy) {
      runCmd(
        'gcloud',
        ['run', 'deploy', 'island-open-badminton', '--source', '.', '--region', 'asia-east1', '--quiet'],
        'Stage 5.4: Cloud Run deploy'
      );
    }
  }
}

main();
