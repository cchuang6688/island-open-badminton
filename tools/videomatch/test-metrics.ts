// Unit tests for the video-match metric math and track normalisation (pure modules, Node).
//   node tools/videomatch/run-unit.mjs
import {
  interiorAngle, signedAngle, trunkLean, kneeAngle, hipAngle, armSwing, emptySkel, skelFromLandmarks,
  imageSeries, speedProfile, stepStats, matchSteps, seriesDiff, crossCorrLag, detrend, resample, toCSV, BP,
} from '../../src/debug/videomatch/MetricsMath';
import {
  validateTrack, normaliseTrack, samplePlayer, samplePelvisHermite, localPolyFit, fillGaps, frameIndexAt, stepEvents, deriveSteps,
} from '../../src/debug/videomatch/TrackFormat';
import type { TrackFile, Landmark2D } from '../../src/debug/videomatch/types';

declare const process: { exit(code: number): never };

let pass = 0;
let fail = 0;
function ok(name: string, cond: boolean, info = ''): void {
  if (cond) pass++;
  else {
    fail++;
    console.log(`FAIL ${name} ${info}`);
  }
}
const near = (a: number, b: number, tol: number) => Math.abs(a - b) <= tol;

// --- angle primitives
ok('interior straight', near(interiorAngle([0, 0], [0, 1], [0, 2]), 180, 1e-9));
ok('interior right', near(interiorAngle([1, 0], [0, 0], [0, 1]), 90, 1e-9));
ok('interior 60', near(interiorAngle([1, 0], [0, 0], [0.5, Math.sqrt(3) / 2]), 60, 1e-9));
ok('interior null', Number.isNaN(interiorAngle(null, [0, 0], [1, 1])));
ok('signed +90 (image: x right -> y down is +90)', near(signedAngle([1, 0], [0, 1]), 90, 1e-9));
ok('signed -90', near(signedAngle([1, 0], [0, -1]), -90, 1e-9));

const s = emptySkel();
s.lHip = [-10, 100]; s.rHip = [10, 100];
s.lSh = [-10 + 50 * Math.tan(Math.PI / 12), 50]; s.rSh = [10 + 50 * Math.tan(Math.PI / 12), 50]; // leaning 15 deg to image right
ok('trunk lean 15', near(trunkLean(s), 15, 1e-9), String(trunkLean(s)));
s.lKnee = [-10, 150]; s.lAnk = [-10 + 50 * Math.sin(Math.PI / 6), 150 + 50 * Math.cos(Math.PI / 6)];
ok('knee 150', near(kneeAngle(s, 'l'), 150, 1e-9), String(kneeAngle(s, 'l')));
ok('hip angle finite', Number.isFinite(hipAngle(s, 'l')));
s.lEl = [s.lSh![0], s.lSh![1] + 30]; // straight down in the image
ok('arm swing = -lean', near(armSwing(s, 'l'), -15, 1e-9), String(armSwing(s, 'l')));
// scale / translation invariance of the angle formulas
const scaled = emptySkel();
for (const k of Object.keys(s) as Array<keyof typeof s>) scaled[k] = s[k] ? [s[k]![0] * 1.7 + 30, s[k]![1] * 1.7 - 12] : null;
ok('lean scale invariant', near(trunkLean(scaled), trunkLean(s), 1e-9));
ok('knee scale invariant', near(kneeAngle(scaled, 'l'), kneeAngle(s, 'l'), 1e-9));

// landmarks -> skeleton (visibility gate)
const kp: Landmark2D[] = Array.from({ length: 33 }, (_, i) => [i, 2 * i, 0.9] as Landmark2D);
kp[BP.lKnee] = [1, 2, 0.1];
const sk = skelFromLandmarks(kp, 0.3)!;
ok('kp lSh', sk.lSh![0] === 11 && sk.lSh![1] === 22);
ok('kp low vis dropped', sk.lKnee === null);

