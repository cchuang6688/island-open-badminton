#!/usr/bin/env node
/**
 * Island Open motion-capture converter (motion-model-plan M6).  Node 22, no dependencies.
 *
 *   node tools/mocap/convert.mjs --in clip.mot --kind swing_smash --side right --contact auto \
 *        --gender m --out src/characters/mocap/smash_cc_01.json [--fps 60] [--filter 8] [--report]
 *
 *   node tools/mocap/convert.mjs --in run.mot --kind footwork --zone FH_NET --phase go_return \
 *        --gender m --heading net:+x --out src/characters/mocap/fw_fhnet_cc_01.json
 *
 *   node tools/mocap/convert.mjs --in take.bvh --kind clear --gender m --report     (BVH input)
 *
 * Input:  OpenSim .mot / .sto joint-angle files (OpenCap, LaiUhlrich2022 / Rajagopal-style
 *         coordinate names, degrees or radians), optional OpenCap .trc marker file (--trc) for
 *         contact detection from peak wrist speed, or a .bvh file (generic humanoid joint names).
 * Output: a compact "island-mocap-v1" JSON clip whose channels are the game's JointPose channels
 *         (ProceduralCharacter.ts), in radians (bodyY in metres at unit character scale), sampled
 *         at --fps with the contact frame exactly on `contactIndex`.
 *
 * Pipeline: parse -> (mirror if --side left) -> map to game joint frames (rotation matrices,
 * Euler decomposition with frame-to-frame continuity) -> zero-phase Butterworth low-pass at the
 * native rate -> contact detection -> anchoring of channels whose anatomical zero differs from the
 * game's zero -> resample around contact -> JSON.   --report prints per-channel peak angular
 * velocity and its time relative to contact (motion-model-plan section 8).
 *
 * Run with --help for every option.  See docs/MOCAP_RECORDING.md for the recording guide.
 */
import fs from 'node:fs';
import path from 'node:path';

const FORMAT = 'island-mocap-v1';
const MAPPING_VERSION = 'island-mocap-map-1';

// ------------------------------------------------------------------------------------------------
// Game constants (copied from src/characters/ProceduralCharacter.ts - keep in sync)
// ------------------------------------------------------------------------------------------------

/** createNeutralPose(1) */
const NEUTRAL = {
  bodyY: 0.72, bodyPitch: 0.24, bodyRoll: 0, bodyYaw: 0,
  torsoPitch: 0.14, torsoYaw: -0.14, torsoRoll: 0,
  headPitch: -0.26, headYaw: 0.12,
  lShX: -0.54, lShY: 0, lShZ: 0.42, lElX: -0.96,
  rShX: -0.58, rShY: 0, rShZ: -0.28, rElX: -1.04, rElY: 0.18,
  rWristX: 0.14, rWristY: 0, rWristZ: 0.12,
  lHipX: -0.58, lHipZ: 0.24, lKneeX: 1.02, lAnkleX: -0.44, lAnkleZ: -0.14,
  rHipX: -0.44, rHipZ: -0.24, rKneeX: 0.9, rAnkleX: -0.42, rAnkleZ: 0.14,
  // internal only (the game's non-racket arm has no forearm twist / wrist); needed for mirroring
  lElY: -0.18, lWristX: 0.14, lWristY: 0, lWristZ: -0.12,
};
const GAME_CHANNELS = [
  'bodyY', 'bodyPitch', 'bodyRoll', 'bodyYaw', 'torsoPitch', 'torsoYaw', 'torsoRoll', 'headPitch', 'headYaw',
  'lShX', 'lShY', 'lShZ', 'lElX', 'rShX', 'rShY', 'rShZ', 'rElX', 'rElY', 'rWristX', 'rWristY', 'rWristZ',
  'lHipX', 'lHipZ', 'lKneeX', 'lAnkleX', 'lAnkleZ', 'rHipX', 'rHipZ', 'rKneeX', 'rAnkleX', 'rAnkleZ',
];

/** STROKE_TIMING (contact-aligned strokes): seconds from stroke start */
const STROKE_TIMING = {
  swing_overhead: { duration: 0.76, contact: 0.46, fwd: 0.18 },
  swing_smash: { duration: 0.76, contact: 0.46, fwd: 0.17 },
  jump_smash: { duration: 0.96, contact: 0.44, fwd: 0.17 },
  swing_forehand: { duration: 0.54, contact: 0.25, fwd: 0.12 },
  swing_backhand: { duration: 0.54, contact: 0.25, fwd: 0.12 },
  swing_net_touch: { duration: 0.62, contact: 0.3, fwd: 0.09 },
  swing_underhand_lunge: { duration: 0.66, contact: 0.3, fwd: 0.12 },
  swing_serve: { duration: 0.54, contact: 0.3, fwd: 0.14 },
};

/** Unit-scale pelvis-pivot height of the game rig standing straight (hip 0.04 + 0.41 + 0.41 + sole 0.056) */
const GAME_STANDING_PELVIS = 0.916;

/** --kind values: canonical AnimState stroke names plus friendly aliases -> {kind, shot} */
const KIND_ALIASES = {
  swing_overhead: { kind: 'swing_overhead' },
  clear: { kind: 'swing_overhead', shot: 'clear' },
  drop: { kind: 'swing_overhead', shot: 'drop' },
  swing_smash: { kind: 'swing_smash', shot: 'smash' },
  smash: { kind: 'swing_smash', shot: 'smash' },
  jump_smash: { kind: 'jump_smash', shot: 'smash' },
  swing_forehand: { kind: 'swing_forehand' },
  drive: { kind: 'swing_forehand', shot: 'drive' },
  forehand: { kind: 'swing_forehand' },
  swing_backhand: { kind: 'swing_backhand' },
  backhand: { kind: 'swing_backhand' },
  swing_net_touch: { kind: 'swing_net_touch', shot: 'net' },
  net: { kind: 'swing_net_touch', shot: 'net' },
  swing_underhand_lunge: { kind: 'swing_underhand_lunge', shot: 'lift' },
  lift: { kind: 'swing_underhand_lunge', shot: 'lift' },
  swing_serve: { kind: 'swing_serve', shot: 'serve' },
  serve: { kind: 'swing_serve', shot: 'serve' },
  split_step: { kind: 'split_step' },
  split: { kind: 'split_step' },
  footwork: { kind: 'footwork' },
};
const ZONES = ['FH_NET', 'BH_NET', 'FH_REAR', 'BH_REAR', 'FH_SIDE', 'BH_SIDE', 'CENTER'];
const SHOTS = ['serve', 'clear', 'drop', 'smash', 'drive', 'net', 'lift'];

const DEFAULT_ANCHOR = ['bodyY', 'rElY', 'rWristX', 'rWristY', 'rWristZ'];

// ------------------------------------------------------------------------------------------------
// CLI
// ------------------------------------------------------------------------------------------------

const HELP = `Usage: node tools/mocap/convert.mjs --in <file.mot|.sto|.bvh> --kind <kind> --gender m|f [options]

Required
  --in <file>            OpenSim .mot/.sto (OpenCap) or .bvh
  --kind <kind>          ${Object.keys(KIND_ALIASES).join(', ')}
  --gender m|f

Common
  --out <file.json>      output clip (omit with --report to only print the report)
  --side right|left      racket hand of the recorded player (left = mirrored to right) [right]
  --contact auto|<s>     contact time in seconds of the input, or auto-detect [auto]
  --trc <file.trc>       OpenCap marker file: auto contact = peak racket-wrist speed
  --shot <shot>          ${SHOTS.join('|')} (set automatically by aliases such as clear/drop)
  --fps <n>              output frame rate [60]
  --filter <Hz>          zero-phase Butterworth low-pass cutoff, 0 = off [8]
  --report               print per-channel peak angular velocity / timing vs contact

Footwork (--kind footwork)
  --zone <zone>          ${ZONES.join('|')}
  --phase go|return|go_return   [go_return]
  (contact auto = frame of maximum reach from the start position)

Timing / frames
  --start <s> --end <s>  crop the input before processing
  --before <s> --after <s>  seconds kept before / after contact [game timing + 0.1 s; footwork: all]
  --contact-shift <s>    add to the detected contact time (e.g. -0.01 when using peak wrist speed)

Mapping
  --heading auto|<deg>|net:+x|net:-x|net:+z|net:-z
                         which way is "facing the net": auto = pelvis yaw at --ref; <deg> = the
                         OpenSim pelvis_rotation value when facing the net; net:<axis> = direction of
                         the net in the lab (OpenCap checkerboard) frame [auto]
  --ref start|<s>        reference ready-stance time used by auto heading and anchoring [start]
  --anchor default|none|all|<ch,ch,...>
                         channels shifted so their value at --ref equals the game's neutral pose
                         [default: ${DEFAULT_ANCHOR.join(',')}]
  --sign <ch=-1,...>     flip game channels after mapping (fix a convention you disagree with)
  --knee-sign auto|1|-1  OpenSim knee_angle sign (auto: flexion assumed to be the dominant sign) [auto]
  --pelvis-height <m>    subject's standing pelvis height (scales bodyY / trajectory) [--height*0.53, m 0.93, f 0.87]
  --height <m>           subject's body height
  --bvh-forward +z|-z|+x|-x  facing axis of the BVH rest pose [+z]
  --bvh-units auto|m|cm|mm|in  [auto]

Provenance (stored in "source")
  --tool <name>          [OpenCap for .mot, BVH otherwise]
  --license <text>       e.g. "self-recorded, owned by the recorder" or "CC BY 4.0 (100STYLE)"
  --recorded-by <name>   --consent <text>   --notes <text>   --name <clip id>
  --precision <n>        decimals in the JSON [4]
`;

