#!/usr/bin/env node
/**
 * M3 footwork check (no browser, no node_modules).
 *
 * Compiles the pure footwork modules (FootworkProfile, FootworkPlanner, MovementModel, MotionConfig)
 * with the repo's own `node_modules/.bin/tsc` (falls back to a global `tsc`) into a temp dir, maps the `three` import to a tiny Vector3/MathUtils shim
 * (only the handful of methods the planner uses), then plans real patterns and measures the pelvis:
 *   - FH rear 2.6 m (pattern time 1.05 s, plus a roomier budget) vs the legacy smoothstep
 *   - FH rear after a split step (loaded-foot first push) and re-planned while moving
 *   - net lunge (approach) + RECOVER_FROM_NET (hop / drag / step-in), RECOVER_FROM_REAR, SIDE_RETURN
 * and prints PASS/FAIL against motion-model-plan section 8.
 *
 *   node tools/motion/check-footwork.mjs
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const out = '/tmp/m3-footwork-check';
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const srcs = [
  'src/characters/FootworkProfile.ts',
  'src/characters/FootworkPlanner.ts',
  'src/characters/M6TimingParams.ts',
  'src/characters/M6FootworkParams.ts',
  'src/characters/MotionConfig.ts',
  'src/engine/MovementModel.ts',
].map((f) => join(repo, f));
// N0: use the repo's TypeScript (a clean environment has no global tsc)
const localTsc = join(repo, 'node_modules', '.bin', process.platform === 'win32' ? 'tsc.cmd' : 'tsc');
const tscBin = existsSync(localTsc) ? localTsc : 'tsc';
try {
  execFileSync(
    tscBin,
    ['--outDir', out, '--rootDir', join(repo, 'src'), '--module', 'esnext', '--target', 'es2022', '--skipLibCheck', ...srcs],
    { stdio: 'pipe' }
  );
} catch {
  // `three` has no types here: type errors are expected, the JS is still emitted
}

// three shim: only what FootworkPlanner touches
const shim = `
export class Vector3 {
  constructor(x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z; }
  set(x, y, z) { this.x = x; this.y = y; this.z = z; return this; }
  setY(y) { this.y = y; return this; }
  copy(v) { this.x = v.x; this.y = v.y; this.z = v.z; return this; }
  clone() { return new Vector3(this.x, this.y, this.z); }
  add(v) { this.x += v.x; this.y += v.y; this.z += v.z; return this; }
  addScaledVector(v, s) { this.x += v.x * s; this.y += v.y * s; this.z += v.z * s; return this; }
  subVectors(a, b) { this.x = a.x - b.x; this.y = a.y - b.y; this.z = a.z - b.z; return this; }
  multiplyScalar(s) { this.x *= s; this.y *= s; this.z *= s; return this; }
  dot(v) { return this.x * v.x + this.y * v.y + this.z * v.z; }
  length() { return Math.hypot(this.x, this.y, this.z); }
  distanceTo(v) { return Math.hypot(this.x - v.x, this.y - v.y, this.z - v.z); }
  lerpVectors(a, b, t) { this.x = a.x + (b.x - a.x) * t; this.y = a.y + (b.y - a.y) * t; this.z = a.z + (b.z - a.z) * t; return this; }
  equals(v) { return v.x === this.x && v.y === this.y && v.z === this.z; }
}
export const MathUtils = { clamp: (v, a, b) => Math.max(a, Math.min(b, v)) };
`;
writeFileSync(join(out, 'three-shim.js'), shim);

const walk = (d) =>
  readdirSync(d).flatMap((f) => {
    const p = join(d, f);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith('.js') ? [p] : [];
  });
for (const f of walk(out)) {
  if (f.endsWith('three-shim.js')) continue;
  let js = readFileSync(f, 'utf8');
  js = js.replace(/from 'three'/g, `from '${pathToFileURL(join(out, 'three-shim.js')).href}'`);
  js = js.replace(/from '(\.{1,2}\/[^']+?)'/g, (m, p) => (p.endsWith('.js') ? m : `from '${p}.js'`));
  writeFileSync(f, js);
}

const imp = (p) => import(pathToFileURL(join(out, p)).href);
const MC = await imp('characters/MotionConfig.js');
const FP = await imp('characters/FootworkPlanner.js');
const MM = await imp('engine/MovementModel.js');
// N0: lunge stance / net recovery are checked against the app's own M6 timing targets (+-15 %), which come from
// CC's match-video measurements, instead of the hard-coded lab values (0.6-0.7 s / 0.8-1.0 s)
const M6 = (await imp('characters/M6TimingParams.js')).M6_TIMING_PARAMS;
// N3: `--motion SPEC` (e.g. r1, -n3) checks another flag set; default = the game defaults (n3 on)
{
  const i = process.argv.indexOf('--motion');
  if (i > 0 && process.argv[i + 1]) MC.setMotionFlags(process.argv[i + 1], false);
}
const FLAG_SPEC = Object.entries(MC.getMotionFlags()).filter(([, v]) => v).map(([k]) => k).join(',') || 'legacy';
const N3 = MC.motionOn('m6') && MC.motionOn('n3');
console.log(`motion flags: ${Object.entries(MC.getMotionFlags()).filter(([, v]) => v).map(([k]) => k).join(',')} (net recovery: ${N3 ? 'N3 match timing' : 'R1'})`);
const TOL = 0.15;
const band = (target) => [target * (1 - TOL), target * (1 + TOL)];
const [stanceLo, stanceHi] = band(M6.lungeStanceTarget);
const [recLo, recHi] = band(M6.netRecoveryTarget);
const [firstLo, firstHi] = band(M6.netRecoveryFirstStep);
const { Vector3 } = await import(pathToFileURL(join(out, 'three-shim.js')).href);

const LIM = MM.MOVE_PROFILE.sim; // vmax 3.8, accel 10, decel 15
const DT = 1 / 240;
const TETHER = 0.96;
const TETHER_LUNGE = 1.18;
const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok, detail });
};
const f2 = (x) => (Number.isFinite(x) ? x.toFixed(2) : String(x));

/** Sample the pelvis of a pattern; speeds/accels from finite differences of the sampled path */
function trace(pat) {
  const T = pat.totalTime;
  const n = Math.ceil(T / DT);
  const pos = [];
  const o = new Vector3();
  for (let i = 0; i <= n; i++) {
    FP.samplePatternBody(pat, Math.min(T, i * DT), o);
    pos.push({ x: o.x, z: o.z, t: Math.min(T, i * DT) });
  }
  const vel = [];
  for (let i = 0; i < n; i++) vel.push({ x: (pos[i + 1].x - pos[i].x) / DT, z: (pos[i + 1].z - pos[i].z) / DT, t: (i + 0.5) * DT });
  const speed = vel.map((v) => Math.hypot(v.x, v.z));
  let aMax = 0, aMaxT = 0, dMax = 0, dMaxT = 0, aTotMax = 0, startA = 0;
  const iMove = Math.max(0, speed.findIndex((v) => v > 0.01) - 1);
  const tMove = iMove * DT;
  let a0 = 0;
  for (let i = 0; i + 1 < vel.length; i++) {
    const t = (i + 1) * DT;
    const ds = (speed[i + 1] - speed[i]) / DT; // tangential
    const at = Math.hypot(vel[i + 1].x - vel[i].x, vel[i + 1].z - vel[i].z) / DT; // full vector
    if (ds > aMax) { aMax = ds; aMaxT = t; }
    if (-ds > dMax) { dMax = -ds; dMaxT = t; }
    aTotMax = Math.max(aTotMax, at);
    if (t >= tMove && t <= tMove + 0.15) startA = Math.max(startA, at);
    if (i === iMove + 2) a0 = at;
  }
  const vAt = (t) => speed[Math.max(0, Math.min(speed.length - 1, Math.round(t / DT - 0.5)))];
  return { pos, vel, speed, aMax, aMaxT, dMax, dMaxT, aTotMax, startA, a0, tMove, vAt, T };
}

