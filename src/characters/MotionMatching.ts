/**
 * Motion matching for footwork / lower body (motion-model-plan M8). Pure TypeScript, no three.js,
 * so the same code runs in the game, in Node build tools (tools/motion/build-mm-db.mjs) and in checks.
 *
 * Pipeline (Clavet, GDC 2016; Holden et al., "Learned Motion Matching", SIGGRAPH 2020):
 *
 *   source clips (pelvis ground track + facing + feet + lower-body JointPose channels)
 *     -> buildMotionDatabase(): resample to one fps, compute per-frame features, normalise
 *        (per-group std, group weights), build an AABB block accelerator
 *     -> MotionMatcher.update(dt, query): plays the database forward; every `searchInterval` s
 *        (or when the desired trajectory changes a lot, or a clip runs out) searches the nearest
 *        frame and, if it is clearly better than the frame being played, jumps there with an
 *        inertialized blend (decaying spring offsets, Bollo / Holden) so the pose never pops.
 *
 * Features (character frame: x = left, z = forward, see toLocal()):
 *   trajPos   pelvis ground position at +0.2 / +0.4 / +0.6 s            6
 *   trajDir   facing direction (sin, cos of yaw change) at the same times 6
 *   footPos   left / right sole position relative to the pelvis (/ heightScale) 4
 *   footVel   left / right sole velocity                                  4
 *   pelvisVel pelvis ground velocity                                      2
 *
 * Layering in the character (ProceduralCharacter + MotionMatchingDriver): the matcher only writes
 * the lower-body channels below into the 'run' pose; the upper body (arms / torso / stroke prep)
 * stays procedural, M3 pattern pelvis motion still moves the root, and foot-lock IK + arm IK run
 * afterwards as before.
 */

export const MM_FORMAT = 'island-mm-v1';

/** Lower-body JointPose channels the matcher drives (bodyY at unit character scale) */
export const MM_CHANNELS = [
  'lHipX',
  'lHipZ',
  'lKneeX',
  'lAnkleX',
  'lAnkleZ',
  'rHipX',
  'rHipZ',
  'rKneeX',
  'rAnkleX',
  'rAnkleZ',
  'bodyY',
  'bodyPitch',
  'bodyRoll',
] as const;
export type MMChannel = (typeof MM_CHANNELS)[number];
export const MM_NCH = MM_CHANNELS.length;
export const MM_BODY_Y = MM_CHANNELS.indexOf('bodyY');

/** Trajectory sample times (seconds ahead) */
export const MM_TRAJ_TIMES = [0.2, 0.4, 0.6] as const;

/** Feature layout (dims per group, in order) */
export const MM_GROUPS = [
  { key: 'trajPos', dims: 6 },
  { key: 'trajDir', dims: 6 },
  { key: 'footPos', dims: 4 },
  { key: 'footVel', dims: 4 },
  { key: 'pelvisVel', dims: 2 },
] as const;
export type MMGroupKey = (typeof MM_GROUPS)[number]['key'];
export const MM_NF = 22;
/** First feature index of the foot groups (footPos + footVel = 8 dims) */
export const MM_FOOT_OFS = 12;
export const MM_PELVIS_VEL_OFS = 20;

export type MMWeights = Record<MMGroupKey, number>;
export const MM_DEFAULT_WEIGHTS: MMWeights = {
  trajPos: 1.0,
  trajDir: 0.7,
  footPos: 0.75,
  footVel: 0.6,
  pelvisVel: 1.0,
};

/** Game facing convention: forward = (sin yaw, cos yaw), left = (cos yaw, -sin yaw) */
export function toLocal(dx: number, dz: number, yaw: number, out: number[] | Float32Array, o: number): void {
  const c = Math.cos(yaw);
  const s = Math.sin(yaw);
  out[o] = dx * c - dz * s;
  out[o + 1] = dx * s + dz * c;
}

// ------------------------------------------------------------------------------------------------
// Source clips
// ------------------------------------------------------------------------------------------------

/**
 * One continuous take. Positions are metres in any fixed ground frame; feet are sole ground
 * positions in the same frame (character scale `heightScale`, divided out for footPos).
 */
