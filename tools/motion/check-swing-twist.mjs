#!/usr/bin/env node
/**
 * Numeric self-test for the M4 swing-twist math (src/characters/SwingTwist.ts) and a survey of the
 * racket-arm joint limits (src/characters/ArmLimits.ts) against the procedural rig's authored poses.
 *
 * Usage:  node tools/motion/check-swing-twist.mjs
 * Transpiles the two pure TS helpers with the global `tsc` into a temp dir (no three.js / node_modules
 * needed) and exits non-zero on any failure.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const out = mkdtempSync(join(tmpdir(), 'm4-swing-twist-'));
execFileSync(
  'tsc',
  [
    '--outDir', out, '--target', 'ES2022', '--module', 'ESNext', '--moduleResolution', 'bundler',
    '--strict', '--skipLibCheck',
    join(root, 'src/characters/SwingTwist.ts'),
    join(root, 'src/characters/ArmLimits.ts'),
  ],
  { stdio: 'inherit', cwd: out }
);
writeFileSync(join(out, 'package.json'), '{"type":"module"}');
const ST = await import(pathToFileURL(join(out, 'SwingTwist.js')).href);
const { RACKET_ARM_LIMITS: L } = await import(pathToFileURL(join(out, 'ArmLimits.js')).href);

// ---------------------------------------------------------------------------------------------
let failures = 0;
let checks = 0;
const fail = (msg) => {
  failures++;
  if (failures <= 20) console.error('FAIL', msg);
};
const check = (cond, msg) => {
  checks++;
  if (!cond) fail(msg);
};

// Deterministic PRNG (mulberry32)
let seed = 0x4d34;
const rand = () => {
  seed |= 0;
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const gauss = () => Math.sqrt(-2 * Math.log(rand() + 1e-12)) * Math.cos(2 * Math.PI * rand());
const randQuat = () => {
  const q = { x: gauss(), y: gauss(), z: gauss(), w: gauss() };
  const n = Math.hypot(q.x, q.y, q.z, q.w);
  return { x: q.x / n, y: q.y / n, z: q.z / n, w: q.w / n };
};
const randAxis = () => {
  const v = { x: gauss(), y: gauss(), z: gauss() };
  const n = Math.hypot(v.x, v.y, v.z);
  return { x: v.x / n, y: v.y / n, z: v.z / n };
};
const I = () => ({ x: 0, y: 0, z: 0, w: 1 });
/** rotation distance between two unit quaternions (rad), sign-agnostic */
const qDist = (a, b) => {
  const d = Math.min(1, Math.abs(a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w));
  return 2 * Math.acos(d);
};
const dot = (a, b) => a.x * b.x + a.y * b.y + a.z * b.z;
const len = (a) => Math.hypot(a.x, a.y, a.z);
const vecAngle = (a, b) => Math.acos(Math.max(-1, Math.min(1, dot(a, b) / (len(a) * len(b)))));
/** three.js Euler 'XYZ' -> quaternion (as Object3D.rotation.set(x, y, z) in the procedural rig) */
const euler = (x, y, z) => {
  const c1 = Math.cos(x / 2), c2 = Math.cos(y / 2), c3 = Math.cos(z / 2);
  const s1 = Math.sin(x / 2), s2 = Math.sin(y / 2), s3 = Math.sin(z / 2);
  return {
    x: s1 * c2 * c3 + c1 * s2 * s3,
    y: c1 * s2 * c3 - s1 * c2 * s3,
    z: c1 * c2 * s3 + s1 * s2 * c3,
    w: c1 * c2 * c3 - s1 * s2 * s3,
  };
};
const mul = (a, b) => ST.quatMul(I(), a, b);
const conj = (a) => ST.quatConj(I(), a);
const EPS = 1e-9;

