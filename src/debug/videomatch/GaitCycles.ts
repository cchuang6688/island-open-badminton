/**
 * Video-match gait-cycle comparison (pure, no three.js / DOM, so Node unit tests can run it).
 *
 * Frame-by-frame differences of leg angles mostly measure step PHASE: a game step that lands 40 ms after
 * the video's turns a perfect knee curve into a 40° error. Here both sides are cut into their OWN stride
 * cycles (touchdown of one foot to its next touchdown), each cycle is time-normalised to 0-100 %, the cycles
 * are grouped by what the player was doing (forward run / retreat / side chasse / recovery to base /
 * in-place adjustment / stroke) and the per-class mean +- sd curves and per-cycle statistics are compared.
 *
 *   detectFootEvents(t, x, z)   touchdowns / lift-offs of one foot from its court-plane speed (hysteresis)
 *   mergeTouchdowns(...)        extractor events + detected touchdowns (fills the extractor's misses)
 *   scoreTouchdowns(...)        recall / precision / timing against reference touchdowns
 *   filterHits(...)             drops implausible hit events (same player < 0.6 s apart, weak wrist motion)
 *   segmentCycles(side, o)      stride cycles with class, speed, stance fraction
 *   compareGait(video, game, o) per-class mean curves, RMS differences, distributions, step statistics
 *
 * Left / right cycles are pooled: "knee" / "hip" are the cycle foot's own leg, "arm" the same-side arm and
 * "armOpp" the opposite arm; signed image quantities (trunk lean, arm swing) are mirrored for right-foot
 * cycles so a mirror-symmetric gait gives the same curve from either foot.
 */
import type { ImageMetric, StepLike } from './MetricsMath';
import { BP, mean, resample } from './MetricsMath';
import { fillGaps, hitEvents, localPolyFit, samplePlayer, type NormPlayer, type NormTrack } from './TrackFormat';

export type Foot = 'L' | 'R';

// ------------------------------------------------------------------ foot events

export interface FootEventOptions {
  /** A swing needs a foot speed peak above this (m/s) */
  moveSpeed: number;
  /** A plant is a speed valley below this share of the smaller neighbouring swing peak */
  plantRatio: number;
  /** ... and below this absolute speed (m/s) */
  plantSpeed: number;
  /** Touchdown / lift-off = where the speed crosses valley + level * (peak - valley) */
  level: number;
  /** A new plant closer than this (m) to the previous one is jitter, not a step */
  minStepDist: number;
  /** Local quadratic fit half window for the foot speed (s) */
  fitHalfWindow: number;
  /** Fill measurement gaps up to this length (s) */
  maxGap: number;
}

/** Tuned on the game-rendered rally with MediaPipe landmarks (tools/videomatch/README.md) */
export const DEFAULT_FOOT_EVENT_OPTIONS: FootEventOptions = {
  moveSpeed: 1.2,
  plantRatio: 0.5,
  plantSpeed: 1.6,
  level: 0.3,
  minStepDist: 0.15,
  fitHalfWindow: 0.1,
  maxGap: 0.25,
};

export interface FootEvents {
  touchdowns: Array<{ t: number; x: number; z: number; peak: number; dist: number }>;
  liftoffs: number[];
  speed: Float64Array;
}

/** First time in [i0, i1] (direction dir) where s crosses level, linear between samples */
function crossAt(t: ArrayLike<number>, s: ArrayLike<number>, i0: number, i1: number, level: number): number {
  const dir = i1 >= i0 ? 1 : -1;
  for (let i = i0; i !== i1; i += dir) {
    const a = s[i];
    const b = s[i + dir];
    if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
    if ((a - level) * (b - level) <= 0 && a !== b) {
      const f = (level - a) / (b - a);
      return t[i] + (t[i + dir] - t[i]) * f;
    }
  }
  return t[i1];
}

/**
 * Touchdowns and lift-offs of one foot from its court-plane position (x, z per sample; NaN = missing).
 * Valleys of the fitted foot speed between swing peaks (> moveSpeed) are plants when they drop below
 * plantRatio of the smaller neighbouring peak (and below plantSpeed): this also finds the short stance of a
 * fast run, where the speed never gets near zero after smoothing. The touchdown is where the speed falls
 * through valley + level * (peak - valley), the lift-off where it rises through it again; the plant position
 * is the foot position at the valley. A plant less than minStepDist from the previous plant is merged with it.
 */
