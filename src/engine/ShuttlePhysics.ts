import * as THREE from 'three';
import { simRandom } from './Rng';
import { HitQuality, PredictionSample, RacketFaceContact, ShotType, ShuttlePrediction, TeamSide } from '../types';
import { COURT, getNetHeightAtX } from './CourtConstants';
import { isSpeedFirstShot } from './RealismProfile';

/**
 * Authentic Badminton Shuttlecock Aerodynamics
 * Uses quadratic air drag: a = g - (g / v_T^2) * |v| * v
 * Plus subtle lateral slice-cut drift & tumbling drag from angled racket-face contact.
 */
export const SHUTTLE_GRAVITY = 9.81;
export const SHUTTLE_TERMINAL_V = 6.95; // m/s
export const SHUTTLE_DRAG_K = SHUTTLE_GRAVITY / (SHUTTLE_TERMINAL_V * SHUTTLE_TERMINAL_V);

export interface ShuttleStepResult {
  hitFloor: boolean;
  floorPos?: THREE.Vector3;
  netCollision?: 'over_cord' | 'blocked';
  netContactPos?: THREE.Vector3;
}

export class ShuttlePhysics {
  public pos = new THREE.Vector3(0, 1.2, 3.0);
  public vel = new THREE.Vector3(0, 0, 0);
  public active = false;
  public lastHitterTeam: TeamSide = 'near';
  public lastShotType: ShotType = 'serve';
  public netCordTouched = false;
  public flightTime = 0;
  public sliceSpin = 0; // lateral slice cut (-1..1) from angled racket face
  public isTumbling = false; // tight underhand net tumble spin
  public trail: THREE.Vector3[] = [];
  public prediction: ShuttlePrediction | null = null;

  private readonly maxTrailPoints = 22;

  public resetAt(x: number, y: number, z: number, holderTeam: TeamSide): void {
    this.pos.set(x, y, z);
    this.vel.set(0, 0, 0);
    this.active = false;
    this.lastHitterTeam = holderTeam;
    this.lastShotType = 'serve';
    this.netCordTouched = false;
    this.flightTime = 0;
    this.sliceSpin = 0;
    this.isTumbling = false;
    this.trail.length = 0;
    this.prediction = null;
  }

  public launch(
    origin: THREE.Vector3,
    velocity: THREE.Vector3,
    hitterTeam: TeamSide,
    shotType: ShotType,
    sliceSpin = 0,
    isTumbling = false
  ): void {
    this.pos.copy(origin);
    this.vel.copy(velocity);
    this.active = true;
    this.lastHitterTeam = hitterTeam;
    this.lastShotType = shotType;
    this.netCordTouched = false;
    this.flightTime = 0;
    this.sliceSpin = sliceSpin;
    this.isTumbling = isTumbling;
    this.trail = [origin.clone()];
    this.prediction = this.computePrediction(origin, velocity, hitterTeam, sliceSpin);
  }