// ---------------------------------------------------------------------------------------------
// 1. Swing-twist decomposition on random quaternions / random axes
let maxRecon = 0, maxRecon2 = 0, maxTwistOff = 0, maxSwingOn = 0, maxAngleErr = 0;
const N = 20000;
for (let i = 0; i < N; i++) {
  const q = randQuat();
  const a = i % 4 === 0 ? { x: 0, y: -1, z: 0 } : randAxis();
  const swing = I();
  const twist = I();
  const ang = ST.swingTwist(q, a, swing, twist);
  // q = swing * twist
  const e1 = qDist(mul(swing, twist), q);
  // q = twist * swing' with swing' = twist^-1 * q
  const swing2 = mul(conj(twist), q);
  const e2 = qDist(mul(twist, swing2), q);
  // twist vector part is parallel to the axis, swing vector parts perpendicular to it
  const tv = { x: twist.x, y: twist.y, z: twist.z };
  const tOff = Math.hypot(tv.x - a.x * dot(tv, a), tv.y - a.y * dot(tv, a), tv.z - a.z * dot(tv, a));
  const sOn = Math.max(Math.abs(dot(swing, a)), Math.abs(dot(swing2, a)));
  // the twist leaves the axis fixed and the swing moves the axis exactly like q does
  const ta = ST.rotateVec(twist, a, { x: 0, y: 0, z: 0 });
  const qa = ST.rotateVec(q, a, { x: 0, y: 0, z: 0 });
  const sa = ST.rotateVec(swing, a, { x: 0, y: 0, z: 0 });
  // returned angle matches the twist quaternion and twistAngle()
  const angErr = Math.max(
    qDist(ST.quatAxisAngle(I(), a, ang), twist),
    Math.abs(ST.twistAngle(q, a) - ang) > Math.PI ? 0 : Math.abs(ST.twistAngle(q, a) - ang)
  );
  maxRecon = Math.max(maxRecon, e1);
  maxRecon2 = Math.max(maxRecon2, e2);
  maxTwistOff = Math.max(maxTwistOff, tOff);
  maxSwingOn = Math.max(maxSwingOn, sOn);
  maxAngleErr = Math.max(maxAngleErr, angErr);
  check(e1 < 1e-6, `swing*twist != q (${e1})`);
  check(e2 < 1e-6, `twist*swing' != q (${e2})`);
  check(tOff < 1e-6, `twist axis not the bone axis (${tOff})`);
  check(sOn < 1e-6, `swing has a component along the bone axis (${sOn})`);
  check(vecAngle(ta, a) < 1e-6, 'twist moves the bone axis');
  check(vecAngle(sa, qa) < 1e-6, 'swing does not reproduce the bone direction');
  check(angErr < 1e-6, `twist angle mismatch (${angErr})`);
  check(ang > -Math.PI - EPS && ang <= Math.PI + EPS, 'twist angle out of (-pi, pi]');
}
// Known twists are recovered exactly: q = swing(axis perpendicular) * twist(angle)
let maxKnown = 0;
for (let i = 0; i < 5000; i++) {
  const a = randAxis();
  let p = randAxis();
  const pd = dot(p, a);
  p = { x: p.x - a.x * pd, y: p.y - a.y * pd, z: p.z - a.z * pd };
  const pl = len(p);
  p = { x: p.x / pl, y: p.y / pl, z: p.z / pl };
  const tw = (rand() * 2 - 1) * Math.PI * 0.999;
  const sw = rand() * Math.PI * 0.98;
  const q = mul(ST.quatAxisAngle(I(), p, sw), ST.quatAxisAngle(I(), a, tw));
  const got = ST.swingTwist(q, a, null, null);
  maxKnown = Math.max(maxKnown, Math.abs(got - tw));
  check(Math.abs(got - tw) < 1e-6, `known twist ${tw} recovered as ${got}`);
}
// Degenerate: 180-degree swing -> identity twist, swing = q
{
  const q = ST.quatAxisAngle(I(), { x: 1, y: 0, z: 0 }, Math.PI);
  const s = I(), t = I();
  const ang = ST.swingTwist(q, { x: 0, y: 1, z: 0 }, s, t);
  check(ang === 0 && t.w === 1 && qDist(s, q) < 1e-9, 'degenerate 180-degree swing');
}
// Alias safety
{
  const q = randQuat();
  const a = randAxis();
  const ref = I();
  const tw = I();
  ST.swingTwist(q, a, ref, tw);
  const qq = { ...q };
  ST.swingTwist(qq, a, qq, null); // swingOut aliases the input
  check(qDist(qq, ref) < 1e-12, 'swingTwist alias safety');
  const m = { ...q };
  ST.quatMul(m, m, tw);
  check(qDist(m, mul(q, tw)) < 1e-12, 'quatMul alias safety');
}
// Rotation-vector round trip and shortest arc
let maxRv = 0;
for (let i = 0; i < 5000; i++) {
  const q = randQuat();
  const rv = ST.quatToRotVec(q, { x: 0, y: 0, z: 0 });
  const q2 = ST.quatFromRotVec(I(), rv.x, rv.y, rv.z);
  maxRv = Math.max(maxRv, qDist(q, q2));
  check(len(rv) <= Math.PI + 1e-9, 'rotation vector longer than pi');
  const f = randAxis();
  const t = randAxis();
  const r = ST.quatFromUnitVectors(I(), f, t);
  check(vecAngle(ST.rotateVec(r, f, { x: 0, y: 0, z: 0 }), t) < 1e-6, 'quatFromUnitVectors');
}
check(maxRv < 1e-6, `rotvec round trip ${maxRv}`);
console.log(
  `swing-twist: ${N} random quats | max |swing*twist - q| ${maxRecon.toExponential(2)} rad, ` +
    `|twist*swing' - q| ${maxRecon2.toExponential(2)} rad, twist off-axis ${maxTwistOff.toExponential(2)}, ` +
    `swing on-axis ${maxSwingOn.toExponential(2)}, angle err ${maxAngleErr.toExponential(2)}, ` +
    `known-twist err ${maxKnown.toExponential(2)}, rotvec ${maxRv.toExponential(2)}`
);