export function detectFootEvents(t: ArrayLike<number>, x0: ArrayLike<number>, z0: ArrayLike<number>, opts: Partial<FootEventOptions> = {}): FootEvents {
  const o = { ...DEFAULT_FOOT_EVENT_OPTIONS, ...opts };
  const n = t.length;
  const x = Float64Array.from(x0);
  const z = Float64Array.from(z0);
  fillGaps(t, x, o.maxGap);
  fillGaps(t, z, o.maxGap);
  const fx = localPolyFit(t, x, o.fitHalfWindow, 2);
  const fz = localPolyFit(t, z, o.fitHalfWindow, 2);
  const sp = new Float64Array(n).fill(NaN);
  for (let i = 0; i < n; i++) sp[i] = Math.hypot(fx.dy[i], fz.dy[i]);
  const touchdowns: FootEvents['touchdowns'] = [];
  const liftoffs: number[] = [];
  // finite runs are handled separately (no event across a measurement gap)
  let i = 0;
  while (i < n) {
    while (i < n && !Number.isFinite(sp[i])) i++;
    const a = i;
    while (i < n && Number.isFinite(sp[i])) i++;
    const b = i - 1;
    if (b - a < 3) continue;
    // swing peaks: local maxima above moveSpeed, merged when no deep valley separates them
    const peaks: number[] = [];
    for (let k = a; k <= b; k++) {
      const s = sp[k];
      if (s < o.moveSpeed) continue;
      if ((k > a && sp[k - 1] > s) || (k < b && sp[k + 1] >= s)) continue;
      if (peaks.length) {
        const p = peaks[peaks.length - 1];
        let m = p;
        for (let j = p; j <= k; j++) if (sp[j] < sp[m]) m = j;
        const deep = sp[m] < o.plantRatio * Math.min(sp[p], s) && sp[m] < o.plantSpeed;
        if (!deep) {
          if (s > sp[p]) peaks[peaks.length - 1] = k;
          continue;
        }
      }
      peaks.push(k);
    }
    if (!peaks.length) continue;
    let lastPlant: [number, number] | null = null;
    // a valley before the first peak (foot planted at the start) gives the starting plant position
    {
      let m = a;
      for (let j = a; j <= peaks[0]; j++) if (sp[j] < sp[m]) m = j;
      if (sp[m] < o.plantRatio * sp[peaks[0]]) {
        lastPlant = [fx.y[m], fz.y[m]];
        liftoffs.push(crossAt(t, sp, m, peaks[0], sp[m] + o.level * (sp[peaks[0]] - sp[m])));
      }
    }
    for (let q = 0; q < peaks.length; q++) {
      const p = peaks[q];
      const next = q + 1 < peaks.length ? peaks[q + 1] : -1;
      const end = next >= 0 ? next : b;
      let m = p;
      for (let j = p; j <= end; j++) if (sp[j] < sp[m]) m = j;
      const ref = next >= 0 ? Math.min(sp[p], sp[next]) : sp[p];
      if (!(sp[m] < o.plantRatio * ref && sp[m] < o.plantSpeed)) continue; // run ended mid-swing
      const pos: [number, number] = [fx.y[m], fz.y[m]];
      if (lastPlant && Math.hypot(pos[0] - lastPlant[0], pos[1] - lastPlant[1]) < o.minStepDist) {
        // not a real step: drop the lift-off that started this "swing"
        if (liftoffs.length && liftoffs[liftoffs.length - 1] < t[p] && liftoffs[liftoffs.length - 1] > (touchdowns.length ? touchdowns[touchdowns.length - 1].t : -Infinity)) liftoffs.pop();
      } else {
        touchdowns.push({ t: crossAt(t, sp, p, m, sp[m] + o.level * (sp[p] - sp[m])), x: pos[0], z: pos[1], peak: sp[p], dist: lastPlant ? Math.hypot(pos[0] - lastPlant[0], pos[1] - lastPlant[1]) : NaN });
        lastPlant = pos;
      }
      if (next >= 0) liftoffs.push(crossAt(t, sp, m, next, sp[m] + o.level * (sp[next] - sp[m])));
    }
  }
  return { touchdowns, liftoffs, speed: sp };
}

/** Both feet; returns StepLike touchdowns (sorted) and per-foot lift-offs */
export function detectTouchdowns(
  t: ArrayLike<number>,
  feet: Record<Foot, { x: ArrayLike<number>; z: ArrayLike<number> }>,
  opts: Partial<FootEventOptions> = {}
): { touchdowns: StepLike[]; liftoffs: Record<Foot, number[]> } {
  const out: StepLike[] = [];
  const lift: Record<Foot, number[]> = { L: [], R: [] };
  for (const foot of ['L', 'R'] as const) {
    const ev = detectFootEvents(t, feet[foot].x, feet[foot].z, opts);
    for (const e of ev.touchdowns) out.push({ t: e.t, x: e.x, z: e.z, foot });
    lift[foot] = ev.liftoffs;
  }
  return { touchdowns: out.sort((a, b) => a.t - b.t), liftoffs: lift };
}

/**
 * Extractor touchdowns completed with detected ones: a detected touchdown with no same-foot extractor
 * touchdown within tol seconds is added. Extractor events win where both exist (their timing comes from
 * the image, which is usually sharper than the court-plane speed).
 */
