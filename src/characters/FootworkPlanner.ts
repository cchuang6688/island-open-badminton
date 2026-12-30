import * as THREE from 'three';
import { MoveLimits, timeToCover } from '../engine/MovementModel';
import { motionOn } from './MotionConfig';
import { M6_TIMING_PARAMS } from './M6TimingParams';
import { footworkParams } from './M6FootworkParams';
import { CubicLeadIn, P2, PelvisProfile, buildPelvisProfile, samplePelvisProfile } from './FootworkProfile';

/** M3 switch (per-step push-off pelvis, recovery patterns, lunge details) */
export function m3On(): boolean {
  return motionOn('m3');
}

/**
 * Footwork pattern planner: turns "get from here to the hitting stance by contact time" into a
 * textbook step sequence, and the pelvis then rides on those steps (feet lead the body) instead of
 * the feet chasing a body that glides on its own.
 *
 * Patterns (coaching references; first phase covers the main corners):
 *   FH/BH net  : split -> (small step / cross step) -> racket-foot lunge landing on the contact beat
 *   FH rear    : split -> racket-foot pivot back (turn side-on) -> chasse (left closes, right goes back)
 *   BH rear    : split -> racket-foot pivot back-left (round-the-head side) -> chasse
 *   FH/BH side : split -> one wide side step (racket foot), or pivot + cross step on the backhand side
 *
 * Recovery patterns (M3, `motionOn('m3')`):
 *   RECOVER_FROM_NET  : lunge stance -> rear foot drags / steps in / hops -> lead foot pushes back ->
 *                       two steps back to base (Kuntze 2010)
 *   RECOVER_FROM_REAR : scissor landing -> racket foot forward -> chasse back to base
 *   SIDE_RETURN       : wide side foot pushes back in -> chasse -> settle at base
 */
export type FootStepKind =
  | 'small'
  | 'cross'
  | 'lunge'
  | 'pivot'
  | 'chasse'
  | 'side'
  | 'push'
  | 'drag'
  | 'stepin'
  | 'hop'
  | 'settle';
export type FootworkZone =
  | 'FH_NET'
  | 'BH_NET'
  | 'FH_REAR'
  | 'BH_REAR'
  | 'FH_SIDE'
  | 'BH_SIDE'
  | 'RECOVER_FROM_NET'
  | 'RECOVER_FROM_REAR'
  | 'SIDE_RETURN';

/** Rear-foot action out of a net lunge, chosen from the time available (Kuntze 2010) */
export type LungeRearFoot = 'drag' | 'stepin' | 'hop';

export interface PlannedFootStep {
  foot: 'L' | 'R';
  kind: FootStepKind;
  target: THREE.Vector3; // world-space foot landing
  start: number; // seconds on the pattern clock
  duration: number;
  lift: number;
  bodyFrom: THREE.Vector3; // pelvis ground position when this step starts
  bodyTo: THREE.Vector3; // pelvis ground position when this step lands
}

export interface FootworkPattern {
  zone: FootworkZone;
  steps: PlannedFootStep[];
  goal: THREE.Vector3;
  totalTime: number;
  /** M3: per-step pelvis speed profile (absent = legacy single smoothstep) */
  profile?: PelvisProfile;
  /** M3: recovery pattern (back to base) rather than an approach to a contact */
  recovery?: boolean;
  /** M3 net recovery: rear-foot action and the pattern-clock time the lead foot lifts off */
  rearFoot?: LungeRearFoot;
  leadLiftAt?: number;
  /** M3 net recovery: pelvis held in the lunge (absorption) before pushing back */
  hold?: number;
}

/** Character gender as the game palette writes it ('F' = women); footworkParams() maps it */
export type FootworkGender = 'M' | 'F' | 'W';

/**
 * Lunge lead-foot distance ahead of the pelvis. M3: ~0.5 m keeps the front shin near vertical
 * (footworkParams().lungeLead, video-calibrated per gender when M6 is on); legacy 0.62 m.
 */
export function lungeLeadFore(gender?: FootworkGender): number {
  return m3On() ? footworkParams(gender).lungeLead : 0.62;
}

/** Pattern total time for an approach: M3 leaves time slack for the per-step pulse and smooth start */
function approachTotal(need: number, budget: number): number {
  const want = m3On() ? Math.max(need * 1.15 + 0.03, budget * 0.85) : Math.max(need * 1.05, budget * 0.85);
  return THREE.MathUtils.clamp(want, 0.18, budget);
}