/** Planted-foot distance from the pelvis over the pattern (foot slide proxy: IK tether drags a foot past it) */
function footTether(pat, tr, feet0, tetherAt = () => TETHER) {
  const feet = { L: { ...feet0.L }, R: { ...feet0.R } };
  let worst = -Infinity;
  let worstT = -1;
  const steps = pat.steps.map((s) => ({ ...s }));
  for (const p of tr.pos) {
    for (const f of ['L', 'R']) {
      const flying = steps.some((s) => s.foot === f && p.t >= s.start && p.t < s.start + s.duration);
      for (const s of steps) if (s.foot === f && p.t >= s.start + s.duration) feet[f] = { x: s.target.x, z: s.target.z };
      if (flying) continue;
      const d = Math.hypot(feet[f].x - p.x, feet[f].z - p.z) - tetherAt(p.t);
      if (d > worst || worstT < 0) { worst = d; worstT = p.t; }
    }
  }
  return { worst, worstT };
}

function perStep(pat, tr, label) {
  console.log(`  ${label}: ${pat.zone}, ${pat.steps.length} steps, T=${f2(pat.totalTime)} s` +
    (pat.profile ? `, pulse amp used ${(pat.profile.ampUsed * 100).toFixed(1)}%, start ramp ${pat.profile.rampUsed} s, limitScale ${f2(pat.profile.limitScale)}` : ' (legacy smoothstep)'));
  const strikes = pat.steps.map((s) => s.start + s.duration).sort((a, b) => a - b);
  const rows = [];
  for (let k = 0; k < pat.steps.length; k++) {
    const s = pat.steps[k];
    const t0 = s.start + s.duration;
    const nxt = strikes.find((x) => x > t0 + 1e-6);
    const t1 = nxt ?? pat.totalTime;
    const v0 = tr.vAt(t0), v1 = tr.vAt(Math.min(t1, pat.totalTime - DT));
    let dmin = Infinity, dmax = -Infinity, vmin = Infinity, vmax = 0, sum = 0, cnt = 0;
    for (let t = t0; t <= t1 + 1e-9; t += DT) {
      const v = tr.vAt(Math.min(t, pat.totalTime - DT));
      const chord = v0 + ((v1 - v0) * (t - t0)) / Math.max(1e-6, t1 - t0);
      dmin = Math.min(dmin, v - chord);
      dmax = Math.max(dmax, v - chord);
      vmin = Math.min(vmin, v); vmax = Math.max(vmax, v);
      sum += v; cnt++;
    }
    const mean = sum / Math.max(1, cnt);
    // detrended speed fluctuation inside this support phase (peak-to-peak around the strike-to-strike chord)
    const fl = t1 - t0 > 0.08 && mean > 0.5 ? (dmax - dmin) / mean : 0;
    rows.push({ fl });
    console.log(
      `    step ${k + 1} ${s.foot} ${s.kind.padEnd(7)} lift ${f2(s.start)} strike ${f2(t0)} | support ${f2(t0)}-${f2(t1)} s: v ${f2(v0)} -> min ${f2(vmin)} / max ${f2(vmax)} -> ${f2(v1)} m/s | `
    );
  }
  let peakV = 0, peakT = 0;
  tr.speed.forEach((v, i) => { if (v > peakV) { peakV = v; peakT = (i + 0.5) * DT; } });
  // per-step pulses: local speed maxima/minima (push-off peak -> strike braking dip -> next push)
  const dips = [];
  let lastMax = -1;
  let dir = 0;
  for (let i = 1; i < tr.speed.length; i++) {
    const dv = tr.speed[i] - tr.speed[i - 1];
    if (dv > 1e-4) {
      if (dir < 0 && lastMax >= 0) {
        const vmx = tr.speed[lastMax], vmn = tr.speed[i - 1];
        if (vmx > 0.5 && (vmx - vmn) / vmx > 0.01) dips.push({ tMax: (lastMax + 0.5) * DT, vmx, tMin: (i - 0.5) * DT, vmn, dip: (vmx - vmn) / vmx });
      }
      dir = 1;
    } else if (dv < -1e-4) {
      if (dir > 0) lastMax = i - 1;
      dir = -1;
    }
  }
  for (const d of dips) {
    const k = pat.steps.findIndex((s) => Math.abs(s.start + s.duration - d.tMax) < 0.12);
    console.log(`    pulse: peak ${f2(d.vmx)} m/s @${f2(d.tMax)} s -> strike-braking dip ${f2(d.vmn)} m/s @${f2(d.tMin)} s = ` +
      `${(d.dip * 100).toFixed(1)}% (+-${(d.dip * 50).toFixed(1)}%)${k >= 0 ? ` after the strike of step ${k + 1}` : ''}`);
  }
  if (!dips.length) console.log('    pulse: none (no per-step speed dip)');
  rows.dips = dips;
  console.log(
    `    peak speed ${f2(peakV)} m/s @${f2(peakT)} s | max speed-up ${f2(tr.aMax)} m/s^2 @${f2(tr.aMaxT)} s | max braking ${f2(tr.dMax)} m/s^2 @${f2(tr.dMaxT)} s | ` +
      `max |a| ${f2(tr.aTotMax)} | start-up: |a| at first motion (t=${f2(tr.tMove)}) ${f2(tr.a0)}, max over first 0.15 s ${f2(tr.startA)}`
  );
  const sp = tr.speed.filter((_, i) => i % 12 === 0).map((v) => f2(v)).join(' ');
  console.log(`    speed every 0.05 s: ${sp}`);
  return { rows, peakV };
}