export function mergeTouchdowns(events: StepLike[], detected: StepLike[], tol = 0.15): Array<StepLike & { source: 'event' | 'derived' }> {
  const out: Array<StepLike & { source: 'event' | 'derived' }> = events.map((e) => ({ ...e, source: 'event' as const }));
  for (const d of detected) {
    if (!events.some((e) => e.foot === d.foot && Math.abs(e.t - d.t) <= tol)) out.push({ ...d, source: 'derived' });
  }
  return out.sort((a, b) => a.t - b.t);
}

export interface TouchdownScore {
  ref: number;
  found: number;
  matched: number;
  recall: number;
  precision: number;
  /** found - ref, ms (+ = found later) */
  meanDtMs: number;
  medianAbsDtMs: number;
}

/** Same-foot one-to-one matching within tol (greedy by time distance) */
export function scoreTouchdowns(ref: StepLike[], found: StepLike[], tol = 0.1): TouchdownScore {
  const cand: Array<{ i: number; j: number; d: number }> = [];
  ref.forEach((r, i) => found.forEach((f, j) => {
    if (f.foot === r.foot && Math.abs(f.t - r.t) <= tol) cand.push({ i, j, d: f.t - r.t });
  }));
  cand.sort((a, b) => Math.abs(a.d) - Math.abs(b.d));
  const ui = new Set<number>();
  const uj = new Set<number>();
  const dts: number[] = [];
  for (const c of cand) {
    if (ui.has(c.i) || uj.has(c.j)) continue;
    ui.add(c.i);
    uj.add(c.j);
    dts.push(c.d);
  }
  const abs = dts.map(Math.abs).sort((a, b) => a - b);
  return {
    ref: ref.length,
    found: found.length,
    matched: dts.length,
    recall: ref.length ? dts.length / ref.length : NaN,
    precision: found.length ? dts.length / found.length : NaN,
    meanDtMs: mean(dts) * 1000,
    medianAbsDtMs: abs.length ? abs[abs.length >> 1] * 1000 : NaN,
  };
}

export type VideoStep = StepLike & { source: 'event' | 'derived'; type: string };

const STEP_LAND = new Set(['step_land', 'split_land', 'lunge_land']);

/** Court contact point channels of a player's frames (lContact / rContact, else the ankle points) */
export function contactSeries(p: NormPlayer): Record<Foot, { x: Float64Array; z: Float64Array }> {
  const pick = (f: NormPlayer['frames'][number], foot: Foot) => (foot === 'L' ? f.lContact ?? f.lAnkle : f.rContact ?? f.rAnkle);
  const out = {} as Record<Foot, { x: Float64Array; z: Float64Array }>;
  for (const foot of ['L', 'R'] as const) {
    out[foot] = {
      x: Float64Array.from(p.frames.map((f) => pick(f, foot)?.[0] ?? NaN)),
      z: Float64Array.from(p.frames.map((f) => pick(f, foot)?.[1] ?? NaN)),
    };
  }
  return out;
}

/**
 * Video touchdowns of one player: the track's step_land / lunge_land / split_land events (a split landing
 * counts for both feet), each kept only where the measured foot speed is near a valley (an event in the
 * middle of a fast foot movement is a false detection), completed with touchdowns detected from the court
 * contact points where the extractor found none (detectFootEvents). Also returns the lift-offs.
 */
export function videoTouchdowns(
  track: NormTrack,
  p: NormPlayer,
  opts: Partial<FootEventOptions> & { validate?: number; mergeTol?: number } = {}
): { steps: VideoStep[]; liftoffs: Record<Foot, number[]>; eventsIn: number; eventsKept: number; derived: number } {
  const feet = contactSeries(p);
  const ev: Record<Foot, FootEvents> = { L: detectFootEvents(p.t, feet.L.x, feet.L.z, opts), R: detectFootEvents(p.t, feet.R.x, feet.R.z, opts) };
  const events: VideoStep[] = [];
  for (const e of track.events) {
    if (e.player !== p.id || !STEP_LAND.has(e.type)) continue;
    const feetOf: Foot[] = e.foot ? [e.foot] : e.type === 'split_land' ? ['L', 'R'] : ['L'];
    for (const foot of feetOf) {
      let x = e.x;
      let z = e.z;
      if (!Number.isFinite(x) || !Number.isFinite(z) || e.type === 'split_land') {
        const s = samplePlayer(p, e.t);
        const a = foot === 'L' ? s.lAnkle : s.rAnkle;
        if (a) {
          x = a[0];
          z = a[1];
        }
      }
      if (!Number.isFinite(x) || !Number.isFinite(z)) continue;
      events.push({ t: e.t, foot, x: x as number, z: z as number, source: 'event', type: e.type });
    }
  }
  const vr = opts.validate ?? 0.6;
  const kept = events.filter((e) => {
    const sp = ev[e.foot].speed;
    let mx = 0;
    let lo = Infinity;
    let any = false;
    for (let i = 0; i < p.t.length; i++) {
      const d = Math.abs(p.t[i] - e.t);
      if (!Number.isFinite(sp[i])) continue;
      if (d < 0.3) {
        mx = Math.max(mx, sp[i]);
        any = true;
      }
      if (d < 0.05) lo = Math.min(lo, sp[i]);
    }
    return !any || mx < (opts.moveSpeed ?? DEFAULT_FOOT_EVENT_OPTIONS.moveSpeed) || lo < vr * mx;
  });
  const det: StepLike[] = [];
  for (const foot of ['L', 'R'] as const) for (const d of ev[foot].touchdowns) det.push({ t: d.t, foot, x: d.x, z: d.z });
  const merged = mergeTouchdowns(kept, det, opts.mergeTol ?? 0.15).map((s) => ({ ...s, type: (s as VideoStep).type ?? 'step_land' }));
  return {
    steps: merged as VideoStep[],
    liftoffs: { L: ev.L.liftoffs, R: ev.R.liftoffs },
    eventsIn: events.length,
    eventsKept: kept.length,
    derived: merged.filter((s) => s.source === 'derived').length,
  };
}

