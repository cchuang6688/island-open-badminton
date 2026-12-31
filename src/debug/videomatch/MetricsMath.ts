/**
 * Video-match metric math (pure, no three.js / DOM, so Node unit tests can run it).
 *
 * Every comparison uses the SAME formula on both sides:
 *   image space: 2D angles from a Skel2D (video: BlazePose landmarks; game: rig joints projected through the
 *                solved camera onto the same video pixels),
 *   court space: pelvis speed / tangential acceleration and step landings in metres on the court plane.
 */
import type { Landmark2D } from './types';
import { localPolyFit } from './TrackFormat';

export type P2 = [number, number] | null;

/** BlazePose landmark indices used here */
export const BP = {
  nose: 0,
  lSh: 11,
  rSh: 12,
  lEl: 13,
  rEl: 14,
  lWr: 15,
  rWr: 16,
  lHip: 23,
  rHip: 24,
  lKnee: 25,
  rKnee: 26,
  lAnk: 27,
  rAnk: 28,
  lHeel: 29,
  rHeel: 30,
  lToe: 31,
  rToe: 32,
} as const;
export type SkelKey = keyof typeof BP;
export type Skel2D = Record<SkelKey, P2>;
export const SKEL_KEYS = Object.keys(BP) as SkelKey[];

/** Bones drawn by the overlay (same for video and game) */
export const SKEL_BONES: Array<[SkelKey, SkelKey]> = [
  ['lSh', 'rSh'],
  ['lHip', 'rHip'],
  ['lSh', 'lHip'],
  ['rSh', 'rHip'],
  ['lSh', 'lEl'],
  ['lEl', 'lWr'],
  ['rSh', 'rEl'],
  ['rEl', 'rWr'],
  ['lHip', 'lKnee'],
  ['lKnee', 'lAnk'],
  ['rHip', 'rKnee'],
  ['rKnee', 'rAnk'],
  ['lAnk', 'lHeel'],
  ['lHeel', 'lToe'],
  ['lAnk', 'lToe'],
  ['rAnk', 'rHeel'],
  ['rHeel', 'rToe'],
  ['rAnk', 'rToe'],
];

export function emptySkel(): Skel2D {
  const s = {} as Skel2D;
  for (const k of SKEL_KEYS) s[k] = null;
  return s;
}

export function skelFromLandmarks(kp: Landmark2D[] | null | undefined, minVis = 0.3): Skel2D | null {
  if (!kp || kp.length < 33) return null;
  const s = emptySkel();
  let any = false;
  for (const k of SKEL_KEYS) {
    const l = kp[BP[k]];
    if (l && Number.isFinite(l[0]) && Number.isFinite(l[1]) && (l[2] ?? 1) >= minVis) {
      s[k] = [l[0], l[1]];
      any = true;
    }
  }
  return any ? s : null;
}

// ------------------------------------------------------------------ 2D angle primitives

const DEG = 180 / Math.PI;
const mid = (a: P2, b: P2): P2 => (a && b ? [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2] : null);

/** Interior angle at b of the polyline a-b-c, degrees (180 = straight) */
export function interiorAngle(a: P2, b: P2, c: P2): number {
  if (!a || !b || !c) return NaN;
  const ux = a[0] - b[0];
  const uy = a[1] - b[1];
  const vx = c[0] - b[0];
  const vy = c[1] - b[1];
  const nu = Math.hypot(ux, uy);
  const nv = Math.hypot(vx, vy);
  if (nu < 1e-9 || nv < 1e-9) return NaN;
  const cos = Math.max(-1, Math.min(1, (ux * vx + uy * vy) / (nu * nv)));
  return Math.acos(cos) * DEG;
}

/** Signed angle from vector u to vector v in image coordinates (v down), degrees in (-180, 180] */
export function signedAngle(u: [number, number], v: [number, number]): number {
  const cross = u[0] * v[1] - u[1] * v[0];
  const dot = u[0] * v[0] + u[1] * v[1];
  if (Math.hypot(cross, dot) < 1e-12) return NaN;
  return Math.atan2(cross, dot) * DEG;
}

/** Trunk lean: hip-mid -> shoulder-mid against image vertical (up), degrees, + = toward image right */
export function trunkLean(s: Skel2D): number {
  const h = mid(s.lHip, s.rHip);
  const sh = mid(s.lSh, s.rSh);
  if (!h || !sh) return NaN;
  const dx = sh[0] - h[0];
  const dy = sh[1] - h[1];
  if (Math.hypot(dx, dy) < 1e-9) return NaN;
  return Math.atan2(dx, -dy) * DEG;
}

export function kneeAngle(s: Skel2D, side: 'l' | 'r'): number {
  return side === 'l' ? interiorAngle(s.lHip, s.lKnee, s.lAnk) : interiorAngle(s.rHip, s.rKnee, s.rAnk);
}