const toP2 = (v: THREE.Vector3): P2 => ({ x: v.x, z: v.z });

/** M3: largest limit overshoot a pattern profile may need (legacy smoothstep reached ~1.4x accel) */
const MAX_LIMIT_SCALE = 1.25;

/**
 * Build the M3 pelvis profile for a pattern: polyline through the pelvis waypoints, optionally
 * bent at the start so it leaves along the current velocity (re-plan while moving) or along the
 * push of the loaded foot (first step after a split-step landing).
 */
function attachProfile(
  pat: FootworkPattern,
  limits: MoveLimits,
  opts: {
    vel?: THREE.Vector3;
    pushFoot?: THREE.Vector3 | null;
    hold?: number;
    vEnd?: number;
    feet?: { L: THREE.Vector3; R: THREE.Vector3 };
    gender?: FootworkGender;
  }
): void {
  const start = pat.steps[0].bodyFrom;
  const pts: P2[] = [toP2(start)];
  for (const st of pat.steps) {
    const q = pts[pts.length - 1];
    if (Math.hypot(st.bodyTo.x - q.x, st.bodyTo.z - q.z) > 1e-4) pts.push(toP2(st.bodyTo));
  }
  if (pts.length < 2) return;
  const seg = Math.hypot(pts[1].x - pts[0].x, pts[1].z - pts[0].z);
  const ux = (pts[1].x - pts[0].x) / Math.max(1e-6, seg);
  const uz = (pts[1].z - pts[0].z) / Math.max(1e-6, seg);
  let dx = ux;
  let dz = uz;
  let v0 = 0;
  const vx = opts.vel?.x ?? 0;
  const vz = opts.vel?.z ?? 0;
  const sp = Math.hypot(vx, vz);
  if (sp > 0.25) {
    // continue from the current velocity: leave along it and bend onto the planned line
    const w = Math.min(1, sp / 2.5);
    dx = ux * (1 - w) + (vx / sp) * w;
    dz = uz * (1 - w) + (vz / sp) * w;
  } else if (opts.pushFoot) {
    // the loaded foot (opposite the movement direction) drives the first push: pelvis leaves
    // along the line from that foot through the pelvis, blended with the planned direction
    const px = start.x - opts.pushFoot.x;
    const pz = start.z - opts.pushFoot.z;
    const pl = Math.hypot(px, pz);
    if (pl > 0.05 && (px * ux + pz * uz) / pl > -0.2) {
      dx = ux + (px / pl) * 0.35;
      dz = uz + (pz / pl) * 0.35;
    }
  }
  const dl = Math.hypot(dx, dz);
  dx /= Math.max(1e-6, dl);
  dz /= Math.max(1e-6, dl);
  if (sp > 0.25) v0 = Math.max(0, (vx * dx + vz * dz) * 0.98);
  const bent = Math.abs(dx * uz - dz * ux) > 0.02;
  let path = pts;
  let leadIn: CubicLeadIn | undefined;
  if (bent) {
    const last = pts[pts.length - 1];
    const Dl = Math.hypot(last.x - pts[0].x, last.z - pts[0].z);
    let collinear = true;
    for (let i = 1; i < pts.length - 1; i++) {
      const off = Math.abs((pts[i].x - pts[0].x) * uz - (pts[i].z - pts[0].z) * ux);
      if (off > 0.03) collinear = false;
    }
    if (collinear) {
      // one C-shaped arc (quadratic, written as a cubic) from the start, leaving along (dx, dz),
      // straight into the final pelvis goal: no S-bend, curvature of one sign only
      const h = Dl * 0.42;
      const c = { x: pts[0].x + dx * h, z: pts[0].z + dz * h };
      leadIn = {
        p0: pts[0],
        p1: { x: pts[0].x + (2 / 3) * (c.x - pts[0].x), z: pts[0].z + (2 / 3) * (c.z - pts[0].z) },
        p2: { x: last.x + (2 / 3) * (c.x - last.x), z: last.z + (2 / 3) * (c.z - last.z) },
        p3: last,
      };
      path = [last];
    } else {
      // smooth cubic lead-in that joins the planned line tangentially
      const theta = Math.acos(THREE.MathUtils.clamp(dx * ux + dz * uz, -1, 1));
      const q = Math.min(seg * 0.9, Math.max(0.35, (1.8 * v0 * v0 * theta) / (0.6 * limits.decel)));
      const p3 = { x: pts[0].x + ux * q, z: pts[0].z + uz * q };
      leadIn = {
        p0: pts[0],
        p1: { x: pts[0].x + dx * q * 0.55, z: pts[0].z + dz * q * 0.55 },
        p2: { x: p3.x - ux * q * 0.25, z: p3.z - uz * q * 0.25 },
        p3,
      };
      path = [p3, ...pts.slice(1)];
    }
  }
  const strikes = pat.steps.map((st) => st.start + st.duration);
  const loaded = !!opts.pushFoot && sp <= 0.25;
  pat.profile = buildPelvisProfile({
    path,
    leadIn,
    total: pat.totalTime,
    strikes,
    limits,
    v0,
    vEnd: opts.vEnd ?? 0,
    // a loaded split-step landing releases faster (springy first push)
    startRamp: loaded ? 0.07 : 0.12,
    hold: opts.hold ?? 0,
  });
  if (opts.feet) fitStepsToPelvis(pat, opts.feet, footworkParams(opts.gender).plantedReach);
}

