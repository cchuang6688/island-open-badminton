/**
 * Video-match camera solve (pure TS, no three.js): named court points clicked in a video frame ->
 * pinhole camera (fov, rotation, position[, principal point]) in the game's court/world frame.
 *
 * Pipeline
 *   1. DLT homography court(x, z) -> image(u, v) with Hartley normalisation (floor points, y = 0).
 *   2. Initial focal length from the homography (Zhang's two constraints for one image with a known
 *      principal point = image centre and square pixels); if that is unstable or negative, a 1-D search
 *      over the vertical fov picks the focal with the lowest reprojection after decomposition.
 *   3. R, t from H = K [r1 r3 t] (columns for world x and world z), orthonormalised.
 *   4. Levenberg-Marquardt on (log f, rotation vector, camera centre[, cx, cy]) minimising the pixel
 *      reprojection of every point, including the 3D net-post tops.
 *
 * Conventions: world = court metres (x lateral, y up, z along the court, net at z = 0). Internally a
 * computer-vision camera (x right, y down, z forward); the output CameraSolution follows three.js
 * (camera looks down its local -Z, y up): quaternion = world orientation of the camera object.
 */
import type { CameraSolution, CourtPointPx } from './types';

// ------------------------------------------------------------------ court model

/** BWF dimensions (match tools/m6-auto/court_homography.py and src/engine/CourtConstants.ts). */
const HALF_LENGTH = 6.7;
const DOUBLES_HALF_WIDTH = 3.05;
const SINGLES_HALF_WIDTH = 2.59;
const SHORT_SERVICE = 1.98;
const DOUBLES_LONG_SERVICE = 6.7 - 0.76;
/** Game net posts: COURT.POST_X = 3.09, COURT.NET_HEIGHT_POST = 1.55 (CourtConstants.ts). */
export const NET_POST_X = 3.09;
export const NET_POST_HEIGHT = 1.55;

export type Vec3 = [number, number, number];

function buildCourtPoints(): Record<string, Vec3> {
  const pts: Record<string, Vec3> = {};
  const lines: Record<string, number> = {
    baseline: HALF_LENGTH,
    long_service: DOUBLES_LONG_SERVICE,
    short_service: SHORT_SERVICE,
  };
  for (const [half, sgn] of [['near', 1], ['far', -1]] as const) {
    for (const [lname, dz] of Object.entries(lines)) {
      const z = sgn * dz;
      for (const [side, sx] of [['left', -1], ['right', 1]] as const) {
        pts[`${half}_${lname}_${side}_doubles`] = [sx * DOUBLES_HALF_WIDTH, 0, z];
        pts[`${half}_${lname}_${side}_singles`] = [sx * SINGLES_HALF_WIDTH, 0, z];
      }
      pts[`${half}_${lname}_centre`] = [0, 0, z];
    }
    pts[`${half}_left`] = [-DOUBLES_HALF_WIDTH, 0, sgn * HALF_LENGTH];
    pts[`${half}_right`] = [DOUBLES_HALF_WIDTH, 0, sgn * HALF_LENGTH];
  }
  for (const [side, sx] of [['left', -1], ['right', 1]] as const) {
    pts[`net_${side}_doubles`] = [sx * DOUBLES_HALF_WIDTH, 0, 0];
    pts[`net_${side}_singles`] = [sx * SINGLES_HALF_WIDTH, 0, 0];
    // 3D: top of the game's net posts, and the posts' floor points
    pts[`net_post_${side}_top`] = [sx * NET_POST_X, NET_POST_HEIGHT, 0];
    pts[`net_post_${side}_base`] = [sx * NET_POST_X, 0, 0];
  }
  return pts;
}

/** Every court landmark name accepted in court_px, with its world position (metres). */
export const COURT_POINTS_3D: Readonly<Record<string, Vec3>> = buildCourtPoints();

/** Names in a stable, human-friendly order (near half, net, far half). */
export const COURT_POINT_NAMES: readonly string[] = Object.keys(COURT_POINTS_3D);

export function courtPointWorld(name: string): Vec3 | null {
  return COURT_POINTS_3D[name] ?? null;
}