export function hipAngle(s: Skel2D, side: 'l' | 'r'): number {
  return side === 'l' ? interiorAngle(s.lSh, s.lHip, s.lKnee) : interiorAngle(s.rSh, s.rHip, s.rKnee);
}

/** Arm swing: upper arm (shoulder -> elbow) against the trunk-down direction (shoulder-mid -> hip-mid), signed degrees */
export function armSwing(s: Skel2D, side: 'l' | 'r'): number {
  const h = mid(s.lHip, s.rHip);
  const sh = mid(s.lSh, s.rSh);
  const S = side === 'l' ? s.lSh : s.rSh;
  const E = side === 'l' ? s.lEl : s.rEl;
  if (!h || !sh || !S || !E) return NaN;
  return signedAngle([h[0] - sh[0], h[1] - sh[1]], [E[0] - S[0], E[1] - S[1]]);
}

export function pelvisV(s: Skel2D): number {
  const h = mid(s.lHip, s.rHip);
  return h ? h[1] : NaN;
}

export const IMAGE_METRICS = ['trunkLean', 'kneeL', 'kneeR', 'hipL', 'hipR', 'armL', 'armR', 'pelvisBob'] as const;
export type ImageMetric = (typeof IMAGE_METRICS)[number];
export const IMAGE_METRIC_UNIT: Record<ImageMetric, string> = {
  trunkLean: 'deg',
  kneeL: 'deg',
  kneeR: 'deg',
  hipL: 'deg',
  hipR: 'deg',
  armL: 'deg',
  armR: 'deg',
  pelvisBob: 'px',
};

/** Image-space metric series for skeletons at times t (pelvisBob = hip-mid v minus its 0.4 s moving mean) */
export function imageSeries(t: ArrayLike<number>, skels: Array<Skel2D | null>, bobHalfWindow = 0.2): Record<ImageMetric, Float64Array> {
  const n = t.length;
  const out = {} as Record<ImageMetric, Float64Array>;
  for (const k of IMAGE_METRICS) out[k] = new Float64Array(n).fill(NaN);
  const pv = new Float64Array(n).fill(NaN);
  for (let i = 0; i < n; i++) {
    const s = skels[i];
    if (!s) continue;
    out.trunkLean[i] = trunkLean(s);
    out.kneeL[i] = kneeAngle(s, 'l');
    out.kneeR[i] = kneeAngle(s, 'r');
    out.hipL[i] = hipAngle(s, 'l');
    out.hipR[i] = hipAngle(s, 'r');
    out.armL[i] = armSwing(s, 'l');
    out.armR[i] = armSwing(s, 'r');
    pv[i] = pelvisV(s);
  }
  out.pelvisBob = detrend(t, pv, bobHalfWindow);
  return out;
}

/** y minus its moving mean over |dt| <= h (finite samples only) */
export function detrend(t: ArrayLike<number>, y: ArrayLike<number>, h: number): Float64Array {
  const n = t.length;
  const out = new Float64Array(n).fill(NaN);
  let lo = 0;
  let hi = 0;
  for (let i = 0; i < n; i++) {
    if (!Number.isFinite(y[i])) continue;
    while (lo < n && t[lo] < t[i] - h - 1e-9) lo++;
    if (hi < i) hi = i;
    while (hi + 1 < n && t[hi + 1] <= t[i] + h + 1e-9) hi++;
    let s = 0;
    let c = 0;
    for (let j = lo; j <= hi; j++) {
      if (Number.isFinite(y[j])) {
        s += y[j];
        c++;
      }
    }
    out[i] = y[i] - s / c;
  }
  return out;
}

// ------------------------------------------------------------------ court space

export interface SpeedProfile {
  speed: Float64Array;
  /** Tangential acceleration d|v|/dt (m/s^2) */
  accel: Float64Array;
  peakSpeed: number;
  peakAccel: number;
  /** Most negative d|v|/dt, reported as a positive number */
  peakDecel: number;
}

/**
 * Speed and tangential acceleration from court positions. Both sides go through the same local
 * quadratic fit (half window h) so smoothing does not bias the comparison.
 */
export function speedProfile(t: ArrayLike<number>, x: ArrayLike<number>, z: ArrayLike<number>, h = 0.1): SpeedProfile {
  const fx = localPolyFit(t, x, h, 2);
  const fz = localPolyFit(t, z, h, 2);
  const n = t.length;
  const speed = new Float64Array(n).fill(NaN);
  for (let i = 0; i < n; i++) speed[i] = Math.hypot(fx.dy[i], fz.dy[i]);
  const acc = localPolyFit(t, speed, h, 2).dy;
  return {
    speed,
    accel: acc,
    peakSpeed: finiteMax(speed),
    peakAccel: finiteMax(acc),
    peakDecel: -finiteMin(acc),
  };
}

