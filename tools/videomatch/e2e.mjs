#!/usr/bin/env node
// End-to-end check of the video-match track plugins with synthetic tracks made from the game's own motion.
//   node tools/videomatch/e2e.mjs --chrome <path> [--out dir] [--seconds 20] [--mode MS]
// Builds tools/videomatch/harness (fake shell with a known camera), runs it in headless Chrome (puppeteer
// from PUPPETEER_PATH, default /home/claude/chrome/node_modules/puppeteer), prints a JSON report.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '../..');
const args = process.argv.slice(2);
const arg = (k, d) => {
  const i = args.indexOf(k);
  return i >= 0 ? args[i + 1] : d;
};
const chrome = arg('--chrome', process.env.CHROME_PATH || '');
const out = arg('--out', '/tmp/vm-e2e');
const seconds = Number(arg('--seconds', '20'));
const mode = arg('--mode', 'MS');
const seed = Number(arg('--seed', '1'));
const pptr = await import(pathToFileURL(join(process.env.PUPPETEER_PATH || '/home/claude/chrome/node_modules/puppeteer', 'lib/esm/puppeteer/puppeteer.js')).href);
mkdirSync(out, { recursive: true });

const buildDir = join(out, 'harness');
execFileSync(join(repo, 'node_modules/.bin/vite'), ['build', '--config', join(here, 'harness/vite.config.mjs')], {
  cwd: repo,
  env: { ...process.env, VM_HARNESS_OUT: buildDir },
  stdio: 'inherit',
});