/** Court lines (world segments, y = 0) for drawing a reprojection check; plus the two posts. */
export function courtLineSegments(): Array<[Vec3, Vec3]> {
  const segs: Array<[Vec3, Vec3]> = [];
  const W = DOUBLES_HALF_WIDTH;
  const S = SINGLES_HALF_WIDTH;
  for (const sgn of [1, -1]) {
    for (const dz of [HALF_LENGTH, DOUBLES_LONG_SERVICE, SHORT_SERVICE]) segs.push([[-W, 0, sgn * dz], [W, 0, sgn * dz]]);
    segs.push([[0, 0, sgn * SHORT_SERVICE], [0, 0, sgn * HALF_LENGTH]]);
  }
  for (const x of [-W, W, -S, S]) segs.push([[x, 0, -HALF_LENGTH], [x, 0, HALF_LENGTH]]);
  segs.push([[-NET_POST_X, NET_POST_HEIGHT, 0], [NET_POST_X, NET_POST_HEIGHT, 0]]);
  for (const sx of [-1, 1]) segs.push([[sx * NET_POST_X, 0, 0], [sx * NET_POST_X, NET_POST_HEIGHT, 0]]);
  return segs;
}

// ------------------------------------------------------------------ small linear algebra

type Mat3 = number[]; // row-major 9

function mat3Mul(a: Mat3, b: Mat3): Mat3 {
  const r = new Array(9).fill(0);
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) {
    let s = 0;
    for (let k = 0; k < 3; k++) s += a[i * 3 + k] * b[k * 3 + j];
    r[i * 3 + j] = s;
  }
  return r;
}

function mat3Inv(m: Mat3): Mat3 | null {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-300) return null;
  const inv = [A, -(b * i - c * h), b * f - c * e, B, a * i - c * g, -(a * f - c * d), C, -(a * h - b * g), a * e - b * d];
  return inv.map((v) => v / det);
}

function mat3T(m: Mat3): Mat3 {
  return [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]];
}

function mat3Vec(m: Mat3, v: Vec3): Vec3 {
  return [
    m[0] * v[0] + m[1] * v[1] + m[2] * v[2],
    m[3] * v[0] + m[4] * v[1] + m[5] * v[2],
    m[6] * v[0] + m[7] * v[1] + m[8] * v[2],
  ];
}

const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const norm = (a: Vec3): number => Math.hypot(a[0], a[1], a[2]);
const scale = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];

/** Jacobi eigen-decomposition of a symmetric n x n matrix; returns the eigenvector of the smallest eigenvalue. */
function smallestEigenvector(Ain: number[][]): { vec: number[]; vals: number[] } {
  const n = Ain.length;
  const A = Ain.map((r) => r.slice());
  const V: number[][] = Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => (i === j ? 1 : 0)));
  for (let sweep = 0; sweep < 100; sweep++) {
    let off = 0;
    for (let p = 0; p < n; p++) for (let q = p + 1; q < n; q++) off += A[p][q] * A[p][q];
    if (off < 1e-30) break;
    for (let p = 0; p < n; p++) {
      for (let q = p + 1; q < n; q++) {
        if (Math.abs(A[p][q]) < 1e-300) continue;
        const theta = (A[q][q] - A[p][p]) / (2 * A[p][q]);
        const t = Math.sign(theta || 1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
        const c = 1 / Math.sqrt(t * t + 1);
        const s = t * c;
        for (let k = 0; k < n; k++) {
          const akp = A[k][p], akq = A[k][q];
          A[k][p] = c * akp - s * akq;
          A[k][q] = s * akp + c * akq;
        }
        for (let k = 0; k < n; k++) {
          const apk = A[p][k], aqk = A[q][k];
          A[p][k] = c * apk - s * aqk;
          A[q][k] = s * apk + c * aqk;
        }
        for (let k = 0; k < n; k++) {
          const vkp = V[k][p], vkq = V[k][q];
          V[k][p] = c * vkp - s * vkq;
          V[k][q] = s * vkp + c * vkq;
        }
      }
    }
  }
  const vals = A.map((r, i) => r[i]);
  let best = 0;
  for (let i = 1; i < n; i++) if (vals[i] < vals[best]) best = i;
  return { vec: V.map((r) => r[best]), vals };
}