// ------------------------------------------------------------------ hit events

export interface HitCandidate {
  t: number;
  /** 0..1 plausibility (from the event's own conf, or from the wrist motion around it) */
  conf: number;
}

export interface HitFilterOptions {
  /** Two hits of one player closer than this (s) cannot both be real: keep the more plausible */
  minGap: number;
  /** Hits below this plausibility are dropped */
  minConf: number;
}

export const DEFAULT_HIT_FILTER: HitFilterOptions = { minGap: 0.6, minConf: 0.35 };

/**
 * Keep plausible hits: drop the ones below minConf, then repeatedly keep the most plausible hit and drop
 * every other hit within minGap of it. Returns kept hits (time order) and the number dropped.
 */
export function filterHits(hits: HitCandidate[], opts: Partial<HitFilterOptions> = {}): { kept: HitCandidate[]; dropped: number } {
  const o = { ...DEFAULT_HIT_FILTER, ...opts };
  const pool = hits.filter((h) => Number.isFinite(h.t) && h.conf >= o.minConf).sort((a, b) => b.conf - a.conf || a.t - b.t);
  const kept: HitCandidate[] = [];
  for (const h of pool) if (!kept.some((k) => Math.abs(k.t - h.t) < o.minGap)) kept.push(h);
  kept.sort((a, b) => a.t - b.t);
  return { kept, dropped: hits.length - kept.length };
}

/**
 * Plausibility of a hit at tHit from the wrist motion in the image: peak speed of the faster wrist RELATIVE
 * to the hip centre (so running does not count) within +-win s, in body heights per second (body height =
 * nose to ankle-mid in px), mapped to 0..1 by saturating at `full` heights/s.
 */
export function wristHitConf(
  t: ArrayLike<number>,
  wrists: Array<Array<[number, number] | null>>,
  hips: Array<[number, number] | null>,
  bodyPx: ArrayLike<number>,
  tHit: number,
  win = 0.12,
  full = 8
): number {
  let best = 0;
  for (const w of wrists) {
    for (let i = 1; i < t.length; i++) {
      if (t[i] < tHit - win || t[i - 1] > tHit + win) continue;
      const a = w[i - 1];
      const b = w[i];
      const ha = hips[i - 1];
      const hb = hips[i];
      const h = bodyPx[i];
      if (!a || !b || !ha || !hb || !(h > 10)) continue;
      const dt = t[i] - t[i - 1];
      if (!(dt > 0)) continue;
      const du = b[0] - hb[0] - (a[0] - ha[0]);
      const dv = b[1] - hb[1] - (a[1] - ha[1]);
      best = Math.max(best, Math.hypot(du, dv) / dt / h);
    }
  }
  return Math.max(0, Math.min(1, best / full));
}

/**
 * The track's hit events of one player with a plausibility each (the event's own numeric `conf` when it has
 * one, else wristHitConf from the landmarks), filtered by filterHits.
 */
export function plausibleHits(track: NormTrack, p: NormPlayer, opts: Partial<HitFilterOptions> = {}): { kept: HitCandidate[]; all: HitCandidate[]; dropped: number } {
  const wr = (i: number) => p.frames.map((f) => {
    const l = f.kp?.[i];
    return l && Number.isFinite(l[0]) && l[2] >= 0.3 ? ([l[0], l[1]] as [number, number]) : null;
  });
  const wrists = [wr(BP.lWr), wr(BP.rWr)];
  const lh = wr(BP.lHip);
  const rh = wr(BP.rHip);
  const hips = lh.map((a, i) => (a && rh[i] ? ([(a[0] + rh[i]![0]) / 2, (a[1] + rh[i]![1]) / 2] as [number, number]) : null));
  const body = Float64Array.from(p.frames.map((f) => {
    const k = f.kp;
    if (!k) return NaN;
    const ok = (i: number) => k[i] && Number.isFinite(k[i][0]) && k[i][2] >= 0.3;
    return ok(BP.nose) && ok(BP.lAnk) && ok(BP.rAnk) ? (k[BP.lAnk][1] + k[BP.rAnk][1]) / 2 - k[BP.nose][1] : NaN;
  }));
  const all = hitEvents(track, p).map((e) => {
    const c = (e as { conf?: unknown }).conf;
    return { t: e.t, conf: typeof c === 'number' && Number.isFinite(c) ? c : wristHitConf(p.t, wrists, hips, body, e.t) };
  });
  const f = filterHits(all, opts);
  return { kept: f.kept, all, dropped: f.dropped };
}