export interface MMSourceClip {
  name: string;
  fps: number;
  px: ArrayLike<number>;
  pz: ArrayLike<number>;
  /** facing yaw (rad, game convention), may be unwrapped or not */
  yaw: ArrayLike<number>;
  lfx: ArrayLike<number>;
  lfz: ArrayLike<number>;
  rfx: ArrayLike<number>;
  rfz: ArrayLike<number>;
  /** lower-body channels; bodyY at unit character scale (metres / heightScale) */
  channels: Record<MMChannel, ArrayLike<number>>;
  heightScale?: number;
  /** e.g. 'procedural-demo', 'mocap' */
  source: string;
  tags?: string[];
}

const TRACKS = ['px', 'pz', 'yaw', 'lfx', 'lfz', 'rfx', 'rfz'] as const;
type TrackKey = (typeof TRACKS)[number];

function unwrap(a: ArrayLike<number>): Float64Array {
  const out = new Float64Array(a.length);
  let off = 0;
  for (let i = 0; i < a.length; i++) {
    if (i > 0) {
      let d = a[i] + off - out[i - 1];
      while (d > Math.PI) {
        off -= 2 * Math.PI;
        d -= 2 * Math.PI;
      }
      while (d < -Math.PI) {
        off += 2 * Math.PI;
        d += 2 * Math.PI;
      }
    }
    out[i] = a[i] + off;
  }
  return out;
}

function resample(a: ArrayLike<number>, fpsIn: number, fpsOut: number, nOut: number): Float64Array {
  const out = new Float64Array(nOut);
  const n = a.length;
  for (let i = 0; i < nOut; i++) {
    const f = Math.min(n - 1, (i * fpsIn) / fpsOut);
    const i0 = Math.floor(f);
    const i1 = Math.min(n - 1, i0 + 1);
    const t = f - i0;
    out[i] = a[i0] + (a[i1] - a[i0]) * t;
  }
  return out;
}

interface ResampledClip {
  name: string;
  source: string;
  tags: string[];
  n: number;
  hs: number;
  t: Record<TrackKey, Float64Array>;
  ch: Float64Array[];
}

function resampleClip(c: MMSourceClip, fps: number): ResampledClip | null {
  const nIn = c.px.length;
  if (nIn < 2) return null;
  const dur = (nIn - 1) / c.fps;
  const n = Math.max(2, Math.floor(dur * fps + 1e-6) + 1);
  const t = {} as Record<TrackKey, Float64Array>;
  for (const k of TRACKS) {
    const src = k === 'yaw' ? unwrap(c.yaw) : c[k];
    t[k] = c.fps === fps && n === nIn ? Float64Array.from(src) : resample(src, c.fps, fps, n);
  }
  const ch = MM_CHANNELS.map((k) => {
    const a = c.channels[k];
    if (!a || a.length !== nIn) return new Float64Array(n);
    return c.fps === fps && n === nIn ? Float64Array.from(a) : resample(a, c.fps, fps, n);
  });
  return { name: c.name, source: c.source, tags: c.tags ?? [], n, hs: c.heightScale ?? 1, t, ch };
}