export interface StepLike {
  t: number;
  x: number;
  z: number;
  foot: 'L' | 'R';
}

export interface StepStats {
  n: number;
  /** Distance between consecutive landings (any foot), m */
  lengths: number[];
  /** Time between consecutive landings, s */
  intervals: number[];
  meanLength: number;
  meanInterval: number;
  /** Landings per second over the window */
  cadence: number;
}

export function stepStats(steps: StepLike[], t0: number, t1: number): StepStats {
  const s = steps.filter((e) => e.t >= t0 && e.t <= t1).sort((a, b) => a.t - b.t);
  const lengths: number[] = [];
  const intervals: number[] = [];
  for (let i = 1; i < s.length; i++) {
    lengths.push(Math.hypot(s[i].x - s[i - 1].x, s[i].z - s[i - 1].z));
    intervals.push(s[i].t - s[i - 1].t);
  }
  return {
    n: s.length,
    lengths,
    intervals,
    meanLength: mean(lengths),
    meanInterval: mean(intervals),
    cadence: t1 > t0 ? s.length / (t1 - t0) : NaN,
  };
}

/** Pair each step of a with the nearest same-foot step of b within tol seconds (greedy, one-to-one) */
export function matchSteps(a: StepLike[], b: StepLike[], tol = 0.15): {
  pairs: Array<{ a: StepLike; b: StepLike; dt: number; dist: number }>;
  meanDt: number;
  meanAbsDt: number;
  meanDist: number;
  unmatchedA: number;
  unmatchedB: number;
} {
  const used = new Set<number>();
  const pairs: Array<{ a: StepLike; b: StepLike; dt: number; dist: number }> = [];
  for (const ea of a) {
    let best = -1;
    let bestDt = Infinity;
    b.forEach((eb, j) => {
      if (used.has(j) || eb.foot !== ea.foot) return;
      const d = Math.abs(eb.t - ea.t);
      if (d <= tol && d < bestDt) {
        bestDt = d;
        best = j;
      }
    });
    if (best >= 0) {
      used.add(best);
      const eb = b[best];
      pairs.push({ a: ea, b: eb, dt: eb.t - ea.t, dist: Math.hypot(eb.x - ea.x, eb.z - ea.z) });
    }
  }
  return {
    pairs,
    meanDt: mean(pairs.map((p) => p.dt)),
    meanAbsDt: mean(pairs.map((p) => Math.abs(p.dt))),
    meanDist: mean(pairs.map((p) => p.dist)),
    unmatchedA: a.length - pairs.length,
    unmatchedB: b.length - pairs.length,
  };
}

// ------------------------------------------------------------------ series comparison

export interface SeriesDiff {
  /** Samples where both are finite */
  n: number;
  meanA: number;
  meanB: number;
  minA: number;
  minB: number;
  maxA: number;
  maxB: number;
  /** mean |a - b| */
  mad: number;
  rms: number;
  /** Lag (s) maximising the correlation of a(t) with b(t + lag); + = b (game) later than a (video) */
  lag: number;
  /** Pearson correlation at zero lag, and at the best lag */
  corr0: number;
  corrLag: number;
}

export function seriesDiff(t: ArrayLike<number>, a: ArrayLike<number>, b: ArrayLike<number>, maxLag = 0.4): SeriesDiff {
  const n = t.length;
  let cnt = 0;
  let sa = 0;
  let sb = 0;
  let sad = 0;
  let sq = 0;
  let minA = Infinity, minB = Infinity, maxA = -Infinity, maxB = -Infinity;
  for (let i = 0; i < n; i++) {
    const x = a[i];
    const y = b[i];
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    cnt++;
    sa += x;
    sb += y;
    sad += Math.abs(x - y);
    sq += (x - y) * (x - y);
    minA = Math.min(minA, x);
    minB = Math.min(minB, y);
    maxA = Math.max(maxA, x);
    maxB = Math.max(maxB, y);
  }
  const cc = crossCorrLag(t, a, b, maxLag);
  return {
    n: cnt,
    meanA: cnt ? sa / cnt : NaN,
    meanB: cnt ? sb / cnt : NaN,
    minA: cnt ? minA : NaN,
    minB: cnt ? minB : NaN,
    maxA: cnt ? maxA : NaN,
    maxB: cnt ? maxB : NaN,
    mad: cnt ? sad / cnt : NaN,
    rms: cnt ? Math.sqrt(sq / cnt) : NaN,
    lag: cc.lag,
    corr0: cc.corr0,
    corrLag: cc.corr,
  };
}