  /** Integrate one physics frame using fine substeps for accurate net-cord & slice behavior */
  public step(dt: number): ShuttleStepResult {
    if (!this.active) return { hitFloor: false };

    const substeps = Math.max(2, Math.ceil(dt / 0.004));
    const h = dt / substeps;
    let netCollision: 'over_cord' | 'blocked' | undefined;
    let netContactPos: THREE.Vector3 | undefined;

    for (let i = 0; i < substeps; i++) {
      const prevX = this.pos.x;
      const prevY = this.pos.y;
      const prevZ = this.pos.z;

      // Subtle slice lateral drift decays naturally with flight time (authentic sliced drop / cross-net curve!)
      const sliceAccelX = this.sliceSpin * Math.exp(-this.flightTime * 2.2) * 1.45;
      // Extra drag on sliced / tumbling net shots makes them die steeply right behind the net
      const dragK = SHUTTLE_DRAG_K * (1 + Math.abs(this.sliceSpin) * 0.12 + (this.isTumbling ? 0.14 : 0));

      const speed = this.vel.length();
      const ax1 = -dragK * speed * this.vel.x + sliceAccelX;
      const ay1 = -SHUTTLE_GRAVITY - dragK * speed * this.vel.y;
      const az1 = -dragK * speed * this.vel.z;

      const mvx = this.vel.x + ax1 * h * 0.5;
      const mvy = this.vel.y + ay1 * h * 0.5;
      const mvz = this.vel.z + az1 * h * 0.5;
      const mSpeed = Math.hypot(mvx, mvy, mvz);

      const ax2 = -dragK * mSpeed * mvx + sliceAccelX;
      const ay2 = -SHUTTLE_GRAVITY - dragK * mSpeed * mvy;
      const az2 = -dragK * mSpeed * mvz;

      this.vel.x += ax2 * h;
      this.vel.y += ay2 * h;
      this.vel.z += az2 * h;

      this.pos.x += mvx * h;
      this.pos.y += mvy * h;
      this.pos.z += mvz * h;
      this.flightTime += h;

      // Net plane crossing check (z = 0)
      if ((prevZ > 0 && this.pos.z <= 0) || (prevZ < 0 && this.pos.z >= 0)) {
        const denom = prevZ - this.pos.z;
        const t = Math.abs(denom) > 1e-6 ? prevZ / denom : 0.5;
        const crossX = prevX + (this.pos.x - prevX) * t;
        const crossY = prevY + (this.pos.y - prevY) * t;

        if (Math.abs(crossX) <= COURT.POST_X + 0.04) {
          const netTop = getNetHeightAtX(crossX);
          const cordBottom = netTop - 0.075;
          const cordTop = netTop + 0.048;

          if (crossY < cordBottom) {
            this.pos.set(crossX, Math.max(0.08, crossY), prevZ >= 0 ? 0.04 : -0.04);
            this.vel.set(this.vel.x * 0.15, -0.8, -this.vel.z * 0.12);
            netCollision = 'blocked';
            netContactPos = new THREE.Vector3(crossX, crossY, 0);
            this.prediction = this.computePrediction(this.pos, this.vel, this.lastHitterTeam, 0, this.flightTime);
          } else if (crossY <= cordTop) {
            const forwardSpeed = Math.abs(this.vel.z);
            const clearsTape =
              crossY >= netTop - 0.032 || (crossY >= netTop - 0.055 && forwardSpeed > 11);
            if (clearsTape) {
              this.netCordTouched = true;
              this.isTumbling = true;
              const zDir = this.vel.z >= 0 ? 1 : -1;
              this.pos.set(crossX, netTop + 0.05, zDir * 0.05);
              this.vel.set(
                this.vel.x * 0.42,
                Math.max(0.55, Math.min(2.1, this.vel.y * 0.35 + 1.15)),
                zDir * Math.max(2.6, Math.min(6.2, forwardSpeed * 0.36))
              );
              netCollision = 'over_cord';
              netContactPos = new THREE.Vector3(crossX, netTop, 0);
              this.prediction = this.computePrediction(this.pos, this.vel, this.lastHitterTeam, 0, this.flightTime);
            } else {
              this.pos.set(crossX, crossY, prevZ >= 0 ? 0.04 : -0.04);
              this.vel.set(this.vel.x * 0.12, 0.3, -this.vel.z * 0.16);
              netCollision = 'blocked';
              netContactPos = new THREE.Vector3(crossX, netTop, 0);
              this.prediction = this.computePrediction(this.pos, this.vel, this.lastHitterTeam, 0, this.flightTime);
            }
          }
        }
      }

      // Floor contact check
      if (this.pos.y <= 0.03) {
        const floorPos = new THREE.Vector3(this.pos.x, 0.03, this.pos.z);
        this.pos.copy(floorPos);
        this.vel.set(0, 0, 0);
        this.active = false;
        return { hitFloor: true, floorPos, netCollision, netContactPos };
      }
    }

    this.trail.push(this.pos.clone());
    if (this.trail.length > this.maxTrailPoints) {
      this.trail.shift();
    }

    return { hitFloor: false, netCollision, netContactPos };
  }

