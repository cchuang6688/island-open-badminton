import * as THREE from 'three';
import { Difficulty, HitQuality, ShotType, TeamSide } from '../types';
import { COURT } from '../engine/CourtConstants';
import { ShuttlePhysics } from '../engine/ShuttlePhysics';
import { ProceduralCharacter } from '../characters/ProceduralCharacter';
import { MoveLimits, timeToCover } from '../engine/MovementModel';
import { motionOn } from '../characters/MotionConfig';
import {
  ContactMotionKind,
  contactMotionTravel,
  makeContactMotion,
  overheadArrivalLead,
} from '../characters/ContactMotion';

/** A stroke the AI commits to ahead of contact (the swing starts `lead` seconds before contactT) */
export interface PlannedStroke {
  contactT: number; // on the shuttle flight clock
  contactPos: THREE.Vector3;
  shotType: ShotType;
  aimX: number;
  aimZ: number;
  isJumpSmash: boolean;
  isUnderhand: boolean;
  isBackhand: boolean;
}

interface ContactPlan {
  seq: number;
  t: number;
  point: THREE.Vector3;
  committed: boolean;
  shot: Omit<PlannedStroke, 'contactT' | 'contactPos'> | null;
  /** Height cap for re-planning (a standing clear/drop cannot be hit at jump height) */
  maxY: number;
}

export interface AIDecision {
  moveTargetX: number;
  moveTargetZ: number;
  /** Set once, when the AI commits to a contact-timed stroke */
  beginStroke?: PlannedStroke;
  /** Planned contact (flight clock) and position, when the AI has a contact plan */
  contactT?: number;
  contactPos?: THREE.Vector3;
  wantsShot: boolean;
  shotType: ShotType;
  aimX: number;
  aimZ: number;
  isJumpSmash: boolean;
  wantsDive: boolean;
  /**
   * N2: contact-anchored pelvis profile for the last part of the approach. The move target is then
   * the profile START (stance minus the profile travel); the body ends at (stopX, stopZ).
   */
  n2?: { kind: ContactMotionKind; lead: number; dirX: number; dirZ: number; stopX: number; stopZ: number };
}

interface DifficultyProfile {
  speedMult: number;
  reactionDelay: number;
  aimError: number;
  smashChance: number;
  /** Round-1 path (`?motion=-n1`): scaled by 0.42 and rolled EVERY frame the dive window is open */
  diveChance: number;
  /** N1: chance of a diving save, rolled ONCE per incoming shuttle, only when a normal step / lunge cannot reach it */
  diveChancePerBall: number;
  tacticalSmartness: number; // 0..1
}

const DIFFICULTY_PROFILES: Record<Difficulty, DifficultyProfile> = {
  rookie: {
    speedMult: 0.82,
    reactionDelay: 0.17,
    aimError: 0.55,
    smashChance: 0.22,
    diveChance: 0.18,
    diveChancePerBall: 0.03,
    tacticalSmartness: 0.4,
  },
  club: {
    speedMult: 0.95,
    reactionDelay: 0.09,
    aimError: 0.26,
    smashChance: 0.52,
    diveChance: 0.45,
    diveChancePerBall: 0.05,
    tacticalSmartness: 0.74,
  },
  open: {
    speedMult: 1.04,
    reactionDelay: 0.05,
    aimError: 0.11,
    smashChance: 0.74,
    diveChance: 0.72,
    diveChancePerBall: 0.08,
    tacticalSmartness: 0.95,
  },
};

/**
 * N1: racket reach of a stretched defensive lunge for a low shuttle (body-height defence / lifts).
 * Used by the contact planner only when no sample is reachable with the normal reach, so the save the
 * per-frame dive used to make is now a contact-timed stretch lunge; a dive is rolled only beyond this.
 */
const N1_STRETCH_REACH = 1.45;
const N1_STRETCH_MAX_Y = 1.55;

/**
 * Tactical Singles & Doubles AI Controller.
 * Supports opponent teams AND seamless doubles partner coordination
 * (front-back attacking formation vs side-by-side defensive formation + anti-steal handover).
 */
