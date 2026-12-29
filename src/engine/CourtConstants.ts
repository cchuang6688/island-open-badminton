import { ServiceBox, TeamSide } from '../types';

/** Official BWF regulation dimensions in meters (court centered at 0,0,0; net on z = 0) */
export const COURT = {
  LENGTH: 13.4,
  HALF_LENGTH: 6.7,
  DOUBLES_WIDTH: 6.1,
  HALF_DOUBLES_WIDTH: 3.05,
  SINGLES_WIDTH: 5.18,
  HALF_SINGLES_WIDTH: 2.59,
  SHORT_SERVICE_Z: 1.98,
  DOUBLES_LONG_SERVICE_Z: 6.7 - 0.76, // 5.94 m from net
  NET_HEIGHT_CENTER: 1.524,
  NET_HEIGHT_POST: 1.55,
  NET_TAPE_HEIGHT: 0.075,
  NET_DEPTH: 0.76,
  LINE_WIDTH: 0.04,
  POST_X: 3.09,
} as const;

/** Compute net top height at a given x coordinate (slight realistic sag toward center) */
export function getNetHeightAtX(x: number): number {
  const ratio = Math.min(Math.abs(x), COURT.HALF_DOUBLES_WIDTH) / COURT.HALF_DOUBLES_WIDTH;
  return COURT.NET_HEIGHT_CENTER + (COURT.NET_HEIGHT_POST - COURT.NET_HEIGHT_CENTER) * ratio * ratio;
}

/** Returns true if a landing point (x, z) is IN on the specified court side */
export function isPointInCourt(x: number, z: number, targetSide: TeamSide, isDoubles: boolean): boolean {
  const halfW = isDoubles ? COURT.HALF_DOUBLES_WIDTH : COURT.HALF_SINGLES_WIDTH;
  const tol = COURT.LINE_WIDTH * 0.5 + 0.03; // line counts as IN + shuttle cork radius
  if (Math.abs(x) > halfW + tol) return false;
  if (targetSide === 'far') {
    return z <= -0.02 && z >= -(COURT.HALF_LENGTH + tol);
  }
  return z >= 0.02 && z <= COURT.HALF_LENGTH + tol;
}

/** Check if a serve landed inside the legal diagonal service box */
export function isServeInBox(
  x: number,
  z: number,
  receiverSide: TeamSide,
  box: ServiceBox,
  isDoubles: boolean
): boolean {
  const halfW = isDoubles ? COURT.HALF_DOUBLES_WIDTH : COURT.HALF_SINGLES_WIDTH;
  const maxZ = isDoubles ? COURT.DOUBLES_LONG_SERVICE_Z : COURT.HALF_LENGTH;
  const tol = 0.05;

  const absZ = Math.abs(z);
  const rightSideSign = receiverSide === 'far' ? -1 : 1;
  // For 'near' player (facing -Z): right service court is x > 0, left is x < 0.
  // For 'far' player (facing +Z): right service court is x < 0, left is x > 0.
  const expectedXSign = box === 'right' ? rightSideSign : -rightSideSign;

  if (receiverSide === 'far' && z >= 0) return false;
  if (receiverSide === 'near' && z <= 0) return false;
  if (absZ < COURT.SHORT_SERVICE_Z - tol || absZ > maxZ + tol) return false;
  if (Math.abs(x) > halfW + tol) return false;

  if (expectedXSign > 0) {
    return x >= -tol;
  }
  return x <= tol;
}

/** Get the standard serving position for a team side & service box */
export function getServePosition(side: TeamSide, box: ServiceBox, isDoubles: boolean): { x: number; z: number } {
  const signZ = side === 'near' ? 1 : -1;
  // Near player right box = +x; Far player right box = -x
  const signX = side === 'near' ? (box === 'right' ? 1 : -1) : box === 'right' ? -1 : 1;
  const x = signX * (isDoubles ? 0.95 : 1.05);
  const z = signZ * (isDoubles ? 2.38 : 2.95);
  return { x, z };
}
