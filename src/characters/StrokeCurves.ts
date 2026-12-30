/**
 * M1 (motion-model-plan): per-joint stroke curves with proximal-to-distal kinetic-chain timing.
 *
 * PURE TypeScript (no `three`, no DOM) so it can be sampled / unit-checked in Node
 * (see tools/motion/check-stroke-curves.mjs).
 *
 * Every stroke kind owns a timing table: for each JointPose channel it drives, a list of keys
 * { t: seconds relative to CONTACT (negative = before), v: value (rad), d?: slope (rad/s) }.
 * Channels are sampled with cubic Hermite interpolation (C1 continuous: no value or velocity
 * jumps). Keys without `d` get monotone (Fritsch-Carlson limited Catmull-Rom) slopes; the first
 * and last keys default to d = 0 (rest), and outside the key range the end value is held.
 *
 * Kinetic chain (men's overhead clear, contact at t = 0; forward swing ~183 ms, women ~211 ms):
 *   pelvis yaw (bodyYaw) peak -85 ms -> torso yaw (torsoYaw, relative to pelvis) -55 ms ->
 *   forearm pronation (rElY) -15 ms -> wrist flexion (rWristX) -3 ms ~ shoulder internal
 *   rotation (rShY) -3 ms at ~30 rad/s. The elbow (rElX) extends from ~70 deg (rElX -1.92) to
 *   ~160 deg (rElX -0.33) in the last ~50 ms and does not re-bend before contact.
 *   (Temporal order of the distal three follows Sorensen 2010: pronation ~17 ms, wrist ~6 ms,
 *   shoulder IR ~3 ms before contact.)
 * After contact every whip channel decelerates sharply (decel shape 1/3 => |v| ~ (1-u)^2) and the
 * racket arm continues across the body (rShX -> forward/down, rShZ -> adducted to the left,
 * IR / pronation keep going); no follow-through or recovery segment is faster than the swing.
 *
 * Sign conventions on the procedural rig (right = racket arm, rig +X = character LEFT):
 *   rShY   right shoulder rotation.y. ProceduralCharacter sets rightShoulder.rotation.order = 'XZY'
 *          while M1 is on, so the Y rotation is applied innermost, i.e. it is a pure twist about the
 *          upper-arm long axis (the arm direction is unchanged by rShY; the contact IK formulas for
 *          rShX / rShZ stay valid). POSITIVE rShY = INTERNAL rotation (anterior surface of the arm
 *          turns medially, toward +X); NEGATIVE = external rotation (cocking / racket lay-back).
 *          With rShY = 0 the 'XZY' and legacy 'XYZ' orders are identical.
 *   rElY   forearm twist (rightElbow.rotation.y, XYZ order => pure twist about the forearm axis).
 *          POSITIVE = pronation, negative = supination (same sense as the legacy "pronation snap").
 *   rWristX DECREASING = palmar flexion / "wrist snap" (legacy: 0.62 cocked -> -0.62 after contact).
 *   rElX   0 = straight, negative = flexed (-1.92 ~ 70 deg included angle, -0.33 ~ 160 deg).
 */

export type StrokeKind =
  | 'swing_overhead'
  | 'swing_smash'
  | 'jump_smash'
  | 'swing_forehand'
  | 'swing_backhand'
  | 'swing_net_touch'
  | 'swing_underhand_lunge'
  | 'swing_serve'
  /** M10 (realism S6): round-the-head forehand overhead on the backhand side (clear / drop) */
  | 'swing_round_head'
  /** M10: round-the-head smash */
  | 'swing_round_head_smash';

export const STROKE_KINDS: readonly StrokeKind[] = [
  'swing_overhead',
  'swing_smash',
  'jump_smash',
  'swing_forehand',
  'swing_backhand',
  'swing_net_touch',
  'swing_underhand_lunge',
  'swing_serve',
  'swing_round_head',
  'swing_round_head_smash',
];

export type CurveChannel =
  | 'bodyYaw'
  | 'torsoYaw'
  | 'torsoPitch'
  /** M10: thorax side bend (rotation.z; NEGATIVE = bend to the character's left) */
  | 'torsoRoll'
  | 'lShX'
  | 'lShZ'
  | 'lElX'
  | 'rShX'
  | 'rShY'
  | 'rShZ'
  | 'rElX'
  | 'rElY'
  | 'rWristX'
  | 'rWristY';

export interface CurveKey {
  /** seconds relative to contact (negative = before contact) */
  t: number;
  /** value (rad) */
  v: number;
  /** optional slope (rad/s); omitted => monotone Catmull-Rom (0 at the ends) */
  d?: number;
}

export interface StrokeCurveOpts {
  /** Time stretch of the whole stroke curve (women's forward swing: FEMALE_SWING_TIME_SCALE) */
  timeScale?: number;
  /** Racket-face aim yaw (rad, = ProceduralCharacter.strokeAimYawRad) */
  aimYaw?: number;
  /** Racket-face pitch (rad, = ProceduralCharacter.strokeFacePitchRad) */
  facePitch?: number;
  /** Extreme lateral stretch 0..1 (= ProceduralCharacter.lateralStretch) */
  stretch?: number;
  /** +1 forehand side, -1 backhand side (= ProceduralCharacter.lungeSide) */
  side?: number;
  /**
   * N3: overhead follow-through keys. 'n3' (match video d3): the arm keeps flexing down and adducting across
   * the body after contact so the racket head is below the shoulder ~130-150 ms after contact; 'r1' (default):
   * round-1 keys (racket still above the shoulder at +200 ms). Only swing_overhead / swing_smash differ.
   * 'n3n2' (n3 + n2 both on): with the N2 moving contact the overhead stroke no longer hands over to running
   * at ~+120 ms (the recovery starts after the weight transfer), so the curves themselves must take the racket
   * below the shoulder: a slightly earlier arm drop, and the same follow-through for the round-the-head strokes.
   */
  followThrough?: 'r1' | 'n3' | 'n3n2';
  /** N2 (motionOn('n2')): net lunges release the racket arm at the knee-flexion peak (no post-contact hold) */
  lungeRelease?: boolean;
}

/** Women's forward swing is ~15% slower (Towler & King 2023: men 183 ms, women 211 ms) */
export const FEMALE_SWING_TIME_SCALE = 211 / 183;

export function strokeTimeScaleFor(gender: 'M' | 'F' | string): number {
  return gender === 'F' ? FEMALE_SWING_TIME_SCALE : 1;
}

// ----------------------------------------------------------------------------------------------
// Key builders
// ----------------------------------------------------------------------------------------------

const K = (t: number, v: number, d?: number): CurveKey => (d === undefined ? { t, v } : { t, v, d });
/** Rest key (zero velocity) */
const R = (t: number, v: number): CurveKey => ({ t, v, d: 0 });

/**
 * Velocity pulse from rest value `a` to rest value `b`, with peak |velocity| `vp` (rad/s) at time
 * `tp`, accelerating for `ta` seconds. `sa` / `sd` are the accel / decel shape factors
 * (displacement = s * vp * duration); they must lie in [1/3, 2/3] so |velocity| rises and falls
 * monotonically: 1/2 = linear (triangle) velocity, 1/3 = explosive quadratic (whip-like) edge.
 * Returns [rest(tp-ta, a), peak(tp, a + sa*vp*ta, +-vp), rest(tp+td, b)].
 */