export class BadmintonAI {
  private reactionTimers = new Map<string, number>();
  private lastShotSeq = -1;
  private rallyShotCount = 0;
  private netStreak = 0;
  private driveStreak = 0;
  private plans = new Map<string, ContactPlan>();
  /** N1: per-actor dive roll for the current incoming shuttle (keyed on the shot sequence = one flight) */
  private diveRolls = new Map<string, { seq: number; dive: boolean }>();

  /** Forget an actor's contact plan (e.g. the shuttle was not there at contact -> re-plan) */
  public clearPlan(actorId: string): void {
    this.plans.delete(actorId);
  }

  public reset(): void {
    this.plans.clear();
    this.diveRolls.clear();
    this.reactionTimers.clear();
    this.lastShotSeq = -1;
    this.rallyShotCount = 0;
    this.netStreak = 0;
    this.driveStreak = 0;
  }

  public notifyNewShot(
    shotSeq: number,
    difficulty: Difficulty,
    playerIds: string[],
    shotType?: ShotType
  ): void {
    if (shotSeq === this.lastShotSeq) return;
    this.lastShotSeq = shotSeq;
    this.plans.clear();
    if (shotType === 'serve') {
      this.rallyShotCount = 0;
      this.netStreak = 0;
      this.driveStreak = 0;
    } else {
      this.rallyShotCount += 1;
      if (shotType === 'net') {
        this.netStreak += 1;
        this.driveStreak = 0;
      } else if (shotType === 'drive') {
        this.driveStreak += 1;
        this.netStreak = 0;
      } else {
        this.netStreak = 0;
        this.driveStreak = 0;
      }
    }

    // First step after the opponent's contact = split-step landing (~0.15 s) + a skill-dependent read time.
    // Elite players leave the ground for the first step ~0.25 s after the opponent's contact.
    // Fast flat shots are read a little quicker (they are anticipated from the racket preparation).
    const rhythmScale = shotType === 'drive' || shotType === 'smash' ? 0.75 : 1.0;
    const readTime = DIFFICULTY_PROFILES[difficulty].reactionDelay * rhythmScale;
    for (const id of playerIds) {
      this.reactionTimers.set(id, 0.15 + readTime * (0.72 + Math.random() * 0.45));
    }
  }

