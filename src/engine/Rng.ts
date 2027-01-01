/**
 * Simulation random numbers (online play Phase 0).
 *
 * Everything that changes the outcome of a rally (AI decisions, serve targets, net-cord rolls, Black Flash,
 * keyboard aim scatter) draws from simRandom(). Cosmetic randomness (camera shake, particles, venue, audio)
 * keeps using Math.random(), so rendering frames can no longer change a match.
 *
 * Unseeded (default) simRandom() is Math.random(), so single-player play and the headless runner's
 * Math.random seeding behave exactly as before. setSimSeed(n) (URL ?simseed=n, or the online host) switches
 * to a private mulberry32 stream: the same seed then gives the same match whatever the renderer does.
 */
let state = 0;
let seeded = false;

function mulberry32(): number {
  state = (state + 0x6d2b79f5) | 0;
  let t = Math.imul(state ^ (state >>> 15), 1 | state);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

/** Seed the simulation stream; null / undefined goes back to Math.random() */
export function setSimSeed(seed: number | null | undefined): void {
  if (seed === null || seed === undefined || !Number.isFinite(seed)) {
    seeded = false;
    return;
  }
  state = Math.floor(seed) >>> 0 || 1;
  seeded = true;
}

export function isSimSeeded(): boolean {
  return seeded;
}

/** Uniform [0, 1) from the simulation stream */
export function simRandom(): number {
  return seeded ? mulberry32() : Math.random();
}
