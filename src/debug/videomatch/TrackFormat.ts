/**
 * Video-match track files (TrackFile v1, see types.ts): validation, normalisation and time lookup.
 *
 * Pure TypeScript with type-only imports (no three.js, no DOM), so the unit tests can run it in Node.
 *
 *   validateTrack(raw)          -> { ok, errors, warnings }
 *   normaliseTrack(raw, opts)   -> NormTrack: frames sorted / de-duplicated, short gaps of the court points
 *                                  filled, court points smoothed (local quadratic least squares in time,
 *                                  i.e. Savitzky-Golay on the real frame times), velocities from the same fit
 *   samplePlayer(p, t)          -> interpolated state at any video time (court points, velocity, landmarks)
 *   stepEvents(track, playerId) -> step landings (track events, or derived from the ankle points)
 */
import type { Landmark2D, TrackEvent, TrackFile, TrackPlayerFrame } from './types';

export type SmoothKind = 'none' | 'sg' | 'central';

export interface NormaliseOptions {
  /** Court-point smoothing: 'sg' = local quadratic fit (default), 'central' = moving average, 'none' */
  smooth?: SmoothKind;
  /** Half width of the smoothing window, seconds (default 0.1 s; ~3 frames at 30 fps) */
  smoothHalfWindow?: number;
  /** Fill gaps in court points up to this length (s) by linear interpolation (default 0.3 s) */
  maxGap?: number;
  /** Landmarks with visibility below this are treated as missing (default 0.3) */
  minVisibility?: number;
}

/** One court-point channel (x/z in metres) on the player's frame times; NaN = not measured / not filled */
export interface Channel2 {
  x: Float64Array;
  z: Float64Array;
  /** 1 = measured, 2 = gap-filled, 0 = missing */
  q: Uint8Array;
  vx: Float64Array;
  vz: Float64Array;
  /** Gap-filled but unsmoothed positions (metrics apply their own identical fit to video and game) */
  rawX: Float64Array;
  rawZ: Float64Array;
}

export interface NormPlayer {
  id: string;
  side: 'near' | 'far';
  gender?: 'M' | 'W';
  frames: TrackPlayerFrame[];
  t: Float64Array;
  pelvis: Channel2;
  lAnkle: Channel2;
  rAnkle: Channel2;
}

export interface NormTrack {
  file: TrackFile;
  players: NormPlayer[];
  events: TrackEvent[];
  t0: number;
  t1: number;
  fps: number;
  warnings: string[];
  options: Required<NormaliseOptions>;
}

export interface PlayerSample {
  t: number;
  /** Index of the frame at or before t (clamped) */
  i: number;
  frac: number;
  pelvis: [number, number] | null;
  vel: [number, number] | null;
  lAnkle: [number, number] | null;
  rAnkle: [number, number] | null;
  /** Landmarks interpolated between the two neighbouring frames (nearest frame when only one has a pose) */
  kp: Landmark2D[] | null;
  conf: number;
}

export interface StepEvent {
  t: number;
  foot: 'L' | 'R';
  x: number;
  z: number;
  type: string;
  source: 'event' | 'derived';
}

const DEFAULTS: Required<NormaliseOptions> = {
  smooth: 'sg',
  smoothHalfWindow: 0.1,
  maxGap: 0.3,
  minVisibility: 0.3,
};

// ------------------------------------------------------------------ validation

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isPt = (v: unknown): boolean => v === null || v === undefined || (Array.isArray(v) && v.length >= 2 && isNum(v[0]) && isNum(v[1]));