  /** Forward-simulate trajectory to predict landing spot and ideal intercept point */
  public computePrediction(
    origin: THREE.Vector3,
    velocity: THREE.Vector3,
    hitterTeam: TeamSide,
    sliceSpin = 0,
    t0 = 0
  ): ShuttlePrediction {
    let x = origin.x;
    let y = origin.y;
    let z = origin.z;
    let vx = velocity.x;
    let vy = velocity.y;
    let vz = velocity.z;

    // Midpoint integration at 6 ms (matches the live 4 ms midpoint integrator closely even for 90+ m/s smashes)
    const dt = 0.006;
    let t = 0;
    let netCrossX = 0;
    let netCrossY = 99;
    let crossedNet = false;
    let willHitNet = false;
    let peakY = y;
    const interceptPoint = new THREE.Vector3(x, y, z);
    let interceptTime = 0.4;
    let foundIntercept = false;

    const targetSideSign = hitterTeam === 'near' ? -1 : 1;
    const dragK = SHUTTLE_DRAG_K * (1 + Math.abs(sliceSpin) * 0.12);
    const samples: PredictionSample[] = [
      { t: t0, x, y, z, vy, hSpeed: Math.hypot(vx, vz) },
    ];

    for (let step = 0; step < 720; step++) {
      const prevZ = z;
      const prevY = y;
      const prevX = x;

      const s = Math.hypot(vx, vy, vz);
      const sliceAccelX = sliceSpin * Math.exp(-t * 2.2) * 1.45;
      const ax1 = -dragK * s * vx + sliceAccelX;
      const ay1 = -SHUTTLE_GRAVITY - dragK * s * vy;
      const az1 = -dragK * s * vz;
      const mvx = vx + ax1 * dt * 0.5;
      const mvy = vy + ay1 * dt * 0.5;
      const mvz = vz + az1 * dt * 0.5;
      const ms = Math.hypot(mvx, mvy, mvz);
      vx += (-dragK * ms * mvx + sliceAccelX) * dt;
      vy += (-SHUTTLE_GRAVITY - dragK * ms * mvy) * dt;
      vz += (-dragK * ms * mvz) * dt;
      x += mvx * dt;
      y += mvy * dt;
      z += mvz * dt;
      t += dt;

      if (y > peakY) peakY = y;
      if (step % 4 === 3 && y > 0.03) {
        samples.push({ t: t0 + t, x, y, z, vy, hSpeed: Math.hypot(vx, vz) });
      }

      if (!crossedNet && ((prevZ > 0 && z <= 0) || (prevZ < 0 && z >= 0))) {
        crossedNet = true;
        const frac = Math.abs(prevZ - z) > 1e-6 ? prevZ / (prevZ - z) : 0.5;
        netCrossX = prevX + (x - prevX) * frac;
        netCrossY = prevY + (y - prevY) * frac;
        if (Math.abs(netCrossX) <= COURT.POST_X && netCrossY < getNetHeightAtX(netCrossX) - 0.03) {
          willHitNet = true;
        }
      }

      // Good intercept point on opponent side as shuttle descends through hittable height
      // In front court (< 2.9m from net), players intercept lower (underhand zone ~0.75-1.45m)!
      // Rear court overheads are met high (~standing reach); fast flat shots (smash/drive) are met where
      // the defender stands in mid court, not right behind the tape.
      const interceptCeiling = Math.abs(z) < 2.9 ? 1.50 : 2.45;
      const isFastFlat = Math.hypot(vx, vz) > 14;
      if (
        !foundIntercept &&
        z * targetSideSign > (isFastFlat ? 2.2 : 0.35) &&
        vy < 0 &&
        y <= interceptCeiling &&
        y >= 0.45
      ) {
        interceptPoint.set(x, y, z);
        interceptTime = t;
        foundIntercept = true;
      }

      if (y <= 0.03) {
        const frac = Math.abs(prevY - y) > 1e-6 ? (prevY - 0.03) / (prevY - y) : 1;
        x = prevX + (x - prevX) * frac;
        z = prevZ + (z - prevZ) * frac;
        t = t - dt + dt * frac;
        break;
      }
    }

    if (!foundIntercept) {
      interceptPoint.set(x, Math.abs(z) < 2.9 ? 0.92 : 1.25, z);
      interceptTime = Math.max(0.15, t - 0.12);
    }
    // Express times on the shuttle's flight clock (matters for re-predictions after a net cord)
    interceptTime += t0;
    t += t0;

    return {
      samples,
      t0,
      landX: x,
      landZ: z,
      timeToLand: t,
      netCrossX,
      netCrossY,
      willHitNet,
      interceptPoint,
      interceptTime,
      peakY,
    };
  }
}

