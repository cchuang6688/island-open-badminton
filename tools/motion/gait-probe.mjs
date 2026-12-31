#!/usr/bin/env node
// Gait probe (r3 diagnosis): runs an AI-vs-AI rally headless, steps the simulation itself at 1/240 s and
// records, every live frame and for every player, the pose TARGET (computeTargetPose output, before
// smoothing / IK), the FINAL rig angles (after contact IK, foot-lock IK, N4 limits), the run branch the
// target pose took, foot states and joint world positions. Optionally renders contact-sheet frames from
// side / front / broadcast-rear-high cameras.
//
//   node tools/motion/gait-probe.mjs --chrome PATH --url file://$PWD/dist/index.html --mode MS --seed 1 \
//        --seconds 60 [--motion SPEC] --out /tmp/probe-MS-s1 [--shots shots.json]
//
// Writes OUT.f32 (Float32 rows), OUT.json (column names, meta). With --shots FILE (JSON list of
// {t, pid, view, name}) also renders those frames to OUT-<name>.jpg. Puppeteer from /home/claude/chrome.
// Changes nothing in the game: it only wraps computeTargetPose to read its result.
import { writeFileSync, readFileSync, openSync, writeSync, closeSync } from 'node:fs';

const PUPPETEER = process.env.PUPPETEER_PATH || '/home/claude/chrome/node_modules/puppeteer/lib/esm/puppeteer/puppeteer.js';
const puppeteer = (await import(PUPPETEER)).default;

const a = process.argv.slice(2);
const opt = (k, d) => {
  const i = a.indexOf(k);
  return i >= 0 ? a[i + 1] : d;
};
const chrome = opt('--chrome', '/root/.cache/puppeteer/chrome/linux-131.0.6778.204/chrome-linux64/chrome');
const base = opt('--url');
const mode = opt('--mode', 'MS');
const seed = Number(opt('--seed', '1'));
const seconds = Number(opt('--seconds', '60'));
const motion = opt('--motion', null);
const out = opt('--out', '/tmp/gait-probe');
const shotsFile = opt('--shots', null);
const char = opt('--char', null);
const hz = 240;
if (!base) throw new Error('--url required');

const u = new URL(base);
u.searchParams.set('stats', '');
u.searchParams.set('simhz', String(hz));
u.searchParams.set('simmanual', '');
if (motion) u.searchParams.set('motion', motion);
if (char) u.searchParams.set('char', char);

const shots = shotsFile ? JSON.parse(readFileSync(shotsFile, 'utf8')) : [];