// ---------------------------------------------------------------- scenarios
const near = { fwd: new Vector3(0, 0, -1), right: new Vector3(1, 0, 0) };
const splitFeet = (p) => ({ L: { x: p.x - 0.45, z: p.z }, R: { x: p.x + 0.45, z: p.z } });

function planRear(timeAvail, extra = {}) {
  const pos = new Vector3(0, 0, 3.7);
  // FH rear corner 2.6 m away (back-right for the near player)
  const goal = new Vector3(1.0, 0, 3.7 + Math.sqrt(2.6 * 2.6 - 1.0));
  const sf = splitFeet(pos);
  const feet = { L: new Vector3(sf.L.x, 0, sf.L.z), R: new Vector3(sf.R.x, 0, sf.R.z) };
  return FP.planFootwork({ pos, goal, ...near, timeAvail, limits: LIM, isFrontCourtContact: false, landBeforeContact: 0.14, feet, ...extra });
}

console.log('=== M3 footwork check (MoveLimits sim: vmax 3.8 m/s, accel 10, decel 15) ===\n');

// A. legacy vs M3 on the plan's FH rear 2.6 m / 1.05 s case
MC.setMotionFlags('legacy', false);
const legacy = planRear(1.05 / 0.85 + 0.14 - 0.0001);
const trL = trace(legacy);
console.log('A0. LEGACY (m3 off), FH rear 2.6 m');
perStep(legacy, trL, 'legacy');
MC.setMotionFlags(FLAG_SPEC, false); // back to the flag set under test (was 'new')