/** Raw (unnormalised) features of frame i of a resampled clip */
function clipFeatures(c: ResampledClip, i: number, fps: number, out: Float32Array, o: number): void {
  const { px, pz, yaw, lfx, lfz, rfx, rfz } = c.t;
  const n = c.n;
  const last = n - 1;
  const y0 = yaw[i];
  const tmp = [0, 0];
  // finite-difference velocity at frame j (central inside, one-sided at the ends)
  const vel = (a: Float64Array, j: number) => {
    const j0 = Math.max(0, j - 1);
    const j1 = Math.min(last, j + 1);
    return j1 > j0 ? ((a[j1] - a[j0]) * fps) / (j1 - j0) : 0;
  };
  const endVx = vel(px, last);
  const endVz = vel(pz, last);
  for (let k = 0; k < MM_TRAJ_TIMES.length; k++) {
    const f = i + MM_TRAJ_TIMES[k] * fps;
    let x: number;
    let z: number;
    let fy: number;
    if (f <= last) {
      const j0 = Math.floor(f);
      const j1 = Math.min(last, j0 + 1);
      const u = f - j0;
      x = px[j0] + (px[j1] - px[j0]) * u;
      z = pz[j0] + (pz[j1] - pz[j0]) * u;
      fy = yaw[j0] + (yaw[j1] - yaw[j0]) * u;
    } else {
      // past the end of the take: extrapolate with the final velocity, facing held
      const extra = (f - last) / fps;
      x = px[last] + endVx * extra;
      z = pz[last] + endVz * extra;
      fy = yaw[last];
    }
    toLocal(x - px[i], z - pz[i], y0, tmp, 0);
    out[o + 2 * k] = tmp[0];
    out[o + 2 * k + 1] = tmp[1];
    out[o + 6 + 2 * k] = Math.sin(fy - y0);
    out[o + 6 + 2 * k + 1] = Math.cos(fy - y0);
  }
  toLocal((lfx[i] - px[i]) / c.hs, (lfz[i] - pz[i]) / c.hs, y0, out, o + 12);
  toLocal((rfx[i] - px[i]) / c.hs, (rfz[i] - pz[i]) / c.hs, y0, out, o + 14);
  toLocal(vel(lfx, i), vel(lfz, i), y0, out, o + 16);
  toLocal(vel(rfx, i), vel(rfz, i), y0, out, o + 18);
  toLocal(vel(px, i), vel(pz, i), y0, out, o + 20);
}

// ------------------------------------------------------------------------------------------------
// Database
// ------------------------------------------------------------------------------------------------

export interface MMClipInfo {
  name: string;
  source: string;
  tags: string[];
  /** first frame (inclusive) / last frame + 1 in the database */
  start: number;
  end: number;
}

export interface MMDatabase {
  fps: number;
  n: number;
  /** n * MM_NCH lower-body pose */
  pose: Float32Array;
  /** n * MM_NF raw features */
  featRaw: Float32Array;
  /** n * MM_NF normalised + weighted features */
  feat: Float32Array;
  /** per dim: normalised = (raw - mean) * scale */
  mean: Float32Array;
  scale: Float32Array;
  /** clip index of each frame */
  clipOf: Uint16Array;
  clips: MMClipInfo[];
  /** 1 = may be jumped to */
  searchable: Uint8Array;
  blockSize: number;
  blockMin: Float32Array;
  blockMax: Float32Array;
  weights: MMWeights;
}

export interface MMBuildOptions {
  fps?: number;
  weights?: Partial<MMWeights>;
  /** seconds at the end of each clip that cannot be jumped to (playback needs room) */
  endGuard?: number;
  blockSize?: number;
}

