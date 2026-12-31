import * as THREE from 'three';
import { CharacterPalette, RacketFaceContact, ShotType, TeamSide } from '../types';
import { LUNGE_RECOIL_TIME, approachSpeed, stepVelocity } from '../engine/MovementModel';
import { N2_LUNGE_STEP_TIME, N2_LUNGE_STOP, N2_OH_LAND, N2_RECOIL_STANCE_FRAC } from './ContactMotion';
import { FootworkPattern, getLungeStanceTarget, lungeLeadFore, samplePatternBody, m3On } from './FootworkPlanner';
import { footworkParams } from './M6FootworkParams';
import { createCelMat } from './CelMaterial';
import { SkinnedAvatar, AvatarDrive } from './SkinnedAvatar';
import { AvatarClipKey } from './AvatarClips';
import { getCharacterStyle, onCharacterStyleChange } from './CharacterStyle';
import { motionOn } from './MotionConfig';
import { M6_TIMING_PARAMS, M6_TIMING_PARAMS_R1 } from './M6TimingParams';
import { createMMIntent, MMIntent, MotionMatchingDriver } from './MotionMatchingDriver';
import type { MoveLimits } from '../engine/MovementModel';
import {
  PoseInertializer,
  type StrokeKind,
  sampleStroke,
  strokeCurveChannelSet,
  strokeForwardOnset,
  strokeTimeScaleFor,
} from './StrokeCurves';

export type AnimState =
  | 'idle'
  | 'run'
  | 'split_step'
  | 'prep_overhead'
  | 'prep_backhand'
  | 'prep_lunge'
  | 'swing_overhead'
  | 'swing_smash'
  | 'swing_forehand'
  | 'swing_backhand'
  | 'swing_underhand_lunge'
  | 'swing_net_touch'
  | 'swing_serve'
  | 'jump_smash'
  | 'dive'
  | 'celebrate'
  | 'dejected';

export type FootDustType = 'none' | 'step' | 'brake' | 'lunge' | 'jump';

/** M10: stroke variant ('round_head' = round-the-head forehand overhead on the backhand side) */
type StrokeVariant = 'std' | 'round_head';

interface JointPose {
  bodyY: number;
  bodyPitch: number;
  bodyRoll: number;
  bodyYaw: number;
  torsoPitch: number;
  torsoYaw: number;
  torsoRoll: number;
  headPitch: number;
  headYaw: number;
  lShX: number;
  lShY: number;
  lShZ: number;
  lElX: number;
  rShX: number;
  rShY: number;
  rShZ: number;
  rElX: number;
  rElY: number;
  rWristX: number;
  rWristY: number;
  rWristZ: number;
  lHipX: number;
  lHipZ: number;
  lKneeX: number;
  lAnkleX: number;
  lAnkleZ: number;
  rHipX: number;
  rHipZ: number;
  rKneeX: number;
  rAnkleX: number;
  rAnkleZ: number;
}

/** Smooth S-curve acceleration for authentic kinetic-chain racket whip */
function easeWhip(t: number): number {
  const x = THREE.MathUtils.clamp(t, 0, 1);
  // Slow coil entry, explosive peak velocity through contact (t~0.45), smooth deceleration!
  return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
}

/**
 * Contact-aligned stroke timeline (seconds from stroke start). Every stroke is scheduled so that
 * `contact` lands exactly on the physical shuttle contact:
 *   prep (coil) -> forward swing of length `fwd` that accelerates INTO contact -> equally fast
 *   follow-through sweep of length `fwd` -> recovery until `duration`.
 * Elite references: men's overhead forward swing ~183 ms, women's ~211 ms (Towler & King 2023);
 * drives ~100-140 ms; net touches ~60-120 ms.
 */
interface StrokeTiming {
  duration: number;
  contact: number;
  fwd: number;
}

const STROKE_TIMING: Partial<Record<AnimState, StrokeTiming>> = {
  swing_overhead: { duration: 0.76, contact: 0.46, fwd: 0.18 },
  swing_smash: { duration: 0.76, contact: 0.46, fwd: 0.17 },
  jump_smash: { duration: 0.96, contact: 0.44, fwd: 0.17 },
  swing_forehand: { duration: 0.54, contact: 0.25, fwd: 0.12 },
  swing_backhand: { duration: 0.54, contact: 0.25, fwd: 0.12 },
  swing_net_touch: { duration: 0.62, contact: 0.3, fwd: 0.09 },
  swing_underhand_lunge: { duration: 0.66, contact: 0.3, fwd: 0.12 },
  swing_serve: { duration: 0.54, contact: 0.3, fwd: 0.14 },
};

/** Active stroke timing (uses M6 video-calibrated values when M6 is enabled) */
function getEffectiveStrokeTiming(state: AnimState): StrokeTiming | undefined {
  const base = STROKE_TIMING[state];
  if (!base) return undefined;
  if (!motionOn('m6')) return base;
  return M6_TIMING_PARAMS.strokeTiming[state] ?? base;
}

/** M6 video-calibrated forward-swing curve scale for the given stroke state */
function getM6CurveScale(state: AnimState): number {
  if (!motionOn('m6')) return 1;
  switch (state) {
    case 'swing_overhead':
    case 'swing_smash':
    case 'jump_smash':
      return M6_TIMING_PARAMS.overheadForwardScale;
    case 'swing_forehand':
    case 'swing_backhand':
    case 'swing_net_touch':
    case 'swing_underhand_lunge':
      return M6_TIMING_PARAMS.driveForwardScale;
    default:
      return 1;
  }
}

/** Seconds a stroke must start before contact (used by AI / human auto-timing to schedule the swing) */
export function getStrokeLeadTime(state: AnimState): number {
  return getEffectiveStrokeTiming(state)?.contact ?? 0.25;
}

/**
 * Racket sweep parameter u (0..1, 0.5 = contact): cubic ease-in during the forward swing so the
 * racket is FASTEST at contact, then a mirrored cubic ease-out of the same length (C1-continuous
 * peak velocity exactly at contact, then sharp deceleration).
 */
function strokeSweep(tRel: number, fwd: number): number {
  if (tRel <= -fwd) return 0;
  if (tRel < 0) {
    const x = (tRel + fwd) / fwd;
    return 0.5 * x * x * x;
  }
  if (tRel < fwd) {
    const y = 1 - tRel / fwd;
    return 1 - 0.5 * y * y * y;
  }
  return 1;
}

/** M5: head look-at limits relative to the thorax (yaw +-80 deg, pitch +-60 deg) */
const M5_YAW_LIMIT = (80 * Math.PI) / 180;
const M5_PITCH_LIMIT = (60 * Math.PI) / 180;
const _m5v = new THREE.Vector3();
/** N4: the footwork keeps every planted hip-to-ankle distance below this share of the full leg length */
const N4_REACH_FRAC = 0.96;
/** N4: how far ahead (s) a planted foot checks whether the pelvis will leave its reach */
const N4_LOOKAHEAD = 0.06;
/** N4: leg joint angular velocity (rad/s) and acceleration (rad/s^2) limits (N0 limits: 25 rad/s, 2500 rad/s^2) */
const N4_LEG_VEL = 24;
const N4_LEG_ACC = 2400;
/**
 * N2 + N4: after the heel-first lunge strike the lead leg brakes from swing to stance in a few frames
 * (an impact): under the N4 acceleration limit the ankle overshot its anchor by 3-6 cm and the slip
 * re-plant lifted the lead foot again right before contact. For this long (s) after the strike the
 * lead leg keeps only the M3 joint-speed limit.
 */
const N4_LUNGE_STRIKE_S = 0.08;
/** N3: the pelvis starts back this long before the lunge stance target (FootworkPlanner.planRecovery, n3) */
const N3_PUSH_LEAD = 0.14;
/** N4: let the lunge recovery push lift the lead foot early when the pelvis would leave its reach (shortens the lunge stance) */
const N4_LUNGE_EARLY_PUSH = false as boolean;
const n4TmpA = new THREE.Vector3();
const n4TmpB = new THREE.Vector3();
const n4TmpC = new THREE.Vector3();
const r3TmpA = new THREE.Vector3();
const r3TmpB = new THREE.Vector3();
const r3bTmp = new THREE.Vector3();
const r3cPel = new THREE.Vector3();
const r3cHip = new THREE.Vector3();
const r3dPel = new THREE.Vector3();
/** R3b: rear-foot heel rise (world m per heightScale) at full push-off; ball of the foot this far ahead of the ankle */
const R3B_HEEL_MAX = 0.075;
const R3B_BALL = 0.13;
/** R3b: the heel starts to rise once the foot is this far behind the hip and is fully up this far behind (x heightScale) */
const R3B_HEEL_BEHIND = [0.08, 0.34];
/** R3b: leg reach fraction (hip to ankle / 2 L) a running push-off may use: knee ~25 deg at toe-off */
const R3B_REACH_FRAC = 0.975;
/** R3b: pose low-pass of the run (blend rate 18/s): the oscillating upper-body channels lead by this much */
const R3B_LEAD_TAU = 1 / 18;
/** R3b: free / re-plant running steps aim this much further ahead (s of pelvis travel) */
const R3B_EXTRA_LEAD = 0.06;
/** R3b: the N4 predictive re-plant looks this much less far ahead while covering distance (s) */
const R3B_LOOKAHEAD_CUT = 0.025;
/** R3b: swing-path time warp (0 = smoothstep path) */
const R3B_SWING_WARP = 0;
/** R3b: racket-arm ready carry while running (forward run; tunable from the console for pose checks) */
const R3B_RACKET = { shX: -1.0, shZ: -0.4, elX: -1.5, wrX: 0.5 };
if (typeof window !== 'undefined') (window as unknown as { __r3bRacket?: typeof R3B_RACKET }).__r3bRacket = R3B_RACKET;

/** R3b switch: round-2 running gait (only inside the r3 gait) */
function r3bOn(): boolean {
  return motionOn('r3') && motionOn('r3b');
}

/** R3c switch: round-3 running gait (cadence-driven free running, higher pelvis; only inside r3 + r3b) */
function r3cOn(): boolean {
  return motionOn('r3') && motionOn('r3b') && motionOn('r3c');
}
/** R3c: free running uses the cadence gait at or above this speed (m/s) and leaves it below R3C_EXIT_SPEED */
const R3C_MIN_SPEED = 1.6;
const R3C_EXIT_SPEED = 1.25;
/**
 * R3c: running cadence (steps/s) from speed: ~2.7 at 2 m/s, ~2.9 at 3 m/s, ~3.1 at 4 m/s, ~3.3 at 5 m/s
 * (human running 2.6-3.2 steps/s at 3-5 m/s; the BWF rows: 1.2-1.3 m strides at 2.5-3.2 m/s)
 */
function r3cCadence(v: number): number {
  return THREE.MathUtils.clamp(2.35 + 0.19 * v, 2.6, 3.4);
}
/** R3c: stance time (s) from speed (Novacheck 1998: ~0.20-0.25 s at 3-4 m/s; a bit longer at badminton speeds) */
function r3cStance(v: number): number {
  return THREE.MathUtils.clamp(0.33 - 0.035 * v, 0.17, 0.28);
}
/** R3c: share of the contact length the foot lands ahead of its hip (the rest it travels behind before toe-off) */
const R3C_TD_SHARE = 0.45;
/** R3c: half the step width while running (feet near the travel line, x heightScale) */
const R3C_HALF_WIDTH = 0.11;
/** R3c: running pelvis height (x heightScale) at speed: hip-to-ankle ~0.76 L2 -> stance knee ~45-50 deg at mid-stance */
const R3C_PELVIS_Y = 0.85;
/** R3c: a pattern step the N4 re-plant takes early swings at most this much longer to keep its planned landing (s) */
const R3C_EARLY_EXTRA = 0.15;
/** R3c: a planted foot may lift while the other foot is still in the air if that one lands within this (s): flight phase */
const R3C_MAX_FLIGHT = 0.16;
/** R3c: flight time (s) between one foot's push-off and the other's touch-down at full speed (none below 2 m/s) */
const R3C_FLIGHT = 0.07;
/** R3c: longest running swing (s), and how fast (m/s) a swing re-aims its landing */
const R3C_MAX_SWING = 0.4;
const R3C_AIM_RATE = 8;
/** R3c: a running step lands at most this share of the full leg length from its hip (knee ~34 deg at touch-down) */
const R3C_TD_REACH = 0.955;
/** R3c: a foot that has just touched down is not lifted again by the reach checks for this long (s) */
const R3C_SETTLE = 0.05;
/** R3c: how far (x heightScale) the running pelvis may dip below its target to keep a planted foot in reach */
const R3C_DIP = 0.04;

/** R3d switch: round-4 execution of footwork-pattern steps (only inside r3 + r3b + r3c) */
function r3dOn(): boolean {
  return r3cOn() && motionOn('r3d');
}
/** R3d: a running step lands at most this share of the full leg length from its hip (knee ~36 deg at touch-down) */
const R3D_TD_REACH = 0.95;
/** R3d: share of the back reach (heel rise included) a pattern plant is placed inside, for its planned lift */
const R3D_BACK_MARGIN = 0.92;
/** R3d: the N4 predictive lift looks this far (s) past a plant's planned lift when placing it */
const R3D_LIFT_LOOK = 0.04;
/** R3d: shortest stance (s) before a pattern step launches a foot that has just landed, and the shortest swing it leaves */
const R3D_MIN_STANCE = 0.12;
const R3D_MIN_SWING = 0.17;
/** R3d: a pattern step taken early by the N4 re-plant swings at most this much longer than planned (R3c: 0.15 s) */
const R3D_EARLY_EXTRA = 0.12;
/** R3d: pattern running pelvis this much (x heightScale) above the R3c running height (sideways / backward: 0.01) */
const R3D_PELVIS_UP = 0.03;

/** M10: backhand-side contacts at least this x stature high are played round-the-head */
const ROUND_HEAD_MIN_HEIGHT = 1.08;
/** M10 (realism P4): knee / hip absorption after a jump-smash landing before recovery starts (s) */
const JUMP_LAND_BUFFER = 0.13;
function getJumpLandBuffer(): number {
  return motionOn('m6') ? M6_TIMING_PARAMS.jumpLandBuffer : JUMP_LAND_BUFFER;
}
/**
 * N3: split-step hop length (s). N3 makes the split-step state last loaded-foot landing + match a2
 * (M6_TIMING_PARAMS_N3.splitStepDuration ~0.29 s) so the first step lifts ~135 ms after landing; the hop itself
 * keeps its round-1 length and the landed squat is held for the rest.
 */
function splitHopDuration(animDuration: number): number {
  return motionOn('n3') && motionOn('m6') ? M6_TIMING_PARAMS_R1.splitStepDuration : animDuration;
}
/** M10 (realism S7): racket rotation about the handle for the backhand (thumb) grip (rad, ~24 deg) */
const GRIP_BACKHAND_ROT = 0.42;
/** M10 contact IK: half-width of the bell around contact (s, male timing) */
const IK10_HALF = 0.11;
/**
 * Post-contact release of the M10 correction, in units of IK10_HALF: a slow cos^2 release, so the
 * correction adds (almost) no velocity to the follow-through (a symmetric bell gave follow-through
 * peaks equal to the contact peaks on torsoRoll / rWristZ / rShZ). What is left when the stroke hands
 * over is blended out by the M2 transition (releaseContactIKM10).
 */
const IK10_RELEASE = 4;
/**
 * Onset width in units of IK10_HALF: the correction is in place by contact but blends in over the
 * forward swing (~-200 ms), so a correction that opposes the swing (shoulder held back on a drop)
 * does not eat the pre-contact peak of that channel
 */
const IK10_ONSET = 1.8;
/** M10 contact IK: the elbow only covers the last few cm (m) */
const IK10_ELBOW_MAX = 0.03;
const _ikV1 = new THREE.Vector3();
const _ikV2 = new THREE.Vector3();
const _ikV3 = new THREE.Vector3();
const _ikV4 = new THREE.Vector3();
const _ikQ1 = new THREE.Quaternion();
const _ikQ2 = new THREE.Quaternion();
const _UNIT = { x: new THREE.Vector3(1, 0, 0), y: new THREE.Vector3(0, 1, 0), z: new THREE.Vector3(0, 0, 1) };

/**
 * World axis about which changing `obj.rotation[comp]` rotates the joint (three.js Euler: the
 * matrix is R_order[0] * R_order[1] * R_order[2], so outer components act about parent axes).
 */
function eulerAxisWorld(obj: THREE.Object3D, comp: 'x' | 'y' | 'z', out: THREE.Vector3): THREE.Vector3 {
  const q = obj.parent ? obj.parent.getWorldQuaternion(_ikQ1) : _ikQ1.identity();
  for (const ch of obj.rotation.order.toLowerCase() as string) {
    if (ch === comp) break;
    const c = ch as 'x' | 'y' | 'z';
    q.multiply(_ikQ2.setFromAxisAngle(_UNIT[c], obj.rotation[c]));
  }
  return out.copy(_UNIT[comp]).applyQuaternion(q).normalize();
}

/** Signed rotation (rad) about unit axis `a` through `o` that best moves point `p` toward `t` */
function ccdAngle(a: THREE.Vector3, o: THREE.Vector3, p: THREE.Vector3, t: THREE.Vector3): number {
  const vp = _ikV3.subVectors(p, o);
  const vt = _ikV4.subVectors(t, o);
  vp.addScaledVector(a, -vp.dot(a));
  vt.addScaledVector(a, -vt.dot(a));
  if (vp.lengthSq() < 1e-8 || vt.lengthSq() < 1e-8) return 0;
  const cross = vp.clone().cross(vt);
  return Math.atan2(a.dot(cross), vp.dot(vt));
}

function easeOutCubic(t: number): number {
  const x = THREE.MathUtils.clamp(t, 0, 1);
  return 1 - Math.pow(1 - x, 3);
}

function createNeutralPose(scale: number): JointPose {
  return {
    bodyY: 0.72 * scale,
    bodyPitch: 0.24,
    bodyRoll: 0,
    bodyYaw: 0,
    torsoPitch: 0.14,
    torsoYaw: -0.14,
    torsoRoll: 0,
    headPitch: -0.26,
    headYaw: 0.12,
    lShX: -0.54,
    lShY: 0,
    lShZ: 0.42,
    lElX: -0.96,
    rShX: -0.58,
    rShY: 0,
    rShZ: -0.28,
    rElX: -1.04,
    rElY: 0.18,
    rWristX: 0.14,
    rWristY: 0,
    rWristZ: 0.12,
    // Video-accurate low-center wide athletic squat: knees flexed ~100°, feet planted wide beyond shoulders
    lHipX: -0.58,
    lHipZ: 0.24,
    lKneeX: 1.02,
    lAnkleX: -0.44,
    lAnkleZ: -0.14,
    rHipX: -0.44,
    rHipZ: -0.24,
    rKneeX: 0.90,
    rAnkleX: -0.42,
    rAnkleZ: 0.14,
  };
}

/**
 * High-Detail Cel-Shaded 3D Badminton Athlete:
 * - Articulated ankles (heel-strike -> flat-plant -> toe-off, deep lunge heel-plant + inner-toe rear drag!)
 * - Distance-locked stride running (zero treadmill foot-sliding!) with spinal hip/shoulder counter-rotation
 * - Dynamic acceleration forward lean, sharp braking lean, lateral chasse, backward crossover, recovery back-pedal
 * - Multi-stage kinetic-chain racket swings (back-scratch coil, high elbow lead, forearm pronation/supination,
 *   explosive wrist snap, sweeping diagonal follow-through, and smooth 26-segment curved swing trail!)
 */
function smoothstep01(x: number): number {
  const u = Math.min(1, Math.max(0, x));
  return u * u * (3 - 2 * u);
}

export class ProceduralCharacter {
  public readonly id: string;
  public readonly team: TeamSide;
  public readonly slotIndex: 0 | 1;
  public readonly palette: CharacterPalette;
  public readonly root = new THREE.Group();

  // Live physics & locomotion state
  public pos = new THREE.Vector3();
  public vel = new THREE.Vector3();
  private prevVel = new THREE.Vector3();
  private smoothedAccel = new THREE.Vector2();
  public facingYaw = 0;
  public stamina = 100;
  public isHumanControlled = false;
  public splitStepBoostTimer = 0;
  private splitCooldown = 0;
  public diveCooldown = 0;
  public hitCooldown = 0;

  // Animation state
  public animState: AnimState = 'idle';
  public animTimer = 0;
  public animDuration = 0.5;
  private runCycle = 0;
  private prevStepPhase = 0;
  private breathCycle = 0;
  private diveDirX = 0;
  private diveDirZ = 0;
  private pantTimer = 0;
  private lungeSide = 1;
  private strokeAimYawRad = 0;
  private strokeFacePitchRad = 0;
  private pendingDust: FootDustType = 'none';
  private brakeHoldTimer = 0;

  // True World-Space Foot-Lock & 2-Bone Leg IK + Lunge Recoil Hop state!
  public lungeRecoilTimer = 0;
  public lungeRecoilDir = new THREE.Vector2();
  private lungeRecoilFired = false;
  private scissorSwapFired = false;
  /** Seconds into the current stroke animation at which the racket meets the shuttle */
  private strokeContactTime = 0;
  private strokeFwd = 0.15;
  /** True when the stroke was scheduled ahead of contact (AI plan / human auto-timing) */
  private strokeScheduled = false;
  private strokeIkActive = false;
  private jumpHeight = 0.4;
  private lastSwingSyncErr: number | null = null;
  /** Active footwork pattern: planned steps that carry the pelvis (feet lead the body) */
  private footPattern: FootworkPattern | null = null;
  private patternClock = 0;
  private patternNextStep = 0;
  public patternSeq = -1;
  private patternBody = new THREE.Vector3();
  /** M3: shot sequence a recovery pattern was last planned for (one recovery per shot) */
  public recoverySeq = -1;
  /** M3: seconds since the net-lunge heel strike (-1 = not in a lunge stance) */
  private lungeStanceTimer = -1;
  /** M3: the lead foot is on its way into a lunge (lands heel first) */
  private lungeStepInFlight = false;
  /** M3: heel-first -> foot-flat roll after the lunge strike (s left) */
  private heelRollTimer = 0;
  /** M3: pelvis loading dip after a foot strike (event-driven vertical bob) */
  private strikeDipT = 1;
  private strikeDipDur = 0.16;
  private strikeDipDepth = 0;
  private jumpRise = 0.29;
  /** Extreme lateral sideline stretch intensity (0..1) for wide defensive reaches */
  private lateralStretch = 0;
  /** Decoupled upper-body preparation layer (allows legs to keep running/chassing while torso coils!) */
  private upperPrep: 'none' | 'overhead' | 'backhand' | 'lunge' = 'none';
  private upperPrepBlend = 0;
  private legIkBlend = 1.0;
  /** M7 probe: the leg IK actually pinned the feet this frame (false while airborne / diving / celebrating) */
  private footIkSolved = true;
  /** M3: low-passed ankle targets per leg (trailing-drag / stepping offsets and toe yaw switch without pops) */
  private ankleSmooth = new Map<THREE.Object3D, { drag: number; step: number; yaw: number; init: boolean }>();
  /** M3: last leg-IK output per leg (joint-speed limit against one-frame leg snaps) */
  private legIkPrev = new Map<THREE.Object3D, { frame: number; v: number[]; w?: number[] }>();
  /** R3 running gait state: low-passed run-mode weights (chasse, retreat, brake), swing signal, post-strike roll timers */
  private r3 = { wC: 0, wR: 0, wB: 0, swing: 0, init: false, landL: 0, landR: 0, runW: 0 };
  /**
   * R3b state: heel rise of each planted foot (world m) and the foot pitch it had at lift-off (fades out in
   * the swing), the run weight of the round-2 stride, and the previous oscillating upper-body terms (lead)
   */
  private r3b = {
    heelL: 0,
    heelR: 0,
    pitch0L: 0,
    pitch0R: 0,
    w: 0,
    osc: [0, 0, 0, 0, 0, 0, 0, 0] as number[],
    oscInit: false,
    /** swing-path time warp exponent of each foot's current step (1 = the smoothstep path) */
    expL: 1,
    expR: 1,
  };
  /**
   * R3c state: gait clock (s), each foot's last touch-down time on it, and whether free running is
   * currently on the cadence gait (hysteresis between R3C_EXIT_SPEED and R3C_MIN_SPEED)
   */
  private r3c = { clock: 0, landL: -1, landR: -1, on: false, w: 0, endW: 0, intentT: -1, endFade: 1 };
  /** R3: pelvis-yaw rate limiter state */
  private r3YawPrev: { frame: number; v: number; w: number } | null = null;
  private r3YawFrame = 0;
  /** R3: non-racket arm rate limiter state */
  private r3ArmPrev: { frame: number; v: number[]; w: number[] } | null = null;
  private r3ArmFrame = 0;
  /** R3: eased weight of each upper-body approach prep kind while running */
  private r3Up = { overhead: 0, backhand: 0, lunge: 0, side: 1, overheadV: 0, backhandV: 0, lungeV: 0, sideV: 0 };
  /** debug: which leg IK clamps bound on the last solve (bit mask per ankle) */
  private legIkClamp = new Map<THREE.Object3D, number>();
  private legIkFrame = 0;
  private legIkDt = 1 / 60;
  /** N2 + N4: lead leg in the heel-strike window of a net lunge (see N4_LUNGE_STRIKE_S) */
  private n4LungeStrike = false;
  /** M3: the overhead scissor-kick swap is in the air (independent of the stroke state, which may end mid-swap) */
  private scissorInFlight = false;
  /** M3: eased pelvis drop that keeps every planted ankle within leg reach */
  private reachDrop = 0;
  /** N4: pelvis height after the leg IK adjustments on the last frame */
  private n4PrevPelvisY: number | null = null;
  private leftFoot = {
    /** N4: ankle world position solved by the leg IK on the last frame */
    n4Ankle: new THREE.Vector3(),
    n4AnkleOk: false,
    /** N4: ankle travel (m) since this foot was planted */
    n4Travel: 0,
    /** N4: frames this foot has been planted */
    n4Down: 0,
    /** N4: this step's landing may be pulled inside the leg reach of the pelvis at landing */
    n4Clamp: false,
    worldPos: new THREE.Vector3(),
    startPos: new THREE.Vector3(),
    targetPos: new THREE.Vector3(),
    stepping: false,
    progress: 1,
    duration: 0.16,
    liftHeight: 0.13,
    /** M3: height the step started from (a step relaunched in the air does not drop the foot) */
    startY: 0,
    /** M3: horizontal distance (m) the IK left the ankle from this foot's anchor on the last frame */
    resid: 0,
    /** M3: the foot is deliberately dragged this frame (lunge rear-foot drag), so it is not planted */
    dragging: false,
    /** debug (gait probe): what launched the current / last step (see STEP_SRC) */
    src: 0,
    /** R3c: a free-running cadence step that keeps re-aiming its landing at the predicted pelvis */
    r3cAim: false,
    /** R3d: the step may get the N4 landing clamp (not a lunge / stroke stance) once the player runs */
    n4ClampReq: false,
  };
  private rightFoot = {
    /** N4: ankle world position solved by the leg IK on the last frame */
    n4Ankle: new THREE.Vector3(),
    n4AnkleOk: false,
    /** N4: ankle travel (m) since this foot was planted */
    n4Travel: 0,
    /** N4: frames this foot has been planted */
    n4Down: 0,
    /** N4: this step's landing may be pulled inside the leg reach of the pelvis at landing */
    n4Clamp: false,
    worldPos: new THREE.Vector3(),
    startPos: new THREE.Vector3(),
    targetPos: new THREE.Vector3(),
    stepping: false,
    progress: 1,
    duration: 0.16,
    liftHeight: 0.13,
    /** M3: height the step started from (a step relaunched in the air does not drop the foot) */
    startY: 0,
    /** M3: horizontal distance (m) the IK left the ankle from this foot's anchor on the last frame */
    resid: 0,
    /** M3: the foot is deliberately dragged this frame (lunge rear-foot drag), so it is not planted */
    dragging: false,
    /** debug (gait probe): what launched the current / last step (see STEP_SRC) */
    src: 0,
    /** R3c: a free-running cadence step that keeps re-aiming its landing at the predicted pelvis */
    r3cAim: false,
    /** R3d: the step may get the N4 landing clamp (not a lunge / stroke stance) once the player runs */
    n4ClampReq: false,
  };

  // Contact-frame IK target
  private ikTargetWorld = new THREE.Vector3();
  private ikTimer = 0;
  private readonly ikMaxDuration = 0.14;
  private collapsedFromDive = false;
  private recentDiveTimer = 0;

  // M5: head tracks the shuttle (set every frame by BadmintonGame via setLookTarget)
  private lookTarget = new THREE.Vector3();
  private hasLookTarget = false;
  /** 0 = legacy head (faces the net), 1 = full look-at */
  private lookW = 0;
  private lookYaw = 0;
  private lookPitch = 0;
  private lookInit = false;
  /** Smoothed world-space gaze point (smoothing in world space: no lag when the trunk whips) */
  private lookPoint = new THREE.Vector3();
  /** Head locked on the contact point ~100 ms before contact (world-stable through contact) */
  private lookLocked = false;
  private lookLockPoint = new THREE.Vector3();
  /** Non-racket hand pointing at the shuttle during the overhead prep / coil */
  private pointW = 0;
  private pointAimX = 0;
  private pointAimZ = 0;
  private pointAimInit = false;

  // M10: grip state (0 = forehand grip, 1 = backhand thumb grip), racket holder inside the hand
  private gripBlend = 0;
  private gripApplied = 0;
  private racketHolder: THREE.Group | null = null;
  // M10: contact IK as an additive, velocity-preserving correction (solved for the contact pose)
  private ik10 = {
    init: false,
    ramp: 0,
    torsoRoll: 0,
    torsoPitch: 0,
    shX: 0,
    shZ: 0,
    wrX: 0,
    wrZ: 0,
    elX: 0,
    residual: 0,
    /** bell weight applied on the rig last frame (0 = no correction on the rig) */
    appliedW: 0,
  };

  private currentPose: JointPose;
  /** M1: time stretch of the stroke curves (women's forward swing ~15% slower) */
  private strokeCurveScale = 1;
  /** M2: inertialized pose transitions (replaces the per-frame low-pass while m2 is on) */
  private poseInz: PoseInertializer | null = null;
  private poseInzLive = false;
  private inzLastState: AnimState = 'idle';
  private inzLastTimer = 0;

  // Rig joints (+Z = forward, +X = character LEFT, -X = character RIGHT racket arm)
  private bodyPivot = new THREE.Group();
  private torso = new THREE.Group();
  private headGroup = new THREE.Group();
  private ponytailPivot: THREE.Group | null = null;
  private skirtGroup: THREE.Group | null = null;
  private leftShoulder = new THREE.Group();
  private leftElbow = new THREE.Group();
  private rightShoulder = new THREE.Group();
  private rightElbow = new THREE.Group();
  private rightWrist = new THREE.Group();
  private racketGroup = new THREE.Group();
  private racketTipMarker = new THREE.Object3D();
  private racketBaseMarker = new THREE.Object3D();
  private racketCenterMarker = new THREE.Object3D();
  private leftHip = new THREE.Group();
  private leftKnee = new THREE.Group();
  private leftAnkle = new THREE.Group();
  private leftSoleMarker = new THREE.Object3D();
  private rightHip = new THREE.Group();
  private rightKnee = new THREE.Group();
  private rightAnkle = new THREE.Group();
  private rightSoleMarker = new THREE.Object3D();
  private selectionRing: THREE.Mesh;

  // High-resolution 26-segment curved 3D Racket Swing Arc Trail (clean subtle air-streak)
  public readonly swingTrailMesh: THREE.Mesh;
  private swingTrailGeo: THREE.BufferGeometry;
  private swingSamples: Array<{ tip: THREE.Vector3; base: THREE.Vector3; alpha: number }> = [];
  private readonly maxSwingSamples = 26;
  private swingTrailColor = new THREE.Color(0xffffff);
  private swingTrailActive = false;

  private readonly heightScale: number;

  /** Live characters, so setCharacterStyle() applies immediately even while the game is paused */
  private static readonly liveInstances = new Set<WeakRef<ProceduralCharacter>>();
  static {
    onCharacterStyleChange(() => {
      for (const ref of ProceduralCharacter.liveInstances) {
        const c = ref.deref();
        if (!c) {
          ProceduralCharacter.liveInstances.delete(ref);
          continue;
        }
        c.applyCharacterStyle();
        c.syncAvatar(0);
      }
    });
  }

  /** Rigged skinned body driven by this procedural rig (null = original primitive look) */
  private avatar: SkinnedAvatar | null = null;
  private avatarFailed = false;
  private avatarActive = false;
  /** Shot type of the current stroke (picks the clear / drop / ... clip variant) */
  private strokeShot: ShotType | null = null;
  /** M10: variant of the current stroke ('round_head' = round-the-head overhead on the backhand side) */
  private strokeVariant: StrokeVariant = 'std';