export function validateTrack(raw: unknown): { ok: boolean; errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  const f = raw as Partial<TrackFile> | null;
  if (!f || typeof f !== 'object') return { ok: false, errors: ['not an object'], warnings };
  if (f.format !== 'island-video-track') errors.push(`format must be "island-video-track" (got ${JSON.stringify(f.format)})`);
  if (f.version !== 1) errors.push(`unsupported version ${JSON.stringify(f.version)} (this build reads version 1)`);
  const v = f.video;
  if (!v || !isNum(v.fps) || v.fps <= 0 || !isNum(v.width) || !isNum(v.height)) errors.push('video.fps / width / height missing');
  if (!Array.isArray(f.players) || f.players.length === 0) errors.push('players[] missing or empty');
  else {
    f.players.forEach((p, pi) => {
      if (!p || typeof p.id !== 'string') errors.push(`players[${pi}].id missing`);
      if (p && p.side !== 'near' && p.side !== 'far') errors.push(`players[${pi}].side must be near|far`);
      if (!p || !Array.isArray(p.frames)) {
        errors.push(`players[${pi}].frames missing`);
        return;
      }
      let bad = 0;
      let badKp = 0;
      for (const fr of p.frames) {
        if (!fr || !isNum(fr.t)) {
          bad++;
          continue;
        }
        if (!isPt(fr.pelvis) || !isPt(fr.lAnkle) || !isPt(fr.rAnkle)) bad++;
        if (fr.kp != null && (!Array.isArray(fr.kp) || fr.kp.length !== 33)) badKp++;
      }
      if (bad) errors.push(`players[${pi}]: ${bad} frame(s) without a numeric t or with malformed court points`);
      if (badKp) warnings.push(`players[${pi}]: ${badKp} frame(s) with kp not of length 33 (ignored)`);
      if (p.frames.length < 2) warnings.push(`players[${pi}]: fewer than 2 frames`);
    });
  }
  if (f.events != null && !Array.isArray(f.events)) errors.push('events must be an array');
  if (!Array.isArray(f.court_px)) warnings.push('court_px missing (camera solve needs court points)');
  return { ok: errors.length === 0, errors, warnings };
}

// ------------------------------------------------------------------ smoothing primitives

/**
 * Local polynomial least squares (degree 1 or 2) of y(t) around each sample, over |t_j - t_i| <= h,
 * only through finite samples. Returns smoothed value and first derivative. With uniform t this is
 * exactly the Savitzky-Golay filter; with jittered frame times it stays correct.
 */
export function localPolyFit(
  t: ArrayLike<number>,
  y: ArrayLike<number>,
  h: number,
  degree: 1 | 2 = 2
): { y: Float64Array; dy: Float64Array } {
  const n = t.length;
  const out = new Float64Array(n).fill(NaN);
  const der = new Float64Array(n).fill(NaN);
  let lo = 0;
  let hi = 0;
  for (let i = 0; i < n; i++) {
    if (!Number.isFinite(y[i])) continue;
    const ti = t[i];
    while (lo < n && t[lo] < ti - h - 1e-9) lo++;
    if (hi < i) hi = i;
    while (hi + 1 < n && t[hi + 1] <= ti + h + 1e-9) hi++;
    // Normal equations in s = t - ti
    let S0 = 0, S1 = 0, S2 = 0, S3 = 0, S4 = 0, B0 = 0, B1 = 0, B2 = 0;
    let cnt = 0;
    for (let j = lo; j <= hi; j++) {
      const yj = y[j];
      if (!Number.isFinite(yj)) continue;
      const s = t[j] - ti;
      const s2 = s * s;
      S0 += 1; S1 += s; S2 += s2; S3 += s2 * s; S4 += s2 * s2;
      B0 += yj; B1 += yj * s; B2 += yj * s2;
      cnt++;
    }
    let deg = degree;
    if (cnt < 4) deg = 1;
    if (cnt < 2) {
      out[i] = y[i];
      der[i] = 0;
      continue;
    }
    if (deg === 2) {
      // Solve [S0 S1 S2; S1 S2 S3; S2 S3 S4] c = [B0 B1 B2]
      const det = S0 * (S2 * S4 - S3 * S3) - S1 * (S1 * S4 - S3 * S2) + S2 * (S1 * S3 - S2 * S2);
      if (Math.abs(det) > 1e-18) {
        const c0 = (B0 * (S2 * S4 - S3 * S3) - S1 * (B1 * S4 - S3 * B2) + S2 * (B1 * S3 - S2 * B2)) / det;
        const c1 = (S0 * (B1 * S4 - B2 * S3) - B0 * (S1 * S4 - S3 * S2) + S2 * (S1 * B2 - B1 * S2)) / det;
        out[i] = c0;
        der[i] = c1;
        continue;
      }
    }
    const det1 = S0 * S2 - S1 * S1;
    if (Math.abs(det1) < 1e-18) {
      out[i] = B0 / S0;
      der[i] = 0;
    } else {
      out[i] = (B0 * S2 - S1 * B1) / det1;
      der[i] = (S0 * B1 - S1 * B0) / det1;
    }
  }
  return { y: out, dy: der };
}

