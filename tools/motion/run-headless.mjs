#!/usr/bin/env node
// Headless motion measurement for ISLAND OPEN (motion-model-plan M7, acceptance criteria section 8).
//
// Node 22+, no npm dependencies: launches Chrome headless with --remote-debugging-port and speaks the
// Chrome DevTools Protocol over Node's built-in WebSocket. See tools/motion/README.md.
//
//   node tools/motion/run-headless.mjs --chrome /path/to/chrome --url file:///abs/path/dist/index.html \
//        --seconds 120 --mode MS [--compare file:///abs/path/dist/index.html] [--sync-baseline 12.5]

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

// N0: design order of StrokeCurves (pelvis > torso > forearm pronation > shoulder IR); wrist flexion is only
// checked as "not earlier than pronation" (--wrist-after, default rElY). Round-1 default: bodyYaw,torsoYaw,rShY,rElY,rWristX
const DEFAULT_CHAIN = ['bodyYaw', 'torsoYaw', 'rElY', 'rShY'];
const DEFAULT_WRIST_AFTER = 'rElY';
// Criterion rows owned by a later round-2 item (motion-plan-r2 section 4)
const ITEMS = ['n1', 'n2', 'n3', 'n4', 'n5', 'n6', 'n7'];

// ------------------------------------------------------------------ arguments

function parseArgs(argv) {
  const opts = {
    chrome: process.env.CHROME_PATH || '',
    url: '',
    compare: '',
    seconds: 60,
    mode: 'MS',
    difficulty: 'open',
    drive: 'step',
    simspeed: 8,
    simhz: 240,
    motion: '',
    compareMotion: 'legacy',
    syncBaseline: null,
    syncTol: 0.5,
    chain: DEFAULT_CHAIN,
    wristAfter: DEFAULT_WRIST_AFTER,
    enforce: '',
    csv: '',
    json: '',
    extra: '',
    timeout: 900,
    headful: false,
    noSandbox: typeof process.getuid === 'function' && process.getuid() === 0,
    chromeArgs: [],
    quiet: false,
    seed: 1,
    control: 'ai_vs_ai',
  };
  const need = (i) => {
    if (i + 1 >= argv.length) throw new Error(`missing value for ${argv[i]}`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case '--chrome': opts.chrome = need(i); i++; break;
      case '--url': opts.url = need(i); i++; break;
      case '--compare': opts.compare = need(i); i++; break;
      case '--seconds': opts.seconds = Number(need(i)); i++; break;
      case '--mode': opts.mode = need(i).toUpperCase(); i++; break;
      case '--difficulty': opts.difficulty = need(i); i++; break;
      case '--drive': opts.drive = need(i); i++; break;
      case '--simspeed': opts.simspeed = Number(need(i)); i++; break;
      case '--simhz': opts.simhz = Number(need(i)); i++; break;
      case '--motion': opts.motion = need(i); i++; break;
      case '--compare-motion': opts.compareMotion = need(i); i++; break;
      case '--sync-baseline': opts.syncBaseline = Number(need(i)); i++; break;
      case '--sync-tol': opts.syncTol = Number(need(i)); i++; break;
      case '--chain': opts.chain = need(i).split(',').map((s) => s.trim()).filter(Boolean); i++; break;
      case '--wrist-after': opts.wristAfter = need(i) === 'none' ? null : need(i); i++; break;
      case '--enforce': opts.enforce = need(i); i++; break;
      case '--csv': opts.csv = need(i); i++; break;
      case '--json': opts.json = need(i); i++; break;
      case '--extra': opts.extra = need(i); i++; break;
      case '--timeout': opts.timeout = Number(need(i)); i++; break;
      case '--seed': opts.seed = Number(need(i)); i++; break;
      case '--control': opts.control = need(i); i++; break;
      case '--chrome-arg': opts.chromeArgs.push(need(i)); i++; break;
      case '--headful': opts.headful = true; break;
      case '--no-sandbox': opts.noSandbox = true; break;
      case '--quiet': opts.quiet = true; break;
      case '-h':
      case '--help': opts.help = true; break;
      default: throw new Error(`unknown argument ${a}`);
    }
  }
  return opts;
}