/** Solve A x = b (small dense, partial pivoting). Returns null if singular. */
function solveLinear(Ain: number[][], bin: number[]): number[] | null {
  const n = bin.length;
  const A = Ain.map((r) => r.slice());
  const b = bin.slice();
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
    if (Math.abs(A[p][c]) < 1e-14) return null;
    [A[c], A[p]] = [A[p], A[c]];
    [b[c], b[p]] = [b[p], b[c]];
    for (let r = c + 1; r < n; r++) {
      const f = A[r][c] / A[c][c];
      if (f === 0) continue;
      for (let k = c; k < n; k++) A[r][k] -= f * A[c][k];
      b[r] -= f * b[c];
    }
  }
  const x = new Array(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let s = b[r];
    for (let k = r + 1; k < n; k++) s -= A[r][k] * x[k];
    x[r] = s / A[r][r];
  }
  return x;
}

// ------------------------------------------------------------------ rotations

/** Rodrigues: rotation vector -> row-major 3x3. */
export function rotvecToMat(w: Vec3): Mat3 {
  const th = norm(w);
  if (th < 1e-12) {
    // first-order
    return [1, -w[2], w[1], w[2], 1, -w[0], -w[1], w[0], 1];
  }
  const k = scale(w, 1 / th);
  const c = Math.cos(th), s = Math.sin(th), v = 1 - c;
  const [x, y, z] = k;
  return [
    c + x * x * v, x * y * v - z * s, x * z * v + y * s,
    y * x * v + z * s, c + y * y * v, y * z * v - x * s,
    z * x * v - y * s, z * y * v + x * s, c + z * z * v,
  ];
}

/** Row-major rotation matrix -> rotation vector. */
export function matToRotvec(R: Mat3): Vec3 {
  const q = matToQuat(R);
  // q = [x, y, z, w]
  const s = Math.hypot(q[0], q[1], q[2]);
  if (s < 1e-12) return [0, 0, 0];
  let ang = 2 * Math.atan2(s, q[3]);
  if (ang > Math.PI) ang -= 2 * Math.PI;
  return [(q[0] / s) * ang, (q[1] / s) * ang, (q[2] / s) * ang];
}

/** Row-major rotation matrix -> quaternion [x, y, z, w] (three.js order). */
export function matToQuat(R: Mat3): [number, number, number, number] {
  const [m11, m12, m13, m21, m22, m23, m31, m32, m33] = R;
  const tr = m11 + m22 + m33;
  let x: number, y: number, z: number, w: number;
  if (tr > 0) {
    const s = 0.5 / Math.sqrt(tr + 1);
    w = 0.25 / s; x = (m32 - m23) * s; y = (m13 - m31) * s; z = (m21 - m12) * s;
  } else if (m11 > m22 && m11 > m33) {
    const s = 2 * Math.sqrt(1 + m11 - m22 - m33);
    w = (m32 - m23) / s; x = 0.25 * s; y = (m12 + m21) / s; z = (m13 + m31) / s;
  } else if (m22 > m33) {
    const s = 2 * Math.sqrt(1 + m22 - m11 - m33);
    w = (m13 - m31) / s; x = (m12 + m21) / s; y = 0.25 * s; z = (m23 + m32) / s;
  } else {
    const s = 2 * Math.sqrt(1 + m33 - m11 - m22);
    w = (m21 - m12) / s; x = (m13 + m31) / s; y = (m23 + m32) / s; z = 0.25 * s;
  }
  const n = Math.hypot(x, y, z, w);
  return [x / n, y / n, z / n, w / n];
}

export function quatToMat(q: readonly number[]): Mat3 {
  const [x, y, z, w] = q;
  return [
    1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w),
    2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w),
    2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y),
  ];
}

/** three.js camera axes (x right, y up, looking down -z) vs CV camera (x right, y down, z forward). */
const FLIP: Mat3 = [1, 0, 0, 0, -1, 0, 0, 0, -1];

// ------------------------------------------------------------------ homography

export type Mat3x3 = number[][];