console.log('\nA1. M3, FH rear 2.6 m, pattern time 1.05 s (budget 1.05 s: no slack beyond the planner minimum)');
const pA = planRear(1.05 + 0.14);
const trA = trace(pA);
const resA = perStep(pA, trA, 'm3 1.05');
check('A1 start-up accel <= accel (FH rear 1.05 s)', trA.startA <= LIM.accel + 1e-6, `${f2(trA.startA)} <= ${LIM.accel}`);
check('A1 speed-up <= accel, braking <= decel, speed <= vmax', trA.aMax <= LIM.accel + 0.05 && trA.dMax <= LIM.decel + 0.05 && resA.peakV <= LIM.vmax + 0.01,
  `${f2(trA.aMax)}/${f2(trA.dMax)} m/s^2, ${f2(resA.peakV)} m/s`);
const visA = resA.rows.dips.filter((d) => d.dip >= 0.1).length;
check('A1 visible per-step fluctuation (>=2 strike dips of >=10%, i.e. >= +-5%)', visA >= 2, `${visA} steps (time-limited: amp ${f2(pA.profile.ampUsed * 100)}%)`);

console.log('\nA2. M3, FH rear 2.6 m, same budget that gave legacy 1.05 s (1.24 s): M3 planner takes slack');
const pB = planRear(1.05 / 0.85 + 0.14 - 0.0001);
const trB = trace(pB);
const resB = perStep(pB, trB, 'm3 roomy');
check('A2 start-up accel <= accel', trB.startA <= LIM.accel + 1e-6, `${f2(trB.startA)}`);
check('A2 speed-up <= accel, braking <= decel, speed <= vmax', trB.aMax <= LIM.accel + 0.05 && trB.dMax <= LIM.decel + 0.05 && resB.peakV <= LIM.vmax + 0.01,
  `${f2(trB.aMax)}/${f2(trB.dMax)} m/s^2, ${f2(resB.peakV)} m/s`);