const USAGE = `usage: node tools/motion/run-headless.mjs --chrome <path> --url <file:// or http URL of dist/index.html> [options]
  --seconds N          simulated seconds of AI-vs-AI play (default 60)
  --mode MS|WS|MD|WD|XD discipline (default MS)
  --difficulty D       rookie|club|open (default open)
  --drive step|raf     step: the runner calls game.stepFrame(1/simhz) itself (default, deterministic, fast)
                       raf: the page's own loop runs with ?simspeed=N and the runner waits
  --simhz N            fixed step rate (default 240; 0.15 rad jump limit is defined at 240 Hz)
  --simspeed N         sim speed for --drive raf (default 8)
  --motion SPEC        ?motion= for the main run (default: whatever the URL / defaults give)
  --compare URL2       also run URL2 with ?motion=legacy (or --compare-motion SPEC) and print side by side
  --sync-baseline MS   mean |swing sync error| (ms) the main run must not exceed (+ --sync-tol, default 0.5);
                       without it the --compare run is the baseline
  --chain a,b,c        kinetic chain order to test (default ${DEFAULT_CHAIN.join(',')})
  --wrist-after CH     rWristX must not peak before CH (default ${DEFAULT_WRIST_AFTER}; none = off)
  --enforce LIST       round-2 item rows (n1..n7) that count as PASS/FAIL (exit code); the others are shown
                       as info. LIST: comma list (n2,n4), 'flags' (items whose ?motion flag is on in the run;
                       n5-n7 have no flag), 'all', or '' (default: base rows only)
  --csv PATH           write the stroke-window CSV (compare run: PATH with .compare before the extension)
  --json PATH          write the full JSON report
  --extra "a=1&b"      extra URL query parameters
  --timeout S          wall-clock limit per run (default 900)
  --control MODE       controlMode for the match (default ai_vs_ai; hybrid/mouse with --extra bot to let the test bot play)
  --seed N             seed for a deterministic Math.random in the page (default 1; 0 = the browser's own)
  --no-sandbox, --headful, --chrome-arg ARG, --quiet`;

function log(opts, ...a) {
  if (!opts.quiet) console.error('[motion]', ...a);
}

function buildUrl(base, opts, motionSpec) {
  const u = new URL(base);
  const q = u.searchParams;
  q.set('stats', '');
  q.set('simhz', String(opts.simhz));
  if (opts.drive === 'raf') {
    q.set('simspeed', String(opts.simspeed));
    q.delete('simmanual');
  } else {
    q.set('simmanual', '');
    q.delete('simspeed');
  }
  if (motionSpec && !q.has('motion')) q.set('motion', motionSpec);
  if (opts.extra) {
    for (const [k, v] of new URLSearchParams(opts.extra)) q.set(k, v);
  }
  // URLSearchParams writes "stats=" for flags; the game only checks has(), so that is fine
  return u.toString();
}

// ------------------------------------------------------------------ CDP