/** Moving average over |t_j - t_i| <= h (finite samples only); derivative by central difference of the result */
export function centralSmooth(t: ArrayLike<number>, y: ArrayLike<number>, h: number): { y: Float64Array; dy: Float64Array } {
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
    out[i] = s / c;
  }
  return { y: out, dy: centralDiff(t, out) };
}

/** Central difference derivative (one-sided at the ends of finite runs) */
export function centralDiff(t: ArrayLike<number>, y: ArrayLike<number>): Float64Array {
  const n = t.length;
  const d = new Float64Array(n).fill(NaN);
  for (let i = 0; i < n; i++) {
    if (!Number.isFinite(y[i])) continue;
    const a = i > 0 && Number.isFinite(y[i - 1]) ? i - 1 : i;
    const b = i + 1 < n && Number.isFinite(y[i + 1]) ? i + 1 : i;
    d[i] = b === a ? 0 : (y[b] - y[a]) / (t[b] - t[a]);
  }
  return d;
}

/** Linear fill of NaN runs no longer than maxGap seconds between two finite samples; returns fill mask */
export function fillGaps(t: ArrayLike<number>, y: Float64Array, maxGap: number): Uint8Array {
  const n = t.length;
  const filled = new Uint8Array(n);
  let last = -1;
  for (let i = 0; i < n; i++) {
    if (!Number.isFinite(y[i])) continue;
    if (last >= 0 && i - last > 1 && t[i] - t[last] <= maxGap + 1e-9) {
      for (let j = last + 1; j < i; j++) {
        const k = (t[j] - t[last]) / (t[i] - t[last]);
        y[j] = y[last] + (y[i] - y[last]) * k;
        filled[j] = 1;
      }
    }
    last = i;
  }
  return filled;
}

// ------------------------------------------------------------------ normalisation

function channel(
  t: Float64Array,
  frames: TrackPlayerFrame[],
  key: 'pelvis' | 'lAnkle' | 'rAnkle',
  o: Required<NormaliseOptions>
): Channel2 {
  const n = t.length;
  const x = new Float64Array(n).fill(NaN);
  const z = new Float64Array(n).fill(NaN);
  const q = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const p = frames[i][key];
    if (p && Number.isFinite(p[0]) && Number.isFinite(p[1])) {
      x[i] = p[0];
      z[i] = p[1];
      q[i] = 1;
    }
  }
  const fx = fillGaps(t, x, o.maxGap);
  fillGaps(t, z, o.maxGap);
  for (let i = 0; i < n; i++) if (fx[i] && Number.isFinite(x[i]) && Number.isFinite(z[i])) q[i] = 2;
  const rawX = x.slice();
  const rawZ = z.slice();
  let sx: { y: Float64Array; dy: Float64Array };
  let sz: { y: Float64Array; dy: Float64Array };
  if (o.smooth === 'sg') {
    sx = localPolyFit(t, x, o.smoothHalfWindow, 2);
    sz = localPolyFit(t, z, o.smoothHalfWindow, 2);
  } else if (o.smooth === 'central') {
    sx = centralSmooth(t, x, o.smoothHalfWindow);
    sz = centralSmooth(t, z, o.smoothHalfWindow);
  } else {
    sx = { y: x, dy: centralDiff(t, x) };
    sz = { y: z, dy: centralDiff(t, z) };
  }
  return { x: sx.y, z: sz.y, q, vx: sx.dy, vz: sz.dy, rawX, rawZ };
}

