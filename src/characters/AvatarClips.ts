import * as THREE from 'three';

/**
 * Authored AnimationClips for the skinned avatar's additive layer.
 *
 * Every clip is 1 s long and is sampled at the STROKE PHASE, not at wall-clock time:
 *   u = 0    stroke starts (coil begins)
 *   u = 0.5  racket meets the shuttle (contact frame of ProceduralCharacter's STROKE_TIMING)
 *   u = 1    recovered
 * so the clips stay locked to the contact whatever lead time the AI / auto-timing scheduled.
 * Locomotion clips (run / idle) are sampled at the procedural stride / breath cycle phase.
 *
 * Values are Euler deltas (radians, XYZ) composed on top of the retargeted procedural pose.
 * They animate the bones the primitive rig never had: spine/chest split, neck, clavicles and the
 * non-racket arm. The racket arm is re-solved by IK afterwards, so its deltas are only cosmetic.
 * Conventions (character space): +Z forward, +X = character left; +X rotation = flex forward,
 * +Y rotation = turn toward the left (brings the racket shoulder forward), -Z roll on the chest
 * raises the racket (right) shoulder. Left clavicle +Z / right clavicle -Z = shrug up.
 */

export const LAYER_BONES = [
  'spine',
  'chest',
  'neck',
  'head',
  'clavL',
  'clavR',
  'upperL',
  'foreL',
  'handL',
  'upperR',
  'foreR',
] as const;
export type LayerBone = (typeof LAYER_BONES)[number];

export type AvatarClipKey =
  | 'clear'
  | 'drop'
  | 'smash'
  | 'jumpSmash'
  | 'drive'
  | 'backhand'
  | 'net'
  | 'lift'
  | 'serve'
  | 'dive'
  | 'celebrate'
  | 'dejected'
  | 'prepOverhead'
  | 'prepBackhand'
  | 'prepLunge'
  | 'split'
  | 'run'
  | 'idle';

type E3 = [number, number, number];
interface Key {
  u: number;
  b: Partial<Record<LayerBone, E3>>;
}

const OVERHEAD: Key[] = [
  { u: 0, b: {} },
  {
    u: 0.22,
    b: {
      spine: [-0.04, -0.06, 0],
      chest: [-0.12, -0.2, 0.04],
      neck: [-0.1, 0.12, 0],
      clavR: [0, 0.05, -0.08],
      clavL: [0, 0, 0.1],
      upperL: [-0.3, 0, 0.08],
      foreL: [0.15, 0, 0],
    },
  },
  {
    u: 0.4,
    b: {
      spine: [-0.03, -0.04, 0],
      chest: [-0.1, -0.12, -0.04],
      neck: [-0.1, 0.08, 0],
      clavR: [0, 0, -0.15],
      clavL: [0, 0, 0.04],
      upperL: [-0.12, 0, -0.02],
      foreL: [-0.25, 0, 0],
    },
  },
  {
    u: 0.5,
    b: {
      spine: [0, 0.03, -0.03],
      chest: [0, 0.08, -0.1],
      neck: [-0.05, 0, 0],
      clavR: [0, -0.04, -0.18],
      clavL: [0, 0, -0.04],
      upperL: [0.22, 0, -0.16],
      foreL: [-0.45, 0, 0],
    },
  },
  {
    u: 0.64,
    b: {
      spine: [0.05, 0.06, 0],
      chest: [0.14, 0.2, -0.03],
      neck: [0.03, -0.06, 0],
      clavR: [0, -0.08, -0.06],
      clavL: [0, 0, -0.02],
      upperL: [0.28, 0, -0.2],
      foreL: [-0.4, 0, 0],
    },
  },
  {
    u: 0.82,
    b: {
      spine: [0.02, 0.02, 0],
      chest: [0.06, 0.08, 0],
      neck: [0, -0.02, 0],
      clavR: [0, -0.02, 0],
      clavL: [0, 0, 0],
      upperL: [0.1, 0, -0.08],
      foreL: [-0.15, 0, 0],
    },
  },
  { u: 1, b: {} },
];

function scaled(keys: Key[], k: number, followK = k): Key[] {
  return keys.map((key) => {
    const s = key.u > 0.5 ? followK : k;
    const b: Partial<Record<LayerBone, E3>> = {};
    for (const [name, v] of Object.entries(key.b) as Array<[LayerBone, E3]>) b[name] = [v[0] * s, v[1] * s, v[2] * s];
    return { u: key.u, b };
  });
}