/**
 * Planted feet must stay inside the leg IK tether (0.96 m) or the IK drags them (foot sliding):
 * footworkParams().plantedReach (0.86 m before calibration, clamped to 0.74-0.92 m).
 */

/**
 * M3: the speed profile can carry the pelvis away from a planted foot earlier than the step table
 * assumed. Lift such a foot earlier (same landing time, longer swing) so no planted foot is ever
 * further than `reach` (footworkParams().plantedReach) from the pelvis.
 */
function fitStepsToPelvis(pat: FootworkPattern, feet: { L: THREE.Vector3; R: THREE.Vector3 }, reach: number): void {
  const prof = pat.profile;
  if (!prof) return;
  const q: P2 = { x: 0, z: 0 };
  const lastLand: Record<'L' | 'R', number> = { L: 0, R: 0 };
  const planted: Record<'L' | 'R', P2> = { L: toP2(feet.L), R: toP2(feet.R) };
  const holdUntil = pat.hold ?? 0;
  for (const st of pat.steps) {
    const f = st.foot;
    const land = st.start + st.duration;
    const from = Math.max(lastLand[f], holdUntil);
    for (let t = from; t < st.start; t += 1 / 120) {
      samplePelvisProfile(prof, t, q);
      if (Math.hypot(q.x - planted[f].x, q.z - planted[f].z) > reach) {
        const ns = Math.max(lastLand[f] + 0.02, t - 0.03);
        if (ns < st.start) {
          st.start = ns;
          st.duration = Math.min(0.5, land - ns);
          st.start = land - st.duration;
        }
        break;
      }
    }
    lastLand[f] = st.start + st.duration;
    planted[f] = toP2(st.target);
  }
  // keep the launch order (advanceFootPattern walks the steps in order of start time)
  pat.steps.sort((a, b) => a.start - b.start);
}

const tmp = new THREE.Vector3();

/**
 * Build a pattern. `fwd` / `right` are the player's court frame (toward the net / racket side).
 * Returns null for tiny adjustments (< 0.55 m) or when no pattern fits the time available.
 */