// ---------------------------------------------------------------------------------------------
// 2. The two solver identities used by SkinnedAvatar.solveRacketArmM4()
const A = { x: 0, y: -1, z: 0 }; // every arm bone points along its local -Y
let maxTransfer = 0, maxDistrib = 0, maxResidTwist = 0;
for (let i = 0; i < 5000; i++) {
  // (a) twist transfer: aligned Ua and procedural Qs share the bone direction -> Ua * twist(Ua^-1 Qs) = Qs
  const Qs = randQuat();
  const dirS = ST.rotateVec(Qs, A, { x: 0, y: 0, z: 0 });
  const Ua = mul(ST.quatAxisAngle(I(), dirS, (rand() * 2 - 1) * Math.PI), Qs); // same direction, other roll
  const t = ST.swingTwist(mul(conj(Ua), Qs), A, null, null);
  const Uf = mul(Ua, ST.quatAxisAngle(I(), A, t));
  maxTransfer = Math.max(maxTransfer, qDist(Uf, Qs));
  // (b) forearm distribution: Fs * t^(1-s) (forearm) * t^s (twist bone) * hand = Qw, hand = pure swing
  const Fs = randQuat();
  const Qw = randQuat();
  const qH = mul(conj(Fs), Qw);
  const tH = I();
  const T = ST.swingTwist(qH, A, null, tH);
  const s = L.foreTwistShare;
  const foreW = mul(Fs, ST.quatAxisAngle(I(), A, T * (1 - s)));
  const twistW = mul(foreW, ST.quatAxisAngle(I(), A, T * s));
  const handLocal = mul(conj(twistW), Qw);
  maxDistrib = Math.max(maxDistrib, qDist(mul(twistW, handLocal), Qw), qDist(twistW, mul(Fs, tH)));
  maxResidTwist = Math.max(maxResidTwist, Math.abs(ST.twistAngle(handLocal, A)));
}
check(maxTransfer < 1e-6, `twist transfer ${maxTransfer}`);
check(maxDistrib < 1e-6, `forearm distribution ${maxDistrib}`);
check(maxResidTwist < 1e-6, `hand keeps twist ${maxResidTwist}`);
console.log(
  `solver identities: twist transfer err ${maxTransfer.toExponential(2)} rad, forearm/twist/hand ` +
    `recompose err ${maxDistrib.toExponential(2)} rad, residual hand twist ${maxResidTwist.toExponential(2)} rad`
);

// ---------------------------------------------------------------------------------------------
// 3. Limit functions: no-ops inside, clamp to the boundary outside
const DEG = 180 / Math.PI;
const c = L.shoulder.coneCentre;
const cl = len(c);
const cone = { x: c.x / cl, y: c.y / cl, z: c.z / cl };
const R0 = ST.quatFromUnitVectors(I(), A, cone);
const shoulderInfo = (q) => {
  const rel = mul(conj(R0), q);
  const tw = ST.swingTwist(rel, A, null, null);
  const dir = ST.rotateVec(q, A, { x: 0, y: 0, z: 0 });
  return { cone: vecAngle(dir, cone), twist: tw };
};
const twMid = 0.5 * (L.shoulder.twistMin + L.shoulder.twistMax);
const twHalf = 0.5 * (L.shoulder.twistMax - L.shoulder.twistMin);
const twistRel = (t) => ST.wrapPi(t - twMid);
const twistInside = (t) => Math.abs(twistRel(t)) <= twHalf;
let limitNoop = 0, coneOver = 0, twistOver = 0;
for (let i = 0; i < 5000; i++) {
  const q = randQuat();
  const o = I();
  const info = shoulderInfo(q);
  const changed = ST.limitConeTwist(o, q, R0, A, L.shoulder.coneHalfAngle, L.shoulder.twistMin, L.shoulder.twistMax);
  const inside = info.cone <= L.shoulder.coneHalfAngle && twistInside(info.twist);
  if (inside) {
    limitNoop = Math.max(limitNoop, qDist(o, q));
    check(!changed, 'shoulder limit changed an in-range pose');
  } else {
    const after = shoulderInfo(o);
    coneOver = Math.max(coneOver, after.cone - L.shoulder.coneHalfAngle);
    twistOver = Math.max(twistOver, Math.abs(twistRel(after.twist)) - twHalf);
    check(changed, 'shoulder limit missed an out-of-range pose');
  }
  // wrist
  const ow = I();
  const X = { x: 1, y: 0, z: 0 }, Z = { x: 0, y: 0, z: 1 };
  const W = L.wrist;
  ST.limitFlexDeviation(ow, q, A, X, Z, W.flexMin, W.flexMax, W.devMin, W.devMax);
  const sw = I();
  const twq = I(), tw0 = I();
  ST.swingTwist(ow, A, sw, twq);
  ST.swingTwist(q, A, null, tw0);
  const rv = ST.quatToRotVec(sw, { x: 0, y: 0, z: 0 });
  check(rv.x >= W.flexMin - 1e-6 && rv.x <= W.flexMax + 1e-6, 'wrist flex not clamped');
  check(rv.z >= W.devMin - 1e-6 && rv.z <= W.devMax + 1e-6, 'wrist deviation not clamped');
  check(qDist(twq, tw0) < 1e-6, 'wrist limit changed the twist');
}
check(limitNoop < 1e-6 && coneOver < 1e-6 && twistOver < 1e-6, 'limit boundaries');
console.log(
  `limits: in-range no-op err ${limitNoop.toExponential(2)}, cone overshoot after clamp ` +
    `${Math.max(0, coneOver).toExponential(2)} rad, twist overshoot ${Math.max(0, twistOver).toExponential(2)} rad`
);

