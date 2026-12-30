#!/usr/bin/env node
/**
 * M6 Motion-Capture & Timing Automation Pipeline (`scripts/m6-pipeline.mjs`)
 *
 * Subcommands:
 *   import    Batch-convert a directory of OpenCap (.mot/.sto + optional .trc) or .bvh files
 *             into `island-mocap-v1` JSON clips + consolidated Markdown report.
 *   verify    Audit bundled clips in `src/characters/mocap/` AND run an end-to-end smoke test
 *             against `tools/mocap/samples/` in an isolated temp folder.
 *   calibrate Run video-timing CSV validation/recalculation + M6 clip audit in one step.
 *
 * Examples:
 *   node scripts/m6-pipeline.mjs verify
 *   node scripts/m6-pipeline.mjs calibrate
 *   node scripts/m6-pipeline.mjs import --in ./raw_opencap --gender m --side right \
 *     --recorded-by "CC" --license "self-recorded, owned by the recorder" --consent self
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CONVERT_BIN = path.join(ROOT, 'tools/mocap/convert.mjs');
const CALIBRATE_BIN = path.join(ROOT, 'scripts/calibrate-timing.mjs');
const MOCAP_DIR = path.join(ROOT, 'src/characters/mocap');
const SAMPLES_DIR = path.join(ROOT, 'tools/mocap/samples');

const ZONES = ['FH_NET', 'BH_NET', 'FH_REAR', 'BH_REAR', 'FH_SIDE', 'BH_SIDE', 'CENTER'];

const KIND_PATTERNS = [
  { re: /(?:^|[_-])(jump[_-]?smash)(?:[_-]|$)/i, kind: 'jump_smash' },
  { re: /(?:^|[_-])(backhand|bh)(?:[_-]|$)/i, kind: 'backhand' },
  { re: /(?:^|[_-])(split[_-]?step|split)(?:[_-]|$)/i, kind: 'split_step' },
  { re: /(?:^|[_-])(footwork|fw)(?:[_-]|$)/i, kind: 'footwork' },
  { re: /(?:^|[_-])(smash)(?:[_-]|$)/i, kind: 'smash' },
  { re: /(?:^|[_-])(clear)(?:[_-]|$)/i, kind: 'clear' },
  { re: /(?:^|[_-])(drop)(?:[_-]|$)/i, kind: 'drop' },
  { re: /(?:^|[_-])(drive|forehand|fh)(?:[_-]|$)/i, kind: 'drive' },
  { re: /(?:^|[_-])(net)(?:[_-]|$)/i, kind: 'net' },
  { re: /(?:^|[_-])(lift|underhand)(?:[_-]|$)/i, kind: 'lift' },
  { re: /(?:^|[_-])(serve)(?:[_-]|$)/i, kind: 'serve' },
];

const HELP = `Usage: node scripts/m6-pipeline.mjs <import|verify|calibrate|apply> [options]

Subcommands:
  import      Batch-convert .mot/.sto/.bvh files in --in <dir> using tools/mocap/convert.mjs
              Options:
                --in <dir>             Input directory containing .mot/.sto/.bvh files (required)
                --out-dir <dir>        Output directory [src/characters/mocap]
                --gender m|f           Recorded athlete gender [m]
                --side right|left      Racket hand (left auto-mirrors to right) [right]
                --fps <n>              Target sample rate [60]
                --filter <Hz>          Butterworth low-pass cutoff [8]
                --heading <spec>       Optional heading override (e.g. net:+x)
                --recorded-by <name>   Recorder identifier [unknown]
                --license <text>       License string (required when writing to src/characters/mocap)
                --consent <text>       Consent note (e.g. self | "written, on file") [self]
                --report-out <file>    Markdown report output [docs/timing/m6-mocap-report.md]
                --dry-run              Preview detected mappings without writing files

  verify      Audit src/characters/mocap/*.json AND run a full synthetic pipeline smoke test
              against tools/mocap/samples/ in a temporary directory.

  calibrate   Run video-timing CSV recalc + calibration report + M6TimingParams.ts generation + M6 mocap library audit.
  apply       Regenerate src/characters/M6TimingParams.ts + calibration report from docs/timing/video-timing-data.csv.
`;

function parseFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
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

/** Infer mocap kind, optional footwork zone, and take index from filename */
function inferMetaFromFilename(filename) {
  const stem = path.basename(filename, path.extname(filename));
  const upper = stem.toUpperCase();

  let zone = null;
  for (const z of ZONES) {
    if (upper.includes(z) || upper.includes(z.replace('_', ''))) {
      zone = z;
      break;
    }
  }

  let kind = null;
  for (const p of KIND_PATTERNS) {
    if (p.re.test(stem)) {
      kind = p.kind;
      break;
    }
  }
  if (!kind && zone) kind = 'footwork';

  const takeMatch = stem.match(/(?:^|[_-])(\d{1,3})$/);
  const take = takeMatch ? takeMatch[1].padStart(2, '0') : '01';
  return { stem, kind, zone, take };
}

