// Unit tests for src/debug/videomatch/CameraSolve.ts (pure TS).
//   node --experimental-strip-types tools/videomatch/camera-solve.test.ts [--json out.json]
// Synthetic cameras (broadcast rear high, side, low), pixel noise 0 / 1 / 2 px, 4 / 6 / 10 points;
// reports fov / position / angle errors and fails on gross errors.
import {
  COURT_POINTS_3D,
  fitHomography,
  homographyProject,
  lookAtParams,
  paramsToSolution,
  projectParams,
  projectWithSolution,
  quatAngleDeg,
  solutionToParams,
  solveCamera,
  unprojectToPlane,
  type Vec3,
} from '../../src/debug/videomatch/CameraSolve.ts';
import { writeFileSync } from 'node:fs';

const W = 1280, H = 720;
let fails = 0;
const check = (ok: boolean, msg: string) => {
  if (!ok) { fails++; console.log('FAIL ' + msg); }
};

// deterministic RNG + gaussian
let seed = 12345;
const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296);
const gauss = () => {
  const u = Math.max(1e-12, rnd()), v = rnd();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
};

interface Cam { name: string; eye: Vec3; target: Vec3; fov: number; roll?: number }
const CAMS: Cam[] = [
  // typical TV broadcast: high behind the near baseline
  { name: 'broadcast_rear_high', eye: [0, 7.6, 15.5], target: [0, 0.4, -0.6], fov: 30 },
  // side view from the stands, a bit telephoto
  { name: 'side', eye: [-14, 5.5, 1.0], target: [0, 0.6, 0], fov: 38, roll: 0.6 },
  // low courtside camera behind the near baseline, off-centre, wide
  { name: 'low', eye: [2.2, 2.3, 12.8], target: [-0.3, 0.6, -1.0], fov: 50 },
];

// point sets (floor corners first, then net-post tops etc.)
const SETS: Record<number, string[]> = {
  4: ['near_left', 'near_right', 'far_left', 'far_right'],
  6: ['near_left', 'near_right', 'far_left', 'far_right', 'net_post_left_top', 'net_post_right_top'],
  10: [
    'near_left', 'near_right', 'far_left', 'far_right',
    'near_short_service_left_doubles', 'near_short_service_right_doubles',
    'far_short_service_centre', 'near_long_service_centre',
    'net_post_left_top', 'net_post_right_top',
  ],
};

// ---- basic helpers
{
  const p = lookAtParams([0, 7, 14], [0, 0, 0], 35, W, H);
  const s = paramsToSolution(p, W, H, 0, 0);
  const back = solutionToParams(s);
  const X: Vec3 = [1.2, 0.5, -2];
  const a = projectParams(p, X)!, b = projectParams(back, X)!;
  check(Math.hypot(a.u - b.u, a.v - b.v) < 1e-9, 'params <-> solution round trip');
  const pr = projectWithSolution(s, 0, 0, 0)!;
  check(Math.abs(pr.u - W / 2) < 1e-6 && Math.abs(pr.v - H / 2) < 1e-6, 'lookAt target projects to the image centre');
  const g = unprojectToPlane(s, a.u, a.v, 0.5)!;
  check(Math.hypot(g.x - X[0], g.z - X[2]) < 1e-9, 'unprojectToPlane inverts projection');
  // three.js convention: camera behind the near baseline looking at -z has world +x on image right
  const r = projectWithSolution(s, 3, 0, 0)!;
  check(r.u > W / 2, '+x is image-right for a rear camera');
  // camera looks down local -Z: rotate (0,0,-1) by the quaternion -> forward towards target
  const [qx, qy, qz, qw] = s.quaternion;
  const v: Vec3 = [0, 0, -1];
  // q * v * q^-1
  const ix = qw * v[0] + qy * v[2] - qz * v[1], iy = qw * v[1] + qz * v[0] - qx * v[2];
  const iz = qw * v[2] + qx * v[1] - qy * v[0], iw = -qx * v[0] - qy * v[1] - qz * v[2];
  const fw: Vec3 = [ix * qw + iw * -qx + iy * -qz - iz * -qy, iy * qw + iw * -qy + iz * -qx - ix * -qz, iz * qw + iw * -qz + ix * -qy - iy * -qx];
  const want = [0, -7, -14].map((c) => c / Math.hypot(7, 14));
  check(Math.hypot(fw[0] - want[0], fw[1] - want[1], fw[2] - want[2]) < 1e-9, 'quaternion forward = -Z towards target');

  // homography matches projection on the floor
  const names = SETS[10].filter((n) => COURT_POINTS_3D[n][1] === 0);
  const court = names.map((n) => [COURT_POINTS_3D[n][0], COURT_POINTS_3D[n][2]] as [number, number]);
  const img = names.map((n) => { const q = projectParams(p, COURT_POINTS_3D[n])!; return [q.u, q.v] as [number, number]; });
  const Hm = fitHomography(court, img);
  const hp = homographyProject(Hm, 1.0, 3.3)!, tp = projectParams(p, [1.0, 0, 3.3])!;
  check(Math.hypot(hp.u - tp.u, hp.v - tp.v) < 1e-6, 'homography reproduces floor projection');
  let threw = false;
  try { fitHomography(court.slice(0, 3), img.slice(0, 3)); } catch { threw = true; }
  check(threw, '3 points rejected');
}