// ---------------------------------------------------------------------------------------------
// 4. Survey: authored procedural poses must not be clipped by the limits
// Shoulder (rShX, rShZ) pairs from ProceduralCharacter.computeTargetPose(), with rShY across the M1
// range (external-rotation coil -1.6 rad ... +0.1 at contact, plus margin).
const shPairs = [
  [-0.58, -0.28], [-0.66, -0.44], [-0.76, -0.28], [-0.72, -0.34], [-1.92, -0.76], [-1.78, -0.76], [-0.74, -0.28],
  [-2.18, -0.96], [-1.78, 0.84], [-0.84, -0.24], [-0.84, 0.38], [-2.42, -0.95], [-3.08, -0.32], [-0.58, 0.96],
  [-0.98, 0.52], [-1.8, 0.2], [-0.84, -0.26], [-3.12, -0.64], [-0.46, 1.04], [-1.48, 0.6], [-1.2, 0.92],
  [-1.2, -1.36], [-0.28, 0.28], [-1.56, -0.28], [-2.72, -0.16], [-3.14, -0.16], [-0.25, -0.42], [-2.85, -0.18],
  [-0.65, -0.28], [-1.72, 0.8], [-2.0, -1.0], [-0.1, -0.1],
];
let shMaxCone = 0, shMinTw = 1e9, shMaxTw = -1e9, shClipped = 0, shTotal = 0, shConeArg = '';
for (const [x, z] of shPairs) {
  for (let y = -1.8; y <= 0.45; y += 0.05) {
    const info = shoulderInfo(euler(x, y, z));
    shTotal++;
    if (info.cone > shMaxCone) shConeArg = `rSh(${x}, ${y.toFixed(2)}, ${z})`;
    shMaxCone = Math.max(shMaxCone, info.cone);
    // report the twist unwrapped around the window middle
    const tw = twMid + twistRel(info.twist);
    shMinTw = Math.min(shMinTw, tw);
    shMaxTw = Math.max(shMaxTw, tw);
    if (info.cone > L.shoulder.coneHalfAngle || !twistInside(info.twist)) {
      shClipped++;
      if (shClipped <= 5) console.log(`  shoulder clipped: rSh(${x}, ${y.toFixed(2)}, ${z}) cone ${(info.cone * DEG).toFixed(1)} twist ${(info.twist * DEG).toFixed(1)}`);
    }
  }
}
console.log(
  `survey shoulder: ${shTotal} poses, cone max ${(shMaxCone * DEG).toFixed(1)} deg at ${shConeArg} (limit ` +
    `${(L.shoulder.coneHalfAngle * DEG).toFixed(0)}), twist ${(shMinTw * DEG).toFixed(1)}..${(shMaxTw * DEG).toFixed(1)} deg ` +
    `(limit ${(L.shoulder.twistMin * DEG).toFixed(0)}..${(L.shoulder.twistMax * DEG).toFixed(0)}), clipped ${shClipped}`
);
check(shClipped === 0, `${shClipped} authored shoulder poses clipped`);

// Elbow + wrist, decomposed exactly like the solver: forearm local qE = euler(rElX, rElY, 0) in the
// upper-arm frame, wrist local qWr = euler(rWristX, rWristY, rWristZ). Hinge = swing of qE; the wrist
// limit is measured in the procedural forearm ("radius") frame = hinge * twist(qE) = qE, i.e. on qWr;
// the full elbow-to-hand twist T = twist(hinge^-1 * qE * qWr) goes to forearm + twist bone.
// rWristY spans the face-yaw range (strokeAimYawRad <= 0.85 rad, x up to 1.18 -> ~1.0 rad).
let elMax = 0, foreTwMin = 1e9, foreTwMax = -1e9;
let wrMaxFlex = -1e9, wrMinFlex = 1e9, wrMaxDev = -1e9, wrMinDev = 1e9;
let wrClipped = 0, elClipped = 0, twClipped = 0, wrTotal = 0;
const Wl = L.wrist;
for (let ex = -1.98; ex <= -0.05; ex += 0.12) {
  for (let ey = -0.95; ey <= 1.33; ey += 0.19) {
    for (let wx = -1.48; wx <= 0.86; wx += 0.13) {
      for (let wy = -1.0; wy <= 1.001; wy += 0.25) {
        for (const wz of [0, 0.12]) {
          const qE = euler(ex, ey, 0);
          const sF = I();
          ST.swingTwist(qE, A, sF, null);
          const qWr = euler(wx, wy, wz);
          const T = ST.swingTwist(mul(conj(sF), mul(qE, qWr)), A, null, null);
          const flexEl = len(ST.quatToRotVec(sF, { x: 0, y: 0, z: 0 }));
          const sw = I();
          ST.swingTwist(qWr, A, sw, null);
          const rv = ST.quatToRotVec(sw, { x: 0, y: 0, z: 0 });
          const lim = I();
          const clipped = ST.limitFlexDeviation(lim, qWr, A, { x: 1, y: 0, z: 0 }, { x: 0, y: 0, z: 1 },
            Wl.flexMin, Wl.flexMax, Wl.devMin, Wl.devMax);
          wrTotal++;
          elMax = Math.max(elMax, flexEl);
          foreTwMin = Math.min(foreTwMin, T);
          foreTwMax = Math.max(foreTwMax, T);
          wrMaxFlex = Math.max(wrMaxFlex, rv.x);
          wrMinFlex = Math.min(wrMinFlex, rv.x);
          wrMaxDev = Math.max(wrMaxDev, rv.z);
          wrMinDev = Math.min(wrMinDev, rv.z);
          if (clipped) wrClipped++;
          if (flexEl > L.elbow.flexMax) elClipped++;
          if (Math.abs(T) > L.foreTwistMax) twClipped++;
        }
      }
    }
  }
}
console.log(
  `survey elbow/wrist (rElX -1.98..-0.06, rElY -0.95..1.32, rWristX -1.48..0.85 (jump-smash -1.32 - 0.35*0.45), rWristY -1..1, rWristZ 0/0.12): ` +
    `${wrTotal} poses, elbow flex max ${(elMax * DEG).toFixed(1)} deg (limit ${(L.elbow.flexMax * DEG).toFixed(0)}), ` +
    `forearm twist ${(foreTwMin * DEG).toFixed(1)}..${(foreTwMax * DEG).toFixed(1)} deg (cap ${(L.foreTwistMax * DEG).toFixed(0)}), ` +
    `wrist flex ${(wrMinFlex * DEG).toFixed(1)}..${(wrMaxFlex * DEG).toFixed(1)} deg (limit ${(Wl.flexMin * DEG).toFixed(0)}..${(Wl.flexMax * DEG).toFixed(0)}), ` +
    `deviation ${(wrMinDev * DEG).toFixed(1)}..${(wrMaxDev * DEG).toFixed(1)} deg (limit ${(Wl.devMin * DEG).toFixed(0)}..${(Wl.devMax * DEG).toFixed(0)}), ` +
    `clipped wrist ${wrClipped} / elbow ${elClipped} / twist ${twClipped}`
);
check(elClipped === 0, `${elClipped} authored elbow poses clipped`);
check(wrClipped === 0, `${wrClipped} authored wrist poses clipped`);
check(twClipped === 0, `${twClipped} authored forearm twists capped`);