function runImport(flags) {
  const inDir = flags.in ? path.resolve(flags.in) : null;
  if (!inDir || !fs.existsSync(inDir)) {
    console.error('[m6:import] Missing or invalid --in <dir>. Run with --help for usage.');
    process.exit(1);
  }

  const outDir = path.resolve(flags['out-dir'] || MOCAP_DIR);
  const writingToGame = path.resolve(outDir) === path.resolve(MOCAP_DIR);
  const gender = flags.gender || 'm';
  const side = flags.side || 'right';
  const fps = String(flags.fps || '60');
  const filter = String(flags.filter || '8');
  const recordedBy = flags['recorded-by'] || 'unknown';
  const license = flags.license || '';
  const consent = flags.consent || 'self';
  const dryRun = Boolean(flags['dry-run']);
  const reportOut = flags['report-out']
    ? path.resolve(flags['report-out'])
    : path.join(ROOT, 'docs/timing/m6-mocap-report.md');

  if (writingToGame && !dryRun && !license) {
    console.error(
      '[m6:import] Refusing to bundle into src/characters/mocap/ without --license "..." (see src/characters/mocap/README.md).'
    );
    process.exit(1);
  }
  if (writingToGame && /synthetic/i.test(`${license} ${recordedBy} ${consent}`)) {
    console.error('[m6:import] Refusing to place synthetic test data inside src/characters/mocap/.');
    process.exit(1);
  }

  const entries = fs
    .readdirSync(inDir)
    .filter((f) => /\.(mot|sto|bvh)$/i.test(f))
    .sort();

  if (entries.length === 0) {
    console.log(`[m6:import] No .mot / .sto / .bvh files found in ${inDir}`);
    return;
  }

  if (!dryRun) fs.mkdirSync(outDir, { recursive: true });

  const results = [];
  for (const file of entries) {
    const fullIn = path.join(inDir, file);
    const meta = inferMetaFromFilename(file);
    if (!meta.kind) {
      results.push({ file, status: 'skipped', reason: 'could not infer --kind from filename' });
      continue;
    }

    const trcCandidate = path.join(inDir, `${meta.stem}.trc`);
    const hasTrc = fs.existsSync(trcCandidate);
    const safeRec = recordedBy.toLowerCase().replace(/[^a-z0-9]+/g, '_') || 'rec';
    const outName =
      meta.kind === 'footwork'
        ? `footwork_${meta.zone || 'CENTER'}_${safeRec}_${meta.take}.json`
        : `${meta.kind}_${safeRec}_${meta.take}.json`;
    const fullOut = path.join(outDir, outName);

    const cliArgs = [
      CONVERT_BIN,
      '--in',
      fullIn,
      '--kind',
      meta.kind,
      '--gender',
      gender,
      '--side',
      side,
      '--fps',
      fps,
      '--filter',
      filter,
      '--report',
      '--recorded-by',
      recordedBy,
      '--consent',
      consent,
    ];
    if (license) cliArgs.push('--license', license);
    if (hasTrc) cliArgs.push('--trc', trcCandidate);
    if (meta.kind === 'footwork') {
      cliArgs.push('--zone', meta.zone || 'CENTER', '--phase', 'go_return');
    }
    if (flags.heading) cliArgs.push('--heading', String(flags.heading));
    if (!dryRun) cliArgs.push('--out', fullOut);

    if (dryRun) {
      results.push({
        file,
        status: 'dry-run',
        kind: meta.kind,
        zone: meta.zone,
        trc: hasTrc,
        out: path.relative(ROOT, fullOut),
      });
      continue;
    }

    try {
      const stdout = execFileSync(process.execPath, cliArgs, {
        cwd: ROOT,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      results.push({
        file,
        status: 'ok',
        kind: meta.kind,
        zone: meta.zone,
        trc: hasTrc,
        out: path.relative(ROOT, fullOut),
        report: stdout.trim(),
      });
    } catch (err) {
      results.push({
        file,
        status: 'error',
        kind: meta.kind,
        reason: (err.stderr || err.message || String(err)).toString().trim().split('\n')[0],
      });
    }
  }

  // Print concise summary & write Markdown report
  const okCount = results.filter((r) => r.status === 'ok').length;
  const errCount = results.filter((r) => r.status === 'error').length;
  console.log(`[m6:import] Processed ${entries.length} file(s): ${okCount} ok, ${errCount} error, ${entries.length - okCount - errCount} skipped/dry-run.`);
  for (const r of results) {
    console.log(`  - ${r.file} -> ${r.status}${r.out ? ` (${r.out})` : ''}${r.reason ? `: ${r.reason}` : ''}`);
  }

  if (!dryRun && reportOut) {
    const md = [
      '# M6 Batch Mocap Import Report',
      '',
      `- **Input Dir**: \`${inDir}\``,
      `- **Output Dir**: \`${outDir}\``,
      `- **Summary**: ${okCount}/${entries.length} converted (${errCount} errors)`,
      '',
      '| Input File | Kind | Zone | TRC | Status | Output |',
      '|---|---|---|---|---|---|',
      ...results.map(
        (r) =>
          `| \`${r.file}\` | \`${r.kind ?? '—'}\` | \`${r.zone ?? '—'}\` | ${r.trc ? 'yes' : 'no'} | ${r.status} | \`${r.out ?? r.reason ?? '—'}\` |`
      ),
      '',
      ...results
        .filter((r) => r.report)
        .flatMap((r) => [`## ${r.file} (\`${r.out}\`)`, '', '```text', r.report, '```', '']),
    ].join('\n');
    fs.mkdirSync(path.dirname(reportOut), { recursive: true });
    fs.writeFileSync(reportOut, md, 'utf8');
    console.log(`[m6:import] Wrote batch report to ${path.relative(ROOT, reportOut)}`);
  }

  if (errCount > 0) process.exit(1);
}

function auditBundledClips() {
  const issues = [];
  if (!fs.existsSync(MOCAP_DIR)) {
    return { count: 0, clips: [], issues: [] };
  }
  const files = fs
    .readdirSync(MOCAP_DIR)
    .filter((f) => f.endsWith('.json'))
    .sort();

  const clips = [];
  for (const f of files) {
    const full = path.join(MOCAP_DIR, f);
    try {
      const data = JSON.parse(fs.readFileSync(full, 'utf8'));
      if (data.format !== 'island-mocap-v1') {
        issues.push(`${f}: invalid format "${data.format}" (expected "island-mocap-v1")`);
      }
      const lic = data.source?.license || '';
      const consent = data.source?.consent || '';
      if (!lic) issues.push(`${f}: missing source.license`);
      if (!consent) issues.push(`${f}: missing source.consent`);
      if (/synthetic/i.test(`${f} ${lic} ${data.source?.tool || ''}`)) {
        issues.push(`${f}: synthetic test clip must NOT be bundled in src/characters/mocap/`);
      }
      const frames = Number(data.frames || 0);
      if (frames < 5) issues.push(`${f}: too few frames (${frames})`);
      if (typeof data.contactIndex === 'number' && (data.contactIndex < 0 || data.contactIndex >= frames)) {
        issues.push(`${f}: contactIndex ${data.contactIndex} out of bounds [0, ${frames - 1}]`);
      }
      clips.push({ file: f, kind: data.kind, gender: data.gender, frames, license: lic });
    } catch (err) {
      issues.push(`${f}: failed to parse JSON (${err.message})`);
    }
  }
  return { count: files.length, clips, issues };
}

function runVerify() {
  console.log('=== 1. Auditing bundled M6 clips in src/characters/mocap/ ===');
  const audit = auditBundledClips();
  console.log(`Bundled clips: ${audit.count} (empty folder is valid: procedural curves remain active)`);
  for (const c of audit.clips) {
    console.log(`  - ${c.file} [${c.kind}, gender=${c.gender}, frames=${c.frames}, license="${c.license}"]`);
  }
  if (audit.issues.length > 0) {
    console.error('[m6:verify] Bundled clip audit FAILED:');
    audit.issues.forEach((i) => console.error(`  ! ${i}`));
    process.exit(1);
  }
  console.log('[m6:verify] Bundled clip audit PASS');

  console.log('\n=== 2. Running end-to-end M6 batch converter smoke test on tools/mocap/samples/ ===');
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'island-m6-verify-'));
  const tmpReport = path.join(tmpOut, 'smoke-report.md');
  try {
    runImport({
      in: SAMPLES_DIR,
      'out-dir': tmpOut,
      gender: 'm',
      side: 'right',
      'recorded-by': 'smoke',
      license: 'synthetic test data (CC0)',
      consent: 'n/a (synthetic)',
      'report-out': tmpReport,
    });
    const produced = fs.readdirSync(tmpOut).filter((f) => f.endsWith('.json'));
    if (produced.length < 3) {
      throw new Error(`Expected >= 3 converted sample clips, got ${produced.length}`);
    }
    for (const f of produced) {
      const parsed = JSON.parse(fs.readFileSync(path.join(tmpOut, f), 'utf8'));
      if (parsed.format !== 'island-mocap-v1') {
        throw new Error(`Smoke clip ${f} has invalid format ${parsed.format}`);
      }
    }
    console.log(`[m6:verify] Smoke test PASS (${produced.length} sample clips converted & validated in temp dir)`);
  } finally {
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }
}