  public computeDecision(params: {
    actor: ProceduralCharacter;
    teammate: ProceduralCharacter | null;
    opponents: ProceduralCharacter[];
    shuttle: ShuttlePhysics;
    isDoubles: boolean;
    difficulty: Difficulty;
    /** Current movement limits (already include skill, discipline and stamina scaling) */
    moveLimits: MoveLimits;
    dt: number;
  }): AIDecision {
    const { actor, teammate, opponents, shuttle, isDoubles, difficulty, dt, moveLimits } = params;
    const isAssistingHuman = actor.team === 'near' && Boolean(teammate?.isHumanControlled);
    const effectiveDiff: Difficulty =
      isAssistingHuman && difficulty === 'rookie' ? 'club' : difficulty;
    const profile = DIFFICULTY_PROFILES[effectiveDiff];

    const signZ = actor.team === 'near' ? 1 : -1;
    const halfW = isDoubles ? COURT.HALF_DOUBLES_WIDTH : COURT.HALF_SINGLES_WIDTH;

    // Tick reaction delay
    const remDelay = Math.max(0, (this.reactionTimers.get(actor.id) ?? 0) - dt);
    this.reactionTimers.set(actor.id, remDelay);

    const shuttleHeadingToMe = shuttle.active && shuttle.lastHitterTeam !== actor.team;
    const pred = shuttle.prediction;

    // Compute default base recovery position (Singles center near KAIMANA logo vs Doubles formation)
    let homeX = 0;
    let homeZ = signZ * 3.72;

    if (isDoubles && teammate) {
      const teamAttacking =
        shuttle.active &&
        shuttle.lastHitterTeam === actor.team &&
        (shuttle.lastShotType === 'smash' || shuttle.lastShotType === 'drop' || shuttle.lastShotType === 'net');

      if (teamAttacking) {
        const myAbsZ = Math.abs(actor.pos.z);
        const mateAbsZ = Math.abs(teammate.pos.z);
        const iAmCloserToNet =
          Math.abs(myAbsZ - mateAbsZ) < 0.05 ? actor.slotIndex === 0 : myAbsZ < mateAbsZ;
        if (iAmCloserToNet) {
          homeX = THREE.MathUtils.clamp(-teammate.pos.x * 0.35, -1.2, 1.2);
          homeZ = signZ * 2.05;
        } else {
          homeX = THREE.MathUtils.clamp(-teammate.pos.x * 0.4, -1.4, 1.4);
          homeZ = signZ * 4.75;
        }
      } else {
        const iAmRight =
          teammate.isHumanControlled
            ? teammate.pos.x < 0
            : actor.slotIndex === 0;
        homeX = (iAmRight ? 1 : -1) * 1.45;
        homeZ = signZ * 3.8;
      }
    }

    if (!shuttleHeadingToMe || !pred || pred.willHitNet) {
      return {
        moveTargetX: homeX,
        moveTargetZ: homeZ,
        wantsShot: false,
        shotType: 'clear',
        aimX: 0,
        aimZ: -signZ * 4.5,
        isJumpSmash: false,
        wantsDive: false,
      };
    }

    // In doubles, decide who owns the incoming shuttle
    let iOwnShot = true;
    if (isDoubles && teammate) {
      const targetX = pred.interceptPoint.x;
      const targetZ = pred.interceptPoint.z;
      const myDist = Math.hypot(actor.pos.x - targetX, actor.pos.z - targetZ);
      const mateDist = Math.hypot(teammate.pos.x - targetX, teammate.pos.z - targetZ);

      if (teammate.isHumanControlled) {
        const mateVelDot =
          teammate.vel.x * (targetX - teammate.pos.x) + teammate.vel.z * (targetZ - teammate.pos.z);
        const humanClaiming = mateDist < myDist + 0.95 || (mateDist < 2.8 && mateVelDot > 1.2);
        if (humanClaiming) {
          iOwnShot = false;
        }
      } else {
        const tieBreak = actor.slotIndex === 0 ? -0.02 : 0.02;
        if (mateDist + tieBreak < myDist) {
          iOwnShot = false;
        }
      }
    }

    if (!iOwnShot) {
      const mateZAbs = Math.abs(pred.interceptPoint.z);
      const supportZ = mateZAbs > 3.6 ? signZ * 2.1 : signZ * 4.7;
      const supportX = THREE.MathUtils.clamp(-pred.interceptPoint.x * 0.45, -1.5, 1.5);
      return {
        moveTargetX: supportX,
        moveTargetZ: supportZ,
        wantsShot: false,
        shotType: 'clear',
        aimX: 0,
        aimZ: -signZ * 4.5,
        isJumpSmash: false,
        wantsDive: false,
      };
    }

    // Brief split-step landing beat before sprinting to the corner
    if (remDelay > 0) {
      return {
        moveTargetX: actor.pos.x,
        moveTargetZ: actor.pos.z,
        wantsShot: false,
        shotType: 'clear',
        aimX: 0,
        aimZ: -signZ * 4.5,
        isJumpSmash: false,
        wantsDive: false,
      };
    }

    // Contact-timed stroke planning: pick the contact point on the predicted trajectory, run there,
    // and commit to the swing `lead` seconds ahead so the racket meets the shuttle on the beat.
    const plan = this.updateContactPlan(actor, shuttle, moveLimits, signZ, homeX, homeZ);
    if (plan) {
      const ttc = plan.t - shuttle.flightTime;
      let beginStroke: PlannedStroke | undefined;
      let replanned = false;
      if (!plan.committed && ttc <= 0.5) {
        if (!plan.shot) {
          const choice = this.chooseTacticalShot(
            actor,
            opponents,
            shuttle,
            isDoubles,
            profile,
            false,
            plan.point.y,
            Math.abs(plan.point.z)
          );
          const isUnderhand =
            choice.shotType === 'net' ||
            choice.shotType === 'lift' ||
            (Math.abs(plan.point.z) <= 2.98 && plan.point.y < 1.85) ||
            plan.point.y < 1.28;
          const relX = (plan.point.x - actor.pos.x) * (actor.team === 'near' ? 1 : -1);
          const standReach = actor.getOverheadReach();
          if (plan.point.y > standReach + 0.04) {
            // Above standing reach: only a jump smash meets it there; other strokes wait for it to drop
            if (choice.shotType === 'smash') choice.isJumpSmash = true;
            else {
              plan.maxY = standReach;
              replanned = true;
            }
          } else if (choice.isJumpSmash && plan.point.y < standReach - 0.25) {
            choice.isJumpSmash = false; // too low to be worth leaving the ground
          }
          plan.shot = { ...choice, isUnderhand, isBackhand: relX < -0.18 };
        }
        const lead = actor.getLeadTimeFor(
          plan.shot.shotType,
          plan.shot.isBackhand,
          plan.shot.isJumpSmash,
          plan.shot.isUnderhand,
          plan.point.y
        );
        if (!replanned && ttc <= lead && actor.hitCooldown <= 0) {
          plan.committed = true;
          beginStroke = { ...plan.shot, contactT: plan.t, contactPos: plan.point.clone() };
        }
      }
      // Hitting stance: stand so the contact sits at the racket-side reach (forehand to the right,
      // overheads slightly in front & to the racket side) instead of running onto the shuttle itself.
      const stance = this.computeStance(actor, plan.point, signZ);
      let n2: AIDecision['n2'];
      let tgtX = stance.x;
      let tgtZ = stance.z;
      if (motionOn('n2')) {
        // N2: arrive "just in time": the move target is the start of the contact-anchored pelvis
        // profile (behind the stance), the profile itself carries the body through contact
        const jump = plan.shot?.isJumpSmash ?? false;
        const isOh = plan.point.y >= 1.8 && !jump;
        // front-court underhand / net contacts (the same split as the stroke choice: |z| <= 2.98, y < 1.85)
        const isLunge = !isOh && Math.abs(plan.point.z) < 2.98 && plan.point.y < 1.85;
        if (isOh || isLunge) {
          let dirX = 0;
          let dirZ = -signZ; // toward the net
          let lead = 0;
          if (isOh) {
            const smp = pred.samples.length
              ? pred.samples.reduce((a, b) => (Math.abs(b.t - plan.t) < Math.abs(a.t - plan.t) ? b : a))
              : undefined;
            lead = overheadArrivalLead(plan.point.y, smp?.hSpeed ?? 6);
          } else {
            const ex = stance.x - actor.pos.x;
            const ez = stance.z - actor.pos.z;
            const el = Math.hypot(ex, ez);
            if (el > 0.05) {
              dirX = ex / el;
              dirZ = ez / el;
            }
          }
          const kind: ContactMotionKind = isOh ? 'oh' : 'lunge';
          const travel = contactMotionTravel(makeContactMotion(kind, lead));
          tgtX = stance.x - dirX * travel;
          tgtZ = stance.z - dirZ * travel;
          n2 = { kind, lead, dirX, dirZ, stopX: stance.x, stopZ: stance.z };
        }
      }
      return {
        moveTargetX: THREE.MathUtils.clamp(tgtX, -halfW - 0.5, halfW + 0.5),
        moveTargetZ: tgtZ,
        n2,
        beginStroke,
        contactT: plan.t,
        contactPos: plan.point,
        wantsShot: false,
        shotType: 'clear',
        aimX: 0,
        aimZ: -signZ * 4.5,
        isJumpSmash: false,
        wantsDive: false,
      };
    }

    // No reachable contact on the trajectory: chase the intercept & fall back to reflex hits / dives
    const interceptX = THREE.MathUtils.clamp(pred.interceptPoint.x, -halfW - 0.5, halfW + 0.5);
    const interceptZ = THREE.MathUtils.clamp(
      pred.interceptPoint.z,
      signZ > 0 ? 0.42 : -COURT.HALF_LENGTH - 0.65,
      signZ > 0 ? COURT.HALF_LENGTH + 0.65 : -0.42
    );

    const distToShuttleXZ = Math.hypot(shuttle.pos.x - actor.pos.x, shuttle.pos.z - actor.pos.z);
    const shuttleOnMySide = shuttle.pos.z * signZ > 0.12;
    const shuttleHeight = shuttle.pos.y;
    const shuttleHorizSpeed = Math.hypot(shuttle.vel.x, shuttle.vel.z);
    const myAbsZ = Math.abs(actor.pos.z);

    // Desperate horizontal diving save check when shuttle is about to drop just out of reach!
    const diveWindow =
      shuttleOnMySide &&
      actor.diveCooldown <= 0 &&
      actor.hitCooldown <= 0 &&
      shuttle.vel.y < -0.35 &&
      shuttleHeight > 0.22 &&
      shuttleHeight < 1.18 &&
      distToShuttleXZ > 1.10 &&
      distToShuttleXZ < 2.38;
    let wantsDive: boolean;
    if (motionOn('n1')) {
      // N1: one roll per incoming shuttle, and only once the prediction says a normal step / lunge
      // cannot get there; the result is kept until the next hit (a new shot sequence).
      wantsDive = false;
      if (diveWindow) {
        const roll = this.diveRolls.get(actor.id);
        if (roll && roll.seq === this.lastShotSeq) {
          wantsDive = roll.dive;
        } else if (!this.canReachNormally(actor, shuttle, moveLimits)) {
          wantsDive = Math.random() < profile.diveChancePerBall;
          this.diveRolls.set(actor.id, { seq: this.lastShotSeq, dive: wantsDive });
        }
      }
    } else {
      // Round 1: rolled every frame the window is open (~30% of strokes ended up as dives)
      wantsDive = diveWindow && Math.random() < profile.diveChance * 0.42;
    }

    // Authentic Rhythm Timing Gate:
    // - Fast flat drives/smashes -> instant crisp reflex block/counter!
    // - High clears/lifts -> wait until shuttle descends into the ideal overhead sweet-spot beat (so the player visibly holds the 90° trophy coil before snapping!)
    // - Front-court soft shots -> wait for the clean net-tape/underhand descent beat!
    const isFastIncoming = shuttleHorizSpeed > 10.2 && shuttleHeight <= 2.05;
    const isSweetOverheadBeat =
      myAbsZ >= 2.25 && shuttle.vel.y <= 1.15 && shuttleHeight >= 1.55 && shuttleHeight <= 2.48;
    const isSweetFrontBeat =
      myAbsZ < 2.85 &&
      ((shuttle.vel.y <= 0.55 && shuttleHeight >= 0.34 && shuttleHeight <= 1.66) ||
        (shuttleHeight >= 1.76 && shuttleHeight <= 2.25 && shuttle.vel.y <= 1.2));
    const isLowSaveBeat = shuttle.vel.y < -0.1 && shuttleHeight >= 0.30 && shuttleHeight < 1.55;

    const inBeatWindow = isFastIncoming || isSweetOverheadBeat || isSweetFrontBeat || isLowSaveBeat;

    const canHitNow =
      shuttleOnMySide &&
      actor.hitCooldown <= 0 &&
      ((distToShuttleXZ <= 1.18 && inBeatWindow) || wantsDive);

    if (!canHitNow) {
      return {
        moveTargetX: interceptX,
        moveTargetZ: interceptZ,
        wantsShot: false,
        shotType: 'clear',
        aimX: 0,
        aimZ: -signZ * 4.5,
        isJumpSmash: false,
        wantsDive: false,
      };
    }

    // Decide tactical shot type & target placement using the Multi-Phase Rally Rhythm Director
    const shotChoice = this.chooseTacticalShot(
      actor,
      opponents,
      shuttle,
      isDoubles,
      profile,
      wantsDive,
      shuttle.pos.y,
      Math.abs(actor.pos.z)
    );

    return {
      moveTargetX: interceptX,
      moveTargetZ: interceptZ,
      wantsShot: true,
      shotType: shotChoice.shotType,
      aimX: shotChoice.aimX,
      aimZ: shotChoice.aimZ,
      isJumpSmash: shotChoice.isJumpSmash,
      wantsDive,
    };
  }