const browser = await puppeteer.launch({
  executablePath: chrome,
  headless: true,
  args: ['--no-sandbox', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist',
    '--allow-file-access-from-files', '--window-size=960,540', '--mute-audio'],
  defaultViewport: { width: 960, height: 540 },
});
const errors = [];
try {
  const page = await browser.newPage();
  page.on('pageerror', (e) => errors.push(String(e)));
  if (seed) {
    await page.evaluateOnNewDocument(`(() => { let a = ${seed >>> 0} || 1; Math.random = function () {
      a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; })();`);
  }
  await page.goto(u.toString(), { waitUntil: 'load' });
  if (process.env.GP_FLAGS) await page.evaluate((f) => { for (const k of f.split(',')) window[k] = true; }, process.env.GP_FLAGS);
  await page.waitForFunction('Boolean(window.__island && window.__island.game && window.__island.motion)', { timeout: 60000 });
  const cols = await page.evaluate((mode) => {
    const I = window.__island;
    // no render loop between our steps (it can draw random numbers and depends on wall-clock frame
    // timing): the probe renders its own contact-sheet frames, so runs are reproducible
    window.requestAnimationFrame = () => 0;
    if (I.game.rafId) cancelAnimationFrame(I.game.rafId);
    I.game.startMatch({ discipline: mode, controlMode: 'ai_vs_ai', soundEnabled: false, pointsToWin: 21, setsToWin: 2, difficulty: 'open' });
    if (I.stats) I.stats.reset();
    I.motion.clear();
    const CH = ['bodyY', 'bodyPitch', 'bodyYaw', 'bodyRoll', 'torsoPitch', 'torsoYaw', 'torsoRoll', 'headPitch', 'headYaw',
      'lShX', 'lShY', 'lShZ', 'lElX', 'rShX', 'rShY', 'rShZ', 'rElX', 'rElY', 'rWristX', 'rWristY', 'rWristZ',
      'lHipX', 'lHipZ', 'lKneeX', 'lAnkleX', 'lAnkleZ', 'rHipX', 'rHipZ', 'rKneeX', 'rAnkleX', 'rAnkleZ'];
    const J = ['pelvis', 'chest', 'head', 'lShoulder', 'lElbow', 'lHand', 'rShoulder', 'rElbow', 'rWrist', 'racketTip',
      'lHip', 'lKnee', 'lAnkle', 'lSole', 'rHip', 'rKnee', 'rAnkle', 'rSole'];
    const STATES = ['idle', 'run', 'split_step', 'prep_overhead', 'prep_backhand', 'prep_lunge', 'swing_overhead', 'swing_smash',
      'swing_forehand', 'swing_backhand', 'swing_underhand_lunge', 'swing_net_touch', 'swing_serve', 'jump_smash', 'dive', 'celebrate', 'dejected'];
    const cols = ['t', 'pid', 'state', 'branch', 'speed', 'lvx', 'lvz', 'lax', 'laz', 'runCycle', 'pattern', 'recovery', 'upperPrepW',
      'lStep', 'lProg', 'rStep', 'rProg', 'lLocked', 'rLocked', 'legIkBlend', 'facingYaw', 'px', 'py', 'pz', 'lAncX', 'lAncZ', 'rAncX', 'rAncZ',
      'brake', 'gender', 'lSrc', 'rSrc'];
    for (const c of CH) cols.push('f_' + c);
    for (const c of CH) cols.push('t_' + c);
    for (const j of J) cols.push(j + '_x', j + '_y', j + '_z');
    const players = () => [...I.game.nearPlayers, ...I.game.farPlayers];
    const wrap = (p) => {
      if (p.__gpWrapped) return;
      p.__gpWrapped = true;
      const orig = p.computeTargetPose;
      p.computeTargetPose = function (dt, hs) {
        const pose = orig.call(this, dt, hs);
        this.__gpTarget = { ...pose };
        // replicate the run-branch decision of computeTargetPose 'run' (velocity / accel in character frame)
        let br = 0;
        if (this.animState === 'run') {
          const cosY = Math.cos(this.facingYaw), sinY = Math.sin(this.facingYaw);
          const lvx = this.vel.x * cosY - this.vel.z * sinY;
          const lvz = this.vel.x * sinY + this.vel.z * cosY;
          const chasse = Math.abs(lvx) > Math.abs(lvz) * 1.08;
          const retreat = !chasse && lvz < -0.45;
          br = this.brakeHoldTimer > 0 ? 1 : chasse ? 2 : retreat ? 3 : hs < 2.35 ? 5 : 4;
        }
        this.__gpBranch = br;
        return pose;
      };
    };
    window.__gp = { CH, J, STATES, cols, players, wrap, buf: [] };
    window.__gp.sample = (t) => {
      const G = window.__gp;
      const ps = players();
      ps.forEach((p, pid) => {
        G.wrap(p);
        const pr = p.getMotionProbe(true);
        const cosY = Math.cos(p.facingYaw), sinY = Math.sin(p.facingYaw);
        const row = [t, pid, STATES.indexOf(pr.state), p.__gpBranch ?? 0, Math.hypot(p.vel.x, p.vel.z),
          p.vel.x * cosY - p.vel.z * sinY, p.vel.x * sinY + p.vel.z * cosY,
          p.smoothedAccel.x * cosY - p.smoothedAccel.y * sinY, p.smoothedAccel.x * sinY + p.smoothedAccel.y * cosY,
          p.runCycle, pr.pattern ? 1 : 0, p.footPattern && p.footPattern.recovery ? 1 : 0, p.upperPrepBlend,
          p.leftFoot.stepping ? 1 : 0, p.leftFoot.progress, p.rightFoot.stepping ? 1 : 0, p.rightFoot.progress,
          pr.feet.l.locked ? 1 : 0, pr.feet.r.locked ? 1 : 0, pr.legIkBlend, p.facingYaw, pr.pelvis.x, pr.pelvis.y, pr.pelvis.z,
          p.leftFoot.worldPos.x, p.leftFoot.worldPos.z, p.rightFoot.worldPos.x, p.rightFoot.worldPos.z,
          p.brakeHoldTimer, p.palette && p.palette.gender === 'W' ? 1 : 0, p.leftFoot.src ?? -1, p.rightFoot.src ?? -1];
        for (const c of CH) row.push(pr.pose[c] ?? NaN);
        const tg = p.__gpTarget || {};
        for (const c of CH) row.push(tg[c] ?? NaN);
        for (const j of J) {
          const v = pr.joints[j];
          row.push(v.x, v.y, v.z);
        }
        G.buf.push(...row);
      });
    };
    for (const p of players()) window.__gp.wrap(p);
    return cols;
  }, mode);

  const fd = openSync(out + '.f32', 'w');
  let rows = 0;
  const totalFrames = Math.round(seconds * hz);
  const shotByFrame = new Map();
  for (const s of shots) {
    const f = Math.round(s.t * hz);
    if (!shotByFrame.has(f)) shotByFrame.set(f, []);
    shotByFrame.get(f).push(s);
  }
  let frame = 0;
  while (frame < totalFrames) {
    const nextShot = [...shotByFrame.keys()].filter((f) => f > frame).sort((x, y) => x - y)[0];
    const n = Math.min(hz, totalFrames - frame, nextShot != null ? nextShot - frame : Infinity);
    const b64 = await page.evaluate((n, frame, hz) => {
      const I = window.__island;
      const G = window.__gp;
      G.buf = [];
      for (let i = 0; i < n; i++) {
        I.game.stepFrame(1 / hz);
        const t = (frame + i + 1) / hz;
        if (I.game.phase === 'rally') G.sample(t);
      }
      const f = new Float32Array(G.buf);
      const bytes = new Uint8Array(f.buffer);
      let s = '';
      for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      return btoa(s);
    }, n, frame, hz);
    const buf = Buffer.from(b64, 'base64');
    writeSync(fd, buf);
    rows += buf.length / 4 / cols.length;
    frame += n;
    for (const s of process.env.GP_NORENDER ? [] : shotByFrame.get(frame) || []) {
      const jpg = await page.evaluate((s) => {
        const I = window.__island;
        const g = I.game;
        const p = window.__gp.players()[s.pid];
        const pr = p.getMotionProbe(true);
        // rendering and Object3D uuids draw random numbers: keep the seeded simulation stream untouched
        const R = Math.random;
        let k = 12345;
        Math.random = () => ((k = (k * 16807) % 2147483647) / 2147483647);
        const cam = window.__gpCam || (window.__gpCam = g.dynamicCam.camera.clone());
        cam.aspect = 960 / 540;
        cam.fov = s.fov || 30;
        const px = pr.pelvis.x, pz = pr.pelvis.z;
        // travel direction (or facing) for side / front views
        let dx = s.dirX, dz = s.dirZ;
        if (dx == null) { dx = Math.sin(p.facingYaw); dz = Math.cos(p.facingYaw); }
        const n = Math.hypot(dx, dz) || 1; dx /= n; dz /= n;
        const dist = s.dist || 5.2;
        const ty = 0.85;
        if (s.view === 'side') cam.position.set(px - dz * dist, 0.95, pz + dx * dist);
        else if (s.view === 'front') cam.position.set(px + dx * dist, 0.95, pz + dz * dist);
        else { // broadcast rear-high: behind the near baseline (+z side), elevated
          cam.fov = s.fov || 24;
          cam.position.set(px * 0.3, 6.5, 13.5);
        }
        cam.updateProjectionMatrix();
        cam.lookAt(px, s.view === 'tv' ? 0.7 : ty, pz);
        cam.updateMatrixWorld(true);
        const r = g.renderer;
        // the render refreshes every world matrix; the simulation reads some of them between its own
        // updates, so restore them afterwards (otherwise a rendered frame changes the rally)
        const saved = [];
        g.scene.traverse((o) => saved.push([o, o.matrixWorld.clone(), o.matrixWorldNeedsUpdate]));
        try {
          r.setSize(960, 540, false);
          r.render(g.scene, cam);
          return r.domElement.toDataURL('image/jpeg', 0.9);
        } finally {
          Math.random = R;
          for (const [o, m, f] of saved) {
            o.matrixWorld.copy(m);
            o.matrixWorldNeedsUpdate = f;
          }
        }
      }, s);
      writeFileSync(`${out}-${s.name}.jpg`, Buffer.from(jpg.split(',')[1], 'base64'));
    }
  }
  closeSync(fd);
  const meta = await page.evaluate(() => {
    const I = window.__island;
    const st = I.stats;
    return { flags: window.__islandMotion ? window.__islandMotion.flags : null, shots: st ? st.shots.length : null,
      rallies: st ? st.rallies.length : null, players: window.__gp.players().map((p) => ({ team: p.team, gender: p.palette.gender, h: p.heightScale })),
      states: window.__gp.STATES };
  });
  writeFileSync(out + '.json', JSON.stringify({ cols, rows, hz, mode, seed, seconds, motion, url: u.toString(), errors, ...meta }, null, 1));
  console.log(JSON.stringify({ out, rows, errors: errors.length, shots: meta.shots }));
} finally {
  await browser.close();
}