function pulse(a: number, b: number, tp: number, vp: number, ta: number, sa = 0.5, sd = 0.5): CurveKey[] {
  const sign = Math.sign(b - a) || 1;
  const vAtPeak = a + sign * sa * vp * ta;
  const remain = (b - vAtPeak) * sign;
  if (!(remain > 0)) throw new Error(`StrokeCurves.pulse: accel phase overshoots target (${a} -> ${b})`);
  if (sa < 1 / 3 - 1e-3 || sa > 2 / 3 + 1e-3 || sd < 1 / 3 - 1e-3 || sd > 2 / 3 + 1e-3) {
    throw new Error('StrokeCurves.pulse: shape factor outside [1/3, 2/3]');
  }
  const td = remain / (sd * vp);
  return [R(tp - ta, a), K(tp, vAtPeak, sign * vp), R(tp + td, b)];
}

/** Concatenate key lists; drops exact duplicates (same t & v) and validates strictly increasing t */
function seq(...parts: Array<CurveKey | CurveKey[]>): CurveKey[] {
  const out: CurveKey[] = [];
  for (const p of parts) {
    for (const k of Array.isArray(p) ? p : [p]) {
      const last = out[out.length - 1];
      if (last && Math.abs(last.t - k.t) < 1e-9) {
        if (Math.abs(last.v - k.v) < 1e-9) {
          if (k.d !== undefined) last.d = k.d;
          continue;
        }
        throw new Error(`StrokeCurves.seq: duplicate key time ${k.t}`);
      }
      if (last && k.t < last.t) throw new Error(`StrokeCurves.seq: keys out of order at t=${k.t}`);
      out.push({ ...k });
    }
  }
  return out;
}

// ----------------------------------------------------------------------------------------------
// Timing tables
// ----------------------------------------------------------------------------------------------

/** Expected peak-velocity window of a kinetic-chain channel (seconds rel. contact, male timing) */
export interface ChainTarget {
  ch: CurveChannel;
  label: string;
  tMin: number;
  tMax: number;
  /** optional peak |velocity| band (rad/s, male timing) */
  vMin?: number;
  vMax?: number;
}

interface StrokeTable {
  /** stroke start / end relative to contact (= -STROKE_TIMING.contact, duration - contact) */
  start: number;
  end: number;
  /** forward-swing onset (first chain channel leaves rest), relative to contact */
  onset: number;
  tracks: Partial<Record<CurveChannel, CurveKey[]>>;
  /** aim weight: 0 during the coil, 1 from contact through the follow-through, back to 0 */
  aim: CurveKey[];
  /** racket-face yaw weight for rWristY */
  face: CurveKey[];
  /** lateral-stretch hold weight (1 until the follow-through, then 0) */
  hold: CurveKey[];
  /** lunge depth weight (net / underhand lunges); deep pose = track, shallow = neutral */
  lunge?: CurveKey[];
  /** N2: lunge weight when the pelvis does not park after contact (motionOn n2) */
  lungeN2?: CurveKey[];
  /** proximal -> distal chain targets */
  chain: ChainTarget[];
  /** true when the chain should satisfy the overhead shoulder-IR speed band */
  overhead: boolean;
}

const OVERHEAD_CHAIN: ChainTarget[] = [
  { ch: 'bodyYaw', label: 'pelvis', tMin: -0.09, tMax: -0.08 },
  { ch: 'torsoYaw', label: 'torso', tMin: -0.06, tMax: -0.05 },
  { ch: 'rShY', label: 'shoulderIR', tMin: -0.005, tMax: 0.0, vMin: 25, vMax: 35 },
  { ch: 'rElY', label: 'forearm', tMin: -0.02, tMax: -0.01 },
  { ch: 'rWristX', label: 'wrist', tMin: -0.006, tMax: 0.0 },
];

const DRIVE_CHAIN: ChainTarget[] = [
  { ch: 'bodyYaw', label: 'pelvis', tMin: -0.06, tMax: -0.05 },
  { ch: 'torsoYaw', label: 'torso', tMin: -0.04, tMax: -0.03 },
  { ch: 'rShY', label: 'shoulderIR', tMin: -0.005, tMax: 0.0 },
  { ch: 'rElY', label: 'forearm', tMin: -0.016, tMax: -0.006 },
  { ch: 'rWristX', label: 'wrist', tMin: -0.006, tMax: 0.0 },
];

const LUNGE_CHAIN: ChainTarget[] = [
  { ch: 'rShY', label: 'shoulderIR', tMin: -0.005, tMax: 0.0 },
  { ch: 'rElY', label: 'forearm', tMin: -0.018, tMax: -0.008 },
  { ch: 'rWristX', label: 'wrist', tMin: -0.006, tMax: 0.0 },
];

const SERVE_CHAIN: ChainTarget[] = [
  { ch: 'bodyYaw', label: 'pelvis', tMin: -0.075, tMax: -0.065 },
  { ch: 'torsoYaw', label: 'torso', tMin: -0.05, tMax: -0.04 },
  { ch: 'rShY', label: 'shoulderIR', tMin: -0.005, tMax: 0.0 },
  { ch: 'rElY', label: 'forearm', tMin: -0.017, tMax: -0.007 },
  { ch: 'rWristX', label: 'wrist', tMin: -0.006, tMax: 0.0 },
];

/**
 * N3: overhead follow-through after contact (match video d3 = 133 ms): shoulder flexion keeps going down
 * (-2.55 at contact -> -1.25 at +100 ms -> -0.85 at +150 ms -> -0.7) and the arm adducts across to the non-racket side
 * (+1.05), so the racket head drops below the shoulder ~130-150 ms after contact. Shoulder IR, pronation and
 * wrist flexion keep their round-1 keys (they still brake right after contact).
 */
function n3OverheadShoulderKeys(smash: boolean, start: number): { rShX: CurveKey[]; rShZ: CurveKey[] } {
  const swing = smash
    ? pulse(-2.92, -1.3, -0.012, 11, 0.105, 0.33333, 1 / 3).slice(0, 2)
    : pulse(-2.92, -1.6, -0.012, 10, 0.11, 0.33637, 1 / 3).slice(0, 2);
  return {
    rShX: seq(
      K(start, -1.9),
      K(-0.24, -2.42),
      swing,
      // the arm keeps swinging down (~11-12 rad/s, not braked: shoulder flexion may continue) until ~+100 ms,
      // then brakes into the low follow-through; the stroke usually hands over to running at +120 ms
      smash ? K(0.04, -1.95, 12.5) : K(0.04, -2.0, 12.5),
      smash ? K(0.1, -1.2, 11) : K(0.1, -1.25, 11),
      smash ? K(0.15, -0.8, 5) : K(0.15, -0.85, 5),
      smash ? R(0.22, -0.65) : R(0.22, -0.7)
    ),
    // adduction peaks lower (+0.3 at +60 ms) and eases back: in this rig a strongly adducted, internally
    // rotated arm points the racket UP; the racket crosses to the non-racket side with the trunk rotation
    rShZ: seq(K(start, -0.6), R(-0.24, -0.95), pulse(-0.95, 0.3, -0.01, 11, 0.16), R(0.14, -0.2), R(0.34, -0.2)),
  };
}

/**
 * N3 + N2: overhead follow-through when the stroke runs on past +120 ms (N2 moving contact). Same swing and
 * contact pose as n3OverheadShoulderKeys (the pulse up to its peak at -12 ms), then the arm drops a little
 * earlier so the racket head passes the shoulder at ~+120-140 ms on the curves alone.
 */