const browser = await pptr.default.launch({
  executablePath: chrome,
  headless: true,
  args: ['--no-sandbox', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--window-size=1700,760', '--mute-audio'],
  defaultViewport: { width: 1700, height: 760 },
  protocolTimeout: 3600000,
});
const errors = [];
try {
  const page = await browser.newPage();
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`);
  });
  await page.evaluateOnNewDocument(`(() => { let a = ${seed} || 1; Math.random = function () {
    a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; })();`);
  await page.goto(pathToFileURL(join(buildDir, 'index.html')).href);
  await page.waitForFunction('Boolean(window.__vmh)', { timeout: 60000 });

  const helpers = `window.__pick = (m) => {
      const o = { frames: m.frames, imageFrames: m.imageFrames };
      for (const r of m.rows) o[r.metric] = { mad: +r.meanAbsDiff.toFixed(3), lagMs: Number.isFinite(r.lagMs) ? +r.lagMs.toFixed(1) : null, corr: Number.isFinite(r.corr) ? +r.corr.toFixed(3) : null, video: +r.videoMean.toFixed(2), game: +r.gameMean.toFixed(2) };
      for (const s of m.scalars) o[s.metric] = { video: +(+s.video).toFixed(3), game: +(+s.game).toFixed(3), diff: +(+s.diff).toFixed(3) };
      o.steps = m.steps;
      return o;
    };`;
  await page.evaluate(helpers);
  const report = {};
  const stage = async (name, fn, arg) => {
    const w0 = Date.now();
    const r = await page.evaluate(fn, arg);
    console.error(`[e2e] ${name}: ${((Date.now() - w0) / 1000).toFixed(1)} s`);
    Object.assign(report, r);
  };
  await stage('AI rally record', ({ seconds, mode }) => {
    const h = window.__vmh;
    h.startMatch(mode);
    const t0 = performance.now();
    const ai = h.recordAi(seconds);
    window.__ai = ai;
    h.attach();
    return { aiRecord: { samples: ai.samples.length, steps: ai.steps.length, hits: ai.hits.length, wallMs: Math.round(performance.now() - t0) } };
  }, { seconds, mode });
  await stage('A: AI track -> puppet', () => {
    const h = window.__vmh;
    const ai = window.__ai;
    window.__trackA = h.synth(ai.samples, { steps: ai.steps, hits: ai.hits, title: 'AI rally' });
    h.loadTrack(window.__trackA);
    const recA = h.rec();
    return {
      A_buildMs: Math.round(recA.buildMs),
      A_puppetSteps: recA.steps.length,
      A_strokes: recA.strokes.length,
      A_strokeTypes: recA.strokes.reduce((o, s) => ((o[s.shotType] = (o[s.shotType] || 0) + 1), o), {}),
      A_aiVsPuppet: window.__pick(h.api().metrics()),
    };
  });
  await stage('B: self-consistency', () => {
    const h = window.__vmh;
    h.api().puppet.rebuild({ strokes: false, mode: 'path' });
    const recA2 = h.rec();
    window.__samplesB = h.recordingSamples();
    window.__stepsB = recA2.steps;
    const trackB = h.synth(window.__samplesB, { steps: recA2.steps, title: 'puppet self' });
    // B0: projection + metric pipeline only (the recording that made the track vs that track): exactly 0
    const B0 = window.__pick(h.metricsFor(trackB));
    // B: re-simulated from the 30 fps track (input path resampled + smoothed): court / trunk / arms ~0,
    // legs differ where the rig chose another step timing (step timing is sensitive to mm-level path changes)
    h.loadTrack(trackB);
    h.api().puppet.rebuild({ strokes: false, mode: 'path' });
    return { B0_pipeline: B0, B_self: window.__pick(h.api().metrics()) };
  });
  await stage('C/D: shifted / scaled', () => {
    const h = window.__vmh;
    const trackC = h.synth(window.__samplesB, { steps: window.__stepsB, kpDelay: 0.1 });
    const trackD = h.synth(window.__samplesB, { steps: window.__stepsB, pathScale: 1.2 });
    return { C_kpDelay100: window.__pick(h.metricsFor(trackC)), D_pathScale12: window.__pick(h.metricsFor(trackD)) };
  });
  await stage('E: steer modes', () => {
    const h = window.__vmh;
    h.loadTrack(window.__trackA);
    h.api().puppet.rebuild({ strokes: true, mode: 'steer', footwork: true });
    const a = window.__pick(h.api().metrics());
    h.api().puppet.rebuild({ strokes: true, mode: 'steer', footwork: false });
    const b = window.__pick(h.api().metrics());
    h.api().puppet.rebuild({ strokes: true, mode: 'path' });
    return { E_steerFootwork: a, E_steerFree: b };
  });
  await stage('G: two-player track, far player', () => {
    const h = window.__vmh;
    const ai = window.__ai;
    const tn = h.synth(ai.samples, { steps: ai.steps, hits: ai.hits, id: 'P-near' });
    const tf = h.synth(ai.far.samples, { steps: ai.far.steps, hits: ai.far.hits, id: 'P-far', side: 'far' });
    const both = { ...tn, players: [...tn.players, ...tf.players], events: [...tn.events, ...tf.events].sort((a, b) => a.t - b.t) };
    h.loadTrack(both);
    const defaultPick = h.api().puppet.options();
    h.api().puppet.rebuild({ trackPlayer: 'P-far' });
    const far = window.__pick(h.api().metrics());
    const farPick = h.api().puppet.options();
    h.api().puppet.rebuild({ trackPlayer: 'P-near' });
    return {
      G_defaultPick: { track: defaultPick.trackPlayer, game: defaultPick.gamePlayer },
      G_farPick: { track: farPick.trackPlayer, game: farPick.gamePlayer },
      G_far: far,
      G_handedness: { near: h.handedness(ai.samples, 'near'), far: h.handedness(ai.far.samples, 'far') },
    };
  });
  await stage('F: playback / seeking', ({ seconds }) => {
    const h = window.__vmh;
    const times = [];
    for (let t = 2; t < seconds - 1; t += 0.37) times.push(t);
    times.push(Math.min(seconds - 1, 7.25), 3.1, 3.1 + 1 / 240, Math.min(seconds - 1, 11.0), 0.5);
    let maxErr = 0;
    for (const t of times) {
      h.frame(t);
      maxErr = Math.max(maxErr, h.poseError(t));
    }
    const R = {
      F_poseErrorMaxM: +maxErr.toFixed(5),
      F_frames: times.length,
      F_sandbox: h.sandbox(),
      exportCsvBytes: (h.api().exportCSV('table') || '').length,
      exportCurvesBytes: (h.api().exportCSV('curves') || '').length,
      tableCSV: h.api().exportCSV('table'),
    };
    h.frame(Math.min(seconds - 1, 6.0));
    R.logs = h.logs.slice(-12);
    return R;
  }, { seconds });
  await page.screenshot({ path: join(out, 'overlay-6s.png') });
  // detach restores normal play
  const after = await page.evaluate(() => {
    const h = window.__vmh;
    h.detach();
    for (let i = 0; i < 240 * 5; i++) h.step(1 / 240);
    h.startMatch('MS');
    for (let i = 0; i < 240 * 5; i++) h.step(1 / 240);
    return h.sandbox();
  });
  report.afterDetach = after;
  report.errors = errors;
  writeFileSync(join(out, 'e2e-report.json'), JSON.stringify(report, null, 2));
  writeFileSync(join(out, 'metrics-table-A.csv'), report.tableCSV);
  delete report.tableCSV;
  console.log(JSON.stringify(report, null, 1));
} finally {
  await browser.close();
}