function hartley(pts: Array<[number, number]>): Mat3 {
  let cx = 0, cy = 0;
  for (const [x, y] of pts) { cx += x; cy += y; }
  cx /= pts.length; cy /= pts.length;
  let d = 0;
  for (const [x, y] of pts) d += Math.hypot(x - cx, y - cy);
  d /= pts.length;
  const s = Math.SQRT2 / Math.max(d, 1e-12);
  return [s, 0, -s * cx, 0, s, -s * cy, 0, 0, 1];
}

function applyH(H: Mat3, x: number, y: number): [number, number, number] {
  const u = H[0] * x + H[1] * y + H[2];
  const v = H[3] * x + H[4] * y + H[5];
  const w = H[6] * x + H[7] * y + H[8];
  return [u, v, w];
}

/**
 * DLT homography court(x, z, 1) -> image(u, v, w), row-major 3x3 with H[2][2] = 1 (same orientation as
 * TrackFile.homography). Hartley-normalised; throws on < 4 pairs or a degenerate configuration.
 */
export function fitHomography(court: Array<[number, number]>, image: Array<[number, number]>): Mat3x3 {
  if (court.length !== image.length) throw new Error('point counts differ');
  if (court.length < 4) throw new Error('need >= 4 floor points for a homography');
  const Tc = hartley(court);
  const Ti = hartley(image);
  const A: number[][] = Array.from({ length: 9 }, () => new Array(9).fill(0));
  const addRow = (r: number[]) => {
    for (let i = 0; i < 9; i++) for (let j = 0; j < 9; j++) A[i][j] += r[i] * r[j];
  };
  for (let k = 0; k < court.length; k++) {
    const [x, z] = applyH(Tc, court[k][0], court[k][1]);
    const [u, v] = applyH(Ti, image[k][0], image[k][1]);
    addRow([-x, -z, -1, 0, 0, 0, u * x, u * z, u]);
    addRow([0, 0, 0, -x, -z, -1, v * x, v * z, v]);
  }
  const { vec, vals } = smallestEigenvector(A);
  const sorted = vals.slice().sort((a, b) => a - b);
  if (sorted[1] < 1e-12 * Math.max(sorted[8], 1e-300)) throw new Error('degenerate point configuration');
  const Ti_inv = mat3Inv(Ti);
  if (!Ti_inv) throw new Error('bad normalisation');
  let H = mat3Mul(mat3Mul(Ti_inv, vec), Tc);
  const s = Math.abs(H[8]) > 1e-12 ? H[8] : Math.hypot(...H);
  H = H.map((v) => v / s);
  if (!H.every(Number.isFinite)) throw new Error('singular homography');
  return [H.slice(0, 3), H.slice(3, 6), H.slice(6, 9)];
}

export function homographyProject(H: Mat3x3, x: number, z: number): { u: number; v: number } | null {
  const [u, v, w] = applyH(H.flat(), x, z);
  if (Math.abs(w) < 1e-12) return null;
  return { u: u / w, v: v / w };
}

// ------------------------------------------------------------------ camera model

export interface CameraParams {
  f: number;
  cx: number;
  cy: number;
  /** World -> CV camera rotation (row-major). */
  R: Mat3;
  /** Camera centre in world (court metres). */
  C: Vec3;
}

/** Project a world point with CV params. Returns null if the point is behind the camera. */
export function projectParams(p: CameraParams, X: Vec3): { u: number; v: number; depth: number } | null {
  const pc = mat3Vec(p.R, sub(X, p.C));
  if (pc[2] <= 1e-6) return null;
  return { u: p.cx + (p.f * pc[0]) / pc[2], v: p.cy + (p.f * pc[1]) / pc[2], depth: pc[2] };
}

export function fovYFromFocal(f: number, height: number): number {
  return (2 * Math.atan(height / 2 / f) * 180) / Math.PI;
}

export function focalFromFovY(fovYDeg: number, height: number): number {
  return height / 2 / Math.tan((fovYDeg * Math.PI) / 360);
}