function withExtra(keys: Key[], extra: Record<number, Partial<Record<LayerBone, E3>>>): Key[] {
  return keys.map((key) => {
    const add = extra[key.u];
    if (!add) return key;
    const b = { ...key.b };
    for (const [name, v] of Object.entries(add) as Array<[LayerBone, E3]>) {
      const cur = b[name] ?? [0, 0, 0];
      b[name] = [cur[0] + v[0], cur[1] + v[1], cur[2] + v[2]];
    }
    return { u: key.u, b };
  });
}

const CLIP_KEYS: Record<AvatarClipKey, Key[]> = {
  clear: OVERHEAD,
  drop: scaled(OVERHEAD, 0.8, 0.45),
  smash: withExtra(scaled(OVERHEAD, 1.3), { 0.64: { chest: [0.08, 0, 0], neck: [0.06, 0, 0] } }),
  jumpSmash: withExtra(scaled(OVERHEAD, 1.25), {
    0.22: { spine: [-0.08, 0, 0], chest: [-0.06, 0, 0] },
    0.64: { chest: [0.1, 0, 0], neck: [0.06, 0, 0] },
  }),
  drive: [
    { u: 0, b: {} },
    { u: 0.25, b: { spine: [0, -0.05, 0], chest: [0.02, -0.18, 0], neck: [0, 0.1, 0], clavR: [0, 0.08, 0], upperL: [-0.1, 0, 0.18] } },
    { u: 0.5, b: { spine: [0, 0.02, 0], chest: [0.04, 0.06, -0.04], neck: [0, 0, 0], clavR: [0, -0.06, -0.04], upperL: [0.05, 0, 0.1] } },
    { u: 0.7, b: { spine: [0, 0.05, 0], chest: [0.06, 0.18, 0], neck: [0, -0.08, 0], clavR: [0, -0.08, 0], upperL: [0.12, 0, 0.05] } },
    { u: 1, b: {} },
  ],
  backhand: [
    { u: 0, b: {} },
    { u: 0.25, b: { spine: [0, 0.06, 0], chest: [0.04, 0.24, 0.04], neck: [0, -0.18, 0], clavR: [0, -0.12, 0.04], upperL: [0.1, 0, 0.2] } },
    { u: 0.5, b: { spine: [0, 0.02, 0], chest: [0, 0.04, -0.06], neck: [0, -0.06, 0], clavR: [0, -0.04, -0.06], upperL: [0.2, 0, 0.28] } },
    { u: 0.7, b: { spine: [0, -0.04, 0], chest: [-0.04, -0.14, -0.04], neck: [0, 0.04, 0], clavR: [0, 0.04, -0.06], upperL: [0.24, 0, 0.3] } },
    { u: 1, b: {} },
  ],
  net: [
    { u: 0, b: {} },
    { u: 0.25, b: { chest: [0.08, 0, 0], neck: [-0.1, 0, 0], clavR: [0, -0.06, 0], upperL: [0.3, 0, 0.22], foreL: [-0.2, 0, 0] } },
    { u: 0.5, b: { chest: [0.1, 0.03, 0], neck: [-0.12, 0, 0], clavR: [0, -0.06, -0.04], upperL: [0.42, 0, 0.28], foreL: [-0.25, 0, 0] } },
    { u: 0.75, b: { chest: [0.06, 0, 0], neck: [-0.06, 0, 0], upperL: [0.3, 0, 0.2], foreL: [-0.15, 0, 0] } },
    { u: 1, b: {} },
  ],
  lift: [
    { u: 0, b: {} },
    { u: 0.25, b: { spine: [0.04, 0, 0], chest: [0.14, -0.1, 0], neck: [-0.14, 0, 0], upperL: [0.4, 0, 0.25], foreL: [-0.2, 0, 0] } },
    { u: 0.5, b: { spine: [0.03, 0.02, 0], chest: [0.08, 0.06, 0], neck: [-0.1, 0, 0], upperL: [0.48, 0, 0.3], foreL: [-0.2, 0, 0] } },
    { u: 0.72, b: { chest: [-0.04, 0.16, 0], neck: [-0.06, -0.04, 0], upperL: [0.36, 0, 0.25], foreL: [-0.1, 0, 0] } },
    { u: 1, b: {} },
  ],
  serve: [
    { u: 0, b: {} },
    { u: 0.2, b: { chest: [0.04, -0.1, 0], neck: [0.08, 0, 0], upperL: [-0.18, 0, 0.05] } },
    { u: 0.45, b: { chest: [0.04, -0.02, 0], neck: [0.1, 0, 0], upperL: [0.05, 0, 0.05] } },
    { u: 0.7, b: { chest: [0.02, 0.12, 0], neck: [0, -0.04, 0] } },
    { u: 1, b: {} },
  ],
  dive: [
    { u: 0, b: {} },
    { u: 0.1, b: { chest: [-0.08, 0, 0], neck: [-0.12, 0, 0], upperL: [-0.3, 0, 0.1] } },
    { u: 0.4, b: { chest: [-0.16, 0, 0], neck: [-0.22, 0, 0], upperL: [-0.45, 0, 0.15] } },
    { u: 0.75, b: { chest: [-0.1, 0, 0], neck: [-0.18, 0, 0], upperL: [-0.25, 0, 0.1] } },
    { u: 1, b: { chest: [-0.04, 0, 0], neck: [-0.08, 0, 0] } },
  ],
  celebrate: [
    { u: 0, b: {} },
    { u: 0.12, b: { chest: [-0.1, 0, 0], neck: [-0.12, 0, 0], clavL: [0, 0, 0.1], clavR: [0, 0, -0.1], upperL: [-0.25, 0, 0], foreL: [-0.35, 0, 0] } },
    { u: 0.24, b: { chest: [-0.14, 0.05, 0], neck: [-0.14, 0, 0], clavL: [0, 0, 0.12], clavR: [0, 0, -0.12], upperL: [-0.05, 0, 0], foreL: [-0.1, 0, 0] } },
    { u: 0.36, b: { chest: [-0.1, -0.05, 0], neck: [-0.12, 0, 0], clavL: [0, 0, 0.1], clavR: [0, 0, -0.1], upperL: [-0.3, 0, 0], foreL: [-0.45, 0, 0] } },
    { u: 0.5, b: { chest: [-0.14, 0.05, 0], neck: [-0.14, 0, 0], clavL: [0, 0, 0.12], clavR: [0, 0, -0.12], upperL: [-0.05, 0, 0], foreL: [-0.1, 0, 0] } },
    { u: 0.64, b: { chest: [-0.1, -0.05, 0], neck: [-0.12, 0, 0], clavL: [0, 0, 0.1], clavR: [0, 0, -0.1], upperL: [-0.3, 0, 0], foreL: [-0.45, 0, 0] } },
    { u: 0.85, b: { chest: [-0.06, 0, 0], neck: [-0.06, 0, 0], clavL: [0, 0, 0.04], clavR: [0, 0, -0.04], upperL: [-0.1, 0, 0], foreL: [-0.2, 0, 0] } },
    { u: 1, b: { chest: [-0.04, 0, 0], neck: [-0.04, 0, 0] } },
  ],
  dejected: [
    { u: 0, b: {} },
    { u: 0.3, b: { chest: [0.16, 0, 0], neck: [0.22, 0, 0], clavL: [0, 0, -0.1], clavR: [0, 0, 0.1] } },
    { u: 1, b: { chest: [0.18, 0, 0], neck: [0.25, 0, 0], clavL: [0, 0, -0.12], clavR: [0, 0, 0.12] } },
  ],
  prepOverhead: [
    { u: 0, b: { chest: [-0.08, -0.14, 0.03], neck: [-0.1, 0.08, 0], clavR: [0, 0, -0.08], upperL: [-0.2, 0, 0.06] } },
    { u: 0.5, b: { chest: [-0.1, -0.16, 0.03], neck: [-0.11, 0.08, 0], clavR: [0, 0, -0.1], upperL: [-0.24, 0, 0.06] } },
    { u: 1, b: { chest: [-0.08, -0.14, 0.03], neck: [-0.1, 0.08, 0], clavR: [0, 0, -0.08], upperL: [-0.2, 0, 0.06] } },
  ],
  prepBackhand: [
    { u: 0, b: { chest: [0.02, 0.16, 0], neck: [0, -0.1, 0], clavR: [0, -0.08, 0] } },
    { u: 0.5, b: { chest: [0.03, 0.18, 0], neck: [0, -0.11, 0], clavR: [0, -0.09, 0] } },
    { u: 1, b: { chest: [0.02, 0.16, 0], neck: [0, -0.1, 0], clavR: [0, -0.08, 0] } },
  ],
  prepLunge: [
    { u: 0, b: { chest: [0.08, 0, 0], neck: [-0.08, 0, 0], upperL: [0.22, 0, 0.12] } },
    { u: 0.5, b: { chest: [0.09, 0, 0], neck: [-0.09, 0, 0], upperL: [0.25, 0, 0.13] } },
    { u: 1, b: { chest: [0.08, 0, 0], neck: [-0.08, 0, 0], upperL: [0.22, 0, 0.12] } },
  ],
  split: [
    { u: 0, b: {} },
    { u: 0.3, b: { chest: [-0.04, 0, 0], clavL: [0, 0, 0.05], clavR: [0, 0, -0.05], upperL: [-0.1, 0, 0.1] } },
    { u: 0.6, b: { chest: [0.04, 0, 0], clavL: [0, 0, -0.02], clavR: [0, 0, 0.02] } },
    { u: 1, b: {} },
  ],
  run: [
    { u: 0, b: { chest: [0, 0.06, 0], neck: [0, -0.04, 0], clavL: [0, 0, 0.03], clavR: [0, 0, -0.03] } },
    { u: 0.25, b: { chest: [0.02, 0, 0], neck: [-0.02, 0, 0], clavL: [0, 0, -0.02], clavR: [0, 0, 0.02] } },
    { u: 0.5, b: { chest: [0, -0.06, 0], neck: [0, 0.04, 0], clavL: [0, 0, 0.03], clavR: [0, 0, -0.03] } },
    { u: 0.75, b: { chest: [0.02, 0, 0], neck: [-0.02, 0, 0], clavL: [0, 0, -0.02], clavR: [0, 0, 0.02] } },
    { u: 1, b: { chest: [0, 0.06, 0], neck: [0, -0.04, 0], clavL: [0, 0, 0.03], clavR: [0, 0, -0.03] } },
  ],
  idle: [
    { u: 0, b: { chest: [0, 0, 0] } },
    { u: 0.25, b: { chest: [-0.025, 0, 0], clavL: [0, 0, 0.03], clavR: [0, 0, -0.03] } },
    { u: 0.5, b: { chest: [0, 0, 0] } },
    { u: 0.75, b: { chest: [0.012, 0, 0], clavL: [0, 0, -0.01], clavR: [0, 0, 0.01] } },
    { u: 1, b: { chest: [0, 0, 0] } },
  ],
};