  /**
   * Time-optimal contact planning. Every predicted trajectory sample that the body can reach in time
   * (shared movement model + a racket reach radius) is scored by
   *   height suitability (overheads as HIGH as the player's reach allows, defence at body height)
   *   - how late the contact is (earlier is better: it takes time away from the opponent)
   *   - recovery distance back to base.
   * This stops defenders from charging the net to meet a smash and stops overheads from waiting until
   * the shuttle has dropped to ~1.9 m. Re-planned every frame until the stroke is committed.
   */
  private updateContactPlan(
    actor: ProceduralCharacter,
    shuttle: ShuttlePhysics,
    limits: MoveLimits,
    signZ: number,
    homeX: number,
    homeZ: number
  ): ContactPlan | null {
    const pred = shuttle.prediction;
    if (!pred) return null;
    const existing = this.plans.get(actor.id);
    if (existing && existing.seq === this.lastShotSeq && existing.committed) return existing;

    const now = shuttle.flightTime;
    const standReach = actor.getOverheadReach();
    const canJump = actor.stamina > 34;
    const capY = existing && existing.seq === this.lastShotSeq ? existing.maxY : 99;
    const topReach = Math.min(capY, standReach + (canJump ? actor.getJumpHeight() : 0));
    const startDelay = 0.04; // residual first-step latency after the split-step landing / reaction gate

    let chosen: { t: number; x: number; y: number; z: number } | null = null;
    let bestScore = -Infinity;
    // N1: second pass with the stretch-lunge reach for low shuttles when nothing is reachable normally
    const passes = motionOn('n1') ? 2 : 1;
    for (let pass = 0; pass < passes && !chosen; pass++)
    for (const smp of pred.samples) {
      const dtAvail = smp.t - now;
      if (dtAvail < 0.06) continue;
      if (smp.z * signZ < 0.3) continue;
      if (smp.y < 0.3 || smp.y > topReach) continue;
      const absZ = Math.abs(smp.z);
      // Racket reach radius from the body centre: overhead contacts sit close above the shoulder,
      // side-arm / underhand contacts at arm + racket length (a lunge adds reach in the front court)
      let reachR = smp.y >= 1.8 ? 0.55 : absZ < 2.9 && smp.y < 1.3 ? 1.05 : 0.9;
      if (pass === 1) {
        if (smp.y >= N1_STRETCH_MAX_Y) continue;
        reachR = N1_STRETCH_REACH;
      }
      const dist = Math.hypot(smp.x - actor.pos.x, smp.z - actor.pos.z);
      const need = timeToCover(Math.max(0, dist - reachR), limits) + startDelay;
      if (need > dtAvail) continue;

      // Height suitability (0..1)
      let q: number;
      if (smp.y >= 1.8) {
        q = 0.55 + 0.45 * THREE.MathUtils.clamp((smp.y - 1.8) / Math.max(0.2, standReach - 1.8), 0, 1);
        if (smp.y > standReach) q -= 0.08; // jumping costs a little energy & balance
      } else if (smp.y >= 0.95) {
        q = absZ < 2.9 && smp.y > 1.3 ? 0.55 : 0.45;
      } else {
        q = 0.15 + 0.2 * ((smp.y - 0.3) / 0.65);
      }
      // Front-court tumbling shuttles are best taken near the tape (early & high)
      if (absZ < 2.4 && smp.vy < 0) q += 0.1 * THREE.MathUtils.clamp((smp.y - 0.6) / 0.9, 0, 1);
      const recover = Math.hypot(smp.x - homeX, smp.z - homeZ);
      const score = 1.6 * q - 0.9 * dtAvail - 0.12 * recover;
      if (score > bestScore) {
        bestScore = score;
        chosen = smp;
      }
    }
    if (!chosen) {
      if (existing && existing.seq === this.lastShotSeq) this.plans.delete(actor.id);
      return null;
    }
    const plan: ContactPlan =
      existing && existing.seq === this.lastShotSeq
        ? existing
        : { seq: this.lastShotSeq, t: 0, point: new THREE.Vector3(), committed: false, shot: null, maxY: 99 };
    if (Math.abs(plan.t - chosen.t) > 0.03 && plan.maxY > 90) plan.shot = null; // contact moved: re-pick the stroke
    plan.t = chosen.t;
    plan.point.set(chosen.x, chosen.y, chosen.z);
    this.plans.set(actor.id, plan);
    return plan;
  }

