/**
 * Motion-matching database sources (motion-model-plan M8). Pure TypeScript, no three.js.
 *
 * 1. Bundled databases: every src/characters/mm/*.json in the "island-mm-v1" packed format.
 *    The one shipped now, `demo-footwork-db.json`, is a DEMO database generated offline by
 *    tools/motion/build-mm-db.mjs from the game's own procedural footwork (M3 patterns, recovery
 *    patterns and free running driven through ProceduralCharacter in Node). It is NOT motion
 *    capture: it only proves the pipeline and keeps the run pose close to the procedural one.
 * 2. Real footwork capture: every island-mocap-v1 clip with kind 'footwork' registered in
 *    MocapLibrary (src/characters/mocap/*.json, produced by `tools/mocap/convert.mjs --kind footwork`,
 *    see docs/MOCAP_RECORDING.md). Those clips carry the lower-body channels and a pelvis track but
 *    no foot positions, so the feet are reconstructed with the rig's leg forward kinematics.
 *
 * `?mmdb=demo` uses only the bundled database, `?mmdb=mocap` only mocap footwork clips (falls back
 * to the demo database when there are none); default: both.
 */
import { getMocapFootwork, MocapClip } from './MocapLibrary';
import {
  buildMotionDatabase,
  MMChannel,
  MM_NF,
  searchDatabase,
  MMDatabase,
  MMPackedDb,
  MMSourceClip,
  MM_CHANNELS,
  MM_FORMAT,
  unpackSourceClips,
} from './MotionMatching';

/** Rig neutral lower-body pose (ProceduralCharacter createNeutralPose at unit scale) */
const NEUTRAL: Record<MMChannel, number> = {
  lHipX: -0.58,
  lHipZ: 0.24,
  lKneeX: 1.02,
  lAnkleX: -0.44,
  lAnkleZ: -0.14,
  rHipX: -0.44,
  rHipZ: -0.24,
  rKneeX: 0.9,
  rAnkleX: -0.42,
  rAnkleZ: 0.14,
  bodyY: 0.72,
  bodyPitch: 0.24,
  bodyRoll: 0,
};

const packed: { id: string; db: MMPackedDb }[] = [];