function n3n2ShoulderKeys(smash: boolean, start: number, swing: CurveKey[]): { rShX: CurveKey[]; rShZ: CurveKey[] } {
  return {
    rShX: seq(
      K(start, -1.9),
      K(-0.24, -2.42),
      swing,
      smash ? K(0.04, -1.95, 12.5) : K(0.04, -2.0, 12.5),
      smash ? K(0.1, -1.2, 11) : K(0.1, -1.25, 11),
      smash ? K(0.13, -0.82, 9) : K(0.13, -0.88, 9),
      smash ? R(0.21, -0.55) : R(0.21, -0.6)
    ),
    rShZ: seq(K(start, -0.6), R(-0.24, -0.95), pulse(-0.95, 0.3, -0.01, 11, 0.16), R(0.14, -0.2), R(0.34, -0.2)),
  };
}

function overheadTableN3N2(smash: boolean): StrokeTable {
  const t = overheadTable(smash);
  const swing = smash
    ? pulse(-2.92, -1.3, -0.012, 11, 0.105, 0.33333, 1 / 3).slice(0, 2)
    : pulse(-2.92, -1.6, -0.012, 10, 0.11, 0.33637, 1 / 3).slice(0, 2);
  const k = n3n2ShoulderKeys(smash, t.start, swing);
  return { ...t, tracks: { ...t.tracks, rShX: k.rShX, rShZ: k.rShZ } };
}

function roundHeadTableN3N2(smash: boolean): StrokeTable {
  const t = roundHeadTable(smash);
  // the round-the-head swing up to its peak (same as roundHeadTable), then the N3 + N2 follow-through
  const swing = smash
    ? pulse(-2.92, -0.62, -0.012, 11, 0.105, 0.33333, 1 / 3).slice(0, 2)
    : pulse(-2.92, -1.0, -0.012, 10, 0.11, 0.33637, 1 / 3).slice(0, 2);
  const k = n3n2ShoulderKeys(smash, t.start, swing);
  return { ...t, tracks: { ...t.tracks, rShX: k.rShX, rShZ: k.rShZ } };
}

function overheadTable(smash: boolean): StrokeTable {
  // STROKE_TIMING: contact 0.46, duration 0.76 (fwd 0.18 clear / 0.17 smash)
  const start = -0.46;
  const end = 0.3;
  return {
    start,
    end,
    onset: -0.185,
    overhead: true,
    chain: OVERHEAD_CHAIN,
    tracks: {
      // Pelvis: coil -1.08, forward rotation onset -185 ms, peak -85 ms, done +115 ms
      bodyYaw: seq(K(start, -0.85), R(-0.24, -1.08), pulse(-1.08, 0.42, -0.085, smash ? 10.5 : 10, 0.1), R(0.34, 0.02)),
      // Thorax relative to pelvis (X-factor -0.42 at coil): peak -55 ms
      torsoYaw: seq(K(start, -0.28), R(-0.22, -0.42), pulse(-0.42, 0.68, -0.055, smash ? 9.5 : 9, 0.08), R(0.34, -0.12)),
      // Back arch -> forward trunk flexion through contact
      torsoPitch: seq(
        K(start, 0.0),
        R(-0.2, -0.32),
        pulse(-0.32, smash ? 0.5 : 0.24, -0.03, smash ? 7 : 5, 0.09),
        R(0.36, 0.12)
      ),
      // Non-racket arm: raised at the shuttle, pulled down early to drive trunk rotation
      lShX: seq(K(start, -1.7), R(-0.22, -2.42), pulse(-2.42, 0.3, -0.07, 13, 0.12), R(0.4, -0.1)),
      lElX: seq(R(start, -0.3), R(-0.1, -0.22), R(0.1, -1.4), R(0.4, -0.96)),
      // Shoulder flexion: trophy -> elbow-high lay-back (-2.92) -> swings forward through contact,
      // decelerating into the cross-body follow-through
      rShX: seq(
        K(start, -1.9),
        K(-0.24, -2.42),
        // peak just before contact, explosive (1/3) braking into a shorter cross-body follow-through so the
        // follow-through stays clearly slower than the swing (was: peak +5 ms, linear braking, 95% at +20 ms)
        smash
          ? pulse(-2.92, -1.3, -0.012, 11, 0.105, 0.33333, 1 / 3)
          : pulse(-2.92, -1.6, -0.012, 10, 0.11, 0.33637, 1 / 3)
      ),
      // Abduction -0.95 at the coil -> adducted across the body (+0.8) after contact
      rShZ: seq(K(start, -0.6), R(-0.24, -0.95), pulse(-0.95, 0.8, -0.01, 11, 0.16), R(0.34, -0.2)),
      // Shoulder internal rotation: external-rotation lay-back -1.6 -> +0.1 at contact, ~30 rad/s
      rShY: seq(
        K(start, -0.2),
        K(-0.24, -1.0),
        smash
          ? pulse(-1.6, 0.7, -0.003, 33, 0.11, 0.4466, 1 / 3)
          : pulse(-1.6, 0.65, -0.003, 30, 0.122, 0.4429, 1 / 3),
        R(0.36, 0.1)
      ),
      // Elbow: ~70 deg held until -50 ms, explosive extension to ~160 deg at contact, no re-bend
      rElX: seq(
        K(start, -1.45),
        R(-0.22, -1.92),
        pulse(-1.92, -0.33, -0.022, 61, 0.028),
        R(0.05, -0.33),
        R(0.2, -0.8),
        R(0.36, -1.1)
      ),
      // Forearm pronation 0.35 rad, peak -15 ms
      rElY: seq(
        K(start, 0.05),
        R(-0.22, -0.1),
        pulse(-0.1, 0.25, -0.015, smash ? 20 : 18, 0.022),
        R(0.18, 0.58),
        R(0.36, 0.2)
      ),
      // Wrist flexion 0.7 rad (smash 1.0), peak -3 ms
      rWristX: seq(
        K(start, 0.3),
        R(-0.2, smash ? 0.62 : 0.55),
        smash ? pulse(0.62, -0.38, -0.003, 27, 0.039) : pulse(0.55, -0.2, -0.003, 22, 0.041),
        R(0.18, smash ? -0.95 : -0.55),
        R(0.36, -0.25)
      ),
      rWristY: seq(R(start, 0), R(end, 0)),
    },
    aim: seq(R(start, 0), R(-0.12, 0), R(0.0, 1), R(0.1, 1), R(0.36, 0)),
    face: seq(R(start, 0.4), R(-0.12, 0.4), R(-0.02, 1), R(0.08, 1), R(0.36, 0)),
    hold: seq(R(start, 1), R(end, 1)),
  };
}

/**
 * M10 (realism-plan S6): round-the-head overhead. A FOREHAND overhead hit on the backhand side:
 * the racket drops behind the head (deeper elbow flexion, stronger back arch), the thorax bends
 * strongly to the left (torsoRoll -0.33 rad ~ 19 deg at contact, plus ~4 deg pelvis roll from the
 * legacy layer) so the arm, with its usual abduction relative to the thorax, reaches over the head
 * and contact is above the LEFT shoulder. Same STROKE_TIMING as
 * swing_overhead / swing_smash (contact 0.46, duration 0.76) and the same proximal -> distal
 * chain (shoulder IR 30 / 33 rad/s at contact).
 */