function runCalibrate() {
  console.log('=== 1. Video Timing CSV Calibration & App Parameter Export ===');
  execFileSync(
    process.execPath,
    [
      CALIBRATE_BIN,
      '--recalc',
      '--write-report',
      path.join(ROOT, 'docs/timing/calibration-report.md'),
      '--write-params',
      path.join(ROOT, 'src/characters/M6TimingParams.ts'),
    ],
    { cwd: ROOT, stdio: 'inherit' }
  );
  console.log('=== 2. M6 Bundled Clip Audit ===');
  const audit = auditBundledClips();
  console.log(`Bundled clips in src/characters/mocap/: ${audit.count}, issues: ${audit.issues.length}`);
  if (audit.issues.length > 0) {
    audit.issues.forEach((i) => console.error(`  ! ${i}`));
    process.exit(1);
  }
}

function runApply() {
  execFileSync(
    process.execPath,
    [
      CALIBRATE_BIN,
      '--recalc',
      '--write-report',
      path.join(ROOT, 'docs/timing/calibration-report.md'),
      '--write-params',
      path.join(ROOT, 'src/characters/M6TimingParams.ts'),
    ],
    { cwd: ROOT, stdio: 'inherit' }
  );
}

function main() {
  const [, , cmd, ...rest] = process.argv;
  if (!cmd || cmd === '--help' || cmd === '-h') {
    console.log(HELP);
    process.exit(0);
  }
  const flags = parseFlags(rest);
  if (cmd === 'import') runImport(flags);
  else if (cmd === 'verify') runVerify();
  else if (cmd === 'calibrate') runCalibrate();
  else if (cmd === 'apply') runApply();
  else {
    console.error(`[m6-pipeline] Unknown subcommand "${cmd}".`);
    console.log(HELP);
    process.exit(1);
  }
}

main();