export function buildMotionDatabase(sources: readonly MMSourceClip[], opts: MMBuildOptions = {}): MMDatabase {
  const fps = opts.fps ?? 30;
  const weights: MMWeights = { ...MM_DEFAULT_WEIGHTS, ...(opts.weights ?? {}) };
  const endGuard = opts.endGuard ?? 0.2;
  const blockSize = opts.blockSize ?? 16;
  const rs = sources.map((c) => resampleClip(c, fps)).filter((c): c is ResampledClip => c !== null);
  const n = rs.reduce((a, c) => a + c.n, 0);
  const pose = new Float32Array(n * MM_NCH);
  const featRaw = new Float32Array(n * MM_NF);
  const clipOf = new Uint16Array(n);
  const searchable = new Uint8Array(n);
  const clips: MMClipInfo[] = [];
  let f = 0;
  const guard = Math.max(2, Math.ceil(endGuard * fps));
  rs.forEach((c, ci) => {
    const start = f;
    for (let i = 0; i < c.n; i++, f++) {
      for (let k = 0; k < MM_NCH; k++) pose[f * MM_NCH + k] = c.ch[k][i];
      clipFeatures(c, i, fps, featRaw, f * MM_NF);
      clipOf[f] = ci;
      searchable[f] = i < c.n - guard ? 1 : 0;
    }
    clips.push({ name: c.name, source: c.source, tags: c.tags, start, end: f });
  });

  // per-dim mean, per-group mean std -> scale = weight / groupStd
  const mean = new Float32Array(MM_NF);
  const scale = new Float32Array(MM_NF);
  if (n > 0) {
    for (let d = 0; d < MM_NF; d++) {
      let s = 0;
      for (let i = 0; i < n; i++) s += featRaw[i * MM_NF + d];
      mean[d] = s / n;
    }
    let d0 = 0;
    for (const g of MM_GROUPS) {
      // group scale = RMS of the per-dim std (keeps near-constant dims such as cos(yaw change)
      // from shrinking the scale and over-weighting the group)
      let vs = 0;
      for (let d = d0; d < d0 + g.dims; d++) {
        let v = 0;
        for (let i = 0; i < n; i++) {
          const x = featRaw[i * MM_NF + d] - mean[d];
          v += x * x;
        }
        vs += v / n;
      }
      const sd = Math.max(1e-3, Math.sqrt(vs / g.dims));
      for (let d = d0; d < d0 + g.dims; d++) scale[d] = weights[g.key] / sd;
      d0 += g.dims;
    }
  }
  const feat = new Float32Array(n * MM_NF);
  for (let i = 0; i < n; i++)
    for (let d = 0; d < MM_NF; d++) feat[i * MM_NF + d] = (featRaw[i * MM_NF + d] - mean[d]) * scale[d];

  // AABB per block of frames (searchable frames only)
  const nb = Math.ceil(n / blockSize);
  const blockMin = new Float32Array(nb * MM_NF).fill(Infinity);
  const blockMax = new Float32Array(nb * MM_NF).fill(-Infinity);
  for (let i = 0; i < n; i++) {
    if (!searchable[i]) continue;
    const b = Math.floor(i / blockSize);
    for (let d = 0; d < MM_NF; d++) {
      const v = feat[i * MM_NF + d];
      if (v < blockMin[b * MM_NF + d]) blockMin[b * MM_NF + d] = v;
      if (v > blockMax[b * MM_NF + d]) blockMax[b * MM_NF + d] = v;
    }
  }
  return { fps, n, pose, featRaw, feat, mean, scale, clipOf, clips, searchable, blockSize, blockMin, blockMax, weights };
}

/** Normalise a raw query (MM_NF) into `out` */
export function normalizeQuery(db: MMDatabase, raw: ArrayLike<number>, out: Float32Array): Float32Array {
  for (let d = 0; d < MM_NF; d++) out[d] = (raw[d] - db.mean[d]) * db.scale[d];
  return out;
}

/** Squared distance between a normalised query and database frame i */
export function frameCost(db: MMDatabase, q: Float32Array, i: number): number {
  const o = i * MM_NF;
  let c = 0;
  for (let d = 0; d < MM_NF; d++) {
    const x = q[d] - db.feat[o + d];
    c += x * x;
  }
  return c;
}

export interface MMSearchResult {
  index: number;
  cost: number;
  /** blocks / frames actually evaluated */
  blocks: number;
  frames: number;
}

/**
 * Nearest searchable frame to the normalised query with cost < `bound` (pass the current frame's
 * cost minus a margin for hysteresis, or Infinity). index = -1 when nothing beats the bound.
 */
export function searchDatabase(db: MMDatabase, q: Float32Array, bound = Infinity, out?: MMSearchResult): MMSearchResult {
  const r = out ?? { index: -1, cost: Infinity, blocks: 0, frames: 0 };
  r.index = -1;
  r.cost = bound;
  r.blocks = 0;
  r.frames = 0;
  const { feat, blockMin, blockMax, blockSize, searchable, n } = db;
  const nb = Math.ceil(n / blockSize);
  for (let b = 0; b < nb; b++) {
    const bo = b * MM_NF;
    let lb = 0;
    for (let d = 0; d < MM_NF; d++) {
      const v = q[d];
      const lo = blockMin[bo + d];
      const hi = blockMax[bo + d];
      const e = v < lo ? lo - v : v > hi ? v - hi : 0;
      lb += e * e;
      if (lb >= r.cost) break;
    }
    if (lb >= r.cost) continue; // also skips empty blocks (min = +Inf)
    r.blocks++;
    const i1 = Math.min(n, (b + 1) * blockSize);
    for (let i = b * blockSize; i < i1; i++) {
      if (!searchable[i]) continue;
      r.frames++;
      const o = i * MM_NF;
      let c = 0;
      for (let d = 0; d < MM_NF; d++) {
        const x = q[d] - feat[o + d];
        c += x * x;
        if (c >= r.cost) break;
      }
      if (c < r.cost) {
        r.cost = c;
        r.index = i;
      }
    }
  }
  return r;
}