function roundHeadTable(smash: boolean): StrokeTable {
  const start = -0.46;
  const end = 0.3;
  return {
    start,
    end,
    onset: -0.185,
    overhead: true,
    chain: OVERHEAD_CHAIN,
    tracks: {
      // Pelvis: a little less side-on than the standard overhead (shuttle is on the left)
      bodyYaw: seq(K(start, -0.7), R(-0.24, -0.95), pulse(-0.95, 0.45, -0.085, smash ? 10.5 : 10, 0.1), R(0.34, 0.02)),
      torsoYaw: seq(K(start, -0.22), R(-0.22, -0.36), pulse(-0.36, 0.7, -0.055, smash ? 9.5 : 9, 0.08), R(0.34, -0.12)),
      // Side bend to the left builds through the forward swing, held through contact
      torsoRoll: seq(R(start, 0), R(-0.24, -0.08), pulse(-0.08, -0.33, -0.03, 4, 0.1), R(0.14, -0.33), R(0.44, -0.06)),
      // Stronger back arch (head and chest back under the shuttle)
      torsoPitch: seq(
        K(start, 0.0),
        R(-0.2, -0.36),
        pulse(-0.36, smash ? 0.42 : 0.2, -0.03, smash ? 6.5 : 5, 0.09),
        R(0.36, 0.1)
      ),
      lShX: seq(K(start, -1.7), R(-0.22, -2.42), pulse(-2.42, 0.3, -0.07, 13, 0.12), R(0.4, -0.1)),
      lElX: seq(R(start, -0.3), R(-0.1, -0.22), R(0.1, -1.5), R(0.4, -0.96)),
      rShX: seq(
        K(start, -1.9),
        K(-0.24, -2.42),
        // peak just before contact with explosive (1/3) braking, as the standard overhead: the old +5 ms
        // peak with linear braking left the follow-through within 3% of the swing peak, and the contact
        // IK onset pushed it over (follow-through faster than the swing on round-the-head strokes)
        smash ? pulse(-2.92, -0.62, -0.012, 11, 0.105, 0.33333, 1 / 3) : pulse(-2.92, -1.0, -0.012, 10, 0.11, 0.33637, 1 / 3)
      ),
      // Relative to the bent thorax the arm keeps the standard overhead abduction: the side bend
      // alone carries the racket over the head to above the left shoulder
      rShZ: seq(K(start, -0.6), R(-0.24, -0.95), pulse(-0.95, 0.8, -0.01, 11, 0.16), R(0.34, -0.2)),
      rShY: seq(
        K(start, -0.2),
        K(-0.24, -1.0),
        smash
          ? pulse(-1.6, 0.7, -0.003, 33, 0.11, 0.4466, 1 / 3)
          : pulse(-1.6, 0.65, -0.003, 30, 0.122, 0.4429, 1 / 3),
        R(0.36, 0.1)
      ),
      // Deeper elbow flexion (racket hangs behind the head), explosive extension into contact
      rElX: seq(
        K(start, -1.55),
        R(-0.22, -2.05),
        pulse(-2.05, -0.38, -0.022, 61, 0.028),
        R(0.05, -0.38),
        R(0.2, -0.85),
        R(0.36, -1.1)
      ),
      rElY: seq(
        K(start, 0.05),
        R(-0.22, -0.1),
        pulse(-0.1, 0.25, -0.015, smash ? 20 : 18, 0.022),
        R(0.18, 0.58),
        R(0.36, 0.2)
      ),
      rWristX: seq(
        K(start, 0.3),
        R(-0.2, smash ? 0.62 : 0.55),
        smash ? pulse(0.62, -0.38, -0.003, 27, 0.039) : pulse(0.55, -0.2, -0.003, 22, 0.041),
        R(0.18, smash ? -0.95 : -0.55),
        R(0.36, -0.25)
      ),
      rWristY: seq(R(start, 0), R(end, 0)),
    },
    aim: seq(R(start, 0), R(-0.12, 0), R(0.0, 1), R(0.1, 1), R(0.36, 0)),
    face: seq(R(start, 0.4), R(-0.12, 0.4), R(-0.02, 1), R(0.08, 1), R(0.36, 0)),
    hold: seq(R(start, 1), R(end, 1)),
  };
}

function jumpSmashTable(): StrokeTable {
  // STROKE_TIMING: contact 0.44, duration 0.96 (long landing)
  const start = -0.44;
  const end = 0.52;
  return {
    start,
    end,
    onset: -0.185,
    overhead: true,
    chain: OVERHEAD_CHAIN,
    tracks: {
      bodyYaw: seq(K(start, -0.9), R(-0.22, -1.22), pulse(-1.22, 0.48, -0.085, 11, 0.1), R(0.5, 0.0)),
      torsoYaw: seq(K(start, -0.3), R(-0.2, -0.52), pulse(-0.52, 0.86, -0.055, 10, 0.08), R(0.5, -0.1)),
      torsoPitch: seq(K(start, -0.1), R(-0.16, -0.66), pulse(-0.66, 0.58, -0.035, 7, 0.1), R(0.52, 0.18)),
      lShX: seq(K(start, -1.8), R(-0.22, -2.68), pulse(-2.68, 0.5, -0.07, 14, 0.12), R(0.56, -0.3)),
      lShZ: seq(R(start, 0.24), R(-0.1, 0.24), R(0.12, 0.48), R(0.56, 0.42)),
      lElX: seq(R(start, -0.22), R(-0.1, -0.22), R(0.12, -1.28), R(0.56, -0.96)),
      rShX: seq(K(start, -2.1), K(-0.22, -2.6), pulse(-3.1, -1.4, -0.012, 11, 0.11, 0.4959, 1 / 3), R(0.56, -0.62)),
      rShZ: seq(K(start, -0.4), R(-0.22, -0.64), pulse(-0.64, 0.85, -0.01, 11, 0.16), R(0.56, -0.2)),
      rShY: seq(K(start, -0.2), K(-0.22, -1.0), pulse(-1.65, 0.7, -0.003, 33, 0.117, 0.4326, 1 / 3), R(0.56, 0.1)),
      rElX: seq(
        K(start, -1.3),
        R(-0.22, -1.78),
        pulse(-1.78, -0.25, -0.022, 58, 0.028),
        R(0.05, -0.25),
        R(0.24, -0.85),
        R(0.56, -1.05)
      ),
      rElY: seq(K(start, 0.0), R(-0.22, -0.15), pulse(-0.15, 0.22, -0.015, 20, 0.022), R(0.24, 0.65), R(0.56, 0.2)),
      rWristX: seq(K(start, 0.4), R(-0.2, 0.66), pulse(0.66, -0.36, -0.003, 28, 0.039), R(0.24, -1.0), R(0.56, -0.3)),
      rWristY: seq(R(start, 0), R(end, 0)),
    },
    aim: seq(R(start, 0), R(-0.12, 0), R(0.0, 1), R(0.12, 1), R(0.52, 0)),
    face: seq(R(start, 0.4), R(-0.12, 0.4), R(-0.02, 1), R(0.1, 1), R(0.52, 0)),
    hold: seq(R(start, 1), R(end, 1)),
  };
}