function parseArgs(argv) {
  const o = {};
  const bool = new Set(['report', 'help', 'h']);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) throw new Error(`unexpected argument "${a}"`);
    const eq = a.indexOf('=');
    let k = a.slice(2);
    let v;
    if (eq > 0) {
      k = a.slice(2, eq);
      v = a.slice(eq + 1);
    } else if (bool.has(k)) {
      v = true;
    } else {
      v = argv[++i];
      if (v === undefined) throw new Error(`missing value for --${k}`);
    }
    o[k] = v;
  }
  return o;
}

const warnings = [];
function warn(msg) {
  warnings.push(msg);
  console.warn(`warning: ${msg}`);
}

// ------------------------------------------------------------------------------------------------
// Parsers
// ------------------------------------------------------------------------------------------------

/** OpenSim .mot / .sto (version 1 header ... endheader, then a tab/space separated table) */
function readMot(file) {
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  let i = 0;
  let inDegrees = true;
  const header = [];
  const hasEnd = lines.some((l) => l.trim().toLowerCase() === 'endheader');
  if (hasEnd) {
    for (; i < lines.length; i++) {
      const l = lines[i].trim();
      if (l.toLowerCase() === 'endheader') {
        i++;
        break;
      }
      header.push(l);
      const m = /^indegrees\s*=\s*(\w+)/i.exec(l);
      if (m) inDegrees = m[1].toLowerCase() === 'yes';
    }
  }
  while (i < lines.length && lines[i].trim() === '') i++;
  const names = lines[i++].trim().split(/\s+/);
  const rows = [];
  for (; i < lines.length; i++) {
    const l = lines[i].trim();
    if (!l || l.startsWith('#')) continue;
    const v = l.split(/\s+/).map(Number);
    if (v.length !== names.length || v.some((x) => !Number.isFinite(x))) {
      warn(`${path.basename(file)}: skipped malformed row ${i + 1}`);
      continue;
    }
    rows.push(v);
  }
  if (rows.length < 4) throw new Error(`${file}: too few data rows (${rows.length})`);
  const ti = names.findIndex((n) => n.toLowerCase() === 'time');
  if (ti < 0) throw new Error(`${file}: no "time" column`);
  const cols = new Map();
  names.forEach((n, j) => {
    if (j === ti) return;
    cols.set(n, Float64Array.from(rows, (r) => r[j]));
  });
  return { time: Float64Array.from(rows, (r) => r[ti]), cols, inDegrees, header };
}

/** OpenCap / OpenSim .trc marker file -> { time, units, markers: Map<name, {x,y,z}> } */
function readTrc(file) {
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  let units = 'm';
  const keyIdx = lines.findIndex((l) => /^DataRate/i.test(l.trim()));
  if (keyIdx >= 0) {
    const keys = lines[keyIdx].trim().split(/\t|\s+/);
    const vals = lines[keyIdx + 1].trim().split(/\t|\s+/);
    const u = keys.findIndex((k) => /^Units$/i.test(k));
    if (u >= 0 && vals[u]) units = vals[u].toLowerCase();
  }
  const hIdx = lines.findIndex((l) => /^Frame#/i.test(l.trim()));
  if (hIdx < 0) throw new Error(`${file}: no "Frame#" header line`);
  const hdr = lines[hIdx].split('\t');
  const markerNames = [];
  for (let j = 2; j < hdr.length; j++) {
    const n = hdr[j].trim();
    if (n) markerNames.push({ name: n, col: j });
  }
  const rows = [];
  for (let i = hIdx + 2; i < lines.length; i++) {
    const l = lines[i].trim();
    if (!l) continue;
    const v = l.split(/\t|\s+/).map(Number);
    if (v.length < 2 || !Number.isFinite(v[1])) continue;
    rows.push(v);
  }
  const k = units === 'mm' ? 0.001 : units === 'cm' ? 0.01 : 1;
  const markers = new Map();
  for (const { name, col } of markerNames) {
    const g = (r, d) => (Number.isFinite(r[col + d]) ? r[col + d] * k : NaN);
    markers.set(name, {
      x: Float64Array.from(rows, (r) => g(r, 0)),
      y: Float64Array.from(rows, (r) => g(r, 1)),
      z: Float64Array.from(rows, (r) => g(r, 2)),
    });
  }
  return { time: Float64Array.from(rows, (r) => r[1]), units, markers };
}

/** BVH -> { joints: [{name, parent, offset, channels, chanStart}], frameTime, frames: number[][] } */
function readBvh(file) {
  const text = fs
    .readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter((l) => !l.trim().startsWith('#'))
    .join('\n');
  const tok = text.split(/\s+/).filter(Boolean);
  let p = 0;
  const joints = [];
  let chanCount = 0;
  const expect = (t) => {
    if (tok[p] !== t) throw new Error(`BVH parse error: expected "${t}" got "${tok[p]}"`);
    p++;
  };
  if (tok[p++] !== 'HIERARCHY') throw new Error('BVH: missing HIERARCHY');
  const parseJoint = (parent) => {
    const type = tok[p++]; // ROOT | JOINT | End
    if (type === 'End') {
      p++; // Site
      expect('{');
      expect('OFFSET');
      const off = [Number(tok[p++]), Number(tok[p++]), Number(tok[p++])];
      expect('}');
      if (parent >= 0 && !joints[parent].endOffset) joints[parent].endOffset = off;
      return;
    }
    const name = tok[p++];
    expect('{');
    expect('OFFSET');
    const offset = [Number(tok[p++]), Number(tok[p++]), Number(tok[p++])];
    let channels = [];
    if (tok[p] === 'CHANNELS') {
      p++;
      const n = Number(tok[p++]);
      channels = tok.slice(p, p + n);
      p += n;
    }
    const idx = joints.length;
    joints.push({ name, parent, offset, channels, chanStart: chanCount, children: [] });
    if (parent >= 0) joints[parent].children.push(idx);
    chanCount += channels.length;
    while (tok[p] === 'JOINT' || tok[p] === 'End') parseJoint(idx);
    expect('}');
  };
  parseJoint(-1);
  expect('MOTION');
  expect('Frames:');
  const nFrames = Number(tok[p++]);
  expect('Frame');
  expect('Time:');
  const frameTime = Number(tok[p++]);
  const frames = [];
  for (let f = 0; f < nFrames; f++) {
    const row = tok.slice(p, p + chanCount).map(Number);
    if (row.length < chanCount) break;
    frames.push(row);
    p += chanCount;
  }
  if (frames.length < 4) throw new Error(`${file}: too few BVH frames`);
  return { joints, frameTime, frames };
}

// ------------------------------------------------------------------------------------------------
// Rotation maths (3x3 row-major arrays)
// ------------------------------------------------------------------------------------------------

const I3 = () => [1, 0, 0, 0, 1, 0, 0, 0, 1];
function rotX(a) {
  const c = Math.cos(a), s = Math.sin(a);
  return [1, 0, 0, 0, c, -s, 0, s, c];
}
function rotY(a) {
  const c = Math.cos(a), s = Math.sin(a);
  return [c, 0, s, 0, 1, 0, -s, 0, c];
}
function rotZ(a) {
  const c = Math.cos(a), s = Math.sin(a);
  return [c, -s, 0, s, c, 0, 0, 0, 1];
}
function mul(a, b) {
  const r = new Array(9);
  for (let i = 0; i < 3; i++)
    for (let j = 0; j < 3; j++) r[i * 3 + j] = a[i * 3] * b[j] + a[i * 3 + 1] * b[3 + j] + a[i * 3 + 2] * b[6 + j];
  return r;
}
const mulN = (...ms) => ms.reduce((acc, m) => mul(acc, m), I3());
const tr = (m) => [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]];
const mv = (m, v) => [
  m[0] * v[0] + m[1] * v[1] + m[2] * v[2],
  m[3] * v[0] + m[4] * v[1] + m[5] * v[2],
  m[6] * v[0] + m[7] * v[1] + m[8] * v[2],
];
const clamp1 = (x) => Math.max(-1, Math.min(1, x));
const DEG = Math.PI / 180;

/** OpenSim ground/body axes (X forward, Y up, Z right) -> game character axes (X left, Y up, Z forward) */
const M_OS = [0, 0, -1, 0, 1, 0, 1, 0, 0];
const osToGame = (R) => mul(mul(M_OS, R), tr(M_OS));

