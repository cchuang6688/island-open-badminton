/**
 * Imported motion-capture clips (motion-model-plan M6). Pure TypeScript, no three.js.
 *
 * Clips are produced by `tools/mocap/convert.mjs` (OpenCap .mot / BVH -> "island-mocap-v1" JSON)
 * and bundled by dropping the JSON into `src/characters/mocap/` (picked up by Vite's
 * import.meta.glob; an empty folder simply means "no clips", every lookup returns null).
 *
 * Channels are the game's JointPose channels (ProceduralCharacter.ts), radians, already in the
 * game's joint frames and sign conventions:
 *   body*   bodyPivot Euler XYZ (pitch +forward lean, yaw +turn left, roll +lean right)
 *   torso*  torso relative to the body, same signs
 *   lSh* and rSh*  shoulder Euler XYZ: X -flexion (arm forward/up), Y twist (rShY +internal rotation,
 *           lShY -internal rotation), Z abduction (rShZ -abduction, lShZ +abduction)
 *   l/rElX  -elbow flexion; rElY +pronation;  rWristX -flexion (anchored to the ready pose)
 *   l/rHipX -hip flexion; lHipZ +abduction, rHipZ -abduction; l/rKneeX +flexion;
 *   l/rAnkleX -dorsiflexion; rAnkleZ +inversion, lAnkleZ -inversion
 *   bodyY   pelvis height in metres at unit character scale (multiply by heightScale)
 * Head channels are never exported by the OpenCap mapping (no neck DoF): the procedural head stays.
 *
 * Integration (to be wired by the coordinator, e.g. at the end of computeTargetPose()):
 *
 *   const ov = mocapOverride(this.animState, this.palette.gender, tRel,
 *     { contact: this.strokeContactTime, duration: this.animDuration, fwd: this.strokeFwd },
 *     { heightScale: this.heightScale, shot: this.strokeShot ?? undefined });
 *   if (ov) Object.assign(pose, ov);          // or blend with mocapOverrideBlend(...).weight
 *
 * `mocapOverride` returns null when M6 is off (`?motion=-m6` / legacy), when no clip matches, or
 * for non-stroke states, so the procedural pose is untouched in every one of those cases.
 */
import { motionOn } from './MotionConfig';

export const MOCAP_FORMAT = 'island-mocap-v1';

/** JointPose channel names (keep in sync with ProceduralCharacter.ts JointPose) */
export const MOCAP_CHANNELS = [
  'bodyY',
  'bodyPitch',
  'bodyRoll',
  'bodyYaw',
  'torsoPitch',
  'torsoYaw',
  'torsoRoll',
  'headPitch',
  'headYaw',
  'lShX',
  'lShY',
  'lShZ',
  'lElX',
  'rShX',
  'rShY',
  'rShZ',
  'rElX',
  'rElY',
  'rWristX',
  'rWristY',
  'rWristZ',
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
] as const;
export type MocapChannel = (typeof MOCAP_CHANNELS)[number];
export type MocapPose = Partial<Record<MocapChannel, number>>;

/** Contact-aligned stroke states (ProceduralCharacter AnimState names) */
export type MocapStrokeKind =
  | 'swing_overhead'
  | 'swing_smash'
  | 'jump_smash'
  | 'swing_forehand'
  | 'swing_backhand'
  | 'swing_net_touch'
  | 'swing_underhand_lunge'
  | 'swing_serve';
export type MocapKind = MocapStrokeKind | 'split_step' | 'footwork';
export type MocapShot = 'serve' | 'clear' | 'drop' | 'smash' | 'drive' | 'net' | 'lift';
export type MocapZone = 'FH_NET' | 'BH_NET' | 'FH_REAR' | 'BH_REAR' | 'FH_SIDE' | 'BH_SIDE' | 'CENTER';
export type MocapGender = 'm' | 'f';

const STROKE_KINDS: readonly string[] = [
  'swing_overhead',
  'swing_smash',
  'jump_smash',
  'swing_forehand',
  'swing_backhand',
  'swing_net_touch',
  'swing_underhand_lunge',
  'swing_serve',
];
const KINDS: readonly string[] = [...STROKE_KINDS, 'split_step', 'footwork'];