export function planFootwork(p: {
  pos: THREE.Vector3;
  goal: THREE.Vector3;
  fwd: THREE.Vector3;
  right: THREE.Vector3;
  timeAvail: number;
  limits: MoveLimits;
  isFrontCourtContact: boolean;
  /** Seconds before contact the last step should land (0 for a lunge, ~0.15 s for an overhead coil) */
  landBeforeContact: number;
  /** M3: current pelvis velocity (re-plan while moving) */
  vel?: THREE.Vector3;
  /** M3: world position of the loaded foot after a split-step landing (drives the first push) */
  pushFoot?: THREE.Vector3 | null;
  /** M3: current world foot positions (keeps planted feet inside the leg reach) */
  feet?: { L: THREE.Vector3; R: THREE.Vector3 };
  /** N2: false = the net pattern ends with a small racket-foot step (the heel-first lunge step is timed to contact separately) */
  lungeAtEnd?: boolean;
  /** Character gender (palette 'M' / 'F'): picks the per-gender footwork calibration (M6FootworkParams) */
  gender?: FootworkGender;
}): FootworkPattern | null {
  const d = tmp.subVectors(p.goal, p.pos).setY(0);
  const D = d.length();
  if (D < 0.55) return null;
  const df = d.dot(p.fwd);
  const dr = d.dot(p.right);
  const fp = footworkParams(p.gender);

  let zone: FootworkZone;
  if (df > 0.5 && p.isFrontCourtContact) zone = dr >= -0.15 ? 'FH_NET' : 'BH_NET';
  else if (df < -0.5) zone = dr >= -0.15 ? 'FH_REAR' : 'BH_REAR';
  else zone = dr >= 0 ? 'FH_SIDE' : 'BH_SIDE';

  // Time budget: what the movement model needs vs what the contact allows
  const need = timeToCover(D, p.limits);
  const budget = p.timeAvail - p.landBeforeContact;
  // The pattern must respect the same speed/acceleration limits as free running
  if (budget < 0.16 || budget < need * 0.97) return null;
  const total = approachTotal(need, budget);

  const at = (frac: number, f = 0, r = 0) =>
    new THREE.Vector3()
      .copy(p.pos)
      .addScaledVector(d, frac)
      .addScaledVector(p.fwd, f)
      .addScaledVector(p.right, r)
      .setY(0);

  // Each entry: foot, kind, landing (world), pelvis waypoint after landing, lift, relative length
  type Spec = { foot: 'L' | 'R'; kind: FootStepKind; land: THREE.Vector3; body: THREE.Vector3; lift: number; w: number };
  const specs: Spec[] = [];
  const goal = p.goal.clone().setY(0);

  switch (zone) {
    case 'FH_NET':
    case 'BH_NET': {
      const side = zone === 'FH_NET' ? 1 : -1;
      if (D > fp.netThreeStepDist) {
        specs.push({ foot: 'R', kind: 'small', land: at(0.28, 0, 0.12), body: at(0.25), lift: 0.08, w: 0.8 });
        specs.push({ foot: 'L', kind: 'cross', land: at(0.58, 0, -0.14), body: at(0.55), lift: 0.11, w: 1.0 });
      } else if (D > fp.netTwoStepDist) {
        specs.push({ foot: 'L', kind: 'small', land: at(0.42, 0, -0.16), body: at(0.4), lift: 0.09, w: 0.9 });
      }
      // Racket-foot lunge: lead foot lands well ahead of the pelvis, heel first, on the contact beat
      if (p.lungeAtEnd === false && motionOn('n2')) {
        // N2: approach step to the start of the braking lunge (the lunge step itself lands ~100 ms
        // before contact while the pelvis is still moving forward)
        specs.push({
          foot: 'R',
          kind: 'small',
          land: goal.clone().addScaledVector(p.fwd, 0.18).addScaledVector(p.right, 0.14 * side),
          body: goal,
          lift: 0.08,
          w: 1.0,
        });
      } else {
        specs.push({
          foot: 'R',
          kind: 'lunge',
          land: goal.clone().addScaledVector(p.fwd, lungeLeadFore(p.gender)).addScaledVector(p.right, 0.14 * side),
          body: goal,
          lift: 0.12,
          w: 1.4,
        });
      }
      break;
    }
    case 'FH_REAR':
    case 'BH_REAR': {
      const side = zone === 'FH_REAR' ? 1 : -1;
      // Pivot: racket foot steps back & out while the hips turn side-on
      specs.push({ foot: 'R', kind: 'pivot', land: at(0.32, -0.05, 0.22 * side), body: at(0.3), lift: 0.08, w: 1.0 });
      if (D > fp.rearChasseDist) {
        // Chasse: left foot closes behind the right without crossing, right foot goes back again
        specs.push({ foot: 'L', kind: 'chasse', land: at(0.6, 0.22, -0.12 * side), body: at(0.62), lift: 0.06, w: 0.75 });
      }
      // Final racket-foot step behind the body: rear foot loaded for the overhead coil / scissor kick
      specs.push({
        foot: 'R',
        kind: 'chasse',
        land: goal.clone().addScaledVector(p.fwd, -0.3).addScaledVector(p.right, 0.22),
        body: goal,
        lift: 0.07,
        w: 1.0,
      });
      if (D > fp.rearChasseDist) {
        specs.push({
          foot: 'L',
          kind: 'small',
          land: goal.clone().addScaledVector(p.fwd, 0.28).addScaledVector(p.right, -0.22),
          body: goal,
          lift: 0.05,
          w: 0.5,
        });
      }
      break;
    }
    case 'FH_SIDE': {
      if (D > fp.sideChasseDist) {
        specs.push({ foot: 'L', kind: 'chasse', land: at(0.45, 0, -0.28), body: at(0.45), lift: 0.06, w: 0.8 });
      }
      specs.push({ foot: 'R', kind: 'side', land: goal.clone().addScaledVector(p.right, fp.fhSideStep), body: goal, lift: 0.08, w: 1.2 });
      break;
    }
    case 'BH_SIDE': {
      // Pivot on the left foot, then the racket foot crosses over toward the backhand side
      specs.push({ foot: 'L', kind: 'pivot', land: at(0.35, -0.08, -0.2), body: at(0.3), lift: 0.06, w: 0.8 });
      specs.push({ foot: 'R', kind: 'cross', land: goal.clone().addScaledVector(p.right, -fp.bhSideCross), body: goal, lift: 0.1, w: 1.2 });
      break;
    }
  }

  // Distribute the time over the steps by weight; consecutive steps overlap slightly (the next foot
  // leaves as the previous one is landing) which is what makes a chasse / run read as continuous.
  const wSum = specs.reduce((a, s) => a + s.w, 0);
  const overlap = fp.overlap;
  const effective = total / (1 - overlap * ((specs.length - 1) / Math.max(1, specs.length)));
  const steps: PlannedFootStep[] = [];
  let clock = 0;
  let bodyFrom = p.pos.clone().setY(0);
  for (let i = 0; i < specs.length; i++) {
    const s = specs[i];
    const dur = Math.max(0.1, (effective * s.w) / wSum);
    steps.push({
      foot: s.foot,
      kind: s.kind,
      target: s.land,
      start: clock,
      duration: dur,
      lift: s.lift,
      bodyFrom,
      bodyTo: s.body.clone(),
    });
    bodyFrom = s.body.clone();
    clock += dur * (1 - overlap);
  }
  const last = steps[steps.length - 1];
  const pattern: FootworkPattern = { zone, steps, goal, totalTime: last.start + last.duration };
  if (m3On()) {
    attachProfile(pattern, p.limits, { vel: p.vel, pushFoot: p.pushFoot, feet: p.feet, gender: p.gender });
    // the profile could only fit by exceeding the movement limits a lot: leave it to free running
    if (pattern.profile && pattern.profile.limitScale > MAX_LIMIT_SCALE) return null;
  }
  return pattern;
}

