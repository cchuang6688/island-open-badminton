/**
 * N2 (motion-plan-r2 section 4): hit while moving.
 *
 * Round 1 ran the body to the hitting stance, stopped it there (pelvis 0 m/s from ~-100 ms) and
 * started the recovery at the contact instant. With `motionOn('n2')` the last part of the approach
 * is a time-based pelvis profile anchored to the contact instant instead:
 *
 *   overhead : the body arrives slightly behind the stance and shifts its weight from the rear
 *              (racket-side) foot to the front foot through contact (sin^2 speed pulse, peak just
 *              before contact), stops when the front foot lands, and the recovery starts from that
 *              landing (not from the contact instant)
 *   net lunge: the lead foot strikes heel first ~100 ms before contact while the pelvis is still
 *              moving forward; the pelvis brakes through contact (0.4-0.8 m/s at contact) and stops
 *              at the front-knee flexion peak (~+70 ms), then pushes straight back
 *
 * Times are seconds relative to the stroke's contact (negative = before).
 */

export type ContactMotionKind = 'oh' | 'lunge';

export interface ContactMotionShape {
  kind: ContactMotionKind;
  /** profile start (s, < 0) */
  t0: number;
  /** lunge: lead-foot heel strike (s); overhead: unused (= t0) */
  tHeel: number;
  /** pelvis stopped (s, > 0): overhead front-foot landing / lunge front-knee flexion peak */
  t1: number;
  /** overhead: peak speed (m/s); lunge: speed at the heel strike (m/s) */
  v: number;
}

/** Lunge: heel strike before contact (BWF video b2 = 100 ms) */
export const N2_LUNGE_HEEL = -0.1;
/** Lunge: last approach push before the heel strike */
export const N2_LUNGE_START = -0.25;
/** Lunge: pelvis stops at the front-knee flexion peak (50-100 ms after contact) */
export const N2_LUNGE_STOP = 0.07;
/** Lunge: pelvis speed at the heel strike (brakes linearly to 0 at N2_LUNGE_STOP: ~0.6 m/s at contact) */
export const N2_LUNGE_HEEL_SPEED = 1.5;
/**
 * Lunge, free-running push back (no recovery pattern): earliest start after the heel strike as a
 * share of the lunge stance target (round 1: heel ~-60 ms, push at +160 ms = 0.22 s of 0.603 s)
 */
export const N2_RECOIL_STANCE_FRAC = 0.365;
/** Lunge lead-foot swing (s) of the N2 heel-first lunge step */
export const N2_LUNGE_STEP_TIME = 0.13;
/** Overhead: front foot lands / weight is on the front foot (pelvis stopped) */
export const N2_OH_LAND = 0.1;
/** Overhead: rear -> front foot pelvis travel through contact (m) */
export const N2_OH_SHIFT = 0.2;

/**
 * Overhead arrival lead (s, 0-0.15): how much earlier than the bare 0.15 s weight shift the body
 * arrives behind the stance. High, slow shuttles leave time for a longer shift; flat, fast
 * incoming ones (and contacts near standing reach after a long run) leave none.
 */
export function overheadArrivalLead(contactY: number, incomingSpeed: number): number {
  const high = Math.min(1, Math.max(0, (contactY - 1.8) / 0.6));
  const slow = Math.min(1, Math.max(0, 1 - (incomingSpeed - 4) / 6));
  return 0.15 * (0.35 + 0.65 * high) * slow;
}

export function makeContactMotion(kind: ContactMotionKind, lead = 0.1): ContactMotionShape {
  if (kind === 'lunge') {
    return { kind, t0: N2_LUNGE_START, tHeel: N2_LUNGE_HEEL, t1: N2_LUNGE_STOP, v: N2_LUNGE_HEEL_SPEED };
  }
  const t0 = -(0.15 + Math.min(0.15, Math.max(0, lead)));
  const dur = N2_OH_LAND - t0;
  // sin^2 pulse: travel = v * dur / 2
  return { kind, t0, tHeel: t0, t1: N2_OH_LAND, v: (2 * N2_OH_SHIFT) / dur };
}

/** Pelvis speed of the profile at `tau` (m/s, along the profile direction) */
export function contactMotionSpeed(s: ContactMotionShape, tau: number): number {
  if (tau <= s.t0 || tau >= s.t1) return 0;
  if (s.kind === 'oh') {
    const x = Math.sin((Math.PI * (tau - s.t0)) / (s.t1 - s.t0));
    return s.v * x * x;
  }
  if (tau < s.tHeel) {
    const x = Math.sin((0.5 * Math.PI * (tau - s.t0)) / (s.tHeel - s.t0));
    return s.v * x * x;
  }
  return (s.v * (s.t1 - tau)) / (s.t1 - s.tHeel);
}

/** Pelvis travel of the profile from `tau` to its end (m) */
export function contactMotionRemaining(s: ContactMotionShape, tau: number): number {
  if (tau >= s.t1) return 0;
  const t = Math.max(tau, s.t0);
  if (s.kind === 'oh') {
    const T = s.t1 - s.t0;
    const u = (t - s.t0) / T;
    // integral of v sin^2(pi u) over [u, 1] * T
    const F = (q: number) => q / 2 - Math.sin(2 * Math.PI * q) / (4 * Math.PI);
    return s.v * T * (F(1) - F(u));
  }
  let d = 0;
  if (t < s.tHeel) {
    const T = s.tHeel - s.t0;
    const u = (t - s.t0) / T;
    // integral of v sin^2(pi/2 u) over [u, 1] * T
    const F = (q: number) => q / 2 - Math.sin(Math.PI * q) / (2 * Math.PI);
    d += s.v * T * (F(1) - F(u));
  }
  const th = Math.max(t, s.tHeel);
  const vh = (s.v * (s.t1 - th)) / (s.t1 - s.tHeel);
  d += 0.5 * vh * (s.t1 - th);
  return d;
}

/** Full travel of the profile (m) */
export function contactMotionTravel(s: ContactMotionShape): number {
  return contactMotionRemaining(s, s.t0);
}