  /**
   * N1: can the body still meet the shuttle without a dive (normal step / lunge, incl. the stretch
   * lunge for low shuttles)? True when the shuttle is inside that reach now, or some later predicted
   * sample at playable height is reachable in time with the shared movement model plus that reach.
   */
  private canReachNormally(actor: ProceduralCharacter, shuttle: ShuttlePhysics, limits: MoveLimits): boolean {
    const reachFor = (y: number): number => (y >= 1.8 ? 0.55 : y < N1_STRETCH_MAX_Y ? N1_STRETCH_REACH : 0.9);
    const now = shuttle.flightTime;
    const nowDist = Math.hypot(shuttle.pos.x - actor.pos.x, shuttle.pos.z - actor.pos.z);
    if (nowDist <= reachFor(shuttle.pos.y)) return true;
    const pred = shuttle.prediction;
    if (!pred) return false;
    const topReach = actor.getOverheadReach();
    for (const smp of pred.samples) {
      const dtAvail = smp.t - now;
      if (dtAvail <= 0) continue;
      if (smp.y < 0.15 || smp.y > topReach) continue;
      const dist = Math.hypot(smp.x - actor.pos.x, smp.z - actor.pos.z);
      if (timeToCover(Math.max(0, dist - reachFor(smp.y)), limits) <= dtAvail) return true;
    }
    return false;
  }

