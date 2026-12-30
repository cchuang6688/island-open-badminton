import type { ProceduralCharacter } from '../characters/ProceduralCharacter';
import { RealismMode } from '../types';
import { footworkParams } from '../characters/M6FootworkParams';

/**
 * Shared on-court movement model (used by the movement integrator AND by the AI contact planner,
 * so the planner never picks a contact the body cannot actually reach in time).
 *
 * Elite singles players move at ~3.5 m/s in fast court movement (Cui 2022) and need ~0.3-0.4 s to
 * get from rest to that speed; braking (heel-first plant / lunge) is harder than speeding up.
 * 'arcade' keeps a slightly faster ceiling so a keyboard player can still cover the court.
 */
export interface MoveLimits {
  vmax: number; // m/s
  accel: number; // m/s^2 (speeding up)
  decel: number; // m/s^2 (braking)
}

/**
 * Hard-coded ceilings. The 'sim' row is what M6 footwork calibration starts from: getMoveLimits() reads
 * footworkParams(gender).move instead (identical until video rows are added; ?motion=-m6 -> this row).
 */
export const MOVE_PROFILE: Record<RealismMode, MoveLimits> = {
  sim: { vmax: 3.8, accel: 10, decel: 15 },
  arcade: { vmax: 4.5, accel: 12, decel: 17 },
};

/** Lunge push-back recovery: ~2.3 m/s for ~0.35 s, then the recovery steps (Kuntze 2010: ~0.87 s back) */
export const LUNGE_RECOIL_SPEED = 2.3;
export const LUNGE_RECOIL_TIME = 0.36;

/** Time to cover distance d from rest and arrive (roughly) stopped, under the given limits */
export function timeToCover(d: number, lim: MoveLimits): number {
  if (d <= 0) return 0;
  // accelerate to vmax, cruise, brake to 0
  const dAcc = (lim.vmax * lim.vmax) / (2 * lim.accel);
  const dDec = (lim.vmax * lim.vmax) / (2 * lim.decel);
  if (d >= dAcc + dDec) {
    return lim.vmax / lim.accel + lim.vmax / lim.decel + (d - dAcc - dDec) / lim.vmax;
  }
  // triangular profile: peak speed vp with vp^2/(2a) + vp^2/(2b) = d
  const vp = Math.sqrt((2 * d * lim.accel * lim.decel) / (lim.accel + lim.decel));
  return vp / lim.accel + vp / lim.decel;
}

/**
 * Movement limits for a character right now: profile x discipline/skill scale x stamina.
 * A well-timed split step does not raise top speed; it sharpens the first step (acceleration).
 */
export function getMoveLimits(actor: ProceduralCharacter, mode: RealismMode, scale = 1): MoveLimits {
  const base = mode === 'sim' ? footworkParams(actor.palette.gender).move : MOVE_PROFILE[mode];
  const stamina = actor.getSpeedMultiplier();
  const firstStep = actor.splitStepBoostTimer > 0 ? 1.35 : 1.0;
  return {
    vmax: base.vmax * scale * stamina,
    accel: base.accel * Math.sqrt(scale) * firstStep * (0.85 + 0.15 * stamina),
    decel: base.decel * Math.sqrt(scale),
  };
}

/**
 * Integrate horizontal velocity toward a desired velocity with bounded acceleration / braking.
 * Speeding up is limited by `accel`; any component that reduces speed or turns is limited by `decel`.
 */
export function stepVelocity(
  vel: { x: number; z: number },
  desiredX: number,
  desiredZ: number,
  lim: MoveLimits,
  dt: number
): void {
  let dvx = desiredX - vel.x;
  let dvz = desiredZ - vel.z;
  const dv = Math.hypot(dvx, dvz);
  if (dv < 1e-6) return;
  const speed = Math.hypot(vel.x, vel.z);
  const desiredSpeed = Math.hypot(desiredX, desiredZ);
  const turning = speed > 0.2 && (vel.x * desiredX + vel.z * desiredZ) / Math.max(1e-6, speed * Math.max(0.2, desiredSpeed)) < 0.7;
  const a = desiredSpeed < speed - 0.05 || turning ? lim.decel : lim.accel;
  const maxDv = a * dt;
  if (dv > maxDv) {
    dvx *= maxDv / dv;
    dvz *= maxDv / dv;
  }
  vel.x += dvx;
  vel.z += dvz;
}

/** Desired approach speed toward a target that still lets the body brake to a stop on it */
export function approachSpeed(dist: number, lim: MoveLimits): number {
  return Math.min(lim.vmax, Math.sqrt(2 * lim.decel * 0.85 * Math.max(0, dist)));
}