/**
 * Pelvis ground position on the pattern clock. The body passes through each step's pelvis waypoint
 * as that step lands, along one eased push-off -> brake profile over the whole pattern (so speed and
 * acceleration stay inside the movement model while the feet arrive first).
 */
const sampleP2: P2 = { x: 0, z: 0 };

export function samplePatternBody(pattern: FootworkPattern, clock: number, out: THREE.Vector3): boolean {
  if (pattern.profile) {
    // M3: per-step push-off / strike-braking speed profile along the pelvis path
    const done = samplePelvisProfile(pattern.profile, clock, sampleP2);
    out.set(sampleP2.x, 0, sampleP2.z);
    return done || clock >= pattern.totalTime;
  }
  const pts: THREE.Vector3[] = [pattern.steps[0].bodyFrom];
  for (const s of pattern.steps) {
    if (!s.bodyTo.equals(pts[pts.length - 1])) pts.push(s.bodyTo);
  }
  const lens: number[] = [];
  let total = 0;
  for (let i = 1; i < pts.length; i++) {
    const l = pts[i].distanceTo(pts[i - 1]);
    lens.push(l);
    total += l;
  }
  const u = THREE.MathUtils.clamp(clock / pattern.totalTime, 0, 1);
  // eased arc-length parameter (zero speed at start and end)
  let target = total * (u * u * (3 - 2 * u));
  for (let i = 0; i < lens.length; i++) {
    if (target <= lens[i] || i === lens.length - 1) {
      out.lerpVectors(pts[i], pts[i + 1], lens[i] > 1e-6 ? Math.min(1, target / lens[i]) : 1);
      return clock >= pattern.totalTime;
    }
    target -= lens[i];
  }
  out.copy(pts[pts.length - 1]);
  return clock >= pattern.totalTime;
}

