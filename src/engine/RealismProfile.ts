import { CharacterPalette, RealismMode, ShotType } from '../types';

/**
 * Stroke launch speeds (m/s) used by the speed-first shot solver.
 *
 * 'sim' follows measured elite data:
 *   - jump smash: men ~98.7 m/s (355 km/h), women ~78.5 m/s (Towler & King 2023)
 *   - drive: 40-55 m/s flat exchanges; drops: slow 20-25 m/s, fast/slice 28-35 m/s
 * 'arcade' (default) keeps the same trajectory *shape* (steep smash, flat drive, falling drop)
 * but scales the fastest strokes down so a keyboard/mouse player can still defend a smash.
 */
export interface StrokeSpeeds {
  smash: number;
  drive: number;
  dropSlow: number;
  dropFast: number;
}

export const STROKE_SPEEDS: Record<RealismMode, Record<CharacterPalette['gender'], StrokeSpeeds>> = {
  sim: {
    M: { smash: 92, drive: 48, dropSlow: 24, dropFast: 32 },
    F: { smash: 75, drive: 42, dropSlow: 22, dropFast: 29 },
  },
  arcade: {
    M: { smash: 72, drive: 40, dropSlow: 23, dropFast: 30 },
    F: { smash: 60, drive: 36, dropSlow: 21, dropFast: 27 },
  },
};

export const DEFAULT_REALISM: RealismMode = 'arcade';

/** Shot types whose launch speed is chosen first (by the player's power) and whose angle is then solved. */
export function isSpeedFirstShot(shotType: ShotType, isUnderhand: boolean): boolean {
  if (shotType === 'smash' || shotType === 'drive') return true;
  return shotType === 'drop' && !isUnderhand;
}

/** Base launch speed for a stroke before quality / stamina / difficulty scaling */
export function getBaseStrokeSpeed(
  mode: RealismMode,
  gender: CharacterPalette['gender'],
  shotType: ShotType,
  dropIsFast: boolean
): number {
  const s = STROKE_SPEEDS[mode][gender];
  if (shotType === 'smash') return s.smash;
  if (shotType === 'drive') return s.drive;
  return dropIsFast ? s.dropFast : s.dropSlow;
}