/**
 * Hit times to use for one player under a strokes setting ('auto' = only when the hits look reliable: the
 * extractor "spams" hits when most of them fail the plausibility filter, then none are used).
 */
export function strokeHits(track: NormTrack, player: NormPlayer, strokes: boolean | 'auto'): { times: number[]; raw: number; reliable: boolean; on: boolean } {
  const h = plausibleHits(track, player);
  const raw = h.all.length;
  const reliable = raw === 0 || h.kept.length >= 0.7 * raw;
  const on = strokes === 'auto' ? reliable : strokes;
  return { times: on ? h.kept.map((x) => x.t) : [], raw, reliable, on };
}

// ------------------------------------------------------------------ cycles

export type GaitClass = 'forward' | 'retreat' | 'side' | 'recovery' | 'adjust' | 'stroke';
export const GAIT_CLASSES: GaitClass[] = ['forward', 'retreat', 'side', 'recovery', 'adjust', 'stroke'];
export const GAIT_CLASS_LABEL: Record<GaitClass | 'all', string> = {
  forward: '向前跑（往網前）',
  retreat: '後退',
  side: '側移',
  recovery: '回中心',
  adjust: '原地小步',
  stroke: '含擊球',
  all: '全部',
};

export const CYCLE_CURVES = ['knee', 'hip', 'trunk', 'arm', 'armOpp', 'bob'] as const;
export type CycleCurve = (typeof CYCLE_CURVES)[number];
export const CYCLE_CURVE_LABEL: Record<CycleCurve, string> = {
  knee: '同側膝角 °',
  hip: '同側髖角 °',
  trunk: '身體側傾（畫面）°',
  arm: '同側上臂擺動 °',
  armOpp: '對側上臂擺動 °',
  bob: '骨盆上下起伏 px',
};
export const CYCLE_CURVE_UNIT: Record<CycleCurve, string> = { knee: 'deg', hip: 'deg', trunk: 'deg', arm: 'deg', armOpp: 'deg', bob: 'px' };

/** One side (video or game) on its own sample times */
export interface GaitSide {
  t: Float64Array;
  img: Record<ImageMetric, Float64Array>;
  /** Pelvis on the court (m), unsmoothed (the same fit is applied to both sides here) */
  pelvisX: Float64Array;
  pelvisZ: Float64Array;
  touchdowns: StepLike[];
  /** Lift-off times per foot (stance fraction, swing window); empty = unknown */
  liftoffs: Record<Foot, number[]>;
}

export interface GaitOptions {
  side: 'near' | 'far';
  /** Hit (contact) times; cycles overlapping [hit - strokeBefore, hit + strokeAfter] are class 'stroke' */
  hits: number[];
  strokeBefore: number;
  strokeAfter: number;
  /** Base position (court m) for 'recovery'; default (0, +-3.5) */
  base?: [number, number];
  minCycle: number;
  maxCycle: number;
  /** Points of the normalised cycle (0..100 %) */
  nPts: number;
  /** Pelvis velocity fit half window (s) */
  fitHalfWindow: number;
  /** Mean pelvis speed below this (m/s) = in-place adjustment */
  adjustSpeed: number;
  /** Speed bin edges (m/s) */
  speedBins: number[];
  /** Curves need this fraction of finite samples in a cycle */
  minFinite: number;
}

export const DEFAULT_GAIT_OPTIONS: GaitOptions = {
  side: 'near',
  hits: [],
  strokeBefore: 0.35,
  strokeAfter: 0.2,
  minCycle: 0.2,
  maxCycle: 1.6,
  nPts: 101,
  fitHalfWindow: 0.1,
  adjustSpeed: 0.4,
  speedBins: [1.0, 2.0],
  minFinite: 0.7,
};

export interface Cycle {
  foot: Foot;
  t0: number;
  t1: number;
  cls: GaitClass;
  /** Mean pelvis speed over the cycle (m/s) */
  speed: number;
  speedBin: number;
  /** Mean velocity (displacement / duration) toward the net and sideways (m/s) */
  vFwd: number;
  vSide: number;
  /** Lift-off of the cycle foot as % of the cycle (stance fraction), NaN = not found */
  toeOffPct: number;
  /** Step that ends this cycle: distance from the other foot's latest touchdown (m), and time since it (s) */
  stepLength: number;
  stepInterval: number;
  /** Time-normalised curves (nPts), null where too few finite samples */
  curves: Record<CycleCurve, Float64Array | null>;
}