/** Pearson correlation of a[i] with b[i + shift] over finite pairs (null when < 8 pairs or no variance) */
export function shiftedCorr(a: ArrayLike<number>, b: ArrayLike<number>, shift: number): number {
  const n = a.length;
  let c = 0, sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0;
  for (let i = 0; i < n; i++) {
    const j = i + shift;
    if (j < 0 || j >= n) continue;
    const x = a[i];
    const y = b[j];
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    c++;
    sa += x;
    sb += y;
    saa += x * x;
    sbb += y * y;
    sab += x * y;
  }
  if (c < 8) return NaN;
  const va = saa - (sa * sa) / c;
  const vb = sbb - (sb * sb) / c;
  if (va <= 1e-12 || vb <= 1e-12) return NaN;
  return (sab - (sa * sb) / c) / Math.sqrt(va * vb);
}

/**
 * Timing lag by cross-correlation on (near-)uniform samples: integer shifts within +-maxLag, refined by a
 * parabola through the best three. + = b later than a.
 */
export function crossCorrLag(t: ArrayLike<number>, a: ArrayLike<number>, b: ArrayLike<number>, maxLag = 0.4): { lag: number; corr: number; corr0: number } {
  const n = t.length;
  const corr0 = shiftedCorr(a, b, 0);
  if (n < 8) return { lag: NaN, corr: NaN, corr0 };
  const dt = (t[n - 1] - t[0]) / (n - 1);
  if (!(dt > 0)) return { lag: NaN, corr: NaN, corr0 };
  const K = Math.max(0, Math.min(n - 8, Math.round(maxLag / dt)));
  let best = NaN;
  let bestK = 0;
  const cs: number[] = [];
  for (let k = -K; k <= K; k++) {
    const c = shiftedCorr(a, b, k);
    cs.push(c);
    if (Number.isFinite(c) && !(c <= best)) {
      best = c;
      bestK = k;
    }
  }
  if (!Number.isFinite(best)) return { lag: NaN, corr: NaN, corr0 };
  let frac = 0;
  const idx = bestK + K;
  if (idx > 0 && idx < cs.length - 1 && Number.isFinite(cs[idx - 1]) && Number.isFinite(cs[idx + 1])) {
    const y0 = cs[idx - 1];
    const y1 = cs[idx];
    const y2 = cs[idx + 1];
    const den = y0 - 2 * y1 + y2;
    if (den < -1e-12) frac = Math.max(-0.5, Math.min(0.5, (0.5 * (y0 - y2)) / den));
  }
  return { lag: (bestK + frac) * dt, corr: best, corr0 };
}

// ------------------------------------------------------------------ small helpers

export function mean(a: ArrayLike<number>): number {
  let s = 0;
  let c = 0;
  for (let i = 0; i < a.length; i++) {
    if (Number.isFinite(a[i])) {
      s += a[i];
      c++;
    }
  }
  return c ? s / c : NaN;
}

export function finiteMax(a: ArrayLike<number>): number {
  let m = -Infinity;
  for (let i = 0; i < a.length; i++) if (Number.isFinite(a[i]) && a[i] > m) m = a[i];
  return m === -Infinity ? NaN : m;
}

export function finiteMin(a: ArrayLike<number>): number {
  let m = Infinity;
  for (let i = 0; i < a.length; i++) if (Number.isFinite(a[i]) && a[i] < m) m = a[i];
  return m === Infinity ? NaN : m;
}

/** Resample y(t) (sorted t) at times tq by linear interpolation; NaN outside or across non-finite neighbours */
export function resample(t: ArrayLike<number>, y: ArrayLike<number>, tq: ArrayLike<number>): Float64Array {
  const out = new Float64Array(tq.length).fill(NaN);
  const n = t.length;
  if (n === 0) return out;
  let j = 0;
  for (let i = 0; i < tq.length; i++) {
    const q = tq[i];
    if (q < t[0] - 1e-9 || q > t[n - 1] + 1e-9) continue;
    while (j + 1 < n && t[j + 1] < q) j++;
    const k = Math.min(n - 1, j + 1);
    const span = t[k] - t[j];
    const f = span > 1e-12 ? Math.max(0, Math.min(1, (q - t[j]) / span)) : 0;
    const a = y[j];
    const b = y[k];
    if (Number.isFinite(a) && Number.isFinite(b)) out[i] = a + (b - a) * f;
    else if (f < 0.5 && Number.isFinite(a)) out[i] = a;
    else if (f >= 0.5 && Number.isFinite(b)) out[i] = b;
  }
  return out;
}

export function csvEscape(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number') return Number.isFinite(v) ? String(Math.round(v * 1e5) / 1e5) : '';
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCSV(header: string[], rows: unknown[][]): string {
  return [header.map(csvEscape).join(','), ...rows.map((r) => r.map(csvEscape).join(','))].join('\n') + '\n';
}