export function normaliseTrack(raw: TrackFile, opts: NormaliseOptions = {}): NormTrack {
  const v = validateTrack(raw);
  if (!v.ok) throw new Error(`invalid track file: ${v.errors.join('; ')}`);
  const o: Required<NormaliseOptions> = { ...DEFAULTS, ...opts };
  const warnings = [...v.warnings];
  let t0 = Infinity;
  let t1 = -Infinity;
  const players: NormPlayer[] = raw.players.map((p) => {
    const sorted = p.frames
      .filter((f) => f && Number.isFinite(f.t))
      .map((f) => ({ ...f, kp: f.kp && f.kp.length === 33 ? f.kp : null }))
      .sort((a, b) => a.t - b.t);
    // de-duplicate equal times (keep the higher-confidence frame)
    const frames: TrackPlayerFrame[] = [];
    for (const f of sorted) {
      const last = frames[frames.length - 1];
      if (last && Math.abs(f.t - last.t) < 1e-6) {
        if ((f.conf ?? 0) > (last.conf ?? 0)) frames[frames.length - 1] = f;
      } else frames.push(f);
    }
    if (frames.length !== sorted.length) warnings.push(`${p.id}: ${sorted.length - frames.length} duplicate frame time(s) dropped`);
    if (sorted.some((f, i) => i > 0 && f.t < sorted[i - 1].t)) warnings.push(`${p.id}: frames were not sorted`);
    // landmark visibility gate
    for (const f of frames) {
      if (!f.kp) continue;
      f.kp = f.kp.map((l) => (l && Number.isFinite(l[0]) && Number.isFinite(l[1]) ? l : [NaN, NaN, 0])) as Landmark2D[];
    }
    const t = Float64Array.from(frames.map((f) => f.t));
    if (t.length) {
      t0 = Math.min(t0, t[0]);
      t1 = Math.max(t1, t[t.length - 1]);
    }
    return {
      id: p.id,
      side: p.side,
      gender: p.gender,
      frames,
      t,
      pelvis: channel(t, frames, 'pelvis', o),
      lAnkle: channel(t, frames, 'lAnkle', o),
      rAnkle: channel(t, frames, 'rAnkle', o),
    };
  });
  const events = (raw.events ?? []).filter((e) => e && Number.isFinite(e.t)).slice().sort((a, b) => a.t - b.t);
  if (!Number.isFinite(t0)) {
    t0 = 0;
    t1 = 0;
  }
  return { file: raw, players, events, t0, t1, fps: raw.video.fps, warnings, options: o };
}

// ------------------------------------------------------------------ time lookup

/** Largest i with t[i] <= tq (clamped to [0, n-1]); binary search */
export function frameIndexAt(t: ArrayLike<number>, tq: number): number {
  const n = t.length;
  if (n === 0) return -1;
  if (tq <= t[0]) return 0;
  if (tq >= t[n - 1]) return n - 1;
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const m = (lo + hi) >> 1;
    if (t[m] <= tq) lo = m;
    else hi = m;
  }
  return lo;
}

function lerpCh(c: Channel2, i: number, j: number, k: number): { p: [number, number] | null; v: [number, number] | null } {
  const ok = (m: number) => Number.isFinite(c.x[m]) && Number.isFinite(c.z[m]);
  if (ok(i) && ok(j)) {
    return {
      p: [c.x[i] + (c.x[j] - c.x[i]) * k, c.z[i] + (c.z[j] - c.z[i]) * k],
      v: [c.vx[i] + (c.vx[j] - c.vx[i]) * k, c.vz[i] + (c.vz[j] - c.vz[i]) * k],
    };
  }
  const m = k < 0.5 ? i : j;
  if (ok(m)) return { p: [c.x[m], c.z[m]], v: [c.vx[m], c.vz[m]] };
  return { p: null, v: null };
}

/** Interpolate two landmark sets; a landmark missing in one uses the other one (or stays missing) */
export function lerpLandmarks(a: Landmark2D[] | null, b: Landmark2D[] | null, k: number): Landmark2D[] | null {
  if (!a && !b) return null;
  if (!a) return k >= 0.5 ? b : null;
  if (!b) return k < 0.5 ? a : null;
  const out: Landmark2D[] = new Array(33);
  for (let m = 0; m < 33; m++) {
    const la = a[m];
    const lb = b[m];
    const fa = la && Number.isFinite(la[0]);
    const fb = lb && Number.isFinite(lb[0]);
    if (fa && fb) out[m] = [la[0] + (lb[0] - la[0]) * k, la[1] + (lb[1] - la[1]) * k, Math.min(la[2], lb[2])];
    else if (fa) out[m] = la;
    else if (fb) out[m] = lb;
    else out[m] = [NaN, NaN, 0];
  }
  return out;
}