// --- smoothing: local quadratic fit reproduces a quadratic exactly and its derivative
{
  const t = Array.from({ length: 50 }, (_, i) => i / 30 + (i % 3) * 0.002); // jittered frame times
  const y = t.map((x) => 1 + 2 * x - 3 * x * x);
  const f = localPolyFit(t, y, 0.1, 2);
  let maxE = 0;
  let maxD = 0;
  for (let i = 0; i < t.length; i++) {
    maxE = Math.max(maxE, Math.abs(f.y[i] - y[i]));
    maxD = Math.max(maxD, Math.abs(f.dy[i] - (2 - 6 * t[i])));
  }
  ok('SG exact on quadratic', maxE < 1e-9, String(maxE));
  ok('SG derivative exact', maxD < 1e-7, String(maxD));
  // noise reduction
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5);
  const yn = t.map((x, i) => Math.sin(3 * x) + 0.05 * rnd() + 0 * i);
  const fn = localPolyFit(t, yn, 0.1, 2);
  let e0 = 0, e1 = 0;
  for (let i = 5; i < 45; i++) {
    e0 += (yn[i] - Math.sin(3 * t[i])) ** 2;
    e1 += (fn.y[i] - Math.sin(3 * t[i])) ** 2;
  }
  ok('SG reduces noise', e1 < 0.5 * e0, `${e1} vs ${e0}`);
}
{
  const t = [0, 0.1, 0.2, 0.3, 0.4, 0.5, 1.5, 1.6];
  const y = Float64Array.from([0, 1, NaN, NaN, 4, 5, 15, 16]);
  y[5] = NaN; // gap 0.4..1.5 too long
  const m = fillGaps(t, y, 0.3);
  ok('fill short gap', near(y[2], 2, 1e-12) && near(y[3], 3, 1e-12) && m[2] === 1);
  ok('keep long gap', Number.isNaN(y[5]) && m[5] === 0);
  ok('frameIndexAt', frameIndexAt(t, 0.25) === 2 && frameIndexAt(t, -1) === 0 && frameIndexAt(t, 9) === 7);
}

// --- speed profile: constant accel 2 m/s^2 then constant decel 4 m/s^2 along x
{
  const t: number[] = [];
  const x: number[] = [];
  const z: number[] = [];
  for (let i = 0; i <= 90; i++) {
    const tt = i / 60;
    t.push(tt);
    // v = 2t for t < 1 (x = t^2), then v = 2 - 4(t-1) until 1.5
    x.push(tt < 1 ? tt * tt : 1 + 2 * (tt - 1) - 2 * (tt - 1) ** 2);
    z.push(0.5);
  }
  const sp = speedProfile(t, x, z, 0.08);
  ok('peak speed ~2', near(sp.peakSpeed, 2, 0.08), String(sp.peakSpeed));
  ok('peak accel ~2', near(sp.peakAccel, 2, 0.15), String(sp.peakAccel));
  ok('peak decel ~4', near(sp.peakDecel, 4, 0.3), String(sp.peakDecel));
}

// --- steps
{
  const a = [
    { t: 0.0, x: 0, z: 0, foot: 'L' as const },
    { t: 0.3, x: 0.5, z: 0, foot: 'R' as const },
    { t: 0.6, x: 1.0, z: 0, foot: 'L' as const },
    { t: 0.9, x: 1.5, z: 0, foot: 'R' as const },
  ];
  const st = stepStats(a, 0, 1);
  ok('step n', st.n === 4);
  ok('step length', near(st.meanLength, 0.5, 1e-12));
  ok('step interval', near(st.meanInterval, 0.3, 1e-12));
  const b = a.map((e) => ({ ...e, t: e.t + 0.05, x: e.x + 0.1 }));
  const m = matchSteps(a, b, 0.15);
  ok('match all', m.pairs.length === 4 && m.unmatchedA === 0);
  ok('match dt', near(m.meanDt, 0.05, 1e-12) && near(m.meanDist, 0.1, 1e-12));
  const c = a.map((e) => ({ ...e, foot: (e.foot === 'L' ? 'R' : 'L') as 'L' | 'R' }));
  ok('foot must match', matchSteps(a, c, 0.15).pairs.length === 0);
}

