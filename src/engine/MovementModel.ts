import type { ProceduralCharacter } from '../characters/ProceduralCharacter';
/**
 * Shared on-court movement model (used by the movement integrator AND by the AI contact planner,
 * so the planner never picks a contact the body cannot actually reach in time).
 */
export interface MoveLimits {
  vmax: number; // m/s
  accel: number; // m/s^2 (speeding up)
  decel: number; // m/s^2 (braking)
}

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

/** Current movement limits for a character (before item 4 these are the legacy near-instant values) */
export function getMoveLimits(actor: ProceduralCharacter): MoveLimits {
  void actor;
  return { vmax: 5.45, accel: 30, decel: 40 };
}