/** Euler 'XYZ' as three.js (R = Rx(x) Ry(y) Rz(z)); returns both solutions */
function eulerXYZ(m) {
  const y = Math.asin(clamp1(m[2]));
  let x, z;
  if (Math.abs(m[2]) < 0.9999999) {
    x = Math.atan2(-m[5], m[8]);
    z = Math.atan2(-m[1], m[0]);
  } else {
    x = Math.atan2(m[7], m[4]);
    z = 0;
  }
  return [
    [x, y, z],
    [x + Math.PI, Math.PI - y, z + Math.PI],
  ];
}
/** Euler 'XZY' as three.js (R = Rx(x) Rz(z) Ry(y)); returns [x, y, z] solutions */
function eulerXZY(m) {
  const z = Math.asin(-clamp1(m[1]));
  let x, y;
  if (Math.abs(m[1]) < 0.9999999) {
    x = Math.atan2(m[7], m[4]);
    y = Math.atan2(m[2], m[0]);
  } else {
    x = Math.atan2(-m[5], m[8]);
    y = 0;
  }
  return [
    [x, y, z],
    [x + Math.PI, y + Math.PI, Math.PI - z],
  ];
}
const wrapNear = (a, ref) => a - 2 * Math.PI * Math.round((a - ref) / (2 * Math.PI));

/** Pick the Euler solution closest to `prev` (continuity through gimbal regions) and unwrap it */
function pickEuler(sols, prev) {
  let best = null;
  let bestD = Infinity;
  for (const s of sols) {
    const u = s.map((a, i) => wrapNear(a, prev[i]));
    const d = u.reduce((acc, a, i) => acc + (a - prev[i]) ** 2, 0);
    if (d < bestD) {
      bestD = d;
      best = u;
    }
  }
  return best;
}