/** Signed angle series (deg) made continuous in time (no +-180 jumps across finite neighbours) */
export function unwrapDeg(a: ArrayLike<number>): Float64Array {
  const out = Float64Array.from(a);
  let prev = NaN;
  let off = 0;
  for (let i = 0; i < out.length; i++) {
    const v = out[i];
    if (!Number.isFinite(v)) continue;
    if (Number.isFinite(prev)) {
      const d = v + off - prev;
      if (d > 180) off -= 360 * Math.round(d / 360);
      else if (d < -180) off += 360 * Math.round(-d / 360);
    }
    out[i] = v + off;
    prev = out[i];
  }
  return out;
}

/** Shift a curve by a multiple of 360 so its mean lies in (-180, 180] */
function wrapMean(c: Float64Array): Float64Array {
  const m = mean(c);
  if (!Number.isFinite(m)) return c;
  const k = Math.round(m / 360);
  return k ? c.map((v) => v - 360 * k) : c;
}

const SIGNED_CURVES = new Set<CycleCurve>(['trunk', 'arm', 'armOpp']);

function cycleCurveSeries(side: GaitSide, foot: Foot): Record<CycleCurve, Float64Array> {
  const m = side.img;
  const neg = (a: Float64Array) => unwrapDeg(a.map((v) => -v));
  const un = unwrapDeg;
  return foot === 'L'
    ? { knee: m.kneeL, hip: m.hipL, trunk: un(m.trunkLean), arm: un(m.armL), armOpp: neg(m.armR), bob: m.pelvisBob }
    : { knee: m.kneeR, hip: m.hipR, trunk: neg(m.trunkLean), arm: neg(m.armR), armOpp: un(m.armL), bob: m.pelvisBob };
}

/** Stride cycles of one side, classified */
export function segmentCycles(side: GaitSide, opts: Partial<GaitOptions> = {}): Cycle[] {
  const o = { ...DEFAULT_GAIT_OPTIONS, ...opts };
  const t = side.t;
  if (t.length < 4) return [];
  const fx = localPolyFit(t, side.pelvisX, o.fitHalfWindow, 2);
  const fz = localPolyFit(t, side.pelvisZ, o.fitHalfWindow, 2);
  const sp = new Float64Array(t.length);
  for (let i = 0; i < t.length; i++) sp[i] = Math.hypot(fx.dy[i], fz.dy[i]);
  const fwdZ = o.side === 'near' ? -1 : 1;
  const base = o.base ?? [0, o.side === 'near' ? 3.5 : -3.5];
  const series = { L: cycleCurveSeries(side, 'L'), R: cycleCurveSeries(side, 'R') };
  const tds = [...side.touchdowns].sort((a, b) => a.t - b.t);
  const cycles: Cycle[] = [];
  for (const foot of ['L', 'R'] as const) {
    const own = tds.filter((e) => e.foot === foot);
    for (let k = 0; k + 1 < own.length; k++) {
      const a = own[k];
      const b = own[k + 1];
      const dur = b.t - a.t;
      if (dur < o.minCycle || dur > o.maxCycle || a.t < t[0] - 1e-6 || b.t > t[t.length - 1] + 1e-6) continue;
      const tq = new Float64Array(o.nPts);
      for (let i = 0; i < o.nPts; i++) tq[i] = a.t + (dur * i) / (o.nPts - 1);
      const px = resample(t, fx.y, tq);
      const pz = resample(t, fz.y, tq);
      const s = resample(t, sp, tq);
      const x0 = px[0], z0 = pz[0], x1 = px[o.nPts - 1], z1 = pz[o.nPts - 1];
      const dx = x1 - x0;
      const dz = z1 - z0;
      const vFwd = (dz * fwdZ) / dur;
      const vSide = Math.abs(dx) / dur;
      const speed = mean(s);
      let cls: GaitClass;
      const stroke = o.hits.some((h) => b.t > h - o.strokeBefore && a.t < h + o.strokeAfter);
      const disp = Math.hypot(dx, dz);
      const d0 = Math.hypot(x0 - base[0], z0 - base[1]);
      const d1 = Math.hypot(x1 - base[0], z1 - base[1]);
      if (stroke) cls = 'stroke';
      else if (!(speed >= o.adjustSpeed)) cls = 'adjust';
      else if (d0 > 0.8 && d0 - d1 > 0.6 * disp && disp > 0.1) cls = 'recovery';
      else {
        const ang = Math.atan2(vSide, vFwd) * (180 / Math.PI); // 0 = straight to the net, 180 = straight back
        cls = ang < 45 ? 'forward' : ang > 135 ? 'retreat' : 'side';
      }
      let speedBin = 0;
      while (speedBin < o.speedBins.length && speed >= o.speedBins[speedBin]) speedBin++;
      const lo = side.liftoffs[foot].find((l) => l > a.t + 0.02 && l < b.t - 0.02);
      const other = tds.filter((e) => e.foot !== foot && e.t < b.t && e.t > a.t - 0.05).pop();
      const curves = {} as Record<CycleCurve, Float64Array | null>;
      for (const c of CYCLE_CURVES) {
        const y = resample(t, series[foot][c], tq);
        let fin = 0;
        for (const v of y) if (Number.isFinite(v)) fin++;
        curves[c] = fin >= o.minFinite * o.nPts ? (SIGNED_CURVES.has(c) ? wrapMean(fillCurve(y)) : fillCurve(y)) : null;
      }
      cycles.push({
        foot,
        t0: a.t,
        t1: b.t,
        cls,
        speed,
        speedBin,
        vFwd,
        vSide,
        toeOffPct: lo !== undefined ? ((lo - a.t) / dur) * 100 : NaN,
        stepLength: other ? Math.hypot(b.x - other.x, b.z - other.z) : NaN,
        stepInterval: other ? b.t - other.t : NaN,
        curves,
      });
    }
  }
  return cycles.sort((p, q) => p.t0 - q.t0);
}

