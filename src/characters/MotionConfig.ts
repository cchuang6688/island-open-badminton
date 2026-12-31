/**
 * Motion-model feature switches (motion-model-plan M1-M10).
 *
 * Every new motion feature can be switched off so the previous ("legacy") motion stays available
 * for A/B comparison:
 *
 *   ?motion=legacy          -> all new motion features off (exact pre-M1 behaviour)
 *   ?motion=new             -> all default features on (default)
 *   ?motion=-m3,-m5         -> defaults with the listed features turned off
 *   ?motion=m1,m2           -> ONLY the listed features on
 *   ?mm=1 / ?mm=0           -> motion matching (M8) on / off (off by default: demo database only)
 *   ?motion=r1              -> round-1 behaviour: M defaults on, all round-2 (N1-N4) features off
 *   ?motion=-n2             -> defaults without one round-2 feature (n1 dive, n2 moving contact, n3 match timing, n4 feet)
 *   ?motion=-r3             -> without the r3 running gait (exact pre-r3 run pose)
 *   ?motion=-r3b            -> r3 running gait without its round-2 upper body / stride (exact r3 behaviour)
 *   ?motion=-r3c            -> r3b running gait without the round-3 cadence / stride / pelvis height (exact r3b behaviour)
 *   ?motion=-r3d            -> r3c running gait without the round-4 pattern-step execution (exact r3c behaviour)
 *
 * Priority: URL > localStorage (`island.motion`) > defaults. In the console:
 *   window.__islandMotion.set('legacy') / .set('new') / .toggle('m3') / .flags
 * Hotkey (wired in BadmintonGame): N toggles legacy <-> new.
 */
export interface MotionFlags {
  /** M1: per-joint stroke curves + proximal-to-distal kinetic-chain timing (incl. shoulder internal rotation) */
  m1: boolean;
  /** M2: no low-pass pose smoothing during strokes; inertialized transitions instead */
  m2: boolean;
  /** M3: per-step push-off pelvis model, recovery patterns, lunge details */
  m3: boolean;
  /** M4: skinned arm IK keeps twist (shoulder IR / forearm pronation) + joint limits */
  m4: boolean;
  /** M5: head tracks the shuttle and stabilises at contact */
  m5: boolean;
  /** M6: imported motion-capture clips (if any are bundled) override procedural curves */
  m6: boolean;
  /** M8: motion matching for footwork (lower body) */
  m8: boolean;
  /** M10: round-the-head, grip states, jump-smash landing buffer, contact IK with torso/wrist */
  m10: boolean;
  /** N1 (round 2): dive decided once per incoming shuttle, only when a normal step cannot reach */
  n1: boolean;
  /** N2 (round 2): hit while moving (AI contact timing, lunge braking contact, no post-contact freeze) */
  n2: boolean;
  /** N3 (round 2): match (BWF video) timing priors for lunge / recovery / overhead follow-through */
  n3: boolean;
  /** N4 (round 2): predictive foot re-planting, speed-linked stride, smoothed leg IK targets */
  n4: boolean;
  /**
   * R3 (running gait): continuous gait pose for the 'run' state -- arm swing contralateral to the legs and
   * phased from where the feet really are, trunk lean / brake from acceleration, blended run modes (no
   * branch switches), pelvis height for ~50 deg stance knees, swing-foot toe-off / strike roll
   */
  r3: boolean;
  /**
   * R3b (running gait round 2, only with r3): racket carried in front at chest height with the head up,
   * free arm swinging contralateral with real amplitude and a changing elbow, pelvis / thorax counter-rotation,
   * longer strides when covering distance (push-off knee extension and heel rise of the rear foot, more leg
   * reach before a re-plant), higher heel recovery in the swing
   */
  r3b: boolean;
  /**
   * R3c (running gait round 3, only with r3 + r3b): free running steps on a speed-dependent cadence and step
   * length (~2.7-3.2 steps/s, 1.0-1.5 m between corners; short adjusting steps only at low speed / braking),
   * a higher running pelvis (stance knee ~25 deg at touch-down, ~45-50 deg at mid-stance, lower again before a
   * stroke), rear-leg extension and heel rise counted in the leg reach (push-off instead of a crouch), a short
   * flight phase at speed, and pattern steps taken early by the N4 re-plant keep their planned landing time
   */
  r3c: boolean;
  /**
   * R3d (running gait round 4, only with r3 + r3b + r3c): footwork-pattern steps are executed so the leg can hold
   * them: intermediate plants placed along the planned pelvis path between their landing and their planned lift
   * (inside the touch-down / push-off reach), landings kept inside a knee-bent reach at the predicted pelvis height,
   * the pelvis drops at once instead of the fresh plant slipping and being re-stepped, planned steps keep their
   * own swing time, and the first push after a split step is one long step
   */
  r3d: boolean;
}

