#!/usr/bin/env node
// Video-match self-test, step 1: render an AI-vs-AI rally of the built game as a "match video" with a
// fixed camera, and record the ground truth for every frame (camera, joint world positions and their
// projections, foot plants, animation state). See tools/videomatch/README.md.
//
//   node tools/videomatch/render-selftest.mjs --chrome <chrome> --url file:///abs/dist/index.html \
//        --out OUTDIR [--seconds 10] [--fps 30] [--width 1280] [--height 720] [--views tv,side]
//        [--mode MS] [--seed 1] [--min-run 4] [--preview]
//
// Writes OUTDIR/<view>.mp4 (H.264, needs ffmpeg) and OUTDIR/truth.json. The game code is not changed:
// the camera is overridden from this script (DynamicCamera.update / updateReplay are replaced by no-ops in
// the page and the camera pose is set before each render). The simulation runs at a fixed 240 Hz step
// (?simmanual), 8 steps per 30 fps frame, with a seeded Math.random, so a run is reproducible.

import { mkdirSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const PUPPETEER = '/home/claude/chrome/node_modules/puppeteer/lib/esm/puppeteer/puppeteer.js';

function parseArgs(argv) {
  const o = {
    chrome: process.env.CHROME_PATH || '/root/.cache/puppeteer/chrome/linux-131.0.6778.204/chrome-linux64/chrome',
    url: '', out: '', seconds: 10, fps: 30, simhz: 240, width: 1280, height: 720, views: ['tv', 'side'],
    mode: 'MS', seed: 1, minRun: 4, maxSim: 400, preview: false, ffmpeg: '/usr/local/bin/ffmpeg', quality: 0.93,
    puppeteer: PUPPETEER,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    const v = () => argv[++i];
    if (a === '--chrome') o.chrome = v();
    else if (a === '--url') o.url = v();
    else if (a === '--out') o.out = v();
    else if (a === '--seconds') o.seconds = Number(v());
    else if (a === '--fps') o.fps = Number(v());
    else if (a === '--simhz') o.simhz = Number(v());
    else if (a === '--width') o.width = Number(v());
    else if (a === '--height') o.height = Number(v());
    else if (a === '--views') o.views = v().split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--mode') o.mode = v().toUpperCase();
    else if (a === '--seed') o.seed = Number(v());
    else if (a === '--min-run') o.minRun = Number(v());
    else if (a === '--max-sim') o.maxSim = Number(v());
    else if (a === '--ffmpeg') o.ffmpeg = v();
    else if (a === '--quality') o.quality = Number(v());
    else if (a === '--puppeteer') o.puppeteer = v();
    else if (a === '--preview') o.preview = true;
    else throw new Error(`unknown argument ${a}`);
  }
  if (!o.url || !o.out) throw new Error('need --url and --out');
  return o;
}

// Fixed cameras (court metres, three.js world: y up, near baseline z = +6.7). "tv": BWF-TV-like main
// camera high behind the near baseline, slightly off centre; "side": elevated camera beside the court.
export const VIEWS = {
  tv: { position: [0.35, 7.6, 14.6], lookAt: [0.0, 0.0, 0.2], fov: 38 },
  side: { position: [7.2, 4.6, 2.2], lookAt: [0.0, 0.5, 0.3], fov: 58 },
};

const PAGE_HELPERS = String.raw`(() => {
  const I = window.__island;
  const g = I.game;
  const cam = g.dynamicCam.camera;
  const renderer = g.renderer;
  // camera override: the game's own camera logic never moves the camera again
  g.dynamicCam.update = () => {};
  g.dynamicCam.updateReplay = () => {};
  g.dynamicCam.addShake = () => {};
  g.dynamicCam.addFovPulse = () => {};
  cancelAnimationFrame(g.rafId);
  const H = (window.__vm = {});
  H.setView = (v, w, h) => {
    if (cam.view && cam.view.enabled) cam.clearViewOffset();
    cam.fov = v.fov; cam.aspect = w / h; cam.near = 0.1; cam.far = 120;
    cam.position.set(v.position[0], v.position[1], v.position[2]);
    cam.up.set(0, 1, 0);
    cam.lookAt(v.lookAt[0], v.lookAt[1], v.lookAt[2]);
    cam.updateProjectionMatrix();
    cam.updateMatrixWorld(true);
  };
  H.project = (p, w, h) => {
    const e = cam.matrixWorldInverse.elements, P = cam.projectionMatrix.elements;
    const x = e[0]*p.x + e[4]*p.y + e[8]*p.z + e[12], y = e[1]*p.x + e[5]*p.y + e[9]*p.z + e[13], z = e[2]*p.x + e[6]*p.y + e[10]*p.z + e[14];
    const cx = P[0]*x + P[4]*y + P[8]*z + P[12], cy = P[1]*x + P[5]*y + P[9]*z + P[13], cw = P[3]*x + P[7]*y + P[11]*z + P[15];
    return [ (cx / cw * 0.5 + 0.5) * w, (0.5 - cy / cw * 0.5) * h, -z ];
  };
  H.cameraTruth = (w, h) => ({
    width: w, height: h, fovYDeg: cam.fov, aspect: cam.aspect,
    position: cam.position.toArray(), quaternion: cam.quaternion.toArray(),
    projectionMatrix: Array.from(cam.projectionMatrix.elements), viewMatrix: Array.from(cam.matrixWorldInverse.elements),
  });
  H.players = () => [...g.nearPlayers.slice(0, 1), ...g.farPlayers.slice(0, 1)];
  H.stepFrames = (n, dt) => { for (let i = 0; i < n; i++) g.stepFrame(dt); return g.phase; };
  H.stepUntilRally = (dt, maxSteps, framesPer) => {
    let k = 0;
    while (k < maxSteps && g.phase !== 'rally') { for (let i = 0; i < framesPer; i++) g.stepFrame(dt); k += framesPer; }
    return { phase: g.phase, steps: k, elapsed: g.elapsed };
  };
  H.truth = (views, w, h) => {
    const players = H.players().map((p) => {
      const pr = p.getMotionProbe(true);
      return { id: p.id, team: p.team, state: pr.state, tRelToContact: pr.tRelToContact, pattern: pr.pattern,
        pelvis: pr.pelvis, vel: pr.vel, joints: pr.joints,
        feet: { l: { locked: pr.feet.l.locked, stepping: pr.feet.l.stepping, sole: pr.feet.l.sole, anchor: pr.feet.l.anchor },
                r: { locked: pr.feet.r.locked, stepping: pr.feet.r.stepping, sole: pr.feet.r.sole, anchor: pr.feet.r.anchor } } };
    });
    const proj = {};
    for (const [name, v] of Object.entries(views)) {
      H.setView(v, w, h);
      proj[name] = players.map((pl) => Object.fromEntries(Object.entries(pl.joints).map(([j, q]) => [j, H.project(q, w, h)])));
    }
    const s = g.shuttlePhysics.pos;
    return { elapsed: g.elapsed, phase: g.phase, shuttle: [s.x, s.y, s.z], players, proj };
  };
  H.render = (v, w, h, q) => {
    H.setView(v, w, h);
    renderer.render(g.scene, cam);
    return renderer.domElement.toDataURL('image/jpeg', q);
  };
  return { w: renderer.domElement.width, h: renderer.domElement.height, dpr: window.devicePixelRatio };
})()`;

async function main() {
  const o = parseArgs(process.argv);
  const outDir = resolve(o.out);
  mkdirSync(outDir, { recursive: true });
  const work = join(outDir, '_frames');
  rmSync(work, { recursive: true, force: true });
  for (const v of o.views) mkdirSync(join(work, v), { recursive: true });
  const views = Object.fromEntries(o.views.map((v) => [v, VIEWS[v]]));
  for (const v of o.views) if (!VIEWS[v]) throw new Error(`unknown view ${v}`);

  const { default: puppeteer } = await import(o.puppeteer);
  const browser = await puppeteer.launch({
    executablePath: o.chrome,
    headless: true,
    args: ['--no-sandbox', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--mute-audio',
      '--allow-file-access-from-files', '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
      `--window-size=${o.width},${o.height}`],
    defaultViewport: { width: o.width, height: o.height, deviceScaleFactor: 1 },
  });
  const errors = [];
  try {
    const page = await browser.newPage();
    page.on('pageerror', (e) => errors.push(String(e && e.message ? e.message : e)));
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    if (o.seed) {
      await page.evaluateOnNewDocument(`(() => { let a = ${Math.floor(o.seed) >>> 0} || 1; Math.random = function () {
        a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; })();`);
    }
    const u = new URL(o.url);
    u.searchParams.set('stats', '');
    u.searchParams.set('simmanual', '');
    u.searchParams.set('simhz', String(o.simhz));
    await page.goto(u.toString(), { waitUntil: 'load' });
    await page.waitForFunction('Boolean(window.__island && window.__island.game)', { timeout: 60000 });
    await page.evaluate(`(() => { window.__island.game.startMatch({ discipline: ${JSON.stringify(o.mode)}, controlMode: 'ai_vs_ai',
      soundEnabled: false, pointsToWin: 21, setsToWin: 2, difficulty: 'open' });
      for (const id of ['hud-root', 'menu-root']) { const el = document.getElementById(id); if (el) el.style.display = 'none'; } })()`);
    const canvas = await page.evaluate(PAGE_HELPERS);
    if (canvas.w !== o.width || canvas.h !== o.height) throw new Error(`canvas is ${canvas.w}x${canvas.h}, expected ${o.width}x${o.height}`);

    const dt = 1 / o.simhz;
    const per = Math.round(o.simhz / o.fps);
    const nFrames = Math.round(o.seconds * o.fps);
    const W = o.width, Hh = o.height;
    let simUsed = 0;
    let attempt = 0;
    let accepted = null;
    while (!accepted && simUsed < o.maxSim) {
      attempt++;
      const st = await page.evaluate(`window.__vm.stepUntilRally(${dt}, ${Math.round(o.maxSim * o.simhz)}, ${per})`);
      simUsed = st.elapsed;
      if (st.phase !== 'rally') break;
      const frames = [];
      let ok = true;
      for (let i = 0; i < (o.preview ? 1 : nFrames); i++) {
        const tr = await page.evaluate(`window.__vm.truth(${JSON.stringify(views)}, ${W}, ${Hh})`);
        if (tr.phase !== 'rally') { ok = false; break; }
        for (const v of o.views) {
          const url = await page.evaluate(`window.__vm.render(${JSON.stringify(views[v])}, ${W}, ${Hh}, ${o.quality})`);
          writeFileSync(join(work, v, `${String(i).padStart(5, '0')}.jpg`), Buffer.from(url.split(',')[1], 'base64'));
        }
        frames.push({ i, t: i / o.fps, ...tr });
        await page.evaluate(`window.__vm.stepFrames(${per}, ${dt})`);
      }
      if (!ok) {
        console.error(`[selftest] rally ${attempt} ended after ${frames.length} frames (sim ${simUsed.toFixed(1)} s), next one`);
        // step out of the point (celebration / replay) before looking for the next rally
        await page.evaluate(`(() => { let k = 0; while (window.__island.game.phase === 'rally' && k < 240 * 30) { window.__vm.stepFrames(1, ${dt}); k++; } })()`);
        for (const v of o.views) for (const f of readdirSync(join(work, v))) rmSync(join(work, v, f));
        continue;
      }
      // the near player has to run: path length of the pelvis over the clip
      let run = 0;
      for (let k = 1; k < frames.length; k++) {
        const a = frames[k - 1].players[0].pelvis, b = frames[k].players[0].pelvis;
        run += Math.hypot(b.x - a.x, b.z - a.z);
      }
      if (!o.preview && run < o.minRun) {
        console.error(`[selftest] rally ${attempt}: near player ran only ${run.toFixed(1)} m, next one`);
        for (const v of o.views) for (const f of readdirSync(join(work, v))) rmSync(join(work, v, f));
        continue;
      }
      accepted = { frames, run, attempt, simStart: frames[0].elapsed };
    }
    if (!accepted) throw new Error(`no ${o.seconds} s rally found in ${o.maxSim} s of play`);

    const cameras = {};
    for (const v of o.views) cameras[v] = await page.evaluate(`(() => { window.__vm.setView(${JSON.stringify(views[v])}, ${W}, ${Hh}); return window.__vm.cameraTruth(${W}, ${Hh}); })()`);
    const truth = {
      format: 'island-videomatch-truth', version: 1, url: o.url, mode: o.mode, seed: o.seed, fps: o.fps, simhz: o.simhz,
      width: W, height: Hh, simStart: accepted.simStart, nearRunMetres: accepted.run, rallyAttempt: accepted.attempt,
      views: Object.fromEntries(o.views.map((v) => [v, { ...views[v], camera: cameras[v], video: `${v}.mp4` }])),
      playerIds: accepted.frames[0].players.map((p) => ({ id: p.id, team: p.team })),
      frames: accepted.frames, pageErrors: errors,
    };
    writeFileSync(join(outDir, 'truth.json'), JSON.stringify(truth));
    for (const v of o.views) {
      const mp4 = join(outDir, `${v}.mp4`);
      const r = spawnSync(o.ffmpeg, ['-y', '-loglevel', 'error', '-framerate', String(o.fps), '-i', join(work, v, '%05d.jpg'),
        '-c:v', 'libx264', '-preset', 'medium', '-crf', '16', '-pix_fmt', 'yuv420p', '-r', String(o.fps), '-movflags', '+faststart', mp4], { stdio: 'inherit' });
      if (r.status !== 0) throw new Error(`ffmpeg failed for ${v}`);
    }
    if (!o.preview) rmSync(work, { recursive: true, force: true });
    console.log(JSON.stringify({ ok: true, out: outDir, frames: accepted.frames.length, nearRunMetres: +accepted.run.toFixed(2),
      simStart: +accepted.simStart.toFixed(2), attempts: accepted.attempt, pageErrors: errors.length }));
  } finally {
    await browser.close();
  }
}

main().catch((e) => {
  console.error(e && e.stack ? e.stack : e);
  process.exit(1);
});