/**
 * Deterministic aerodynamic ballistic solver coupled with Racket-Face Contact Biomechanics:
 * - Front-court strokes (|origin.z| < 2.95 & origin.y < 1.85) are naturally underhand (仰拍托球/挑球/勾對角).
 * - Early contact in front of body allows steeper closed-face angles (壓拍); late contact behind body forces an open upward face!
 * - Outgoing velocity direction directly derives the physical RacketFaceContact normal, pitch, yaw, and slice spin.
 */
export function solveShotWithRacketFace(params: {
  origin: THREE.Vector3;
  actorPos: THREE.Vector3;
  hitterTeam: TeamSide;
  targetX: number;
  targetZ: number;
  shotType: ShotType;
  quality: HitQuality;
  powerScale: number;
  allowRiskyNetCord?: boolean;
  /**
   * Speed-first strokes (smash / drive / overhead drop): the launch speed set by the player's power.
   * The solver then searches the launch ANGLE (steepest that clears the net) instead of tuning speed.
   */
  launchSpeed?: number;
  /** Half court width used to keep speed-first strokes inside the sidelines */
  courtHalfWidth?: number;
}): { velocity: THREE.Vector3; faceContact: RacketFaceContact } {
  const { origin, actorPos, hitterTeam, targetX, targetZ, shotType, quality, powerScale } = params;

  const isFrontCourt = Math.abs(origin.z) <= 2.98;
  // Front court is predominantly underhand unless contacting high above the net tape (>= 1.85 m) for a net kill!
  const isUnderhand =
    shotType === 'serve' ||
    shotType === 'net' ||
    shotType === 'lift' ||
    (isFrontCourt && origin.y < 1.85) ||
    origin.y < 1.28;

  // Contact timing offset relative to player's body along court depth:
  // positive = early contact in front of body (toward net -> allows steeper closed face!)
  // negative = late contact behind body (forces open upward racket face!)
  const netDirZ = hitterTeam === 'near' ? -1 : 1;
  const contactAhead = (origin.z - actorPos.z) * netDirZ; // meters ahead of torso
  const timingPitchBiasDeg = THREE.MathUtils.clamp(-contactAhead * 7.5, -5.5, 9.5);

  const dx = targetX - origin.x;
  const dz = targetZ - origin.z;
  const horizDist = Math.max(0.4, Math.hypot(dx, dz));
  const dirX = dx / horizDist;
  const dirZ = dz / horizDist;

  // Horizontal launch angle relative to straight-ahead net normal
  const forwardComp = Math.max(0.25, dz * netDirZ);
  const lateralSign = hitterTeam === 'near' ? 1 : -1; // right sideline = +
  const rawYawRad = Math.atan2(dx * lateralSign, forwardComp);
  const yawDeg = Math.round(THREE.MathUtils.radToDeg(rawYawRad));

  // Cross-court angled racket face generates subtle authentic slice/cut spin on drops & net hairpins
  const isCrossSlice = (shotType === 'drop' || shotType === 'net') && Math.abs(yawDeg) > 15;
  const sliceFactor = isCrossSlice
    ? THREE.MathUtils.clamp((dx / Math.max(1, horizDist)) * 0.9, -0.75, 0.75)
    : 0;

  // Choose base launch elevation angle matching exact Threads video rhythm:
  // Clear ~1.48–1.55s (peak ~5.0m), Lift ~1.37–1.48s (peak ~4.2m), Drop/Net ~0.6s, Drive/Smash ~0.25–0.45s!
  let angleDeg = 28;
  switch (shotType) {
    case 'clear':
      angleDeg = isUnderhand ? 38 : origin.y > 1.8 ? 30 : 34;
      break;
    case 'lift':
      angleDeg = isFrontCourt ? 46 : 43;
      break;
    case 'serve':
      angleDeg = horizDist > 4.2 ? 40 : 24;
      break;
    case 'drop':
      angleDeg = isUnderhand ? 28 : origin.y > 2.0 ? 5.5 : origin.y > 1.6 ? 12.5 : 24;
      break;
    case 'smash': {
      const netDist = Math.max(0.8, Math.abs(origin.z));
      const minClearAngle =
        Math.atan2(COURT.NET_HEIGHT_CENTER + 0.13 - origin.y, netDist) * (180 / Math.PI);
      const desired = origin.y > 2.35 ? -12.0 : origin.y > 2.0 ? -6.5 : 0.5;
      angleDeg = Math.max(desired + timingPitchBiasDeg * 0.45, minClearAngle + 0.9);
      break;
    }
    case 'drive': {
      const netDist = Math.max(0.8, Math.abs(origin.z));
      const minClearAngle =
        Math.atan2(COURT.NET_HEIGHT_CENTER + 0.14 - origin.y, netDist) * (180 / Math.PI);
      angleDeg = Math.max(2.5, Math.min(14.5, minClearAngle + 2.2 + timingPitchBiasDeg * 0.25));
      break;
    }
    case 'net': {
      const netDist = Math.max(0.38, Math.abs(origin.z));
      const neededUp =
        Math.atan2(COURT.NET_HEIGHT_CENTER + 0.20 - origin.y, netDist) * (180 / Math.PI);
      angleDeg = Math.max(26, Math.min(58, neededUp + 10));
      break;
    }
  }

  // Late / stretched contact opens the racket face slightly upward
  if (quality === 'stretch') angleDeg += 4.2;
  if (quality === 'late') angleDeg += 6.2;
  if (shotType !== 'smash' && shotType !== 'net') {
    angleDeg += timingPitchBiasDeg * 0.35;
  }

  const dragK = SHUTTLE_DRAG_K * (1 + Math.abs(sliceFactor) * 0.12);

  const simDistanceForSpeed = (speed: number, elevDeg: number): { dist: number; netY: number } => {
    const rad = (elevDeg * Math.PI) / 180;
    let r = 0;
    let y = origin.y;
    let vr = speed * Math.cos(rad);
    let vy = speed * Math.sin(rad);
    let netY = 99;
    const netR = Math.abs(origin.z) / Math.max(0.15, Math.abs(dirZ));
    const dt = 0.01;

    for (let i = 0; i < 360; i++) {
      const prevR = r;
      const prevY = y;
      const sp = Math.hypot(vr, vy);
      vr += -dragK * sp * vr * dt;
      vy += (-SHUTTLE_GRAVITY - dragK * sp * vy) * dt;
      r += vr * dt;
      y += vy * dt;

      if (prevR < netR && r >= netR) {
        const frac = (netR - prevR) / Math.max(1e-6, r - prevR);
        netY = prevY + (y - prevY) * frac;
      }
      if (y <= 0.03) break;
    }
    return { dist: r, netY };
  };

  const targetNetClearance =
    shotType === 'net'
      ? COURT.NET_HEIGHT_CENTER + 0.045
      : shotType === 'drop'
        ? COURT.NET_HEIGHT_CENTER + 0.085
        : COURT.NET_HEIGHT_CENTER + 0.14;

  let bestSpeed = 20;
  let chosenAngle = angleDeg;

  const speedFirst =
    params.launchSpeed !== undefined && isSpeedFirstShot(shotType, isUnderhand)
      ? solveSpeedFirst({
          origin,
          dirX,
          dirZ,
          horizDist,
          dragK,
          v0: params.launchSpeed,
          shotType,
          timingPitchBiasDeg,
          quality,
          courtHalfWidth: params.courtHalfWidth ?? COURT.HALF_DOUBLES_WIDTH,
          riskyNet:
            Boolean(params.allowRiskyNetCord) && shotType === 'drop' && simRandom() < 0.085,
        })
      : null;

  for (let attempt = 0; attempt < 4 && !speedFirst; attempt++) {
    let lo = 4.0;
    let hi = shotType === 'smash' ? 68.0 * powerScale : 54.0 * powerScale;
    let netYAtMid = 0;

    for (let iter = 0; iter < 16; iter++) {
      const mid = (lo + hi) * 0.5;
      const res = simDistanceForSpeed(mid, chosenAngle);
      netYAtMid = res.netY;
      if (res.dist < horizDist) lo = mid;
      else hi = mid;
    }
    bestSpeed = (lo + hi) * 0.5;

    if (netYAtMid >= targetNetClearance || (shotType === 'smash' && chosenAngle > 8)) {
      break;
    }
    chosenAngle += 4.5;
  }

  if (speedFirst) {
    bestSpeed = speedFirst.speed;
    chosenAngle = speedFirst.elevDeg;
  } else {
    if (params.allowRiskyNetCord && (shotType === 'net' || shotType === 'drop') && simRandom() < 0.085) {
      chosenAngle -= 2.3;
    }
    if (quality === 'perfect' && shotType === 'smash') {
      bestSpeed *= 1.04;
    }
  }

  const rad = (chosenAngle * Math.PI) / 180;
  const vr = bestSpeed * Math.cos(rad);
  const vy = bestSpeed * Math.sin(rad);
  const velocity = new THREE.Vector3(dirX * vr, vy, dirZ * vr);

  // Derive exact physical racket-face normal aligned with launch trajectory + slice tilt
  const faceNormal = velocity.clone().normalize();
  const pitchDeg = Math.round(chosenAngle);
  const faceWord =
    pitchDeg <= -3 ? '壓拍' : pitchDeg < 16 ? '立拍' : isUnderhand ? '下手仰拍' : '仰拍';
  const sideWord =
    Math.abs(yawDeg) <= 9 ? '直線' : yawDeg > 0 ? `右斜 ${Math.abs(yawDeg)}°` : `左斜 ${Math.abs(yawDeg)}°`;
  const signStr = pitchDeg > 0 ? `+${pitchDeg}°` : `${pitchDeg}°`;

  const faceContact: RacketFaceContact = {
    pitchDeg,
    yawDeg,
    isUnderhand,
    sliceFactor,
    faceNormal,
    angleBadge: `${faceWord} ${signStr} · ${sideWord}`,
  };

  return { velocity, faceContact };
}