export interface MocapSource {
  /** Original file name */
  file: string;
  /** Capture tool, e.g. "OpenCap", "BVH", "synthetic" */
  tool: string;
  /** Licence / ownership statement; must allow bundling (see docs/MOCAP_RECORDING.md) */
  license: string;
  recordedBy: string;
  /** e.g. "self", or how the recorded person's consent was obtained */
  consent: string;
}

/** Pelvis trajectory (footwork): metres in the start-facing frame (x = left, z = toward the net) */
export interface MocapPelvisTrack {
  x: number[];
  y: number[];
  z: number[];
  /** radians, +turn left */
  yaw: number[];
}

export interface MocapClip {
  format: typeof MOCAP_FORMAT;
  /** Clip id (file name without .json) */
  name?: string;
  kind: MocapKind;
  shot?: MocapShot;
  zone?: MocapZone;
  phase?: 'go' | 'return' | 'go_return';
  gender: MocapGender;
  /** Racket hand of the recorded player; left-handed takes are already mirrored to right */
  side: 'right' | 'left';
  fps: number;
  /** Frame index of shuttle contact (footwork: maximum reach, split step: landing) */
  contactIndex: number;
  durationBefore: number;
  durationAfter: number;
  /** One array per exported channel, all the same length (frames at `fps`) */
  channels: Partial<Record<MocapChannel, number[]>>;
  pelvis?: MocapPelvisTrack;
  source: MocapSource;
  notes?: string;
  meta?: Record<string, unknown>;
}

/** Game stroke clock for time scaling (seconds from stroke start) */
export interface MocapStrokeTiming {
  /** stroke start -> contact (ProceduralCharacter.strokeContactTime) */
  contact: number;
  /** total stroke length (animDuration) */
  duration: number;
  /** forward-swing half window (strokeFwd); kept at real speed around contact */
  fwd?: number;
}

export interface MocapLookupOptions {
  shot?: MocapShot | null;
  /** pick among several takes deterministically (e.g. a per-player stroke counter) */
  variant?: number;
  /** use the other gender's clips when none exist for the requested gender (default true) */
  allowOtherGender?: boolean;
}

export interface MocapOverrideOptions extends MocapLookupOptions {
  /** ProceduralCharacter.heightScale: bodyY is stored at unit scale */
  heightScale?: number;
  /** restrict / exclude channels (e.g. leave the legs to foot-lock IK) */
  include?: readonly MocapChannel[];
  exclude?: readonly MocapChannel[];
}

// ------------------------------------------------------------------------------------------------
// Registry
// ------------------------------------------------------------------------------------------------

const clips: MocapClip[] = [];

/** Structural validation; returns a list of problems (empty = ok) */
export function validateMocapClip(obj: unknown): string[] {
  const errs: string[] = [];
  const c = obj as Partial<MocapClip> | null;
  if (!c || typeof c !== 'object') return ['not an object'];
  if (c.format !== MOCAP_FORMAT) errs.push(`format must be "${MOCAP_FORMAT}"`);
  if (!c.kind || !KINDS.includes(c.kind)) errs.push(`unknown kind "${String(c.kind)}"`);
  if (c.gender !== 'm' && c.gender !== 'f') errs.push('gender must be "m" or "f"');
  if (!(typeof c.fps === 'number' && c.fps > 0)) errs.push('fps must be > 0');
  if (!c.channels || typeof c.channels !== 'object') {
    errs.push('channels missing');
    return errs;
  }
  let len = -1;
  for (const [k, arr] of Object.entries(c.channels)) {
    if (!(MOCAP_CHANNELS as readonly string[]).includes(k)) {
      errs.push(`unknown channel "${k}"`);
      continue;
    }
    if (!Array.isArray(arr) || arr.length < 2 || !arr.every((v) => typeof v === 'number' && Number.isFinite(v))) {
      errs.push(`channel "${k}" must be an array of finite numbers`);
      continue;
    }
    if (len < 0) len = arr.length;
    else if (arr.length !== len) errs.push(`channel "${k}" has ${arr.length} frames, expected ${len}`);
  }
  if (len < 0) errs.push('no channels');
  const ci = c.contactIndex;
  if (!(typeof ci === 'number' && Number.isInteger(ci) && ci >= 0 && (len < 0 || ci < len)))
    errs.push('contactIndex out of range');
  if (c.pelvis) {
    for (const k of ['x', 'y', 'z', 'yaw'] as const) {
      const a = c.pelvis[k];
      if (!Array.isArray(a) || (len > 0 && a.length !== len)) errs.push(`pelvis.${k} length mismatch`);
    }
  }
  if (!c.source || typeof c.source !== 'object') errs.push('source missing');
  return errs;
}