  private computeStance(actor: ProceduralCharacter, contact: THREE.Vector3, signZ: number): { x: number; z: number } {
    // Player-facing frame: forward = toward the net (-signZ), right = racket side
    const fwdZ = -signZ;
    const rightX = actor.team === 'near' ? 1 : -1;
    const relX = (contact.x - actor.pos.x) * rightX;
    let side: number;
    let ahead: number;
    if (contact.y >= 1.8) {
      side = 0.2; // above the racket shoulder
      ahead = 0.25;
    } else if (Math.abs(contact.z) < 2.9 && contact.y < 1.3) {
      side = relX < -0.18 ? -0.35 : 0.35; // lunge: contact out in front of the lead foot
      ahead = 0.7;
    } else {
      side = relX < -0.18 ? -0.55 : 0.6; // side-arm drive / defence at arm + racket length
      ahead = 0.25;
    }
    return { x: contact.x - rightX * side, z: contact.z - fwdZ * ahead };
  }

  private chooseTacticalShot(
    actor: ProceduralCharacter,
    opponents: ProceduralCharacter[],
    shuttle: ShuttlePhysics,
    isDoubles: boolean,
    profile: DifficultyProfile,
    isDive: boolean,
    contactY: number,
    contactAbsZ: number
  ): { shotType: ShotType; aimX: number; aimZ: number; isJumpSmash: boolean } {
    const oppSignZ = actor.team === 'near' ? -1 : 1;
    const halfW = isDoubles ? COURT.HALF_DOUBLES_WIDTH - 0.32 : COURT.HALF_SINGLES_WIDTH - 0.30;
    const myAbsZ = contactAbsZ;
    const shuttleY = contactY;

    let oppAvgZ = 0;
    let oppAvgX = 0;
    for (const o of opponents) {
      oppAvgZ += Math.abs(o.pos.z);
      oppAvgX += o.pos.x;
    }
    oppAvgZ /= Math.max(1, opponents.length);
    oppAvgX /= Math.max(1, opponents.length);

    // Measure how badly the opponent is pulled off their center base (drives attack climax!)
    const oppDisplacement = Math.hypot(oppAvgX, oppAvgZ - 3.75);
    const isConstructPhase = this.rallyShotCount < 3 && oppDisplacement < 1.55;

    // Choose open side laterally (or sharp cross-court corner!)
    const openSideX =
      Math.random() < profile.tacticalSmartness
        ? oppAvgX >= 0
          ? -halfW * (0.58 + Math.random() * 0.36)
          : halfW * (0.58 + Math.random() * 0.36)
        : (Math.random() * 2 - 1) * halfW * 0.78;

    let shotType: ShotType = 'clear';
    let aimZ = oppSignZ * 5.75;
    let isJumpSmash = false;

    if (isDive || shuttleY < 0.78) {
      // Phase: Desperate low defensive save -> high breathing lift to reset or tight spinning net counter
      if (myAbsZ < 2.95 && Math.random() < 0.42) {
        shotType = 'net';
        aimZ = oppSignZ * (0.68 + Math.random() * 0.62);
      } else {
        shotType = 'lift';
        aimZ = oppSignZ * (5.55 + Math.random() * 0.90);
      }
    } else if (myAbsZ < 2.98 && shuttleY < 1.82) {
      // Phase: Front-Court Net Duel (細膩網前搓放勾對角 2-3 拍後被迫起高球挑底線!)
      const r = Math.random();
      const continueNetChance = this.netStreak < 2 ? 0.60 : this.netStreak < 3 ? 0.32 : 0.12;
      if (r < continueNetChance) {
        shotType = 'net';
        aimZ = oppSignZ * (0.58 + Math.random() * 0.72);
      } else if (r < continueNetChance + 0.30 || oppAvgZ < 2.8) {
        // High defensive lift to push opponent back into rear-court overhead coil!
        shotType = 'lift';
        aimZ = oppSignZ * (5.65 + Math.random() * 0.80);
      } else {
        shotType = 'drive';
        aimZ = oppSignZ * (4.35 + Math.random() * 1.05);
      }
    } else if (shuttleY >= 1.82 && myAbsZ < 5.35) {
      // Prime overhead height! Flow naturally from Construct (clear/drop) -> Attack Climax (jump smash)!
      const roll = Math.random();
      const climaxSmashBoost = oppDisplacement > 1.45 ? 0.20 : 0;
      const effectiveSmashChance = isConstructPhase
        ? profile.smashChance * 0.38
        : Math.min(0.88, profile.smashChance + climaxSmashBoost);

      if (roll < effectiveSmashChance && actor.stamina > 20) {
        shotType = 'smash';
        isJumpSmash =
          shuttleY >= 2.02 && actor.stamina > 34 && Math.random() < (oppDisplacement > 1.3 ? 0.62 : 0.42);
        aimZ = oppSignZ * (2.55 + Math.random() * 2.05);
      } else if (roll < effectiveSmashChance + 0.36 || oppAvgZ > 4.25) {
        // Sharp sliced drop to break tempo and drag opponent into a deep front-court lunge!
        shotType = 'drop';
        aimZ = oppSignZ * (1.10 + Math.random() * 1.05);
      } else {
        // Deep high clear to create authentic aerodynamic hang-time breathing beat!
        shotType = 'clear';
        aimZ = oppSignZ * (5.75 + Math.random() * 0.70);
      }
    } else {
      // Mid/back court neutral rally: Flat Drive bursts vs High Clear / Drop rhythm!
      const roll = Math.random();
      const driveProb =
        shuttle.lastShotType === 'drive' && this.driveStreak < 3
          ? 0.64
          : isDoubles
            ? 0.42
            : 0.22;
      if (roll < driveProb) {
        shotType = 'drive';
        aimZ = oppSignZ * (3.9 + Math.random() * 1.35);
      } else if (roll < driveProb + 0.34) {
        shotType = 'drop';
        aimZ = oppSignZ * (1.25 + Math.random() * 1.05);
      } else {
        shotType = 'clear';
        aimZ = oppSignZ * (5.70 + Math.random() * 0.75);
      }
    }

    // Apply slight realistic error scaled by difficulty & fatigue
    const fatigueErr = actor.stamina < 30 ? 0.34 : 0;
    const err = profile.aimError + fatigueErr;
    const finalAimX = THREE.MathUtils.clamp(
      openSideX + (Math.random() - 0.5) * err,
      -halfW - 0.14,
      halfW + 0.14
    );
    const finalAimZ = oppSignZ * THREE.MathUtils.clamp(
      Math.abs(aimZ) + (Math.random() - 0.5) * err * 0.8,
      0.55,
      COURT.HALF_LENGTH - 0.16
    );

    return { shotType, aimX: finalAimX, aimZ: finalAimZ, isJumpSmash };
  }

  public getSpeedMultiplier(difficulty: Difficulty, isPartner: boolean): number {
    const effectiveDiff: Difficulty = isPartner && difficulty === 'rookie' ? 'club' : difficulty;
    return DIFFICULTY_PROFILES[effectiveDiff].speedMult;
  }

  public getPowerMultiplier(difficulty: Difficulty): number {
    if (difficulty === 'rookie') return 0.78;
    if (difficulty === 'club') return 0.94;
    return 1.04;
  }
}

export function getHitQuality(
  actor: ProceduralCharacter,
  shuttlePos: THREE.Vector3,
  isDive: boolean
): HitQuality {
  if (isDive) return 'stretch';
  const dist = Math.hypot(shuttlePos.x - actor.pos.x, shuttlePos.z - actor.pos.z);
  if (dist < 0.75 && shuttlePos.y >= 1.35) return 'perfect';
  if (dist < 1.15 && shuttlePos.y >= 0.85) return 'good';
  if (shuttlePos.y < 0.65) return 'late';
  return 'stretch';
}