// --- lag detection
{
  const t = Array.from({ length: 300 }, (_, i) => i / 60);
  const sig = (x: number) => Math.sin(2 * Math.PI * 1.3 * x) + 0.4 * Math.sin(2 * Math.PI * 3.1 * x + 1);
  const a = t.map(sig);
  const b = t.map((x) => sig(x - 0.1)); // b later by 100 ms
  const cc = crossCorrLag(t, a, b, 0.3);
  ok('lag +100 ms', near(cc.lag, 0.1, 0.004), String(cc.lag));
  const b2 = t.map((x) => sig(x + 0.0583)); // earlier, not on the sample grid
  ok('lag -58 ms (sub-sample)', near(crossCorrLag(t, a, b2, 0.3).lag, -0.0583, 0.004), String(crossCorrLag(t, a, b2, 0.3).lag));
  const d = seriesDiff(t, a, a.map((v) => v + 2));
  ok('mad offset', near(d.mad, 2, 1e-12) && near(d.lag, 0, 1e-9) && near(d.corr0, 1, 1e-9));
  const dn = seriesDiff(t, a, a.map((v, i) => (i % 2 ? NaN : v)));
  ok('NaN-aware', dn.n === 150 && near(dn.mad, 0, 1e-12));
}

// --- detrend / resample
{
  const t = Array.from({ length: 100 }, (_, i) => i / 50);
  const y = t.map((x) => 5 * x + 3 * Math.sin(2 * Math.PI * 4 * x));
  const d = detrend(t, y, 0.125); // window = one period of the 4 Hz bob
  let maxE = 0;
  for (let i = 10; i < 90; i++) maxE = Math.max(maxE, Math.abs(d[i] - 3 * Math.sin(2 * Math.PI * 4 * t[i])));
  ok('detrend removes ramp', maxE < 0.45, String(maxE));
  const r = resample([0, 1, 2], [0, 10, 20], [0.5, 1.5, 3]);
  ok('resample', r[0] === 5 && r[1] === 15 && Number.isNaN(r[2]));
}

// --- image series identical on identical input
{
  const t = [0, 1 / 30, 2 / 30];
  const sks = [s, scaled, null];
  const sr = imageSeries(t, sks);
  ok('series lean', near(sr.trunkLean[0], 15, 1e-9) && Number.isNaN(sr.trunkLean[2]));
}

// --- track validation / normalisation
{
  const mk = (t: number, x: number): TrackFile['players'][0]['frames'][0] => ({
    t, conf: 0.9, kp: null, pelvis: [x, 3], lAnkle: [x - 0.1, 3], rAnkle: [x + 0.1, 3], lContact: null, rContact: null,
  });
  const frames = Array.from({ length: 40 }, (_, i) => mk(i / 30, i / 30));
  frames[10] = { ...frames[10], pelvis: null };
  const shuffled = [frames[5], ...frames.filter((_, i) => i !== 5), { ...frames[7] }];
  const tf: TrackFile = {
    format: 'island-video-track', version: 1, video: { fps: 30, width: 1280, height: 720 }, court_px: [],
    players: [{ id: 'A', side: 'near', frames: shuffled }],
    events: [{ t: 0.5, player: 'A', type: 'step_land', foot: 'R' }, { t: 0.2, player: 'A', type: 'step_land', foot: 'L', x: 0.1, z: 3 }],
  };
  ok('validate ok', validateTrack(tf).ok);
  ok('validate version', !validateTrack({ ...tf, version: 2 }).ok);
  ok('validate format', !validateTrack({ ...tf, format: 'x' }).ok);
  const nt = normaliseTrack(tf);
  const p = nt.players[0];
  ok('sorted + dedup', p.t.length === 40 && p.t.every((v, i) => i === 0 || v > p.t[i - 1]));
  ok('gap filled', p.pelvis.q[10] === 2 && near(p.pelvis.x[10], 10 / 30, 1e-9));
  ok('velocity 1 m/s', near(p.pelvis.vx[20], 1, 1e-6) && near(p.pelvis.vz[20], 0, 1e-9));
  const smp = samplePlayer(p, 0.51);
  ok('sample interp', near(smp.pelvis![0], 0.51, 1e-6));
  const se = stepEvents(nt, p);
  ok('events sorted + filled from ankle', se.length === 2 && se[0].t === 0.2 && near(se[1].x, 0.6, 1e-6), JSON.stringify(se));
  ok('no events -> derived (static) = none', deriveSteps(p).length === 0);
  // Hermite: velocity is the derivative of the returned position
  const hA = samplePelvisHermite(p, 0.512)!;
  const hB = samplePelvisHermite(p, 0.512 + 1e-5)!;
  ok('hermite pos', near(hA.x, 0.512, 1e-6), String(hA.x));
  ok('hermite vel = d pos', near((hB.x - hA.x) / 1e-5, hA.vx, 1e-4) && near(hA.vx, 1, 1e-6));
}

console.log(`metrics unit tests: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