(() => {
  let mods: Record<string, unknown> = {};
  try {
    // @ts-ignore -- vite/client types are not part of this tsconfig; throws outside Vite
    mods = import.meta.glob('./mm/*.json', { eager: true, import: 'default' }) as Record<string, unknown>;
  } catch {
    mods = {};
  }
  for (const [p, mod] of Object.entries(mods ?? {})) {
    const db = mod as MMPackedDb;
    if (db && db.format === MM_FORMAT) packed.push({ id: p.replace(/^.*\//, '').replace(/\.json$/, ''), db });
  }
})();

/** Register a packed database at runtime (tools / tests; bundled ones are picked up automatically) */
export function registerPackedMotionDb(db: MMPackedDb, id = '(runtime)'): void {
  if (db?.format !== MM_FORMAT) throw new Error(`not an ${MM_FORMAT} database`);
  packed.push({ id, db });
  cached = null;
}

export function listPackedMotionDbs(): { id: string; note: string; clips: number; frames: number; fps: number }[] {
  return packed.map((p) => ({
    id: p.id,
    note: p.db.note,
    clips: p.db.clips.length,
    frames: p.db.clips.reduce((a, c) => a + c.frames, 0),
    fps: p.db.fps,
  }));
}

// ------------------------------------------------------------------------------------------------
// Mocap footwork clips -> source clips (feet by forward kinematics of the rig's legs)
// ------------------------------------------------------------------------------------------------

type V3 = [number, number, number];

/** three.js Euler 'XYZ': v' = Rx * Ry * Rz * v */
function rotXYZ(v: V3, x: number, y: number, z: number): V3 {
  let [a, b, c] = v;
  // Rz
  let cz = Math.cos(z);
  let sz = Math.sin(z);
  [a, b] = [a * cz - b * sz, a * sz + b * cz];
  // Ry
  const cy = Math.cos(y);
  const sy = Math.sin(y);
  [a, c] = [a * cy + c * sy, -a * sy + c * cy];
  // Rx
  cz = Math.cos(x);
  sz = Math.sin(x);
  [b, c] = [b * cz - c * sz, b * sz + c * cz];
  return [a, b, c];
}

const HIP_X = 0.094;
const HIP_Y = -0.04;
const BONE = 0.41;
const SOLE_FWD = 0.055;

/**
 * Sole position (unit character scale) in the character root frame (x = left, z = forward) from
 * the rig's leg chain: bodyPivot (pitch, yaw, roll) -> hip (x, 0, z) -> knee (x) -> ankle.
 */
export function legForwardKinematics(
  left: boolean,
  hipX: number,
  hipZ: number,
  kneeX: number,
  bodyPitch: number,
  bodyYaw: number,
  bodyRoll: number
): { x: number; z: number } {
  // knee frame: ankle at (0, -L, 0)
  let p: V3 = rotXYZ([0, -BONE, 0], kneeX, 0, 0);
  p = [p[0], p[1] - BONE, p[2]];
  p = rotXYZ(p, hipX, 0, hipZ);
  p = [p[0] + (left ? HIP_X : -HIP_X), p[1] + HIP_Y, p[2]];
  p = rotXYZ(p, bodyPitch, bodyYaw, bodyRoll);
  // the sole marker sits ~5.5 cm ahead of the ankle; the (unknown) ankle angle is ignored
  return { x: p[0], z: p[2] + SOLE_FWD };
}

export function mocapFootworkToSource(c: MocapClip): MMSourceClip | null {
  if (!c.pelvis) return null;
  const n = c.pelvis.x.length;
  if (n < 4) return null;
  const ch = (k: MMChannel): number[] => {
    const a = c.channels[k];
    return a && a.length === n ? a : new Array(n).fill(NEUTRAL[k]);
  };
  const channels = {} as Record<MMChannel, number[]>;
  for (const k of MM_CHANNELS) channels[k] = ch(k);
  // The clip's pelvis.yaw is the measured pelvis heading (convert.mjs also writes it as bodyYaw
  // relative to the net). It is used as the facing yaw of the matcher frame, so the legs are put
  // together without bodyYaw (it would be applied twice). The game's own facing rule turns the
  // root and adds bodyYaw on top; the difference is accepted for matching.
  const lfx = new Float64Array(n);
  const lfz = new Float64Array(n);
  const rfx = new Float64Array(n);
  const rfz = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const yaw = c.pelvis.yaw[i];
    const cs = Math.cos(yaw);
    const sn = Math.sin(yaw);
    for (const left of [true, false]) {
      const f = legForwardKinematics(
        left,
        left ? channels.lHipX[i] : channels.rHipX[i],
        left ? channels.lHipZ[i] : channels.rHipZ[i],
        left ? channels.lKneeX[i] : channels.rKneeX[i],
        channels.bodyPitch[i],
        0,
        channels.bodyRoll[i]
      );
      // root-local (x left, z fwd) -> clip frame: world = R(yaw) * local (inverse of toLocal)
      const wx = f.x * cs + f.z * sn;
      const wz = -f.x * sn + f.z * cs;
      if (left) {
        lfx[i] = c.pelvis.x[i] + wx;
        lfz[i] = c.pelvis.z[i] + wz;
      } else {
        rfx[i] = c.pelvis.x[i] + wx;
        rfz[i] = c.pelvis.z[i] + wz;
      }
    }
  }
  return {
    name: `mocap:${c.name ?? c.zone ?? 'footwork'}`,
    fps: c.fps,
    px: c.pelvis.x,
    pz: c.pelvis.z,
    yaw: c.pelvis.yaw,
    lfx,
    lfz,
    rfx,
    rfz,
    channels,
    heightScale: 1,
    source: 'mocap',
    tags: [c.zone ?? '', c.phase ?? '', c.gender].filter(Boolean),
  };
}

// ------------------------------------------------------------------------------------------------
// The database the game uses
// ------------------------------------------------------------------------------------------------

let cached: MMDatabase | null = null;
let cachedKey = '';

function dbMode(): 'all' | 'demo' | 'mocap' {
  try {
    if (typeof window !== 'undefined') {
      const v = new URLSearchParams(window.location.search).get('mmdb');
      if (v === 'demo' || v === 'mocap') return v;
    }
  } catch {
    // ignore
  }
  return 'all';
}

/** Source clips for the game database (demo + mocap footwork, per ?mmdb) */
export function collectMotionSources(mode = dbMode()): MMSourceClip[] {
  const mocap = getMocapFootwork()
    .map(mocapFootworkToSource)
    .filter((c): c is MMSourceClip => c !== null);
  const demo = packed.flatMap((p) => unpackSourceClips(p.db));
  if (mode === 'mocap' && mocap.length) return mocap;
  if (mode === 'demo') return demo;
  return [...demo, ...mocap];
}

/** Lazily built game database (null when there is no data at all) */
export function getMotionDatabase(): MMDatabase | null {
  const mode = dbMode();
  const key = `${mode}:${packed.length}:${getMocapFootwork().length}`;
  if (cached && cachedKey === key) return cached;
  const src = collectMotionSources(mode);
  cached = src.length ? buildMotionDatabase(src) : null;
  cachedKey = key;
  if (cached) {
    // warm the search up once (JIT), so the first in-game queries are not the slowest
    const q = new Float32Array(MM_NF);
    for (let i = 0; i < 64; i++) {
      const f = (i * 97) % cached.n;
      for (let d = 0; d < MM_NF; d++) q[d] = cached.feat[f * MM_NF + d] + ((i % 5) - 2) * 0.2;
      searchDatabase(cached, q);
    }
  }
  return cached;
}