/** CV params -> CameraSolution (three.js pose). */
export function paramsToSolution(p: CameraParams, width: number, height: number, rmsPx: number, pointsUsed: number): CameraSolution {
  // three.js camera-from-world = FLIP * R ; world orientation of the camera object = (FLIP R)^T
  const Rwc = mat3T(mat3Mul(FLIP, p.R));
  return {
    width,
    height,
    fovYDeg: fovYFromFocal(p.f, height),
    principal: [p.cx, p.cy],
    position: [p.C[0], p.C[1], p.C[2]],
    quaternion: matToQuat(Rwc),
    rmsPx,
    pointsUsed,
  };
}

/** CameraSolution -> CV params. */
export function solutionToParams(s: CameraSolution): CameraParams {
  const Rwc = quatToMat(s.quaternion);
  const R = mat3Mul(FLIP, mat3T(Rwc)); // FLIP^-1 = FLIP
  return { f: focalFromFovY(s.fovYDeg, s.height), cx: s.principal[0], cy: s.principal[1], R, C: [...s.position] as Vec3 };
}

/**
 * Lens-free (pinhole) reprojection of a world point with a solved camera, in video pixels.
 * Returns null behind the camera.
 */
export function projectWithSolution(s: CameraSolution, x: number, y: number, z: number): { u: number; v: number } | null {
  const r = projectParams(solutionToParams(s), [x, y, z]);
  return r ? { u: r.u, v: r.v } : null;
}

/**
 * Back-project a video pixel onto the horizontal plane y = planeY (court floor by default).
 * Returns null when the ray is parallel to, or points away from, the plane.
 */
export function unprojectToPlane(s: CameraSolution, u: number, v: number, planeY = 0): { x: number; z: number } | null {
  const p = solutionToParams(s);
  const dirCam: Vec3 = [(u - p.cx) / p.f, (v - p.cy) / p.f, 1];
  const dir = mat3Vec(mat3T(p.R), dirCam);
  if (Math.abs(dir[1]) < 1e-12) return null;
  const t = (planeY - p.C[1]) / dir[1];
  if (t <= 0) return null;
  return { x: p.C[0] + t * dir[0], z: p.C[2] + t * dir[2] };
}