/** Linear fill of interior NaN runs, nearest value at the ends */
function fillCurve(y: Float64Array): Float64Array {
  const out = y.slice();
  const n = out.length;
  let last = -1;
  for (let i = 0; i < n; i++) {
    if (!Number.isFinite(out[i])) continue;
    if (last < 0) for (let j = 0; j < i; j++) out[j] = out[i];
    else for (let j = last + 1; j < i; j++) out[j] = out[last] + ((out[i] - out[last]) * (j - last)) / (i - last);
    last = i;
  }
  if (last >= 0) for (let j = last + 1; j < n; j++) out[j] = out[last];
  return out;
}

// ------------------------------------------------------------------ statistics

export function quantile(a: number[], q: number): number {
  const s = a.filter(Number.isFinite).sort((x, y) => x - y);
  if (!s.length) return NaN;
  const f = (s.length - 1) * q;
  const i = Math.floor(f);
  return s[i] + (s[Math.min(s.length - 1, i + 1)] - s[i]) * (f - i);
}

export function sd(a: number[]): number {
  const s = a.filter(Number.isFinite);
  if (s.length < 2) return NaN;
  const m = s.reduce((p, q) => p + q, 0) / s.length;
  return Math.sqrt(s.reduce((p, q) => p + (q - m) * (q - m), 0) / (s.length - 1));
}

export interface CurveStats {
  n: number;
  mean: number[];
  sd: number[];
  /** Distribution of all samples of all cycles */
  p10: number;
  p50: number;
  p90: number;
  /** Median per-cycle range of motion (max - min) */
  rom: number;
}

function curveStats(curves: Float64Array[], nPts: number): CurveStats {
  const m: number[] = [];
  const s: number[] = [];
  for (let i = 0; i < nPts; i++) {
    const col = curves.map((c) => c[i]);
    m.push(col.length ? mean(col) : NaN);
    s.push(sd(col));
  }
  const all: number[] = [];
  const rom: number[] = [];
  for (const c of curves) {
    let lo = Infinity;
    let hi = -Infinity;
    for (const v of c) {
      all.push(v);
      lo = Math.min(lo, v);
      hi = Math.max(hi, v);
    }
    rom.push(hi - lo);
  }
  return { n: curves.length, mean: m, sd: s, p10: quantile(all, 0.1), p50: quantile(all, 0.5), p90: quantile(all, 0.9), rom: quantile(rom, 0.5) };
}

export interface CurveCompare {
  /** RMS of (game mean curve - video mean curve) over 0..100 % */
  rms: number;
  /** Mean of (game - video) over the cycle */
  bias: number;
  /** RMS after removing the bias (shape difference) */
  shapeRms: number;
  video: CurveStats;
  game: CurveStats;
}

export interface ClassScalars {
  /** Same-side knee angle at touchdown (0 %), median over cycles */
  kneeAtTouchdown: number;
  /** Smallest same-side knee angle in swing (lift-off .. next touchdown; 40-100 % when lift-off unknown) */
  swingMinKnee: number;
  stanceFraction: number;
  cycleTime: number;
  speed: number;
  stepLength: number;
  stepInterval: number;
  /** Steps per second (1 / median step interval) */
  cadence: number;
}

export interface ClassCompare {
  cls: GaitClass | 'all';
  nVideo: number;
  nGame: number;
  video: ClassScalars;
  game: ClassScalars;
  curves: Partial<Record<CycleCurve, CurveCompare>>;
}

export interface CadenceFit {
  /** steps/s = a + b * speed (least squares over steps) */
  a: number;
  b: number;
  n: number;
}

export interface GaitComparison {
  options: Omit<GaitOptions, 'hits'> & { hits: number };
  classes: ClassCompare[];
  cycles: { video: CycleSummary[]; game: CycleSummary[] };
  cadenceVsSpeed: { video: CadenceFit; game: CadenceFit };
  /** Step stats per speed bin: [lo, hi) m/s */
  speedBins: Array<{ lo: number; hi: number; video: { n: number; stepLength: number; cadence: number }; game: { n: number; stepLength: number; cadence: number } }>;
}