const SAMPLES = 40;

function catmull(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const t2 = t * t;
  const t3 = t2 * t;
  return 0.5 * (2 * p1 + (-p0 + p2) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 + (-p0 + 3 * p1 - 3 * p2 + p3) * t3);
}

/** Per-bone key list (zero-padded at u = 0 / 1) sampled densely with Catmull-Rom into a quaternion track */
function buildTrack(keys: Key[], bone: LayerBone): THREE.QuaternionKeyframeTrack | null {
  const pts: Array<{ u: number; v: E3 }> = [];
  for (const k of keys) {
    const v = k.b[bone];
    if (v) pts.push({ u: k.u, v });
  }
  if (pts.length === 0) return null;
  // Bones absent at a key are free there; anchor the ends at rest unless the clip keys them
  if (pts[0].u > 0) pts.unshift({ u: 0, v: [0, 0, 0] });
  if (pts[pts.length - 1].u < 1) pts.push({ u: 1, v: [0, 0, 0] });
  const times: number[] = [];
  const values: number[] = [];
  const e = new THREE.Euler();
  const q = new THREE.Quaternion();
  for (let s = 0; s <= SAMPLES; s++) {
    const u = s / SAMPLES;
    let i = 0;
    while (i < pts.length - 2 && pts[i + 1].u < u) i++;
    const a = pts[i];
    const b = pts[i + 1];
    const p0 = pts[Math.max(0, i - 1)];
    const p3 = pts[Math.min(pts.length - 1, i + 2)];
    const t = b.u > a.u ? (u - a.u) / (b.u - a.u) : 0;
    const v: E3 = [0, 0, 0];
    for (let c = 0; c < 3; c++) v[c] = catmull(p0.v[c], a.v[c], b.v[c], p3.v[c], THREE.MathUtils.clamp(t, 0, 1));
    e.set(v[0], v[1], v[2]);
    q.setFromEuler(e);
    times.push(u);
    values.push(q.x, q.y, q.z, q.w);
  }
  return new THREE.QuaternionKeyframeTrack(`${bone}.quaternion`, times, values);
}

let cache: Map<AvatarClipKey, THREE.AnimationClip> | null = null;

export function buildAvatarClips(): Map<AvatarClipKey, THREE.AnimationClip> {
  if (cache) return cache;
  const out = new Map<AvatarClipKey, THREE.AnimationClip>();
  for (const [name, keys] of Object.entries(CLIP_KEYS) as Array<[AvatarClipKey, Key[]]>) {
    const tracks: THREE.KeyframeTrack[] = [];
    for (const bone of LAYER_BONES) {
      const tr = buildTrack(keys, bone);
      if (tr) tracks.push(tr);
    }
    out.set(name, new THREE.AnimationClip(name, 1, tracks));
  }
  cache = out;
  return out;
}