export type MotionFlagKey = keyof MotionFlags;

const KEYS: MotionFlagKey[] = ['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm8', 'm10', 'n1', 'n2', 'n3', 'n4', 'r3', 'r3b', 'r3c', 'r3d'];
const STORAGE_KEY = 'island.motion';

const DEFAULTS: MotionFlags = {
  m1: true, m2: true, m3: true, m4: true, m5: true, m6: true, m8: false, m10: true,
  n1: true, n2: true, n3: true, n4: true, r3: true, r3b: true, r3c: true, r3d: true,
};
const LEGACY: MotionFlags = {
  m1: false, m2: false, m3: false, m4: false, m5: false, m6: false, m8: false, m10: false,
  n1: false, n2: false, n3: false, n4: false, r3: false, r3b: false, r3c: false, r3d: false,
};
/** Round-1 (motion-m1-m10 + M6 timing) behaviour: every M default, no N feature. */
const ROUND1: MotionFlags = { ...DEFAULTS, n1: false, n2: false, n3: false, n4: false, r3: false, r3b: false, r3c: false, r3d: false };

const listeners = new Set<(f: MotionFlags) => void>();

function parseSpec(spec: string | null | undefined, base: MotionFlags): MotionFlags | null {
  if (spec == null) return null;
  const s = spec.trim().toLowerCase();
  if (s === '') return null;
  if (s === 'legacy' || s === 'old' || s === 'off') return { ...LEGACY };
  if (s === 'new' || s === 'on' || s === 'default') return { ...DEFAULTS };
  if (s === 'r1' || s === 'round1') return { ...ROUND1 };
  const parts = s.split(',').map((x) => x.trim()).filter(Boolean);
  const onlyMode = parts.some((p) => !p.startsWith('-') && !p.startsWith('+'));
  const out: MotionFlags = onlyMode ? { ...LEGACY } : { ...base };
  for (const p of parts) {
    const neg = p.startsWith('-');
    const k = p.replace(/^[-+]/, '') as MotionFlagKey;
    if (KEYS.includes(k)) out[k] = !neg;
  }
  return out;
}

function readInitial(): MotionFlags {
  let flags: MotionFlags = { ...DEFAULTS };
  try {
    if (typeof window !== 'undefined') {
      const stored = window.localStorage?.getItem(STORAGE_KEY);
      const fromStore = parseSpec(stored, DEFAULTS);
      if (fromStore) flags = fromStore;
      const q = new URLSearchParams(window.location.search);
      const fromUrl = parseSpec(q.get('motion'), DEFAULTS);
      if (fromUrl) flags = fromUrl;
      const mm = q.get('mm');
      if (mm != null) flags.m8 = mm !== '0' && mm !== 'false';
    }
  } catch {
    // storage may be unavailable
  }
  return flags;
}

const current: MotionFlags = readInitial();

export function getMotionFlags(): Readonly<MotionFlags> {
  return current;
}

/** True when the feature is on. Cheap enough to call every frame. */
export function motionOn(k: MotionFlagKey): boolean {
  return current[k];
}

export function isLegacyMotion(): boolean {
  return KEYS.every((k) => !current[k]);
}

function serialize(f: MotionFlags): string {
  return KEYS.filter((k) => f[k]).join(',') || 'legacy';
}

export function setMotionFlags(spec: string | Partial<MotionFlags>, persist = true): void {
  const next = typeof spec === 'string' ? parseSpec(spec, current) ?? current : { ...current, ...spec };
  for (const k of KEYS) current[k] = Boolean(next[k]);
  if (persist) {
    try {
      window.localStorage?.setItem(STORAGE_KEY, serialize(current));
    } catch {
      // ignore
    }
  }
  listeners.forEach((fn) => fn(current));
}

/** Hotkey helper: legacy <-> new defaults */
export function toggleLegacyMotion(): boolean {
  setMotionFlags(isLegacyMotion() ? 'new' : 'legacy');
  return !isLegacyMotion();
}

export function onMotionFlagsChange(fn: (f: MotionFlags) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

if (typeof window !== 'undefined') {
  (window as unknown as { __islandMotion: unknown }).__islandMotion = {
    get flags() {
      return { ...current };
    },
    set: (s: string) => setMotionFlags(s),
    toggle: (k: MotionFlagKey) => setMotionFlags({ [k]: !current[k] } as Partial<MotionFlags>),
  };
}