// ---------------------------------------------------------------------------------------------
// 5. Integration: the real SkinnedAvatar.syncFromRig() / solveRacketArmM4(), transpiled and run on a
// minimal three.js stand-in (tools/motion/three-mini.mjs) with a procedural arm chain, against the
// pre-M4 SkinnedAvatar.ts from git (legacy path must be bit-identical with M4 off).
{
  const out2 = mkdtempSync(join(tmpdir(), 'm4-avatar-'));
  const legacyDir = join(out2, 'legacy');
  const srcDir = join(root, 'src/characters');
  // pre-M4 SkinnedAvatar: parent of the commit that added ArmLimits.ts (or HEAD while uncommitted)
  let base = 'HEAD';
  try {
    const added = execFileSync('git', ['log', '--format=%H', '--diff-filter=A', '--', 'src/characters/ArmLimits.ts'], {
      cwd: root,
      encoding: 'utf8',
    }).trim().split('\n').filter(Boolean).pop();
    if (added) base = `${added}^`;
  } catch {
    // not a git checkout: legacy comparison uses the working tree's own m4-off path only
  }
  let legacySrc = null;
  try {
    legacySrc = execFileSync('git', ['show', `${base}:src/characters/SkinnedAvatar.ts`], { cwd: root, encoding: 'utf8' });
  } catch {
    legacySrc = null;
  }
  const tscLoose = (files, dir) => {
    try {
      execFileSync('tsc', ['--outDir', dir, '--target', 'ES2022', '--module', 'ESNext', '--noResolve',
        '--skipLibCheck', '--useDefineForClassFields', ...files], { cwd: out2, stdio: 'pipe' });
    } catch {
      // `three` is not installed here, so type errors are expected; JS is still emitted
    }
  };
  tscLoose(['SwingTwist.ts', 'ArmLimits.ts', 'MotionConfig.ts', 'SkinnedAvatar.ts'].map((f) => join(srcDir, f)), out2);
  if (legacySrc) {
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(join(legacyDir, 'SkinnedAvatar.ts'), legacySrc);
    tscLoose([join(legacyDir, 'SkinnedAvatar.ts')], legacyDir);
  }
  const threeUrl = pathToFileURL(join(root, 'tools/motion/three-mini.mjs')).href;
  const stubs = {
    'CelMaterial.js': 'export function createAthleteMat() { return { dispose() {} }; }\n',
    'AvatarClips.js':
      "export const LAYER_BONES = ['spine','chest','neck','head','clavL','clavR','upperL','foreL','handL','upperR','foreR'];\n" +
      'export function buildAvatarClips() { return new Map(); }\n',
  };
  const fixImports = (dir) => {
    for (const [f, txt] of Object.entries(stubs)) writeFileSync(join(dir, f), txt);
    writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
    const fp = join(dir, 'SkinnedAvatar.js');
    let js = readFileSync(fp, 'utf8');
    js = js.replace(/from 'three'/g, `from '${threeUrl}'`).replace(/from '\.\/([A-Za-z]+)'/g, "from './$1.js'");
    writeFileSync(fp, js);
  };
  fixImports(out2);
  const T3 = await import(threeUrl);
  const MC = await import(pathToFileURL(join(out2, 'MotionConfig.js')).href);
  const NEW = (await import(pathToFileURL(join(out2, 'SkinnedAvatar.js')).href)).SkinnedAvatar;
  let OLD = null;
  if (legacySrc) {
    fixImports(legacyDir);
    OLD = (await import(pathToFileURL(join(legacyDir, 'SkinnedAvatar.js')).href)).SkinnedAvatar;
  }

  // Procedural rig (positions as ProceduralCharacter.buildRig())
  const G = () => new T3.Group();
  const rig = {
    root: G(), bodyPivot: G(), torso: G(), headGroup: G(), leftShoulder: G(), leftElbow: G(), rightShoulder: G(),
    rightElbow: G(), rightWrist: G(), leftHip: G(), leftKnee: G(), leftAnkle: G(), rightHip: G(), rightKnee: G(),
    rightAnkle: G(), ponytailPivot: null, skirtGroup: null, racketGroup: G(),
  };
  rig.root.add(rig.bodyPivot);
  rig.bodyPivot.position.set(0, 0.82, 0);
  rig.bodyPivot.add(rig.torso, rig.leftHip, rig.rightHip);
  rig.torso.position.set(0, 0.06, 0);
  rig.torso.add(rig.headGroup, rig.leftShoulder, rig.rightShoulder);
  rig.headGroup.position.set(0, 0.62, 0.01);
  rig.leftShoulder.position.set(0.211, 0.39, 0);
  rig.rightShoulder.position.set(-0.211, 0.39, 0);
  rig.leftShoulder.add(rig.leftElbow);
  rig.rightShoulder.add(rig.rightElbow);
  rig.leftElbow.position.set(0, -0.27, 0);
  rig.rightElbow.position.set(0, -0.27, 0);
  rig.rightElbow.add(rig.rightWrist);
  rig.rightWrist.position.set(0, -0.255, 0);
  rig.rightWrist.add(rig.racketGroup);
  for (const [hip, knee, ankle, x] of [[rig.leftHip, rig.leftKnee, rig.leftAnkle, 0.094], [rig.rightHip, rig.rightKnee, rig.rightAnkle, -0.094]]) {
    hip.position.set(x, -0.04, 0);
    hip.add(knee);
    knee.position.set(0, -0.4, 0);
    knee.add(ankle);
    ankle.position.set(0, -0.4, 0);
  }

  // Avatar instances without the geometry / material part of the constructor
  const makeAvatar = (Cls, m4Fields) => {
    const av = Object.create(Cls.prototype);
    Object.assign(av, {
      rig, group: new T3.Group(), bones: new Map(), boneOrder: [], replayLayer: null, ponytailClone: null,
      layerNodes: new Map(['spine', 'chest', 'neck', 'head', 'clavL', 'clavR', 'upperL', 'foreL', 'handL', 'upperR', 'foreR'].map((n) => [n, new T3.Object3D()])),
    });
    if (m4Fields) {
      Object.assign(av, {
        axisUpperR: new T3.Vector3(0, -1, 0), axisForeR: new T3.Vector3(0, -1, 0),
        wristFlexAxisR: new T3.Vector3(1, 0, 0), wristDevAxisR: new T3.Vector3(0, 0, 1),
        shoulderRefR: new T3.Quaternion(), foreTwistPrev: 0,
      });
    }
    av.buildSkeleton();
    if (m4Fields) av.initArmFrames();
    rig.root.add(av.group);
    return av;
  };
  const avNew = makeAvatar(NEW, true);
  const avOld = OLD ? makeAvatar(OLD, false) : null;
  check(avNew.boneOrder[avNew.boneOrder.length - 1] === 'foreTwistR', 'twist bone must be the last bone (skin indices unchanged)');
  if (avOld) check(avOld.boneOrder.join() === avNew.boneOrder.slice(0, -1).join(), 'existing bone order changed');

  const qd = (a, b) => 2 * Math.acos(Math.min(1, Math.abs(a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w)));
  const wq = (o) => o.getWorldQuaternion(new T3.Quaternion());
  const wp = (o) => o.getWorldPosition(new T3.Vector3());
  const AX = { x: 0, y: -1, z: 0 };
  const rr = (lo, hi) => lo + (hi - lo) * rand();
  const smallQ = (amp) => new T3.Quaternion().setFromEulerXYZ(rr(-amp, amp), rr(-amp, amp), rr(-amp, amp));
  const pose = (authored) => {
    rig.root.quaternion.setFromEulerXYZ(0, rr(-Math.PI, Math.PI), 0);
    rig.root.position.set(rr(-3, 3), 0, rr(-6, 6));
    rig.bodyPivot.quaternion.setFromEulerXYZ(rr(-0.2, 0.2), rr(-0.6, 0.6), rr(-0.15, 0.15));
    rig.torso.quaternion.setFromEulerXYZ(rr(-0.3, 0.3), rr(-0.9, 0.9), rr(-0.3, 0.3));
    const sh = authored
      ? [rr(-3.1, 0.2), rr(-1.6, 0.3), rr(-1.3, 1.0)]
      : [rr(-Math.PI, Math.PI), rr(-Math.PI, Math.PI), rr(-Math.PI, Math.PI)];
    const el = authored ? [rr(-1.98, -0.05), rr(-0.9, 1.3)] : [rr(-3, 1), rr(-2.5, 2.5)];
    const wr = authored ? [rr(-1.4, 0.8), rr(-1, 1), rr(-0.2, 0.3)] : [rr(-2.5, 2.5), rr(-2, 2), rr(-1.5, 1.5)];
    rig.rightShoulder.quaternion.setFromEulerXYZ(...sh);
    rig.rightElbow.quaternion.setFromEulerXYZ(el[0], el[1], 0);
    rig.rightWrist.quaternion.setFromEulerXYZ(...wr);
    rig.leftShoulder.quaternion.setFromEulerXYZ(rr(-1, 0.3), 0, rr(-0.3, 0.6));
    rig.leftElbow.quaternion.setFromEulerXYZ(rr(-1.5, 0), 0, 0);
    // clip-layer deltas (AvatarClips animates chest / clavicles / arms by small amounts)
    const layer = {};
    for (const n of ['spine', 'chest', 'neck', 'head', 'clavL', 'clavR', 'upperL', 'foreL', 'handL', 'upperR', 'foreR']) layer[n] = smallQ(0.12);
    return layer;
  };
  const setLayer = (av, layer) => {
    for (const [n, q] of Object.entries(layer)) av.layerNodes.get(n).quaternion.copy(q);
  };

  // 5a. M4 off: bit-identical to the pre-M4 code, twist bone rigid with the forearm
  MC.setMotionFlags({ m4: false }, false);
  let legacyDiff = 0, legacyTwistBone = 0, legacyRuns = 0;
  for (let i = 0; i < 3000; i++) {
    const layer = pose(i % 2 === 0);
    setLayer(avNew, layer);
    avNew.syncFromRig();
    legacyTwistBone = Math.max(legacyTwistBone, qd(avNew.bones.get('foreTwistR').quaternion, new T3.Quaternion()));
    if (avOld) {
      setLayer(avOld, layer);
      avOld.syncFromRig();
      for (const n of avOld.boneOrder) {
        const a = avOld.bones.get(n), b = avNew.bones.get(n);
        const d = Math.max(
          Math.abs(a.quaternion.x - b.quaternion.x), Math.abs(a.quaternion.y - b.quaternion.y),
          Math.abs(a.quaternion.z - b.quaternion.z), Math.abs(a.quaternion.w - b.quaternion.w),
          a.position.distanceTo(b.position)
        );
        legacyDiff = Math.max(legacyDiff, d);
      }
      legacyRuns++;
    }
  }
  check(legacyTwistBone === 0, 'twist bone not identity with M4 off');
  if (avOld) check(legacyDiff === 0, `M4 off differs from the pre-M4 solve (${legacyDiff})`);
  console.log(
    `integration m4 off: ${legacyRuns ? `${legacyRuns} random frames vs pre-M4 SkinnedAvatar (${base}): max bone diff ${legacyDiff}` : 'pre-M4 source unavailable'}, ` +
      `twist bone ${legacyTwistBone === 0 ? 'identity' : 'NOT identity'}`
  );

  // 5b. M4 on, authored-range poses: hand exact, twist carried by upper arm / forearm / twist bone
  const measure = (av) => {
    const B = (n) => av.bones.get(n);
    const handErrP = wp(B('handR')).distanceTo(wp(rig.rightWrist));
    const handErrQ = qd(wq(B('handR')), wq(rig.rightWrist));
    // upper arm: twist residual vs the procedural shoulder (swing difference ignored)
    const dU = wq(B('upperR')).invert().multiply(wq(rig.rightShoulder));
    const upperTw = Math.abs(ST.twistAngle(dU, AX));
    // hand relative to the bone its distal skin follows (twist bone when it exists)
    const distal = B('foreTwistR') ?? B('foreR');
    const handRel = wq(distal).invert().multiply(wq(B('handR')));
    const handTw = Math.abs(ST.twistAngle(handRel, AX));
    return { handErrP, handErrQ, upperTw, handTw };
  };
  MC.setMotionFlags({ m4: true }, false);
  const agg = () => ({ max: 0, sum: 0, n: 0 });
  const S = { newP: agg(), newQ: agg(), newU: agg(), newH: agg(), oldU: agg(), oldH: agg(), split: agg(), reachExtra: agg() };
  const add = (a, v) => {
    a.max = Math.max(a.max, v);
    a.sum += v;
    a.n++;
  };
  const m4s = NEW.m4Stats;
  const snap = () => m4s.shoulder + m4s.elbow + m4s.wrist + m4s.foreTwistCap;
  const lim0 = { ...m4s };
  let nanCount = 0, limited = 0;
  const NF = 4000;
  for (let i = 0; i < NF; i++) {
    const layer = pose(true);
    setLayer(avNew, layer);
    const before = snap();
    avNew.syncFromRig();
    const limitActed = snap() !== before;
    for (const b of avNew.bones.values()) {
      const q = b.quaternion;
      if (![q.x, q.y, q.z, q.w].every(Number.isFinite)) nanCount++;
    }
    const m = measure(avNew);
    let mo = null;
    if (avOld) {
      MC.setMotionFlags({ m4: false }, false);
      setLayer(avOld, layer);
      avOld.syncFromRig();
      mo = measure(avOld);
      add(S.oldU, mo.upperTw);
      add(S.oldH, mo.handTw);
      MC.setMotionFlags({ m4: true }, false);
    }
    if (limitActed) {
      limited++;
      continue;
    }
    // Hand position: the procedural wrist can be out of the skinned arm's reach when the clip layer
    // moved the shoulder; both solvers then miss by the same IK clamp, so compare with the legacy miss
    add(S.newP, m.handErrP);
    if (mo) add(S.reachExtra, Math.max(0, m.handErrP - mo.handErrP));
    add(S.newQ, m.handErrQ);
    add(S.newU, m.upperTw);
    add(S.newH, m.handTw);
    // forearm / twist-bone split: fore local = hinge (pure swing) * twist^(1-s), twist bone = twist^s
    const tf = ST.twistAngle(avNew.bones.get('foreR').quaternion, AX);
    const tb = ST.twistAngle(avNew.bones.get('foreTwistR').quaternion, AX);
    if (Math.abs(tf + tb) > 0.05) add(S.split, Math.abs(tb / (tf + tb) - L.foreTwistShare));
  }
  const f = (a, scale = DEG, d = 2) => `max ${(a.max * scale).toFixed(d)} / mean ${((a.sum / Math.max(1, a.n)) * scale).toFixed(d)}`;
  console.log(
    `integration m4 on (${NF} random frames in the authored joint ranges, clip-layer deltas +-0.12 rad; ` +
      `${limited} frames with a limit acting [shoulder ${m4s.shoulder - lim0.shoulder}, elbow ${m4s.elbow - lim0.elbow}, ` +
      `wrist ${m4s.wrist - lim0.wrist}, twist cap ${m4s.foreTwistCap - lim0.foreTwistCap}] excluded):\n` +
      `  hand rot err vs procedural wrist ${f(S.newQ, DEG, 6)} deg; hand pos err beyond the legacy reach miss ${f(S.reachExtra, 1000, 6)} mm\n` +
      `  upper-arm twist vs procedural shoulder ${f(S.newU, DEG, 6)} deg (legacy ${f(S.oldU)} deg)\n` +
      `  hand twist vs the bone its wrist skin follows ${f(S.newH, DEG, 6)} deg (legacy hand vs forearm ${f(S.oldH)} deg)\n` +
      `  twist-bone share error ${f(S.split, 1, 6)}`
  );
  check(nanCount === 0, 'non-finite bone rotation');
  check(S.reachExtra.max < 1e-6, `hand position error beyond legacy ${S.reachExtra.max}`);
  check(S.newQ.max < 1e-5, `hand orientation error ${S.newQ.max}`);
  check(S.newU.max < 1e-5, `upper-arm twist not transferred (${S.newU.max})`);
  check(S.newH.max < 1e-5, `hand still twists against the forearm (${S.newH.max})`);
  check(S.split.max < 1e-4, `twist bone share off (${S.split.max})`);
  check(limited < NF * 0.1, `limits act on ${limited} of ${NF} authored-range frames`);

  // 5c. M4 on, arbitrary (often impossible) poses: limits hold, nothing explodes
  let maxCone = 0, wristFlexOut = 0, wristDevOut = 0, elbowOut = 0, clippedFrames = 0;
  const c0 = L.shoulder.coneCentre;
  const cc = Math.hypot(c0.x, c0.y, c0.z);
  const coneC = { x: c0.x / cc, y: c0.y / cc, z: c0.z / cc };
  for (let i = 0; i < 4000; i++) {
    const layer = pose(false);
    setLayer(avNew, layer);
    avNew.syncFromRig();
    const B = (n) => avNew.bones.get(n);
    for (const b of avNew.bones.values()) {
      const q = b.quaternion;
      if (![q.x, q.y, q.z, q.w].every(Number.isFinite)) nanCount++;
    }
    const dirLocal = ST.rotateVec(B('upperR').quaternion, AX, { x: 0, y: 0, z: 0 });
    maxCone = Math.max(maxCone, vecAngle(dirLocal, coneC));
    const hingeSwing = I();
    ST.swingTwist(B('foreR').quaternion, AX, hingeSwing, null); // fore local = hinge * twist^(1-s)
    const flexEl = len(ST.quatToRotVec(hingeSwing, { x: 0, y: 0, z: 0 }));
    elbowOut = Math.max(elbowOut, flexEl - L.elbow.flexMax);
    // the wrist box is applied in the procedural forearm frame; relative to the twist bone the same swing
    // is only rotated about the bone axis, so its magnitude must stay within the box diagonal
    if (qd(wq(B('handR')), wq(rig.rightWrist)) > 1e-6) clippedFrames++;
    const rel = wq(B('foreTwistR')).invert().multiply(wq(B('handR')));
    const sw = I();
    ST.swingTwist(rel, AX, sw, null);
    const ang = len(ST.quatToRotVec(sw, { x: 0, y: 0, z: 0 }));
    wristFlexOut = Math.max(wristFlexOut, ang - Math.hypot(Math.max(-L.wrist.flexMin, L.wrist.flexMax), L.wrist.devMax));
  }
  check(nanCount === 0, 'non-finite bone rotation (random poses)');
  check(maxCone <= L.shoulder.coneHalfAngle + 1e-6, `shoulder cone exceeded (${maxCone * DEG})`);
  check(elbowOut <= 1e-6, `elbow flexion exceeded by ${elbowOut * DEG} deg`);
  check(wristFlexOut <= 1e-6, `wrist swing exceeded by ${wristFlexOut * DEG} deg`);
  console.log(
    `integration m4 on (4000 arbitrary poses): shoulder cone max ${(maxCone * DEG).toFixed(2)} deg ` +
      `(limit ${(L.shoulder.coneHalfAngle * DEG).toFixed(0)}), elbow flexion within limit, wrist swing within the limit box, ` +
      `${clippedFrames} frames with a wrist clamp, 0 non-finite rotations`
  );
}

console.log(`${checks} checks, ${failures} failures`);
process.exit(failures ? 1 : 0);