export type CycleSummary = Omit<Cycle, 'curves'> & { kneeAtTouchdown: number; swingMinKnee: number };

function swingMin(c: Cycle): number {
  const k = c.curves.knee;
  if (!k) return NaN;
  const n = k.length;
  const from = Number.isFinite(c.toeOffPct) ? Math.round((c.toeOffPct / 100) * (n - 1)) : Math.round(0.4 * (n - 1));
  let m = Infinity;
  for (let i = Math.max(0, from); i < n; i++) m = Math.min(m, k[i]);
  return m === Infinity ? NaN : m;
}

function scalarsOf(cs: Cycle[]): ClassScalars {
  const med = (f: (c: Cycle) => number) => quantile(cs.map(f), 0.5);
  const iv = med((c) => c.stepInterval);
  return {
    kneeAtTouchdown: med((c) => c.curves.knee?.[0] ?? NaN),
    swingMinKnee: med(swingMin),
    stanceFraction: med((c) => c.toeOffPct),
    cycleTime: med((c) => c.t1 - c.t0),
    speed: med((c) => c.speed),
    stepLength: med((c) => c.stepLength),
    stepInterval: iv,
    cadence: iv > 0 ? 1 / iv : NaN,
  };
}

function cadenceFit(cs: Cycle[]): CadenceFit {
  const pts = cs.filter((c) => c.stepInterval > 0.05 && Number.isFinite(c.speed)).map((c) => [c.speed, 1 / c.stepInterval]);
  const n = pts.length;
  if (n < 3) return { a: NaN, b: NaN, n };
  const mx = pts.reduce((p, q) => p + q[0], 0) / n;
  const my = pts.reduce((p, q) => p + q[1], 0) / n;
  let sxx = 0;
  let sxy = 0;
  for (const [x, y] of pts) {
    sxx += (x - mx) * (x - mx);
    sxy += (x - mx) * (y - my);
  }
  const b = sxx > 1e-9 ? sxy / sxx : 0;
  return { a: my - b * mx, b, n };
}

/** Per-class comparison of two sides' cycles (each side cut by its own touchdowns) */
export function compareGait(video: GaitSide, game: GaitSide, opts: Partial<GaitOptions> = {}): GaitComparison {
  const o = { ...DEFAULT_GAIT_OPTIONS, ...opts };
  const cv = segmentCycles(video, o);
  const cg = segmentCycles(game, o);
  const classes: ClassCompare[] = [];
  for (const cls of ['all', ...GAIT_CLASSES] as const) {
    const a = cls === 'all' ? cv : cv.filter((c) => c.cls === cls);
    const b = cls === 'all' ? cg : cg.filter((c) => c.cls === cls);
    if (!a.length && !b.length) continue;
    const curves: Partial<Record<CycleCurve, CurveCompare>> = {};
    for (const k of CYCLE_CURVES) {
      const ca = a.map((c) => c.curves[k]).filter((x): x is Float64Array => !!x);
      const cb = b.map((c) => c.curves[k]).filter((x): x is Float64Array => !!x);
      if (!ca.length || !cb.length) continue;
      const va = curveStats(ca, o.nPts);
      const vb = curveStats(cb, o.nPts);
      const d = va.mean.map((v, i) => vb.mean[i] - v);
      const bias = mean(d);
      curves[k] = {
        rms: Math.sqrt(mean(d.map((x) => x * x))),
        bias,
        shapeRms: Math.sqrt(mean(d.map((x) => (x - bias) * (x - bias)))),
        video: va,
        game: vb,
      };
    }
    classes.push({ cls, nVideo: a.length, nGame: b.length, video: scalarsOf(a), game: scalarsOf(b), curves });
  }
  const summ = (cs: Cycle[]): CycleSummary[] =>
    cs.map(({ curves: _c, ...rest }) => ({ ...rest, kneeAtTouchdown: _c.knee?.[0] ?? NaN, swingMinKnee: swingMin({ ...rest, curves: _c }) }));
  const edges = [0, ...o.speedBins, Infinity];
  const binStats = (cs: Cycle[], lo: number, hi: number) => {
    const s = cs.filter((c) => c.speed >= lo && c.speed < hi);
    const iv = quantile(s.map((c) => c.stepInterval), 0.5);
    return { n: s.length, stepLength: quantile(s.map((c) => c.stepLength), 0.5), cadence: iv > 0 ? 1 / iv : NaN };
  };
  const { hits, ...rest } = o;
  return {
    options: { ...rest, hits: hits.length },
    classes,
    cycles: { video: summ(cv), game: summ(cg) },
    cadenceVsSpeed: { video: cadenceFit(cv), game: cadenceFit(cg) },
    speedBins: edges.slice(0, -1).map((lo, i) => ({ lo, hi: edges[i + 1], video: binStats(cv, lo, edges[i + 1]), game: binStats(cg, lo, edges[i + 1]) })),
  };
}