/** 2D (range, height) flight with the same quadratic drag & midpoint integrator as the live shuttle */
function simFlight2D(
  speed: number,
  elevDeg: number,
  y0: number,
  netR: number,
  dragK: number
): { land: number; netY: number; time: number } {
  const rad = (elevDeg * Math.PI) / 180;
  let r = 0;
  let y = y0;
  let vr = speed * Math.cos(rad);
  let vy = speed * Math.sin(rad);
  let netY = -99; // stays -99 if the shuttle lands before reaching the net
  let t = 0;
  const dt = 0.004;
  for (let i = 0; i < 1500; i++) {
    const prevR = r;
    const prevY = y;
    const sp = Math.hypot(vr, vy);
    const mvr = vr + -dragK * sp * vr * dt * 0.5;
    const mvy = vy + (-SHUTTLE_GRAVITY - dragK * sp * vy) * dt * 0.5;
    const ms = Math.hypot(mvr, mvy);
    vr += -dragK * ms * mvr * dt;
    vy += (-SHUTTLE_GRAVITY - dragK * ms * mvy) * dt;
    r += mvr * dt;
    y += mvy * dt;
    t += dt;
    if (prevR < netR && r >= netR) {
      netY = prevY + (y - prevY) * ((netR - prevR) / Math.max(1e-6, r - prevR));
    }
    if (y <= 0.03) {
      const frac = (prevY - 0.03) / Math.max(1e-6, prevY - y);
      r = prevR + (r - prevR) * frac;
      t = t - dt + dt * frac;
      break;
    }
  }
  return { land: r, netY, time: t };
}