function forehandTable(): StrokeTable {
  // STROKE_TIMING: contact 0.25, duration 0.54, fwd 0.12 (drive): chain compressed ~0.65x
  const start = -0.25;
  const end = 0.29;
  return {
    start,
    end,
    onset: -0.12,
    overhead: false,
    chain: DRIVE_CHAIN,
    tracks: {
      bodyYaw: seq(K(start, -0.6), R(-0.14, -0.9), pulse(-0.9, 0.56, -0.055, 11, 0.065), R(0.34, 0.0)),
      torsoYaw: seq(K(start, -0.25), R(-0.12, -0.38), pulse(-0.38, 0.62, -0.035, 10, 0.05), R(0.34, 0.0)),
      rShX: seq(R(start, -1.44), R(0.0, -1.48), R(end, -1.48)),
      // explosive braking after contact; the arm stays across the body (the return comes with the next state)
      rShZ: seq(K(start, -1.1), R(-0.14, -1.46), pulse(-1.46, 0.5, -0.012, 15, 0.125, 0.5, 1 / 3), R(0.34, 0.4)),
      rShY: seq(K(start, -0.3), R(-0.12, -0.95), pulse(-0.95, 0.45, -0.003, 24, 0.097, 0.4209, 1 / 3), R(0.32, 0.05)),
      rElX: seq(K(start, -0.8), R(-0.14, -0.95), pulse(-0.95, -0.35, -0.017, 32, 0.019), R(0.05, -0.35), R(0.32, -0.8)),
      rElY: seq(K(start, 0.0), R(-0.12, -0.12), pulse(-0.12, 0.26, -0.011, 18, 0.022), R(0.15, 0.55), R(0.32, 0.2)),
      rWristX: seq(K(start, 0.15), R(-0.12, 0.4), pulse(0.4, -0.4, -0.002, 24, 0.03), R(0.15, -0.75), R(0.32, -0.25)),
      rWristY: seq(R(start, 0), R(end, 0)),
    },
    aim: seq(R(start, 0), R(-0.09, 0), R(0.0, 1), R(0.08, 1), R(0.32, 0)),
    // face yaw eases off slowly (the rest returns with the next state): no follow-through wrist flick
    face: seq(R(start, 1), R(0.12, 1), R(0.8, 0)),
    hold: seq(R(start, 1), R(0.1, 1), R(0.4, 0)),
  };
}

function backhandTable(): StrokeTable {
  // STROKE_TIMING: contact 0.25, duration 0.54, fwd 0.12. Main driver: shoulder EXTERNAL rotation,
  // forearm supination and wrist "extension" (rWristX decreasing, as in the legacy pose).
  const start = -0.25;
  const end = 0.29;
  return {
    start,
    end,
    onset: -0.12,
    overhead: false,
    chain: DRIVE_CHAIN,
    tracks: {
      bodyYaw: seq(K(start, 1.45), R(-0.14, 1.78), pulse(1.78, 0.12, -0.055, 11, 0.065), R(0.34, 0.0)),
      torsoYaw: seq(K(start, 0.45), R(-0.12, 0.62), pulse(0.62, -0.64, -0.035, 10, 0.05), R(0.34, 0.0)),
      rShX: seq(K(start, -1.6), R(-0.12, -1.75), R(0.0, -2.55), R(0.26, -1.5), R(0.34, -1.3)),
      rShZ: seq(K(start, 0.7), R(-0.14, 0.92), pulse(0.92, -1.36, -0.012, 16, 0.115), R(0.34, -0.3)),
      rShY: seq(K(start, 0.3), R(-0.12, 0.95), pulse(0.95, -0.45, -0.003, 22, 0.097, 0.4545, 1 / 3), R(0.32, -0.05)),
      rElX: seq(K(start, -1.5), R(-0.14, -1.82), pulse(-1.82, -0.3, -0.019, 62, 0.026), R(0.05, -0.3), R(0.32, -1.0)),
      rElY: seq(K(start, 0.05), R(-0.12, 0.15), pulse(0.15, -0.2, -0.012, 17, 0.022), R(0.15, -0.5), R(0.32, 0.1)),
      rWristX: seq(K(start, 0.2), R(-0.12, 0.4), pulse(0.4, -0.45, -0.002, 24, 0.032), R(0.15, -0.85), R(0.32, -0.25)),
      rWristY: seq(R(start, 0), R(end, 0)),
    },
    aim: seq(R(start, 0), R(-0.09, 0), R(0.0, 1), R(0.08, 1), R(0.32, 0)),
    // face yaw eases off slowly (the rest returns with the next state): no follow-through wrist flick
    face: seq(R(start, 1), R(0.12, 1), R(0.8, 0)),
    hold: seq(R(start, 1), R(0.1, 1), R(0.4, 0)),
  };
}

function lungeTable(net: boolean): StrokeTable {
  // STROKE_TIMING: contact 0.30, duration 0.62 / 0.66; net fwd 0.09, lift fwd 0.12.
  // Tracks are the DEEP-lunge values; the sampled value is lerp(neutral, track, lunge weight).
  const start = -0.3;
  const end = net ? 0.32 : 0.36;
  const tracks: Partial<Record<CurveChannel, CurveKey[]>> = net
    ? {
        // torsoYaw track: rotation INTO the shot (sign applied per side; base angle added in sampleStroke)
        torsoYaw: seq(R(start, 0), R(-0.09, 0), pulse(0, 0.1, -0.045, 3, 0.045), R(end, 0.1)),
        rShX: seq(R(start, -0.6), pulse(-0.72, -1.18, -0.02, 9, 0.055), R(end + 0.04, -1.05)),
        rShY: seq(R(start, -0.1), R(-0.1, -0.25), pulse(-0.25, 0.12, -0.003, 8, 0.07, 0.4464, 1 / 3), R(end + 0.04, 0.05)),
        rElX: seq(R(start, -0.5), pulse(-0.4, -0.1, -0.014, 10, 0.032), R(end + 0.04, -0.3)),
        // rElY track for an open (+) face; mirrored about -0.2 for a closed face
        rElY: seq(R(start, -0.2), pulse(-0.2, 0.3, -0.012, 14, 0.02), R(end + 0.04, 0.2)),
        rWristX: seq(R(start, 0.9), pulse(1.04, 0.4, -0.004, 18, 0.03), R(end + 0.04, 0.4)),
      }
    : {
        torsoYaw: seq(R(start, 0), R(-0.1, 0), pulse(0, 0.14, -0.05, 3.5, 0.05), R(end, 0.14)),
        rShX: seq(R(start, -0.2), pulse(-0.28, -1.78, -0.01, 16, 0.09), R(end + 0.04, -1.6)),
        rShY: seq(R(start, -0.3), R(-0.12, -0.55), pulse(-0.55, 0.35, -0.003, 15, 0.097, 0.378, 1 / 3), R(end + 0.04, 0.1)),
        rElX: seq(R(start, -0.55), pulse(-0.45, -0.12, -0.016, 13, 0.029), R(end + 0.04, -0.35)),
        rElY: seq(R(start, -0.2), pulse(-0.2, 0.3, -0.013, 15, 0.022), R(end + 0.04, 0.15)),
        rWristX: seq(R(start, 0.9), pulse(1.04, -0.1, -0.004, 26, 0.038), R(end + 0.04, -0.05)),
      };
  return {
    start,
    end,
    onset: net ? -0.075 : -0.115,
    overhead: false,
    chain: LUNGE_CHAIN,
    tracks,
    aim: seq(R(start, 0), R(-0.08, 0), R(0.0, 1), R(end + 0.04, 1)),
    face: seq(R(start, 1), R(end, 1)),
    hold: seq(R(start, 1), R(end, 1)),
    // Deep by contact, held, released after the lunge hold (legacy holdEnd 0.18)
    lunge: seq(K(start, 0, 4), R(-0.02, 1), R(0.18, 1), R(0.18 + (net ? 0.3 : 0.34), 0)),
    // N2: no post-contact hold: the racket arm starts back toward the chest (LUNGE_NEUTRAL) at the
    // front-knee flexion peak (+70 ms), while the body pushes straight back
    lungeN2: seq(K(start, 0, 4), R(-0.02, 1), R(0.07, 1), R(0.07 + (net ? 0.26 : 0.3), 0)),
  };
}