class CDP {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = [];
  }

  async connect() {
    if (typeof WebSocket !== 'function') throw new Error('global WebSocket not available: use Node 22 or newer');
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve(), { once: true });
      this.ws.addEventListener('error', (e) => reject(new Error(`CDP websocket error: ${e.message || e.type}`)), { once: true });
    });
    this.ws.addEventListener('message', (ev) => {
      let msg;
      try {
        msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8'));
      } catch {
        return;
      }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject, method } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${method}: ${msg.error.message}`));
        else resolve(msg.result);
      } else if (msg.method) {
        for (const l of this.listeners) l(msg);
      }
    });
    this.ws.addEventListener('close', () => {
      for (const { reject, method } of this.pending.values()) reject(new Error(`${method}: CDP connection closed`));
      this.pending.clear();
    });
  }

  send(method, params = {}, sessionId) {
    const id = this.nextId++;
    const msg = { id, method, params };
    if (sessionId) msg.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.ws.send(JSON.stringify(msg));
    });
  }

  on(fn) {
    this.listeners.push(fn);
  }

  close() {
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
  }
}

async function launchChrome(opts) {
  const userDir = mkdtempSync(join(tmpdir(), 'island-motion-'));
  const args = [
    opts.headful ? null : '--headless=new',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--mute-audio',
    '--autoplay-policy=no-user-gesture-required',
    '--window-size=960,540',
    '--use-angle=swiftshader',
    '--enable-unsafe-swiftshader',
    '--ignore-gpu-blocklist',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--allow-file-access-from-files',
    opts.noSandbox ? '--no-sandbox' : null,
    ...opts.chromeArgs,
    'about:blank',
  ].filter(Boolean);
  const proc = spawn(opts.chrome, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  const removeProfile = () => {
    try {
      rmSync(userDir, { recursive: true, force: true });
    } catch {
      // ignore (Chrome may still hold files for a moment)
    }
  };
  proc.once('exit', removeProfile);
  const cleanup = () => {
    try {
      proc.kill('SIGKILL');
    } catch {
      // ignore
    }
    removeProfile();
  };
  const wsUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Chrome did not report a DevTools URL in 30 s.\n${stderr.slice(-2000)}`)), 30000);
    const onData = (d) => {
      stderr += d.toString();
      const m = stderr.match(/DevTools listening on (ws:\/\/\S+)/);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    };
    proc.stderr.on('data', onData);
    proc.stdout.on('data', onData);
    proc.on('error', (e) => {
      clearTimeout(timer);
      reject(new Error(`cannot start Chrome (${opts.chrome}): ${e.message}`));
    });
    proc.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited (code ${code}) before DevTools was ready.\n${stderr.slice(-2000)}`));
    });
  }).catch((e) => {
    cleanup();
    throw e;
  });
  return { proc, wsUrl, kill: cleanup };
}

function describeException(d) {
  if (!d) return 'unknown exception';
  const ex = d.exception;
  const text = (ex && (ex.description || ex.value)) || d.text || 'exception';
  const where = d.url ? ` @ ${d.url}:${d.lineNumber}:${d.columnNumber}` : '';
  return `${text}${where}`;
}

// ------------------------------------------------------------------ one measured run

async function runOnce(label, url, opts) {
  log(opts, `${label}: ${url}`);
  const chrome = await launchChrome(opts);
  const cdp = new CDP(chrome.wsUrl);
  const errors = [];
  const warnings = [];
  const t0 = Date.now();
  const deadline = t0 + opts.timeout * 1000;
  try {
    await cdp.connect();
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    let loaded = false;
    cdp.on((msg) => {
      if (msg.sessionId !== sessionId) return;
      const p = msg.params || {};
      if (msg.method === 'Runtime.exceptionThrown') {
        errors.push({ source: 'exception', text: describeException(p.exceptionDetails) });
      } else if (msg.method === 'Runtime.consoleAPICalled') {
        const text = (p.args || []).map((a) => a.value ?? a.description ?? a.type).join(' ');
        if (p.type === 'error' || p.type === 'assert') errors.push({ source: 'console', text });
        else if (p.type === 'warning') warnings.push(text);
      } else if (msg.method === 'Log.entryAdded') {
        const e = p.entry || {};
        if (e.level === 'error' && !/favicon/i.test(`${e.url || ''} ${e.text || ''}`)) {
          errors.push({ source: `log:${e.source}`, text: `${e.text}${e.url ? ` @ ${e.url}` : ''}` });
        }
      } else if (msg.method === 'Page.loadEventFired') {
        loaded = true;
      }
    });
    await cdp.send('Runtime.enable', {}, sessionId);
    await cdp.send('Log.enable', {}, sessionId);
    await cdp.send('Page.enable', {}, sessionId);
    if (opts.seed) {
      // AI decisions, net cords and hit quality use Math.random: seed it so a run (and its compare run)
      // is reproducible; otherwise two 90 s runs of the same build differ by more than most fixes
      await cdp.send(
        'Page.addScriptToEvaluateOnNewDocument',
        {
          source: `(() => { let a = ${Math.floor(opts.seed) >>> 0} || 1; Math.random = function () {
            a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a);
            t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; })();`,
        },
        sessionId
      );
    }

    const evaluate = async (expression) => {
      const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
      if (r.exceptionDetails) {
        const err = new Error(describeException(r.exceptionDetails));
        err.pageException = true;
        throw err;
      }
      return r.result ? r.result.value : undefined;
    };

    const nav = await cdp.send('Page.navigate', { url }, sessionId);
    if (nav.errorText) throw new Error(`navigation failed: ${nav.errorText}`);
    for (let i = 0; i < 300 && !loaded; i++) await sleep(100);
    let ready = false;
    for (let i = 0; i < 300; i++) {
      ready = await evaluate('Boolean(window.__island && window.__island.motion && window.__island.game)').catch(() => false);
      if (ready) break;
      await sleep(100);
    }
    if (!ready) throw new Error('window.__island.motion did not appear: is this a build that contains M7 (src/debug/MotionRecorder.ts)?');

    const discipline = JSON.stringify(opts.mode);
    const difficulty = JSON.stringify(opts.difficulty);
    await evaluate(`(() => {
      const I = window.__island;
      I.game.startMatch({ discipline: ${discipline}, controlMode: ${JSON.stringify(opts.control)}, soundEnabled: false,
        pointsToWin: 21, setsToWin: 2, difficulty: ${difficulty} });
      if (I.stats) I.stats.reset();
      I.motion.clear();
      return true;
    })()`);

    // Drive the simulation
    const hz = opts.simhz;
    let simDone = 0;
    let lastLog = 0;
    if (opts.drive === 'raf') {
      const start = await evaluate('window.__island.stats ? window.__island.stats.simTime : 0');
      while (simDone < opts.seconds) {
        if (Date.now() > deadline) throw new Error(`timeout after ${opts.timeout} s wall time (sim ${simDone.toFixed(1)} s)`);
        await sleep(500);
        const now = await evaluate('window.__island.stats ? window.__island.stats.simTime : 0');
        simDone = now - start;
        if (simDone - lastLog >= 10) {
          lastLog = simDone;
          log(opts, `${label}: sim ${simDone.toFixed(0)} / ${opts.seconds} s`);
        }
      }
    } else {
      const chunk = Math.max(1, Math.round(hz)); // 1 s of sim per evaluate
      let pageErrors = 0;
      while (simDone < opts.seconds - 1e-9) {
        if (Date.now() > deadline) throw new Error(`timeout after ${opts.timeout} s wall time (sim ${simDone.toFixed(1)} s)`);
        const n = Math.min(chunk, Math.round((opts.seconds - simDone) * hz));
        try {
          await evaluate(`(() => { const g = window.__island.game; for (let i = 0; i < ${n}; i++) g.stepFrame(${1 / hz}); return g.phase; })()`);
        } catch (e) {
          if (!e.pageException) throw e;
          errors.push({ source: 'stepFrame', text: e.message });
          if (++pageErrors >= 20) throw new Error('20 exceptions while stepping the simulation, giving up');
        }
        simDone += n / hz;
        if (simDone - lastLog >= 10) {
          lastLog = simDone;
          log(opts, `${label}: sim ${simDone.toFixed(0)} / ${opts.seconds} s`);
        }
        await sleep(0); // let console / exception events arrive
      }
    }
    await sleep(200);

    const summaryOpts = JSON.stringify({ chain: opts.chain, wristAfter: opts.wristAfter });
    const data = await evaluate(`(() => {
      const I = window.__island;
      const st = I.stats;
      const q = (a, p) => { const s = a.filter(Number.isFinite).sort((x, y) => x - y); if (!s.length) return null;
        const i = (s.length - 1) * p, lo = Math.floor(i), hi = Math.ceil(i); return s[lo] + (s[hi] - s[lo]) * (i - lo); };
      let stats = null;
      if (st) {
        const sync = st.shots.map((s) => s.swingSyncErr).filter((v) => v != null && Number.isFinite(v));
        const abs = sync.map(Math.abs);
        stats = {
          simTime: st.simTime,
          rallies: st.rallies.length,
          shots: st.shots.length,
          // points are only counted when a rally ends: AI-vs-AI rallies can run 100+ shots, so also report
          // the rally still in progress when the run stops
          rallyInProgressShots: I.game.phase === 'rally' ? st.rallyShots ?? null : 0,
          longestRallyShots: Math.max(0, ...st.rallies.map((r) => r.shots), I.game.phase === 'rally' ? st.rallyShots ?? 0 : 0),
          rallyReasons: st.rallies.reduce((o, r) => ((o[r.reason] = (o[r.reason] ?? 0) + 1), o), {}),
          meanRallyShots: st.rallies.length ? st.rallies.reduce((a, r) => a + r.shots, 0) / st.rallies.length : null,
          swingSyncErr: {
            n: sync.length,
            meanAbsMs: abs.length ? 1000 * abs.reduce((a, v) => a + v, 0) / abs.length : null,
            p95AbsMs: abs.length ? 1000 * q(abs, 0.95) : null,
            maxAbsMs: abs.length ? 1000 * Math.max(...abs) : null,
          },
          peakSpeedMedian: q(st.peakSpeeds, 0.5),
          peakAccelMedian: q(st.peakAccels, 0.5),
          patterns: st.patterns,
        };
      }
      return {
        flags: window.__islandMotion ? window.__islandMotion.flags : (I.motion.flags ? I.motion.flags() : null),
        phase: I.game.phase,
        stats,
        motion: I.motion.summary(${summaryOpts}),
        compact: I.motion.compact(),
        avatar: window.__avatarStats || null,
        mm: I.mm && I.mm.stats ? I.mm.stats() : null, // M8 motion matching (only when ?mm=1)
      };
    })()`);

    let csv = null;
    if (opts.csv) csv = await evaluate('window.__island.motion.exportCSV(undefined, { download: false })');

    return {
      label,
      url,
      wallSeconds: (Date.now() - t0) / 1000,
      simSeconds: simDone,
      errors,
      warnings: warnings.slice(0, 50),
      ...data,
      csv,
    };
  } finally {
    cdp.close();
    chrome.kill();
  }
}

// ------------------------------------------------------------------ criteria

function enforcedItems(run, opts) {
  const spec = String(opts.enforce || '').toLowerCase().trim();
  if (!spec) return new Set();
  if (spec === 'all') return new Set(ITEMS);
  if (spec === 'flags') {
    const f = run.flags ?? run.motion?.flags ?? {};
    return new Set(ITEMS.filter((k) => f[k] === true));
  }
  return new Set(spec.split(',').map((x) => x.trim()).filter(Boolean));
}

function evaluateCriteria(run, baselineSyncMs, opts) {
  const c = run.motion?.checks ?? {};
  const v = (x) => (x == null ? null : x);
  const enforced = enforcedItems(run, opts);
  const syncMs = run.stats?.swingSyncErr?.meanAbsMs ?? c.swingSyncMeanAbsMs?.value ?? null;
  const rows = [];
  // item: null = base row (always PASS/FAIL); 'info' = never enforced; 'nX' = enforced only with --enforce
  const add = (name, value, pass, item = null) => rows.push({ name: item && item !== 'info' ? `[${item.toUpperCase()}] ${name}` : item === 'info' ? `(info) ${name}` : name, value, pass, item });
  const fromCheck = (name, key, item) => add(name, v(c[key]?.value), c[key]?.pass ?? null, item ?? c[key]?.item ?? null);
  add('No JS errors / exceptions', run.errors.length, run.errors.length === 0);
  const wrist = opts.wristAfter && !opts.chain.includes('rWristX') ? ` (wrist not before ${opts.wristAfter})` : '';
  add(`Peak order ${opts.chain.join('>')}${wrist} >= 95% (overhead)`, v(c.chainOrder?.value), c.chainOrder?.pass ?? null);
  add('Round-1 tool order bodyYaw>torsoYaw>rShY>rElY>rWristX', v(c.chainOrderLegacy?.value), null, 'info');
  const irPass = c.shoulderIRPeak?.pass == null || c.shoulderIRTimeMs?.pass == null ? null : c.shoulderIRPeak.pass && c.shoulderIRTimeMs.pass;
  add('Shoulder IR 25-35 rad/s within +-10 ms', c.shoulderIRPeak?.value == null ? null : `${c.shoulderIRPeak.value} @ ${c.shoulderIRTimeMs?.value ?? '-'} ms`, irPass);
  add('Follow-through peaks < contact peaks', v(c.followThroughLower?.value), c.followThroughLower?.pass ?? null);
  fromCheck('Racket arm within per-joint limits (over frames)', 'racketArmVel');
  fromCheck('Racket elbow rElX <= 70 rad/s (over frames)', 'racketElbowVel');
  fromCheck('Torso / pelvis <= 15 rad/s (over frames)', 'trunkVel');
  add('Single-frame joint jump <= 0.15 rad (stroke windows)', v(c.maxFrameJump?.value), c.maxFrameJump?.pass ?? null, 'info');
  add('Single-frame joint jump <= 0.15 rad (all live frames)', v(c.continuityAll?.value), c.continuityAll?.pass ?? null, 'info');
  add(
    `Swing sync |err| <= baseline${baselineSyncMs == null ? '' : ` (${baselineSyncMs.toFixed(2)} ms)`}`,
    syncMs == null ? null : Number(syncMs.toFixed(2)),
    syncMs == null || baselineSyncMs == null ? null : syncMs <= baselineSyncMs + opts.syncTol
  );
  add('Pelvis per-step speed fluctuation present', v(c.pelvisStepFluctuation?.value), c.pelvisStepFluctuation?.pass ?? null);
  add('Start-up accel <= MoveLimits.accel (p95 ratio)', v(c.startAccel?.value), c.startAccel?.pass ?? null);
  add('Planted-foot slide ~0 (m per m travelled)', v(c.footSlide?.value), c.footSlide?.pass ?? null);
  const st = run.stats;
  const rallies = st?.rallies ?? null;
  const shots = st?.shots ?? null;
  add(
    'Rallies happen (points / shots / longest rally)',
    st ? `${rallies} / ${shots} / ${st.longestRallyShots ?? '-'}` : null,
    // a point every ~100 shots at most: a run with only one endless rally still plays, but report it
    st ? shots >= 10 && (rallies >= 1 || (st.rallyInProgressShots ?? 0) >= 30) : null
  );
  // ---- round-2 targets (motion-plan-r2 section 4), owned by later items
  fromCheck('Dives <= 3% of strokes', 'diveShare');
  fromCheck('Overhead: moving > 0.3 m/s at contact >= 40%', 'ohMovingAtContact');
  fromCheck('Overhead: still >= 290 ms before contact <= 10%', 'ohStill290');
  fromCheck('Lunge: foot down -> contact 70-130 ms (median)', 'lungeHeelToContactMs');
  fromCheck('Lunge: pelvis speed at contact 0.3-1.0 m/s', 'lungePelvisSpeed');
  fromCheck('Strokes frozen >= 100 ms after contact = 0', 'freeze100');
  fromCheck('Legs + pelvis frozen >= 100 ms after contact', 'lowerFreeze100', 'info');
  fromCheck('Overhead: re-acceleration after contact 120-200 ms', 'ohReaccelMs');
  fromCheck('Lunge support median 354-480 ms', 'lungeStanceMs');
  fromCheck('Overhead: racket below shoulder 110-160 ms', 'ohRacketDropMs');
  fromCheck('Split-step landing -> first step 110-160 ms', 'splitToStepMs');
  fromCheck('Legs @run <= 25 rad/s (over frames)', 'legVelRun');
  fromCheck(`Legs @run kink accel (over frames)`, 'legKinkRun');
  fromCheck('Foot slide <= 2 cm/m, <= 5 cm per plant', 'footSlideN4');
  fromCheck('Non-racket arm <= 25 rad/s (over frames)', 'offArmVel');
  fromCheck('Ready: racket head >= shoulder-0.25 m >= 80%', 'readyRacketHead');
  fromCheck('Overhead IR peak CV 5-10%', 'ohIrCv');
  return rows.map((r) => {
    const base = r.pass == null ? 'N/A' : r.pass ? 'PASS' : 'FAIL';
    const counts = r.item == null || (r.item !== 'info' && enforced.has(r.item));
    return { ...r, enforced: counts, result: counts || base === 'N/A' ? base : `(${base})` };
  });
}

function fmt(v) {
  if (v == null) return '-';
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : v.toFixed(3);
  return String(v);
}

function printTable(main, mainRows, cmp, cmpRows) {
  const w0 = Math.max(...mainRows.map((r) => r.name.length), 9);
  const head = cmp
    ? `${'criterion'.padEnd(w0)} | ${'main'.padStart(18)} | ${'result'.padEnd(6)} | ${'compare'.padStart(18)} | result`
    : `${'criterion'.padEnd(w0)} | ${'value'.padStart(18)} | result`;
  const lines = [head, '-'.repeat(head.length)];
  mainRows.forEach((r, i) => {
    let line = `${r.name.padEnd(w0)} | ${fmt(r.value).padStart(18)} | ${r.result.padEnd(6)}`;
    if (cmp) line += ` | ${fmt(cmpRows[i].value).padStart(18)} | ${cmpRows[i].result}`;
    lines.push(line);
  });
  console.log('');
  const flagStr = (run) => (run.motion?.legacy ? 'legacy' : JSON.stringify(run.flags ?? run.motion?.flags));
  console.log(`main:    ${flagStr(main)}  sim ${main.simSeconds.toFixed(1)} s, ${main.motion?.strokesRecorded ?? 0} strokes, ${main.stats?.rallies ?? 0} rallies, ${main.motion?.sampleHz} Hz`);
  if (cmp) console.log(`compare: ${flagStr(cmp)}  sim ${cmp.simSeconds.toFixed(1)} s, ${cmp.motion?.strokesRecorded ?? 0} strokes, ${cmp.stats?.rallies ?? 0} rallies, ${cmp.motion?.sampleHz} Hz`);
  console.log(lines.join('\n'));
  console.log('(PASS)/(FAIL) in parentheses = info only (row of a later round-2 item, see --enforce), not in the exit code');
  const j = main.motion?.n0?.jointVelocity?.overLimitByChannelState;
  if (j && Object.keys(j).length) {
    console.log(`\nmain: per-joint velocity over limit, frames by channel@state: ${Object.entries(j).slice(0, 14).map(([k, n]) => `${k} ${n}`).join(', ')}`);
  }
  const ka = main.motion?.n0?.kinkAccel?.overLimitByChannelState;
  if (ka && Object.keys(ka).length) {
    console.log(`main: leg / non-racket-arm accel over ${main.motion.n0.kinkAccel.limitRadPerS2} rad/s^2: ${Object.entries(ka).slice(0, 14).map(([k, n]) => `${k} ${n}`).join(', ')}`);
  }
  console.log(`\nmain:    ${main.compact}`);
  if (cmp) console.log(`compare: ${cmp.compact}`);
  for (const run of [main, cmp].filter(Boolean)) {
    if (run.errors.length) {
      console.log(`\n${run.label} JS errors (${run.errors.length}):`);
      run.errors.slice(0, 15).forEach((e) => console.log(`  [${e.source}] ${e.text.split('\n')[0]}`));
    }
  }
}

// ------------------------------------------------------------------ main

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(e.message);
    console.error(USAGE);
    process.exit(2);
  }
  if (opts.help) {
    console.log(USAGE);
    return;
  }
  if (!opts.chrome || !opts.url) {
    console.error('--chrome and --url are required');
    console.error(USAGE);
    process.exit(2);
  }
  if (!['MS', 'WS', 'MD', 'WD', 'XD'].includes(opts.mode)) throw new Error(`--mode must be MS|WS|MD|WD|XD, got ${opts.mode}`);
  if (!['step', 'raf'].includes(opts.drive)) throw new Error(`--drive must be step or raf, got ${opts.drive}`);
  if (!(opts.seconds > 0) || !(opts.simhz >= 30)) throw new Error('--seconds must be > 0 and --simhz >= 30');

  const main = await runOnce('main', buildUrl(opts.url, opts, opts.motion), opts);
  let cmp = null;
  if (opts.compare) cmp = await runOnce('compare', buildUrl(opts.compare, opts, opts.compareMotion), opts);

  const cmpSync = cmp?.stats?.swingSyncErr?.meanAbsMs ?? cmp?.motion?.checks?.swingSyncMeanAbsMs?.value ?? null;
  const baseline = opts.syncBaseline != null && Number.isFinite(opts.syncBaseline) ? opts.syncBaseline : cmpSync;
  const mainRows = evaluateCriteria(main, baseline, opts);
  const cmpRows = cmp ? evaluateCriteria(cmp, opts.syncBaseline ?? null, opts) : null;

  const strip = ({ csv, ...rest }) => rest;
  const report = {
    generatedAt: new Date().toISOString(),
    options: { ...opts, chrome: undefined },
    main: { ...strip(main), criteria: mainRows },
    compare: cmp ? { ...strip(cmp), criteria: cmpRows } : null,
  };
  console.log(JSON.stringify(report, null, 2));
  printTable(main, mainRows, cmp, cmpRows);

  if (opts.json) writeFileSync(opts.json, JSON.stringify(report, null, 2));
  if (opts.csv) {
    if (main.csv) writeFileSync(opts.csv, main.csv);
    if (cmp?.csv) writeFileSync(opts.csv.replace(/(\.[^./\\]+)?$/, '.compare$1'), cmp.csv);
  }
  process.exitCode = mainRows.some((r) => r.result === 'FAIL') ? 1 : 0;
}

main().catch((e) => {
  console.error(`[motion] error: ${e.stack || e.message}`);
  process.exit(2);
});