// ---- solve matrix
interface Row { cam: string; points: number; noise: number; trials: number; init: string; fovErr: number; posErrM: number; angErrDeg: number; rmsPx: number; postTopErrPx: number; maxFovErr: number; maxPosErr: number; maxAng: number }
const rows: Row[] = [];
const TRIALS = 20;
for (const cam of CAMS) {
  const truth = lookAtParams(cam.eye, cam.target, cam.fov, W, H, cam.roll ?? 0);
  const truthSol = paramsToSolution(truth, W, H, 0, 0);
  for (const npts of [4, 6, 10]) {
    for (const noise of [0, 1, 2]) {
      let sf = 0, sp = 0, sa = 0, sr = 0, st = 0, mf = 0, mp = 0, ma = 0;
      const inits: Record<string, number> = {};
      const trials = noise === 0 ? 1 : TRIALS;
      for (let t = 0; t < trials; t++) {
        const pts = SETS[npts].map((n) => {
          const q = projectParams(truth, COURT_POINTS_3D[n]);
          if (!q) throw new Error(`${n} behind camera ${cam.name}`);
          check(q.u > -50 && q.u < W + 50 && q.v > -50 && q.v < H + 50, `${cam.name}: ${n} roughly in frame (${q.u.toFixed(0)},${q.v.toFixed(0)})`);
          return { name: n, u: q.u + noise * gauss(), v: q.v + noise * gauss() };
        });
        const res = solveCamera(pts, W, H);
        const s = res.solution;
        inits[res.init] = (inits[res.init] ?? 0) + 1;
        const fe = Math.abs(s.fovYDeg - cam.fov);
        const pe = Math.hypot(s.position[0] - cam.eye[0], s.position[1] - cam.eye[1], s.position[2] - cam.eye[2]);
        const ae = quatAngleDeg(s.quaternion, truthSol.quaternion);
        // net-post tops reprojection (truth vs solved)
        let pt = 0;
        for (const n of ['net_post_left_top', 'net_post_right_top']) {
          const X = COURT_POINTS_3D[n];
          const a = projectWithSolution(s, X[0], X[1], X[2])!, b = projectParams(truth, X)!;
          pt = Math.max(pt, Math.hypot(a.u - b.u, a.v - b.v));
        }
        sf += fe; sp += pe; sa += ae; sr += s.rmsPx; st += pt;
        mf = Math.max(mf, fe); mp = Math.max(mp, pe); ma = Math.max(ma, ae);
      }
      const row: Row = {
        cam: cam.name, points: npts, noise, trials,
        init: Object.entries(inits).map(([k, v]) => `${k}:${v}`).join(','),
        fovErr: sf / trials, posErrM: sp / trials, angErrDeg: sa / trials, rmsPx: sr / trials, postTopErrPx: st / trials,
        maxFovErr: mf, maxPosErr: mp, maxAng: ma,
      };
      rows.push(row);
      if (noise === 0) {
        check(row.fovErr < 1e-3 && row.posErrM < 1e-3 && row.angErrDeg < 1e-3, `${cam.name} ${npts} pts exact recovery (fov ${row.fovErr}, pos ${row.posErrM}, ang ${row.angErrDeg})`);
      } else {
        // loose sanity bounds; the table reports the real numbers
        check(row.fovErr < (npts === 4 ? 6 : 3) * noise, `${cam.name} ${npts} pts noise ${noise}: mean fov err ${row.fovErr.toFixed(2)}`);
        check(row.postTopErrPx < (npts === 4 ? 12 : 4) * noise, `${cam.name} ${npts} pts noise ${noise}: post-top err ${row.postTopErrPx.toFixed(2)} px`);
      }
    }
  }
}

// principal-point option on 10 points with 3D tops (should not make things worse at noise 1)
{
  const cam = CAMS[0];
  const truth = lookAtParams(cam.eye, cam.target, cam.fov, W, H);
  const pts = SETS[10].map((n) => { const q = projectParams(truth, COURT_POINTS_3D[n])!; return { name: n, u: q.u + gauss(), v: q.v + gauss() }; });
  const a = solveCamera(pts, W, H);
  const b = solveCamera(pts, W, H, { solvePrincipal: true });
  check(b.solution.rmsPx <= a.solution.rmsPx + 1e-9, 'principal-point solve does not increase rms');
  console.log(`principal-point option: rms ${a.solution.rmsPx.toFixed(3)} -> ${b.solution.rmsPx.toFixed(3)} px, pp (${b.solution.principal.map((v) => v.toFixed(1)).join(', ')})`);
}

// unknown names are ignored, too few floor points rejected
{
  let threw = false;
  try { solveCamera([{ name: 'near_left', u: 1, v: 2 }, { name: 'bogus', u: 3, v: 4 }], W, H); } catch { threw = true; }
  check(threw, 'too few floor points rejected');
}

const fmt = (v: number, d = 3) => v.toFixed(d);
console.log('camera               pts noise  init          fovErr°  (max)   posErr m (max)   angErr° (max)   rms px  postTop px');
for (const r of rows) {
  console.log(
    `${r.cam.padEnd(20)} ${String(r.points).padStart(3)} ${String(r.noise).padStart(5)}  ${r.init.padEnd(12)}  ${fmt(r.fovErr).padStart(7)} (${fmt(r.maxFovErr, 2)})  ${fmt(r.posErrM).padStart(7)} (${fmt(r.maxPosErr, 2)})  ${fmt(r.angErrDeg).padStart(6)} (${fmt(r.maxAng, 2)})  ${fmt(r.rmsPx, 2).padStart(6)}  ${fmt(r.postTopErrPx, 2).padStart(6)}`
  );
}
const ji = process.argv.indexOf('--json');
if (ji > 0) writeFileSync(process.argv[ji + 1], JSON.stringify({ rows }, null, 2));
console.log(fails ? `${fails} FAILED` : 'all camera-solve tests passed');
process.exit(fails ? 1 : 0);