export function samplePlayer(p: NormPlayer, tq: number): PlayerSample {
  const n = p.t.length;
  const i = frameIndexAt(p.t, tq);
  const j = Math.min(n - 1, i + 1);
  const span = p.t[j] - p.t[i];
  const k = span > 1e-9 ? Math.max(0, Math.min(1, (tq - p.t[i]) / span)) : 0;
  const pel = lerpCh(p.pelvis, i, j, k);
  const la = lerpCh(p.lAnkle, i, j, k);
  const ra = lerpCh(p.rAnkle, i, j, k);
  // poses are only interpolated across one frame interval (not across a long gap)
  const maxSpan = 2.5 * medianDt(p);
  const kp = span > maxSpan ? (k < 0.5 ? p.frames[i].kp : p.frames[j].kp) : lerpLandmarks(p.frames[i].kp, p.frames[j].kp, k);
  return {
    t: tq,
    i,
    frac: k,
    pelvis: pel.p,
    vel: pel.v,
    lAnkle: la.p,
    rAnkle: ra.p,
    kp,
    conf: (p.frames[i].conf ?? 0) + ((p.frames[j].conf ?? 0) - (p.frames[i].conf ?? 0)) * k,
  };
}

/**
 * Smoothed pelvis at any t by cubic Hermite interpolation of the fitted positions and velocities, so the
 * returned velocity is the exact derivative of the returned position (consistent kinematics for driving a
 * rig at a higher rate than the video). Falls back to the nearest valid frame next to a gap; null if none.
 */
export function samplePelvisHermite(p: NormPlayer, tq: number): { x: number; z: number; vx: number; vz: number } | null {
  const n = p.t.length;
  if (n === 0) return null;
  const c = p.pelvis;
  const ok = (m: number) => Number.isFinite(c.x[m]) && Number.isFinite(c.z[m]) && Number.isFinite(c.vx[m]) && Number.isFinite(c.vz[m]);
  const i = frameIndexAt(p.t, tq);
  const j = Math.min(n - 1, i + 1);
  const h = p.t[j] - p.t[i];
  if (i === j || h <= 1e-9 || !ok(i) || !ok(j) || tq <= p.t[i] || tq >= p.t[j]) {
    const m = tq >= p.t[j] && ok(j) ? j : ok(i) ? i : ok(j) ? j : -1;
    if (m < 0) return null;
    return { x: c.x[m], z: c.z[m], vx: c.vx[m], vz: c.vz[m] };
  }
  const s = (tq - p.t[i]) / h;
  const s2 = s * s;
  const s3 = s2 * s;
  const h00 = 2 * s3 - 3 * s2 + 1;
  const h10 = s3 - 2 * s2 + s;
  const h01 = -2 * s3 + 3 * s2;
  const h11 = s3 - s2;
  const d00 = (6 * s2 - 6 * s) / h;
  const d10 = 3 * s2 - 4 * s + 1;
  const d01 = (-6 * s2 + 6 * s) / h;
  const d11 = 3 * s2 - 2 * s;
  const f = (a: number, va: number, b: number, vb: number) => h00 * a + h10 * h * va + h01 * b + h11 * h * vb;
  const df = (a: number, va: number, b: number, vb: number) => d00 * a + d10 * va + d01 * b + d11 * vb;
  return {
    x: f(c.x[i], c.vx[i], c.x[j], c.vx[j]),
    z: f(c.z[i], c.vz[i], c.z[j], c.vz[j]),
    vx: df(c.x[i], c.vx[i], c.x[j], c.vx[j]),
    vz: df(c.z[i], c.vz[i], c.z[j], c.vz[j]),
  };
}

/**
 * Copy of a player whose pelvis channel is re-smoothed with a wider local quadratic fit (half window h, s);
 * other channels and the frames are shared. Used to drive the puppet along a less noisy path.
 */