const visB = resB.rows.dips.filter((d) => d.dip >= 0.1).length;
check('A2 visible per-step fluctuation (>=2 strike dips of >=10%, i.e. >= +-5%)', visB >= 2, `${visB} steps`);
const tB = footTether(pB, trB, splitFeet({ x: 0, z: 3.7 }));
check('A2 planted feet stay within IK tether (no slide)', tB.worst <= 0, `worst margin ${f2(tB.worst)} m vs tether ${TETHER} @${f2(tB.worstT)} s`);
const tL = footTether(legacy, trL, splitFeet({ x: 0, z: 3.7 }));
console.log(`    legacy tether margin for the same steps: ${f2(tL.worst)} m @${f2(tL.worstT)} s`);
console.log(`    legacy for comparison: T=${f2(legacy.totalTime)}, start-up |a| ${f2(trL.startA)} m/s^2, max speed-up ${f2(trL.aMax)} @${f2(trL.aMaxT)} s`);

console.log('\nA3. M3, FH rear after a split step: loaded (left) foot drives the first push');
const posS = new Vector3(0, 0, 3.7);
const pS = planRear(1.24, { pushFoot: new Vector3(-0.45, 0, 3.7) });
const trS = trace(pS);
perStep(pS, trS, 'loaded');
const d0 = { x: trS.pos[24].x - trS.pos[0].x, z: trS.pos[24].z - trS.pos[0].z };
const g0 = { x: pS.steps[0].bodyTo.x - posS.x, z: pS.steps[0].bodyTo.z - posS.z };
const ang = (Math.atan2(d0.x, d0.z) - Math.atan2(g0.x, g0.z)) * 57.3;
console.log(`    first 0.1 s pelvis heading vs planned line: ${ang.toFixed(1)} deg (toward +x = away from the loaded left foot)`);
check('A3 start-up accel <= accel (loaded start)', trS.startA <= LIM.accel + 1e-6, `${f2(trS.startA)}`);

console.log('\nA4. M3, re-planned while moving (2.4 m/s, 40 deg off the new line)');
const vMove = new Vector3(2.4 * Math.sin(0.7 + 0.36), 0, 2.4 * Math.cos(0.7 + 0.36));
const pM = planRear(1.24, { vel: vMove });
const trM = trace(pM);
perStep(pM, trM, 'moving');
const vStart = Math.hypot(trM.vel[0].x, trM.vel[0].z);
check('A4 continues from current speed (start speed within 25% of 2.4 m/s along path)', vStart > 2.4 * Math.cos(0.36) * 0.75, `start ${f2(vStart)} m/s`);
check('A4 max |a| <= decel (turn + speed change)', trM.aTotMax <= LIM.decel + 0.3, `${f2(trM.aTotMax)}`);