/** Lookat helper: CV params for a camera at `eye` looking at `target` (world up = +y), vertical fov. */
export function lookAtParams(eye: Vec3, target: Vec3, fovYDeg: number, width: number, height: number, rollDeg = 0): CameraParams {
  const fwd = sub(target, eye);
  const zc = scale(fwd, 1 / norm(fwd));
  let xc = cross(zc, [0, 1, 0]); // right = forward x world-up
  xc = scale(xc, 1 / norm(xc));
  let yc = cross(zc, xc);
  if (rollDeg) {
    const a = (rollDeg * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
    const x2: Vec3 = [c * xc[0] + s * yc[0], c * xc[1] + s * yc[1], c * xc[2] + s * yc[2]];
    const y2: Vec3 = [-s * xc[0] + c * yc[0], -s * xc[1] + c * yc[1], -s * xc[2] + c * yc[2]];
    xc = x2; yc = y2;
  }
  return { f: focalFromFovY(fovYDeg, height), cx: width / 2, cy: height / 2, R: [...xc, ...yc, ...zc], C: [...eye] as Vec3 };
}

// ------------------------------------------------------------------ initial pose from homography

/** Decompose H (court x,z -> image) for a given focal and principal point into R (world->CV) and C. */
function decomposeH(H: Mat3, f: number, cx: number, cy: number): CameraParams | null {
  const Kinv: Mat3 = [1 / f, 0, -cx / f, 0, 1 / f, -cy / f, 0, 0, 1];
  const M = mat3Mul(Kinv, H);
  const m1: Vec3 = [M[0], M[3], M[6]];
  const m2: Vec3 = [M[1], M[4], M[7]];
  const m3: Vec3 = [M[2], M[5], M[8]];
  let lam = 2 / (norm(m1) + norm(m2));
  if (!Number.isFinite(lam)) return null;
  // the court centre (0, 0) maps to camera point lam * m3; it must be in front (z > 0)
  if (m3[2] * lam < 0) lam = -lam;
  let rx = scale(m1, lam);
  let rz = scale(m2, lam);
  const t = scale(m3, lam);
  rx = scale(rx, 1 / norm(rx));
  rz = sub(rz, scale(rx, dot(rz, rx)));
  rz = scale(rz, 1 / norm(rz));
  const ry = cross(rz, rx);
  // columns: R = [rx ry rz] maps world (x, y, z) into camera
  const R: Mat3 = [rx[0], ry[0], rz[0], rx[1], ry[1], rz[1], rx[2], ry[2], rz[2]];
  const C = scale(mat3Vec(mat3T(R), t), -1);
  if (!C.every(Number.isFinite)) return null;
  return { f, cx, cy, R, C };
}

/** Zhang-style focal from one homography with known principal point and square pixels (null if unstable). */
export function focalFromHomography(H: Mat3, cx: number, cy: number): number | null {
  // shift the principal point to the origin
  const T: Mat3 = [1, 0, -cx, 0, 1, -cy, 0, 0, 1];
  const G = mat3Mul(T, H);
  const h1: Vec3 = [G[0], G[3], G[6]];
  const h2: Vec3 = [G[1], G[4], G[7]];
  // with w = 1/f^2:  w*(a1) + b1 = 0 (orthogonality), w*(a2) + b2 = 0 (equal norms)
  const a1 = h1[0] * h2[0] + h1[1] * h2[1];
  const b1 = h1[2] * h2[2];
  const a2 = h1[0] * h1[0] + h1[1] * h1[1] - h2[0] * h2[0] - h2[1] * h2[1];
  const b2 = h1[2] * h1[2] - h2[2] * h2[2];
  const den = a1 * a1 + a2 * a2;
  if (den < 1e-300) return null;
  const w = -(a1 * b1 + a2 * b2) / den;
  if (!(w > 0)) return null;
  const f = 1 / Math.sqrt(w);
  if (!Number.isFinite(f)) return null;
  // consistency: both equations should agree; reject if the residual is large relative to the terms
  const r1 = Math.abs(w * a1 + b1) / (Math.abs(w * a1) + Math.abs(b1) + 1e-300);
  const r2 = Math.abs(w * a2 + b2) / (Math.abs(w * a2) + Math.abs(b2) + 1e-300);
  if (Math.max(r1, r2) > 0.5) return null;
  return f;
}

// ------------------------------------------------------------------ Levenberg-Marquardt

interface Obs {
  name: string;
  X: Vec3;
  u: number;
  v: number;
}

function residuals(p: CameraParams, obs: Obs[]): number[] {
  const r: number[] = [];
  for (const o of obs) {
    const pr = projectParams(p, o.X);
    if (!pr) {
      r.push(1e4, 1e4);
    } else {
      r.push(pr.u - o.u, pr.v - o.v);
    }
  }
  return r;
}

function rms(r: number[]): number {
  let s = 0;
  for (const v of r) s += v * v;
  return Math.sqrt(s / Math.max(1, r.length / 2));
}

/** Parameter vector: [log f, w0, w1, w2 (rotation increment about R0), Cx, Cy, Cz, (cx, cy)] */
function unpack(x: number[], R0: Mat3, withPP: boolean, cx0: number, cy0: number): CameraParams {
  const dR = rotvecToMat([x[1], x[2], x[3]]);
  return {
    f: Math.exp(x[0]),
    R: mat3Mul(dR, R0),
    C: [x[4], x[5], x[6]],
    cx: withPP ? x[7] : cx0,
    cy: withPP ? x[8] : cy0,
  };
}

export interface LmOptions {
  solvePrincipal?: boolean;
  /** Prior on the principal point (px) toward the image centre when solving it; 0 = none. Default 0.05*width. */
  principalPriorPx?: number;
  maxIter?: number;
}

function levenbergMarquardt(init: CameraParams, obs: Obs[], width: number, height: number, opts: LmOptions): { p: CameraParams; rms: number; iters: number } {
  const withPP = !!opts.solvePrincipal;
  const prior = opts.principalPriorPx ?? 0.05 * width;
  let R0 = init.R;
  let x = [Math.log(init.f), 0, 0, 0, init.C[0], init.C[1], init.C[2]];
  if (withPP) x.push(init.cx, init.cy);
  const n = x.length;
  const cost = (xv: number[], R: Mat3): number[] => {
    const p = unpack(xv, R, withPP, init.cx, init.cy);
    const r = residuals(p, obs);
    if (withPP && prior > 0) r.push((p.cx - width / 2) / prior, (p.cy - height / 2) / prior);
    return r;
  };
  const sq = (r: number[]) => r.reduce((a, v) => a + v * v, 0);
  let r = cost(x, R0);
  let E = sq(r);
  let lambda = 1e-3;
  const steps = [1e-6, 1e-7, 1e-7, 1e-7, 1e-5, 1e-5, 1e-5, 1e-3, 1e-3];
  let iters = 0;
  for (; iters < (opts.maxIter ?? 200); iters++) {
    // numeric Jacobian (central differences)
    const J: number[][] = r.map(() => new Array(n).fill(0));
    for (let k = 0; k < n; k++) {
      const h = steps[k] * Math.max(1, Math.abs(k >= 4 ? x[k] : 1));
      const xp = x.slice(); xp[k] += h;
      const xm = x.slice(); xm[k] -= h;
      const rp = cost(xp, R0), rm = cost(xm, R0);
      for (let i = 0; i < r.length; i++) J[i][k] = (rp[i] - rm[i]) / (2 * h);
    }
    const JTJ: number[][] = Array.from({ length: n }, () => new Array(n).fill(0));
    const JTr = new Array(n).fill(0);
    for (let i = 0; i < r.length; i++) {
      for (let a = 0; a < n; a++) {
        JTr[a] += J[i][a] * r[i];
        for (let b = a; b < n; b++) JTJ[a][b] += J[i][a] * J[i][b];
      }
    }
    for (let a = 0; a < n; a++) for (let b = 0; b < a; b++) JTJ[a][b] = JTJ[b][a];
    let improved = false;
    for (let tries = 0; tries < 12; tries++) {
      const A = JTJ.map((row, i) => row.map((v, j) => (i === j ? v + lambda * Math.max(v, 1e-9) : v)));
      const dx = solveLinear(A, JTr.map((v) => -v));
      if (!dx) { lambda *= 10; continue; }
      const xn = x.map((v, i) => v + dx[i]);
      const rn = cost(xn, R0);
      const En = sq(rn);
      if (Number.isFinite(En) && En < E) {
        // fold the rotation increment into R0 so the rotation vector stays small
        R0 = mat3Mul(rotvecToMat([xn[1], xn[2], xn[3]]), R0);
        xn[1] = xn[2] = xn[3] = 0;
        const relDrop = (E - En) / Math.max(E, 1e-300);
        x = xn; r = cost(x, R0); E = sq(r);
        lambda = Math.max(lambda / 10, 1e-12);
        improved = true;
        if (relDrop < 1e-12 || E < 1e-20) iters = 1e9;
        break;
      }
      lambda *= 10;
    }
    if (!improved) break;
  }
  const p = unpack(x, R0, withPP, init.cx, init.cy);
  return { p, rms: rms(residuals(p, obs)), iters: Math.min(iters, opts.maxIter ?? 200) };
}

// ------------------------------------------------------------------ public solve

export interface PointResidual {
  name: string;
  u: number;
  v: number;
  /** Reprojected position (px). */
  pu: number;
  pv: number;
  errPx: number;
}

export interface SolveResult {
  solution: CameraSolution;
  /** Floor homography court(x, z) -> image (row-major), from the DLT. */
  homography: Mat3x3;
  residuals: PointResidual[];
  /** How the initial focal was found. */
  init: 'zhang' | 'fov-search';
  initFovYDeg: number;
  iterations: number;
  /** Names that were ignored (unknown name or non-finite pixel). */
  ignored: string[];
}

export interface SolveOptions extends LmOptions {
  /** Principal point (defaults to the image centre). */
  principal?: [number, number];
}

/**
 * Solve the pinhole camera from >= 4 named floor points (+ optional 3D points such as net post tops).
 * Throws an Error with a readable message when the input cannot be solved.
 */
export function solveCamera(points: CourtPointPx[], width: number, height: number, opts: SolveOptions = {}): SolveResult {
  const ignored: string[] = [];
  const obs: Obs[] = [];
  const seen = new Set<string>();
  for (const p of points) {
    const X = COURT_POINTS_3D[p.name];
    if (!X || !Number.isFinite(p.u) || !Number.isFinite(p.v) || seen.has(p.name)) {
      ignored.push(p.name);
      continue;
    }
    seen.add(p.name);
    obs.push({ name: p.name, X, u: p.u, v: p.v });
  }
  const floor = obs.filter((o) => Math.abs(o.X[1]) < 1e-9);
  if (floor.length < 4) throw new Error(`需要至少 4 個地面點（目前 ${floor.length} 個）`);
  const H = fitHomography(floor.map((o) => [o.X[0], o.X[2]] as [number, number]), floor.map((o) => [o.u, o.v] as [number, number]));
  const Hf = H.flat();
  const cx = opts.principal?.[0] ?? width / 2;
  const cy = opts.principal?.[1] ?? height / 2;

  const evalInit = (f: number): { p: CameraParams; e: number } | null => {
    const p = decomposeH(Hf, f, cx, cy);
    if (!p) return null;
    const e = rms(residuals(p, obs));
    return Number.isFinite(e) ? { p, e } : null;
  };

  let init: 'zhang' | 'fov-search' = 'zhang';
  let best: { p: CameraParams; e: number } | null = null;
  const fz = focalFromHomography(Hf, cx, cy);
  if (fz && fovYFromFocal(fz, height) > 2 && fovYFromFocal(fz, height) < 140) best = evalInit(fz);
  // 1-D search over fov (also used to sanity-check the closed form)
  let searchBest: { p: CameraParams; e: number } | null = null;
  for (let fov = 3; fov <= 120; fov += 1) {
    const c = evalInit(focalFromFovY(fov, height));
    if (c && (!searchBest || c.e < searchBest.e)) searchBest = c;
  }
  if (searchBest) {
    // refine the search with a golden-section step around the best degree
    let lo = Math.max(1, fovYFromFocal(searchBest.p.f, height) - 1);
    let hi = Math.min(150, fovYFromFocal(searchBest.p.f, height) + 1);
    for (let k = 0; k < 40; k++) {
      const m1 = lo + (hi - lo) * 0.382, m2 = lo + (hi - lo) * 0.618;
      const e1 = evalInit(focalFromFovY(m1, height))?.e ?? Infinity;
      const e2 = evalInit(focalFromFovY(m2, height))?.e ?? Infinity;
      if (e1 < e2) hi = m2; else lo = m1;
    }
    const c = evalInit(focalFromFovY((lo + hi) / 2, height));
    if (c && c.e < searchBest.e) searchBest = c;
  }
  if (!best || (searchBest && searchBest.e < best.e * 0.5 - 0.5)) {
    best = searchBest;
    init = 'fov-search';
  }
  if (!best) throw new Error('無法從這些點求出相機（點的位置可能有誤）');
  const initFovYDeg = fovYFromFocal(best.p.f, height);

  const canPP = !!opts.solvePrincipal && obs.length >= 6 && obs.some((o) => Math.abs(o.X[1]) > 1e-9);
  let lm = levenbergMarquardt(best.p, obs, width, height, { ...opts, solvePrincipal: false });
  if (canPP) {
    const lm2 = levenbergMarquardt(lm.p, obs, width, height, opts);
    if (lm2.rms <= lm.rms) lm = { ...lm2, iters: lm.iters + lm2.iters };
  }
  const p = lm.p;
  const res: PointResidual[] = obs.map((o) => {
    const pr = projectParams(p, o.X);
    const pu = pr ? pr.u : NaN, pv = pr ? pr.v : NaN;
    return { name: o.name, u: o.u, v: o.v, pu, pv, errPx: pr ? Math.hypot(pu - o.u, pv - o.v) : Infinity };
  });
  return {
    solution: paramsToSolution(p, width, height, lm.rms, obs.length),
    homography: H,
    residuals: res,
    init,
    initFovYDeg,
    iterations: lm.iters,
    ignored,
  };
}

/** Angle (deg) between two camera orientations given as three.js quaternions. */
export function quatAngleDeg(a: readonly number[], b: readonly number[]): number {
  const d = Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3]);
  return (2 * Math.acos(Math.min(1, d)) * 180) / Math.PI;
}