function serveTable(): StrokeTable {
  // STROKE_TIMING: contact 0.30, duration 0.54, fwd 0.14 (forehand underarm serve)
  const start = -0.3;
  const end = 0.24;
  return {
    start,
    end,
    onset: -0.14,
    overhead: false,
    chain: SERVE_CHAIN,
    tracks: {
      bodyYaw: seq(R(start, -0.05), R(-0.14, -0.15), pulse(-0.15, 0.18, -0.07, 3.5, 0.07), R(0.28, 0.0)),
      torsoYaw: seq(R(start, -0.15), R(-0.1, -0.26), pulse(-0.26, 0.22, -0.045, 6, 0.055), R(0.28, 0.0)),
      lShX: seq(R(start, -1.0), R(-0.12, -1.28), R(0.0, -0.55), R(end, -0.55)),
      rShX: seq(R(start, -0.4), R(-0.11, -0.28), pulse(-0.28, -1.45, -0.018, 14, 0.092), R(0.28, -0.95)),
      rShZ: seq(R(start, 0.2), R(-0.1, 0.28), R(0.06, -0.28), R(end, -0.28)),
      rShY: seq(R(start, -0.1), R(-0.1, -0.4), pulse(-0.4, 0.25, -0.003, 9, 0.097, 0.4582, 1 / 3), R(0.28, 0.05)),
      rElX: seq(R(start, -1.12), pulse(-1.12, -0.32, -0.017, 30, 0.028), R(0.28, -0.7)),
      rElY: seq(R(start, 0.1), pulse(0.0, 0.3, -0.012, 13, 0.023), R(0.28, 0.2)),
      rWristX: seq(R(start, 0.45), pulse(0.58, 0.08, -0.002, 16, 0.03), R(0.28, 0.12)),
      rWristY: seq(R(start, 0), R(end, 0)),
    },
    aim: seq(R(start, 0), R(-0.1, 0), R(0.0, 1), R(0.06, 1), R(0.28, 0)),
    face: seq(R(start, 1), R(0.06, 1), R(0.8, 0)),
    hold: seq(R(start, 1), R(end, 1)),
  };
}

// ----------------------------------------------------------------------------------------------
// Compiled tracks & Hermite sampling
// ----------------------------------------------------------------------------------------------

interface CompiledTrack {
  t: Float64Array;
  v: Float64Array;
  d: Float64Array;
}

function compile(keys: CurveKey[]): CompiledTrack {
  const n = keys.length;
  const t = new Float64Array(n);
  const v = new Float64Array(n);
  const d = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    t[i] = keys[i].t;
    v[i] = keys[i].v;
  }
  for (let i = 0; i < n; i++) {
    const given = keys[i].d;
    if (given !== undefined) {
      d[i] = given;
    } else if (i === 0 || i === n - 1) {
      d[i] = 0;
    } else {
      // Fritsch-Carlson monotone slope (weighted harmonic mean of the neighbouring secants)
      const h0 = t[i] - t[i - 1];
      const h1 = t[i + 1] - t[i];
      const s0 = (v[i] - v[i - 1]) / h0;
      const s1 = (v[i + 1] - v[i]) / h1;
      if (s0 * s1 <= 0) d[i] = 0;
      else {
        const w0 = 2 * h1 + h0;
        const w1 = h1 + 2 * h0;
        d[i] = (w0 + w1) / (w0 / s0 + w1 / s1);
      }
    }
  }
  return { t, v, d };
}

/** Hermite sample of a compiled track: writes value & slope into res[0], res[1] */
function evalTrack(tr: CompiledTrack, x: number, res: [number, number]): void {
  const { t, v, d } = tr;
  const n = t.length;
  if (x <= t[0]) {
    res[0] = v[0];
    res[1] = 0;
    return;
  }
  if (x >= t[n - 1]) {
    res[0] = v[n - 1];
    res[1] = 0;
    return;
  }
  let i = 0;
  // tracks are short (<= 10 keys): linear search
  while (i < n - 2 && x >= t[i + 1]) i++;
  const h = t[i + 1] - t[i];
  const u = (x - t[i]) / h;
  const u2 = u * u;
  const u3 = u2 * u;
  const v0 = v[i];
  const v1 = v[i + 1];
  const m0 = d[i] * h;
  const m1 = d[i + 1] * h;
  res[0] = (2 * u3 - 3 * u2 + 1) * v0 + (u3 - 2 * u2 + u) * m0 + (-2 * u3 + 3 * u2) * v1 + (u3 - u2) * m1;
  res[1] = ((6 * u2 - 6 * u) * v0 + (3 * u2 - 4 * u + 1) * m0 + (-6 * u2 + 6 * u) * v1 + (3 * u2 - 2 * u) * m1) / h;
}

interface CompiledStroke {
  src: StrokeTable;
  tracks: Array<[CurveChannel, CompiledTrack]>;
  aim: CompiledTrack;
  face: CompiledTrack;
  hold: CompiledTrack;
  lunge: CompiledTrack | null;
  lungeN2: CompiledTrack | null;
  channels: readonly CurveChannel[];
  channelSet: ReadonlySet<string>;
}

/** N3 overhead table: round-1 table with the N3 follow-through shoulder keys */
function overheadTableN3(smash: boolean): StrokeTable {
  const t = overheadTable(smash);
  const k = n3OverheadShoulderKeys(smash, t.start);
  return { ...t, tracks: { ...t.tracks, rShX: k.rShX, rShZ: k.rShZ } };
}

const TABLES: Record<StrokeKind, StrokeTable> = {
  swing_overhead: overheadTable(false),
  swing_smash: overheadTable(true),
  jump_smash: jumpSmashTable(),
  swing_forehand: forehandTable(),
  swing_backhand: backhandTable(),
  swing_net_touch: lungeTable(true),
  swing_underhand_lunge: lungeTable(false),
  swing_serve: serveTable(),
  swing_round_head: roundHeadTable(false),
  swing_round_head_smash: roundHeadTable(true),
};

/** N3: tables that differ when StrokeCurveOpts.followThrough === 'n3' */
const TABLES_N3: Partial<Record<StrokeKind, StrokeTable>> = {
  swing_overhead: overheadTableN3(false),
  swing_smash: overheadTableN3(true),
};

function compileStroke(src: StrokeTable): CompiledStroke {
  const tracks = (Object.keys(src.tracks) as CurveChannel[]).map(
    (ch) => [ch, compile(src.tracks[ch]!)] as [CurveChannel, CompiledTrack]
  );
  const channels = tracks.map(([ch]) => ch);
  return {
    src,
    tracks,
    aim: compile(src.aim),
    face: compile(src.face),
    hold: compile(src.hold),
    lunge: src.lunge ? compile(src.lunge) : null,
    lungeN2: src.lungeN2 ? compile(src.lungeN2) : null,
    channels,
    channelSet: new Set<string>(channels),
  };
}

const COMPILED_N3: Partial<Record<StrokeKind, CompiledStroke>> = {};
for (const kind of Object.keys(TABLES_N3) as StrokeKind[]) COMPILED_N3[kind] = compileStroke(TABLES_N3[kind]!);

/** N3 + N2: tables that differ when StrokeCurveOpts.followThrough === 'n3n2' (others fall back to TABLES_N3) */
const TABLES_N3N2: Partial<Record<StrokeKind, StrokeTable>> = {
  swing_overhead: overheadTableN3N2(false),
  swing_smash: overheadTableN3N2(true),
  swing_round_head: roundHeadTableN3N2(false),
  swing_round_head_smash: roundHeadTableN3N2(true),
};
const COMPILED_N3N2: Partial<Record<StrokeKind, CompiledStroke>> = {};
for (const kind of Object.keys(TABLES_N3N2) as StrokeKind[]) COMPILED_N3N2[kind] = compileStroke(TABLES_N3N2[kind]!);