// B. net lunge + recovery
console.log('\nB1. M3, FH net lunge approach (~2.0 m) from base');
const basePos = new Vector3(0.2, 0, 3.75);
const netGoal = new Vector3(1.2, 0, 2.05); // ~1.97 m from base, a typical singles net lunge
const pN = FP.planFootwork({
  pos: basePos, goal: netGoal, ...near, timeAvail: 1.1, limits: LIM, isFrontCourtContact: true, landBeforeContact: 0.06,
  feet: { L: new Vector3(basePos.x - 0.45, 0, basePos.z), R: new Vector3(basePos.x + 0.45, 0, basePos.z) },
});
const trN = trace(pN);
perStep(pN, trN, 'net approach');
check('B1 start-up accel <= accel (net approach)', trN.startA <= LIM.accel + 1e-6, `${f2(trN.startA)}`);
const lungeStep = pN.steps[pN.steps.length - 1];
const lead = lungeStep.target;
// in the lunge stance the trailing foot sits ~0.54 m behind / 0.2 m left of the pelvis (lunge ideal)
const rearFootPos = new Vector3(netGoal.x - 0.2, 0, netGoal.z + 0.54);
// shin angle for the lead foot: pelvis lunge height ~0.50 m (hip ~0.46 m), thigh = shin = 0.41*1.07
{
  const L = 0.41 * 1.07, ank = 0.056 * 1.07;
  const hipH = 0.5, hipFwd = 0.08; // hip joint slightly ahead of the pelvis centre with the 0.44 rad lean
  const fore = FP.lungeLeadFore() - hipFwd;
  const dz = fore, dy = hipH - ank;
  const dist = Math.min(2 * L - 1e-3, Math.hypot(dz, dy));
  const half = Math.acos(dist / (2 * L));
  const toAnk = Math.atan2(dz, dy); // from vertical, forward positive
  const thigh = toAnk - half; // knee bends forward: thigh rotates further forward
  const kneeZ = L * Math.sin(toAnk + half), kneeY = hipH - L * Math.cos(toAnk + half);
  const shinDeg = Math.atan2(kneeZ - dz, kneeY - ank) * 57.3;
  void thigh;
  console.log(`    lead foot ${f2(FP.lungeLeadFore())} m ahead of pelvis -> front shin ${shinDeg.toFixed(1)} deg from vertical (+ = knee ahead of ankle); legacy 0.62 m`);
  check('B1 front shin near vertical (|angle| <= 15 deg)', Math.abs(shinDeg) <= 15, `${shinDeg.toFixed(1)} deg`);
}

const contactAfterStrike = 0.06; // M3 lunge lands heel first 0.06 s before contact
const stanceSoFar = contactAfterStrike + 0.16; // recovery starts at contact + 0.16 s
for (const [label, oppT] of [['hop (opp. reply in 0.6 s)', 0.6], ['drag (0.9 s)', 0.9], ['step-in (1.4 s)', 1.4]]) {
  console.log(`\nB2. M3 RECOVER_FROM_NET, rear foot ${label}`);
  const pR = FP.planRecovery({
    kind: 'net', pos: netGoal.clone(), goal: basePos.clone(), ...near, vel: new Vector3(0, 0, 0), limits: LIM,
    timeAvail: oppT, stanceSoFar, leftFoot: rearFootPos.clone(), rightFoot: lead.clone(),
  });
  const trR = trace(pR);
  perStep(pR, trR, 'net recovery');
  const stance = stanceSoFar + pR.leadLiftAt;
  const recovery = pR.totalTime - pR.hold;
  console.log(`    rear foot: ${pR.rearFoot}; hold ${f2(pR.hold)} s; lead foot lifts at +${f2(pR.leadLiftAt)} s -> lunge stance ${f2(stance)} s; ` +
    `push-off -> base ${f2(recovery)} s; strike -> base ${f2(stanceSoFar + pR.totalTime)} s`);
  check(`B2 ${pR.rearFoot}: lunge stance ${f2(stanceLo)}-${f2(stanceHi)} s (M6 target ${f2(M6.lungeStanceTarget)} +-15%)`, stance >= stanceLo && stance <= stanceHi, `${f2(stance)} s`);
  if (N3) {
    // N3: video events from the lead-foot push-off: b5 = first recovery step touchdown, b4 = next split-step landing
    // (the second recovery step puts both feet down = split-ready); base arrival only has to respect MoveLimits
    const push = pR.steps.find((st) => st.kind === 'push');
    const second = pR.steps[pR.steps.indexOf(push) + 1];
    const first = push.start + push.duration - pR.leadLiftAt;
    const ready = second.start + second.duration - pR.leadLiftAt;
    console.log(`    N3: push-off -> first recovery step down ${f2(first)} s, -> split-ready ${f2(ready)} s, -> base ${f2(pR.totalTime - pR.leadLiftAt)} s`);
    check(`B2 ${pR.rearFoot}: first recovery step ${f2(firstLo)}-${f2(firstHi)} s (M6 b5 ${f2(M6.netRecoveryFirstStep)} +-15%)`, first >= firstLo && first <= firstHi, `${f2(first)} s`);
    check(`B2 ${pR.rearFoot}: split-ready ${f2(recLo)}-${f2(recHi)} s (M6 b4 ${f2(M6.netRecoveryTarget)} +-15%)`, ready >= recLo && ready <= recHi, `${f2(ready)} s`);
  } else {
    check(`B2 ${pR.rearFoot}: recovery ${f2(recLo)}-${f2(recHi)} s (M6 target ${f2(M6.netRecoveryTarget)} +-15%)`, recovery >= recLo && recovery <= recHi, `${f2(recovery)} s`);
  }
  check(`B2 ${pR.rearFoot}: start-up accel <= accel`, trR.startA <= LIM.accel + 1e-6, `${f2(trR.startA)}`);
  check(`B2 ${pR.rearFoot}: speed-up/braking within limits`, trR.aMax <= LIM.accel + 0.05 && trR.dMax <= LIM.decel + 0.05, `${f2(trR.aMax)}/${f2(trR.dMax)}`);
  // lunge tether 1.18 m while the stroke animation lasts (until contact + 0.32 s = recovery clock 0.16 s)
  const tt = footTether(pR, trR, { L: rearFootPos, R: lead }, (t) => (t < 0.16 ? TETHER_LUNGE : TETHER));
  check(`B2 ${pR.rearFoot}: planted feet within IK tether`, tt.worst <= 0, `worst margin ${f2(tt.worst)} m @${f2(tt.worstT)} s`);
}