/** Shortest-arc rotation taking unit vector a to unit vector b */
function arc(a, b) {
  const c = a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const ax = [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const s = Math.hypot(...ax);
  if (s < 1e-9) {
    if (c > 0) return I3();
    // 180 deg: rotate about any axis perpendicular to a
    const perp = Math.abs(a[0]) < 0.9 ? [1, 0, 0] : [0, 0, 1];
    const k = [a[1] * perp[2] - a[2] * perp[1], a[2] * perp[0] - a[0] * perp[2], a[0] * perp[1] - a[1] * perp[0]];
    const kn = Math.hypot(...k);
    return axisAngle(k.map((x) => x / kn), Math.PI);
  }
  return axisAngle(ax.map((x) => x / s), Math.atan2(s, c));
}
function axisAngle(k, t) {
  const [x, y, z] = k;
  const c = Math.cos(t), s = Math.sin(t), C = 1 - c;
  return [
    c + x * x * C, x * y * C - z * s, x * z * C + y * s,
    y * x * C + z * s, c + y * y * C, y * z * C - x * s,
    z * x * C - y * s, z * y * C + x * s, c + z * z * C,
  ];
}

// ------------------------------------------------------------------------------------------------
// Channel store helpers
// ------------------------------------------------------------------------------------------------

class Track {
  constructor(n) {
    this.n = n;
    this.ch = {};
  }
  set(name, i, v) {
    (this.ch[name] ??= new Float64Array(this.n).fill(NaN))[i] = v;
  }
}

/** Seed for Euler continuity: game neutral values (so the first frame picks the familiar branch) */
const seed = (...names) => names.map((n) => NEUTRAL[n] ?? 0);

// ------------------------------------------------------------------------------------------------
// OpenSim .mot -> game channels
// ------------------------------------------------------------------------------------------------

/**
 * Mapping (see docs/MOCAP_RECORDING.md and MocapLibrary.ts for the table):
 *  pelvis  R = Ry(-heading) Rz(tilt) Rx(list) Ry(rotation)  -> body  Euler XYZ (pitch, yaw, roll)
 *  lumbar  R = Rz(ext) Rx(bend) Ry(rot)                     -> torso Euler XYZ
 *  hip_r   R = Rz(flex) Rx(add) Ry(rot); hip_l with -add,-rot (OpenSim left axes are mirrored)
 *          -> hip Euler XZY, keep X,Z (the game hip has no Y; dropping the trailing twist keeps
 *             the thigh direction exact)
 *  arm_r   R = Rz(flex) Rx(add) Ry(rot); arm_l with -add,-rot -> shoulder Euler XYZ
 *  knee    kneeX = +knee_angle (flexion; sign auto-checked)
 *  ankle   ankleX = -ankle_angle (dorsiflexion = toe up = negative game X)
 *  subtalar  rAnkleZ = +subtalar_r, lAnkleZ = -subtalar_l (inversion)
 *  elbow   rElX = -elbow_flex_r, lElX = -elbow_flex_l
 *  pro_sup rElY = +pro_sup_r (pronation), lElY = -pro_sup_l           [anchored by default]
 *  wrist   rWristX = -wrist_flex_r, rWristZ = +wrist_dev_r (left: X same, Z negated) [anchored]
 *  head    not mapped (LaiUhlrich2022 has no neck joint) -> the game keeps its procedural head
 */
function motToGame(mot, opts) {
  const n = mot.time.length;
  const k = mot.inDegrees ? DEG : 1;
  const present = new Set();
  const getCol = (name) => {
    const c = mot.cols.get(name);
    if (!c) return null;
    let min = Infinity, max = -Infinity;
    for (const v of c) {
      if (v < min) min = v;
      if (v > max) max = v;
    }
    if (max - min < 1e-9 && !/^pelvis_t/.test(name)) {
      // locked / unused coordinate
      if (Math.abs(max) > 1e-9) opts.lockedNotes.push(`${name} locked at ${max}`);
      else opts.lockedNotes.push(`${name} constant 0 (locked or not tracked)`);
      return null;
    }
    present.add(name);
    return c;
  };
  const rotCol = (name) => {
    const c = getCol(name);
    return c ? Float64Array.from(c, (v) => v * k) : null;
  };
  const transCol = (name) => getCol(name);

  const side = opts.side;
  // Mirror a left-handed recording in OpenSim space: swap _l/_r columns and negate the
  // out-of-sagittal-plane pelvis/lumbar DoFs (S R S with S = diag(1,1,-1) keeps Rz, negates Rx, Ry).
  const col = (base, s) => {
    if (side === 'left') s = s === 'r' ? 'l' : 'r';
    return `${base}_${s}`;
  };
  const neg = side === 'left' ? -1 : 1;

  const tilt = rotCol('pelvis_tilt');
  const list = rotCol('pelvis_list');
  const prot = rotCol('pelvis_rotation');
  const tx = transCol('pelvis_tx');
  const ty = transCol('pelvis_ty');
  const tz = transCol('pelvis_tz');
  const lext = rotCol('lumbar_extension');
  const lbend = rotCol('lumbar_bending');
  const lrot = rotCol('lumbar_rotation');
  const z0 = (c, i) => (c ? c[i] : 0);
  const zn = (c, i) => (c ? c[i] * neg : 0);

  const tr_ = new Track(n);
  const ref = opts.refIndex(mot.time);

  // heading
  let heading = 0;
  const hd = opts.heading;
  if (hd === 'auto') {
    heading = prot ? avgAround(prot, ref, 3) * neg : 0;
  } else if (/^net:/.test(hd)) {
    // net direction in the lab frame. OpenSim yaw about +Y: +X -> 0, -Z -> +90deg, -X -> 180, +Z -> -90
    let axis = hd.slice(4);
    if (side === 'left' && /z$/.test(axis)) axis = axis.startsWith('+') ? '-z' : '+z';
    heading = { '+x': 0, '-z': Math.PI / 2, '-x': Math.PI, '+z': -Math.PI / 2 }[axis];
    if (heading === undefined) throw new Error(`--heading ${hd}: use net:+x|net:-x|net:+z|net:-z`);
  } else {
    heading = Number(hd) * DEG * neg;
    if (!Number.isFinite(heading)) throw new Error(`--heading ${hd} is not a number`);
  }
  const RH = rotY(-heading);

  // pelvis trajectory in the heading frame (game axes: x = left, z = forward)
  const pel = { x: new Float64Array(n), y: new Float64Array(n), z: new Float64Array(n), yaw: new Float64Array(n) };
  const ch = Math.cos(heading), sh = Math.sin(heading);
  // forward (lab) = (cos h, 0, -sin h); left (lab) = (-sin h, 0, -cos h)
  for (let i = 0; i < n; i++) {
    const X = z0(tx, i), Z = zn(tz, i);
    pel.z[i] = X * ch - Z * sh;
    pel.x[i] = -X * sh - Z * ch;
    pel.y[i] = z0(ty, i);
  }

  let pPrev = seed('bodyPitch', 'bodyYaw', 'bodyRoll');
  let tPrev = seed('torsoPitch', 'torsoYaw', 'torsoRoll');
  const sh3 = { r: seed('rShX', 'rShY', 'rShZ'), l: seed('lShX', 'lShY', 'lShZ') };
  // XZY solutions are [x, y, z]; the game hip has no Y
  const hip3 = { r: [NEUTRAL.rHipX, 0, NEUTRAL.rHipZ], l: [NEUTRAL.lHipX, 0, NEUTRAL.lHipZ] };

  const limb = {};
  for (const s of ['r', 'l']) {
    limb[s] = {
      hf: rotCol(col('hip_flexion', s)),
      ha: rotCol(col('hip_adduction', s)),
      hr: rotCol(col('hip_rotation', s)),
      kn: rotCol(col('knee_angle', s)),
      an: rotCol(col('ankle_angle', s)),
      st: rotCol(col('subtalar_angle', s)),
      af: rotCol(col('arm_flex', s)),
      aa: rotCol(col('arm_add', s)),
      ar: rotCol(col('arm_rot', s)),
      ef: rotCol(col('elbow_flex', s)),
      ps: rotCol(col('pro_sup', s)),
      wf: rotCol(col('wrist_flex', s)),
      wd: rotCol(col('wrist_dev', s)),
    };
  }
  // knee sign: OpenCap/Rajagopal-style models use + = flexion; gait2392-style models use - = flexion
  const kneeSign = {};
  for (const s of ['r', 'l']) {
    const kn = limb[s].kn;
    if (!kn) continue;
    if (opts.kneeSign === 'auto') {
      const sorted = Float64Array.from(kn).sort();
      const med = sorted[Math.floor(sorted.length / 2)];
      kneeSign[s] = med < 0 ? -1 : 1;
      if (med < 0) warn(`knee_angle_${s} is mostly negative: assuming negative = flexion (gait2392-style)`);
    } else kneeSign[s] = Number(opts.kneeSign);
  }

  for (let i = 0; i < n; i++) {
    if (tilt || list || prot) {
      const R = mulN(RH, rotZ(z0(tilt, i)), rotX(zn(list, i)), rotY(zn(prot, i)));
      const e = pickEuler(eulerXYZ(osToGame(R)), pPrev);
      pPrev = e;
      tr_.set('bodyPitch', i, e[0]);
      tr_.set('bodyYaw', i, e[1]);
      tr_.set('bodyRoll', i, e[2]);
      pel.yaw[i] = e[1];
    }
    if (ty) tr_.set('bodyY', i, ty[i] * opts.scale);
    if (lext || lbend || lrot) {
      const R = mulN(rotZ(z0(lext, i)), rotX(zn(lbend, i)), rotY(zn(lrot, i)));
      const e = pickEuler(eulerXYZ(osToGame(R)), tPrev);
      tPrev = e;
      tr_.set('torsoPitch', i, e[0]);
      tr_.set('torsoYaw', i, e[1]);
      tr_.set('torsoRoll', i, e[2]);
    }
    for (const s of ['r', 'l']) {
      const m = limb[s];
      const sg = s === 'r' ? 1 : -1; // OpenSim left adduction / rotation axes are negated
      if (m.hf) {
        const R = mulN(rotZ(m.hf[i]), rotX(sg * z0(m.ha, i)), rotY(sg * z0(m.hr, i)));
        // XZY returns [x, y, z]; continuity on (x, y, z)
        const e = pickEuler(eulerXZY(osToGame(R)), hip3[s]);
        hip3[s] = e;
        tr_.set(`${s}HipX`, i, e[0]);
        tr_.set(`${s}HipZ`, i, e[2]);
      }
      if (m.kn) tr_.set(`${s}KneeX`, i, kneeSign[s] * m.kn[i]);
      if (m.an) tr_.set(`${s}AnkleX`, i, -m.an[i]);
      if (m.st) tr_.set(`${s}AnkleZ`, i, sg * m.st[i]);
      if (m.af) {
        const R = mulN(rotZ(m.af[i]), rotX(sg * z0(m.aa, i)), rotY(sg * z0(m.ar, i)));
        const e = pickEuler(eulerXYZ(osToGame(R)), sh3[s]);
        sh3[s] = e;
        tr_.set(`${s}ShX`, i, e[0]);
        tr_.set(`${s}ShY`, i, e[1]);
        tr_.set(`${s}ShZ`, i, e[2]);
      }
      if (m.ef) tr_.set(`${s}ElX`, i, -m.ef[i]);
      if (m.ps) tr_.set(`${s}ElY`, i, sg * m.ps[i]);
      if (m.wf) tr_.set(`${s}WristX`, i, -m.wf[i]);
      if (m.wd) tr_.set(`${s}WristZ`, i, sg * m.wd[i]);
    }
  }
  for (const s of ['r', 'l']) {
    const m = limb[s];
    if (m.af && !m.ar) warn(`arm_rot for the ${s === 'r' ? 'racket' : 'free'} arm missing: shoulder internal rotation set to 0`);
    if (m.hf && !m.ha) warn(`hip_adduction (${s}) missing: set to 0`);
  }
  if (!tilt && !list && !prot) warn('pelvis rotation columns missing: body orientation not exported');
  if (!ty) warn('pelvis_ty missing: bodyY not exported');
  if (!limb.r.ps) warn('pro_sup (racket arm) missing: rElY not exported');
  if (!limb.r.wf) opts.lockedNotes.push('racket-arm wrist_flex not tracked: rWristX not exported (the game keeps its procedural wrist)');

  // anatomical aux signals for contact detection & report (racket arm after mirroring)
  const R = limb.r;
  const aux = {
    pelvisYaw: pel.yaw,
    trunkYaw: tr_.ch.torsoYaw ? Float64Array.from(pel.yaw, (v, i) => v + tr_.ch.torsoYaw[i]) : null,
    shoulderIR: R.ar,
    elbowFlex: R.ef,
    pronation: R.ps,
    wristFlex: R.wf,
  };
  return {
    time: mot.time,
    track: tr_,
    pelvis: pel,
    aux,
    present: [...present],
    headingDeg: (heading / DEG) * neg,
  };
}

function avgAround(arr, i, half) {
  let s = 0, c = 0;
  for (let j = Math.max(0, i - half); j <= Math.min(arr.length - 1, i + half); j++) {
    if (Number.isFinite(arr[j])) {
      s += arr[j];
      c++;
    }
  }
  return c ? s / c : 0;
}

// ------------------------------------------------------------------------------------------------
// BVH -> game channels
// ------------------------------------------------------------------------------------------------

const BVH_NAMES = {
  hips: [/^(hips|pelvis|root|hip)$/i],
  chest: [/^(spine2|spine3|chest|upperchest|chest2|spine1|spine)$/i],
  head: [/^head$/i],
  neck: [/^neck1?$/i],
  lArm: [/^(left_?arm|l_?upperarm|leftupperarm|l_?shoulder_?joint|lhumerus)$/i],
  lFore: [/^(left_?fore_?arm|l_?forearm|leftlowerarm|lradius|lelbow)$/i],
  lHand: [/^(left_?hand|l_?hand|lwrist|lhand)$/i],
  rArm: [/^(right_?arm|r_?upperarm|rightupperarm|r_?shoulder_?joint|rhumerus)$/i],
  rFore: [/^(right_?fore_?arm|r_?forearm|rightlowerarm|rradius|relbow)$/i],
  rHand: [/^(right_?hand|r_?hand|rwrist|rhand)$/i],
  lUp: [/^(left_?up_?leg|l_?thigh|leftupperleg|lfemur|lhip)$/i],
  lLeg: [/^(left_?leg|l_?shin|l_?calf|leftlowerleg|ltibia|lknee)$/i],
  lFoot: [/^(left_?foot|l_?foot|lfoot|lankle)$/i],
  rUp: [/^(right_?up_?leg|r_?thigh|rightupperleg|rfemur|rhip)$/i],
  rLeg: [/^(right_?leg|r_?shin|r_?calf|rightlowerleg|rtibia|rknee)$/i],
  rFoot: [/^(right_?foot|r_?foot|rfoot|rankle)$/i],
};

function bvhToGame(bvh, opts) {
  const { joints, frames, frameTime } = bvh;
  const n = frames.length;
  const clean = (s) => s.replace(/^.*[:|]/, '').replace(/[\s.]/g, '');
  const find = (key) => {
    for (const re of BVH_NAMES[key]) {
      const i = joints.findIndex((j) => re.test(clean(j.name)));
      if (i >= 0) return i;
    }
    return -1;
  };
  const J = {};
  for (const k of Object.keys(BVH_NAMES)) J[k] = find(k);
  // chest: the spine joint that is the parent of the arms' chain (or of the neck)
  {
    const anchor = J.neck >= 0 ? J.neck : J.rArm;
    if (anchor >= 0) {
      let c = joints[anchor].parent;
      // skip clavicles / shoulders
      while (c >= 0 && /(shoulder|clav|collar)/i.test(joints[c].name)) c = joints[c].parent;
      if (c >= 0 && c !== J.hips) J.chest = c;
    }
  }
  if (J.hips < 0) J.hips = 0;
  const missing = Object.entries(J)
    .filter(([, v]) => v < 0)
    .map(([k]) => k);
  if (missing.length) warn(`BVH joints not found (channels skipped): ${missing.join(', ')}`);

  // Units
  let unitK = 1;
  const u = opts.bvhUnits;
  if (u === 'cm') unitK = 0.01;
  else if (u === 'mm') unitK = 0.001;
  else if (u === 'in') unitK = 0.0254;
  else if (u === 'auto') {
    // leg length from offsets
    const legLen = [J.lLeg, J.lFoot].filter((x) => x >= 0).reduce((a, j) => a + Math.hypot(...joints[j].offset), 0);
    unitK = legLen > 5 ? (legLen > 300 ? 0.001 : 0.01) : 1;
  }

  // BVH axes -> game axes
  const A = {
    '+z': I3(),
    '-z': [-1, 0, 0, 0, 1, 0, 0, 0, -1],
    '+x': [0, 0, -1, 0, 1, 0, 1, 0, 0],
    '-x': [0, 0, 1, 0, 1, 0, -1, 0, 0],
  }[opts.bvhForward];
  if (!A) throw new Error('--bvh-forward must be +z|-z|+x|-x');
  const toGame = (R) => mul(mul(A, R), tr(A));

  // rest-pose correction Q for arm bones (game zero = arm hanging down; BVH rest is often a T-/A-pose)
  const Q = new Array(joints.length).fill(null).map(() => I3());
  const restDir = (j) => {
    const c = joints[j].children[0];
    const off = c !== undefined ? joints[c].offset : joints[j].endOffset;
    if (!off) return null;
    const d = mv(A, off);
    const len = Math.hypot(...d);
    return len > 1e-9 ? d.map((x) => x / len) : null;
  };
  for (const key of ['lArm', 'lFore', 'lHand', 'rArm', 'rFore', 'rHand', 'lUp', 'lLeg', 'rUp', 'rLeg']) {
    const j = J[key];
    if (j < 0) continue;
    const d = restDir(j);
    if (d) Q[j] = arc([0, -1, 0], d);
  }

  const localRot = (j, row) => {
    const jt = joints[j];
    let R = I3();
    jt.channels.forEach((c, ci) => {
      const v = row[jt.chanStart + ci] * DEG;
      if (/^Xrotation$/i.test(c)) R = mul(R, rotX(v));
      else if (/^Yrotation$/i.test(c)) R = mul(R, rotY(v));
      else if (/^Zrotation$/i.test(c)) R = mul(R, rotZ(v));
    });
    return R;
  };
  const rootPos = (row) => {
    const jt = joints[J.hips];
    const p = [...jt.offset];
    jt.channels.forEach((c, ci) => {
      const v = row[jt.chanStart + ci];
      if (/^Xposition$/i.test(c)) p[0] = v;
      else if (/^Yposition$/i.test(c)) p[1] = v;
      else if (/^Zposition$/i.test(c)) p[2] = v;
    });
    return mv(A, p).map((x) => x * unitK);
  };

  const time = Float64Array.from({ length: n }, (_, i) => i * frameTime);
  const ref = opts.refIndex(time);
  const globals = (row) => {
    const G = new Array(joints.length);
    for (let j = 0; j < joints.length; j++) {
      const R = localRot(j, row);
      G[j] = joints[j].parent >= 0 ? mul(G[joints[j].parent], R) : R;
    }
    return G.map(toGame);
  };
  const F = (G, j) => mul(G[j], Q[j]);

  // heading from hips forward at ref (game frame: yaw positive turns +Z toward +X)
  let heading = 0;
  {
    const G = globals(frames[ref]);
    const f = mv(G[J.hips], [0, 0, 1]);
    if (opts.heading === 'auto') heading = Math.atan2(f[0], f[2]);
    else if (/^net:/.test(opts.heading)) warn('--heading net:<axis> is for OpenCap lab frames; for BVH use auto or <deg>');
    else heading = Number(opts.heading) * DEG;
  }
  const RH = rotY(-heading);
  const p0 = rootPos(frames[ref]);

  const tr_ = new Track(n);
  const pel = { x: new Float64Array(n), y: new Float64Array(n), z: new Float64Array(n), yaw: new Float64Array(n) };
  const prev = {};
  for (let i = 0; i < n; i++) {
    const G = globals(frames[i]);
    const Fh = mul(RH, F(G, J.hips));
    const pos = mv(RH, rootPos(frames[i]).map((v, a) => v - p0[a]));
    pel.x[i] = pos[0];
    pel.z[i] = pos[2];
    pel.y[i] = rootPos(frames[i])[1];
    const set3 = (names, R, kind, key) => {
      const sols = kind === 'XZY' ? eulerXZY(R) : eulerXYZ(R);
      const seedNames = kind === 'XZY' ? [names[0], null, names[2]] : names;
      const e = pickEuler(sols, (prev[key] ??= seedNames.map((nm) => (nm ? NEUTRAL[nm] ?? 0 : 0))));
      prev[key] = e;
      // e is [x, y, z] for both orders
      names.forEach((nm, ax) => {
        if (nm) tr_.set(nm, i, e[ax]);
      });
      return e;
    };
    const be = set3(['bodyPitch', 'bodyYaw', 'bodyRoll'], Fh, 'XYZ', 'body');
    pel.yaw[i] = be[1];
    tr_.set('bodyY', i, pel.y[i] * opts.scale);
    const Fc = J.chest >= 0 ? mul(RH, F(G, J.chest)) : Fh;
    if (J.chest >= 0) set3(['torsoPitch', 'torsoYaw', 'torsoRoll'], mul(tr(Fh), Fc), 'XYZ', 'torso');
    const rel = (parentF, j) => mul(tr(parentF), mul(RH, F(G, j)));
    for (const s of ['l', 'r']) {
      const arm = J[`${s}Arm`], fore = J[`${s}Fore`], hand = J[`${s}Hand`];
      const up = J[`${s}Up`], leg = J[`${s}Leg`], foot = J[`${s}Foot`];
      if (arm >= 0) set3([`${s}ShX`, `${s}ShY`, `${s}ShZ`], rel(Fc, arm), 'XYZ', `${s}sh`);
      if (arm >= 0 && fore >= 0) set3([`${s}ElX`, `${s}ElY`, null], rel(mul(RH, F(G, arm)), fore), 'XYZ', `${s}el`);
      if (fore >= 0 && hand >= 0)
        set3([`${s}WristX`, `${s}WristY`, `${s}WristZ`], rel(mul(RH, F(G, fore)), hand), 'XYZ', `${s}wr`);
      if (up >= 0) set3([`${s}HipX`, null, `${s}HipZ`], rel(Fh, up), 'XZY', `${s}hip`);
      if (up >= 0 && leg >= 0) set3([`${s}KneeX`, null, null], rel(mul(RH, F(G, up)), leg), 'XYZ', `${s}kn`);
      if (leg >= 0 && foot >= 0) set3([`${s}AnkleX`, null, `${s}AnkleZ`], rel(mul(RH, F(G, leg)), foot), 'XZY', `${s}an`);
    }
  }
  return {
    time,
    track: tr_,
    pelvis: pel,
    aux: null,
    present: joints.map((j) => j.name),
    headingDeg: heading / DEG,
  };
}

/** Mirror game-space channels (left-handed BVH): swap l/r, negate Y/Z rotations and lateral x */
function mirrorGame(res) {
  const out = {};
  const ch = res.track.ch;
  const swap = (nm) => (nm[0] === 'l' ? 'r' + nm.slice(1) : nm[0] === 'r' ? 'l' + nm.slice(1) : nm);
  for (const [nm, arr] of Object.entries(ch)) {
    const isLimb = /^[lr][A-Z]/.test(nm);
    const target = isLimb ? swap(nm) : nm;
    const flip = /(Yaw|Roll)$/.test(nm) || (isLimb && /[YZ]$/.test(nm)) ? -1 : 1;
    out[target] = Float64Array.from(arr, (v) => v * flip);
  }
  res.track.ch = out;
  res.pelvis.x = Float64Array.from(res.pelvis.x, (v) => -v);
  res.pelvis.yaw = Float64Array.from(res.pelvis.yaw, (v) => -v);
}

/** aux signals from game channels (BVH input) */
function auxFromGame(res) {
  const c = res.track.ch;
  const negA = (a) => (a ? Float64Array.from(a, (v) => -v) : null);
  return {
    pelvisYaw: res.pelvis.yaw,
    trunkYaw: c.torsoYaw ? Float64Array.from(res.pelvis.yaw, (v, i) => v + c.torsoYaw[i]) : null,
    shoulderIR: c.rShY ?? null,
    elbowFlex: negA(c.rElX),
    pronation: c.rElY ?? null,
    wristFlex: negA(c.rWristX),
  };
}

// ------------------------------------------------------------------------------------------------
// Signal processing
// ------------------------------------------------------------------------------------------------

/** Fill NaNs by linear interpolation (edges held) */
function fillGaps(a) {
  const n = a.length;
  const out = Float64Array.from(a);
  let last = -1;
  for (let i = 0; i < n; i++) {
    if (Number.isFinite(out[i])) {
      if (last >= 0 && i - last > 1) for (let j = last + 1; j < i; j++) out[j] = out[last] + ((out[i] - out[last]) * (j - last)) / (i - last);
      else if (last < 0) for (let j = 0; j < i; j++) out[j] = out[i];
      last = i;
    }
  }
  if (last < 0) return null;
  for (let j = last + 1; j < n; j++) out[j] = out[last];
  return out;
}

/** 2nd-order Butterworth low-pass, applied forward and backward (zero phase, 4th order overall) */
function filtfilt(x, fs, fc) {
  const n = x.length;
  if (!(fc > 0) || n < 8) return Float64Array.from(x);
  // two passes lower the -3 dB point: pre-warp so the combined response is -3 dB at fc (Winter)
  const fcAdj = fc / Math.pow(Math.SQRT2 - 1, 0.25);
  const f = Math.min(fcAdj, 0.45 * fs);
  const K = Math.tan((Math.PI * f) / fs);
  const norm = 1 / (1 + Math.SQRT2 * K + K * K);
  const b0 = K * K * norm, b1 = 2 * b0, b2 = b0;
  const a1 = 2 * (K * K - 1) * norm, a2 = (1 - Math.SQRT2 * K + K * K) * norm;
  const pad = Math.min(n - 1, Math.max(6, Math.round((3 * fs) / f)));
  // odd reflection padding
  const ext = new Float64Array(n + 2 * pad);
  for (let i = 0; i < pad; i++) {
    ext[i] = 2 * x[0] - x[pad - i];
    ext[n + pad + i] = 2 * x[n - 1] - x[n - 2 - i];
  }
  ext.set(x, pad);
  const pass = (s) => {
    const y = new Float64Array(s.length);
    let x1 = s[0], x2 = s[0], y1 = s[0], y2 = s[0];
    for (let i = 0; i < s.length; i++) {
      const v = b0 * s[i] + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      x2 = x1;
      x1 = s[i];
      y2 = y1;
      y1 = v;
      y[i] = v;
    }
    return y;
  };
  const y = pass(pass(ext).reverse()).reverse();
  return y.slice(pad, pad + n);
}

function derivative(a, fs) {
  const n = a.length;
  const d = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const i0 = Math.max(0, i - 1), i1 = Math.min(n - 1, i + 1);
    d[i] = ((a[i1] - a[i0]) * fs) / (i1 - i0 || 1);
  }
  return d;
}