const COMPILED = {} as Record<StrokeKind, CompiledStroke>;
for (const kind of STROKE_KINDS) {
  const src = TABLES[kind];
  const tracks = (Object.keys(src.tracks) as CurveChannel[]).map(
    (ch) => [ch, compile(src.tracks[ch]!)] as [CurveChannel, CompiledTrack]
  );
  const channels = tracks.map(([ch]) => ch);
  COMPILED[kind] = {
    src,
    tracks,
    aim: compile(src.aim),
    face: compile(src.face),
    hold: compile(src.hold),
    lunge: src.lunge ? compile(src.lunge) : null,
    lungeN2: src.lungeN2 ? compile(src.lungeN2) : null,
    channels,
    channelSet: new Set<string>(channels),
  };
}

export function isStrokeKind(s: string): s is StrokeKind {
  return (STROKE_KINDS as readonly string[]).includes(s);
}

/** Channels the curves drive for this stroke (everything else stays on the legacy pose) */
export function strokeCurveChannels(kind: StrokeKind): readonly CurveChannel[] {
  return COMPILED[kind].channels;
}

export function strokeCurveChannelSet(kind: StrokeKind): ReadonlySet<string> {
  return COMPILED[kind].channelSet;
}

/** Stroke window relative to contact [start, end] in curve time (before timeScale) */
export function strokeCurveWindow(kind: StrokeKind): { start: number; end: number } {
  return { start: TABLES[kind].start, end: TABLES[kind].end };
}

export function strokeChainTargets(kind: StrokeKind): readonly ChainTarget[] {
  return TABLES[kind].chain;
}

/** Forward-swing onset relative to contact (curve time; multiply by timeScale for game time) */
export function strokeForwardOnset(kind: StrokeKind): number {
  return TABLES[kind].onset;
}

export function isOverheadStroke(kind: StrokeKind): boolean {
  return TABLES[kind].overhead;
}

/** Raw keys (for debugging / tools) */
export function strokeCurveKeys(kind: StrokeKind): Partial<Record<CurveChannel, readonly CurveKey[]>> {
  return TABLES[kind].tracks;
}

/** Neutral values used when a lunge is shallow (matches createNeutralPose / legacy lerps) */
const LUNGE_NEUTRAL: Partial<Record<CurveChannel, number>> = {
  torsoYaw: 0,
  rShX: -0.58,
  rShY: 0,
  rElX: -1.04,
  rElY: 0,
  rWristX: 0.14,
};

const _r: [number, number] = [0, 0];

function sampleInto(
  kind: StrokeKind,
  tRel: number,
  opts: StrokeCurveOpts | undefined,
  out: Partial<Record<CurveChannel, number>>
): Partial<Record<CurveChannel, number>> {
  const ft = opts?.followThrough;
  const cs =
    (ft === 'n3n2' ? COMPILED_N3N2[kind] ?? COMPILED_N3[kind] : ft === 'n3' ? COMPILED_N3[kind] : undefined) ??
    COMPILED[kind];
  const scale = opts?.timeScale && opts.timeScale > 0 ? opts.timeScale : 1;
  const x = tRel / scale;
  for (const [ch, tr] of cs.tracks) {
    evalTrack(tr, x, _r);
    out[ch] = _r[0];
  }
  evalTrack(cs.aim, x, _r);
  const wAim = _r[0];
  evalTrack(cs.face, x, _r);
  const wFace = _r[0];
  evalTrack(cs.hold, x, _r);
  const wHold = _r[0];
  const aimYaw = opts?.aimYaw ?? 0;
  const pitch = opts?.facePitch ?? 0;
  const stretch = Math.max(0, Math.min(1, opts?.stretch ?? 0)) * wHold;
  const side = (opts?.side ?? 1) >= 0 ? 1 : -1;

  switch (kind) {
    case 'swing_overhead':
    case 'swing_smash':
    case 'swing_round_head':
    case 'swing_round_head_smash':
    case 'jump_smash': {
      // Same aim / face adjustments as the legacy pose (faceYaw = -aimYaw * 0.95)
      const faceYaw = -aimYaw * 0.95;
      out.bodyYaw! += faceYaw * (kind === 'jump_smash' ? 0.25 : 0.24) * wAim;
      out.torsoYaw! += faceYaw * 0.25 * wAim;
      out.rShZ! += faceYaw * 0.22 * wAim;
      out.rWristX! += (kind === 'jump_smash' ? pitch * 0.35 : pitch * 0.44) * wAim;
      out.rWristY = faceYaw * wFace;
      break;
    }
    case 'swing_forehand':
    case 'swing_backhand': {
      const fh = kind === 'swing_forehand';
      const faceYaw = -aimYaw * (fh ? 0.9 : 0.85);
      if (fh) {
        out.bodyYaw! += faceYaw * 0.2 * wAim;
        out.rShZ! += faceYaw * 0.2 * wAim - 0.22 * stretch * (1 - wAim);
        out.rShX! += 0.28 * stretch;
      }
      out.rWristX! += pitch * 0.45 * wAim;
      out.rWristY = faceYaw * wFace;
      // Lateral stretch: the arm is already reaching (less elbow flexion in the coil)
      const eContact = -0.16;
      out.rElX! += (eContact - out.rElX!) * (fh ? 0.65 : 0.55) * stretch;
      break;
    }
    case 'swing_net_touch':
    case 'swing_underhand_lunge': {
      const faceYaw = -aimYaw * 1.18;
      let lw = 1;
      const lungeTrack = opts?.lungeRelease && cs.lungeN2 ? cs.lungeN2 : cs.lunge;
      if (lungeTrack) {
        evalTrack(lungeTrack, x, _r);
        lw = _r[0];
      }
      // rElY: open-face track; mirror for a closed face (legacy: 0.45 * sign(faceYaw))
      const sgn = faceYaw < 0 ? -1 : 1;
      out.rElY = -0.2 + sgn * (out.rElY! + 0.2);
      // Racket face opening (legacy openPitch = clamp(0.32 + 0.55 * pitch, 0.15, 0.95))
      const openPitch = Math.max(0.15, Math.min(0.95, 0.32 + pitch * 0.55));
      out.rWristX! += (openPitch - 0.32) * wAim;
      // Torso: legacy base angle along the lunge axis + aim, plus the small rotation into the shot
      const base = (side > 0 ? -0.34 : 0.46) + faceYaw * 0.28;
      out.torsoYaw = base + side * out.torsoYaw!;
      for (const [ch] of cs.tracks) {
        const n = LUNGE_NEUTRAL[ch] ?? 0;
        out[ch] = n + (out[ch]! - n) * lw;
      }
      break;
    }
    case 'swing_serve': {
      const faceYaw = -aimYaw * 0.85;
      out.rWristX! += pitch * 0.35 * wAim;
      out.rWristY = faceYaw * wFace;
      break;
    }
  }
  return out;
}

/**
 * Sample every curve channel of a stroke at `tRel` seconds relative to contact.
 * Returns only the channels this stroke drives.
 */
export function sampleStroke(
  kind: StrokeKind,
  tRel: number,
  opts?: StrokeCurveOpts,
  out: Partial<Record<CurveChannel, number>> = {}
): Partial<Record<CurveChannel, number>> {
  return sampleInto(kind, tRel, opts, out);
}