console.log('\nB3. M3 RECOVER_FROM_REAR (scissor landing at the FH rear corner -> base)');
const rearPos = new Vector3(1.0, 0, 6.1);
const pRR = FP.planRecovery({
  kind: 'rear', pos: rearPos, goal: new Vector3(0.1, 0, 3.8), ...near, vel: new Vector3(0, 0, 0), limits: LIM, timeAvail: 1.3,
  leftFoot: new Vector3(rearPos.x - 0.22, 0, rearPos.z + 0.34), rightFoot: new Vector3(rearPos.x + 0.22, 0, rearPos.z - 0.34),
});
const trRR = trace(pRR);
perStep(pRR, trRR, 'rear recovery');
check('B3 start-up accel <= accel', trRR.startA <= LIM.accel + 1e-6, `${f2(trRR.startA)}`);
const tRR = footTether(pRR, trRR, { L: { x: rearPos.x - 0.22, z: rearPos.z + 0.34 }, R: { x: rearPos.x + 0.22, z: rearPos.z - 0.34 } });
check('B3 planted feet within IK tether', tRR.worst <= 0, `worst margin ${f2(tRR.worst)} m`);

console.log('\nB4. M3 SIDE_RETURN (FH side lunge -> base)');
const sidePos = new Vector3(2.2, 0, 3.9);
const pSR = FP.planRecovery({
  kind: 'side', pos: sidePos, goal: new Vector3(0.1, 0, 3.8), ...near, vel: new Vector3(0, 0, 0), limits: LIM, timeAvail: 1.2,
  leftFoot: new Vector3(sidePos.x - 0.35, 0, sidePos.z), rightFoot: new Vector3(sidePos.x + 0.42, 0, sidePos.z),
});
const trSR = trace(pSR);
perStep(pSR, trSR, 'side return');
check('B4 start-up accel <= accel', trSR.startA <= LIM.accel + 1e-6, `${f2(trSR.startA)}`);
const tSR = footTether(pSR, trSR, { L: { x: sidePos.x - 0.35, z: sidePos.z }, R: { x: sidePos.x + 0.42, z: sidePos.z } });
check('B4 planted feet within IK tether', tSR.worst <= 0, `worst margin ${f2(tSR.worst)} m`);

console.log('\n=== PASS/FAIL vs plan section 8 ===');
for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}  [${r.detail}]`);
const fails = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - fails}/${results.length} checks pass`);
process.exitCode = fails ? 1 : 0;