/** argmax with parabolic sub-sample refinement -> fractional index */
function peakIndex(a, i0, i1, sign = 1) {
  let best = -1, bv = -Infinity;
  for (let i = Math.max(0, i0); i <= Math.min(a.length - 1, i1); i++) {
    const v = sign * a[i];
    if (v > bv) {
      bv = v;
      best = i;
    }
  }
  if (best <= 0 || best >= a.length - 1) return { idx: best, value: bv * sign };
  const y0 = sign * a[best - 1], y1 = bv, y2 = sign * a[best + 1];
  const den = y0 - 2 * y1 + y2;
  const off = den !== 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (y0 - y2)) / den)) : 0;
  return { idx: best + off, value: sign * (y1 - 0.25 * (y0 - y2) * off) };
}

function interpAt(a, t, time) {
  // time is uniform after resampling of the input to fs; use index arithmetic
  const n = a.length;
  const f = (t - time[0]) / (time[n - 1] - time[0]) * (n - 1);
  if (f <= 0) return a[0];
  if (f >= n - 1) return a[n - 1];
  const i = Math.floor(f);
  return a[i] + (a[i + 1] - a[i]) * (f - i);
}

/** Resample possibly non-uniform input onto a uniform grid at fs */
function uniformize(time, arrays) {
  const n = time.length;
  const dts = [];
  for (let i = 1; i < n; i++) dts.push(time[i] - time[i - 1]);
  dts.sort((a, b) => a - b);
  const dt = dts[Math.floor(dts.length / 2)];
  if (!(dt > 0)) throw new Error('time column is not increasing');
  const fs = 1 / dt;
  const uniform = dts[0] > dt * 0.98 && dts[dts.length - 1] < dt * 1.02;
  if (uniform) return { fs, time, arrays, resampled: false };
  const m = Math.floor((time[n - 1] - time[0]) / dt) + 1;
  const t2 = Float64Array.from({ length: m }, (_, i) => time[0] + i * dt);
  const out = {};
  for (const [k, a] of Object.entries(arrays)) {
    const r = new Float64Array(m);
    let j = 0;
    for (let i = 0; i < m; i++) {
      while (j < n - 2 && time[j + 1] < t2[i]) j++;
      const u = (t2[i] - time[j]) / (time[j + 1] - time[j]);
      r[i] = a[j] + (a[j + 1] - a[j]) * Math.max(0, Math.min(1, u));
    }
    out[k] = r;
  }
  return { fs, time: t2, arrays: out, resampled: true };
}