// ------------------------------------------------------------------------------------------------
// Packed (bundled) database: uint16-quantised tracks, base64
// ------------------------------------------------------------------------------------------------

export interface MMPackedDb {
  format: typeof MM_FORMAT;
  /** what this data is (the demo database says plainly that it is procedural, not capture) */
  note: string;
  generator: string;
  fps: number;
  heightScale: number;
  tracks: string[];
  min: number[];
  step: number[];
  clips: { name: string; frames: number; source: string; tags?: string[] }[];
  /** base64 of little-endian uint16, frame-major: frame0 track0..trackK, frame1 ... */
  data: string;
}

const PACK_TRACKS: readonly string[] = [...TRACKS, ...MM_CHANNELS];

function toBase64(bytes: Uint8Array): string {
  let s = '';
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) s += String.fromCharCode(...bytes.subarray(i, i + CH));
  return btoa(s);
}

function fromBase64(b64: string): Uint8Array {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/** Quantise source clips (all at the same fps) into the bundled format */
export function packSourceClips(clips: readonly MMSourceClip[], meta: { note: string; generator: string }): MMPackedDb {
  if (!clips.length) throw new Error('no clips');
  const fps = clips[0].fps;
  const hs = clips[0].heightScale ?? 1;
  const get = (c: MMSourceClip, k: string): ArrayLike<number> =>
    k === 'yaw' ? unwrap(c.yaw) : (TRACKS as readonly string[]).includes(k) ? (c as unknown as Record<string, ArrayLike<number>>)[k] : c.channels[k as MMChannel];
  const K = PACK_TRACKS.length;
  const min = new Array(K).fill(Infinity);
  const max = new Array(K).fill(-Infinity);
  for (const c of clips) {
    if (c.fps !== fps) throw new Error('all packed clips need the same fps');
    for (let k = 0; k < K; k++) {
      const a = get(c, PACK_TRACKS[k]);
      for (let i = 0; i < a.length; i++) {
        min[k] = Math.min(min[k], a[i]);
        max[k] = Math.max(max[k], a[i]);
      }
    }
  }
  const step = min.map((m, k) => Math.max(1e-6, (max[k] - m) / 65535));
  const total = clips.reduce((a, c) => a + c.px.length, 0);
  const buf = new Uint8Array(total * K * 2);
  const dv = new DataView(buf.buffer);
  let o = 0;
  for (const c of clips) {
    const arrs = PACK_TRACKS.map((k) => get(c, k));
    for (let i = 0; i < c.px.length; i++) {
      for (let k = 0; k < K; k++) {
        const q = Math.max(0, Math.min(65535, Math.round((arrs[k][i] - min[k]) / step[k])));
        dv.setUint16(o, q, true);
        o += 2;
      }
    }
  }
  return {
    format: MM_FORMAT,
    note: meta.note,
    generator: meta.generator,
    fps,
    heightScale: hs,
    tracks: [...PACK_TRACKS],
    min: min.map((v) => +v.toPrecision(9)),
    step: step.map((v) => +v.toPrecision(9)),
    clips: clips.map((c) => ({ name: c.name, frames: c.px.length, source: c.source, ...(c.tags ? { tags: c.tags } : {}) })),
    data: toBase64(buf),
  };
}

/** Decode the bundled format back into source clips */
export function unpackSourceClips(p: MMPackedDb): MMSourceClip[] {
  if (!p || p.format !== MM_FORMAT) throw new Error(`not an ${MM_FORMAT} database`);
  const bytes = fromBase64(p.data);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const K = p.tracks.length;
  const out: MMSourceClip[] = [];
  let o = 0;
  for (const ci of p.clips) {
    const arrs: Record<string, Float32Array> = {};
    for (const k of p.tracks) arrs[k] = new Float32Array(ci.frames);
    for (let i = 0; i < ci.frames; i++) {
      for (let k = 0; k < K; k++) {
        arrs[p.tracks[k]][i] = p.min[k] + dv.getUint16(o, true) * p.step[k];
        o += 2;
      }
    }
    const channels = {} as Record<MMChannel, Float32Array>;
    for (const k of MM_CHANNELS) channels[k] = arrs[k] ?? new Float32Array(ci.frames);
    out.push({
      name: ci.name,
      fps: p.fps,
      px: arrs.px,
      pz: arrs.pz,
      yaw: arrs.yaw,
      lfx: arrs.lfx,
      lfz: arrs.lfz,
      rfx: arrs.rfx,
      rfz: arrs.rfz,
      channels,
      heightScale: p.heightScale,
      source: ci.source,
      tags: ci.tags,
    });
  }
  return out;
}

// ------------------------------------------------------------------------------------------------
// Runtime statistics (shared by every matcher; ?mmdebug exposes them)
// ------------------------------------------------------------------------------------------------

export interface MMStats {
  /** seconds of matcher playback (summed over characters) */
  activeTime: number;
  frames: number;
  searches: number;
  forcedSearches: number;
  searchMs: number;
  maxSearchMs: number;
  /** searches that took longer than 0.3 ms (timer resolution in browsers is ~0.1 ms) */
  slowSearches: number;
  framesEvaluated: number;
  switches: number;
  /** switches forced by the end of a clip / by a sudden trajectory change */
  endSwitches: number;
  trajSwitches: number;
  /** sums over searches: cost of the playing frame (finite ones) and of the frame chosen */
  curCostSum: number;
  curCostN: number;
  chosenCostSum: number;
  /** playing-frame cost per feature group (summed like curCostSum) */
  groupCostSum: number[];
  activations: number;
}

const stats: MMStats = {
  activeTime: 0,
  frames: 0,
  searches: 0,
  forcedSearches: 0,
  searchMs: 0,
  maxSearchMs: 0,
  slowSearches: 0,
  framesEvaluated: 0,
  switches: 0,
  endSwitches: 0,
  trajSwitches: 0,
  curCostSum: 0,
  curCostN: 0,
  chosenCostSum: 0,
  groupCostSum: [0, 0, 0, 0, 0],
  activations: 0,
};

export function getMotionMatchingStats(): MMStats & {
  searchesPerSec: number;
  avgSearchMs: number;
  switchesPerSec: number;
  avgFramesEvaluated: number;
  avgPlayingCost: number;
  avgPlayingCostByGroup: Record<MMGroupKey, number>;
  avgChosenCost: number;
} {
  const t = Math.max(1e-6, stats.activeTime);
  return {
    ...stats,
    searchesPerSec: stats.searches / t,
    avgSearchMs: stats.searches ? stats.searchMs / stats.searches : 0,
    switchesPerSec: stats.switches / t,
    avgFramesEvaluated: stats.searches ? stats.framesEvaluated / stats.searches : 0,
    avgPlayingCost: stats.curCostN ? stats.curCostSum / stats.curCostN : 0,
    avgPlayingCostByGroup: Object.fromEntries(
      MM_GROUPS.map((g, i) => [g.key, stats.curCostN ? stats.groupCostSum[i] / stats.curCostN : 0])
    ) as Record<MMGroupKey, number>,
    avgChosenCost: stats.searches ? stats.chosenCostSum / stats.searches : 0,
  };
}

export function resetMotionMatchingStats(): void {
  for (const k of Object.keys(stats) as (keyof MMStats)[]) {
    if (k === 'groupCostSum') stats.groupCostSum = [0, 0, 0, 0, 0];
    else stats[k] = 0;
  }
}

const now: () => number =
  typeof performance !== 'undefined' && typeof performance.now === 'function' ? () => performance.now() : () => Date.now();

// ------------------------------------------------------------------------------------------------
// Matcher (one per character)
// ------------------------------------------------------------------------------------------------

export interface MMMatcherOptions {
  /** regular search period (s) */
  searchInterval: number;
  /** earliest re-search after the previous one when the trajectory changes (s) */
  minSearchInterval: number;
  /** re-search early when the +0.6 s trajectory point moved this far (m) since the last search */
  trajChangeDist: number;
  /** jump only when the candidate beats the playing frame by this much (relative / absolute cost) */
  switchRel: number;
  switchAbs: number;
  /** no voluntary switch sooner than this after the previous one (s); the end of a clip always switches */
  minSwitchInterval: number;
  /** candidates in the playing clip within this many seconds of the playing frame do not count as a switch */
  sameClipWindow: number;
  /** inertialization half-life (s) */
  blendHalflife: number;
  /** 'db': foot features of the query come from the playing frame (classic); 'query': the caller supplies them */
  footSource: 'db' | 'query';
}

export const MM_DEFAULT_MATCHER: MMMatcherOptions = {
  searchInterval: 0.1,
  minSearchInterval: 0.05,
  trajChangeDist: 0.6,
  switchRel: 0.25,
  switchAbs: 0.5,
  minSwitchInterval: 0.3,
  sameClipWindow: 0.25,
  blendHalflife: 0.09,
  footSource: 'query',
};

const LN2x4 = 4 * Math.LN2;

export class MotionMatcher {
  readonly db: MMDatabase;
  readonly opts: MMMatcherOptions;
  /** fractional database frame being played */
  frame = 0;
  active = false;
  /** last search: chosen cost and the playing frame's cost */
  lastCost = 0;
  private sinceSearch = 0;
  private sinceSwitch = 0;
  private lastTraj = [0, 0];
  private q = new Float32Array(MM_NF);
  private rawQ = new Float32Array(MM_NF);
  private offX = new Float32Array(MM_NCH);
  private offV = new Float32Array(MM_NCH);
  private srcX = new Float32Array(MM_NCH);
  private srcV = new Float32Array(MM_NCH);
  private dstX = new Float32Array(MM_NCH);
  private dstV = new Float32Array(MM_NCH);
  readonly out = new Float32Array(MM_NCH);
  private res: MMSearchResult = { index: -1, cost: Infinity, blocks: 0, frames: 0 };

  constructor(db: MMDatabase, opts: Partial<MMMatcherOptions> = {}) {
    this.db = db;
    this.opts = { ...MM_DEFAULT_MATCHER, ...opts };
  }

  /** Stop playing (next update searches from scratch, no blend) */
  deactivate(): void {
    this.active = false;
  }

  get clip(): MMClipInfo | null {
    return this.active ? this.db.clips[this.db.clipOf[Math.floor(this.frame)]] : null;
  }

  /** Pose + velocity at fractional frame f (clamped inside its clip) */
  private sample(f: number, x: Float32Array, v: Float32Array): void {
    const db = this.db;
    const ci = db.clips[db.clipOf[Math.floor(f)]];
    const i0 = Math.max(ci.start, Math.min(ci.end - 1, Math.floor(f)));
    const i1 = Math.min(ci.end - 1, i0 + 1);
    const t = Math.max(0, Math.min(1, f - i0));
    const p = db.pose;
    for (let k = 0; k < MM_NCH; k++) {
      const a = p[i0 * MM_NCH + k];
      const b = p[i1 * MM_NCH + k];
      x[k] = a + (b - a) * t;
      v[k] = i1 > i0 ? (b - a) * db.fps : 0;
    }
  }

  private search(bound: number): MMSearchResult {
    const t0 = now();
    const r = searchDatabase(this.db, this.q, bound, this.res);
    const ms = now() - t0;
    stats.searches++;
    stats.searchMs += ms;
    stats.framesEvaluated += r.frames;
    if (ms > stats.maxSearchMs) stats.maxSearchMs = ms;
    if (ms > 0.3) stats.slowSearches++;
    return r;
  }

  /**
   * Advance by dt with the raw query features (MM_NF, character frame; with footSource 'db' the
   * foot dims are ignored and taken from the playing frame). Returns the lower-body pose
   * (MM_CHANNELS order, bodyY at unit scale) in `this.out`.
   */
  update(dt: number, rawQuery: ArrayLike<number>): Float32Array {
    const db = this.db;
    const o = this.opts;
    if (db.n === 0) return this.out;
    const raw = this.rawQ;
    for (let d = 0; d < MM_NF; d++) raw[d] = rawQuery[d];

    if (!this.active) {
      normalizeQuery(db, raw, this.q);
      if (o.footSource === 'db') {
        // no playing frame yet: match the trajectory only (feet = database mean -> zero)
        for (let d = MM_FOOT_OFS; d < MM_FOOT_OFS + 8; d++) this.q[d] = 0;
      }
      const r = this.search(Infinity);
      this.frame = r.index >= 0 ? r.index : 0;
      this.lastCost = r.cost;
      this.offX.fill(0);
      this.offV.fill(0);
      this.active = true;
      this.sinceSearch = 0;
      this.sinceSwitch = 0;
      this.lastTraj[0] = raw[4];
      this.lastTraj[1] = raw[5];
      stats.activations++;
    } else {
      // play forward
      const ci = db.clips[db.clipOf[Math.floor(this.frame)]];
      this.frame += dt * db.fps;
      const atEnd = this.frame >= ci.end - 1;
      if (atEnd) this.frame = ci.end - 1;
      this.sinceSearch += dt;
      this.sinceSwitch += dt;
      const trajMoved = Math.hypot(raw[4] - this.lastTraj[0], raw[5] - this.lastTraj[1]) > o.trajChangeDist;
      const due =
        atEnd ||
        (this.sinceSwitch >= o.minSwitchInterval &&
          (this.sinceSearch >= o.searchInterval || (trajMoved && this.sinceSearch >= o.minSearchInterval)));
      if (due) {
        const cur = Math.round(Math.min(this.frame, ci.end - 1));
        if (o.footSource === 'db') {
          const fo = cur * MM_NF;
          for (let d = MM_FOOT_OFS; d < MM_FOOT_OFS + 8; d++) raw[d] = db.featRaw[fo + d];
        }
        normalizeQuery(db, raw, this.q);
        const curCost = atEnd ? Infinity : frameCost(db, this.q, cur);
        const bound = atEnd ? Infinity : curCost * (1 - o.switchRel) - o.switchAbs;
        if (atEnd || trajMoved) stats.forcedSearches++;
        const r = this.search(bound);
        this.sinceSearch = 0;
        this.lastTraj[0] = raw[4];
        this.lastTraj[1] = raw[5];
        this.lastCost = r.index >= 0 ? r.cost : curCost;
        if (Number.isFinite(curCost)) {
          stats.curCostSum += curCost;
          stats.curCostN++;
          let d0 = 0;
          MM_GROUPS.forEach((g, gi) => {
            for (let d = d0; d < d0 + g.dims; d++) {
              const x = this.q[d] - db.feat[cur * MM_NF + d];
              stats.groupCostSum[gi] += x * x;
            }
            d0 += g.dims;
          });
        }
        if (Number.isFinite(this.lastCost)) stats.chosenCostSum += this.lastCost;
        if (r.index >= 0) {
          const sameClip =
            !atEnd && db.clipOf[r.index] === db.clipOf[cur] && Math.abs(r.index - this.frame) < o.sameClipWindow * db.fps;
          if (!sameClip) {
            // inertialize: offset = (source + old offset) - destination, in position and velocity
            this.sample(this.frame, this.srcX, this.srcV);
            this.sample(r.index, this.dstX, this.dstV);
            for (let k = 0; k < MM_NCH; k++) {
              this.offX[k] += this.srcX[k] - this.dstX[k];
              this.offV[k] += this.srcV[k] - this.dstV[k];
            }
            this.frame = r.index;
            this.sinceSwitch = 0;
            stats.switches++;
            if (atEnd) stats.endSwitches++;
            else if (trajMoved) stats.trajSwitches++;
          }
        }
      }
    }

    // decay the offsets (critically damped spring, exact) and write the pose
    const y = LN2x4 / (o.blendHalflife + 1e-5) / 2;
    const e = Math.exp(-y * dt);
    for (let k = 0; k < MM_NCH; k++) {
      const x0 = this.offX[k];
      const v0 = this.offV[k];
      const j1 = v0 + x0 * y;
      this.offX[k] = e * (x0 + j1 * dt);
      this.offV[k] = e * (v0 - j1 * y * dt);
    }
    this.sample(this.frame, this.dstX, this.dstV);
    for (let k = 0; k < MM_NCH; k++) this.out[k] = this.dstX[k] + this.offX[k];
    stats.frames++;
    stats.activeTime += dt;
    return this.out;
  }

  /** Raw features of the frame being played (e.g. its foot positions), or null when inactive */
  playingFeatures(): Float32Array | null {
    if (!this.active) return null;
    const i = Math.round(this.frame);
    return this.db.featRaw.subarray(i * MM_NF, (i + 1) * MM_NF);
  }
}