export function resmoothPelvis(p: NormPlayer, h: number): NormPlayer {
  const fx = localPolyFit(p.t, p.pelvis.rawX, h, 2);
  const fz = localPolyFit(p.t, p.pelvis.rawZ, h, 2);
  return { ...p, pelvis: { ...p.pelvis, x: fx.y, z: fz.y, vx: fx.dy, vz: fz.dy } };
}

/** RMS distance (m) between the raw pelvis points and a local quadratic fit over +-h s (path noise level) */
export function pelvisNoise(p: NormPlayer, h = 0.1): number {
  const fx = localPolyFit(p.t, p.pelvis.rawX, h, 2);
  const fz = localPolyFit(p.t, p.pelvis.rawZ, h, 2);
  let s = 0;
  let c = 0;
  for (let i = 0; i < p.t.length; i++) {
    if (p.pelvis.q[i] !== 1) continue;
    const d = (p.pelvis.rawX[i] - fx.y[i]) ** 2 + (p.pelvis.rawZ[i] - fz.y[i]) ** 2;
    if (Number.isFinite(d)) {
      s += d;
      c++;
    }
  }
  return c ? Math.sqrt(s / c) : NaN;
}

const dtCache = new WeakMap<NormPlayer, number>();
export function medianDt(p: NormPlayer): number {
  const c = dtCache.get(p);
  if (c !== undefined) return c;
  const d: number[] = [];
  for (let i = 1; i < p.t.length; i++) d.push(p.t[i] - p.t[i - 1]);
  d.sort((a, b) => a - b);
  const m = d.length ? d[d.length >> 1] : 1 / 30;
  dtCache.set(p, m);
  return m;
}

export function findPlayer(track: NormTrack, idOrSide: string): NormPlayer | null {
  return track.players.find((p) => p.id === idOrSide) ?? track.players.find((p) => p.side === idOrSide) ?? null;
}

// ------------------------------------------------------------------ steps

const STEP_TYPES = new Set(['step_land', 'split_land', 'lunge_land']);

/**
 * Step landings of one player: the track's step_land / split_land / lunge_land events when there are
 * any (position from the event, else from that foot's ankle point), otherwise derived from the ankle
 * court points (a foot that moved > 0.5 m/s and comes to rest < 0.25 m/s for 2 frames lands there).
 */
export function stepEvents(track: NormTrack, player: NormPlayer): StepEvent[] {
  const ev = track.events.filter((e) => e.player === player.id && STEP_TYPES.has(e.type));
  if (ev.length) {
    const out: StepEvent[] = [];
    for (const e of ev) {
      const foot = e.foot ?? 'L';
      let x = e.x;
      let z = e.z;
      if (!Number.isFinite(x) || !Number.isFinite(z)) {
        const s = samplePlayer(player, e.t);
        const a = foot === 'L' ? s.lAnkle : s.rAnkle;
        if (!a) continue;
        x = a[0];
        z = a[1];
      }
      out.push({ t: e.t, foot, x: x as number, z: z as number, type: e.type, source: 'event' });
    }
    return out;
  }
  return deriveSteps(player);
}

/** Foot landings from ankle court-point speed (used when the file has no step events) */
export function deriveSteps(p: NormPlayer, moving = 0.5, still = 0.25): StepEvent[] {
  const out: StepEvent[] = [];
  for (const [foot, c] of [['L', p.lAnkle], ['R', p.rAnkle]] as const) {
    let armed = false;
    let stillCount = 0;
    for (let i = 0; i < p.t.length; i++) {
      const sp = Math.hypot(c.vx[i], c.vz[i]);
      if (!Number.isFinite(sp)) {
        armed = false;
        stillCount = 0;
        continue;
      }
      if (sp > moving) {
        armed = true;
        stillCount = 0;
      } else if (armed && sp < still) {
        stillCount++;
        if (stillCount >= 2) {
          const k = i - 1;
          out.push({ t: p.t[k], foot, x: c.x[k], z: c.z[k], type: 'step_land', source: 'derived' });
          armed = false;
          stillCount = 0;
        }
      }
    }
  }
  return out.sort((a, b) => a.t - b.t);
}

/** Hit events of one player (contact instants), sorted */
export function hitEvents(track: NormTrack, player: NormPlayer): TrackEvent[] {
  return track.events.filter((e) => e.player === player.id && e.type === 'hit');
}