// ------------------------------------------------------------------------------------------------
// Contact detection
// ------------------------------------------------------------------------------------------------

const BACKHAND_KINDS = new Set(['swing_backhand']);

function detectContactFromAux(aux, fs, kind, n) {
  const sgn = BACKHAND_KINDS.has(kind) ? -1 : 1;
  // forehand-side strokes: elbow extension (-d elbowFlex), pronation (+), shoulder internal rotation (+)
  // backhand: elbow extension, supination, external rotation
  // Weights favour the distal twists: in real strokes shoulder IR peaks ~3 ms and pronation ~17 ms
  // before contact, elbow extension earlier (motion-model-plan 2.2), so an equal-weight sum lands early.
  const parts = [
    [aux.elbowFlex, -1, 0.5],
    [aux.pronation, sgn, 1.0],
    [aux.shoulderIR, sgn, 1.5],
  ].filter(([a]) => a);
  if (!parts.length) return null;
  const score = new Float64Array(n);
  for (const [a, s, w] of parts) {
    const d = derivative(a, fs);
    const sorted = Float64Array.from(d, Math.abs).sort();
    const p95 = sorted[Math.floor(sorted.length * 0.95)] || 1;
    for (let i = 0; i < n; i++) score[i] += (w * Math.max(0, s * d[i])) / p95;
  }
  const edge = Math.round(0.05 * fs);
  const pk = peakIndex(score, edge, n - 1 - edge);
  return { idx: pk.idx, method: `peak of elbow-extension + ${sgn > 0 ? 'pronation + internal-rotation' : 'supination + external-rotation'} velocity (${parts.length} signals)` };
}

function detectContactFromTrc(trc, side, fs, time, fc) {
  const names = [...trc.markers.keys()];
  const want = side === 'left' ? /^(l_?|left_?)/i : /^(r_?|right_?)/i;
  const cand = names.filter((nm) => /wrist|wri|hand|racket|rac/i.test(nm) && want.test(nm.replace(/^.*[:]/, '')));
  // prefer racket > hand > wrist markers
  cand.sort((a, b) => rank(a) - rank(b));
  function rank(nm) {
    return /racket|rac/i.test(nm) ? 0 : /hand/i.test(nm) ? 1 : /lwrist|l_wrist|radial/i.test(nm) ? 2 : 3;
  }
  if (!cand.length) {
    warn(`.trc: no ${side} wrist/hand marker found among ${names.length} markers; falling back to joint angles`);
    return null;
  }
  const mk = trc.markers.get(cand[0]);
  const tt = trc.time;
  const tfs = 1 / ((tt[tt.length - 1] - tt[0]) / (tt.length - 1));
  const xs = filtfilt(fillGaps(mk.x), tfs, fc), ys = filtfilt(fillGaps(mk.y), tfs, fc), zs = filtfilt(fillGaps(mk.z), tfs, fc);
  const vx = derivative(xs, tfs), vy = derivative(ys, tfs), vz = derivative(zs, tfs);
  const sp = Float64Array.from(vx, (v, i) => Math.hypot(v, vy[i], vz[i]));
  const edge = Math.round(0.05 * tfs);
  const pk = peakIndex(sp, edge, sp.length - 1 - edge);
  const tPeak = tt[0] + pk.idx / tfs;
  const idx = (tPeak - time[0]) * fs;
  return { idx, method: `peak speed of marker "${cand[0]}" (${pk.value.toFixed(2)} m/s)`, peakSpeed: pk.value };
}

// ------------------------------------------------------------------------------------------------
// Report
// ------------------------------------------------------------------------------------------------