function frameCount(c: MocapClip): number {
  for (const a of Object.values(c.channels)) if (a) return a.length;
  return 0;
}

/** Add a clip at runtime (also used for the bundled ones). Returns null (and warns) if invalid. */
export function registerMocapClip(obj: unknown, id = '(runtime)'): MocapClip | null {
  const errs = validateMocapClip(obj);
  if (errs.length) {
    if (typeof console !== 'undefined') console.warn(`[mocap] skipped ${id}: ${errs.join('; ')}`);
    return null;
  }
  const c = obj as MocapClip;
  if (!c.name) c.name = id;
  // normalise derived durations from the data itself
  const n = frameCount(c);
  c.durationBefore = c.contactIndex / c.fps;
  c.durationAfter = (n - 1 - c.contactIndex) / c.fps;
  clips.push(c);
  return c;
}

export function clearMocapClips(): void {
  clips.length = 0;
}

export function listMocapClips(): readonly MocapClip[] {
  return clips;
}

export function hasMocapClips(kind?: MocapKind): boolean {
  return kind ? clips.some((c) => c.kind === kind) : clips.length > 0;
}

// Bundled clips: every src/characters/mocap/*.json (README.md and other files are ignored).
// Vite rewrites the literal import.meta.glob call at build time; outside Vite (e.g. plain Node)
// the call throws and the registry simply starts empty.
(() => {
  let mods: Record<string, unknown> = {};
  try {
    // @ts-ignore -- vite/client types are not part of this tsconfig
    mods = import.meta.glob('./mocap/*.json', { eager: true, import: 'default' }) as Record<string, unknown>;
  } catch {
    mods = {};
  }
  for (const [p, mod] of Object.entries(mods ?? {})) {
    const id = p.replace(/^.*\//, '').replace(/\.json$/, '');
    registerMocapClip(mod, id);
  }
})();

// ------------------------------------------------------------------------------------------------
// Lookup
// ------------------------------------------------------------------------------------------------

function normGender(g: string): MocapGender {
  return g.toLowerCase() === 'f' ? 'f' : 'm';
}

function pick(cands: MocapClip[], opts: MocapLookupOptions | undefined): MocapClip | null {
  if (!cands.length) return null;
  const v = Math.abs(Math.floor(opts?.variant ?? 0));
  return cands[v % cands.length];
}

/**
 * Best clip for a stroke state. Preference: same gender + same shot > same gender (any shot) >
 * other gender + same shot > other gender. Shot matters mainly for swing_overhead (clear vs drop).
 */
export function getMocapStroke(
  kind: MocapKind | string,
  gender: MocapGender | 'M' | 'F' | string,
  opts?: MocapLookupOptions
): MocapClip | null {
  if (!clips.length || (!STROKE_KINDS.includes(kind) && kind !== 'split_step')) return null;
  const g = normGender(gender);
  const shot = opts?.shot ?? undefined;
  const ofKind = clips.filter((c) => c.kind === kind);
  if (!ofKind.length) return null;
  const tiers: Array<(c: MocapClip) => boolean> = [
    (c) => c.gender === g && (!shot || c.shot === shot),
    (c) => c.gender === g && (!shot || !c.shot),
    (c) => c.gender === g,
  ];
  if (opts?.allowOtherGender !== false) {
    tiers.push((c) => !shot || c.shot === shot, () => true);
  }
  for (const t of tiers) {
    const r = pick(ofKind.filter(t), opts);
    if (r) return r;
  }
  return null;
}

/** Footwork clips for motion matching (M8): all takes of a zone (or every zone), gender-preferred */
export function getMocapFootwork(
  zone?: MocapZone | string,
  gender?: MocapGender | 'M' | 'F' | string,
  phase?: 'go' | 'return' | 'go_return'
): MocapClip[] {
  const fw = clips.filter((c) => c.kind === 'footwork' && (!zone || c.zone === zone) && (!phase || c.phase === phase));
  if (!gender) return fw;
  const g = normGender(gender);
  const same = fw.filter((c) => c.gender === g);
  return same.length ? same : fw;
}

// ------------------------------------------------------------------------------------------------
// Sampling
// ------------------------------------------------------------------------------------------------

/**
 * Map game time relative to contact (tRel, seconds) to clip time relative to contact.
 * Without timing: real time. With timing: the window |tRel| <= core (core = fwd, default 0.15 s)
 * plays at real speed so the recorded swing dynamics are kept; the rest of the game's prep
 * (stroke start -> -core) and recovery (+core -> end) is stretched linearly onto the clip's
 * remaining prep / recovery, so the clip's first frame lands on the stroke start, its contact on
 * the game's contact and its last frame on the stroke end. Continuous, monotonic.
 */
export function mocapTime(clip: MocapClip, tRel: number, timing?: MocapStrokeTiming): number {
  const cb = clip.durationBefore;
  const ca = clip.durationAfter;
  if (!timing) return Math.max(-cb, Math.min(ca, tRel));
  const gb = Math.max(1e-3, timing.contact);
  const ga = Math.max(1e-3, timing.duration - timing.contact);
  const core = Math.max(0, Math.min(timing.fwd ?? 0.15, gb, ga, cb, ca));
  if (tRel < -core) {
    if (gb <= core + 1e-6) return -core;
    const u = (tRel + core) / (gb - core); // 0 at -core, -1 at stroke start
    return Math.max(-cb, -core + u * (cb - core));
  }
  if (tRel > core) {
    if (ga <= core + 1e-6) return core;
    const u = (tRel - core) / (ga - core);
    return Math.min(ca, core + u * (ca - core));
  }
  return tRel;
}

/** Catmull-Rom sample of one array at fractional frame f */
function sampleArray(a: number[], f: number): number {
  const n = a.length;
  if (f <= 0) return a[0];
  if (f >= n - 1) return a[n - 1];
  const i = Math.floor(f);
  const t = f - i;
  const p0 = a[Math.max(0, i - 1)];
  const p1 = a[i];
  const p2 = a[i + 1];
  const p3 = a[Math.min(n - 1, i + 2)];
  const t2 = t * t;
  const t3 = t2 * t;
  return 0.5 * (2 * p1 + (-p0 + p2) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 + (-p0 + 3 * p1 - 3 * p2 + p3) * t3);
}

function frameAt(clip: MocapClip, tRel: number, timing?: MocapStrokeTiming): number {
  return clip.contactIndex + mocapTime(clip, tRel, timing) * clip.fps;
}

/**
 * Sample every channel of a clip at game time tRel (seconds relative to contact; negative = before).
 * With `timing`, the clip is time-scaled so its contact lands on the game's contact (see mocapTime).
 */
export function sampleMocap(clip: MocapClip, tRel: number, timing?: MocapStrokeTiming): MocapPose {
  const f = frameAt(clip, tRel, timing);
  const out: MocapPose = {};
  for (const k of Object.keys(clip.channels) as MocapChannel[]) {
    const a = clip.channels[k];
    if (a && a.length) out[k] = sampleArray(a, f);
  }
  return out;
}

/** Pelvis trajectory sample (footwork / split step clips), or null if the clip has none */
export function sampleMocapPelvis(
  clip: MocapClip,
  tRel: number,
  timing?: MocapStrokeTiming
): { x: number; y: number; z: number; yaw: number } | null {
  if (!clip.pelvis) return null;
  const f = frameAt(clip, tRel, timing);
  return {
    x: sampleArray(clip.pelvis.x, f),
    y: sampleArray(clip.pelvis.y, f),
    z: sampleArray(clip.pelvis.z, f),
    yaw: sampleArray(clip.pelvis.yaw, f),
  };
}

/**
 * Blend weight 0..1 for cross-fading procedural -> mocap: ramps up over `fade` seconds after the
 * stroke start and down over `fade` seconds before the stroke end (game clock), 1 in between.
 */
export function mocapBlendWeight(tRel: number, timing?: MocapStrokeTiming, fade = 0.08): number {
  if (!timing || fade <= 0) return 1;
  const sinceStart = tRel + timing.contact;
  const untilEnd = timing.duration - timing.contact - tRel;
  const w = Math.min(1, Math.max(0, sinceStart / fade), Math.max(0, untilEnd / fade));
  return w * w * (3 - 2 * w);
}

function filterPose(p: MocapPose, opts?: MocapOverrideOptions): MocapPose {
  if (opts?.heightScale !== undefined && p.bodyY !== undefined) p.bodyY *= opts.heightScale;
  if (opts?.include) {
    for (const k of Object.keys(p) as MocapChannel[]) if (!opts.include.includes(k)) delete p[k];
  }
  if (opts?.exclude) for (const k of opts.exclude) delete p[k];
  return p;
}

/**
 * The character hook: joint values to override the procedural pose with, or null when M6 is
 * off, the state is not a stroke with a recorded clip, or nothing matches.
 *
 * @param kind    ProceduralCharacter.animState (e.g. 'swing_smash')
 * @param gender  palette.gender ('M' | 'F') or 'm' | 'f'
 * @param tRel    animTimer - strokeContactTime (seconds, 0 = contact)
 * @param timing  game stroke clock; omit to play the clip in real time around contact
 */
export function mocapOverride(
  kind: MocapKind | string,
  gender: MocapGender | 'M' | 'F' | string,
  tRel: number,
  timing?: MocapStrokeTiming,
  opts?: MocapOverrideOptions
): MocapPose | null {
  if (!clips.length || !motionOn('m6')) return null;
  const clip = getMocapStroke(kind, gender, opts);
  if (!clip) return null;
  return filterPose(sampleMocap(clip, tRel, timing), opts);
}

/** Same as mocapOverride plus a cross-fade weight and the chosen clip (for debug HUDs) */
export function mocapOverrideBlend(
  kind: MocapKind | string,
  gender: MocapGender | 'M' | 'F' | string,
  tRel: number,
  timing?: MocapStrokeTiming,
  opts?: MocapOverrideOptions & { fade?: number }
): { pose: MocapPose; weight: number; clip: MocapClip } | null {
  if (!clips.length || !motionOn('m6')) return null;
  const clip = getMocapStroke(kind, gender, opts);
  if (!clip) return null;
  return {
    pose: filterPose(sampleMocap(clip, tRel, timing), opts),
    weight: mocapBlendWeight(tRel, timing, opts?.fade ?? 0.08),
    clip,
  };
}

/** Linear blend helper: target[k] = lerp(target[k], pose[k], w) for every channel in pose */
export function applyMocapPose<T extends Partial<Record<MocapChannel, number>>>(target: T, pose: MocapPose, w = 1): T {
  const t = target as Record<string, number>;
  for (const [k, v] of Object.entries(pose)) {
    if (v === undefined) continue;
    const cur = t[k];
    t[k] = cur === undefined || w >= 1 ? v : cur + (v - cur) * w;
  }
  return target;
}

if (typeof window !== 'undefined') {
  (window as unknown as { __islandMocap: unknown }).__islandMocap = {
    list: () => clips.map((c) => `${c.name}: ${c.kind}${c.shot ? '/' + c.shot : ''}${c.zone ? ' ' + c.zone : ''} ${c.gender} (${c.source.tool}, ${c.source.license})`),
    register: (obj: unknown) => registerMocapClip(obj),
  };
}