/**
 * Rear-foot action out of a net lunge from the time available until the next opponent contact.
 * Thresholds: footworkParams().rearFootHopBelow / rearFootDragBelow (0.75 / 1.05 s before calibration).
 */
export function chooseLungeRearFoot(timeAvail: number, gender?: FootworkGender): LungeRearFoot {
  const fp = footworkParams(gender);
  if (timeAvail < fp.rearFootHopBelow) return 'hop'; // no time: quick recovery hop off both feet
  if (timeAvail < fp.rearFootDragBelow) return 'drag'; // rear foot drags in during the stance, recovery starts sooner
  return 'stepin'; // time to spare: rear foot is lifted and stepped in before the push back
}

/** Net lunge: total foot-strike-to-lead-foot-lift stance target (Kuntze 2010 ~0.62 s, Lam 2017 0.69-0.71) */
export const LUNGE_STANCE_TARGET = 0.64;
/** Net recovery: push-off to base target (Kuntze 2010 ~0.87 s) */
export const NET_RECOVERY_TARGET = 0.88;

/** Active net lunge stance target (uses M6 video-calibrated value when M6 is enabled) */
export function getLungeStanceTarget(): number {
  return motionOn('m6') ? M6_TIMING_PARAMS.lungeStanceTarget : LUNGE_STANCE_TARGET;
}

/**
 * Active net recovery target (uses M6 video-calibrated value when M6 is enabled).
 * R1: push-off -> base. N3 (M6_TIMING_PARAMS_N3): push-off -> next split-step landing (match event b4), used as
 * the time from the lead-foot lift to the second recovery step touchdown (split-ready stance).
 */
export function getNetRecoveryTarget(): number {
  return motionOn('m6') ? M6_TIMING_PARAMS.netRecoveryTarget : NET_RECOVERY_TARGET;
}

/** Round-1 push step: lead-foot lift -> first recovery step touchdown (s) */
export const NET_RECOVERY_FIRST_STEP = 0.26;

/** Net recovery first step (lead-foot push-off -> first recovery step touchdown, match event b5), N3 only */
export function getNetRecoveryFirstStep(): number {
  return motionOn('m6') && motionOn('n3') ? M6_TIMING_PARAMS.netRecoveryFirstStep : NET_RECOVERY_FIRST_STEP;
}

/** N3: net recovery follows the match timing (first step b5, split-ready b4); base arrival is limited by MoveLimits */
function n3NetTiming(): boolean {
  return motionOn('m6') && motionOn('n3');
}

/**
 * M3 recovery patterns back to base after a stroke. `kind` comes from the stroke just played
 * ('net' lunge, 'rear' overhead with scissor, 'side' drive / side lunge); the geometry must agree
 * (net -> base is behind, rear -> base is in front), otherwise null (free running takes over).
 */