function report(ctx) {
  const { fs, sig, aux, cIdx, kind, outCh, outFps, pelvis } = ctx;
  const lines = [];
  const ms = (idx) => (((idx - cIdx) / fs) * 1000).toFixed(0).padStart(6);
  lines.push('');
  lines.push(`== island-mocap report: ${ctx.name} (${kind}${ctx.shot ? '/' + ctx.shot : ''}, ${ctx.side}${ctx.side === 'left' ? ' -> mirrored' : ''}) ==`);
  lines.push(`native rate ${fs.toFixed(1)} Hz, filter ${ctx.filter > 0 ? ctx.filter + ' Hz zero-phase Butterworth' : 'off'}, contact at ${ctx.contactTime.toFixed(3)} s (${ctx.contactMethod})`);
  const lo = Math.max(0, Math.round(cIdx - 0.3 * fs)), hi = Math.min(ctx.n - 1, Math.round(cIdx + 0.3 * fs));
  const fwdLo = Math.round(cIdx - 0.1 * fs), fwdHi = Math.round(cIdx + 0.03 * fs);
  const ftLo = Math.round(cIdx + 0.05 * fs);
  const row = (name, a, unit = 'rad/s') => {
    const d = derivative(a, fs);
    const pk = peakIndex(d.map(Math.abs), lo, hi);
    const signAt = d[Math.round(pk.idx)] >= 0 ? '+' : '-';
    const fw = peakIndex(d.map(Math.abs), fwdLo, fwdHi).value;
    const ft = peakIndex(d.map(Math.abs), ftLo, hi).value;
    const flag = unit.startsWith('rad') && ft > fw && fw > 0.5 ? '  <- follow-through faster' : '';
    return `${name.padEnd(12)} ${(signAt + pk.value.toFixed(1)).padStart(8)} ${unit}  at ${ms(pk.idx)} ms   [-100..+30 ms] ${fw.toFixed(1).padStart(6)}   follow-through ${ft.toFixed(1).padStart(6)}${flag}`;
  };
  if (aux && kind !== 'footwork' && kind !== 'split_step') {
    lines.push('');
    lines.push('Anatomical (racket arm; plan section 2.2/8: pelvis -> trunk -> shoulder IR -> pronation -> wrist, IR peak 25-35 rad/s within +-10 ms)');
    const order = [];
    for (const [nm, a, s] of [
      ['pelvisYaw', aux.pelvisYaw, 1],
      ['trunkYaw', aux.trunkYaw, 1],
      ['elbowExt', aux.elbowFlex, -1],
      ['shoulderIR', aux.shoulderIR, 1],
      ['pronation', aux.pronation, 1],
      ['wristFlex', aux.wristFlex, 1],
    ]) {
      if (!a) {
        lines.push(`${nm.padEnd(12)}      n/a (not in input)`);
        continue;
      }
      const aa = s < 0 ? a.map((v) => -v) : a;
      lines.push(row(nm, aa));
      const d = derivative(aa, fs);
      order.push([nm, peakIndex(d.map(Math.abs), lo, hi).idx]);
    }
    const sorted = [...order].sort((a, b) => a[1] - b[1]).map((o) => o[0]);
    lines.push(`peak order: ${sorted.join(' -> ')}`);
  }
  lines.push('');
  lines.push('Game channels (rad/s; peak |omega| within +-300 ms of contact)');
  for (const nm of GAME_CHANNELS) {
    if (!sig[nm]) continue;
    if (nm === 'bodyY') {
      lines.push(row(nm, sig[nm], 'm/s  '));
      continue;
    }
    lines.push(row(nm, sig[nm]));
  }
  // single-frame jumps at output fps
  let worst = { nm: '', v: 0 };
  for (const [nm, arr] of Object.entries(outCh)) {
    if (nm === 'bodyY') continue;
    for (let i = 1; i < arr.length; i++) {
      const v = Math.abs(arr[i] - arr[i - 1]);
      if (v > worst.v) worst = { nm, v, i };
    }
  }
  lines.push('');
  lines.push(`largest single-frame change at ${outFps} fps: ${worst.nm} ${worst.v.toFixed(3)} rad (plan limit 0.15 rad${worst.v > 0.15 ? ' - EXCEEDED: real fast swings may legitimately exceed this at low fps' : ' - ok'})`);
  if (pelvis) {
    const vx = derivative(pelvis.x, fs), vz = derivative(pelvis.z, fs);
    const sp = vx.map((v, i) => Math.hypot(v, vz[i]));
    const spf = filtfilt(sp, fs, Math.min(6, 0.4 * fs));
    const acc = derivative(spf, fs);
    const pkS = peakIndex(spf, 0, sp.length - 1);
    const pkA = peakIndex(acc.map(Math.abs), 0, sp.length - 1);
    const reach = Math.hypot(pelvis.x[Math.round(cIdx)] - pelvis.x[0], pelvis.z[Math.round(cIdx)] - pelvis.z[0]);
    lines.push(
      `pelvis: peak horizontal speed ${pkS.value.toFixed(2)} m/s at ${ms(pkS.idx)} ms, peak |accel| ${pkA.value.toFixed(1)} m/s^2 at ${ms(pkA.idx)} ms, reach at contact ${reach.toFixed(2)} m, vertical range ${(Math.max(...pelvis.y) - Math.min(...pelvis.y)).toFixed(3)} m`
    );
  }
  if (warnings.length) {
    lines.push('');
    lines.push(`${warnings.length} warning(s) - see above`);
  }
  console.log(lines.join('\n'));
}

// ------------------------------------------------------------------------------------------------
// Main
// ------------------------------------------------------------------------------------------------