/** Channel velocities (rad/s) by central difference of sampleStroke (h = 0.1 ms) */
export function sampleStrokeVelocity(
  kind: StrokeKind,
  tRel: number,
  opts?: StrokeCurveOpts
): Partial<Record<CurveChannel, number>> {
  const h = 1e-4;
  const a = sampleInto(kind, tRel - h, opts, {});
  const b = sampleInto(kind, tRel + h, opts, {});
  const v: Partial<Record<CurveChannel, number>> = {};
  for (const ch of COMPILED[kind].channels) v[ch] = (b[ch]! - a[ch]!) / (2 * h);
  return v;
}

// ----------------------------------------------------------------------------------------------
// M2: inertialized pose transitions (generic over a flat numeric pose)
// ----------------------------------------------------------------------------------------------

/**
 * Quintic inertialization offset (Bollo, "Inertialization: High-Performance Animation Transitions
 * in Gears of War", GDC 2018): x(0) = x0, x'(0) = v0, x''(0) = 0 and x = x' = x'' = 0 at T.
 * Returns the coefficients [A, B, C] of x(t) = A t^5 + B t^4 + C t^3 + v0 t + x0.
 */
export function quinticOffsetCoeffs(x0: number, v0: number, T: number): [number, number, number] {
  const T2 = T * T;
  const T3 = T2 * T;
  return [-(6 * v0 * T + 12 * x0) / (2 * T3 * T2), (16 * v0 * T + 30 * x0) / (2 * T3 * T), -(12 * v0 * T + 20 * x0) / (2 * T3)];
}

/** Shortest blend a channel may get when its velocity already heads to the target (overshoot clamp) */
const MIN_BLEND = 0.03;

/**
 * Inertialization over a flat numeric pose.
 *
 *   output = destination + offset(t)
 *
 * On a transition the offset is set to (source pose extrapolated one frame) - (new target) and
 * its velocity to (source velocity) - (destination velocity, measured on the next frame); the
 * offset then follows a quintic that reaches exactly zero (with zero velocity and acceleration)
 * after the blend duration. Between transitions the destination is either the raw target
 * (`unfiltered` channels: stroke curves) or an exponential follow of the target (legacy
 * low-pass, kept for locomotion / legacy channels).
 */
export class PoseInertializer {
  private keys: string[] = [];
  private base: Record<string, number> = {};
  private x0: Record<string, number> = {};
  private v0: Record<string, number> = {};
  private dur: Record<string, number> = {};
  private cA: Record<string, number> = {};
  private cB: Record<string, number> = {};
  private cC: Record<string, number> = {};
  private prevOut: Record<string, number> = {};
  private outVel: Record<string, number> = {};
  private prevDst: Record<string, number> = {};
  private blendT = 0;
  private elapsed = 0;
  private pendingDuration = 0;
  private pending = false;
  private fixVel = false;
  private initialized = false;
  /** Identity of the pose object the inertializer last wrote (detects external resets) */
  public poseRef: object | null = null;

  get isInitialized(): boolean {
    return this.initialized;
  }

  /** Re-seed from an externally set pose (zero velocity, zero offset) */
  reset(pose: Record<string, number>): void {
    this.keys = Object.keys(pose);
    for (const k of this.keys) {
      const v = pose[k];
      this.base[k] = v;
      this.x0[k] = 0;
      this.v0[k] = 0;
      this.dur[k] = 0;
      this.cA[k] = 0;
      this.cB[k] = 0;
      this.cC[k] = 0;
      this.prevOut[k] = v;
      this.outVel[k] = 0;
      this.prevDst[k] = v;
    }
    this.elapsed = 0;
    this.blendT = 0;
    this.pending = false;
    this.fixVel = false;
    this.initialized = true;
    this.poseRef = pose;
  }

  /** Mark a transition: the next update() captures the offset to the new target and blends it out over `duration` s */
  requestTransition(duration: number): void {
    // several requests in one frame (state change + contact face change): the longest blend wins
    const d = Math.max(MIN_BLEND, duration);
    this.pendingDuration = this.pending ? Math.max(this.pendingDuration, d) : d;
    this.pending = true;
  }

  /**
   * Add a held additive offset (e.g. a contact-IK correction that the rig carried on top of the pose)
   * to the inertializer's output state, so the next transition captures it and blends it out instead of
   * dropping it in one frame. Call before update(), together with requestTransition().
   */
  addToOutput(k: string, dx: number): void {
    if (!this.initialized || !(k in this.prevOut)) return;
    this.prevOut[k] += dx;
  }

  /** Current offset of one channel */
  private offsetAt(k: string, t: number): number {
    if (t >= this.dur[k]) return 0;
    return ((((this.cA[k] * t + this.cB[k]) * t + this.cC[k]) * t) * t + this.v0[k]) * t + this.x0[k];
  }

  private fit(k: string): void {
    const x0 = this.x0[k];
    const v0 = this.v0[k];
    let T = this.blendT;
    // Bollo: when the offset already moves toward zero, shorten the blend so it cannot overshoot
    if (x0 * v0 < 0) T = Math.max(MIN_BLEND, Math.min(T, (-5 * x0) / v0));
    this.dur[k] = T;
    const [a, b, c] = quinticOffsetCoeffs(x0, v0, T);
    this.cA[k] = a;
    this.cB[k] = b;
    this.cC[k] = c;
  }

  /** Remaining offset magnitude (max |offset| over channels) */
  maxOffset(): number {
    let m = 0;
    for (const k of this.keys) m = Math.max(m, Math.abs(this.offsetAt(k, this.elapsed)));
    return m;
  }

  /**
   * Advance one frame. `target` = new target pose, `alpha` = legacy low-pass factor for filtered
   * channels, `unfiltered` = channels that follow the target exactly. Writes into `out`.
   */
  update(
    target: Record<string, number>,
    dt: number,
    alpha: number,
    unfiltered: ReadonlySet<string> | null,
    out: Record<string, number>
  ): void {
    if (!this.initialized) this.reset(out);
    if (!(dt > 1e-6)) {
      for (const k of this.keys) out[k] = this.prevOut[k];
      return;
    }
    if (this.pending) {
      // Transition frame: keep the source moving for this frame, offset = source - new target
      this.blendT = this.pendingDuration;
      this.elapsed = 0;
      for (const k of this.keys) {
        const tg = target[k];
        const src = this.prevOut[k] + this.outVel[k] * dt;
        this.base[k] = tg;
        this.x0[k] = src - tg;
        this.v0[k] = this.outVel[k];
        this.fit(k);
        this.prevDst[k] = tg;
        out[k] = src;
      }
      this.pending = false;
      this.fixVel = true;
    } else {
      this.elapsed += dt;
      const fix = this.fixVel;
      for (const k of this.keys) {
        const tg = target[k];
        let dst: number;
        if (unfiltered !== null && unfiltered.has(k)) {
          dst = tg;
          this.base[k] = tg;
        } else {
          this.base[k] += (tg - this.base[k]) * alpha;
          dst = this.base[k];
        }
        if (fix) {
          // The destination's own velocity is known one frame after the transition
          this.v0[k] -= (dst - this.prevDst[k]) / dt;
          this.fit(k);
        }
        this.prevDst[k] = dst;
        out[k] = dst + this.offsetAt(k, this.elapsed);
      }
      this.fixVel = false;
    }
    for (const k of this.keys) {
      this.outVel[k] = (out[k] - this.prevOut[k]) / dt;
      this.prevOut[k] = out[k];
    }
    this.poseRef = out;
  }
}