export function planRecovery(p: {
  kind: 'net' | 'rear' | 'side';
  pos: THREE.Vector3;
  goal: THREE.Vector3;
  fwd: THREE.Vector3;
  right: THREE.Vector3;
  vel: THREE.Vector3;
  limits: MoveLimits;
  /** Seconds until the opponent is expected to hit (Infinity when unknown) */
  timeAvail: number;
  /** Net: seconds already spent in the lunge stance since the heel strike */
  stanceSoFar?: number;
  leftFoot: THREE.Vector3;
  rightFoot: THREE.Vector3;
  /** Character gender (palette 'M' / 'F'): picks the per-gender footwork calibration (M6FootworkParams) */
  gender?: FootworkGender;
}): FootworkPattern | null {
  const d = new THREE.Vector3().subVectors(p.goal, p.pos).setY(0);
  const D = d.length();
  if (D < 0.55) return null;
  const g = d.clone().multiplyScalar(1 / D);
  const df = d.dot(p.fwd);
  const dr = d.dot(p.right);
  // lateral axis of the path, oriented to the racket side
  const perp = new THREE.Vector3(-g.z, 0, g.x);
  if (perp.dot(p.right) < 0) perp.multiplyScalar(-1);
  const at = (frac: number, lat = 0, extra = 0) =>
    new THREE.Vector3().copy(p.pos).addScaledVector(g, frac * D + extra).addScaledVector(perp, lat).setY(0);
  const goal = p.goal.clone().setY(0);
  const stanceL = goal.clone().addScaledVector(p.right, -0.25);
  const stanceR = goal.clone().addScaledVector(p.right, 0.25);
  const need = timeToCover(D, p.limits);

  type Spec = { foot: 'L' | 'R'; kind: FootStepKind; land: THREE.Vector3; start: number; end: number; lift: number };
  const specs: Spec[] = [];
  let zone: FootworkZone;
  let hold = 0;
  let total: number;
  let rearFoot: LungeRearFoot | undefined;
  let leadLiftAt: number | undefined;

  if (p.kind === 'net') {
    if (df > -0.3) return null; // base must be behind the lunge
    zone = 'RECOVER_FROM_NET';
    rearFoot = chooseLungeRearFoot(p.timeAvail, p.gender);
    const stance = Math.max(0, p.stanceSoFar ?? 0);
    // the lead (racket) foot lifts when the stance reaches its target; the pelvis starts pushing
    // back (lead foot still planted) ~0.26 s before that
    const n3 = n3NetTiming();
    const tLead = Math.min(0.5, Math.max(0.2, getLungeStanceTarget() - stance));
    leadLiftAt = tLead;
    // N3: the pelvis starts back only 0.14 s before the lead foot lifts (R1: 0.26 s). With 0.26 s the pelvis
    // pulled away from the planted lead foot so early that the foot re-planted ~0.1 s before the planned
    // push-off (measured stance 0.47 s vs target 0.60 in R1, 0.34 s vs 0.44 s with the N3 target)
    hold = Math.max(0, tLead - (n3 ? 0.14 : 0.26));
    // R1: push-off -> base target, floored by the travel time. N3: the targets are the match step times below
    // (b5 / b4, from the lead-foot lift), so base arrival is only the physical travel time (+8 % + 30 ms)
    const run = n3
      ? need * 1.08 + 0.03
      : Math.max(getNetRecoveryTarget() * THREE.MathUtils.clamp(D / 1.9, 0.75, 1.1), need * 1.08 + 0.03);
    total = hold + run;
    // rear foot: the trailing foot comes in toward the lead foot (drag / step-in) or hops
    const towardLead = new THREE.Vector3().subVectors(p.rightFoot, p.leftFoot).setY(0);
    const tl = towardLead.length();
    if (tl > 1e-3) towardLead.multiplyScalar(1 / tl);
    if (rearFoot === 'drag') {
      specs.push({
        foot: 'L',
        kind: 'drag',
        land: p.leftFoot.clone().addScaledVector(towardLead, Math.min(0.22, tl * 0.25)).setY(0),
        start: 0,
        end: Math.max(0.24, tLead - 0.04),
        lift: 0.008,
      });
    } else if (rearFoot === 'stepin') {
      specs.push({
        foot: 'L',
        kind: 'stepin',
        land: p.leftFoot.clone().addScaledVector(towardLead, Math.min(0.3, tl * 0.33)).setY(0),
        start: Math.max(0, tLead - 0.36),
        end: Math.max(0.14, tLead - 0.1),
        lift: 0.05,
      });
    } else {
      specs.push({
        foot: 'L',
        kind: 'hop',
        land: at(0.12, -0.18, 0.1),
        start: Math.max(0, tLead - 0.06),
        end: tLead + 0.14,
        lift: 0.06,
      });
    }
    // lead foot pushes back and lands behind the pelvis line
    const tR = tLead + (n3 ? getNetRecoveryFirstStep() : NET_RECOVERY_FIRST_STEP);
    specs.push({ foot: 'R', kind: 'push', land: at(0.5, 0.17), start: tLead, end: tR, lift: rearFoot === 'hop' ? 0.08 : 0.06 });
    // two steps back to base
    const rem = Math.max(0.2, total - tR);
    // N3: the second recovery step lands (split-ready) netRecoveryTarget after the lead-foot lift (match b4)
    const tL = n3 ? Math.max(tR + 0.06, tLead + getNetRecoveryTarget()) : tR - 0.05 + rem * 0.55;
    if (n3) {
      // N3: the split-ready step lands on the way back (not at base: it comes ~0.1 s earlier than in R1 and the
      // pelvis is still well short of base), then two settle steps bring both feet into the base stance
      const fL = Math.min(0.85, tL / total + 0.2);
      const tS = tL + Math.max(0.12, (total - tL) * 0.55);
      specs.push({ foot: 'L', kind: 'chasse', land: at(fL, -0.22), start: tR - 0.05, end: tL, lift: 0.06 });
      specs.push({ foot: 'R', kind: 'settle', land: stanceR, start: tL - 0.05, end: tS, lift: 0.05 });
      specs.push({ foot: 'L', kind: 'settle', land: stanceL, start: tS - 0.05, end: Math.max(tS + 0.1, total), lift: 0.04 });
    } else {
      specs.push({ foot: 'L', kind: 'chasse', land: stanceL, start: tR - 0.05, end: tL, lift: 0.06 });
      specs.push({ foot: 'R', kind: 'settle', land: stanceR, start: tL - 0.05, end: Math.max(tL + 0.1, total), lift: 0.05 });
    }
  } else if (p.kind === 'rear') {
    if (df < 0.3) return null; // base must be in front
    zone = 'RECOVER_FROM_REAR';
    // scissor landing absorption; N2: the weight-shift profile already braked the pelvis onto the
    // front foot, so the first step follows the landing directly
    hold = motionOn('n2') ? 0.02 : 0.06;
    total = hold + Math.max(0.78, need * 1.12 + 0.04);
    const run = total - hold;
    const t1 = hold + run * 0.3;
    const t2 = hold + run * 0.52;
    const t3 = hold + run * 0.82;
    // racket foot forward, then the chasse: left closes behind it, right goes forward again
    specs.push({ foot: 'R', kind: 'small', land: at(0.3, 0.18), start: hold, end: t1, lift: 0.07 });
    specs.push({ foot: 'L', kind: 'chasse', land: at(0.48, -0.12), start: t1 - 0.05, end: t2, lift: 0.05 });
    specs.push({ foot: 'R', kind: 'chasse', land: stanceR, start: t2 - 0.04, end: t3, lift: 0.06 });
    specs.push({ foot: 'L', kind: 'settle', land: stanceL, start: t3 - 0.05, end: total, lift: 0.04 });
  } else {
    if (Math.abs(dr) < Math.abs(df) * 0.6) return null; // mostly a lateral return
    zone = 'SIDE_RETURN';
    total = Math.max(0.62, need * 1.12 + 0.04);
    // the wide (racket) foot pushes back in, the other foot chasses toward base, racket foot settles
    const t1 = total * 0.38;
    const t2 = total * 0.72;
    const wideIsRight = p.rightFoot.distanceTo(p.goal) > p.leftFoot.distanceTo(p.goal);
    const a: 'L' | 'R' = wideIsRight ? 'R' : 'L';
    const b: 'L' | 'R' = wideIsRight ? 'L' : 'R';
    const sideSign = (f: 'L' | 'R') => (f === 'R' ? 1 : -1);
    specs.push({ foot: a, kind: 'push', land: at(0.38, 0.2 * sideSign(a)), start: 0, end: t1, lift: 0.06 });
    specs.push({ foot: b, kind: 'chasse', land: b === 'L' ? stanceL : stanceR, start: t1 - 0.05, end: t2, lift: 0.05 });
    specs.push({ foot: a, kind: 'settle', land: a === 'L' ? stanceL : stanceR, start: t2 - 0.05, end: total, lift: 0.04 });
  }

  // Steps hand the pelvis along the straight line to base: waypoints at the step landings
  const steps: PlannedFootStep[] = [];
  let bodyFrom = p.pos.clone().setY(0);
  for (let i = 0; i < specs.length; i++) {
    const s = specs[i];
    const last = i === specs.length - 1;
    const bodyTo = last ? goal.clone() : at(Math.min(0.95, (s.end / total) * 1.0));
    steps.push({
      foot: s.foot,
      kind: s.kind,
      target: s.land,
      start: s.start,
      duration: Math.max(0.1, s.end - s.start),
      lift: s.lift,
      bodyFrom,
      bodyTo,
    });
    bodyFrom = bodyTo;
  }
  const totalTime = Math.max(...steps.map((st) => st.start + st.duration));
  const pattern: FootworkPattern = { zone, steps, goal, totalTime, recovery: true, rearFoot, leadLiftAt, hold };
  attachProfile(pattern, p.limits, { vel: p.vel, hold, feet: { L: p.leftFoot, R: p.rightFoot }, gender: p.gender });
  if (pattern.profile && pattern.profile.limitScale > MAX_LIMIT_SCALE) return null;
  if (p.kind === 'net') {
    const push = pattern.steps.find((st) => st.kind === 'push');
    if (push) pattern.leadLiftAt = push.start;
  }
  return pattern;
}