function main() {
  let a;
  try {
    a = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(String(e.message || e));
    console.error(HELP);
    process.exit(2);
  }
  if (a.help || a.h || !a.in) {
    console.log(HELP);
    process.exit(a.in ? 0 : a.help || a.h ? 0 : 2);
  }
  const kindInfo = KIND_ALIASES[String(a.kind || '').toLowerCase()];
  if (!kindInfo) throw new Error(`--kind must be one of: ${Object.keys(KIND_ALIASES).join(', ')}`);
  const kind = kindInfo.kind;
  const shot = a.shot ?? kindInfo.shot;
  if (shot && !SHOTS.includes(shot)) throw new Error(`--shot must be one of ${SHOTS.join(', ')}`);
  const gender = String(a.gender || '').toLowerCase();
  if (gender !== 'm' && gender !== 'f') throw new Error('--gender m|f is required');
  const side = String(a.side || 'right').toLowerCase();
  if (side !== 'right' && side !== 'left') throw new Error('--side must be right or left');
  const zone = a.zone ? String(a.zone).toUpperCase() : undefined;
  if (kind === 'footwork') {
    if (!zone || !ZONES.includes(zone)) throw new Error(`--kind footwork needs --zone ${ZONES.join('|')}`);
  }
  const phase = a.phase ?? (kind === 'footwork' ? 'go_return' : undefined);
  if (phase && !['go', 'return', 'go_return'].includes(phase)) throw new Error('--phase go|return|go_return');
  const fpsOut = Number(a.fps ?? 60);
  const filterHz = Number(a.filter ?? 8);
  const precision = Number(a.precision ?? 4);
  if (!(fpsOut > 0)) throw new Error('--fps must be > 0');
  if (!(filterHz >= 0)) throw new Error('--filter must be >= 0');
  if (!a.out && !a.report) throw new Error('give --out <file.json> and/or --report');

  const ext = path.extname(a.in).toLowerCase();
  const isBvh = ext === '.bvh';
  const pelvisH = Number(a['pelvis-height'] ?? (a.height ? Number(a.height) * 0.53 : gender === 'm' ? 0.93 : 0.87));
  const scale = GAME_STANDING_PELVIS / pelvisH;
  const lockedNotes = [];
  const refSpec = a.ref ?? 'start';
  const refIndex = (time) => {
    if (refSpec === 'start') return Math.min(time.length - 1, 3);
    const t = Number(refSpec);
    if (!Number.isFinite(t)) throw new Error('--ref start|<seconds>');
    let best = 0;
    for (let i = 0; i < time.length; i++) if (Math.abs(time[i] - t) < Math.abs(time[best] - t)) best = i;
    return best;
  };
  const mapOpts = {
    side,
    heading: a.heading ?? 'auto',
    kneeSign: a['knee-sign'] ?? 'auto',
    scale,
    refIndex,
    lockedNotes,
    bvhForward: a['bvh-forward'] ?? '+z',
    bvhUnits: a['bvh-units'] ?? 'auto',
  };

  // ---- parse + map
  let res;
  let tool = a.tool;
  if (isBvh) {
    const bvh = readBvh(a.in);
    res = bvhToGame(bvh, mapOpts);
    if (side === 'left') mirrorGame(res);
    res.aux = auxFromGame(res);
    tool ??= 'BVH';
  } else {
    const mot = readMot(a.in);
    res = motToGame(mot, mapOpts);
    tool ??= 'OpenCap';
  }

  // ---- crop
  let { time } = res;
  const t0 = a.start !== undefined ? Number(a.start) : -Infinity;
  const t1 = a.end !== undefined ? Number(a.end) : Infinity;
  const keep = [];
  for (let i = 0; i < time.length; i++) if (time[i] >= t0 && time[i] <= t1) keep.push(i);
  if (keep.length < 8) throw new Error('fewer than 8 frames after --start/--end');
  const crop = (arr) => (arr ? Float64Array.from(keep, (i) => arr[i]) : null);

  // ---- gather signals, fill gaps, make uniform, filter
  const raw = {};
  for (const [nm, arr] of Object.entries(res.track.ch)) {
    const f = fillGaps(crop(arr));
    if (f) raw['ch:' + nm] = f;
  }
  for (const k of ['x', 'y', 'z', 'yaw']) raw['pel:' + k] = crop(res.pelvis[k]);
  for (const [k, v] of Object.entries(res.aux || {})) if (v) raw['aux:' + k] = fillGaps(crop(v));
  const uni = uniformize(crop(time), raw);
  const fs = uni.fs;
  time = uni.time;
  const n = time.length;
  if (uni.resampled) warn('input time steps are not uniform: resampled linearly before filtering');
  let fc = filterHz;
  if (fc > 0 && fc > 0.4 * fs) {
    warn(`--filter ${fc} Hz is too close to Nyquist for ${fs.toFixed(1)} Hz input; using ${(0.4 * fs).toFixed(1)} Hz`);
    fc = 0.4 * fs;
  }
  const sig = {}, pel = {}, aux = {};
  for (const [k, v] of Object.entries(uni.arrays)) {
    if (!v) continue;
    const f = filtfilt(v, fs, fc);
    const [grp, nm] = k.split(':');
    (grp === 'ch' ? sig : grp === 'pel' ? pel : aux)[nm] = f;
  }

  // ---- contact
  let cIdx;
  let contactMethod;
  if (a.contact !== undefined && a.contact !== 'auto') {
    const tc = Number(a.contact);
    if (!Number.isFinite(tc)) throw new Error('--contact auto|<seconds>');
    cIdx = (tc - time[0]) * fs;
    contactMethod = 'given';
  } else if (kind === 'footwork') {
    const d = pel.x.map((v, i) => Math.hypot(v - pel.x[0], pel.z[i] - pel.z[0]));
    const pk = peakIndex(d, 0, n - 1);
    cIdx = pk.idx;
    contactMethod = `maximum pelvis reach (${pk.value.toFixed(2)} m from start)`;
  } else if (kind === 'split_step') {
    const pk = peakIndex(pel.y, 0, n - 1, -1);
    cIdx = pk.idx;
    contactMethod = 'lowest pelvis height (landing of the split step)';
  } else {
    let det = null;
    if (a.trc) det = detectContactFromTrc(readTrc(a.trc), side, fs, time, Math.max(fc, 12));
    if (!det) det = detectContactFromAux(aux, fs, kind, n);
    if (!det) throw new Error('cannot auto-detect contact (no arm signals): pass --contact <seconds>');
    cIdx = det.idx;
    contactMethod = det.method;
  }
  if (a['contact-shift'] !== undefined) {
    cIdx += Number(a['contact-shift']) * fs;
    contactMethod += ` shifted ${a['contact-shift']} s`;
  }
  if (!(cIdx >= 0 && cIdx <= n - 1)) throw new Error(`contact time outside the clip (${(time[0] + cIdx / fs).toFixed(3)} s)`);
  const contactTime = time[0] + cIdx / fs;

  // ---- anchoring (channels whose anatomical zero differs from the game's) at the reference frame
  let anchorList;
  const an = a.anchor ?? 'default';
  if (an === 'default') anchorList = DEFAULT_ANCHOR;
  else if (an === 'none') anchorList = [];
  else if (an === 'all') anchorList = GAME_CHANNELS.filter((c) => c !== 'bodyYaw');
  else anchorList = an.split(',').map((s) => s.trim());
  for (const c of anchorList) if (!GAME_CHANNELS.includes(c)) throw new Error(`--anchor: unknown channel ${c}`);
  // sign flips
  const signFlips = {};
  if (a.sign) {
    for (const part of String(a.sign).split(',')) {
      const [c, v] = part.split('=');
      if (!GAME_CHANNELS.includes(c) || !['1', '-1'].includes(v)) throw new Error(`--sign ${part}: use <channel>=-1`);
      signFlips[c] = Number(v);
    }
  }
  for (const [c, s] of Object.entries(signFlips)) if (sig[c]) sig[c] = sig[c].map((v) => v * s);
  const refI = Math.max(0, Math.min(n - 1, refIndex(time)));
  const anchored = [];
  for (const c of anchorList) {
    if (!sig[c]) continue;
    const off = NEUTRAL[c] - avgAround(sig[c], refI, 2);
    sig[c] = sig[c].map((v) => v + off);
    anchored.push(c);
  }

  // ---- output window
  const timing = STROKE_TIMING[kind];
  let before, after;
  if (kind === 'footwork') {
    before = a.before !== undefined ? Number(a.before) : cIdx / fs;
    after = a.after !== undefined ? Number(a.after) : (n - 1 - cIdx) / fs;
  } else {
    before = a.before !== undefined ? Number(a.before) : timing ? timing.contact + 0.1 : 0.4;
    after = a.after !== undefined ? Number(a.after) : timing ? timing.duration - timing.contact + 0.1 : 0.4;
  }
  const availBefore = cIdx / fs, availAfter = (n - 1 - cIdx) / fs;
  if (before > availBefore + 1e-6) {
    if (a.before !== undefined || kind !== 'footwork') warn(`only ${availBefore.toFixed(2)} s available before contact (wanted ${before.toFixed(2)} s)`);
    before = availBefore;
  }
  if (after > availAfter + 1e-6) {
    if (a.after !== undefined || kind !== 'footwork') warn(`only ${availAfter.toFixed(2)} s available after contact (wanted ${after.toFixed(2)} s)`);
    after = availAfter;
  }
  const nb = Math.floor(before * fpsOut + 1e-6), na = Math.floor(after * fpsOut + 1e-6);
  const outTimes = Array.from({ length: nb + na + 1 }, (_, k) => contactTime + (k - nb) / fpsOut);
  const r = (v) => Number(v.toFixed(precision));
  const outCh = {};
  for (const c of GAME_CHANNELS) {
    if (!sig[c]) continue;
    outCh[c] = outTimes.map((t) => r(interpAt(sig[c], t, time)));
  }
  const exported = Object.keys(outCh);

  const name = a.name ?? (a.out ? path.basename(a.out, '.json') : path.basename(a.in, ext));
  const notes = [];
  if (a.notes) notes.push(String(a.notes));
  notes.push(...lockedNotes);
  const clip = {
    format: FORMAT,
    name,
    kind,
    ...(shot ? { shot } : {}),
    ...(kind === 'footwork' ? { zone, phase } : {}),
    gender,
    side,
    fps: fpsOut,
    contactIndex: nb,
    durationBefore: r(nb / fpsOut),
    durationAfter: r(na / fpsOut),
    channels: outCh,
    ...(kind === 'footwork' || kind === 'split_step'
      ? {
          pelvis: {
            x: outTimes.map((t) => r(interpAt(pel.x, t, time) - interpAt(pel.x, outTimes[0], time))),
            y: outTimes.map((t) => r(interpAt(pel.y, t, time) - interpAt(pel.y, outTimes[0], time))),
            z: outTimes.map((t) => r(interpAt(pel.z, t, time) - interpAt(pel.z, outTimes[0], time))),
            yaw: outTimes.map((t) => r(interpAt(pel.yaw, t, time))),
          },
        }
      : {}),
    source: {
      file: path.basename(a.in),
      tool,
      license: a.license ?? 'UNSPECIFIED',
      recordedBy: a['recorded-by'] ?? 'UNSPECIFIED',
      consent: a.consent ?? 'UNSPECIFIED',
    },
    notes: notes.join(' | '),
    meta: {
      converter: 'tools/mocap/convert.mjs',
      mapping: MAPPING_VERSION,
      inputRateHz: r(fs),
      filterHz: fc,
      contactTimeInput: r(contactTime),
      contactMethod,
      mirrored: side === 'left',
      headingDeg: r(res.headingDeg),
      anchored,
      signFlips,
      scale: r(scale),
      units: { angles: 'rad', bodyY: 'm at unit character scale (multiply by heightScale)', pelvis: 'm (real, relative to first frame; y relative to first frame)' },
      notMapped: GAME_CHANNELS.filter((c) => !exported.includes(c)),
      warnings: [...warnings],
    },
  };
  if (clip.source.license === 'UNSPECIFIED') warn('no --license given: set it before bundling the clip (see docs/MOCAP_RECORDING.md)');
  if (clip.source.consent === 'UNSPECIFIED') warn('no --consent given (use "self" for your own recordings)');
  clip.meta.warnings = [...warnings];

  if (a.report) {
    report({
      fs, sig, aux: Object.keys(aux).length ? aux : null, cIdx, kind, shot, side, outCh, outFps: fpsOut, n,
      filter: fc, contactTime, contactMethod, name,
      pelvis: kind === 'footwork' || kind === 'split_step' ? pel : null,
    });
  }
  if (a.out) {
    fs_write(a.out, clip);
    console.log(`wrote ${a.out}: ${kind}${shot ? '/' + shot : ''}${zone ? ' ' + zone : ''}, ${exported.length} channels, ${outTimes.length} frames @ ${fpsOut} fps, contactIndex ${nb} (input ${contactTime.toFixed(3)} s via ${contactMethod})`);
  }
}

/** Compact but readable JSON: one line per channel array */
function fs_write(file, clip) {
  const lines = ['{'];
  const keys = Object.keys(clip);
  keys.forEach((k, ki) => {
    const v = clip[k];
    const comma = ki < keys.length - 1 ? ',' : '';
    if ((k === 'channels' || k === 'pelvis') && v && typeof v === 'object') {
      lines.push(`  ${JSON.stringify(k)}: {`);
      const ck = Object.keys(v);
      ck.forEach((c, ci) => lines.push(`    ${JSON.stringify(c)}: ${JSON.stringify(v[c])}${ci < ck.length - 1 ? ',' : ''}`));
      lines.push(`  }${comma}`);
    } else {
      lines.push(`  ${JSON.stringify(k)}: ${JSON.stringify(v)}${comma}`);
    }
  });
  lines.push('}');
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  fs.writeFileSync(file, lines.join('\n') + '\n');
}

try {
  main();
} catch (e) {
  console.error(`error: ${e.message || e}`);
  process.exit(1);
}