  constructor(id: string, team: TeamSide, slotIndex: 0 | 1, palette: CharacterPalette) {
    this.id = id;
    this.team = team;
    this.slotIndex = slotIndex;
    this.palette = palette;
    this.heightScale = palette.gender === 'M' ? 1.07 : 0.98;
    this.facingYaw = team === 'near' ? Math.PI : 0;
    this.currentPose = createNeutralPose(this.heightScale);

    const ringGeo = new THREE.RingGeometry(0.36, 0.43, 36);
    ringGeo.rotateX(-Math.PI / 2);
    const ringMat = new THREE.MeshBasicMaterial({
      color: 0x38bdf8,
      transparent: true,
      opacity: 0.62,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    this.selectionRing = new THREE.Mesh(ringGeo, ringMat);
    this.selectionRing.position.y = 0.015;
    this.selectionRing.visible = false;
    this.root.add(this.selectionRing);

    this.swingTrailGeo = new THREE.BufferGeometry();
    const positions = new Float32Array(this.maxSwingSamples * 2 * 3);
    const colors = new Float32Array(this.maxSwingSamples * 2 * 3);
    const indices: number[] = [];
    for (let i = 0; i < this.maxSwingSamples - 1; i++) {
      const a = i * 2;
      const b = a + 1;
      const c = a + 2;
      const d = a + 3;
      indices.push(a, b, c, b, d, c);
    }
    this.swingTrailGeo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    this.swingTrailGeo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    this.swingTrailGeo.setIndex(indices);
    this.swingTrailMesh = new THREE.Mesh(
      this.swingTrailGeo,
      new THREE.MeshBasicMaterial({
        vertexColors: true,
        transparent: true,
        opacity: 0.42,
        side: THREE.DoubleSide,
        depthWrite: false,
      })
    );
    this.swingTrailMesh.frustumCulled = false;
    this.swingTrailMesh.visible = false;

    this.buildRig();
    this.bodyPivot.scale.setScalar(this.heightScale);
    this.root.add(this.bodyPivot);
    this.applyPoseToJoints(this.currentPose);
    this.snapFeetToIdeal();
    this.applyCharacterStyle();
    this.syncAvatar(0, true);
    ProceduralCharacter.liveInstances.add(new WeakRef(this));
  }

  /**
   * Switch between the skinned model and the original primitive body according to the global
   * character style (`?char=`, localStorage, setCharacterStyle). Falls back to procedural on failure.
   */
  private applyCharacterStyle(): void {
    const wantSkinned = getCharacterStyle() === 'skinned';
    if (wantSkinned && !this.avatar && !this.avatarFailed) {
      try {
        this.avatar = new SkinnedAvatar(
          {
            root: this.root,
            bodyPivot: this.bodyPivot,
            torso: this.torso,
            headGroup: this.headGroup,
            leftShoulder: this.leftShoulder,
            leftElbow: this.leftElbow,
            rightShoulder: this.rightShoulder,
            rightElbow: this.rightElbow,
            rightWrist: this.rightWrist,
            leftHip: this.leftHip,
            leftKnee: this.leftKnee,
            leftAnkle: this.leftAnkle,
            rightHip: this.rightHip,
            rightKnee: this.rightKnee,
            rightAnkle: this.rightAnkle,
            ponytailPivot: this.ponytailPivot,
            skirtGroup: this.skirtGroup,
            racketGroup: this.racketGroup,
          },
          this.palette
        );
        this.root.add(this.avatar.group);
      } catch (err) {
        console.warn('[ProceduralCharacter] skinned model failed to build, using procedural body:', err);
        this.avatarFailed = true;
        if (this.avatar) {
          this.root.remove(this.avatar.group);
          this.avatar.dispose();
        }
        this.avatar = null;
      }
    }
    const active = wantSkinned && this.avatar !== null;
    if (active !== this.avatarActive || !this.avatar) {
      this.avatarActive = active;
      this.avatar?.setActive(active);
    }
  }

  /** Map the procedural animation state onto an avatar clip + phase (0.5 = contact) */
  private computeAvatarDrive(): AvatarDrive {
    const st = this.animState;
    const timing = STROKE_TIMING[st];
    if (timing) {
      const c = Math.max(0.01, this.strokeContactTime);
      const phase =
        this.animTimer < c
          ? 0.5 * (this.animTimer / c)
          : 0.5 + 0.5 * Math.min(1, (this.animTimer - c) / Math.max(0.01, this.animDuration - c));
      let clip: AvatarClipKey;
      switch (st) {
        case 'swing_overhead':
          clip = this.strokeShot === 'drop' ? 'drop' : 'clear';
          break;
        case 'swing_smash':
          clip = 'smash';
          break;
        case 'jump_smash':
          clip = 'jumpSmash';
          break;
        case 'swing_backhand':
          clip = 'backhand';
          break;
        case 'swing_net_touch':
          clip = 'net';
          break;
        case 'swing_underhand_lunge':
          clip = 'lift';
          break;
        case 'swing_serve':
          clip = 'serve';
          break;
        default:
          clip = 'drive';
      }
      return { clip, phase, fast: true };
    }
    const p = Math.min(1, this.animTimer / Math.max(0.01, this.animDuration));
    const loop = (x: number) => ((x % 1) + 1) % 1;
    switch (st) {
      case 'dive':
        return { clip: 'dive', phase: p, fast: true };
      case 'celebrate':
        return { clip: 'celebrate', phase: p, fast: false };
      case 'dejected':
        return { clip: this.collapsedFromDive ? null : 'dejected', phase: p, fast: false };
      case 'split_step':
        return { clip: 'split', phase: p, fast: true };
      case 'prep_overhead':
        return { clip: 'prepOverhead', phase: loop(this.animTimer * 0.7), fast: false };
      case 'prep_backhand':
        return { clip: 'prepBackhand', phase: loop(this.animTimer * 0.7), fast: false };
      case 'prep_lunge':
        return { clip: 'prepLunge', phase: loop(this.animTimer * 0.7), fast: false };
      case 'run':
        if (this.upperPrepBlend > 0.5) {
          const clip: AvatarClipKey =
            this.upperPrep === 'overhead' ? 'prepOverhead' : this.upperPrep === 'backhand' ? 'prepBackhand' : 'prepLunge';
          return { clip, phase: loop(this.animTimer * 0.7), fast: false };
        }
        // R3: the clip's chest yaw (+ at u = 0) peaks when the left foot is ahead (runCycle = pi): contralateral
        if (motionOn('r3')) return { clip: 'run', phase: loop((this.runCycle - Math.PI) / (Math.PI * 2)), fast: false };
        return { clip: 'run', phase: loop(this.runCycle / (Math.PI * 2)), fast: false };
      default:
        return { clip: 'idle', phase: loop(this.breathCycle / (Math.PI * 2)), fast: false };
    }
  }

  /** Drive the skinned model from the (already solved) procedural rig */
  private syncAvatar(dt: number, reset = false): void {
    if (!this.avatar || !this.avatarActive) return;
    if (reset) this.avatar.resetLayer();
    else this.avatar.updateLayer(this.computeAvatarDrive(), dt);
    this.avatar.syncFromRig();
  }

  public dispose(): void {
    if (this.avatar) {
      this.avatar.dispose();
      this.avatar = null;
      this.avatarActive = false;
    }
  }

  private buildRig(): void {
    const p = this.palette;
    const skinMat = createCelMat(p.skin);
    const hairMat = createCelMat(p.hair);
    const jerseyMat = createCelMat(p.jersey);
    const trimMat = createCelMat(p.jerseyTrim);
    const bottomMat = createCelMat(p.bottom);
    const bottomTrimMat = createCelMat(p.bottomTrim);
    const sockMat = createCelMat(0xf8fafc);
    const shoeMat = createCelMat(p.shoes);
    const gumSoleMat = createCelMat(0xd99b52);
    const eyeMat = new THREE.MeshBasicMaterial({ color: 0x111827 });
    const highlightMat = new THREE.MeshBasicMaterial({ color: 0xffffff });

    this.bodyPivot.position.y = 0.82;

    this.torso.position.y = 0.02;
    this.bodyPivot.add(this.torso);

    const chestW = p.gender === 'M' ? 0.34 : 0.28;
    const waistW = p.gender === 'M' ? 0.26 : 0.20;

    const upperChest = new THREE.Mesh(
      new THREE.CylinderGeometry(chestW * 0.55, waistW * 0.54, 0.43, 18),
      jerseyMat
    );
    upperChest.position.y = 0.22;
    upperChest.scale.set(1.0, 1.0, 0.72);
    upperChest.castShadow = true;
    this.torso.add(upperChest);

    const chestCap = new THREE.Mesh(new THREE.SphereGeometry(chestW * 0.52, 16, 10), jerseyMat);
    chestCap.position.set(0, 0.40, 0);
    chestCap.scale.set(1.04, 0.34, 0.70);
    chestCap.castShadow = true;
    this.torso.add(chestCap);

    const collar = new THREE.Mesh(new THREE.TorusGeometry(0.084, 0.015, 10, 20), trimMat);
    collar.rotation.x = Math.PI / 2 + 0.1;
    collar.position.set(0, 0.435, 0.012);
    this.torso.add(collar);

    const stripeGeo = new THREE.BoxGeometry(0.024, 0.35, 0.14);
    const stripeL = new THREE.Mesh(stripeGeo, trimMat);
    stripeL.position.set(chestW * 0.46, 0.21, 0);
    const stripeR = new THREE.Mesh(stripeGeo, trimMat);
    stripeR.position.set(-chestW * 0.46, 0.21, 0);
    this.torso.add(stripeL, stripeR);

    if (p.isSkirt) {
      this.skirtGroup = new THREE.Group();
      this.skirtGroup.position.y = -0.055;
      this.torso.add(this.skirtGroup);

      const baseSkirt = new THREE.Mesh(
        new THREE.CylinderGeometry(0.124, 0.232, 0.275, 24),
        bottomMat
      );
      baseSkirt.scale.set(1.0, 1.0, 0.86);
      baseSkirt.castShadow = true;
      this.skirtGroup.add(baseSkirt);

      const pleatCount = 14;
      const pleatGeo = new THREE.BoxGeometry(0.045, 0.27, 0.028);
      for (let i = 0; i < pleatCount; i++) {
        const ang = (i / pleatCount) * Math.PI * 2;
        const pleat = new THREE.Mesh(pleatGeo, bottomMat);
        const rx = Math.sin(ang) * 0.178;
        const rz = Math.cos(ang) * 0.178 * 0.86;
        pleat.position.set(rx, 0, rz);
        pleat.rotation.y = ang;
        pleat.rotation.x = 0.32;
        pleat.castShadow = true;
        this.skirtGroup.add(pleat);
      }

      const hem = new THREE.Mesh(
        new THREE.CylinderGeometry(0.232, 0.246, 0.030, 24),
        bottomTrimMat
      );
      hem.position.y = -0.130;
      hem.scale.set(1.02, 1.0, 0.88);
      this.skirtGroup.add(hem);
    } else {
      const pelvisMesh = new THREE.Mesh(
        new THREE.CylinderGeometry(0.145, 0.16, 0.19, 16),
        bottomMat
      );
      pelvisMesh.position.y = -0.045;
      pelvisMesh.scale.set(1.05, 1.0, 0.8);
      pelvisMesh.castShadow = true;
      this.torso.add(pelvisMesh);
    }

    // Neck & Head
    const neck = new THREE.Mesh(new THREE.CylinderGeometry(0.043, 0.049, 0.10, 12), skinMat);
    neck.position.y = 0.47;
    this.torso.add(neck);

    this.headGroup.position.set(0, 0.615, 0);
    this.torso.add(this.headGroup);

    const head = new THREE.Mesh(new THREE.SphereGeometry(0.126, 20, 18), skinMat);
    head.scale.set(0.95, 1.04, 0.97);
    head.castShadow = true;
    this.headGroup.add(head);

    const eyeGeo = new THREE.SphereGeometry(0.017, 10, 10);
    const hlGeo = new THREE.SphereGeometry(0.006, 6, 6);
    for (const sx of [-1, 1]) {
      const eye = new THREE.Mesh(eyeGeo, eyeMat);
      eye.scale.set(0.85, 1.25, 0.6);
      eye.position.set(sx * 0.043, 0.006, 0.115);
      const hl = new THREE.Mesh(hlGeo, highlightMat);
      hl.position.set(sx * 0.043 + 0.005, 0.013, 0.122);
      this.headGroup.add(eye, hl);
    }

    const hairCrown = new THREE.Mesh(
      new THREE.SphereGeometry(0.136, 20, 16, 0, Math.PI * 2, 0, Math.PI * 0.66),
      hairMat
    );
    hairCrown.position.set(0, 0.016, -0.008);
    hairCrown.castShadow = true;
    this.headGroup.add(hairCrown);

    const hairBack = new THREE.Mesh(new THREE.SphereGeometry(0.133, 16, 14), hairMat);
    hairBack.position.set(0, -0.014, -0.032);
    hairBack.scale.set(0.98, 1.02, 0.85);
    this.headGroup.add(hairBack);

    for (let b = -2; b <= 2; b++) {
      const bang = new THREE.Mesh(new THREE.ConeGeometry(0.027, 0.082, 8), hairMat);
      bang.rotation.x = Math.PI - 0.25;
      bang.rotation.z = b * 0.12;
      bang.position.set(b * 0.027, 0.055, 0.113 - Math.abs(b) * 0.008);
      this.headGroup.add(bang);
    }

    if (p.hairStyle === 'ponytail') {
      this.ponytailPivot = new THREE.Group();
      this.ponytailPivot.name = 'ponytail-pivot';
      this.ponytailPivot.position.set(0, 0.035, -0.128);
      const tie = new THREE.Mesh(new THREE.SphereGeometry(0.025, 8, 8), trimMat);
      const tailUpper = new THREE.Mesh(new THREE.CapsuleGeometry(0.040, 0.12, 8, 12), hairMat);
      tailUpper.rotation.x = 0.65;
      tailUpper.position.set(0, -0.06, -0.055);
      tailUpper.castShadow = true;
      const tailTip = new THREE.Mesh(new THREE.ConeGeometry(0.040, 0.16, 10), hairMat);
      tailTip.rotation.x = -2.55;
      tailTip.position.set(0, -0.16, -0.11);
      tailTip.castShadow = true;
      this.ponytailPivot.add(tie, tailUpper, tailTip);
      this.headGroup.add(this.ponytailPivot);
    } else if (p.hairStyle === 'bob') {
      for (const sx of [-1, 1]) {
        const sideBob = new THREE.Mesh(new THREE.CapsuleGeometry(0.033, 0.11, 8, 12), hairMat);
        sideBob.position.set(sx * 0.104, -0.04, 0.005);
        sideBob.rotation.z = sx * 0.12;
        sideBob.castShadow = true;
        this.headGroup.add(sideBob);
      }
      const backBob = new THREE.Mesh(
        new THREE.CylinderGeometry(0.126, 0.136, 0.15, 16, 1, false, Math.PI * 0.65, Math.PI * 0.7),
        hairMat
      );
      backBob.position.set(0, -0.045, -0.01);
      this.headGroup.add(backBob);
    } else if (p.hairStyle === 'spiky') {
      for (let i = -2; i <= 2; i++) {
        const spike = new THREE.Mesh(new THREE.ConeGeometry(0.032, 0.095, 7), hairMat);
        spike.position.set(i * 0.036, 0.138, 0.025 - Math.abs(i) * 0.02);
        spike.rotation.z = -i * 0.26;
        spike.rotation.x = 0.22;
        this.headGroup.add(spike);
      }
    }

    if (p.headband !== undefined) {
      const band = new THREE.Mesh(
        new THREE.TorusGeometry(0.132, 0.016, 10, 24),
        createCelMat(p.headband)
      );
      band.rotation.x = Math.PI / 2 - 0.16;
      band.position.set(0, 0.066, 0.002);
      this.headGroup.add(band);
    }

    // Arms
    const shoulderX = chestW * 0.56 + 0.024;
    this.leftShoulder.position.set(shoulderX, 0.39, 0);
    this.rightShoulder.position.set(-shoulderX, 0.39, 0);
    this.torso.add(this.leftShoulder, this.rightShoulder);

    const buildArm = (shoulder: THREE.Group, elbow: THREE.Group, isRight: boolean) => {
      const sleeveCap = new THREE.Mesh(new THREE.SphereGeometry(0.050, 12, 10), jerseyMat);
      sleeveCap.position.y = -0.01;
      shoulder.add(sleeveCap);

      const sleeve = new THREE.Mesh(new THREE.CylinderGeometry(0.048, 0.042, 0.11, 14), jerseyMat);
      sleeve.position.y = -0.055;
      sleeve.castShadow = true;
      shoulder.add(sleeve);

      const sleeveTrim = new THREE.Mesh(new THREE.TorusGeometry(0.042, 0.007, 8, 16), trimMat);
      sleeveTrim.rotation.x = Math.PI / 2;
      sleeveTrim.position.y = -0.11;
      shoulder.add(sleeveTrim);

      const upperArm = new THREE.Mesh(new THREE.CapsuleGeometry(0.031, 0.18, 8, 12), skinMat);
      upperArm.position.y = -0.165;
      upperArm.castShadow = true;
      shoulder.add(upperArm);

      elbow.position.set(0, -0.27, 0);
      shoulder.add(elbow);

      const forearm = new THREE.Mesh(new THREE.CapsuleGeometry(0.026, 0.19, 8, 12), skinMat);
      forearm.position.y = -0.12;
      forearm.castShadow = true;
      elbow.add(forearm);

      if (isRight) {
        const wristband = new THREE.Mesh(
          new THREE.CylinderGeometry(0.029, 0.028, 0.045, 12),
          trimMat
        );
        wristband.position.y = -0.21;
        elbow.add(wristband);
      }

      const hand = new THREE.Mesh(new THREE.SphereGeometry(0.032, 12, 10), skinMat);
      hand.position.y = -0.25;
      elbow.add(hand);

      if (isRight) {
        this.rightWrist.position.set(0, -0.255, 0);
        elbow.add(this.rightWrist);
        this.buildRacket();
        this.rightWrist.add(this.racketGroup);
      }
    };

    buildArm(this.leftShoulder, this.leftElbow, false);
    buildArm(this.rightShoulder, this.rightElbow, true);

    // Legs with articulated Hip -> Knee -> Ankle -> Court Sneaker!
    const hipX = 0.094;
    this.leftHip.position.set(hipX, -0.04, 0);
    this.rightHip.position.set(-hipX, -0.04, 0);
    this.bodyPivot.add(this.leftHip, this.rightHip);

    const buildLeg = (
      hip: THREE.Group,
      knee: THREE.Group,
      ankle: THREE.Group,
      soleMarker: THREE.Object3D
    ) => {
      if (!p.isSkirt) {
        const shortLeg = new THREE.Mesh(
          new THREE.CylinderGeometry(0.072, 0.066, 0.22, 14),
          bottomMat
        );
        shortLeg.position.y = -0.11;
        shortLeg.castShadow = true;
        hip.add(shortLeg);
      }

      const thigh = new THREE.Mesh(new THREE.CapsuleGeometry(0.049, 0.33, 8, 14), skinMat);
      thigh.position.y = -0.21;
      thigh.castShadow = true;
      hip.add(thigh);

      knee.position.set(0, -0.41, 0);
      hip.add(knee);

      const shin = new THREE.Mesh(new THREE.CapsuleGeometry(0.036, 0.27, 8, 14), skinMat);
      shin.position.y = -0.165;
      shin.castShadow = true;
      knee.add(shin);

      const sock = new THREE.Mesh(new THREE.CylinderGeometry(0.036, 0.033, 0.135, 12), sockMat);
      sock.position.y = -0.34;
      knee.add(sock);

      // Articulated Ankle Pivot for heel-strike, toe-off, and rear lunge foot drag!
      ankle.position.set(0, -0.41, 0);
      knee.add(ankle);

      const ankleJoint = new THREE.Mesh(new THREE.SphereGeometry(0.032, 10, 8), sockMat);
      ankle.add(ankleJoint);

      const shoeGroup = new THREE.Group();
      shoeGroup.position.set(0, -0.025, 0.048);

      const shoeUpper = new THREE.Mesh(new THREE.CapsuleGeometry(0.039, 0.125, 8, 12), shoeMat);
      shoeUpper.rotation.x = Math.PI / 2;
      shoeUpper.scale.set(1.05, 1.0, 0.76);
      shoeUpper.castShadow = true;

      const outsole = new THREE.Mesh(new THREE.BoxGeometry(0.086, 0.022, 0.215), gumSoleMat);
      outsole.position.set(0, -0.024, 0.005);
      outsole.castShadow = true;

      const heelStripe = new THREE.Mesh(new THREE.BoxGeometry(0.088, 0.024, 0.06), jerseyMat);
      heelStripe.position.set(0, 0.005, -0.06);

      shoeGroup.add(shoeUpper, outsole, heelStripe);
      ankle.add(shoeGroup);

      soleMarker.position.set(0, -0.056, 0.055);
      ankle.add(soleMarker);
    };

    buildLeg(this.leftHip, this.leftKnee, this.leftAnkle, this.leftSoleMarker);
    buildLeg(this.rightHip, this.rightKnee, this.rightAnkle, this.rightSoleMarker);
  }

  private buildRacket(): void {
    const gripMat = createCelMat(0xf8fafc);
    const coneMat = createCelMat(this.palette.jersey);
    const shaftMat = new THREE.MeshStandardMaterial({
      color: 0x334155,
      metalness: 0.6,
      roughness: 0.3,
    });
    const frameMat = createCelMat(this.palette.racketFrame);

    const holder = new THREE.Group();
    holder.rotation.x = -0.35;
    this.racketHolder = holder;

    const grip = new THREE.Mesh(new THREE.CylinderGeometry(0.015, 0.017, 0.17, 10), gripMat);
    grip.position.y = -0.05;
    holder.add(grip);

    const taperCone = new THREE.Mesh(new THREE.ConeGeometry(0.016, 0.045, 10), coneMat);
    taperCone.position.y = -0.15;
    holder.add(taperCone);

    const shaft = new THREE.Mesh(new THREE.CylinderGeometry(0.0055, 0.0055, 0.27, 8), shaftMat);
    shaft.position.y = -0.28;
    shaft.castShadow = true;
    holder.add(shaft);

    const headFrame = new THREE.Mesh(new THREE.TorusGeometry(0.134, 0.0108, 10, 26), frameMat);
    headFrame.scale.set(0.84, 1.16, 0.65);
    headFrame.position.y = -0.555;
    headFrame.castShadow = true;
    holder.add(headFrame);

    const strings = new THREE.Mesh(
      new THREE.CircleGeometry(0.127, 22),
      new THREE.MeshBasicMaterial({
        color: 0xffffff,
        transparent: true,
        opacity: 0.32,
        side: THREE.DoubleSide,
      })
    );
    strings.scale.set(0.84, 1.16, 1);
    strings.position.y = -0.555;
    holder.add(strings);

    this.racketBaseMarker.position.set(0, -0.39, 0);
    this.racketCenterMarker.position.set(0, -0.555, 0);
    this.racketTipMarker.position.set(0, -0.72, 0);
    holder.add(this.racketBaseMarker, this.racketCenterMarker, this.racketTipMarker);

    this.racketGroup.add(holder);
  }

  public setSelectionVisible(visible: boolean, color = 0x38bdf8): void {
    this.selectionRing.visible = visible;
    (this.selectionRing.material as THREE.MeshBasicMaterial).color.setHex(color);
  }

  public hasFootPattern(): boolean {
    return this.footPattern !== null;
  }

  public getFootPatternGoal(): THREE.Vector3 | null {
    return this.footPattern ? this.footPattern.goal : null;
  }

  public startFootPattern(pattern: FootworkPattern, seq: number): void {
    this.footPattern = pattern;
    this.patternClock = 0;
    this.patternNextStep = 0;
    this.patternSeq = seq;
    if (pattern.recovery) this.recoverySeq = seq;
    else if (m3On()) this.lungeStanceTimer = -1;
  }

  /** M3: the running pattern is a recovery (back to base) pattern */
  public isRecoveryPattern(): boolean {
    return Boolean(this.footPattern?.recovery);
  }

  /**
   * M3: which recovery pattern fits the stroke being finished ('net' lunge, 'rear' overhead with
   * scissor landing, 'side' drive), or null while the stroke is still locked / airborne.
   */
  public getRecoveryKind(): 'net' | 'rear' | 'side' | null {
    if (!STROKE_TIMING[this.animState] || this.animState === 'swing_serve') return null;
    if (this.isLockedInStroke()) return null;
    const tRel = this.animTimer - this.strokeContactTime;
    switch (this.animState) {
      case 'swing_net_touch':
      case 'swing_underhand_lunge':
        return tRel >= this.lungeHoldTime() ? 'net' : null;
      case 'swing_overhead':
      case 'swing_smash':
        // N2: the recovery starts from the front-foot landing after the weight transfer, not at contact
        return !motionOn('n2') || tRel >= N2_OH_LAND ? 'rear' : null;
      case 'jump_smash':
        return tRel > this.jumpRise + (motionOn('m10') ? getJumpLandBuffer() : 0.04) ? 'rear' : null;
      case 'swing_forehand':
      case 'swing_backhand':
        return 'side';
      default:
        return null;
    }
  }

  /** M3: in the absorbing part of a net lunge (from the strike until the push back may start) */
  public isInLungeHold(): boolean {
    if (this.animState !== 'swing_net_touch' && this.animState !== 'swing_underhand_lunge') return false;
    if (motionOn('n2')) return !this.n2LungeRecoilReady();
    return this.animTimer - this.strokeContactTime < this.lungeHoldTime();
  }

  /**
   * N2, free-running push back out of a net lunge (no recovery pattern): not before the knee-flexion
   * peak, and not earlier after the heel strike than round 1 did relative to the stance target
   * (0.22 s of the 0.603 s target), so the stance (read from M6TimingParams) is not cut short.
   */
  private n2LungeRecoilReady(): boolean {
    if (this.animTimer - this.strokeContactTime < N2_LUNGE_STOP) return false;
    if (this.lungeStanceTimer < 0) return true;
    // N2 + N3: with the shorter match stance target (0.44 s) 36.5 % pushed back ~0.16 s after the heel strike
    // and the lead foot lifted at ~0.29 s; like the N3 recovery pattern, the pelvis starts back
    // N3_PUSH_LEAD before the stance target, so the lead foot lifts near the target
    const target = getLungeStanceTarget();
    const wait = motionOn('n3') ? Math.max(target * N2_RECOIL_STANCE_FRAC, target - N3_PUSH_LEAD) : target * N2_RECOIL_STANCE_FRAC;
    return this.lungeStanceTimer >= wait;
  }

  /**
   * Net lunge: seconds after contact until the push back may start. Round 1: 0.16 s of absorption
   * with the pelvis parked; N2: the pelvis brakes through contact and stops at the front-knee
   * flexion peak, then pushes straight back.
   */
  private lungeHoldTime(): number {
    return motionOn('n2') ? N2_LUNGE_STOP : 0.16;
  }

  /** N2: seconds since the current stroke's contact (negative before it), or null outside a stroke */
  public getStrokeTRel(): number | null {
    if (!STROKE_TIMING[this.animState]) return null;
    return this.animTimer - this.strokeContactTime;
  }

  /** N2: the AI times the heel-first lunge step itself (the reactive lunge step is suppressed) */
  public n2LungeStepPending = false;

  /**
   * N2: launch the heel-first lead-foot lunge step so it lands ~100 ms before contact, placed for
   * where the pelvis will stop (not where it is now: it is still moving forward).
   */
  public n2LungeStep(stopX: number, stopZ: number): void {
    const ideal = this.computeIdealFootWorld(false, 0);
    ideal.x += stopX - this.pos.x;
    ideal.z += stopZ - this.pos.z;
    this.stepSrc = 9;
    this.startFootStep(this.rightFoot, ideal, N2_LUNGE_STEP_TIME, 0.12);
    this.lungeStepInFlight = true;
    this.pendingDust = 'lunge';
    this.n2LungeStepPending = false;
  }

  /**
   * M10 (realism P4): 1 = airborne after the jump-smash contact (no steering: keep the take-off
   * velocity), 2 = landing absorption (brake, recovery may not start yet), 0 = free.
   */
  public getLandingHoldPhase(): 0 | 1 | 2 {
    if (!motionOn('m10') || this.animState !== 'jump_smash') return 0;
    const tRel = this.animTimer - this.strokeContactTime;
    if (tRel <= 0) return 0;
    if (tRel < this.jumpRise) return 1;
    return tRel < this.jumpRise + getJumpLandBuffer() ? 2 : 0;
  }

  /** M3: seconds spent in the current net-lunge stance since the heel strike */
  public getLungeStanceTime(): number {
    return Math.max(0, this.lungeStanceTimer);
  }

  public getFootWorld(left: boolean): THREE.Vector3 {
    return (left ? this.leftFoot : this.rightFoot).worldPos.clone().setY(0);
  }

  /**
   * M3: after a split-step landing the leg opposite the movement direction is loaded and pushes
   * the first step (Hsueh). Returns that foot's world position, or null outside the landing window.
   */
  public getLoadedFootWorld(dirX: number, dirZ: number): THREE.Vector3 | null {
    if (this.splitStepBoostTimer <= 0) return null;
    const dl = Math.hypot(dirX, dirZ);
    if (dl < 1e-3) return null;
    const dot = (f: typeof this.leftFoot) => ((f.worldPos.x - this.pos.x) * dirX + (f.worldPos.z - this.pos.z) * dirZ) / dl;
    const f = dot(this.leftFoot) <= dot(this.rightFoot) ? this.leftFoot : this.rightFoot;
    return f.worldPos.clone().setY(0);
  }

  public abortFootPattern(): void {
    this.footPattern = null;
  }

  /**
   * Advance the footwork pattern: launch each planned step on time and move the pelvis along the
   * pattern. Returns the pelvis ground position, or null when no pattern is running.
   */
  public advanceFootPattern(dt: number): THREE.Vector3 | null {
    const pat = this.footPattern;
    if (!pat) return null;
    this.patternClock += dt;
    const m3 = m3On();
    while (this.patternNextStep < pat.steps.length && pat.steps[this.patternNextStep].start <= this.patternClock) {
      const st = pat.steps[this.patternNextStep];
      const foot = st.foot === 'L' ? this.leftFoot : this.rightFoot;
      // M3 (re-planned while moving): let a foot that is still in the air land before relaunching it
      if (m3 && foot.stepping && foot.progress < 0.9 && this.patternClock - st.start < 0.12) break;
      // R3d: a foot that has just landed keeps a minimum stance before the pattern launches it again (planned
      // stances of 0.04-0.09 s read as a hop); the step keeps its planned landing time with a shorter swing
      // (not the pattern's first step: that one is the split-step / re-plan start and keeps its timing)
      if (
        r3dOn() &&
        !foot.stepping &&
        st.kind !== 'lunge' &&
        st !== pat.steps[0] &&
        this.r3cSinceLand(foot) < R3D_MIN_STANCE &&
        st.start + st.duration - this.patternClock > R3D_MIN_SWING
      ) {
        break;
      }
      if (motionOn('n4') && (st as { n4Done?: boolean }).n4Done) {
        // N4: this step was already taken early (predictive re-plant)
        this.patternNextStep++;
        continue;
      }
      this.stepSrc = 1;
      this.startFootStep(foot, this.r3cPatternTarget(pat, st), Math.max(0.09, st.duration - (this.patternClock - st.start)), st.lift, st.kind !== 'lunge');
      if (st.kind === 'lunge') {
        this.pendingDust = 'lunge';
        if (m3 && st.foot === 'R') this.lungeStepInFlight = true;
      }
      // the lead foot leaving the floor ends the lunge stance
      if (m3 && pat.recovery && st.kind === 'push') this.lungeStanceTimer = -1;
      this.patternNextStep++;
    }
    const done = samplePatternBody(pat, this.patternClock, this.patternBody);
    if (done) this.footPattern = null;
    return this.patternBody;
  }

  /** Top-speed factor from fatigue only (split timing now sharpens the first step instead of top speed) */
  public getSpeedMultiplier(): number {
    return 0.78 + 0.22 * Math.min(1, this.stamina / 65);
  }

  /**
   * M3 free-running step pulse (footwork patterns carry their own per-step profile): factor on the
   * desired running speed, lowest when the stepping foot lands / both feet are down (loading) and
   * highest at mid-swing (push-off), ~1 on average over a step. The movement integrator still bounds
   * acceleration and braking, so the pulse never raises acceleration above MoveLimits.
   * Returns 1 when M3 is off or outside free running.
   */
  public getStepPulse(): number {
    if (!m3On() || this.animState !== 'run' || this.footPattern) return 1;
    const A = 0.09;
    const lf = this.leftFoot;
    const rf = this.rightFoot;
    const active = lf.stepping && (!rf.stepping || lf.progress < rf.progress) ? lf : rf.stepping ? rf : null;
    if (!active) return 1 - A;
    return 1 - A * Math.cos(2 * Math.PI * active.progress);
  }

  /**
   * Step-by-step badminton velocity impulse modulation:
   * - Explosive burst during foot push-off & lunge recoil hop
   * - Crisp load/plant trough on foot strike, split-step drop, & hard braking!
   */
  public getStepImpulseMultiplier(): number {
    if (this.lungeRecoilTimer > 0) return 1.38;
    if (this.brakeHoldTimer > 0) return 0.68;
    if (this.animState === 'split_step') {
      const p = this.animTimer / Math.max(0.01, splitHopDuration(this.animDuration));
      return p < 0.55 ? 0.62 : 1.18;
    }
    if (
      this.animState === 'swing_net_touch' ||
      this.animState === 'swing_underhand_lunge'
    ) {
      // The lunge IS the last step into contact; the body plants only after the racket meets the shuttle
      const tRel = this.animTimer - this.strokeContactTime;
      return tRel < 0 ? 1.0 : tRel < this.lungeHoldTime() ? 0.42 : 1.15;
    }
    const active = this.leftFoot.stepping
      ? this.leftFoot
      : this.rightFoot.stepping
        ? this.rightFoot
        : null;
    if (!active) return 0.86; // Double-stance brief load beat
    // Push-off surge in first half of step -> crisp plant slowdown at touchdown!
    if (active.progress < 0.55) return 1.22;
    if (active.progress > 0.82) return 0.78;
    return 1.04;
  }

  /**
   * Telemetry: seconds between "now" and the animation phase where the racket visually meets the shuttle.
   * Positive = the visual contact is still ahead (swing late), negative = already past (swing early).
   */
  public getSwingSyncError(): number | null {
    return this.lastSwingSyncErr;
  }

  /** Telemetry: how far the pelvis is lifted above the neutral standing height (m) */
  public getPelvisLift(): number {
    return this.currentPose.bodyY - 0.72 * this.heightScale;
  }

  /**
   * Telemetry (M7 motion recorder / stick-figure overlay, `src/debug/`). Read-only snapshot of what the
   * rig shows right now: every JointPose channel read back from the joints (so contact IK / leg IK /
   * head tracking are included), the stroke clock relative to contact, pelvis + feet in world space and
   * whether each foot is planted (locked). `withJoints` adds world positions for a skeleton overlay.
   * Only refreshes world matrices; changes no animation state.
   */
  public getMotionProbe(withJoints = false) {
    this.root.updateMatrixWorld(true);
    const wp = (o: THREE.Object3D, lx = 0, ly = 0, lz = 0): { x: number; y: number; z: number } => {
      const v = new THREE.Vector3(lx, ly, lz).applyMatrix4(o.matrixWorld);
      return { x: v.x, y: v.y, z: v.z };
    };
    const pose: Record<string, number> = { ...(this.currentPose as unknown as Record<string, number>) };
    const rig: Array<[string, THREE.Object3D, 'x' | 'y' | 'z']> = [
      ['bodyPitch', this.bodyPivot, 'x'], ['bodyYaw', this.bodyPivot, 'y'], ['bodyRoll', this.bodyPivot, 'z'],
      ['torsoPitch', this.torso, 'x'], ['torsoYaw', this.torso, 'y'], ['torsoRoll', this.torso, 'z'],
      ['headPitch', this.headGroup, 'x'], ['headYaw', this.headGroup, 'y'],
      ['lShX', this.leftShoulder, 'x'], ['lShY', this.leftShoulder, 'y'], ['lShZ', this.leftShoulder, 'z'],
      ['lElX', this.leftElbow, 'x'],
      ['rShX', this.rightShoulder, 'x'], ['rShY', this.rightShoulder, 'y'], ['rShZ', this.rightShoulder, 'z'],
      ['rElX', this.rightElbow, 'x'], ['rElY', this.rightElbow, 'y'],
      ['rWristX', this.rightWrist, 'x'], ['rWristY', this.rightWrist, 'y'], ['rWristZ', this.rightWrist, 'z'],
      ['lHipX', this.leftHip, 'x'], ['lHipZ', this.leftHip, 'z'], ['lKneeX', this.leftKnee, 'x'],
      ['lAnkleX', this.leftAnkle, 'x'], ['lAnkleZ', this.leftAnkle, 'z'],
      ['rHipX', this.rightHip, 'x'], ['rHipZ', this.rightHip, 'z'], ['rKneeX', this.rightKnee, 'x'],
      ['rAnkleX', this.rightAnkle, 'x'], ['rAnkleZ', this.rightAnkle, 'z'],
    ];
    for (const [k, o, ax] of rig) pose[k] = o.rotation[ax];
    pose.bodyY = this.bodyPivot.position.y;
    // A foot counts as locked only when the leg IK really pinned it this frame (the airborne / dive /
    // celebration branch skips the IK while legIkBlend is still fading out)
    const planted = this.legIkBlend > 0.5 && this.footIkSolved;
    const foot = (f: typeof this.leftFoot, ankle: THREE.Object3D, sole: THREE.Object3D) => ({
      ankle: wp(ankle),
      sole: wp(sole),
      anchor: { x: f.worldPos.x, y: f.worldPos.y, z: f.worldPos.z },
      stepping: f.stepping,
      dragging: f.dragging,
      locked: planted && !f.stepping && !f.dragging,
      resid: f.resid,
      ikClamp: this.legIkClamp.get(ankle) ?? 0,
    });
    return {
      state: this.animState as AnimState,
      animTimer: this.animTimer,
      tRelToContact: STROKE_TIMING[this.animState] ? this.animTimer - this.strokeContactTime : null,
      pattern: this.footPattern !== null,
      legIkBlend: this.legIkBlend,
      facingYaw: this.facingYaw,
      pose,
      pelvis: wp(this.bodyPivot),
      vel: { x: this.vel.x, z: this.vel.z },
      feet: {
        l: foot(this.leftFoot, this.leftAnkle, this.leftSoleMarker),
        r: foot(this.rightFoot, this.rightAnkle, this.rightSoleMarker),
      },
      racketTip: wp(this.racketTipMarker),
      // N0 measurement only (no effect on motion): racket-head centre and racket shoulder for head-height metrics
      racketCenter: wp(this.racketCenterMarker),
      rShoulder: wp(this.rightShoulder),
      joints: withJoints
        ? {
            pelvis: wp(this.bodyPivot),
            chest: wp(this.torso, 0, 0.39, 0),
            neck: wp(this.headGroup),
            head: wp(this.headGroup, 0, 0.16, 0),
            lShoulder: wp(this.leftShoulder),
            lElbow: wp(this.leftElbow),
            lHand: wp(this.leftElbow, 0, -0.25, 0),
            rShoulder: wp(this.rightShoulder),
            rElbow: wp(this.rightElbow),
            rWrist: wp(this.rightWrist),
            racketBase: wp(this.racketBaseMarker),
            racketTip: wp(this.racketTipMarker),
            lHip: wp(this.leftHip),
            lKnee: wp(this.leftKnee),
            lAnkle: wp(this.leftAnkle),
            lSole: wp(this.leftSoleMarker),
            rHip: wp(this.rightHip),
            rKnee: wp(this.rightKnee),
            rAnkle: wp(this.rightAnkle),
            rSole: wp(this.rightSoleMarker),
          }
        : null,
    };
  }

  /**
   * Body-height based contact heights (m). Elite contact heights are ~159% (men) / ~144% (women) of
   * stature for jump smashes (Towler & King 2023); standing overhead reach is that minus the jump.
   */
  public getStature(): number {
    return this.palette.gender === 'M' ? 1.8 : 1.66;
  }

  public getJumpHeight(): number {
    return this.palette.gender === 'M' ? 0.44 : 0.24;
  }

  /** Highest comfortable standing overhead contact (racket arm fully extended) */
  public getOverheadReach(): number {
    const ratio = this.palette.gender === 'M' ? 1.59 : 1.47;
    return this.getStature() * ratio - this.getJumpHeight() * 0.85;
  }

  public getPowerMultiplier(): number {
    return 0.84 + 0.16 * Math.min(1, this.stamina / 60);
  }

  public drainStamina(amount: number): void {
    this.stamina = Math.max(0, this.stamina - amount);
  }

  public recoverStamina(amount: number): void {
    this.stamina = Math.min(100, this.stamina + amount);
  }

  private isInStrokeAnimation(): boolean {
    return (
      this.animState === 'swing_overhead' ||
      this.animState === 'swing_smash' ||
      this.animState === 'swing_forehand' ||
      this.animState === 'swing_backhand' ||
      this.animState === 'swing_underhand_lunge' ||
      this.animState === 'swing_net_touch' ||
      this.animState === 'swing_serve' ||
      this.animState === 'jump_smash' ||
      this.animState === 'dive' ||
      this.animState === 'celebrate' ||
      this.animState === 'dejected'
    );
  }

  /** Unlocks late follow-through (>=72%) on normal strokes so players flow straight into recovery footwork & split-steps! */
  public isLockedInStroke(): boolean {
    if (!this.isInStrokeAnimation()) return false;
    if (
      this.animState === 'dive' ||
      this.animState === 'celebrate' ||
      this.animState === 'dejected'
    ) {
      return true;
    }
    if (STROKE_TIMING[this.animState]) {
      // Locked from the coil until just after contact, then free to flow into recovery footwork
      // M10 (P4): a jump smash stays locked through the flight and the landing absorption
      if (this.animState === 'jump_smash' && motionOn('m10')) {
        return this.animTimer < this.strokeContactTime + this.jumpRise + getJumpLandBuffer();
      }
      // N2: a braking net lunge hands over to the push back at the front-knee flexion peak
      if (motionOn('n2') && (this.animState === 'swing_net_touch' || this.animState === 'swing_underhand_lunge')) {
        return this.animTimer < this.strokeContactTime + Math.min(0.12, this.lungeHoldTime());
      }
      return this.animTimer < this.strokeContactTime + 0.12;
    }
    return this.animTimer < this.animDuration * 0.72;
  }

  /** Seconds relative to this stroke's contact (negative = before contact) */
  public getStrokeTimeToContact(): number {
    return this.strokeContactTime - this.animTimer;
  }

  public setApproachPrep(prep: 'none' | 'overhead' | 'backhand' | 'lunge', sideSign = 1): void {
    if (this.isLockedInStroke() || this.animState === 'split_step') {
      this.upperPrep = 'none';
      return;
    }
    // M3: a stroke animation owns its side until it ends. The game calls this every frame once the
    // stroke unlocks (contact + 0.12 s), usually with 'none' / side +1, which used to flip a backhand-side
    // lunge to the forehand side mid-follow-through (0.6-0.8 rad torso pop, facing target jump)
    if (!(m3On() && (prep === 'none' || STROKE_TIMING[this.animState]))) this.lungeSide = sideSign;
    this.upperPrep = prep;

    // Upper/Lower Body Separation:
    // While actively moving or running a FootworkPattern, keep animState = 'run' so legs keep
    // chassing/stepping cleanly while the upper body smoothly coils via applyUpperBodyPrepLayer()!
    const isMoving = Math.hypot(this.vel.x, this.vel.z) > 0.45 || this.footPattern !== null;
    if (prep === 'none' || isMoving) {
      if (
        this.animState === 'prep_overhead' ||
        this.animState === 'prep_backhand' ||
        this.animState === 'prep_lunge'
      ) {
        this.animState = isMoving ? 'run' : 'idle';
      }
      return;
    }
    const target: AnimState =
      prep === 'overhead' ? 'prep_overhead' : prep === 'backhand' ? 'prep_backhand' : 'prep_lunge';
    if (this.animState !== target) {
      this.animState = target;
      this.animTimer = 0;
    }
  }

  /**
   * Split step: hop right on the opponent's contact (~130 ms in the air) and land wide (~0.5 x stature).
   * When the shuttle's direction is already known, land asymmetrically: the foot AWAY from the
   * movement direction lands first and loads (it pushes), the other foot lands a beat later,
   * already turned/shifted toward the target (Hsueh; PLoS ONE split-step study).
   */
  public triggerSplitStep(drain = true, moveDirX = 0, moveDirZ = 0): boolean {
    if (this.isLockedInStroke() || this.splitCooldown > 0) return false;
    this.splitCooldown = 0.3;
    this.splitStepBoostTimer = 0.45; // first-step acceleration window after landing
    if (drain) this.drainStamina(2.5);
    this.animState = 'split_step';
    this.animTimer = 0;
    this.animDuration = 0.2;
    if (motionOn('m6')) this.animDuration = M6_TIMING_PARAMS.splitStepDuration;
    this.pendingDust = 'step';

    const baseYaw = this.team === 'near' ? Math.PI : 0;
    const charLeftX = Math.cos(baseYaw);
    const charLeftZ = -Math.sin(baseYaw);
    const halfWidth = this.getStature() * footworkParams(this.palette.gender).splitHalfWidth;
    const dirLen = Math.hypot(moveDirX, moveDirZ);
    // +1 = moving toward the character's left, -1 = toward the right, 0 = unknown
    const lateral = dirLen > 0.2 ? (moveDirX * charLeftX + moveDirZ * charLeftZ) / dirLen : 0;
    const shiftX = dirLen > 0.2 ? (moveDirX / dirLen) * 0.12 : 0;
    const shiftZ = dirLen > 0.2 ? (moveDirZ / dirLen) * 0.12 : 0;
    const leftLoads = lateral < -0.3; // moving right -> left foot pushes
    const rightLoads = lateral > 0.3;
    this.startFootStep(
      this.leftFoot,
      new THREE.Vector3(
        this.pos.x + charLeftX * halfWidth + (leftLoads ? 0 : shiftX),
        0,
        this.pos.z + charLeftZ * halfWidth + (leftLoads ? 0 : shiftZ)
      ),
      leftLoads ? 0.15 : rightLoads ? 0.19 : 0.17,
      0.12
    );
    this.startFootStep(
      this.rightFoot,
      new THREE.Vector3(
        this.pos.x - charLeftX * halfWidth + (rightLoads ? 0 : shiftX),
        0,
        this.pos.z - charLeftZ * halfWidth + (rightLoads ? 0 : shiftZ)
      ),
      rightLoads ? 0.15 : leftLoads ? 0.19 : 0.17,
      0.12
    );
    return true;
  }

  /**
   * M10 (realism S6): a high contact on the backhand side is played round-the-head (forehand
   * overhead, racket behind the head, trunk bent to the left) instead of a high backhand.
   * Needs the contact height: without it (callers that do not know it) the legacy choice stays.
   */
  private wantsRoundHead(shotType: ShotType, isBackhand: boolean, isUnderhand: boolean, contactY?: number): boolean {
    if (!motionOn('m10') || !isBackhand || isUnderhand || contactY === undefined) return false;
    if (shotType !== 'smash' && shotType !== 'clear' && shotType !== 'drop') return false;
    return contactY >= this.getStature() * ROUND_HEAD_MIN_HEIGHT;
  }

  /** Pick the stroke animation for a shot (shared by scheduled and immediate swings) */
  private resolveStrokeState(
    shotType: ShotType,
    isBackhand: boolean,
    isJumpSmash: boolean,
    isUnderhand: boolean,
    contactY?: number
  ): { state: AnimState; trail: number; dust: FootDustType; variant: StrokeVariant } {
    if (isJumpSmash && !isUnderhand) return { state: 'jump_smash', trail: 0xfef9c3, dust: 'jump', variant: 'std' };
    if (shotType === 'serve') return { state: 'swing_serve', trail: 0xffffff, dust: 'none', variant: 'std' };
    if (isUnderhand) {
      return shotType === 'net' || shotType === 'drop'
        ? { state: 'swing_net_touch', trail: 0xf8fafc, dust: 'lunge', variant: 'std' }
        : { state: 'swing_underhand_lunge', trail: 0xffffff, dust: 'lunge', variant: 'std' };
    }
    const variant: StrokeVariant = this.wantsRoundHead(shotType, isBackhand, isUnderhand, contactY) ? 'round_head' : 'std';
    if (shotType === 'smash') return { state: 'swing_smash', trail: 0xffffff, dust: 'jump', variant };
    if (shotType === 'clear' || shotType === 'drop') {
      // Round-the-head is a forehand overhead: swing_overhead timing (contact 0.46 s) for the AI lead
      return {
        state: isBackhand && variant === 'std' ? 'swing_backhand' : 'swing_overhead',
        trail: 0xffffff,
        dust: 'none',
        variant,
      };
    }
    return { state: isBackhand ? 'swing_backhand' : 'swing_forehand', trail: 0xffffff, dust: 'brake', variant: 'std' };
  }

  /**
   * Lead time (s) the stroke for this shot needs before contact. `contactY` (contact height, m)
   * lets M10 pick the round-the-head variant (its timing is swing_overhead's).
   */
  public getLeadTimeFor(
    shotType: ShotType,
    isBackhand: boolean,
    isJumpSmash: boolean,
    isUnderhand: boolean,
    contactY?: number
  ): number {
    return getStrokeLeadTime(this.resolveStrokeState(shotType, isBackhand, isJumpSmash, isUnderhand, contactY).state);
  }

  /** M10: the current overhead is played round-the-head */
  private isRoundHead(): boolean {
    return (
      this.strokeVariant === 'round_head' &&
      motionOn('m10') &&
      (this.animState === 'swing_overhead' || this.animState === 'swing_smash')
    );
  }

  /** Curve table of the current stroke (M10 variants map onto their own tables) */
  private curveKind(): StrokeKind {
    if (this.isRoundHead()) return this.animState === 'swing_smash' ? 'swing_round_head_smash' : 'swing_round_head';
    return this.animState as StrokeKind;
  }

  private applyStrokeFace(faceContact?: RacketFaceContact): void {
    this.strokeAimYawRad = faceContact
      ? THREE.MathUtils.clamp(THREE.MathUtils.degToRad(faceContact.yawDeg), -0.85, 0.85)
      : 0;
    this.strokeFacePitchRad = faceContact
      ? THREE.MathUtils.clamp(THREE.MathUtils.degToRad(faceContact.pitchDeg), -0.45, 1.05)
      : 0;
  }

  private startStrokeAnim(state: AnimState, isBackhand: boolean, variant: StrokeVariant = 'std'): void {
    const tm = getEffectiveStrokeTiming(state)!;
    const femaleSlow = this.palette.gender === 'F' ? 1.1 : 1.0;
    this.animState = state;
    this.strokeVariant = variant;
    this.releaseContactIKM10();
    this.ik10.init = false;
    this.ik10.ramp = 0;
    this.animDuration = tm.duration;
    this.strokeContactTime = tm.contact;
    this.strokeFwd = tm.fwd * femaleSlow;
    this.strokeCurveScale = strokeTimeScaleFor(this.palette.gender) * getM6CurveScale(state);
    this.lungeSide = isBackhand ? -1 : 1;
    this.lungeRecoilFired = false;
    this.scissorSwapFired = false;
    if (state === 'jump_smash') {
      // Take off so the apex of the jump coincides with contact: rise time = sqrt(2h/g)
      this.jumpHeight = this.getJumpHeight();
      this.jumpRise = Math.sqrt((2 * this.jumpHeight) / 9.81);
    }
  }

  /**
   * Schedule a stroke ahead of contact so the swing's contact frame lands exactly on the
   * physical hit (coil -> accelerate into the shuttle -> follow-through).
   */
  public beginStroke(opts: {
    shotType: ShotType;
    isBackhand: boolean;
    isJumpSmash: boolean;
    isUnderhand: boolean;
    timeToContact: number;
    faceContact?: RacketFaceContact;
    contactWorldPos?: THREE.Vector3;
  }): void {
    const res = this.resolveStrokeState(
      opts.shotType,
      opts.isBackhand,
      opts.isJumpSmash,
      opts.isUnderhand,
      opts.contactWorldPos?.y
    );
    this.startStrokeAnim(res.state, opts.isBackhand, res.variant);
    this.strokeShot = opts.shotType;
    this.animTimer = Math.max(0, this.strokeContactTime - Math.max(0, opts.timeToContact));
    this.strokeScheduled = true;
    this.applyStrokeFace(opts.faceContact);
    this.swingTrailColor.setHex(res.trail);
    this.swingSamples.length = 0;
    this.swingTrailActive = true;
    this.strokeIkActive = Boolean(opts.contactWorldPos);
    if (opts.contactWorldPos) {
      this.ikTargetWorld.copy(opts.contactWorldPos);
      const latReach = Math.abs(opts.contactWorldPos.x - this.pos.x);
      this.lateralStretch = THREE.MathUtils.clamp((latReach - 0.62) / 0.52, 0, 1);
    } else {
      this.lateralStretch = 0;
    }
    this.ikTimer = 0;
    if (res.state === 'swing_net_touch' || res.state === 'swing_underhand_lunge') this.pendingDust = 'lunge';
  }

  /** Cancel a scheduled stroke that will not reach contact (shuttle never arrived) */
  public cancelScheduledStroke(): void {
    if (!this.strokeScheduled) return;
    this.strokeScheduled = false;
    this.strokeIkActive = false;
    this.lateralStretch = 0;
    if (this.animTimer < this.strokeContactTime && STROKE_TIMING[this.animState]) {
      this.animState = Math.hypot(this.vel.x, this.vel.z) > 0.35 ? 'run' : 'idle';
      this.animTimer = 0;
      this.swingTrailActive = false;
    }
  }

  /** Called on the physical contact frame (the shuttle is launched now) */
  public triggerSwing(
    shotType: ShotType,
    isBackhand: boolean,
    isJumpSmash: boolean,
    contactY = 1.6,
    faceContact?: RacketFaceContact,
    contactWorldPos?: THREE.Vector3,
    isBlackFlash = false
  ): void {
    this.hitCooldown = 0.25;
    this.strokeShot = shotType;
    const isUnderhand = faceContact ? faceContact.isUnderhand : contactY < 1.28;
    const res = this.resolveStrokeState(shotType, isBackhand, isJumpSmash, isUnderhand, contactY);

    const syncedSchedule =
      this.strokeScheduled &&
      Boolean(STROKE_TIMING[this.animState]) &&
      Math.abs(this.animTimer - this.strokeContactTime) < 0.16;
    this.lastSwingSyncErr = syncedSchedule
      ? this.strokeContactTime - this.animTimer
      : this.strokeFwd * 0.35;

    if (!syncedSchedule) {
      // Unscheduled (late reflex / fallback): enter the stroke just before contact so the whip still reads
      this.startStrokeAnim(res.state, isBackhand, res.variant);
      this.animTimer = Math.max(0, this.strokeContactTime - this.strokeFwd * 0.35);
      this.swingSamples.length = 0;
      if (res.dust !== 'none') this.pendingDust = res.dust;
    }
    this.strokeScheduled = false;
    this.animTimer = syncedSchedule ? this.strokeContactTime : this.animTimer;
    this.swingTrailActive = true;
    this.swingTrailColor.setHex(isBlackFlash && (res.state === 'jump_smash' || res.state === 'swing_smash') ? 0xf43f5e : res.trail);
    if (res.state === 'jump_smash' || res.state === 'swing_smash') this.pendingDust = 'jump';
    const prevAim = this.strokeAimYawRad;
    const prevPitch = this.strokeFacePitchRad;
    this.applyStrokeFace(faceContact);
    if (
      syncedSchedule &&
      motionOn('m1') &&
      motionOn('m2') &&
      this.poseInz &&
      this.poseInzLive &&
      (Math.abs(this.strokeAimYawRad - prevAim) > 1e-4 || Math.abs(this.strokeFacePitchRad - prevPitch) > 1e-4)
    ) {
      // The real racket face at contact differs from the one the stroke was scheduled with: the curve
      // offsets (aim / face, net-lunge rElY mirror) would change in one frame (up to 0.6 rad rElY pops),
      // so blend into the new face
      this.poseInz.requestTransition(0.12);
    }

    if (contactWorldPos) {
      this.ikTargetWorld.copy(contactWorldPos);
      this.strokeIkActive = true;
      const latReach = Math.abs(contactWorldPos.x - this.pos.x);
      this.lateralStretch = Math.max(
        this.lateralStretch,
        THREE.MathUtils.clamp((latReach - 0.62) / 0.52, 0, 1)
      );
    }
    this.ikTimer = 0;
  }

  public triggerDive(
    dirX: number,
    dirZ: number,
    contactWorldPos?: THREE.Vector3,
    stayCollapsed = false
  ): void {
    const len = Math.max(0.01, Math.hypot(dirX, dirZ));
    this.diveDirX = dirX / len;
    this.diveDirZ = dirZ / len;
    this.animState = 'dive';
    this.animDuration = 0.92;
    this.animTimer = contactWorldPos ? this.animDuration * 0.14 : 0;
    this.diveCooldown = 1.05;
    this.recentDiveTimer = 1.35;
    this.strokeScheduled = false;
    this.strokeIkActive = false;
    this.footPattern = null;
    this.lateralStretch = 0;
    this.upperPrep = 'none';
    this.collapsedFromDive = stayCollapsed;
    this.hitCooldown = 0.36;
    this.drainStamina(15);
    this.swingSamples.length = 0;
    this.swingTrailActive = true;
    this.swingTrailColor.setHex(0xffffff);
    this.pendingDust = 'lunge';
    if (contactWorldPos) {
      this.ikTargetWorld.copy(contactWorldPos);
      this.ikTimer = 0.16;
    }
  }

  public triggerCelebration(won: boolean): void {
    // If loser just dove for the final shot, stay collapsed flat on the green mat like the video!
    this.collapsedFromDive = !won && (this.animState === 'dive' || this.recentDiveTimer > 0);
    this.animState = won ? 'celebrate' : 'dejected';
    this.animTimer = 0;
    this.animDuration = 2.4;
    this.swingTrailActive = false;
    this.ikTimer = 0;
    this.strokeScheduled = false;
    this.strokeIkActive = false;
    this.upperPrep = 'none';
  }

  public resetPose(x: number, z: number): void {
    this.pos.set(x, 0, z);
    this.vel.set(0, 0, 0);
    this.prevVel.set(0, 0, 0);
    this.smoothedAccel.set(0, 0);
    this.facingYaw = this.team === 'near' ? Math.PI : 0;
    this.animState = 'idle';
    this.animTimer = 0;
    this.hitCooldown = 0;
    this.diveCooldown = 0;
    this.recentDiveTimer = 0;
    this.collapsedFromDive = false;
    this.splitStepBoostTimer = 0;
    this.splitCooldown = 0;
    this.lungeRecoilTimer = 0;
    this.lungeRecoilFired = false;
    this.lungeStanceTimer = -1;
    this.lungeStepInFlight = false;
    this.heelRollTimer = 0;
    this.strikeDipT = 1;
    this.scissorSwapFired = false;
    this.strokeScheduled = false;
    this.strokeIkActive = false;
    this.footPattern = null;
    this.lateralStretch = 0;
    this.upperPrep = 'none';
    this.upperPrepBlend = 0;
    this.ikTimer = 0;
    this.brakeHoldTimer = 0;
    this.pendingDust = 'none';
    this.swingSamples.length = 0;
    this.swingTrailActive = false;
    this.swingTrailMesh.visible = false;
    this.currentPose = createNeutralPose(this.heightScale);
    this.r3ArmPrev = null;
    this.r3YawPrev = null;
    this.r3Up.overhead = this.r3Up.backhand = this.r3Up.lunge = 0;
    this.r3Up.overheadV = this.r3Up.backhandV = this.r3Up.lungeV = this.r3Up.sideV = 0;
    this.r3.init = false;
    this.r3b.oscInit = false;
    this.r3b.heelL = this.r3b.heelR = this.r3b.pitch0L = this.r3b.pitch0R = 0;
    this.applyPoseToJoints(this.currentPose);
    this.syncTransform();
    this.snapFeetToIdeal();
    this.legIkBlend = 1.0;
    this.scissorInFlight = false;
    this.ankleSmooth.forEach((sm) => (sm.init = false));
    this.strokeShot = null;
    this.syncAvatar(0, true);
  }

  public getRacketHitOrigin(shotHeight: number): THREE.Vector3 {
    const forward = new THREE.Vector3(Math.sin(this.facingYaw), 0, Math.cos(this.facingYaw));
    const charRight = new THREE.Vector3(-Math.cos(this.facingYaw), 0, Math.sin(this.facingYaw));
    const h = Math.max(0.42, Math.min(2.65, shotHeight));
    return new THREE.Vector3(
      this.pos.x + forward.x * 0.46 + charRight.x * 0.28,
      h,
      this.pos.z + forward.z * 0.46 + charRight.z * 0.28
    );
  }

  /** debug (gait probe): source tag of the next startFootStep call (STEP_SRC) */
  private stepSrc = 0;
  private startFootStep(
    foot: typeof this.leftFoot,
    target: THREE.Vector3,
    duration: number,
    liftHeight: number,
    n4Clamp = true
  ): void {
    // any new step ends the scissor-kick flight (the swap itself sets it again after both launches)
    this.scissorInFlight = false;
    foot.startPos.copy(foot.worldPos);
    foot.startY = m3On() ? Math.max(0, foot.worldPos.y) : 0;
    if (r3bOn()) {
      // R3b: a foot that lifts off from a heel rise starts its swing from the raised ankle and keeps
      // the toe-down pitch at lift-off (both fade out in the early swing) instead of dropping to flat
      const left = foot === this.leftFoot;
      const heel = left ? this.r3b.heelL : this.r3b.heelR;
      if (!foot.stepping) {
        foot.startY += heel;
        const p0 = Math.asin(THREE.MathUtils.clamp(heel / (R3B_BALL * this.heightScale), 0, 0.9));
        if (left) this.r3b.pitch0L = p0;
        else this.r3b.pitch0R = p0;
      }
      if (left) this.r3b.heelL = 0;
      else this.r3b.heelR = 0;
      // heel recovery: the foot stays back longer early in the swing, then reaches forward (same end points,
      // zero velocity at lift-off and touchdown)
      const e = 1 + R3B_SWING_WARP * this.r3b.w;
      if (left) this.r3b.expL = e;
      else this.r3b.expR = e;
    } else {
      this.r3b.expL = this.r3b.expR = 1;
    }
    foot.startPos.y = 0;
    foot.targetPos.copy(target);
    // N4: running steps land inside the leg reach of the pelvis at landing (not lunge / stroke stances)
    foot.n4Clamp = motionOn('n4') && n4Clamp && this.n4StepClampState();
    foot.n4ClampReq = motionOn('n4') && n4Clamp;
    if (foot.n4Clamp) this.n4ClampLanding(this.n4Hip(foot), target, Math.max(0.09, duration), foot.targetPos, this.r3dTdReach());
    foot.targetPos.y = 0;
    foot.stepping = true;
    foot.progress = 0;
    foot.duration = Math.max(0.09, duration);
    foot.liftHeight = liftHeight;
    foot.src = this.stepSrc;
    this.stepSrc = 0;
    foot.r3cAim = false;
  }

  /** N4: steps whose landing may be pulled into reach (the lunge and overhead / scissor stances keep their targets) */
  private n4StepClampState(): boolean {
    const st = this.animState;
    return !(
      st === 'prep_lunge' ||
      st === 'swing_net_touch' ||
      st === 'swing_underhand_lunge' ||
      st === 'prep_overhead' ||
      st === 'swing_overhead' ||
      st === 'swing_smash' ||
      st === 'jump_smash' ||
      st === 'dive'
    );
  }

  private snapFeetToIdeal(): void {
    const lIdeal = this.computeIdealFootWorld(true, 0);
    const rIdeal = this.computeIdealFootWorld(false, 0);
    this.leftFoot.worldPos.copy(lIdeal);
    this.leftFoot.startPos.copy(lIdeal);
    this.leftFoot.targetPos.copy(lIdeal);
    this.leftFoot.stepping = false;
    this.leftFoot.progress = 1;
    this.rightFoot.worldPos.copy(rIdeal);
    this.rightFoot.startPos.copy(rIdeal);
    this.rightFoot.targetPos.copy(rIdeal);
    this.rightFoot.stepping = false;
    this.rightFoot.progress = 1;
  }

  private computeIdealFootWorld(isLeft: boolean, leadTime: number): THREE.Vector3 {
    const fwdX = Math.sin(this.facingYaw);
    const fwdZ = Math.cos(this.facingYaw);
    const leftX = Math.cos(this.facingYaw);
    const leftZ = -Math.sin(this.facingYaw);

    let lat = isLeft ? 0.3 : -0.3;
    let fore = isLeft ? 0.08 : -0.08;

    if (this.animState === 'split_step') {
      lat = (isLeft ? 1 : -1) * this.getStature() * footworkParams(this.palette.gender).splitHalfWidth;
      fore = 0;
    } else if (
      this.animState === 'prep_lunge' ||
      this.animState === 'swing_net_touch' ||
      this.animState === 'swing_underhand_lunge'
    ) {
      // Textbook badminton front-court lunge: right lead foot reaches far forward, left trails far behind!
      lat = isLeft ? 0.20 : -0.14;
      // M3: lead foot ~0.5 m ahead keeps the front shin near vertical over the ankle (footworkParams().lungeLead)
      fore = isLeft ? -0.54 : lungeLeadFore(this.palette.gender);
    } else if (
      this.animState === 'prep_overhead' ||
      this.animState === 'swing_overhead' ||
      this.animState === 'swing_smash'
    ) {
      // Wide grounded base (~0.85m) supporting 75°-90° sideways overhead coil!
      lat = isLeft ? 0.26 : -0.26;
      fore = isLeft ? 0.26 : -0.30;
    } else if (this.brakeHoldTimer > 0) {
      lat = isLeft ? 0.24 : -0.22;
      fore = isLeft ? -0.28 : 0.42;
    }

    // Velocity lead makes swinging foot reach cleanly AHEAD of the pelvis into each stride!
    let leadX = this.vel.x * leadTime;
    let leadZ = this.vel.z * leadTime;
    const leadLen = Math.hypot(leadX, leadZ);
    const maxLead = 0.56;
    if (leadLen > maxLead) {
      leadX = (leadX / leadLen) * maxLead;
      leadZ = (leadZ / leadLen) * maxLead;
    }

    return new THREE.Vector3(
      this.pos.x + leftX * lat + fwdX * fore + leadX,
      0,
      this.pos.z + leftZ * lat + fwdZ * fore + leadZ
    );
  }

  /**
   * Advance step-impulse footwork, 4-corner dynamic yaw, 2-Bone Leg IK world foot-lock,
   * lunge recoil hop, kinetic-chain swings, and dust cues.
   */
  public update(
    dt: number,
    isRallyActive: boolean
  ): { shouldPant: boolean; steppedFoot: boolean; dustType: FootDustType } {
    if (this.hitCooldown > 0) this.hitCooldown = Math.max(0, this.hitCooldown - dt);
    if (this.diveCooldown > 0) this.diveCooldown = Math.max(0, this.diveCooldown - dt);
    if (this.recentDiveTimer > 0) this.recentDiveTimer = Math.max(0, this.recentDiveTimer - dt);
    if (this.splitStepBoostTimer > 0) {
      this.splitStepBoostTimer = Math.max(0, this.splitStepBoostTimer - dt);
    }
    if (this.splitCooldown > 0) this.splitCooldown = Math.max(0, this.splitCooldown - dt);
    if (this.lungeRecoilTimer > 0) {
      this.lungeRecoilTimer = Math.max(0, this.lungeRecoilTimer - dt);
    }
    if (this.lungeStanceTimer >= 0) {
      this.lungeStanceTimer += dt;
      if (this.lungeStanceTimer > 2.5) this.lungeStanceTimer = -1;
    }
    if (this.ikTimer > 0) this.ikTimer = Math.max(0, this.ikTimer - dt);
    if (this.brakeHoldTimer > 0) this.brakeHoldTimer = Math.max(0, this.brakeHoldTimer - dt);

    const horizSpeed = Math.hypot(this.vel.x, this.vel.z);
    const prevSpeed = Math.hypot(this.prevVel.x, this.prevVel.z);

    // Track smoothed horizontal acceleration for realistic takeoff lean & braking plant!
    const rawAx = (this.vel.x - this.prevVel.x) / Math.max(0.005, dt);
    const rawAz = (this.vel.z - this.prevVel.z) / Math.max(0.005, dt);
    const accSmooth = 1 - Math.exp(-dt * 12);
    this.smoothedAccel.x += (THREE.MathUtils.clamp(rawAx, -22, 22) - this.smoothedAccel.x) * accSmooth;
    this.smoothedAccel.y += (THREE.MathUtils.clamp(rawAz, -22, 22) - this.smoothedAccel.y) * accSmooth;

    // Detect sharp braking or sudden direction cut -> hold authentic braking plant briefly + dust puff!
    const velDot = this.vel.x * this.prevVel.x + this.vel.z * this.prevVel.z;
    // Bounded braking (~15 m/s^2) shows up as a sustained deceleration rate, not a one-frame drop
    const decelRate = (prevSpeed - horizSpeed) / Math.max(0.005, dt);
    const sharpDecel = prevSpeed > 2.2 && (decelRate > 9 || velDot < -1.0);
    if (sharpDecel && !this.isLockedInStroke() && this.brakeHoldTimer <= 0) {
      this.brakeHoldTimer = 0.14;
      this.pendingDust = 'brake';
    }
    this.prevVel.copy(this.vel);

    if (isRallyActive) {
      if (horizSpeed > 3.0) this.drainStamina(dt * (horizSpeed * 1.05));
      else if (horizSpeed < 1.0) this.recoverStamina(dt * 4.4);
      else this.recoverStamina(dt * 1.2);
    } else {
      this.recoverStamina(dt * 12.0);
    }

    let shouldPant = false;
    if (this.stamina < 40) {
      this.pantTimer -= dt;
      if (this.pantTimer <= 0) {
        shouldPant = true;
        this.pantTimer = 0.65 + (this.stamina / 40) * 0.85;
      }
    } else {
      this.pantTimer = 0.35;
    }

    // Trigger explosive Lunge Recoil Hop right as a front-court lunge finishes!
    if (
      (this.animState === 'swing_net_touch' || this.animState === 'swing_underhand_lunge') &&
      !this.lungeRecoilFired &&
      (motionOn('n2') ? this.n2LungeRecoilReady() : this.animTimer >= this.strokeContactTime + this.lungeHoldTime())
    ) {
      this.lungeRecoilFired = true;
      // M3: a running recovery pattern already carries the push back (no free-running recoil hop)
      const recoveryRunning = m3On() && Boolean(this.footPattern?.recovery);
      const centerZ = this.team === 'near' ? 3.72 : -3.72;
      const toCenterX = 0 - this.pos.x;
      const toCenterZ = centerZ - this.pos.z;
      const distC = Math.hypot(toCenterX, toCenterZ);
      if (distC > 0.85 && isRallyActive && !recoveryRunning) {
        this.lungeRecoilDir.set(toCenterX / distC, toCenterZ / distC);
        this.lungeRecoilTimer = LUNGE_RECOIL_TIME;
        this.pendingDust = 'brake';
      }
    }

    this.animTimer += dt;
    const inStroke = this.isInStrokeAnimation();
    if (
      (inStroke || this.animState === 'split_step') &&
      this.animState !== 'celebrate' &&
      this.animState !== 'dejected' &&
      (this.animTimer >= this.animDuration ||
        (inStroke && !this.isLockedInStroke() && horizSpeed > 1.35))
    ) {
      if (this.animState === 'dive' && this.collapsedFromDive) {
        this.animState = 'dejected';
      } else {
        this.animState = horizSpeed > 0.32 ? 'run' : 'idle';
      }
      this.animTimer = 0;
      this.swingTrailActive = false;
    } else if (this.animState === 'idle' && horizSpeed > 0.35) {
      this.animState = 'run';
    } else if (this.animState === 'run' && horizSpeed <= 0.22 && this.brakeHoldTimer <= 0) {
      this.animState = 'idle';
    }

    if (this.animState === 'dive') {
      const p = Math.min(1, this.animTimer / this.animDuration);
      const slideSpeed = p < 0.44 ? 6.9 * (1 - p * 1.42) : 0;
      this.pos.x += this.diveDirX * slideSpeed * dt;
      this.pos.z += this.diveDirZ * slideSpeed * dt;
      // M3: the body moves only by the dive slide, so the velocity is the slide velocity; the stale
      // pre-dive run velocity used to be applied in full on the first frame after the dive (0 -> 5 m/s)
      if (m3On()) this.vel.set(this.diveDirX * slideSpeed, 0, this.diveDirZ * slideSpeed);
    }

    // 4-Corner Dynamic Badminton Hip & Body Orientation (45°-90° dynamic turn matching Threads video!)
    const baseYaw = this.team === 'near' ? Math.PI : 0;
    const netFwd = this.vel.x * Math.sin(baseYaw) + this.vel.z * Math.cos(baseYaw);
    const netLeft = this.vel.x * Math.cos(baseYaw) - this.vel.z * Math.sin(baseYaw);
    let targetYaw = baseYaw;

    if (this.animState === 'dive' || (this.animState === 'dejected' && this.collapsedFromDive)) {
      targetYaw = Math.atan2(this.diveDirX, this.diveDirZ);
    } else if (
      this.animState === 'prep_lunge' ||
      this.animState === 'swing_net_touch' ||
      this.animState === 'swing_underhand_lunge'
    ) {
      // Rotate hips 45°-52° along the front-court lunge axis!
      targetYaw = baseYaw + (this.lungeSide > 0 ? -0.82 : 0.74);
    } else if (
      this.animState === 'prep_overhead' ||
      this.animState === 'swing_overhead' ||
      this.animState === 'swing_smash'
    ) {
      // Combines with bodyYaw so hips & shoulders open cleanly 75°-90° sideways to the net!
      targetYaw = baseYaw - 0.34;
    } else if (this.animState === 'prep_backhand' || this.animState === 'swing_backhand') {
      targetYaw = baseYaw + 0.62;
    } else if (this.animState === 'run' && horizSpeed > 0.45) {
      if (netFwd > 0.35) {
        // Front forehand / backhand corner approach -> 42°-52° dynamic diagonal hip turn!
        const diagAngle = Math.atan2(netLeft, netFwd);
        targetYaw = baseYaw + THREE.MathUtils.clamp(diagAngle * 0.85, -0.92, 0.92);
      } else if (netFwd < -0.35) {
        // Rear corner chasse / crossover retreat -> 50°-62° sideways turn!
        targetYaw = baseYaw + (netLeft > 0.65 ? 0.92 : -1.02);
      } else {
        // Lateral sideline chasse -> 42° turn toward sideline!
        targetYaw = baseYaw + THREE.MathUtils.clamp(Math.sign(netLeft) * 0.74, -0.74, 0.74);
      }
    }

    const yawDiff = Math.atan2(
      Math.sin(targetYaw - this.facingYaw),
      Math.cos(targetYaw - this.facingYaw)
    );
    this.facingYaw += yawDiff * Math.min(1, dt * 13);

    // M10: the contact-IK correction is held through the follow-through; once the rig stops carrying it
    // (stroke handed over), it moves into the pose and the M2 transition blends it out
    if (this.ik10.appliedW > 0 && !(this.strokeIkActive && STROKE_TIMING[this.animState])) this.releaseContactIKM10();

    // Compute upper-body & base keyframe pose & blend
    const targetPose = this.computeTargetPose(dt, horizSpeed);
    const nearContact =
      Boolean(STROKE_TIMING[this.animState]) && Math.abs(this.animTimer - this.strokeContactTime) < 0.2;
    const blendRate = this.ikTimer > 0 || nearContact ? 50 : this.isLockedInStroke() ? 32 : 18;
    const alpha = 1 - Math.exp(-dt * blendRate);
    if (motionOn('m2')) {
      this.inertializeIntoCurrentPose(targetPose, dt, alpha);
    } else {
      this.poseInzLive = false;
      this.blendIntoCurrentPose(targetPose, alpha);
    }
    this.applyPoseToJoints(this.currentPose);
    if (motionOn('r3')) this.r3LimitPelvisYaw(dt);
    else this.r3YawPrev = null;

    // Keep eyes & head tracking the net/shuttle cleanly while hips turn 45°-90°!
    const rootTurn = Math.atan2(
      Math.sin(this.facingYaw - baseYaw),
      Math.cos(this.facingYaw - baseYaw)
    );
    if (this.animState !== 'dive' && !(this.animState === 'dejected' && this.collapsedFromDive)) {
      this.headGroup.rotation.y = THREE.MathUtils.clamp(
        this.currentPose.headYaw - rootTurn * 0.78,
        -1.38,
        1.38
      );
    }

    // Explosive upward hip pop during Lunge Recoil Hop!
    if (this.lungeRecoilTimer > 0) {
      const rp = 1 - this.lungeRecoilTimer / LUNGE_RECOIL_TIME;
      this.bodyPivot.position.y += Math.sin(rp * Math.PI) * 0.07;
    }

    this.syncTransform();

    if (this.strokeIkActive && STROKE_TIMING[this.animState]) {
      // Reach for the shuttle in a narrow window centred on contact
      const tRel = this.animTimer - this.strokeContactTime;
      if (motionOn('m10') && motionOn('m1')) {
        // M10: additive bell-weighted correction that keeps the curves' velocity profile
        this.applyContactIKM10(tRel, dt);
        if (tRel > IK10_RELEASE * IK10_HALF * this.strokeCurveScale) this.strokeIkActive = false;
      } else {
        const w = THREE.MathUtils.clamp(1 - Math.abs(tRel) / 0.1, 0, 1);
        if (w > 0) this.applyRacketContactIK(w);
        if (tRel > 0.1) this.strokeIkActive = false;
      }
    } else if (this.ikTimer > 0) {
      this.applyRacketContactIK(this.ikTimer / this.ikMaxDuration);
    }

    if (motionOn('m5')) this.applyLookAtM5(dt);
    else this.lookInit = false;
    if (motionOn('r3')) this.r3LimitFreeArm(dt);
    else this.r3ArmPrev = null;
    this.updateGripM10(dt);

    // Apply Dual-Leg Analytical 2-Bone Leg IK + World-Space Foot-Lock (ZERO ice-skating!)
    const steppedFoot = this.updateFootLockIK(dt, horizSpeed);

    // Secondary motion: ponytail & pleated skirt
    if (this.ponytailPivot) {
      const swingKick = this.isLockedInStroke() ? Math.sin(this.animTimer * 19) * 0.45 : 0;
      const sway = Math.sin(this.runCycle * 1.1) * Math.min(0.45, horizSpeed * 0.08) + swingKick;
      this.ponytailPivot.rotation.z = sway;
      this.ponytailPivot.rotation.x =
        -Math.min(0.62, horizSpeed * 0.11) - (this.animState === 'jump_smash' ? 0.55 : 0);
    }
    if (this.skirtGroup) {
      const flare =
        1 + Math.min(0.18, horizSpeed * 0.028 + (this.animState === 'jump_smash' ? 0.14 : 0));
      this.skirtGroup.scale.set(flare, 1, flare);
    }

    this.updateSwingTrail(dt);

    this.applyCharacterStyle();
    this.syncAvatar(dt);

    const dustType = this.pendingDust;
    this.pendingDust = 'none';
    return { shouldPant, steppedFoot, dustType };
  }

  /**
   * N4: pelvis ground position `tau` seconds ahead: sampled from the running footwork pattern (its
   * root motion is planned), otherwise extrapolated from the current velocity.
   */
  private n4PelvisAhead(tau: number, out: THREE.Vector3): THREE.Vector3 {
    const pat = this.footPattern;
    if (pat) {
      samplePatternBody(pat, this.patternClock + tau, out);
      out.y = 0;
      return out;
    }
    // R3c: free running follows the movement model toward its goal (acceleration / braking), not a straight
    // constant-velocity line (an accelerating pelvis ran past steps aimed at the linear prediction)
    if (r3cOn() && this.animState === 'run' && this.r3c.intentT >= 0 && this.r3c.clock - this.r3c.intentT < 0.1) {
      return this.r3cPredictPelvis(tau, out);
    }
    return out.set(this.pos.x + this.vel.x * tau, 0, this.pos.z + this.vel.z * tau);
  }

  /** R3c: pelvis ground position `tau` s ahead, integrating the game's movement model toward the stored intent */
  private r3cPredictPelvis(tau: number, out: THREE.Vector3, each?: (t: number, p: THREE.Vector3) => boolean): THREE.Vector3 {
    const it = this.mmIntent;
    const lim = it.limits;
    let x = this.pos.x;
    let z = this.pos.z;
    if (!lim || tau <= 0) return out.set(x, 0, z);
    const vel = { x: this.vel.x, z: this.vel.z };
    const n = Math.max(1, Math.ceil(tau * 60));
    const h = tau / n;
    for (let i = 0; i < n; i++) {
      let dx = it.x;
      let dz = it.z;
      if (it.mode === 'goal') {
        dx = it.x - x;
        dz = it.z - z;
        const d = Math.hypot(dx, dz);
        const sp = d > 0.08 ? approachSpeed(d, lim) : 0;
        dx = d > 0.08 ? (dx / d) * sp : 0;
        dz = d > 0.08 ? (dz / d) * sp : 0;
      }
      stepVelocity(vel, dx, dz, lim, h);
      x += vel.x * h;
      z += vel.z * h;
      if (each && each((i + 1) * h, out.set(x, 0, z))) return out;
    }
    return out.set(x, 0, z);
  }

  /** R3d: landing reach of a running step (undefined = the N4 reach): a knee-bent touch-down the leg can hold */
  private r3dTdReach(): number | undefined {
    if (!r3dOn() || this.animState !== 'run') return undefined;
    return Math.min(this.n4Reach(), 2 * 0.41 * this.heightScale * R3D_TD_REACH);
  }

  /** N4: leg reach (hip to ankle, world) the footwork stays inside (knee not locked straight) */
  private n4Reach(): number {
    const base = (2 * 0.41 - 0.012) * this.heightScale * N4_REACH_FRAC;
    // R3b: a running push-off extends the rear knee to ~25 deg before the foot leaves (more reach, longer strides)
    const w = this.r3b.w;
    return w > 0 ? base + (2 * 0.41 * this.heightScale * R3B_REACH_FRAC - base) * w : base;
  }

  /** N4: hip-to-ankle distance of a foot anchored at `anchor` once the pelvis is at `pelvisAt` (hip height kept) */
  private n4HipDist(hip: THREE.Object3D, anchor: THREE.Vector3, pelvisAt: THREE.Vector3): number {
    hip.getWorldPosition(n4TmpA);
    const hx = n4TmpA.x + (pelvisAt.x - this.pos.x);
    const hz = n4TmpA.z + (pelvisAt.z - this.pos.z);
    let vy = n4TmpA.y - (anchor.y + 0.056 * this.heightScale);
    // R3b: a rear foot may rise onto its ball before it has to leave (heel rise shortens the hip-ankle height)
    if (this.r3b.w > 0) vy = Math.max(0, vy - this.r3bHeelAllowance(anchor, pelvisAt));
    // R3c: the running pelvis may dip a little to keep a planted foot (the M3 reach drop lowers it)
    if (this.r3c.w > 0) vy = Math.max(0, vy - R3C_DIP * this.heightScale * this.r3c.w);
    return Math.hypot(hx - anchor.x, hz - anchor.z, vy);
  }

  /** R3b: heel rise a planted foot at `anchor` may use with the pelvis at `pelvisAt` (rear feet only, m) */
  private r3bHeelAllowance(anchor: THREE.Vector3, pelvisAt: THREE.Vector3): number {
    const sp = Math.hypot(this.vel.x, this.vel.z);
    if (sp < 0.3) return 0;
    const behind = ((pelvisAt.x - anchor.x) * this.vel.x + (pelvisAt.z - anchor.z) * this.vel.z) / sp;
    const hs = this.heightScale;
    return R3B_HEEL_MAX * hs * this.r3b.w * THREE.MathUtils.smoothstep(behind, R3B_HEEL_BEHIND[0] * hs, R3B_HEEL_BEHIND[1] * hs);
  }

  /**
   * R3b: heel rise of a planted foot this frame (m). The heel comes up as the body passes over and ahead of
   * the foot and the leg nears full extension (push-off: knee ~25 deg, ankle plantarflexed ~25 deg at toe-off;
   * Novacheck 1998), only for a foot behind the pelvis along the travel direction. Rate-limited (1.5 m/s).
   */
  private r3bUpdateHeel(f: typeof this.leftFoot, hip: THREE.Object3D, dt: number): number {
    const left = f === this.leftFoot;
    let want = 0;
    if (!f.stepping && this.r3b.w > 0 && this.legIkBlend > 0.5) {
      const hs = this.heightScale;
      hip.getWorldPosition(r3bTmp);
      const sp = Math.hypot(this.vel.x, this.vel.z);
      const behind = sp > 0.3 ? ((r3bTmp.x - f.worldPos.x) * this.vel.x + (r3bTmp.z - f.worldPos.z) * this.vel.z) / sp : 0;
      const d = Math.hypot(r3bTmp.x - f.worldPos.x, r3bTmp.y - (f.worldPos.y + 0.056 * hs), r3bTmp.z - f.worldPos.z);
      const L2 = 2 * 0.41 * hs;
      want =
        R3B_HEEL_MAX * hs * this.r3b.w *
        THREE.MathUtils.smoothstep(d / L2, 0.74, 0.88) *
        THREE.MathUtils.smoothstep(behind, R3B_HEEL_BEHIND[0] * hs, R3B_HEEL_BEHIND[1] * hs);
    }
    const prev = left ? this.r3b.heelL : this.r3b.heelR;
    const mx = 1.5 * dt;
    const h = prev + THREE.MathUtils.clamp(want - prev, -mx, mx);
    if (left) this.r3b.heelL = h;
    else this.r3b.heelR = h;
    return h;
  }

  /**
   * N4: pull a step landing point inside the leg reach of the pelvis at landing time (pattern strides
   * planned for a slower pelvis landed up to 1.1 m ahead of it and then skated with the body).
   */
  private n4ClampLanding(hip: THREE.Object3D, target: THREE.Vector3, tau: number, out: THREE.Vector3, reachIn?: number): THREE.Vector3 {
    const pel = this.n4PelvisAhead(tau, n4TmpB);
    hip.getWorldPosition(n4TmpA);
    const hx = n4TmpA.x + (pel.x - this.pos.x);
    const hz = n4TmpA.z + (pel.z - this.pos.z);
    const vy = Math.max(0, n4TmpA.y - 0.056 * this.heightScale - (this.r3c.w > 0 ? R3C_DIP * this.heightScale * this.r3c.w : 0));
    const reach = reachIn ?? this.n4Reach();
    // (R3d: a running touch-down may come closer than 0.34 x heightScale: that floor landed locked-straight legs)
    const rMax = Math.max((reachIn !== undefined && r3dOn() ? 0.26 : 0.34) * this.heightScale, Math.sqrt(Math.max(0, reach * reach - vy * vy)));
    const dx = target.x - hx;
    const dz = target.z - hz;
    const d = Math.hypot(dx, dz);
    out.copy(target);
    if (d > rMax) {
      out.x = hx + (dx / d) * rMax;
      out.z = hz + (dz / d) * rMax;
    }
    out.y = 0;
    return out;
  }

  /**
   * R3c free running: a planted foot lifts once it has been down for the stance time of the current speed
   * (or the leg can no longer hold it), and only while the other foot is planted or about to land (so the
   * gait alternates with a short flight phase at speed instead of both feet churning in the air).
   */
  private r3cFreeRunStep(horizSpeed: number): void {
    const ts = r3cStance(horizSpeed);
    const now = this.r3c.clock;
    const remain = (f: typeof this.leftFoot) => (f.stepping ? (1 - f.progress) * f.duration : 0);
    const sp = Math.max(0.3, horizSpeed);
    type Foot = ProceduralCharacter['leftFoot'];
    let best: { f: Foot; isLeft: boolean; score: number } | null = null;
    for (const [f, other, isLeft, land] of [
      [this.leftFoot, this.rightFoot, true, this.r3c.landL],
      [this.rightFoot, this.leftFoot, false, this.r3c.landR],
    ] as const) {
      if (f.stepping) continue;
      // (a foot that just landed first gets the reach drop: it lands at the front of its reach)
      const out = f.resid > 0.012 && this.r3cSinceLand(f) >= R3C_SETTLE;
      const elapsed = land < 0 ? 9 : now - land;
      if (!out && elapsed < ts) continue;
      if (!out && remain(other) > R3C_MAX_FLIGHT) continue;
      // the foot further behind the pelvis goes first
      const behind = ((this.pos.x - f.worldPos.x) * this.vel.x + (this.pos.z - f.worldPos.z) * this.vel.z) / sp;
      const score = (out ? 10 : 0) + behind;
      if (!best || score > best.score) best = { f, isLeft, score };
    }
    if (!best) return;
    this.stepSrc = 2;
    this.r3cLaunch(best.f, best.isLeft, horizSpeed);
  }

  /**
   * R3c: launch one running step: swing time from the cadence (two step intervals minus the stance), landing
   * where the pelvis will be at touch-down plus the touch-down share of the contact length ahead (the N4
   * landing clamp keeps it inside the leg reach), feet near the travel line.
   */
  private r3cLaunch(f: typeof this.leftFoot, isLeft: boolean, horizSpeed: number): void {
    // (cadence from the speed the pelvis will have over the step: an accelerating pelvis outran long swings)
    let v = Math.max(0.3, horizSpeed);
    if (this.r3c.intentT >= 0 && this.r3c.clock - this.r3c.intentT < 0.1) {
      const p = this.r3cPredictPelvis(0.3, r3cPel);
      v = Math.max(v, Math.hypot(p.x - this.pos.x, p.z - this.pos.z) / 0.3);
    }
    const ts = r3cStance(v);
    const iv = 1 / r3cCadence(v);
    let swing = THREE.MathUtils.clamp(2 * iv - ts, 0.2, R3C_MAX_SWING);
    // land a short flight after the other foot has to leave (it is pushed off at the back of its reach): a
    // fixed swing either left both feet in the air for long or landed while the other foot was still mid-stance
    const other = isLeft ? this.rightFoot : this.leftFoot;
    const fl = R3C_FLIGHT * THREE.MathUtils.smoothstep(v, 2.0, 4.0);
    if (other.stepping) {
      swing = THREE.MathUtils.clamp((1 - other.progress) * other.duration + ts + fl, 0.2, R3C_MAX_SWING);
    } else if (this.r3c.intentT >= 0 && this.r3c.clock - this.r3c.intentT < 0.1) {
      const hip = this.n4Hip(other);
      const reach = this.n4Reach();
      let leave = 0.5;
      this.r3cPredictPelvis(0.5, r3cPel, (t, p) => {
        if (this.n4HipDist(hip, other.worldPos, p) <= reach) return false;
        leave = t;
        return true;
      });
      swing = THREE.MathUtils.clamp(Math.min(swing, leave + fl), 0.2, R3C_MAX_SWING);
    }
    const target = this.r3cAimPoint(isLeft, swing, r3bTmp);
    this.startFootStep(f, target, swing, horizSpeed > 2.2 ? 0.13 : 0.1);
    f.r3cAim = true;
  }

  /** R3c: time since a foot's last touch-down (s; large when unknown) */
  private r3cSinceLand(f: { stepping: boolean }): number {
    const land = f === this.leftFoot ? this.r3c.landL : this.r3c.landR;
    return land < 0 ? 9 : this.r3c.clock - land;
  }

  /** R3c: landing point of a cadence step that lands in `tau` s (pelvis prediction + touch-down lead + step width) */
  private r3cAimPoint(isLeft: boolean, tau: number, out: THREE.Vector3): THREE.Vector3 {
    const pel = this.n4PelvisAhead(tau, out);
    const v = Math.hypot(this.vel.x, this.vel.z);
    if (v < 0.3) return pel;
    const ahead = R3C_TD_SHARE * v * r3cStance(v);
    // step width from where the hip joint really is (the running pelvis turns toward the travel direction:
    // a side offset in the facing frame put the foot 0.25-0.3 m off its hip when moving sideways)
    (isLeft ? this.leftHip : this.rightHip).getWorldPosition(r3cHip);
    let sx = r3cHip.x - this.pos.x;
    let sz = r3cHip.z - this.pos.z;
    const sl = Math.hypot(sx, sz);
    const want = R3C_HALF_WIDTH * this.heightScale;
    if (sl > 1e-3) {
      sx *= want / sl;
      sz *= want / sl;
    } else {
      sx = Math.cos(this.facingYaw) * want * (isLeft ? 1 : -1);
      sz = -Math.sin(this.facingYaw) * want * (isLeft ? 1 : -1);
    }
    pel.x += (this.vel.x / v) * ahead + sx;
    pel.z += (this.vel.z / v) * ahead + sz;
    return pel;
  }

  /**
   * R3c: landing point of a pattern step. The intermediate steps of an approach (not the last step, not a
   * lunge, not a lunge recovery) land at least the running touch-down lead ahead of where the pattern puts
   * the pelvis at their landing, so the pelvis then travels over the planted foot (a stance) instead of the
   * foot touching down beside / behind the hip and being lifted again at once.
   */
  private r3cPatternTarget(pat: FootworkPattern, st: FootworkPattern['steps'][number]): THREE.Vector3 {
    if (r3dOn()) return this.r3dPatternTarget(pat, st);
    if (!r3cOn() || st.kind === 'lunge' || pat.recovery || st === pat.steps[pat.steps.length - 1]) return st.target;
    const land = st.start + st.duration;
    const a = samplePatternBody(pat, land, r3cPel) ? null : r3cPel.clone();
    if (!a) return st.target;
    samplePatternBody(pat, land + 0.05, r3cPel);
    const dx = r3cPel.x - a.x;
    const dz = r3cPel.z - a.z;
    const v = Math.hypot(dx, dz) / 0.05;
    if (v < 1.5) return st.target;
    const ux = dx / (v * 0.05);
    const uz = dz / (v * 0.05);
    const want = R3C_TD_SHARE * v * r3cStance(v);
    const ahead = (st.target.x - a.x) * ux + (st.target.z - a.z) * uz;
    if (ahead >= want) return st.target;
    return new THREE.Vector3(st.target.x + ux * (want - ahead), 0, st.target.z + uz * (want - ahead));
  }

  /**
   * R3d: landing point of a pattern step that the leg can hold until the pattern lifts it again. The planned
   * pelvis path between this step's landing and the same foot's next planned launch fixes how far the body
   * travels over the plant; the plant goes where its along-path offset is closest to the planner's while the
   * foot stays inside the touch-down reach at landing and inside the push-off reach (heel rise included) at
   * the planned lift. (Planner plants sat under the pelvis waypoint: the body then carried them out of reach
   * a few frames after touch-down, the N4 re-plant lifted them at once and the next step swung in a long hop.)
   * The planner's lateral offset is kept. Lunges, the last step and a foot's final plant keep their targets.
   */
  private r3dPatternTarget(pat: FootworkPattern, st: FootworkPattern['steps'][number]): THREE.Vector3 {
    if (st.kind === 'lunge' || st.kind === 'drag' || st.kind === 'hop' || st.kind === 'stepin') return st.target;
    const steps = pat.steps;
    if (st === steps[steps.length - 1]) return st.target;
    let next: FootworkPattern['steps'][number] | null = null;
    for (const q of steps) {
      if (q !== st && q.foot === st.foot && q.start > st.start && (!next || q.start < next.start)) next = q;
    }
    if (!next) return st.target;
    const land = st.start + st.duration;
    const lift = Math.max(land + 0.02, next.start);
    samplePatternBody(pat, land, r3cPel);
    const ax = r3cPel.x;
    const az = r3cPel.z;
    samplePatternBody(pat, lift + R3D_LIFT_LOOK, r3cPel);
    let ux = r3cPel.x - ax;
    let uz = r3cPel.z - az;
    const s = Math.hypot(ux, uz);
    if (s < 0.12) return st.target;
    ux /= s;
    uz /= s;
    const hs = this.heightScale;
    const L2 = 2 * 0.41 * hs;
    this.n4Hip(st.foot === 'L' ? this.leftFoot : this.rightFoot).getWorldPosition(r3cHip);
    const vy = Math.max(0.3 * hs, r3cHip.y - 0.056 * hs);
    // hip joint offset from the pelvis centre (lateral), and the planner's lateral offset of the plant
    const hipLat = (r3cHip.x - this.pos.x) * -uz + (r3cHip.z - this.pos.z) * ux;
    const aPlan = (st.target.x - ax) * ux + (st.target.z - az) * uz;
    const lat = (st.target.x - ax) * -uz + (st.target.z - az) * ux;
    const dl = Math.min(Math.abs(lat - hipLat), 0.3 * hs);
    const front2 = (R3D_TD_REACH * L2) ** 2 - vy * vy - dl * dl;
    const heel = R3B_HEEL_MAX * hs * 0.8 * this.r3b.w;
    const back2 = (R3D_BACK_MARGIN * this.n4Reach()) ** 2 - Math.max(0, vy - heel) ** 2 - dl * dl;
    const af = Math.sqrt(Math.max(0.01 * hs * hs, front2));
    const ab = Math.sqrt(Math.max(0.01 * hs * hs, back2));
    // (the travel past the plant beyond what the leg holds is unavoidable: then it lands at the front reach)
    const lo = s - ab;
    const a = lo > af ? af : THREE.MathUtils.clamp(aPlan, lo, af);
    if (Math.abs(a - aPlan) < 0.01) return st.target;
    return new THREE.Vector3(st.target.x + ux * (a - aPlan), 0, st.target.z + uz * (a - aPlan));
  }

  /** N4: the hip joint of a foot */
  private n4Hip(foot: typeof this.leftFoot): THREE.Object3D {
    return foot === this.leftFoot ? this.leftHip : this.rightHip;
  }

  /**
   * World-Space Foot-Lock & Bipedal 2-3 Step Badminton Footwork Controller:
   * - Planted shoes stay anchored to exact court world coordinates (ZERO ice-skating drift!)
   * - Steps only trigger on big badminton stride thresholds (0.58-0.66m) -> crisp 2-3 steps per corner!
   * - Hard-locks lead & trailing feet during deep lunges and rear-court overhead coils!
   */
  private updateFootLockIK(dt: number, horizSpeed: number): boolean {
    const jumpT = this.animTimer - this.strokeContactTime;
    const isAirborneOrSpecial =
      (this.animState === 'jump_smash' && Math.abs(jumpT) < this.jumpRise) ||
      this.animState === 'dive' ||
      this.animState === 'celebrate' ||
      (this.animState === 'dejected' && this.collapsedFromDive);

    const targetBlend = isAirborneOrSpecial ? 0.0 : 1.0;
    this.legIkBlend += (targetBlend - this.legIkBlend) * Math.min(1, dt * 22);
    const m3 = m3On();
    const n4 = m3 && motionOn('n4');
    this.legIkDt = dt;
    this.n4LungeStrike = false;
    this.legIkFrame += 1;
    this.strikeDipT += dt;
    // R3: weight of the running-gait foot details (ankle roll, swing-foot lift shape), eased in / out of 'run'
    const r3Target = motionOn('r3') && this.animState === 'run' ? 1 : 0;
    this.r3.runW += (r3Target - this.r3.runW) * Math.min(1, dt * 12);
    if (!motionOn('r3')) this.r3.runW = 0;
    const r3W = this.r3.runW;
    // R3b stride weight: covering distance (not the quick small steps near the shuttle)
    this.r3b.w = r3bOn() ? r3W * THREE.MathUtils.smoothstep(horizSpeed, 1.2, 3.0) : 0;
    if (this.r3b.w <= 0) this.r3b.heelL = this.r3b.heelR = 0;
    // R3c: covering-distance weight (higher pelvis, cadence gait) and the end-of-movement weight (lower again
    // in the last steps before a stroke / lunge)
    const r3c = r3cOn();
    this.r3c.clock += dt;
    if (r3c) {
      this.r3c.w = r3W * THREE.MathUtils.smoothstep(horizSpeed, 1.0, 2.6);
      const pat = this.footPattern;
      const left = pat ? pat.totalTime - this.patternClock : 9;
      let endFade = 1 - THREE.MathUtils.smoothstep(left, 0.12, 0.4);
      if (r3dOn() && pat) {
        // R3d: the pelvis lowers only through the last step into the stroke / lunge (the last 0.4 s were about
        // half of every pattern: most pattern running was crouched), and only briefly at the end of a recovery
        const span = Math.max(0.12, pat.totalTime - pat.steps[pat.steps.length - 1].start);
        endFade = 1 - THREE.MathUtils.smoothstep(left, 0.04, pat.recovery ? 0.16 : span);
      }
      // (R3d: braking between the steps of a pattern is the per-step speed pulse, not the stop: no crouch for it)
      this.r3c.endFade = endFade;
      this.r3c.endW = r3dOn() && pat ? endFade : Math.max(endFade, this.r3.wB);
      if (this.r3c.on ? horizSpeed < R3C_EXIT_SPEED : horizSpeed >= R3C_MIN_SPEED) this.r3c.on = !this.r3c.on;
    } else {
      this.r3c.w = this.r3c.endW = 0;
      this.r3c.on = false;
    }
    this.r3.landL = Math.max(0, this.r3.landL - dt);
    this.r3.landR = Math.max(0, this.r3.landR - dt);
    if (this.heelRollTimer > 0) this.heelRollTimer = Math.max(0, this.heelRollTimer - dt);

    this.root.updateMatrixWorld(true);

    this.footIkSolved = !isAirborneOrSpecial;
    if (isAirborneOrSpecial) {
      this.leftFoot.n4AnkleOk = this.rightFoot.n4AnkleOk = false;
      if (m3 && this.legIkBlend > 0.03) {
        // M3 take-off: keep the planted anchors and fade the leg IK out with legIkBlend instead of
        // dropping it in one frame (the legs used to snap to the FK pose: ~1-1.5 rad hip/knee pops on
        // jump smashes and dives)
        this.leftFoot.stepping = false;
        this.rightFoot.stepping = false;
        this.lungeStepInFlight = false;
        this.solveTwoBoneLegIK(this.leftHip, this.leftKnee, this.leftAnkle, this.leftFoot.worldPos, this.legIkBlend, false, false, 0.16);
        this.solveTwoBoneLegIK(this.rightHip, this.rightKnee, this.rightAnkle, this.rightFoot.worldPos, this.legIkBlend, false, false, -0.16);
        this.root.updateMatrixWorld(true);
        return false;
      }
      // Keep foot anchors synced to actual sole world positions for seamless landing blend!
      if (m3) {
        // the IK pins the ankle above the anchor, so the anchor is the ankle's ground point
        // (the sole marker sits 5.5 cm ahead of the ankle: syncing to it made every landing shift the foot)
        const hs = 0.056 * this.heightScale;
        this.leftAnkle.getWorldPosition(this.leftFoot.worldPos);
        this.rightAnkle.getWorldPosition(this.rightFoot.worldPos);
        this.leftFoot.worldPos.y -= hs;
        this.rightFoot.worldPos.y -= hs;
      } else {
        this.leftSoleMarker.getWorldPosition(this.leftFoot.worldPos);
        this.rightSoleMarker.getWorldPosition(this.rightFoot.worldPos);
      }
      this.leftFoot.worldPos.y = Math.max(0, this.leftFoot.worldPos.y);
      this.rightFoot.worldPos.y = Math.max(0, this.rightFoot.worldPos.y);
      this.leftFoot.stepping = false;
      this.rightFoot.stepping = false;
      this.lungeStepInFlight = false;
      return false;
    }

    let landedStep = false;
    // (R3b: free running steps land further ahead of the pelvis when covering distance; the N4 clamp keeps
    // the landing inside the leg reach)
    const leadTime = horizSpeed > 0.5 ? 0.16 + R3B_EXTRA_LEAD * this.r3b.w : 0;
    const lIdeal = this.computeIdealFootWorld(true, leadTime);
    const rIdeal = this.computeIdealFootWorld(false, leadTime);

    // Advance any in-flight parabolic foot steps
    const stepFoot = (foot: typeof this.leftFoot) => {
      if (!foot.stepping) return;
      foot.progress = Math.min(1, foot.progress + dt / foot.duration);
      if (foot.r3cAim && foot.progress < 0.85 && this.animState === 'run' && r3cOn()) {
        // R3c: the pelvis accelerates / brakes / turns during a long running swing: keep the landing aimed
        // ahead of where the pelvis will be at touch-down (target moves <= R3C_AIM_RATE)
        const tau = (1 - foot.progress) * foot.duration;
        const want = this.n4ClampLanding(
          this.n4Hip(foot),
          this.r3cAimPoint(foot === this.leftFoot, tau, r3cPel),
          tau,
          r3cPel,
          2 * 0.41 * this.heightScale * R3C_TD_REACH
        );
        const ddx = want.x - foot.targetPos.x;
        const ddz = want.z - foot.targetPos.z;
        const dd = Math.hypot(ddx, ddz);
        const k = dd > 1e-6 ? Math.min(1, (R3C_AIM_RATE * dt) / dd) : 0;
        foot.targetPos.x += ddx * k;
        foot.targetPos.z += ddz * k;
      }
      // R3d: a running step launched in a stroke state (recovery push during the follow-through) gets the
      // landing reach clamp once the player runs (it kept an out-of-reach target and landed locked straight)
      if (n4 && !foot.n4Clamp && foot.n4ClampReq && foot.progress < 0.8 && r3dOn() && this.animState === 'run') foot.n4Clamp = true;
      if (n4 && foot.n4Clamp && foot.progress < 0.9) {
        // N4: keep the landing inside the reach of the pelvis at landing (the pelvis may speed up
        // after launch); the target moves <= 2.5 m/s so the swing foot never jumps
        const want = this.n4ClampLanding(this.n4Hip(foot), foot.targetPos, (1 - foot.progress) * foot.duration, n4TmpC, this.r3dTdReach());
        const ddx = want.x - foot.targetPos.x;
        const ddz = want.z - foot.targetPos.z;
        const dd = Math.hypot(ddx, ddz);
        const mx = 2.5 * dt;
        if (dd > 1e-6) {
          const k = Math.min(1, mx / dd);
          foot.targetPos.x += ddx * k;
          foot.targetPos.z += ddz * k;
        }
      }
      const se = foot === this.leftFoot ? this.r3b.expL : this.r3b.expR;
      const pw = se === 1 ? foot.progress : Math.pow(foot.progress, se);
      const smoothT = pw * pw * (3 - 2 * pw);
      foot.worldPos.lerpVectors(foot.startPos, foot.targetPos, smoothT);
      // R3 (running): the foot clears the ground early in the swing (heel recovery), then comes down
      // flatter for the strike: lift peak at ~40 % of the swing instead of 50 %
      // and higher with speed, so the knee folds in the swing (human running swing knee ~90-100 deg; the
      // low arc kept it at 35-60 deg: a shuffle)
      const liftShape = Math.sin(foot.progress * Math.PI) + 0.25 * r3W * Math.sin(foot.progress * 2 * Math.PI);
      // (R3b: higher heel recovery when covering distance: swing knee ~95-110 deg at speed instead of ~85)
      const liftGain = 1 + r3W * (r3bOn() ? 1.35 : 0.9) * THREE.MathUtils.smoothstep(horizSpeed, 1.2, 4.2);
      foot.worldPos.y = liftShape * foot.liftHeight * liftGain + foot.startY * (1 - smoothT);
      if (foot.progress >= 1) {
        foot.worldPos.copy(foot.targetPos);
        foot.worldPos.y = 0;
        if (n4 && this.legIkBlend > 0.5) {
          // N4: the swing ankle lagged its target (out of reach): the foot touches down where the leg
          // put it instead of planting at the unreachable target and skating toward it
          // (last frame's solved ankle: this frame's pose is still the FK pose here)
          const ank = foot.n4Ankle;
          if (foot.n4AnkleOk && Math.hypot(ank.x - foot.worldPos.x, ank.z - foot.worldPos.z) > 0.01) {
            foot.worldPos.set(ank.x, 0, ank.z);
          }
        }
        foot.stepping = false;
        landedStep = true;
        if (foot === this.leftFoot) this.r3.landL = 0.08;
        else this.r3.landR = 0.08;
        if (foot === this.leftFoot) this.r3c.landL = this.r3c.clock;
        else this.r3c.landR = this.r3c.clock;
        if (m3) {
          // Foot strike event: pelvis loads (dips) on the landing leg; a lunge lands heel first.
          // A dip still running from the other foot continues from its current depth (restarting it
          // at 0 lifted the pelvis ~4-5 cm in one frame and snapped both knees).
          const dipNow =
            this.strikeDipT < this.strikeDipDur
              ? this.strikeDipDepth * Math.sin((Math.PI * this.strikeDipT) / this.strikeDipDur)
              : 0;
          if (foot === this.rightFoot && this.lungeStepInFlight) {
            this.lungeStepInFlight = false;
            this.lungeStanceTimer = 0;
            this.heelRollTimer = 0.14;
            this.strikeDipDepth = 0.06;
            this.strikeDipDur = 0.26;
          } else {
            this.strikeDipDepth = THREE.MathUtils.clamp(0.014 + 0.01 * horizSpeed, 0.018, 0.05);
            this.strikeDipDur = 0.16;
          }
          this.strikeDipDepth = Math.max(this.strikeDipDepth, dipNow);
          this.strikeDipT = (Math.asin(Math.min(1, dipNow / this.strikeDipDepth)) / Math.PI) * this.strikeDipDur;
        }
      }
    };
    stepFoot(this.leftFoot);
    stepFoot(this.rightFoot);
    for (const f of [this.leftFoot, this.rightFoot]) f.n4Down = f.stepping ? 0 : f.n4Down + 1;

    // Safety tether: allow wide 1.38m stretch on extreme lateral sideline saves & 1.18m on deep lunges!
    const maxTether =
      this.lateralStretch > 0.35
        ? 1.38
        : this.animState === 'swing_net_touch' ||
            this.animState === 'swing_underhand_lunge' ||
            this.animState === 'prep_lunge'
          ? 1.18
          : 0.96;
    for (const f of [this.leftFoot, this.rightFoot]) {
      if (!f.stepping) {
        const dx = f.worldPos.x - this.pos.x;
        const dz = f.worldPos.z - this.pos.z;
        const d = Math.hypot(dx, dz);
        if (d > maxTether) {
          const s = maxTether / d;
          f.worldPos.x = this.pos.x + dx * s;
          f.worldPos.z = this.pos.z + dz * s;
        }
      }
    }

    // Decide whether to launch a new discrete badminton step!
    const isLungeState =
      this.animState === 'prep_lunge' ||
      this.animState === 'swing_net_touch' ||
      this.animState === 'swing_underhand_lunge';
    const isOverheadLock =
      this.animState === 'prep_overhead' ||
      this.animState === 'swing_overhead' ||
      this.animState === 'swing_smash';

    const lErr = Math.hypot(lIdeal.x - this.leftFoot.worldPos.x, lIdeal.z - this.leftFoot.worldPos.z);
    const rErr = Math.hypot(rIdeal.x - this.rightFoot.worldPos.x, rIdeal.z - this.rightFoot.worldPos.z);

    if (this.footPattern) {
      // Steps are planned by the footwork pattern (feet lead the body): no reactive stepping
    } else if (isLungeState && this.lungeRecoilTimer <= 0) {
      // Shoot lead (right) foot aggressively into the front lunge once, then LOCK HARD on the mat!
      if (!this.rightFoot.stepping && rErr > 0.42 && !this.leftFoot.stepping && !(motionOn('n2') && this.n2LungeStepPending)) {
        this.stepSrc = 6;
        this.startFootStep(this.rightFoot, rIdeal, 0.13, 0.12);
        if (m3) this.lungeStepInFlight = true;
      }
      // Trailing (left) foot stays anchored on the mat unless stretched past 0.92m!
      if (!this.leftFoot.stepping && lErr > 0.92 && !this.rightFoot.stepping) {
        this.stepSrc = 6;
        this.startFootStep(this.leftFoot, lIdeal, 0.16, 0.04);
      }
    } else if (isOverheadLock) {
      // Ground Scissor-Kick Foot Swap at contact uncoil (p >= 0.24):
      // Right (rear) foot snaps forward & Left (front) foot kicks behind in a crisp low-hop swap!
      const isSwingingOverhead =
        this.animState === 'swing_overhead' || this.animState === 'swing_smash';
      // Swap right at contact: rear racket-leg comes through as the arm whips (scissor kick)
      const swingT = this.animTimer - this.strokeContactTime;
      if (isSwingingOverhead && !this.scissorSwapFired && swingT >= -0.03) {
        this.scissorSwapFired = true;
        const fwdX = Math.sin(this.facingYaw);
        const fwdZ = Math.cos(this.facingYaw);
        const leftX = Math.cos(this.facingYaw);
        const leftZ = -Math.sin(this.facingYaw);
        const rightSwapTarget = new THREE.Vector3(
          this.pos.x - leftX * 0.22 + fwdX * 0.34,
          0,
          this.pos.z - leftZ * 0.22 + fwdZ * 0.34
        );
        const leftSwapTarget = new THREE.Vector3(
          this.pos.x + leftX * 0.22 - fwdX * 0.34,
          0,
          this.pos.z + leftZ * 0.22 - fwdZ * 0.34
        );
        const swapDur = this.animState === 'swing_smash' ? 0.20 : 0.22;
        const swapLift = this.animState === 'swing_smash' ? 0.17 : 0.13;
        this.startFootStep(this.rightFoot, rightSwapTarget, swapDur, swapLift);
        this.startFootStep(this.leftFoot, leftSwapTarget, swapDur, swapLift * 0.85);
        this.scissorInFlight = true;
        this.pendingDust = 'step';
      } else if (!this.leftFoot.stepping && !this.rightFoot.stepping) {
        // Foot-locked wide base during 90° trophy coil!
        if (rErr > 0.72) this.startFootStep(this.rightFoot, rIdeal, 0.15, 0.09);
        else if (lErr > 0.72) this.startFootStep(this.leftFoot, lIdeal, 0.15, 0.09);
      }
    } else if (r3c && this.r3c.on && this.animState === 'run' && this.lungeRecoilTimer <= 0 && this.legIkBlend > 0.5) {
      // R3c: free running on a speed-dependent cadence (see r3cFreeRunStep)
      this.r3cFreeRunStep(horizSpeed);
    } else if (this.animState !== 'split_step') {
      // Crisp 2-3 big badminton steps across court (zero tiny jogging treadmill steps!)
      const triggerDist =
        this.lungeRecoilTimer > 0
          ? 0.34
          : horizSpeed > 3.0
            ? 0.60
            : horizSpeed > 0.6
              ? 0.48
              : 0.34;
      const stepDur = THREE.MathUtils.clamp(0.205 - horizSpeed * 0.013, 0.12, 0.19);
      const liftH = horizSpeed > 2.2 ? 0.15 : 0.10;


      // M3: a planted foot the leg can no longer reach (the body ran past it) steps now instead of
      // skating along with the hip
      const lOut = m3 && this.leftFoot.resid > 0.012;
      const rOut = m3 && this.rightFoot.resid > 0.012;
      // (a foot left out of reach may also launch earlier in the other foot's swing)
      const leftReady =
        !this.leftFoot.stepping && (!this.rightFoot.stepping || this.rightFoot.progress > (lOut ? 0.45 : 0.72));
      const rightReady =
        !this.rightFoot.stepping && (!this.leftFoot.stepping || this.leftFoot.progress > (rOut ? 0.45 : 0.72));
      if (leftReady && (lErr > triggerDist || lOut) && (!rightReady || lErr >= rErr || (lOut && !rOut))) {
        this.stepSrc = 2;
        this.startFootStep(this.leftFoot, lIdeal, stepDur, liftH);
      } else if (rightReady && (rErr > triggerDist || rOut)) {
        this.stepSrc = 2;
        this.startFootStep(this.rightFoot, rIdeal, stepDur, liftH);
      }
    }

    // N4 predictive re-plant: a planted foot the pelvis will carry out of leg reach within the next
    // ~60 ms (pattern root motion sampled, free running extrapolated) steps now, before it would hang
    // short of its anchor and skate (the M3 catch-up below only fired once it was already out of reach).
    // A planted ankle the leg no longer holds (off its anchor, or creeping) lifts at once.
    if (n4 && !this.scissorInFlight && this.legIkBlend > 0.5) {
      // (R3b: the rear foot keeps pushing a little longer before the predictive re-plant lifts it)
      const pel = this.n4PelvisAhead(N4_LOOKAHEAD - R3B_LOOKAHEAD_CUT * this.r3b.w, new THREE.Vector3());
      const reach = this.n4Reach();
      const pat = this.footPattern;
      // the pattern's own next step for a foot within 0.3 s (taken early instead of a second step)
      const plannedFor = (side: 'L' | 'R'): FootworkPattern['steps'][number] | null => {
        if (!pat) return null;
        for (let i = this.patternNextStep; i < pat.steps.length; i++) {
          const st = pat.steps[i];
          if (st.start - this.patternClock > 0.3) break;
          if (st.foot === side && !(st as { n4Done?: boolean }).n4Done) return st;
        }
        return null;
      };
      const takePlanned = (f: typeof this.leftFoot, st: FootworkPattern['steps'][number]) => {
        this.stepSrc = 4;
        // (R3c: it keeps its planned landing time: a longer swing instead of an early landing and a second step)
        const dur = r3cOn() ? THREE.MathUtils.clamp(st.start + st.duration - this.patternClock, st.duration, st.duration + (r3dOn() ? R3D_EARLY_EXTRA : R3C_EARLY_EXTRA)) : st.duration;
        this.startFootStep(f, pat ? this.r3cPatternTarget(pat, st) : st.target, Math.max(0.09, dur), st.lift, st.kind !== 'lunge');
        (st as { n4Done?: boolean }).n4Done = true;
        if (pat?.recovery && st.kind === 'push') this.lungeStanceTimer = -1;
      };
      if (isLungeState) {
        // the lunge lead foot stays planted unless the leg cannot hold it, or the recovery push carries
        // the pelvis out of its reach: then it lifts (the recovery's own push step, taken early)
        const f = this.rightFoot;
        if (!f.stepping && f.n4Down >= 2) {
          // (looser than in running: a re-plant during the lunge adds a touchdown next to the contact)
          const slipping = f.resid > 0.03 || f.n4Travel > 0.045;
          const leaving = N4_LUNGE_EARLY_PUSH && Boolean(pat?.recovery) && this.n4HipDist(this.rightHip, f.worldPos, pel) > reach;
          if (slipping || leaving) {
            const planned = plannedFor('R');
            if (planned) takePlanned(f, planned);
            else if (slipping) {
              this.stepSrc = 10;
              this.startFootStep(f, rIdeal, 0.11, 0.06);
            }
          }
        }
      } else {
        for (const [f, other, isLeft, side] of [
          [this.leftFoot, this.rightFoot, true, 'L'],
          [this.rightFoot, this.leftFoot, false, 'R'],
        ] as const) {
          if (f.stepping) continue;
          const slipping = f.n4Down >= 2 && (f.resid > 0.015 || f.n4Travel > 0.03);
          if (!slipping) {
            // the lunge lead foot in the recovery keeps its stance until the recovery's own push step
            // (or until it really slips): lifting it on the predicted reach cut the lunge stance short
            if (side === 'R' && pat?.recovery && plannedFor('R')?.kind === 'push') continue;
            if (this.n4HipDist(this.n4Hip(f), f.worldPos, pel) <= reach) continue;
            // R3c: no predictive lift right after a touch-down (the reach drop settles a landing first)
            if (r3c && this.r3cSinceLand(f) < R3C_SETTLE) continue;
            if (other.stepping && other.progress < 0.3 && horizSpeed < 2.5) continue;
          }
          let planned = plannedFor(side);
          if (planned && !slipping && planned.start - this.patternClock <= N4_LOOKAHEAD * 0.5) continue; // due now
          if (planned && planned.kind === 'lunge') planned = null;
          if (planned) {
            takePlanned(f, planned);
          } else {
            this.stepSrc = slipping ? 10 : 3;
            if (r3c && this.r3c.on && !pat && this.animState === 'run') {
              this.r3cLaunch(f, isLeft, horizSpeed);
            } else {
              const dur = THREE.MathUtils.clamp(0.205 - horizSpeed * 0.013, 0.12, 0.19);
              this.startFootStep(f, this.computeIdealFootWorld(isLeft, dur + 0.08 + R3B_EXTRA_LEAD * this.r3b.w), dur, horizSpeed > 2.2 ? 0.12 : 0.08);
            }
          }
          break;
        }
      }
    }

    // M3 catch-up step: a planted foot the leg can no longer reach (body ran / turned past it) skated
    // along with the hip wherever the reactive stepping above is off (footwork patterns, overhead lock,
    // split step) -- ~80% of the planted-foot slide. Step it under the body instead. Not the lunge feet
    // (lead foot stays planted, the rear foot is dragged) and not during a scissor swap.
    if (m3 && !this.scissorInFlight && !(isLungeState && this.lungeRecoilTimer <= 0)) {
      const freeRun = !this.footPattern && !isOverheadLock && this.animState !== 'split_step';
      const pat = this.footPattern;
      const plannedSoon = (side: 'L' | 'R'): boolean => {
        if (!pat) return false;
        for (let i = this.patternNextStep; i < pat.steps.length; i++) {
          const st = pat.steps[i];
          if (st.start - this.patternClock > 0.1) break;
          if (st.foot === side) return true;
        }
        return false;
      };
      if (!freeRun) {
        for (const [f, other, ideal, side] of [
          [this.leftFoot, this.rightFoot, lIdeal, 'L'],
          [this.rightFoot, this.leftFoot, rIdeal, 'R'],
        ] as const) {
          if (f.stepping || f.resid <= 0.008) continue;
          if (other.stepping && other.progress < 0.4) continue;
          // R3c: a foot that has just landed gets the reach drop first (its pelvis is higher)
          if (r3c && this.r3cSinceLand(f) < R3C_SETTLE) continue;
          if (plannedSoon(side)) continue;
          this.stepSrc = 5;
          this.startFootStep(f, ideal, 0.13, 0.06);
          break;
        }
      }
    }

    // Dynamic pelvis vertical drop when feet spread wide (deep lunge / split-step) + bounce on step push-off / scissor-kick!
    const footSpan = Math.hypot(
      this.leftFoot.worldPos.x - this.rightFoot.worldPos.x,
      this.leftFoot.worldPos.z - this.rightFoot.worldPos.z
    );
    const maxLegReach = 0.80 * this.heightScale;
    // (R3d: no span clamp while running: a swing foot far from the stance foot lowered the pelvis ~4 cm below
    // its running height every step, and a double support of a long stride dropped it 5 cm for a frame or two;
    // the per-foot reach drop below keeps each planted foot in reach)
    const spanOff = r3dOn() && this.animState === 'run';
    const halfSpan = spanOff ? 0 : Math.min(maxLegReach * 0.90, footSpan * 0.5);
    const maxPelvisY = Math.sqrt(Math.max(0.14, maxLegReach * maxLegReach - halfSpan * halfSpan)) + 0.055;
    if (!this.rightFoot.stepping) this.scissorInFlight = false; // the racket-leg swap step landed
    // M3: the swap stays airborne until both feet land, even when the stroke state ends mid-swap
    // (that used to drop the pelvis ~0.1 m in one frame and snap both knees)
    const isScissorAir = m3
      ? this.scissorInFlight && this.rightFoot.stepping
      : isOverheadLock && this.leftFoot.stepping && this.rightFoot.stepping;
    let stepBounce = isScissorAir
      ? Math.sin(this.rightFoot.progress * Math.PI) * 0.14
      : (this.leftFoot.stepping ? Math.sin(this.leftFoot.progress * Math.PI) * 0.045 : 0) +
        (this.rightFoot.stepping ? Math.sin(this.rightFoot.progress * Math.PI) * 0.045 : 0);
    if (m3 && !isScissorAir) {
      // M3 vertical bob from foot events only: rise through the push-off / swing (peaks early in
      // the swing), dip when the foot strikes and the leg loads
      const swingRise = (f: typeof this.leftFoot) =>
        f.stepping ? Math.sin(Math.min(1, f.progress * 1.25) * Math.PI) * Math.min(0.04, f.liftHeight * 0.4) : 0;
      stepBounce = Math.max(swingRise(this.leftFoot), swingRise(this.rightFoot));
      if (this.strikeDipT < this.strikeDipDur) {
        stepBounce -= this.strikeDipDepth * Math.sin((Math.PI * this.strikeDipT) / this.strikeDipDur);
      }
    }

    const desiredPelvisY = isScissorAir
      ? m3
        ? // the legs' reach clamp stays on through the swap (removing it lifted the pelvis in one frame)
          Math.min(this.bodyPivot.position.y, maxPelvisY) + stepBounce
        : this.bodyPivot.position.y + stepBounce
      : Math.min(this.bodyPivot.position.y + stepBounce, maxPelvisY);
    this.bodyPivot.position.y = Math.max(0.42 * this.heightScale, desiredPelvisY);
    this.root.updateMatrixWorld(true);
    if (m3) {
      // M3 reach: the span clamp above assumes both feet sit symmetrically under the pelvis. A planted
      // foot farther from its own hip (trailing foot, stance foot while the body travels) could not be
      // reached, so the ankle hung short of its anchor and slid as the body moved. Lower the pelvis
      // until every planted ankle is within reach (eased in so a landing far foot does not drop it at once).
      const hs = this.heightScale;
      const reach = (2 * 0.41 - 0.012) * hs;
      let need = 0;
      let needHeld = 0;
      const hipW = new THREE.Vector3();
      for (const [f, hip] of [
        [this.leftFoot, this.leftHip],
        [this.rightFoot, this.rightHip],
      ] as const) {
        if (f.stepping) continue;
        if (n4 && f === this.leftFoot && isLungeState) continue; // N4: the lunge rear foot drags instead
        hip.getWorldPosition(hipW);
        const d = Math.hypot(hipW.x - f.worldPos.x, hipW.z - f.worldPos.z);
        let maxHipY = f.worldPos.y + 0.056 * hs + Math.sqrt(Math.max(0, reach * reach - d * d));
        // R3c: a rear foot pushes off from its ball (heel rise) instead of pulling the pelvis down
        if (r3c && this.r3b.w > 0) maxHipY += this.r3bHeelAllowance(f.worldPos, this.pos);
        need = Math.max(need, hipW.y - maxHipY);
        if (f.n4Down >= 3) needHeld = Math.max(needHeld, hipW.y - maxHipY);
      }
      if (r3dOn() && this.animState === 'run' && this.legIkBlend > 0.5) {
        // R3d: a running swing foot reaches down for its landing: in the last part of the swing the pelvis may
        // not stand higher than the knee-bent touch-down reach allows at the predicted pelvis position (the
        // other foot's swing lift had raised it 3-4 cm just before touch-down, the leg landed locked straight
        // and the fresh plant slipped and was re-stepped within 20 ms)
        const tdReach = 2 * 0.41 * hs * R3D_TD_REACH;
        for (const [f, hip] of [
          [this.leftFoot, this.leftHip],
          [this.rightFoot, this.rightHip],
        ] as const) {
          if (!f.stepping || !f.n4Clamp || f.progress < 0.55) continue;
          const tau = (1 - f.progress) * f.duration;
          const pel = this.n4PelvisAhead(tau, r3dPel);
          hip.getWorldPosition(hipW);
          const d = Math.hypot(hipW.x + pel.x - this.pos.x - f.targetPos.x, hipW.z + pel.z - this.pos.z - f.targetPos.z);
          const maxHipY = 0.056 * hs + Math.sqrt(Math.max(0, tdReach * tdReach - d * d));
          need = Math.max(need, (hipW.y - maxHipY) * THREE.MathUtils.smoothstep(f.progress, 0.55, 0.9));
        }
      }
      const k = 1 - Math.exp(-dt * 40);
      this.reachDrop += (need - this.reachDrop) * (need > this.reachDrop ? k : k * 0.5);
      // N4: a foot that has been down a few frames has no landing pop to soften: follow its reach at
      // once, so a rising / turning pelvis never pulls that planted ankle off its anchor
      if (n4) this.reachDrop = Math.max(this.reachDrop, needHeld);
      if (this.reachDrop > 1e-4) {
        this.bodyPivot.position.y = Math.max(0.42 * hs, this.bodyPivot.position.y - this.reachDrop);
        this.root.updateMatrixWorld(true);
      }
    }
    if (n4) {
      // N4: the pelvis may not rise faster than 1.2 m/s while a foot is planted (stroke -> run pose
      // switches lifted it 4 cm in one frame; the speed-limited legs could not follow and the planted
      // ankle was pulled off its anchor)
      const planted = (!this.leftFoot.stepping || !this.rightFoot.stepping) && this.legIkBlend > 0.5;
      if (planted && this.n4PrevPelvisY != null && this.bodyPivot.position.y > this.n4PrevPelvisY + 1.2 * dt) {
        this.bodyPivot.position.y = this.n4PrevPelvisY + 1.2 * dt;
        this.root.updateMatrixWorld(true);
      }
      this.n4PrevPelvisY = this.bodyPivot.position.y;
    } else {
      this.n4PrevPelvisY = null;
    }

    // Compute independent toe-out / lunge / coil ankle Y yaw for authentic shoe angles!
    let leftToeYaw = 0.16;
    let rightToeYaw = -0.16;
    if (this.animState === 'split_step' || this.animState === 'idle') {
      // Classic badminton wide ready stance: toes angled ~20° outward!
      leftToeYaw = 0.35;
      rightToeYaw = -0.35;
    } else if (isLungeState) {
      // Lead right sneaker points slightly outward along lunge; trailing left sneaker turns ~46° sideways on inner edge!
      leftToeYaw = 0.80;
      rightToeYaw = -0.22;
    } else if (isOverheadLock) {
      // Sideways trophy coil: rear right foot braced outward (~28°), front left foot slightly open
      leftToeYaw = 0.24;
      rightToeYaw = -0.48;
    }

    // R3b: push-off heel rise of a planted rear foot (the ankle rises, the foot pitches toe down about the ball)
    let lHeelPitch = 0;
    let rHeelPitch = 0;
    let lTarget: THREE.Vector3 = this.leftFoot.worldPos;
    let rTarget: THREE.Vector3 = this.rightFoot.worldPos;
    if (r3bOn()) {
      const hl = this.r3bUpdateHeel(this.leftFoot, this.leftHip, dt);
      const hr = this.r3bUpdateHeel(this.rightFoot, this.rightHip, dt);
      const ball = R3B_BALL * this.heightScale;
      if (hl > 0) {
        lTarget = r3TmpA.copy(this.leftFoot.worldPos);
        lTarget.y += hl;
        lHeelPitch = Math.asin(Math.min(0.9, hl / ball));
      }
      if (hr > 0) {
        rTarget = r3TmpB.copy(this.rightFoot.worldPos);
        rTarget.y += hr;
        rHeelPitch = Math.asin(Math.min(0.9, hr / ball));
      }
    }

    // Solve Exact Analytical 2-Bone Leg IK for both legs!
    const isTrailingLungeFoot = isLungeState && !this.leftFoot.stepping;
    this.solveTwoBoneLegIK(
      this.leftHip,
      this.leftKnee,
      this.leftAnkle,
      lTarget,
      this.legIkBlend,
      this.leftFoot.stepping,
      isTrailingLungeFoot,
      leftToeYaw,
      (r3W > 0 ? r3W * this.r3AnkleRoll(this.leftFoot) : 0) + lHeelPitch
    );
    // M3 lunge: lead foot reaches heel first (toes up) and rolls flat over ~0.14 s after the strike
    let rightAnkleBias = 0;
    if (m3) {
      if (this.lungeStepInFlight && this.rightFoot.stepping) {
        const u = THREE.MathUtils.clamp((this.rightFoot.progress - 0.4) / 0.5, 0, 1);
        rightAnkleBias = -0.42 * u * u * (3 - 2 * u);
      } else if (this.heelRollTimer > 0) {
        rightAnkleBias = -0.42 * (this.heelRollTimer / 0.14);
      }
    }
    this.n4LungeStrike =
      isLungeState && motionOn('n2') && this.lungeStanceTimer >= 0 && this.lungeStanceTimer < N4_LUNGE_STRIKE_S;
    this.solveTwoBoneLegIK(
      this.rightHip,
      this.rightKnee,
      this.rightAnkle,
      rTarget,
      this.legIkBlend,
      this.rightFoot.stepping,
      false,
      rightToeYaw,
      rightAnkleBias + (r3W > 0 ? r3W * this.r3AnkleRoll(this.rightFoot) : 0) + rHeelPitch
    );
    this.root.updateMatrixWorld(true);
    if (m3) this.updateFootResidual(isLungeState);
    if (n4) {
      for (const [f, ankle] of [
        [this.leftFoot, this.leftAnkle],
        [this.rightFoot, this.rightAnkle],
      ] as const) {
        ankle.getWorldPosition(n4TmpA);
        f.n4Travel =
          f.stepping || f.dragging || f.n4Down <= 1 || !f.n4AnkleOk
            ? 0
            : f.n4Travel + Math.hypot(n4TmpA.x - f.n4Ankle.x, n4TmpA.z - f.n4Ankle.z);
        f.n4Ankle.copy(n4TmpA);
        f.n4AnkleOk = this.legIkBlend > 0.5;
      }
    }

    if (landedStep && horizSpeed > 3.6 && this.pendingDust === 'none') {
      this.pendingDust = 'step';
    }
    return landedStep;
  }

  /**
   * M3: how far the leg IK left each ankle from its anchor. In a lunge the rear foot that cannot be
   * reached is dragged: its anchor slides toward the reached point (Kuntze's rear-foot drag) and it is
   * flagged as dragging, not planted. Elsewhere the residual triggers a step next frame.
   */
  private updateFootResidual(isLungeState: boolean): void {
    const a = new THREE.Vector3();
    for (const [f, ankle] of [
      [this.leftFoot, this.leftAnkle],
      [this.rightFoot, this.rightAnkle],
    ] as const) {
      f.dragging = false;
      if (f.stepping || this.legIkBlend < 0.5) {
        f.resid = 0;
        continue;
      }
      ankle.getWorldPosition(a);
      f.resid = Math.hypot(a.x - f.worldPos.x, a.z - f.worldPos.z);
      if (motionOn('n4') && f.n4Down <= 1 && f.resid > 0.005 && !(isLungeState && f === this.leftFoot)) {
        // N4 touchdown frame: the leg could not put the ankle on the landing point (reach / joint
        // limits): the foot touches down where the leg put it
        f.worldPos.set(a.x, 0, a.z);
        f.resid = 0;
      }
      if (isLungeState && f === this.leftFoot && f.resid > 0.01) {
        // rear-foot drag: the anchor slides toward the reached point at <= 1.2 m/s
        f.dragging = true;
        const step = Math.min(f.resid, 1.2 * this.legIkDt);
        f.worldPos.x += ((a.x - f.worldPos.x) / f.resid) * step;
        f.worldPos.z += ((a.z - f.worldPos.z) / f.resid) * step;
        f.resid -= step;
      }
    }
  }

  /**
   * Closed-form Analytical 2-Bone Leg IK in bodyPivot local space (L1 = L2 = 0.41):
   * Solves hip pitch/roll, knee flexion, and flat-to-court ankle pitch/yaw/roll so planted
   * sneakers lock cleanly onto world-space court coordinates without sliding!
   */
  private solveTwoBoneLegIK(
    hip: THREE.Group,
    knee: THREE.Group,
    ankle: THREE.Group,
    soleWorldTarget: THREE.Vector3,
    weight: number,
    isStepping: boolean,
    isTrailingLungeDrag: boolean,
    targetToeYaw: number,
    ankleBias = 0
  ): void {
    if (weight <= 0.01) return;

    const L = 0.41; // Exact thigh & shin bone lengths in bodyPivot local space
    const ankleWorldTarget = soleWorldTarget.clone();
    ankleWorldTarget.y += 0.056 * this.heightScale;

    const bodyInv = new THREE.Matrix4().copy(this.bodyPivot.matrixWorld).invert();
    const targetInBody = ankleWorldTarget.applyMatrix4(bodyInv);
    const rel = targetInBody.sub(hip.position);

    const dist = THREE.MathUtils.clamp(rel.length(), 0.24, 2 * L - 0.008);
    let clampBits = rel.length() > 2 * L - 0.008 ? 1 : rel.length() < 0.24 ? 2 : 0;
    const u = rel.clone().normalize();

    const cosHalf = THREE.MathUtils.clamp(dist / (2 * L), -0.999, 0.999);
    const halfAngle = Math.acos(cosHalf);
    const ikKneeX = THREE.MathUtils.clamp(2 * halfAngle, 0.10, 2.25);
    if (2 * halfAngle > 2.25) clampBits |= 64;

    let ikHipZ: number;
    let ikHipX: number;
    if (m3On()) {
      // Exact solve for hip = Rx(a)·Rz(z), knee = Rx(k): the ankle lies along Rx(a)·Rz(z)·Rx(k/2)·(0,-1,0).
      // The legacy split (z = asin(u.x), a = pitch - k/2) ignores that Rz and Rx(k/2) do not commute, which
      // left the planted ankle up to several cm off its anchor whenever the hip rolled (foot slide).
      const ch = Math.cos(halfAngle);
      const sh = Math.sin(halfAngle);
      // N4: wider hip roll (the pelvis yaws / rolls under a planted foot in strokes; the old 0.95 rad stop
      // pulled such ankles off their anchors)
      const zArg = motionOn('n4') ? 0.93 : 0.84;
      const zLim = motionOn('n4') ? 1.2 : 0.95;
      const zFree = Math.asin(THREE.MathUtils.clamp(u.x / Math.max(0.2, ch), -1, 1));
      ikHipZ = THREE.MathUtils.clamp(Math.asin(THREE.MathUtils.clamp(u.x / Math.max(0.2, ch), -zArg, zArg)), -zLim, zLim);
      if (Math.abs(zFree - ikHipZ) > 1e-6) clampBits |= 4;
      // after Rz(z): w = (ch·sin z, -ch·cos z, -sh); Rx(a) turns (w.y, w.z) onto (u.y, u.z)
      const a = Math.atan2(u.z, u.y) - Math.atan2(-sh, -ch * Math.cos(ikHipZ));
      // N4: hip flexion up to 2.4 rad relative to the pitched body pivot (the pivot carries the trunk lean,
      // so ~125 deg true hip flexion in a deep lunge): the lunge lead leg hit
      // the old 1.85 rad stop, so its ankle hung up to 18 cm short of the planted foot
      ikHipX = THREE.MathUtils.clamp(Math.atan2(Math.sin(a), Math.cos(a)), motionOn('n4') ? -2.4 : -1.85, 1.35);
      if (Math.abs(Math.atan2(Math.sin(a), Math.cos(a)) - ikHipX) > 1e-6) clampBits |= ikHipX < 0 ? 8 : 128;
    } else {
      ikHipZ = THREE.MathUtils.clamp(Math.asin(THREE.MathUtils.clamp(u.x, -0.84, 0.84)), -0.95, 0.95);
      const pitchToTarget = Math.atan2(-u.z, -u.y);
      ikHipX = THREE.MathUtils.clamp(pitchToTarget - halfAngle, -1.85, 1.35);
    }

    // Orient ankle flat onto the green court mat (or trailing inner-toe drag on deep lunges!)
    const totalPitch = this.bodyPivot.rotation.x + ikHipX + ikKneeX;
    const totalRoll = this.bodyPivot.rotation.z + ikHipZ;
    let ikAnkleX = isTrailingLungeDrag
      ? 0.72
      : isStepping
        ? THREE.MathUtils.clamp(-totalPitch + 0.16 + ankleBias, -0.65, 0.65)
        : THREE.MathUtils.clamp(-totalPitch + ankleBias, -0.78, 0.78);
    let ikAnkleZ = isTrailingLungeDrag
      ? -0.42
      : THREE.MathUtils.clamp(-totalRoll, -0.52, 0.52);
    if (m3On()) {
      // M3: the drag / stepping / toe-out targets switch with the foot state; ease them (~70 ms) so the
      // ankle does not pop by up to 1.5 rad in one frame when a lunge starts or the trailing foot steps
      let sm = this.ankleSmooth.get(ankle);
      if (!sm) {
        sm = { drag: 0, step: 0, yaw: targetToeYaw, init: false };
        this.ankleSmooth.set(ankle, sm);
      }
      const k = sm.init ? 1 - Math.exp(-this.legIkDt * 14) : 1;
      sm.init = true;
      sm.drag += ((isTrailingLungeDrag ? 1 : 0) - sm.drag) * k;
      sm.step += ((isStepping ? 1 : 0) - sm.step) * k;
      sm.yaw += (targetToeYaw - sm.yaw) * k;
      const lim = THREE.MathUtils.lerp(0.78, 0.65, sm.step);
      // (R3 running: the swing-foot roll comes from ankleBias instead of the fixed 0.16 toe-down)
      const free = THREE.MathUtils.clamp(-totalPitch + 0.16 * sm.step * (1 - this.r3.runW) + ankleBias, -lim, lim);
      ikAnkleX = THREE.MathUtils.lerp(free, 0.72, sm.drag);
      ikAnkleZ = THREE.MathUtils.lerp(THREE.MathUtils.clamp(-totalRoll, -0.52, 0.52), -0.42, sm.drag);
      targetToeYaw = sm.yaw;
    }

    hip.rotation.x = THREE.MathUtils.lerp(hip.rotation.x, ikHipX, weight);
    hip.rotation.z = THREE.MathUtils.lerp(hip.rotation.z, ikHipZ, weight);
    knee.rotation.x = THREE.MathUtils.lerp(knee.rotation.x, ikKneeX, weight);
    ankle.rotation.x = THREE.MathUtils.lerp(ankle.rotation.x, ikAnkleX, weight);
    ankle.rotation.y = THREE.MathUtils.lerp(ankle.rotation.y, targetToeYaw, weight);
    ankle.rotation.z = THREE.MathUtils.lerp(ankle.rotation.z, ikAnkleZ, weight);
    if (m3On()) {
      // M3 joint-speed limit (45 rad/s): the closed-form solve is hypersensitive when the ankle target
      // comes close to the hip (deep lunge / pelvis drop: hip roll = asin(u.x / cos(half knee angle)))
      // and when a target switches; that swept hip roll / knee by 0.3-0.5 rad per 1/240 s frame
      const cur = [hip.rotation.x, hip.rotation.z, knee.rotation.x, ankle.rotation.x, ankle.rotation.z];
      const prev = this.legIkPrev.get(ankle);
      const n4 = motionOn('n4');
      let w = n4 ? [0, 0, 0, 0, 0] : undefined;
      if (prev && prev.frame === this.legIkFrame - 1) {
        const lim = 45 * this.legIkDt;
        if (n4) {
          // N4: angular velocity AND angular acceleration limit (legs <= 24 rad/s, <= 2200 rad/s^2):
          // the target velocity this frame (reach the IK solution in one frame) may change by at most
          // N4_LEG_ACC * dt from last frame's velocity. A target switch (catch-up step, IK target or
          // stance change) is thereby blended over a few frames instead of a velocity step (kink).
          const dtl = Math.max(1e-4, this.legIkDt);
          const pw = prev.w ?? [0, 0, 0, 0, 0];
          w = cur.map((c, i) => {
            const want = (c - prev.v[i]) / dtl;
            // (N2 + N4: the lunge lead leg at the heel strike keeps only the M3 45 rad/s limit)
            const strike = this.n4LungeStrike && ankle === this.rightAnkle;
            const acc = strike ? Infinity : N4_LEG_ACC * dtl;
            const vel = strike ? 45 : N4_LEG_VEL;
            let v = THREE.MathUtils.clamp(want, pw[i] - acc, pw[i] + acc);
            v = THREE.MathUtils.clamp(v, -vel, vel);
            if (Math.abs(v - want) > 1e-6 && i < 3) clampBits |= 16;
            return v;
          });
          for (let i = 0; i < cur.length; i++) cur[i] = prev.v[i] + w[i] * dtl;
        } else
        for (let i = 0; i < cur.length; i++) {
          if (Math.abs(cur[i] - prev.v[i]) > lim && i < 3) clampBits |= 16;
          cur[i] = prev.v[i] + THREE.MathUtils.clamp(cur[i] - prev.v[i], -lim, lim);
        }
        hip.rotation.x = cur[0];
        hip.rotation.z = cur[1];
        knee.rotation.x = cur[2];
        ankle.rotation.x = cur[3];
        ankle.rotation.z = cur[4];
      }
      this.legIkPrev.set(ankle, { frame: this.legIkFrame, v: cur, w });
    }
    if (weight < 0.98) clampBits |= 32;
    this.legIkClamp.set(ankle, clampBits);
  }

  private applyRacketContactIK(weight: number): void {
    this.root.updateMatrixWorld(true);
    const shWorld = new THREE.Vector3();
    this.rightShoulder.getWorldPosition(shWorld);

    const toBallWorld = new THREE.Vector3().subVectors(this.ikTargetWorld, shWorld);
    const dist = toBallWorld.length();
    if (dist < 0.15) return;

    const torsoInv = new THREE.Matrix4().copy(this.torso.matrixWorld).invert();
    const localTarget = this.ikTargetWorld.clone().applyMatrix4(torsoInv);
    const shLocal = this.rightShoulder.position;
    const dirLocal = new THREE.Vector3().subVectors(localTarget, shLocal).normalize();

    const ikShZ = THREE.MathUtils.clamp(
      Math.asin(THREE.MathUtils.clamp(dirLocal.x, -0.95, 0.95)),
      -1.35,
      1.35
    );
    const ikShX = -Math.atan2(dirLocal.z, -dirLocal.y);

    const reachRatio = THREE.MathUtils.clamp(dist / 1.05, 0.35, 1.0);
    const ikElX = -1.15 * (1 - reachRatio) - 0.08;

    const w = THREE.MathUtils.clamp(weight * 0.84, 0, 0.84);
    this.rightShoulder.rotation.x = THREE.MathUtils.lerp(this.rightShoulder.rotation.x, ikShX, w);
    this.rightShoulder.rotation.z = THREE.MathUtils.lerp(this.rightShoulder.rotation.z, ikShZ, w);
    this.rightElbow.rotation.x = THREE.MathUtils.lerp(this.rightElbow.rotation.x, ikElX, w);
    this.root.updateMatrixWorld(true);
  }

  /**
   * M5: shuttle position this frame (null = not in play -> head goes back to the legacy net-facing
   * pose). Called by BadmintonGame before update().
   */
  public setLookTarget(pos: THREE.Vector3 | null): void {
    if (pos) {
      this.lookTarget.copy(pos);
      this.hasLookTarget = true;
    } else {
      this.hasLookTarget = false;
    }
  }

  /**
   * M5 (motion-model-plan M5 / realism P1): head & eyes look at the shuttle (yaw +-80 deg,
   * pitch +-60 deg, gaze point smoothed in world space with a 70 ms time constant, so the head
   * does not lag when the trunk rotates), lock on the expected contact point ~100 ms before
   * contact and stay world-stable through contact (the torso whips underneath), then resume
   * tracking. The non-racket hand points at the shuttle during the overhead prep / coil and lets
   * go before the left-arm pull-down of the kinetic chain starts. Works on the joint rotations
   * after the pose is applied; the skinned avatar copies headGroup / leftShoulder quaternions.
   */
  private applyLookAtM5(dt: number): void {
    const st = this.animState;
    const free = st !== 'dive' && st !== 'celebrate' && st !== 'dejected';
    const want = this.hasLookTarget && free;
    this.lookW += ((want ? 1 : 0) - this.lookW) * (1 - Math.exp(-dt / 0.18));

    const timing = STROKE_TIMING[st];
    const tRel = this.animTimer - this.strokeContactTime;
    const scale = this.strokeCurveScale;
    const inLock = Boolean(timing) && tRel >= -0.1 * scale && tRel <= 0.06;
    if (inLock && !this.lookLocked) {
      this.lookLocked = true;
      this.lookLockPoint.copy(this.strokeIkActive ? this.ikTargetWorld : this.lookTarget);
    } else if (!inLock) {
      this.lookLocked = false;
    }
    if (this.lookW < 1e-3 && !want) {
      this.lookInit = false;
      this.pointW = 0;
      return;
    }

    this.root.updateMatrixWorld(true);
    if (want || this.lookLocked) {
      const aim = this.lookLocked ? this.lookLockPoint : this.lookTarget;
      // smooth pursuit of the shuttle (tau 70 ms); quick settle onto the lock point (30 ms)
      const tau = this.lookLocked ? 0.03 : 0.07;
      if (this.lookInit) this.lookPoint.lerp(aim, 1 - Math.exp(-dt / tau));
      else this.lookPoint.copy(aim);
      const local = _m5v.copy(this.lookPoint);
      this.torso.worldToLocal(local);
      local.sub(this.headGroup.position);
      const hor = Math.hypot(local.x, local.z);
      let yaw = Math.atan2(local.x, local.z);
      // Directly behind: keep turning to the side the head already favours (no left/right flip)
      if (Math.abs(yaw) > 2.6 && this.lookInit) yaw = (this.lookYaw >= 0 ? 1 : -1) * Math.PI;
      yaw = THREE.MathUtils.clamp(yaw, -M5_YAW_LIMIT, M5_YAW_LIMIT);
      // YXZ head: negative pitch = looking up
      const pitch = THREE.MathUtils.clamp(-Math.atan2(local.y, Math.max(1e-4, hor)), -M5_PITCH_LIMIT, M5_PITCH_LIMIT);
      if (this.lookInit) {
        // rate limit (25 rad/s): only bites on a left/right flip, never on trunk counter-rotation
        const maxStep = 25 * dt;
        this.lookYaw += THREE.MathUtils.clamp(yaw - this.lookYaw, -maxStep, maxStep);
        this.lookPitch += THREE.MathUtils.clamp(pitch - this.lookPitch, -maxStep, maxStep);
      } else {
        this.lookYaw = yaw;
        this.lookPitch = pitch;
      }
      this.lookInit = true;
    }
    const w = this.lookW;
    const hr = this.headGroup.rotation;
    hr.set(
      THREE.MathUtils.lerp(hr.x, this.lookPitch, w),
      THREE.MathUtils.lerp(hr.y, this.lookYaw, w),
      0
    );

    // Non-racket hand points at the shuttle while the overhead coil builds
    const overheadStroke = st === 'swing_overhead' || st === 'swing_smash' || st === 'jump_smash';
    const pointing =
      want &&
      (st === 'prep_overhead' || (st === 'run' && this.upperPrep === 'overhead' && this.upperPrepBlend > 0.3) || overheadStroke);
    this.pointW += ((pointing ? 1 : 0) - this.pointW) * (1 - Math.exp(-dt / 0.12));
    // Let go before the left-arm pull-down (chain onset ~ -190 ms) so the kinetic chain is untouched.
    // The fade is consumed into pointW: once released the arm stays released when the stroke hands
    // over to run / prep (a stateless fade jumped back to full weight there: ~2.6 rad one-frame lShX pop)
    if (overheadStroke) {
      const strokeFade = 1 - THREE.MathUtils.smoothstep(tRel, -0.27 * scale, -0.2 * scale);
      // at most a 100 ms release, so a reflex stroke that starts past -200 ms does not drop the arm in one frame
      this.pointW = Math.max(Math.min(this.pointW, strokeFade), this.pointW - dt / 0.1);
    }
    const wArm = this.pointW * 0.9;
    if (wArm > 1e-3) {
      const d = _m5v.copy(this.lookTarget);
      this.torso.worldToLocal(d);
      d.sub(this.leftShoulder.position).normalize();
      // Arm hangs along -Y: lShZ abducts toward +X (character left), lShX raises it forward/up
      // Branch cut of atan2 moved opposite the usable range (centre ~-2.2 rad): a target passing over /
      // behind the head used to wrap +-pi and the clamp then jumped -3.05 -> -1.4 in one frame
      let ax = Math.atan2(-d.z, -d.y);
      if (ax > 0.94) ax -= Math.PI * 2;
      let desX = THREE.MathUtils.clamp(ax, -3.05, -1.4);
      let desZ = THREE.MathUtils.clamp(Math.asin(THREE.MathUtils.clamp(d.x, -0.9, 0.9)), -0.3, 1.0);
      // Rate-limited aim (a lob target can swing across the shoulder quickly)
      if (this.pointAimInit) {
        const maxStep = 10 * dt;
        desX = this.pointAimX + THREE.MathUtils.clamp(desX - this.pointAimX, -maxStep, maxStep);
        desZ = this.pointAimZ + THREE.MathUtils.clamp(desZ - this.pointAimZ, -maxStep, maxStep);
      }
      this.pointAimX = desX;
      this.pointAimZ = desZ;
      this.pointAimInit = true;
      const ls = this.leftShoulder.rotation;
      ls.x = THREE.MathUtils.lerp(ls.x, desX, wArm);
      ls.z = THREE.MathUtils.lerp(ls.z, desZ, wArm);
      this.leftElbow.rotation.x = THREE.MathUtils.lerp(this.leftElbow.rotation.x, -0.12, wArm);
    } else {
      this.pointAimInit = false;
    }
  }

  /**
   * M10 (realism S7): forehand grip vs backhand (thumb) grip. The racket turns ~24 deg about the
   * handle inside the hand (and the skinned thumb moves onto the back bevel) while a backhand is
   * prepared; the grip never changes in the last 80 ms before / 100 ms after contact.
   */
  private updateGripM10(dt: number): void {
    const on = motionOn('m10');
    let target = 0;
    if (on) {
      const st = this.animState;
      const tRel = this.animTimer - this.strokeContactTime;
      const lungeBh = this.lungeSide < 0;
      const backhandStroke =
        st === 'swing_backhand' || ((st === 'swing_net_touch' || st === 'swing_underhand_lunge') && lungeBh);
      const backhandPrep =
        st === 'prep_backhand' ||
        (st === 'prep_lunge' && lungeBh) ||
        (st === 'run' && this.upperPrepBlend > 0.2 && (this.upperPrep === 'backhand' || (this.upperPrep === 'lunge' && lungeBh)));
      target = backhandPrep || (backhandStroke && tRel < 0.2) ? 1 : 0;
      if (STROKE_TIMING[st] && tRel > -0.08 && tRel < 0.1) target = this.gripBlend; // hold through contact
    }
    this.gripBlend += (target - this.gripBlend) * (1 - Math.exp(-dt / 0.06));
    if (Math.abs(this.gripBlend - target) < 1e-4) this.gripBlend = target;
    if (this.gripBlend === this.gripApplied) return;
    this.gripApplied = this.gripBlend;
    if (this.racketHolder) this.racketHolder.rotation.y = GRIP_BACKHAND_ROT * this.gripBlend;
    this.avatar?.setGripBlend(this.gripBlend);
  }

  /**
   * M10 contact IK. The M1 curves already bring the racket close to the shuttle; this adds the
   * remaining correction as an additive offset  delta * bell(tRel)  (bell = cos^2, 1 at contact
   * with zero slope), so every curve channel keeps its velocity profile (shoulder IR / elbow
   * extension peaks are not flattened). The correction is solved on the predicted CONTACT pose
   * (curves sampled at tRel = 0, root advanced by the current velocity) and distributed
   * proximal -> distal: thorax side bend (and a little trunk pitch) first, then the shoulder,
   * the wrist, and the elbow only covers the last <= 3 cm.
   */
  private applyContactIKM10(tRel: number, dt: number): void {
    const ik = this.ik10;
    const H = IK10_HALF * this.strokeCurveScale;
    ik.ramp = Math.min(1, ik.ramp + dt / 0.05);
    if (tRel <= 0.004 && tRel > -H * IK10_ONSET - 0.03) this.solveContactCorrectionM10(tRel);
    ik.appliedW = 0;
    if (!ik.init) return;
    const x = THREE.MathUtils.clamp(tRel < 0 ? tRel / (H * IK10_ONSET) : tRel / (H * IK10_RELEASE), -1, 1);
    const c = Math.cos(x * Math.PI * 0.5);
    const w = c * c * ik.ramp;
    if (w < 1e-4) return;
    ik.appliedW = w;
    this.torso.rotation.z += ik.torsoRoll * w;
    this.torso.rotation.x += ik.torsoPitch * w;
    this.rightShoulder.rotation.x += ik.shX * w;
    this.rightShoulder.rotation.z += ik.shZ * w;
    this.rightWrist.rotation.x += ik.wrX * w;
    this.rightWrist.rotation.z += ik.wrZ * w;
    this.rightElbow.rotation.x += ik.elX * w;
    this.root.updateMatrixWorld(true);
  }

  /** Move the correction the rig carried last frame into the pose (M2: blended out by a transition) */
  private releaseContactIKM10(): void {
    const ik = this.ik10;
    const w = ik.appliedW;
    ik.appliedW = 0;
    if (!(w > 0)) return;
    const add: Array<[keyof JointPose, number]> = [
      ['torsoRoll', ik.torsoRoll * w],
      ['torsoPitch', ik.torsoPitch * w],
      ['rShX', ik.shX * w],
      ['rShZ', ik.shZ * w],
      ['rWristX', ik.wrX * w],
      ['rWristZ', ik.wrZ * w],
      ['rElX', ik.elX * w],
    ];
    const inz = motionOn('m2') && this.poseInzLive ? this.poseInz : null;
    for (const [k, d] of add) {
      this.currentPose[k] += d;
      inz?.addToOutput(k, d);
    }
    if (inz) inz.requestTransition(this.chooseInertialBlend());
  }

  private solveContactCorrectionM10(tRel: number): void {
    const ik = this.ik10;
    const c0 = sampleStroke(this.curveKind(), 0, this.strokeCurveOpts(), {});
    const bp = this.bodyPivot;
    const to = this.torso.rotation;
    const sh = this.rightShoulder.rotation;
    const el = this.rightElbow.rotation;
    const wr = this.rightWrist.rotation;
    const saved = [bp.rotation.y, bp.position.y, to.x, to.y, to.z, sh.x, sh.y, sh.z, el.x, el.y, wr.x, wr.y, wr.z];
    const rootX = this.root.position.x;
    const rootZ = this.root.position.z;

    // Predicted contact pose
    const lead = Math.max(0, -tRel);
    this.root.position.x += this.vel.x * lead;
    this.root.position.z += this.vel.z * lead;
    if (this.animState === 'jump_smash' && lead < this.jumpRise) {
      const q = lead / this.jumpRise;
      bp.position.y += this.jumpHeight * q * q;
    }
    if (c0.bodyYaw !== undefined) bp.rotation.y = c0.bodyYaw;
    to.set(c0.torsoPitch ?? to.x, c0.torsoYaw ?? to.y, c0.torsoRoll ?? to.z);
    sh.set(c0.rShX ?? sh.x, c0.rShY ?? sh.y, c0.rShZ ?? sh.z);
    el.set(c0.rElX ?? el.x, c0.rElY ?? el.y, 0);
    wr.set(c0.rWristX ?? wr.x, c0.rWristY ?? wr.y, wr.z);
    this.root.updateMatrixWorld(true);

    const T = this.ikTargetWorld;
    const P = this.racketCenterMarker.getWorldPosition(_ikV1);
    const out = { torsoRoll: 0, torsoPitch: 0, shX: 0, shZ: 0, wrX: 0, wrZ: 0, elX: 0 };
    const axis = new THREE.Vector3();
    const pivot = _ikV2;
    const err0 = P.distanceTo(T);
    if (err0 > 0.004) {
      const step = (
        obj: THREE.Object3D,
        comp: 'x' | 'y' | 'z',
        key: keyof typeof out,
        gain: number,
        limit: number,
        subtree: THREE.Object3D
      ) => {
        eulerAxisWorld(obj, comp, axis);
        obj.getWorldPosition(pivot);
        let a = ccdAngle(axis, pivot, P, T) * gain;
        if (key === 'elX') {
          // the elbow only closes the last few cm, and never hyper-extends
          const lever = Math.max(0.05, P.distanceTo(pivot));
          const lim = Math.min(limit, IK10_ELBOW_MAX / lever);
          a = THREE.MathUtils.clamp(a, -lim, Math.min(lim, -0.02 - obj.rotation.x));
        } else {
          a = THREE.MathUtils.clamp(a, -limit, limit);
        }
        obj.rotation[comp] += a;
        out[key] = a;
        subtree.updateMatrixWorld(true);
        this.racketCenterMarker.getWorldPosition(P);
      };
      // proximal -> distal: thorax side bend > trunk pitch > shoulder > wrist > elbow (last cm)
      step(this.torso, 'z', 'torsoRoll', 0.6, 0.3, this.torso);
      step(this.torso, 'x', 'torsoPitch', 0.3, 0.15, this.torso);
      step(this.rightShoulder, 'z', 'shZ', 0.55, 0.35, this.rightShoulder);
      step(this.rightShoulder, 'x', 'shX', 0.55, 0.35, this.rightShoulder);
      step(this.rightWrist, 'z', 'wrZ', 0.6, 0.3, this.rightWrist);
      step(this.rightWrist, 'x', 'wrX', 0.6, 0.3, this.rightWrist);
      step(this.rightElbow, 'x', 'elX', 1, 0.2, this.rightElbow);
    }
    ik.residual = P.distanceTo(T);

    // restore the actual (current-frame) pose
    this.root.position.x = rootX;
    this.root.position.z = rootZ;
    bp.rotation.y = saved[0];
    bp.position.y = saved[1];
    to.set(saved[2], saved[3], saved[4]);
    sh.set(saved[5], saved[6], saved[7]);
    el.set(saved[8], saved[9], 0);
    wr.set(saved[10], saved[11], saved[12]);
    this.root.updateMatrixWorld(true);

    const k = ik.init ? 0.5 : 1;
    ik.torsoRoll += (out.torsoRoll - ik.torsoRoll) * k;
    ik.torsoPitch += (out.torsoPitch - ik.torsoPitch) * k;
    ik.shX += (out.shX - ik.shX) * k;
    ik.shZ += (out.shZ - ik.shZ) * k;
    ik.wrX += (out.wrX - ik.wrX) * k;
    ik.wrZ += (out.wrZ - ik.wrZ) * k;
    ik.elX += (out.elX - ik.elX) * k;
    ik.init = true;
  }

  /** M3: run-cycle increment that tracks the swing foot of the running pattern */
  private footPhaseDelta(): number {
    const lf = this.leftFoot;
    const rf = this.rightFoot;
    const active = lf.stepping && (!rf.stepping || lf.progress < rf.progress) ? lf : rf.stepping ? rf : null;
    if (!active) return 0;
    const target = (active === lf ? 0 : Math.PI) + Math.PI * active.progress;
    const d = target - this.runCycle;
    return Math.atan2(Math.sin(d), Math.cos(d));
  }

  /**
   * R3: pelvis yaw (bodyYaw) limited to the N0 trunk limit (14 rad/s, 1400 rad/s^2) outside strokes: the
   * idle / run <-> prep_backhand hand-overs swing it by 1.66 rad in ~0.1 s (15-25 rad/s for a few frames).
   * Strokes keep their kinetic chain (the pelvis leads it): there only a loose 45 rad/s cap applies.
   */
  private r3LimitPelvisYaw(dt: number): void {
    const bp = this.bodyPivot.rotation;
    const st = this.animState;
    this.r3YawFrame += 1;
    const prev = this.r3YawPrev;
    const free = !STROKE_TIMING[st] && st !== 'dive' && st !== 'celebrate' && st !== 'dejected';
    if (prev && prev.frame === this.r3YawFrame - 1 && dt > 0) {
      let v = (bp.y - prev.v) / dt;
      if (free) {
        v = THREE.MathUtils.clamp(v, prev.w - 1400 * dt, prev.w + 1400 * dt);
        v = THREE.MathUtils.clamp(v, -14, 14);
      } else {
        // strokes: only a loose 45 rad/s cap, so a prep -> stroke hand-over that starts while the limited
        // yaw still lags catches up over a few frames instead of in one (stroke pelvis peaks stay < 30 rad/s)
        v = THREE.MathUtils.clamp(v, -45, 45);
      }
      bp.y = prev.v + v * dt;
      prev.w = v;
      prev.v = bp.y;
      prev.frame = this.r3YawFrame;
    } else {
      this.r3YawPrev = { frame: this.r3YawFrame, v: bp.y, w: 0 };
    }
  }

  /**
   * R3: angular velocity / acceleration limit on the non-racket arm (shoulder x/y/z, elbow), the N4 leg
   * limits (24 rad/s, 2400 rad/s^2) applied to the arm's final joint angles (after M5 pointing). Run ->
   * stroke hand-overs (the lunge stroke throws the arm back 1-1.7 rad at blend rate 50/s) and the pointing
   * fade swung it at 30-80 rad/s for a frame or two; the strokes' kinetic-chain channels are untouched.
   */
  private r3LimitFreeArm(dt: number): void {
    const ls = this.leftShoulder.rotation;
    const le = this.leftElbow.rotation;
    const cur = [ls.x, ls.y, ls.z, le.x];
    this.r3ArmFrame += 1;
    const prev = this.r3ArmPrev;
    const special = this.animState === 'dive' || this.animState === 'celebrate' || this.animState === 'dejected';
    if (prev && prev.frame === this.r3ArmFrame - 1 && !special && dt > 0) {
      const acc = N4_LEG_ACC * dt;
      for (let i = 0; i < 4; i++) {
        const want = (cur[i] - prev.v[i]) / dt;
        let v = THREE.MathUtils.clamp(want, prev.w[i] - acc, prev.w[i] + acc);
        v = THREE.MathUtils.clamp(v, -N4_LEG_VEL, N4_LEG_VEL);
        prev.w[i] = v;
        cur[i] = prev.v[i] + v * dt;
      }
      ls.x = cur[0];
      ls.y = cur[1];
      ls.z = cur[2];
      le.x = cur[3];
      prev.v = cur;
      prev.frame = this.r3ArmFrame;
    } else {
      this.r3ArmPrev = { frame: this.r3ArmFrame, v: cur, w: [0, 0, 0, 0] };
    }
  }

  /**
   * R3: foot position extrapolated `tau` s ahead with its current velocity (planted feet stay put). The
   * swing path is a smoothstep, so position and velocity are continuous at lift-off and touchdown (a
   * look-ahead along the step itself jumped by ~0.2 m the frame a step started).
   */
  private r3FootAhead(f: typeof this.leftFoot, tau: number, out: THREE.Vector3): THREE.Vector3 {
    out.copy(f.worldPos);
    if (!f.stepping) return out;
    const p = f.progress;
    const se = f === this.leftFoot ? this.r3b.expL : this.r3b.expR;
    const pw = se === 1 ? p : Math.pow(p, se);
    const dsm = se === 1 ? (6 * p * (1 - p)) / Math.max(0.02, f.duration) : (6 * pw * (1 - pw) * se * Math.pow(p, se - 1)) / Math.max(0.02, f.duration);
    out.x += (f.targetPos.x - f.startPos.x) * dsm * tau;
    out.z += (f.targetPos.z - f.startPos.z) * dsm * tau;
    return out;
  }

  /**
   * R3 running gait (replaces the hand-tuned 'run' branches when r3 is on). Diagnosis (gait probe, MS/WS/MD):
   * the foot-lock IK owns the legs completely while running, so what shows is pelvis height / pitch, the
   * feet's paths and the upper body. The old pose (1) kept the pelvis so low that the knees stayed at
   * 70-110 deg through the whole stride, (2) showed the static braking plant on ~46 % of run frames at full
   * speed (the 0.14 s brake timer re-fires on every per-step speed dip), (3) swung the non-racket arm with
   * the SAME-side leg (the M3 cycle puts the left swing at 0..pi where the arm term -sin was forward) or,
   * without a pattern, at a phase unrelated to the feet, and (4) switched between whole poses
   * (chasse / retreat / forward / brake) in one frame (target jumps up to 2.3 rad, lShX over 25 rad/s).
   *
   * Here every channel is a continuous function of: the feet's fore-aft separation in the facing frame
   * (where the IK really has / will have the feet, 50 ms ahead to cancel the pose low-pass lag) -> arm swing
   * contralateral to the legs, pelvis / thorax counter-rotation; low-passed run-mode weights (chasse,
   * retreat, forward) from the local velocity; trunk lean and a continuous brake weight from the smoothed
   * acceleration along the travel direction; pelvis height that gives ~50 deg stance knees with the
   * feet under the hip (the M3 reach drop lowers it in double support -> natural pelvis bob).
   * The leg FK targets are last frame's IK solution, so a leg-IK blend never pops to an unrelated pose.
   */
  private computeRunPoseR3(pose: JointPose, dt: number, horizSpeed: number): void {
    const r = this.r3;
    const hs = this.heightScale;
    const cosY = Math.cos(this.facingYaw);
    const sinY = Math.sin(this.facingYaw);
    const lvx = this.vel.x * cosY - this.vel.z * sinY;
    const lvz = this.vel.x * sinY + this.vel.z * cosY;
    const lax = this.smoothedAccel.x * cosY - this.smoothedAccel.y * sinY;
    const laz = this.smoothedAccel.x * sinY + this.smoothedAccel.y * cosY;
    const ss = THREE.MathUtils.smoothstep;

    // gait clock for the avatar run clip / ponytail: follows the swing foot (left swing 0..pi, right
    // swing pi..2pi) at a bounded rate instead of snapping, distance-driven while both feet are down
    const fd = this.footPhaseDelta();
    if (this.leftFoot.stepping || this.rightFoot.stepping) this.runCycle += THREE.MathUtils.clamp(fd, -30 * dt, 30 * dt);
    else this.runCycle += horizSpeed * dt * (Math.PI / 0.8) * 0.25;

    // run-mode weights (continuous, low-passed ~100 ms): lateral shuffle, backward retreat, forward run
    const ratio = Math.abs(lvx) / Math.max(0.25, Math.abs(lvz));
    const moving = ss(horizSpeed, 0.35, 1.2);
    const wC = ss(ratio, 0.75, 1.5) * moving;
    const wR = (1 - wC) * ss(-lvz, 0.25, 0.9);
    // brake: sustained deceleration along the travel direction (the BWF rows peak at ~15 m/s^2)
    const vx = this.vel.x / Math.max(1e-3, horizSpeed);
    const vz = this.vel.z / Math.max(1e-3, horizSpeed);
    const decel = -(this.smoothedAccel.x * vx + this.smoothedAccel.y * vz);
    const wB = ss(decel, 6, 13) * ss(horizSpeed, 0.8, 2.0);
    const k = r.init ? 1 - Math.exp(-dt * 10) : 1;
    r.wC += (wC - r.wC) * k;
    r.wR += (wR - r.wR) * k;
    r.wB += (wB - r.wB) * (r.init ? 1 - Math.exp(-dt * (wB > r.wB ? 14 : 6)) : 1);
    r.init = true;
    const c = r.wC;
    const b = r.wR;
    const f = Math.max(0, 1 - c - b);
    const mix = (vf: number, vc: number, vr: number) => vf * f + vc * c + vr * b;

    // contralateral swing signal from the feet: g > 0 = left foot ahead of the right one
    const lA = this.r3FootAhead(this.leftFoot, 0.05, r3TmpA);
    const rA = this.r3FootAhead(this.rightFoot, 0.05, r3TmpB);
    const fwdX = Math.sin(this.facingYaw);
    const fwdZ = Math.cos(this.facingYaw);
    const sep = (lA.x - rA.x) * fwdX + (lA.z - rA.z) * fwdZ;
    const g = Math.tanh(sep / (0.42 * hs));
    const amp = ss(horizSpeed, 0.4, 3.6);
    const fwdness = Math.abs(lvz) / Math.max(0.5, horizSpeed);
    const swing = g * amp * (0.35 + 0.65 * fwdness);

    if (r3bOn()) {
      this.r3bUpperBody(pose, dt, horizSpeed, sep, fwdness, f, c, b, laz, lax, lvx);
      r.swing = swing;
    } else {
    // pelvis: ~50 deg stance knee with the foot under the hip (the reach drop handles longer strides)
    const speedN = THREE.MathUtils.clamp(horizSpeed / 4.6, 0, 1);
    pose.bodyY = hs * (mix(0.81 - 0.025 * speedN, 0.775, 0.79) - 0.06 * r.wB);

    // trunk: athletic base lean + lean into acceleration (0.5 x atan(a/g)), upright while braking
    const accLean = THREE.MathUtils.clamp(0.5 * Math.atan2(laz, 9.81), -0.12, 0.2);
    pose.bodyPitch = mix(0.16, 0.2, 0.08) + accLean * (1 - r.wB) - 0.12 * r.wB;
    pose.torsoPitch = 0.1;
    // bank into lateral acceleration (shuffle: lean into the travel side as before)
    pose.bodyRoll = THREE.MathUtils.clamp(mix(-0.4 * Math.atan2(lax, 9.81), -lvx * 0.055 + lax * 0.012, 0), -0.26, 0.26);
    // pelvis turns with the swing leg (left foot ahead -> left hip ahead -> yaw right), thorax counter-rotates
    const dirC = Math.tanh(lvx / 0.6);
    pose.bodyYaw = mix(-0.12 * swing, -0.04 * swing, -0.24 - 0.04 * swing);
    pose.torsoYaw = mix(-0.12 + 0.24 * swing, -0.18 + dirC * 0.16, -0.22 + 0.12 * swing);
    pose.headYaw = mix(-0.06 * swing, 0.12, 0.44);

    // non-racket arm: elbow ~75 deg, swings opposite the left leg; racket arm keeps the racket up front
    pose.lShX = mix(-0.32 + 0.48 * swing, -0.46 + 0.12 * swing, -1.86 + 0.1 * swing) - 0.12 * r.wB;
    pose.lShZ = mix(0.36, 0.58, 0.24) + 0.24 * r.wB;
    pose.lElX = mix(-1.25 + 0.22 * swing, -1.05, -0.5);
    pose.rShX = mix(-0.74 - 0.16 * swing, -0.72, -1.92 - 0.08 * swing) - 0.06 * r.wB;
    pose.rShZ = mix(-0.28, -0.34, -0.76);
    pose.rElX = mix(-0.92, -0.96, -1.58);
    pose.rWristX = mix(0.24, 0.18, 0.18);
    }

    // legs: the IK owns them; FK targets = last frame's IK solution (no pop when the IK blend changes)
    for (const [ankle, hx, hz, kx, ax, az] of [
      [this.leftAnkle, 'lHipX', 'lHipZ', 'lKneeX', 'lAnkleX', 'lAnkleZ'],
      [this.rightAnkle, 'rHipX', 'rHipZ', 'rKneeX', 'rAnkleX', 'rAnkleZ'],
    ] as const) {
      const prev = this.legIkPrev.get(ankle);
      if (!prev) continue;
      pose[hx] = prev.v[0];
      pose[hz] = prev.v[1];
      pose[kx] = prev.v[2];
      pose[ax] = prev.v[3];
      pose[az] = prev.v[4];
    }
    r.swing = swing;
  }

  /**
   * R3b upper body / pelvis for the run (replaces the r3 values; same run-mode weights f / c / b).
   * References: running arm swing is contralateral to the legs, upper arm ~50-70 deg sagittal range at 3-4 m/s
   * with the elbow more flexed in front (~100 deg) than behind (~55 deg) (Hinrichs 1990; Mann & Hagy 1980);
   * pelvis ~+-8 deg and thorax ~+-12 deg transverse rotation in opposite directions (Schache 2002). Badminton
   * movement keeps the racket carried in front at about chest height with the head up (ready while moving)
   * and a lower centre than track running. The oscillating terms lead by the pose low-pass time constant
   * (first-order 18/s: at a 4 Hz stride it kept ~60 % of the amplitude with a ~55 deg lag).
   */
  private r3bUpperBody(
    pose: JointPose,
    dt: number,
    horizSpeed: number,
    sep: number,
    fwdness: number,
    f: number,
    c: number,
    b: number,
    laz: number,
    lax: number,
    lvx: number
  ): void {
    const r = this.r3;
    const q = this.r3b;
    const hs = this.heightScale;
    const ss = THREE.MathUtils.smoothstep;
    const mix = (vf: number, vc: number, vr: number) => vf * f + vc * c + vr * b;
    // contralateral gait signal: + = left foot ahead of the right one (facing frame)
    const amp = ss(horizSpeed, 0.4, 3.2);
    const sw = Math.tanh(sep / (0.3 * hs)) * amp * (0.45 + 0.55 * fwdness);
    const osc = [
      -0.17 * sw * mix(1, 0.35, 0.3), // pelvis yaw (left hip forward with the left leg)
      0.38 * sw * mix(1, 0.4, 0.5), // thorax yaw relative to the pelvis (counter-rotation)
      0.62 * sw * mix(1, 0.35, 0.15), // free (left) arm: back when the left foot is ahead
      0.4 * sw * mix(1, 0.3, 0.1), // its elbow: more flexed in front, opener behind
      -0.1 * sw * mix(1, 0.4, 0.3), // racket arm: small counter swing about the ready position
      -0.12 * sw * mix(1, 0.4, 0.3), // head: steadied against the thorax turn
    ];
    const lead = q.oscInit && dt > 1e-5 ? R3B_LEAD_TAU / dt : 0;
    const o: number[] = [];
    for (let i = 0; i < osc.length; i++) {
      const d = THREE.MathUtils.clamp((osc[i] - q.osc[i]) * lead, -0.3, 0.3);
      o.push(osc[i] + d);
      q.osc[i] = osc[i];
    }
    q.oscInit = true;

    // pelvis: r3 height, a little lower when covering distance (longer strides, still no sitting crouch)
    const speedN = THREE.MathUtils.clamp(horizSpeed / 4.6, 0, 1);
    if (r3cOn()) {
      // R3c: a higher running pelvis while covering distance (stance knee ~25 deg at touch-down, ~45-50 deg at
      // mid-stance), back down toward the r3b height in the last steps before a stroke / lunge and when braking
      const w = this.r3c.w * (1 - 0.75 * this.r3c.endW);
      // R3d: footwork patterns move sideways / backward while facing the net: those runs keep the running
      // pelvis height too (they used the lower shuffle / retreat heights: ~58 deg mid-stance knee), and the
      // braking crouch only comes with the last step
      const r3d = r3dOn() && !!this.footPattern;
      const wB = r3d ? r.wB * this.r3c.endFade : r.wB;
      pose.bodyY = hs * (mix(
        THREE.MathUtils.lerp(0.805 - 0.035 * speedN, R3C_PELVIS_Y + (r3d ? R3D_PELVIS_UP : 0), w),
        THREE.MathUtils.lerp(0.775, R3C_PELVIS_Y + (r3d ? 0.01 : -0.035), w),
        THREE.MathUtils.lerp(0.79, R3C_PELVIS_Y + (r3d ? 0.01 : -0.03), w)
      ) - 0.06 * wB);
    } else {
      pose.bodyY = hs * (mix(0.805 - 0.035 * speedN, 0.775, 0.79) - 0.06 * r.wB);
    }
    const accLean = THREE.MathUtils.clamp(0.5 * Math.atan2(laz, 9.81), -0.12, 0.2);
    pose.bodyPitch = mix(0.16, 0.2, 0.08) + accLean * (1 - r.wB) - 0.12 * r.wB;
    pose.torsoPitch = 0.1;
    pose.bodyRoll = THREE.MathUtils.clamp(mix(-0.4 * Math.atan2(lax, 9.81), -lvx * 0.055 + lax * 0.012, 0), -0.26, 0.26);
    const dirC = Math.tanh(lvx / 0.6);
    pose.bodyYaw = mix(0, 0, -0.24) + o[0];
    pose.torsoYaw = mix(-0.14, -0.18 + dirC * 0.16, -0.22) + o[1];
    pose.headYaw = mix(0, 0.12, 0.44) + o[5];

    // free arm: swings with real amplitude, elbow 55-100 deg through the cycle
    pose.lShX = mix(-0.28, -0.46, -1.86) + o[2] - 0.12 * r.wB;
    pose.lShZ = mix(0.32, 0.58, 0.24) + 0.24 * r.wB;
    pose.lElX = mix(-1.35, -1.1, -0.5) + o[3];
    // racket arm: carried in front at about chest height, racket head up (ready position while moving)
    pose.rShX = mix(R3B_RACKET.shX, R3B_RACKET.shX + 0.04, -1.92) + o[4] - 0.06 * r.wB;
    pose.rShZ = mix(R3B_RACKET.shZ, R3B_RACKET.shZ - 0.02, -0.76);
    pose.rElX = mix(R3B_RACKET.elX, R3B_RACKET.elX + 0.05, -1.58);
    pose.rWristX = mix(R3B_RACKET.wrX, R3B_RACKET.wrX - 0.05, 0.18);
  }

  /**
   * R3: swing-foot ankle roll relative to the flat foot (rad, + = toe down): toe-off plantarflexion early in
   * the swing, then the foot comes up for the strike (heel-first in a forward run, flatter forefoot strike
   * in a shuffle / retreat); after touchdown the strike angle rolls out over 80 ms. Smooth (C1) in progress.
   */
  private r3AnkleRoll(f: typeof this.leftFoot): number {
    const r = this.r3;
    const strike = THREE.MathUtils.lerp(-0.22, -0.04, THREE.MathUtils.clamp(r.wC + r.wR, 0, 1));
    if (f.stepping) {
      const u = f.progress;
      const toe = u < 0.5 ? Math.sin(2 * Math.PI * u) ** 2 : 0;
      // R3b: the toe-down pitch the foot had at lift-off (heel rise) fades out over the first 35 % of the swing
      const p0 = r3bOn() ? (f === this.leftFoot ? this.r3b.pitch0L : this.r3b.pitch0R) : 0;
      const lift = p0 > 0 ? (p0 / Math.max(1e-3, this.r3.runW)) * (1 - THREE.MathUtils.smoothstep(u, 0, 0.35)) : 0;
      return Math.max(0.42 * toe * THREE.MathUtils.smoothstep(this.vel.length(), 0.5, 2.5), lift) + strike * THREE.MathUtils.smoothstep(u, 0.55, 0.95);
    }
    const land = f === this.leftFoot ? r.landL : r.landR;
    return land > 0 ? strike * THREE.MathUtils.smoothstep(land, 0, 0.08) : 0;
  }

  private computeTargetPose(dt: number, horizSpeed: number): JointPose {
    const pose = createNeutralPose(this.heightScale);
    const tiredRatio = Math.max(0, 1 - this.stamina / 45);
    this.breathCycle += dt * (3.4 + tiredRatio * 4.8);
    const p = Math.min(1, this.animTimer / Math.max(0.01, this.animDuration));
    // Contact-aligned stroke clock (see STROKE_TIMING)
    const tRel = this.animTimer - this.strokeContactTime;
    const fwd = this.strokeFwd;
    const sweep = strokeSweep(tRel, fwd);
    const coilW = easeOutCubic(this.animTimer / Math.max(0.06, this.strokeContactTime - fwd));
    const recovW = easeOutCubic((tRel - fwd) / Math.max(0.06, this.animDuration - this.strokeContactTime - fwd));

    if (this.animState !== 'run') this.r3.init = this.r3b.oscInit = false;
    switch (this.animState) {
      case 'idle': {
        const bob = Math.sin(this.breathCycle) * (0.018 + tiredRatio * 0.02);
        pose.bodyY += bob;
        pose.torsoPitch += tiredRatio * 0.24 + Math.sin(this.breathCycle) * (0.02 + tiredRatio * 0.045);
        // Subtle weight shift on balls of feet (real badminton active ready bounce!)
        const weightShift = Math.sin(this.breathCycle * 0.5) * 0.045;
        pose.bodyRoll = weightShift;
        // Waist/chest-height poised ready racket matching Threads video
        pose.rShX = -0.58 + Math.sin(this.breathCycle) * 0.04;
        pose.rElX = -1.04;
        pose.rWristX = 0.14;
        break;
      }

      case 'split_step': {
        // Video-accurate wide outward defensive squat (110° knee bend, hips dropped, toes angled slightly out)
        // N3: the hop keeps its round-1 length; after landing the loaded squat is held until the first step
        const pHop = Math.min(1, this.animTimer / Math.max(0.01, splitHopDuration(this.animDuration)));
        const hop = Math.sin(pHop * Math.PI);
        pose.bodyY += hop * 0.17 - (1 - hop) * footworkParams(this.palette.gender).splitPelvisDrop;
        pose.bodyPitch = 0.30;
        pose.lHipX = -0.72;
        pose.rHipX = -0.72;
        pose.lHipZ = 0.44;
        pose.rHipZ = -0.44;
        pose.lKneeX = 1.24;
        pose.rKneeX = 1.24;
        // Forefoot spring landing (heels slightly lifted!)
        pose.lAnkleX = hop > 0.35 ? 0.30 : -0.44;
        pose.rAnkleX = hop > 0.35 ? 0.30 : -0.44;
        pose.lAnkleZ = -0.26;
        pose.rAnkleZ = 0.26;
        pose.lShX = -0.48;
        pose.lShZ = 0.62;
        pose.rShX = -0.66;
        pose.rShZ = -0.44;
        pose.rElX = -1.02;
        pose.rWristX = 0.18;
        break;
      }

      case 'run': {
        if (motionOn('r3')) {
          this.computeRunPoseR3(pose, dt, horizSpeed);
          break;
        }
        // Decompose velocity & acceleration into character-local frame (+Z = toward net, +X = left, -X = right)
        const cosY = Math.cos(this.facingYaw);
        const sinY = Math.sin(this.facingYaw);
        const localVx = this.vel.x * cosY - this.vel.z * sinY;
        const localVz = this.vel.x * sinY + this.vel.z * cosY;
        const localAx = this.smoothedAccel.x * cosY - this.smoothedAccel.y * sinY;
        const localAz = this.smoothedAccel.x * sinY + this.smoothedAccel.y * cosY;

        const isChasse = Math.abs(localVx) > Math.abs(localVz) * 1.08;
        const isRetreat = !isChasse && localVz < -0.45;
        const isRecoveryJog = horizSpeed < 2.35;

        // DISTANCE-LOCKED STRIDE CYCLE (advances strictly by meters traveled -> ZERO treadmill sliding!)
        const strideLength = isChasse ? 0.60 : isRecoveryJog ? 0.64 : 0.82;
        const m3 = m3On();
        if (m3 && this.footPattern) {
          // M3: a running pattern owns the rhythm -> the cycle follows the planned steps (left
          // swing = 0..pi, right swing = pi..2pi) so arms / torso stay in phase with the feet
          this.runCycle += this.footPhaseDelta();
        } else {
          this.runCycle += (horizSpeed * dt) * (Math.PI / strideLength);
        }
        // M3: vertical bob comes from foot events (updateFootLockIK), not from the cycle
        const bobW = m3 ? 0 : 1;

        const s = Math.sin(this.runCycle);
        const c = Math.cos(this.runCycle);
        const speedNorm = THREE.MathUtils.clamp(horizSpeed / 4.2, 0.28, 1.0);

        if (this.brakeHoldTimer > 0) {
          // Sharp Braking Deceleration Plant (低重心急停煞車跨步，前腳跟制動、後腳繃直蹬地!)
          pose.bodyY -= 0.16;
          pose.bodyPitch = 0.30 - THREE.MathUtils.clamp(localAz * 0.014, -0.16, 0.16);
          pose.bodyRoll = THREE.MathUtils.clamp(localAx * 0.022, -0.26, 0.26);
          pose.rHipX = -1.04;
          pose.rHipZ = -0.26;
          pose.rKneeX = 1.24;
          pose.rAnkleX = -0.46; // Heel-first braking plant!
          pose.lHipX = 0.44;
          pose.lKneeX = 0.48;
          pose.lAnkleX = 0.42;
          pose.rShX = -0.76;
          pose.rElX = -0.88;
          pose.rWristX = 0.24;
          pose.lShX = 0.36;
          pose.lShZ = 0.72;
        } else if (isChasse) {
          // Video-accurate Low-Center Lateral Chasse Shuffle (低重心橫向側併步)
          const glideHop = Math.abs(s);
          const dirSign = Math.sign(localVx) || 1;
          pose.bodyY += glideHop * 0.085 * speedNorm * bobW - 0.10 + (1 - bobW) * 0.035 * speedNorm;
          pose.bodyPitch = 0.30;
          pose.bodyRoll = THREE.MathUtils.clamp(-localVx * 0.055 + localAx * 0.012, -0.26, 0.26);

          const spread = 0.20 + glideHop * 0.34 * speedNorm;
          pose.lHipZ = spread;
          pose.rHipZ = -spread;
          pose.lHipX = -0.64 + s * 0.16 * speedNorm;
          pose.rHipX = -0.64 - s * 0.16 * speedNorm;
          pose.lKneeX = 1.10 - glideHop * 0.24 * speedNorm;
          pose.rKneeX = 1.10 - glideHop * 0.24 * speedNorm;
          pose.lAnkleX = dirSign < 0 ? 0.32 * glideHop - 0.32 : -0.40;
          pose.rAnkleX = dirSign > 0 ? 0.32 * glideHop - 0.32 : -0.40;
          pose.lAnkleZ = -spread * 0.62;
          pose.rAnkleZ = spread * 0.62;

          pose.torsoYaw = -0.18 + dirSign * 0.16;
          pose.rShX = -0.72;
          pose.rShZ = -0.34;
          pose.rElX = -0.96;
          pose.rWristX = 0.18;
          pose.lShX = -0.46;
          pose.lShZ = 0.58;
        } else if (isRetreat) {
          // Backward Sideways Crossover Retreat (root facingYaw already turns ~58°; bodyYaw adds subtle 14° coil -> ~72°!)
          pose.bodyY += Math.abs(c) * 0.075 * speedNorm * bobW - 0.06 + (1 - bobW) * 0.03 * speedNorm;
          pose.bodyYaw = -0.24;
          pose.torsoYaw = -0.22 + s * 0.12;
          pose.headYaw = 0.44;
          pose.bodyPitch = 0.14 + THREE.MathUtils.clamp(localAz * 0.012, -0.14, 0.14);

          const strideAmp = 0.88 * speedNorm;
          pose.lHipX = s * strideAmp - 0.32;
          pose.rHipX = -s * strideAmp - 0.32;
          pose.lHipZ = 0.16 - s * 0.14;
          pose.rHipZ = -0.16 - s * 0.14;
          pose.lKneeX = Math.max(0.42, -s * 0.82 * speedNorm + 0.78);
          pose.rKneeX = Math.max(0.42, s * 0.82 * speedNorm + 0.78);
          pose.lAnkleX = s > 0 ? -0.38 : 0.40 * speedNorm;
          pose.rAnkleX = s < 0 ? -0.38 : 0.40 * speedNorm;

          // Early bow-and-arrow prep while moving back!
          pose.rShX = -1.92 + s * 0.14;
          pose.rShZ = -0.76;
          pose.rElX = -1.58;
          pose.lShX = -1.86 - s * 0.12;
          pose.lShZ = 0.24;
        } else {
          // Video-accurate Low-Center Forward Sprint & Recovery Stride (低重心前傾跨步、拍置腰前準備!)
          const strideAmp = (isRecoveryJog ? 0.56 : 0.98) * speedNorm;
          const accelLean = THREE.MathUtils.clamp(localAz * 0.018, -0.14, 0.22);
          pose.bodyY += Math.abs(c) * 0.065 * speedNorm * bobW - 0.08 + (1 - bobW) * 0.026 * speedNorm;
          pose.bodyPitch = (isRecoveryJog ? 0.28 : 0.38) + accelLean;
          pose.bodyRoll = THREE.MathUtils.clamp(-localVx * 0.044, -0.22, 0.22) + s * 0.045;

          pose.bodyYaw = s * 0.14 * speedNorm;
          pose.torsoYaw = -s * 0.22 * speedNorm - 0.12;
          pose.headYaw = s * 0.08 * speedNorm;

          pose.lHipX = s * strideAmp - 0.38;
          pose.rHipX = -s * strideAmp - 0.38;
          pose.lKneeX = s > 0 ? 0.58 + (1 - s) * 0.55 : 0.72 + Math.abs(s) * 0.84 * speedNorm;
          pose.rKneeX = s < 0 ? 0.58 + (1 + s) * 0.55 : 0.72 + Math.abs(s) * 0.84 * speedNorm;

          // Articulated heel-strike -> flat-plant -> toe-off ankle roll!
          pose.lAnkleX = s > 0 ? -0.38 - c * 0.18 : 0.48 * Math.abs(s) * speedNorm;
          pose.rAnkleX = s < 0 ? -0.38 + c * 0.18 : 0.48 * Math.abs(s) * speedNorm;

          // Left balance arm pumps smoothly opposite leg
          pose.lShX = -s * 0.72 * speedNorm - 0.18;
          pose.lElX = -1.04 + s * 0.24;
          // Racket poised low-forward at waist/hip height matching video forward dash!
          pose.rShX = -0.74 + s * 0.20 * speedNorm;
          pose.rShZ = -0.28;
          pose.rElX = -0.92;
          pose.rWristX = 0.24;
        }
        break;
      }

      case 'prep_overhead': {
        // Video-accurate 90° Sideways Trophy / Bow-and-Arrow Coil (root -0.34 + bodyYaw -0.92 + torso -0.32 = ~90°!)
        pose.bodyY -= 0.09;
        pose.bodyYaw = -0.92;
        pose.torsoYaw = -0.32;
        pose.torsoPitch = -0.20;
        pose.headYaw = 1.05;
        pose.headPitch = -0.44;
        // Non-racket left arm raised straight high pointing at the falling shuttlecock!
        pose.lShX = -2.56;
        pose.lShZ = 0.26;
        pose.lElX = -0.18;
        // Racket elbow cocked cleanly behind head/shoulder (trophy coil!)
        pose.rShX = -2.18;
        pose.rShZ = -0.96;
        pose.rElX = -1.86;
        pose.rWristX = 0.62;
        pose.lHipX = -0.62;
        pose.lKneeX = 0.88;
        pose.lAnkleX = -0.34;
        pose.rHipX = 0.42;
        pose.rKneeX = 0.96;
        pose.rAnkleX = 0.30; // Rear heel lifted, spring-loaded to explode!
        break;
      }

      case 'prep_backhand': {
        pose.bodyY -= 0.12;
        pose.bodyYaw = 1.66;
        pose.torsoYaw = 0.50;
        pose.torsoPitch = 0.18;
        pose.headYaw = -1.52;
        pose.lShX = -0.42;
        pose.lShZ = 0.72;
        pose.rShX = -1.78;
        pose.rShZ = 0.84;
        pose.rElX = -1.82;
        pose.rWristX = 0.64;
        pose.rHipX = -0.68;
        pose.rKneeX = 1.02;
        pose.rAnkleX = -0.38;
        pose.lHipX = 0.42;
        pose.lKneeX = 0.56;
        pose.lAnkleX = 0.36;
        break;
      }

      case 'prep_lunge': {
        // Video-accurate Textbook Net Lunge (前腳深跨屈膝 >95°、後腳伸直內側拖地、左手後展平衡)!
        pose.bodyY -= 0.26;
        pose.bodyPitch = 0.44;
        pose.torsoYaw = this.lungeSide > 0 ? -0.36 : 0.46;
        pose.rHipX = -1.24;
        pose.rKneeX = 1.34;
        pose.rAnkleX = -0.46; // Lead foot planted low & flat
        pose.lHipX = 0.86;
        pose.lKneeX = 0.24; // Trailing leg stretched straight behind!
        pose.lAnkleX = 0.74; // Inner shoe edge skimming court mat!
        pose.lAnkleZ = -0.44;
        pose.lShX = 1.26;
        pose.lShZ = 0.64;
        pose.lElX = -0.18;
        pose.rShX = -0.84;
        pose.rShZ = this.lungeSide > 0 ? -0.24 : 0.38;
        pose.rElX = -0.22;
        pose.rWristX = 0.84;
        pose.rWristY = this.lungeSide > 0 ? -0.15 : 0.25;
        break;
      }

      case 'swing_overhead':
      case 'swing_smash': {
        // Authentic 3-Phase Kinetic-Chain Overhead Whip (背弓藏拍 → 頂肘展臂內旋甩腕＋剪刀腳 → 大幅斜揮收拍)!
        const isSmash = this.animState === 'swing_smash';
        const faceYaw = -this.strokeAimYawRad * 0.95;
        const pitchBias = this.strokeFacePitchRad * 0.44;

        if (tRel < -fwd) {
          const w = coilW;
          pose.bodyY -= 0.09 * w;
          pose.bodyYaw = -1.08;
          pose.torsoYaw = -0.42;
          pose.torsoPitch = -0.32 * w;
          pose.headYaw = 1.15;
          pose.headPitch = -0.38;
          pose.lShX = -2.42;
          pose.lElX = -0.20;
          // Deep back-scratch elbow lead!
          pose.rShX = -2.42;
          pose.rShZ = -0.95;
          pose.rElX = -1.98;
          pose.rElY = -0.42;
          pose.rWristX = 0.68;
          pose.rWristY = faceYaw * 0.4;
          pose.rHipX = 0.38;
          pose.rKneeX = 0.88;
          pose.rAnkleX = 0.26;
          pose.lHipX = -0.54;
          pose.lKneeX = 0.72;
          pose.lAnkleX = -0.28;
        } else if (tRel < fwd) {
          const rawS = (tRel + fwd) / (2 * fwd);
          const s = sweep; // Accelerates INTO contact (s = 0.5), fastest exactly at contact
          const sArm = s * s; // Arm still high & extended at contact, then sweeps down cross-body
          const hop = Math.sin(rawS * Math.PI);
          pose.bodyY += hop * (isSmash ? 0.30 : 0.16);
          pose.bodyYaw = THREE.MathUtils.lerp(-1.08, 0.42 + faceYaw * 0.24, s);
          pose.torsoYaw = THREE.MathUtils.lerp(-0.42, 0.68 + faceYaw * 0.25, s);
          pose.torsoPitch = THREE.MathUtils.lerp(-0.32, isSmash ? 0.48 : 0.22, s);
          pose.headYaw = THREE.MathUtils.lerp(1.15, -0.42, s);
          // Non-racket left arm pulls sharply down into waist to drive torso torque!
          pose.lShX = THREE.MathUtils.lerp(-2.42, 0.42, s);
          pose.lShZ = 0.42;
          pose.lElX = -1.42;
          // High full extension -> explosive forearm pronation -> sweeping cross-body follow-through!
          pose.rShX = THREE.MathUtils.lerp(-3.08, isSmash ? -0.58 : -0.98, sArm);
          pose.rShZ = THREE.MathUtils.lerp(-0.32, 0.74 + faceYaw * 0.22, s);
          pose.rElX = THREE.MathUtils.lerp(-0.08, -0.82, s);
          pose.rElY = THREE.MathUtils.lerp(-0.42, 1.18, s); // Pronation snap!
          pose.rWristX = THREE.MathUtils.lerp(0.62, (isSmash ? -1.20 : -0.62) + pitchBias, s);
          pose.rWristY = faceYaw;
          // Scissor-kick foot swap + pointed midair toes!
          pose.rHipX = THREE.MathUtils.lerp(0.38, -0.88, s);
          pose.lHipX = THREE.MathUtils.lerp(-0.54, 0.64, s);
          pose.rKneeX = 0.62;
          pose.lKneeX = 0.78;
          pose.rAnkleX = THREE.MathUtils.lerp(0.32, -0.30, s);
          pose.lAnkleX = THREE.MathUtils.lerp(-0.25, 0.48, s);
        } else {
          const f = recovW;
          pose.bodyYaw = THREE.MathUtils.lerp(0.42, 0, f);
          pose.torsoYaw = THREE.MathUtils.lerp(0.68, -0.14, f);
          pose.torsoPitch = THREE.MathUtils.lerp(isSmash ? 0.48 : 0.22, 0.12, f);
          pose.rShX = THREE.MathUtils.lerp(-0.58, -0.84, f);
          pose.rShZ = THREE.MathUtils.lerp(0.74, -0.26, f);
          pose.rElX = THREE.MathUtils.lerp(-0.82, -1.25, f);
          pose.rElY = THREE.MathUtils.lerp(1.18, 0.2, f);
          pose.rWristX = THREE.MathUtils.lerp(-0.92, -0.35, f);
          pose.rWristY = THREE.MathUtils.lerp(faceYaw, 0, f);
          pose.rHipX = THREE.MathUtils.lerp(-0.82, -0.28, f);
          pose.lHipX = THREE.MathUtils.lerp(0.54, -0.44, f);
          pose.rAnkleX = -0.32;
          pose.lAnkleX = -0.34;
        }
        if (this.isRoundHead()) {
          // M10 round-the-head: trunk bends to the left, head back, arm over the head (the curve
          // table overrides torsoRoll / rShZ when M1 is on; bodyRoll / headPitch stay from here)
          const rw =
            tRel < 0 ? THREE.MathUtils.smoothstep(tRel, -0.3, -0.02) : 1 - THREE.MathUtils.smoothstep(tRel, 0.1, 0.4);
          pose.torsoRoll = -0.33 * rw;
          pose.bodyRoll -= 0.07 * rw;
          pose.headPitch -= 0.12 * rw;
          pose.rShZ += 0.12 * rw;
        }
        if (motionOn('m1')) this.overlayStrokeCurves(pose);
        break;
      }

      case 'jump_smash': {
        // Badminton 27 style 5-stage jump smash:
        // Sight & deep crouch -> explosive vertical takeoff -> chest-open back arch + shin tuck -> apex pronation snap -> scissor landing
        const takeoffT = this.strokeContactTime - this.jumpRise;
        const landT = this.strokeContactTime + this.jumpRise;
        let airArch = 0;
        let landBend = 0;
        if (this.animTimer < takeoffT) {
          pose.bodyY -= 0.24 * easeOutCubic(this.animTimer / Math.max(0.05, takeoffT));
        } else if (this.animTimer < landT) {
          const q = tRel / this.jumpRise;
          const airFrac = Math.max(0, 1 - q * q);
          pose.bodyY += this.jumpHeight * airFrac;
          // Peak back-arch right as the player rises into the trophy coil before contact!
          airArch = tRel < 0.04 ? airFrac : airFrac * Math.max(0, 1 - tRel / 0.14);
        } else if (motionOn('m10')) {
          // M10 (P4): fast knee / hip absorption (~45 ms), held low through the landing buffer,
          // then a slower rise while the recovery steps start
          const u = (this.animTimer - landT) / getJumpLandBuffer();
          landBend =
            u < 0.35 ? Math.sin((u / 0.35) * Math.PI * 0.5) : u < 1.6 ? 0.5 + 0.5 * Math.cos(((u - 0.35) / 1.25) * Math.PI) : 0;
          pose.bodyY -= (0.1 + 0.25 * this.jumpHeight) * landBend;
        } else {
          const c = (this.animTimer - landT) / 0.15;
          pose.bodyY -= c < 1 ? 0.18 * Math.sin(c * Math.PI) : 0;
        }
        const strike = sweep;
        const recov = recovW;
        const faceYaw = -this.strokeAimYawRad * 0.95;

        pose.bodyPitch = (-0.16 * airArch + 0.22 * strike) * (1 - recov);
        pose.bodyYaw = THREE.MathUtils.lerp(-1.22, 0.48 + faceYaw * 0.25, strike) * (1 - recov);
        pose.torsoYaw = THREE.MathUtils.lerp(-0.52, 0.86 + faceYaw * 0.25, strike) * (1 - recov);
        pose.torsoPitch =
          THREE.MathUtils.lerp(-0.60 - 0.12 * airArch, 0.58, strike) * (1 - recov) + 0.18 * recov;
        pose.headPitch = -0.46 * (1 - strike) * (1 - recov);
        pose.headYaw = THREE.MathUtils.lerp(1.22, -0.35, strike) * (1 - recov);

        // Non-racket left arm extends straight high (~140°) then pulls sharply to hip for torque!
        pose.lShX = THREE.MathUtils.lerp(-2.68, 0.56, strike);
        pose.lShZ = THREE.MathUtils.lerp(0.24, 0.48, strike);
        pose.lElX = THREE.MathUtils.lerp(-0.22, -1.28, strike);

        // Deep behind-back racket drop -> full apex extension -> explosive forearm/wrist pronation!
        pose.rShX = THREE.MathUtils.lerp(-3.12, -0.46, strike * strike);
        pose.rShZ = THREE.MathUtils.lerp(-0.64, 0.82 + faceYaw * 0.22, strike);
        pose.rElX = THREE.MathUtils.lerp(-1.68, -0.08, Math.min(1, strike * 1.5));
        pose.rElY = THREE.MathUtils.lerp(-0.48, 1.32, strike);
        pose.rWristX = THREE.MathUtils.lerp(0.74, -1.32 + this.strokeFacePitchRad * 0.35, strike);
        pose.rWristY = faceYaw * (1 - recov);

        // Mid-air arched shin tuck -> dramatic scissor-kick -> cushioned forefoot landing!
        pose.lHipX = THREE.MathUtils.lerp(-0.64, 0.90, strike) * (1 - recov) - 0.44 * recov;
        pose.rHipX = THREE.MathUtils.lerp(0.72, -0.96, strike) * (1 - recov) - 0.28 * recov;
        pose.lKneeX = THREE.MathUtils.lerp(1.74, 0.90, strike);
        pose.rKneeX = THREE.MathUtils.lerp(1.66, 0.82, strike);
        pose.lAnkleX = THREE.MathUtils.lerp(0.64, -0.32, recov);
        pose.rAnkleX = THREE.MathUtils.lerp(0.64, -0.34, recov);
        if (landBend > 0) {
          // landing: trunk folds forward over the flexed knees / hips
          pose.bodyPitch += 0.16 * landBend;
          pose.lKneeX += 0.5 * landBend;
          pose.rKneeX += 0.5 * landBend;
          pose.lHipX -= 0.3 * landBend;
          pose.rHipX -= 0.3 * landBend;
        }
        if (motionOn('m1')) this.overlayStrokeCurves(pose);
        break;
      }

      case 'swing_forehand': {
        const s = sweep;
        const recov = recovW;
        const st = this.lateralStretch * (1 - recov);
        const faceYaw = -this.strokeAimYawRad * 0.9;
        pose.bodyY -= (0.16 + 0.14 * st) * (1 - recov);
        pose.bodyPitch = 0.24 + 0.22 * st;
        // Extreme lateral sideline stretch tilts torso strongly right (-Z roll) & flings left arm horizontally back!
        pose.bodyRoll = -0.38 * st;
        pose.bodyYaw = THREE.MathUtils.lerp(-0.90, 0.56 + faceYaw * 0.2, s) * (1 - recov);
        pose.torsoYaw = THREE.MathUtils.lerp(-0.38, 0.62, s) * (1 - recov);
        pose.rShX = -1.48 + 0.28 * st;
        pose.rShZ =
          THREE.MathUtils.lerp(-1.46 - 0.22 * st, 0.88 + faceYaw * 0.2, s) * (1 - recov) - 0.26 * recov;
        pose.rElX = THREE.MathUtils.lerp(-0.88 * (1 - st * 0.65), -0.14, s);
        pose.rElY = THREE.MathUtils.lerp(-0.35, 0.85, s);
        pose.rWristX = THREE.MathUtils.lerp(0.58, -0.88 + this.strokeFacePitchRad * 0.45, s);
        pose.rWristY = faceYaw * (1 - recov);
        pose.lShX = 0.28 + 0.42 * st;
        pose.lShZ = 0.74 + 0.62 * st;
        pose.lElX = -0.95 * (1 - st * 0.82);
        pose.rHipX = (-0.92 - 0.28 * st) * (1 - recov) - 0.28 * recov;
        pose.rHipZ = (-0.48 - 0.26 * st) * (1 - recov) - 0.16 * recov;
        pose.rKneeX = (1.08 + 0.28 * st) * (1 - recov) + 0.64 * recov;
        pose.rAnkleX = -0.38 * (1 - recov) - 0.32 * recov;
        pose.lHipX = (0.38 + 0.44 * st) * (1 - recov) - 0.44 * recov;
        pose.lHipZ = (0.24 + 0.36 * st) * (1 - recov) + 0.16 * recov;
        pose.lKneeX = (0.72 * (1 - st * 0.7)) * (1 - recov) + 0.78 * recov;
        pose.lAnkleX = (0.48 + 0.28 * st) * (1 - recov) - 0.34 * recov;
        if (motionOn('m1')) this.overlayStrokeCurves(pose);
        break;
      }

      case 'swing_backhand': {
        // Authentic Badminton Backhand Whip + Extreme Lateral Backhand Stretch!
        const rawS = sweep;
        const s = sweep;
        const recov = recovW;
        const st = this.lateralStretch * (1 - recov);
        const faceYaw = -this.strokeAimYawRad * 0.85;
        pose.bodyY -= (0.14 + 0.14 * st) * (1 - recov);
        pose.bodyPitch = 0.24 + 0.20 * st;
        pose.bodyRoll = 0.34 * st;
        pose.bodyYaw = THREE.MathUtils.lerp(1.78, 0.12, s) * (1 - recov);
        pose.torsoYaw = THREE.MathUtils.lerp(0.62, -0.64, s) * (1 - recov);
        pose.headYaw = THREE.MathUtils.lerp(-1.62, 0, s) * (1 - recov);
        pose.rShX =
          THREE.MathUtils.lerp(-1.75, -2.55, Math.sin(rawS * Math.PI)) * (1 - recov) - 0.84 * recov;
        pose.rShZ = THREE.MathUtils.lerp(0.92, -1.36, s) * (1 - recov) - 0.26 * recov;
        pose.rElX = THREE.MathUtils.lerp(-1.82 * (1 - st * 0.55), -0.08, s) * (1 - recov) - 1.25 * recov;
        pose.rElY = THREE.MathUtils.lerp(0.65, -0.95, s) * (1 - recov) + 0.2 * recov;
        pose.rWristX = THREE.MathUtils.lerp(0.70, -1.02 + this.strokeFacePitchRad * 0.45, s);
        pose.rWristY = faceYaw * (1 - recov);
        pose.lShX = 0.42 + 0.45 * st;
        pose.lShZ = 0.78 + 0.55 * st;
        pose.lElX = -0.85 * (1 - st * 0.78);
        pose.rHipX = (-0.92 - 0.26 * st) * (1 - recov) - 0.28 * recov;
        pose.rKneeX = (1.10 + 0.26 * st) * (1 - recov) + 0.64 * recov;
        pose.rAnkleX = -0.40 * (1 - recov) - 0.32 * recov;
        pose.lHipX = (0.46 + 0.42 * st) * (1 - recov) - 0.44 * recov;
        pose.lKneeX = (0.68 * (1 - st * 0.68)) * (1 - recov) + 0.78 * recov;
        pose.lAnkleX = (0.55 + 0.24 * st) * (1 - recov) - 0.34 * recov;
        if (motionOn('m1')) this.overlayStrokeCurves(pose);
        break;
      }

      case 'swing_underhand_lunge':
      case 'swing_net_touch': {
        // Video-accurate Textbook Net Lunge: Deep >95° lead knee + straight trailing leg skimming mat + back counterbalance arm!
        const isNet = this.animState === 'swing_net_touch';
        // Lead foot lands (deepest lunge) on the contact beat, holds briefly, then pushes back
        const lungeIn = easeOutCubic(this.animTimer / Math.max(0.08, this.strokeContactTime - 0.02));
        const holdEnd = 0.18;
        const lungePeak =
          tRel < holdEnd
            ? lungeIn
            : 1 - easeOutCubic((tRel - holdEnd) / Math.max(0.08, this.animDuration - this.strokeContactTime - holdEnd));
        const flick = sweep;
        const faceYaw = -this.strokeAimYawRad * 1.18;

        pose.bodyY -= (isNet ? 0.28 : 0.32) * lungePeak;
        pose.bodyPitch = 0.48 * lungePeak + 0.24 * (1 - lungePeak);
        pose.torsoYaw = ((this.lungeSide > 0 ? -0.34 : 0.46) + faceYaw * 0.28) * lungePeak;

        // Deep lead-leg lunge with vertical shin + completely straight trailing leg dragging inner toe!
        pose.rHipX = -1.32 * lungePeak - 0.44 * (1 - lungePeak);
        pose.rKneeX = 1.44 * lungePeak + 0.90 * (1 - lungePeak);
        pose.rAnkleX = -0.50 * lungePeak - 0.42 * (1 - lungePeak);
        pose.lHipX = 0.96 * lungePeak - 0.58 * (1 - lungePeak);
        pose.lKneeX = 0.18 * lungePeak + 1.02 * (1 - lungePeak);
        pose.lAnkleX = 0.78 * lungePeak - 0.44 * (1 - lungePeak);
        pose.lAnkleZ = -0.46 * lungePeak - 0.14 * (1 - lungePeak);

        // Counterweight left arm swept straight far behind
        pose.lShX = 1.36 * lungePeak - 0.54 * (1 - lungePeak);
        pose.lShZ = 0.66 * lungePeak + 0.42 * (1 - lungePeak);
        pose.lElX = -0.16 * lungePeak - 0.96 * (1 - lungePeak);

        // True underhand scoop / delicate cross-net slice right above floor level!
        const sweepStart = isNet ? -0.72 : -0.28;
        const sweepEnd = isNet ? -1.18 : -1.78;
        pose.rShX =
          THREE.MathUtils.lerp(sweepStart, sweepEnd, flick) * lungePeak - 0.58 * (1 - lungePeak);
        // M1: the racket arm's abduction / face yaw are not curve channels here; release them with the
        // curve's lunge weight (smooth, ~0.3 s) instead of the legs' fast easeOutCubic push-back (~0.14 s),
        // which flicked rShZ / rWristY at 10-20 rad/s in the follow-through
        const armPeak = motionOn('m1')
          ? tRel < holdEnd
            ? lungePeak
            : 1 - smoothstep01((tRel - holdEnd) / (isNet ? 0.3 : 0.34))
          : lungePeak;
        pose.rShZ =
          ((this.lungeSide > 0 ? -0.20 : 0.38) + faceYaw * 0.34) * armPeak -
          0.28 * (1 - armPeak);
        pose.rElX =
          THREE.MathUtils.lerp(-0.40, -0.10, flick) * lungePeak - 1.04 * (1 - lungePeak);
        pose.rElY = THREE.MathUtils.lerp(-0.2, 0.45 * Math.sign(faceYaw || 1), flick) * lungePeak;
        const openPitch = THREE.MathUtils.clamp(0.32 + this.strokeFacePitchRad * 0.55, 0.15, 0.95);
        pose.rWristX =
          THREE.MathUtils.lerp(1.04, isNet ? openPitch : openPitch - 0.52, flick) * lungePeak +
          0.14 * (1 - lungePeak);
        pose.rWristY = faceYaw * armPeak;
        if (motionOn('m1')) this.overlayStrokeCurves(pose);
        break;
      }

      case 'swing_serve': {
        const s = sweep;
        const recov = recovW;
        const faceYaw = -this.strokeAimYawRad * 0.85;
        pose.bodyPitch = 0.24;
        pose.torsoYaw = THREE.MathUtils.lerp(-0.26, 0.20, s) * (1 - recov);
        pose.lShX = THREE.MathUtils.lerp(-1.28, -0.55, s);
        pose.lShZ = -0.15;
        pose.lElX = -0.65;
        pose.rShX = THREE.MathUtils.lerp(-0.28, -1.56, s) * (1 - recov) - 0.58 * recov;
        pose.rShZ = THREE.MathUtils.lerp(0.28, -0.28, s);
        pose.rElX = THREE.MathUtils.lerp(-1.12, -0.32, s);
        pose.rWristX = THREE.MathUtils.lerp(0.58, 0.12 + this.strokeFacePitchRad * 0.35, s);
        pose.rWristY = faceYaw * (1 - recov);
        pose.rHipX = -0.54;
        pose.rKneeX = 0.76;
        pose.rAnkleX = -0.32;
        pose.lHipX = 0.26;
        pose.lKneeX = 0.46;
        pose.lAnkleX = 0.24;
        if (motionOn('m1')) this.overlayStrokeCurves(pose);
        break;
      }

      case 'dive': {
        // Badminton 27 style Floor-Braced Diving Save:
        // Left palm braces down onto the green court mat to keep chest hovering ~0.34m off floor,
        // right racket arm reaches fully ahead with upward wrist scoop, head tilted up tracking shuttle,
        // and both knees/shins hooked upward behind!
        const downPhase =
          p < 0.14
            ? easeOutCubic(p / 0.14)
            : this.collapsedFromDive || p < 0.74
              ? 1.0
              : 1 - easeOutCubic((p - 0.74) / 0.26);
        const scoop = easeOutCubic(THREE.MathUtils.clamp((p - 0.12) / 0.22, 0, 1));
        const hoverY = this.collapsedFromDive ? 0.22 : 0.34;
        pose.bodyY = THREE.MathUtils.lerp(0.72 * this.heightScale, hoverY, downPhase);
        pose.bodyPitch = (this.collapsedFromDive ? 1.46 : 1.24) * downPhase;
        pose.torsoPitch = (this.collapsedFromDive ? 0.12 : -0.14) * downPhase; // Chest lifted off court!
        pose.headPitch = -1.06 * downPhase; // Head up intently tracking the shuttle!
        pose.rShX = THREE.MathUtils.lerp(-2.72, -3.14, scoop) * downPhase - 0.58 * (1 - downPhase);
        pose.rShZ = -0.16 * downPhase - 0.28 * (1 - downPhase);
        pose.rElX = -0.06 * downPhase - 1.04 * (1 - downPhase);
        pose.rWristX = THREE.MathUtils.lerp(0.72, 0.12, scoop) * downPhase; // Upward wrist scoop!
        pose.rWristY = -this.strokeAimYawRad * 0.6 * downPhase;
        // Non-racket left arm reaches straight down to brace palm flat on the court mat!
        pose.lShX = -1.48 * downPhase - 0.54 * (1 - downPhase);
        pose.lShZ = 0.28 * downPhase + 0.42 * (1 - downPhase);
        pose.lElX = -0.16 * downPhase - 0.96 * (1 - downPhase);
        // Trailing legs lifted & knees bent upward behind (matches slow-mo replay!)
        pose.lHipX = 0.14 * downPhase - 0.58 * (1 - downPhase);
        pose.rHipX = -0.08 * downPhase - 0.44 * (1 - downPhase);
        pose.lKneeX = (this.collapsedFromDive ? 0.45 : 1.18) * downPhase + 1.02 * (1 - downPhase);
        pose.rKneeX = (this.collapsedFromDive ? 0.58 : 1.28) * downPhase + 0.90 * (1 - downPhase);
        pose.lAnkleX = 0.76 * downPhase - 0.44 * (1 - downPhase);
        pose.rAnkleX = 0.76 * downPhase - 0.42 * (1 - downPhase);
        break;
      }

      case 'celebrate': {
        const pump = Math.sin(this.animTimer * 8.2);
        pose.bodyY = 0.86 * this.heightScale + Math.max(0, pump) * 0.09;
        pose.bodyPitch = 0.04;
        pose.torsoPitch = -0.12;
        pose.torsoYaw = 0.28;
        pose.lShX = -2.92 + pump * 0.22;
        pose.lShZ = 0.24;
        pose.lElX = -0.42;
        pose.rShX = -0.25;
        pose.rShZ = -0.42;
        pose.rElX = -0.68;
        pose.lHipX = -0.18;
        pose.rHipX = 0.14;
        pose.lKneeX = 0.28;
        pose.rKneeX = 0.26;
        pose.lAnkleX = -0.10;
        pose.rAnkleX = -0.10;
        break;
      }

      case 'dejected': {
        if (this.collapsedFromDive) {
          // Stay collapsed flat on the emerald court mat after a missed diving save (matching video finale!)
          pose.bodyY = 0.19;
          pose.bodyPitch = 1.48;
          pose.torsoPitch = 0.10;
          pose.headPitch = -0.45;
          pose.rShX = -2.85;
          pose.rShZ = -0.18;
          pose.rElX = -0.22;
          pose.lShX = -1.15;
          pose.lShZ = 0.88;
          pose.lElX = -0.78;
          pose.lHipX = 0.18;
          pose.rHipX = -0.12;
          pose.lKneeX = 0.34;
          pose.rKneeX = 0.48;
          pose.lAnkleX = 0.65;
          pose.rAnkleX = 0.65;
        } else {
          pose.bodyY = 0.68 * this.heightScale;
          pose.bodyPitch = 0.50;
          pose.torsoPitch = 0.26;
          pose.headPitch = 0.35;
          pose.lShX = -0.75;
          pose.rShX = -0.65;
          pose.lElX = -0.45;
          pose.rElX = -0.55;
          pose.lKneeX = 0.84;
          pose.rKneeX = 0.84;
          pose.lAnkleX = -0.34;
          pose.rAnkleX = -0.34;
        }
        break;
      }
    }

    // Upper/Lower Body Independent Layering:
    // While legs continue running/chassing/executing FootworkPlanner steps, smoothly overlay
    // the upper-body trophy coil / backhand turn / low net reach onto torso, head, and arms!
    const wantsUpperLayer = this.animState === 'run' && this.upperPrep !== 'none';
    const targetUpperW = wantsUpperLayer ? 1 : 0;
    this.upperPrepBlend += (targetUpperW - this.upperPrepBlend) * Math.min(1, dt * 11);
    // R3: each prep kind has its own eased weight, so a change of kind mid-blend (overhead <-> backhand,
    // seen while running) cross-fades instead of swapping the arm target by up to 0.8-1 rad in one frame
    const r3Upper = motionOn('r3');
    if (r3Upper) {
      // critically damped (omega 14/s: 95 % in ~0.34 s like the 11/s first-order blend, but starting with
      // zero velocity, so the arm's peak speed is ~2.3x lower: the first-order start was ~23 rad/s on lShX)
      const u = this.r3Up;
      const om = 14;
      const spring = (key: 'overhead' | 'backhand' | 'lunge' | 'side', target: number) => {
        const vk = (key + 'V') as 'overheadV' | 'backhandV' | 'lungeV' | 'sideV';
        const a = om * om * (target - u[key]) - 2 * om * u[vk];
        u[vk] += a * dt;
        u[key] += u[vk] * dt;
      };
      spring('overhead', wantsUpperLayer && this.upperPrep === 'overhead' ? 1 : 0);
      spring('backhand', wantsUpperLayer && this.upperPrep === 'backhand' ? 1 : 0);
      spring('lunge', wantsUpperLayer && this.upperPrep === 'lunge' ? 1 : 0);
      spring('side', this.lungeSide > 0 ? 1 : 0);
      if (this.animState !== 'run') {
        u.overhead = u.backhand = u.lunge = 0;
        u.overheadV = u.backhandV = u.lungeV = u.sideV = 0;
        u.side = this.lungeSide > 0 ? 1 : 0;
      }
    }
    // lunge-prep side: 1 = forehand (lungeSide > 0); eased under R3 (a side flip swapped torso yaw by 0.74 rad)
    const sideF = r3Upper ? this.r3Up.side : this.lungeSide > 0 ? 1 : 0;
    const bySide = (fh: number, bh: number) => (r3Upper ? bh + (fh - bh) * sideF : sideF ? fh : bh);
    for (const kind of r3Upper ? (['overhead', 'backhand', 'lunge'] as const) : ([this.upperPrep] as const)) {
      const w = r3Upper ? this.r3Up[kind as 'overhead' | 'backhand' | 'lunge'] : this.upperPrepBlend;
      if (!(w > 0.02 && this.animState === 'run')) continue;
      if (kind === 'overhead') {
        pose.torsoYaw = THREE.MathUtils.lerp(pose.torsoYaw, -0.42, w);
        pose.torsoPitch = THREE.MathUtils.lerp(pose.torsoPitch, -0.18, w);
        pose.headPitch = THREE.MathUtils.lerp(pose.headPitch, -0.38, w);
        pose.lShX = THREE.MathUtils.lerp(pose.lShX, -2.42, w);
        pose.lShZ = THREE.MathUtils.lerp(pose.lShZ, 0.26, w);
        pose.lElX = THREE.MathUtils.lerp(pose.lElX, -0.22, w);
        pose.rShX = THREE.MathUtils.lerp(pose.rShX, -2.18, w);
        pose.rShZ = THREE.MathUtils.lerp(pose.rShZ, -0.92, w);
        pose.rElX = THREE.MathUtils.lerp(pose.rElX, -1.82, w);
        pose.rWristX = THREE.MathUtils.lerp(pose.rWristX, 0.60, w);
      } else if (kind === 'backhand') {
        pose.torsoYaw = THREE.MathUtils.lerp(pose.torsoYaw, 0.56, w);
        pose.lShX = THREE.MathUtils.lerp(pose.lShX, -0.38, w);
        pose.lShZ = THREE.MathUtils.lerp(pose.lShZ, 0.72, w);
        pose.rShX = THREE.MathUtils.lerp(pose.rShX, -1.72, w);
        pose.rShZ = THREE.MathUtils.lerp(pose.rShZ, 0.80, w);
        pose.rElX = THREE.MathUtils.lerp(pose.rElX, -1.76, w);
        pose.rWristX = THREE.MathUtils.lerp(pose.rWristX, 0.62, w);
      } else if (kind === 'lunge') {
        pose.torsoYaw = THREE.MathUtils.lerp(pose.torsoYaw, bySide(-0.32, 0.42), w);
        pose.lShX = THREE.MathUtils.lerp(pose.lShX, 0.92, w);
        pose.lShZ = THREE.MathUtils.lerp(pose.lShZ, 0.62, w);
        pose.lElX = THREE.MathUtils.lerp(pose.lElX, -0.26, w);
        pose.rShX = THREE.MathUtils.lerp(pose.rShX, -0.84, w);
        pose.rShZ = THREE.MathUtils.lerp(pose.rShZ, bySide(-0.22, 0.36), w);
        pose.rElX = THREE.MathUtils.lerp(pose.rElX, -0.26, w);
        pose.rWristX = THREE.MathUtils.lerp(pose.rWristX, 0.82, w);
      }
    }

    // M8 motion matching (off by default, ?mm=1): lower body of the run pose from the matcher
    if (motionOn('m8')) this.applyMotionMatching(pose, dt);

    return pose;
  }

  // ---- M8 motion-matching hook (logic in MotionMatchingDriver.ts / MotionMatching.ts) ----------
  private mmDriver: MotionMatchingDriver | null = null;
  private readonly mmIntent: MMIntent = createMMIntent();

  /**
   * M8: movement intent for the matcher's desired trajectory, set by the game every frame
   * ('goal' = AI move target, 'velocity' = human desired velocity). Only stored; nothing reads it
   * while m8 is off.
   */
  public setMotionIntent(mode: 'goal' | 'velocity', x: number, z: number, limits: MoveLimits): void {
    const it = this.mmIntent;
    it.mode = mode;
    it.x = x;
    it.z = z;
    it.limits = limits;
    it.age = 0;
    this.r3c.intentT = this.r3c.clock;
  }

  private applyMotionMatching(pose: JointPose, dt: number): void {
    if (this.animState !== 'run') {
      this.mmDriver?.deactivate();
      return;
    }
    const drv = (this.mmDriver ??= new MotionMatchingDriver());
    const c = drv.ctx;
    c.dt = dt;
    c.posX = this.pos.x;
    c.posZ = this.pos.z;
    c.velX = this.vel.x;
    c.velZ = this.vel.z;
    c.facingYaw = this.facingYaw;
    c.baseYaw = this.team === 'near' ? Math.PI : 0;
    c.heightScale = this.heightScale;
    c.pattern = this.footPattern;
    c.patternClock = this.patternClock;
    c.lFootX = this.leftFoot.worldPos.x;
    c.lFootZ = this.leftFoot.worldPos.z;
    c.rFootX = this.rightFoot.worldPos.x;
    c.rFootZ = this.rightFoot.worldPos.z;
    c.intent = this.mmIntent;
    drv.applyRun(pose as unknown as Record<string, number>);
  }

  /**
   * M1: replace the stroke's arm / torso channels by the per-joint kinetic-chain curves
   * (StrokeCurves.ts). Legs, bodyY / bodyPitch / bodyRoll and the head stay on the legacy pose.
   */
  private overlayStrokeCurves(pose: JointPose): void {
    const vals = sampleStroke(this.curveKind(), this.animTimer - this.strokeContactTime, this.strokeCurveOpts());
    const target = pose as unknown as Record<string, number>;
    for (const k in vals) target[k] = vals[k as keyof typeof vals]!;
  }

  private strokeCurveOpts() {
    return {
      timeScale: this.strokeCurveScale,
      aimYaw: this.strokeAimYawRad,
      facePitch: this.strokeFacePitchRad,
      stretch: this.lateralStretch,
      side: this.lungeSide,
      // N3: match-video overhead follow-through (racket below the shoulder ~140 ms after contact)
      // (with N2 the overhead stroke runs on past +120 ms: the 'n3n2' keys take the racket down themselves)
      followThrough: motionOn('n3') ? (motionOn('n2') ? ('n3n2' as const) : ('n3' as const)) : ('r1' as const),
      lungeRelease: motionOn('n2'),
    };
  }

  /** M2: blend duration (s) for a transition into the current state / stroke time */
  private chooseInertialBlend(): number {
    if (!STROKE_TIMING[this.animState]) return 0.16;
    const ttc = this.strokeContactTime - this.animTimer;
    if (ttc < 0) return 0.08;
    // Stroke entry: the offset must be gone when the forward swing starts (kinetic chain intact)
    const lead = ttc + strokeForwardOnset(this.curveKind()) * this.strokeCurveScale;
    return lead > 0.05 ? Math.min(0.25, lead) : THREE.MathUtils.clamp(ttc * 0.7, 0.03, 0.08);
  }

  /**
   * M2: no low-pass on stroke curves. Every animState change (or stroke-clock jump: contact sync,
   * restart) captures offset = previous output - new target (and its velocity) and blends it out
   * with a quintic inertialization; stroke curve channels then follow the target exactly. Legacy
   * channels (legs, head, locomotion poses) keep their old exponential follow underneath.
   */
  private inertializeIntoCurrentPose(target: JointPose, dt: number, alpha: number): void {
    const cur = this.currentPose as unknown as Record<string, number>;
    if (!this.poseInz) this.poseInz = new PoseInertializer();
    const inz = this.poseInz;
    if (!this.poseInzLive || inz.poseRef !== this.currentPose) {
      // first frame with m2, or resetPose() replaced the pose: re-seed, then blend into the target
      inz.reset(cur);
      inz.requestTransition(this.chooseInertialBlend());
    } else if (
      this.animState !== this.inzLastState ||
      Math.abs(this.animTimer - (this.inzLastTimer + dt)) > 1e-3
    ) {
      inz.requestTransition(this.chooseInertialBlend());
    }
    const unfiltered =
      STROKE_TIMING[this.animState] && motionOn('m1') ? strokeCurveChannelSet(this.curveKind()) : null;
    inz.update(target as unknown as Record<string, number>, dt, alpha, unfiltered, cur);
    this.poseInzLive = true;
    this.inzLastState = this.animState;
    this.inzLastTimer = this.animTimer;
  }

  private blendIntoCurrentPose(target: JointPose, alpha: number): void {
    const c = this.currentPose;
    (Object.keys(c) as Array<keyof JointPose>).forEach((k) => {
      c[k] += (target[k] - c[k]) * alpha;
    });
  }

  private applyPoseToJoints(p: JointPose): void {
    this.bodyPivot.position.y = p.bodyY;
    this.bodyPivot.rotation.set(p.bodyPitch, p.bodyYaw, p.bodyRoll);
    this.torso.rotation.set(p.torsoPitch, p.torsoYaw, p.torsoRoll);
    // M5: yaw-then-pitch head order for the look-at (identical to 'XYZ' while headYaw = 0)
    const headOrder = motionOn('m5') ? 'YXZ' : 'XYZ';
    if (this.headGroup.rotation.order !== headOrder) this.headGroup.rotation.order = headOrder;
    this.headGroup.rotation.set(p.headPitch, p.headYaw, 0);

    this.leftShoulder.rotation.set(p.lShX, p.lShY, p.lShZ);
    this.leftElbow.rotation.set(p.lElX, 0, 0);

    // M1: 'XZY' applies rShY innermost = pure twist about the upper arm (positive = internal
    // rotation). Identical to the legacy 'XYZ' whenever rShY = 0.
    const shOrder = motionOn('m1') ? 'XZY' : 'XYZ';
    if (this.rightShoulder.rotation.order !== shOrder) this.rightShoulder.rotation.order = shOrder;
    this.rightShoulder.rotation.set(p.rShX, p.rShY, p.rShZ);
    this.rightElbow.rotation.set(p.rElX, p.rElY, 0);
    this.rightWrist.rotation.set(p.rWristX, p.rWristY, p.rWristZ);

    this.leftHip.rotation.set(p.lHipX, 0, p.lHipZ);
    this.leftKnee.rotation.set(p.lKneeX, 0, 0);
    this.leftAnkle.rotation.set(p.lAnkleX, 0, p.lAnkleZ);

    this.rightHip.rotation.set(p.rHipX, 0, p.rHipZ);
    this.rightKnee.rotation.set(p.rKneeX, 0, 0);
    this.rightAnkle.rotation.set(p.rAnkleX, 0, p.rAnkleZ);
  }

  private updateSwingTrail(dt: number): void {
    const p = this.animTimer / Math.max(0.01, this.animDuration);
    const inActiveArc = this.swingTrailActive && p >= 0.16 && p <= 0.62;

    if (inActiveArc) {
      this.root.updateMatrixWorld(true);
      const tip = new THREE.Vector3();
      const base = new THREE.Vector3();
      this.racketTipMarker.getWorldPosition(tip);
      this.racketBaseMarker.getWorldPosition(base);

      // Sub-sample midpoint when racket whips super fast so the arc stays silky-smooth!
      if (this.swingSamples.length > 0) {
        const last = this.swingSamples[this.swingSamples.length - 1];
        if (last.tip.distanceTo(tip) > 0.22) {
          this.swingSamples.push({
            tip: last.tip.clone().lerp(tip, 0.5),
            base: last.base.clone().lerp(base, 0.5),
            alpha: 0.94,
          });
        }
      }
      this.swingSamples.push({ tip, base, alpha: 1.0 });
      while (this.swingSamples.length > this.maxSwingSamples) {
        this.swingSamples.shift();
      }
    }

    for (let i = this.swingSamples.length - 1; i >= 0; i--) {
      this.swingSamples[i].alpha -= dt * 7.2;
      if (this.swingSamples[i].alpha <= 0) {
        this.swingSamples.splice(i, 1);
      }
    }

    if (this.swingSamples.length < 2) {
      this.swingTrailMesh.visible = false;
      return;
    }

    this.swingTrailMesh.visible = true;
    const posAttr = this.swingTrailGeo.getAttribute('position') as THREE.BufferAttribute;
    const colAttr = this.swingTrailGeo.getAttribute('color') as THREE.BufferAttribute;
    const n = this.swingSamples.length;

    for (let i = 0; i < this.maxSwingSamples; i++) {
      const idx = Math.min(n - 1, Math.floor((i / (this.maxSwingSamples - 1)) * (n - 1)));
      const s = this.swingSamples[idx];
      const vIdx = i * 2;
      posAttr.setXYZ(vIdx, s.base.x, s.base.y, s.base.z);
      posAttr.setXYZ(vIdx + 1, s.tip.x, s.tip.y, s.tip.z);

      const t = i / (this.maxSwingSamples - 1);
      const intensity = Math.max(0, s.alpha) * t * t;
      colAttr.setXYZ(
        vIdx,
        this.swingTrailColor.r * intensity * 0.30,
        this.swingTrailColor.g * intensity * 0.30,
        this.swingTrailColor.b * intensity * 0.30
      );
      colAttr.setXYZ(
        vIdx + 1,
        this.swingTrailColor.r * intensity,
        this.swingTrailColor.g * intensity,
        this.swingTrailColor.b * intensity
      );
    }
    posAttr.needsUpdate = true;
    colAttr.needsUpdate = true;
  }

  /** Capture exact world-space + post-IK joint state for slow-motion highlight replay */
  public captureReplaySnapshot(): PlayerReplaySnapshot {
    return {
      id: this.id,
      x: this.pos.x,
      z: this.pos.z,
      facingYaw: this.facingYaw,
      bodyY: this.bodyPivot.position.y,
      bodyPitch: this.bodyPivot.rotation.x,
      bodyYaw: this.bodyPivot.rotation.y,
      bodyRoll: this.bodyPivot.rotation.z,
      torsoPitch: this.torso.rotation.x,
      torsoYaw: this.torso.rotation.y,
      torsoRoll: this.torso.rotation.z,
      headPitch: this.headGroup.rotation.x,
      headYaw: this.headGroup.rotation.y,
      lShX: this.leftShoulder.rotation.x,
      lShY: this.leftShoulder.rotation.y,
      lShZ: this.leftShoulder.rotation.z,
      lElX: this.leftElbow.rotation.x,
      rShX: this.rightShoulder.rotation.x,
      rShY: this.rightShoulder.rotation.y,
      rShZ: this.rightShoulder.rotation.z,
      rElX: this.rightElbow.rotation.x,
      rElY: this.rightElbow.rotation.y,
      rWristX: this.rightWrist.rotation.x,
      rWristY: this.rightWrist.rotation.y,
      rWristZ: this.rightWrist.rotation.z,
      lHipX: this.leftHip.rotation.x,
      lHipZ: this.leftHip.rotation.z,
      lKneeX: this.leftKnee.rotation.x,
      lAnkleX: this.leftAnkle.rotation.x,
      lAnkleY: this.leftAnkle.rotation.y,
      lAnkleZ: this.leftAnkle.rotation.z,
      rHipX: this.rightHip.rotation.x,
      rHipZ: this.rightHip.rotation.z,
      rKneeX: this.rightKnee.rotation.x,
      rAnkleX: this.rightAnkle.rotation.x,
      rAnkleY: this.rightAnkle.rotation.y,
      rAnkleZ: this.rightAnkle.rotation.z,
      ponytailX: this.ponytailPivot ? this.ponytailPivot.rotation.x : 0,
      ponytailZ: this.ponytailPivot ? this.ponytailPivot.rotation.z : 0,
      isHighlightPose: this.animState === 'dive' || this.animState === 'jump_smash',
      avatarLayer: this.avatar && this.avatarActive ? this.avatar.getLayerState() : undefined,
    };
  }

  /** Apply interpolated snapshot between frame A and frame B during slow-motion replay */
  public applyReplaySnapshot(a: PlayerReplaySnapshot, b: PlayerReplaySnapshot, t: number): void {
    const lerp = THREE.MathUtils.lerp;
    const lerpAngle = (u: number, v: number, k: number) =>
      u + Math.atan2(Math.sin(v - u), Math.cos(v - u)) * k;

    this.root.position.set(lerp(a.x, b.x, t), 0, lerp(a.z, b.z, t));
    this.root.rotation.y = lerpAngle(a.facingYaw, b.facingYaw, t);
    this.bodyPivot.position.y = lerp(a.bodyY, b.bodyY, t);
    this.bodyPivot.rotation.set(
      lerp(a.bodyPitch, b.bodyPitch, t),
      lerp(a.bodyYaw, b.bodyYaw, t),
      lerp(a.bodyRoll, b.bodyRoll, t)
    );
    this.torso.rotation.set(
      lerp(a.torsoPitch, b.torsoPitch, t),
      lerp(a.torsoYaw, b.torsoYaw, t),
      lerp(a.torsoRoll, b.torsoRoll, t)
    );
    this.headGroup.rotation.set(lerp(a.headPitch, b.headPitch, t), lerp(a.headYaw, b.headYaw, t), 0);

    this.leftShoulder.rotation.set(lerp(a.lShX, b.lShX, t), lerp(a.lShY, b.lShY, t), lerp(a.lShZ, b.lShZ, t));
    this.leftElbow.rotation.set(lerp(a.lElX, b.lElX, t), 0, 0);
    this.rightShoulder.rotation.set(lerp(a.rShX, b.rShX, t), lerp(a.rShY, b.rShY, t), lerp(a.rShZ, b.rShZ, t));
    this.rightElbow.rotation.set(lerp(a.rElX, b.rElX, t), lerp(a.rElY, b.rElY, t), 0);
    this.rightWrist.rotation.set(
      lerp(a.rWristX, b.rWristX, t),
      lerp(a.rWristY, b.rWristY, t),
      lerp(a.rWristZ, b.rWristZ, t)
    );

    this.leftHip.rotation.set(lerp(a.lHipX, b.lHipX, t), 0, lerp(a.lHipZ, b.lHipZ, t));
    this.leftKnee.rotation.set(lerp(a.lKneeX, b.lKneeX, t), 0, 0);
    this.leftAnkle.rotation.set(
      lerp(a.lAnkleX, b.lAnkleX, t),
      lerp(a.lAnkleY, b.lAnkleY, t),
      lerp(a.lAnkleZ, b.lAnkleZ, t)
    );

    this.rightHip.rotation.set(lerp(a.rHipX, b.rHipX, t), 0, lerp(a.rHipZ, b.rHipZ, t));
    this.rightKnee.rotation.set(lerp(a.rKneeX, b.rKneeX, t), 0, 0);
    this.rightAnkle.rotation.set(
      lerp(a.rAnkleX, b.rAnkleX, t),
      lerp(a.rAnkleY, b.rAnkleY, t),
      lerp(a.rAnkleZ, b.rAnkleZ, t)
    );

    if (this.ponytailPivot) {
      this.ponytailPivot.rotation.x = lerp(a.ponytailX, b.ponytailX, t);
      this.ponytailPivot.rotation.z = lerp(a.ponytailZ, b.ponytailZ, t);
    }
    this.swingTrailMesh.visible = false;

    this.applyCharacterStyle();
    if (this.avatar && this.avatarActive) {
      this.avatar.setReplayLayer(a.avatarLayer, b.avatarLayer, t);
      this.avatar.syncFromRig();
    }
  }

  private syncTransform(): void {
    this.root.position.set(this.pos.x, 0, this.pos.z);
    this.root.rotation.y = this.facingYaw;
  }
}

export interface PlayerReplaySnapshot {
  id: string;
  x: number;
  z: number;
  facingYaw: number;
  bodyY: number;
  bodyPitch: number;
  bodyYaw: number;
  bodyRoll: number;
  torsoPitch: number;
  torsoYaw: number;
  torsoRoll: number;
  headPitch: number;
  headYaw: number;
  lShX: number;
  lShY: number;
  lShZ: number;
  lElX: number;
  rShX: number;
  rShY: number;
  rShZ: number;
  rElX: number;
  rElY: number;
  rWristX: number;
  rWristY: number;
  rWristZ: number;
  lHipX: number;
  lHipZ: number;
  lKneeX: number;
  lAnkleX: number;
  lAnkleY: number;
  lAnkleZ: number;
  rHipX: number;
  rHipZ: number;
  rKneeX: number;
  rAnkleX: number;
  rAnkleY: number;
  rAnkleZ: number;
  ponytailX: number;
  ponytailZ: number;
  isHighlightPose: boolean;
  /** Skinned-model clip-layer deltas (flattened quaternions) so replays show the same body motion */
  avatarLayer?: number[];
}