/** Elevation search window (deg) and net margin (m above tape) for each speed-first stroke */
const SPEED_FIRST_WINDOWS: Partial<Record<ShotType, { min: number; max: number; margin: number }>> = {
  // margins sit above the live net-cord band (tape top + 0.048 m) so a legal solve never clips the cord
  smash: { min: -40, max: 6, margin: 0.075 },
  drive: { min: -10, max: 16, margin: 0.09 },
  drop: { min: -16, max: 10, margin: 0.1 },
};

/**
 * Speed-first ballistic solve: keep the stroke's launch speed (player power) and find the launch angle.
 * - Smash: steepest angle that still clears the tape; aims at the target only if the target is deeper
 *   than that steepest landing (a faster smash naturally lands shorter / steeper thanks to drag).
 * - Drive / drop: angle that lands on the target, as flat/steep as the speed allows.
 * Speed only drops (in 6% steps) when even the steepest legal angle would land out / too deep.
 */
function solveSpeedFirst(p: {
  origin: THREE.Vector3;
  dirX: number;
  dirZ: number;
  horizDist: number;
  dragK: number;
  v0: number;
  shotType: ShotType;
  timingPitchBiasDeg: number;
  quality: HitQuality;
  courtHalfWidth: number;
  riskyNet: boolean;
}): { speed: number; elevDeg: number } | null {
  const win = SPEED_FIRST_WINDOWS[p.shotType];
  if (!win) return null;

  // Late / stretched contact behind the body cannot be hit as steeply or as hard
  const qualitySpeed = p.quality === 'perfect' ? 1.0 : p.quality === 'good' ? 0.95 : p.quality === 'stretch' ? 0.86 : 0.8;
  const qualityLift = p.quality === 'late' ? 6 : p.quality === 'stretch' ? 3.5 : 0;
  const elevMin = win.min + Math.max(0, p.timingPitchBiasDeg) * 1.2 + qualityLift;
  const elevMax = win.max + qualityLift;
  const netR = Math.abs(p.origin.z) / Math.max(0.15, Math.abs(p.dirZ));
  const netCrossX = p.origin.x + p.dirX * netR;
  // A risky drop skims the tape (may roll over the cord or be blocked)
  const netTop = getNetHeightAtX(netCrossX) + (p.riskyNet ? 0.01 : win.margin);
  // Longest legal landing along this direction (baseline or sideline, small safety margin)
  const toBase = (COURT.HALF_LENGTH - 0.14 + Math.abs(p.origin.z)) / Math.max(0.15, Math.abs(p.dirZ));
  const toSide =
    Math.abs(p.dirX) > 1e-3
      ? (p.courtHalfWidth - 0.06 - Math.sign(p.dirX) * p.origin.x) / Math.abs(p.dirX)
      : 99;
  const courtLimit = Math.max(0.5, Math.min(toBase, toSide));
  // Drops must die near the target; smashes/drives may land deeper than aimed but must stay in.
  const maxLand = p.shotType === 'drop' ? Math.min(courtLimit, p.horizDist + 0.9) : courtLimit;

  for (let k = 0; k < 9; k++) {
    const v = p.v0 * qualitySpeed * (1 - 0.06 * k);
    const atMax = simFlight2D(v, elevMax, p.origin.y, netR, p.dragK);
    if (atMax.netY < netTop) continue; // cannot even clear at the highest allowed angle

    let eSteep = elevMin;
    if (simFlight2D(v, elevMin, p.origin.y, netR, p.dragK).netY < netTop) {
      let lo = elevMin;
      let hi = elevMax;
      for (let i = 0; i < 14; i++) {
        const mid = (lo + hi) * 0.5;
        if (simFlight2D(v, mid, p.origin.y, netR, p.dragK).netY >= netTop) hi = mid;
        else lo = mid;
      }
      eSteep = hi;
    }
    const lMin = simFlight2D(v, eSteep, p.origin.y, netR, p.dragK).land;
    if (lMin > maxLand) continue;
    if (p.horizDist <= lMin) return { speed: v, elevDeg: eSteep };
    if (atMax.land <= p.horizDist) return { speed: v, elevDeg: elevMax };

    let lo = eSteep;
    let hi = elevMax;
    for (let i = 0; i < 14; i++) {
      const mid = (lo + hi) * 0.5;
      if (simFlight2D(v, mid, p.origin.y, netR, p.dragK).land < p.horizDist) lo = mid;
      else hi = mid;
    }
    return { speed: v, elevDeg: (lo + hi) * 0.5 };
  }
  return null;
}
