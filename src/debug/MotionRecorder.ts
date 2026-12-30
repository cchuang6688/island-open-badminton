import type { ProceduralCharacter } from '../characters/ProceduralCharacter';
import { getMotionFlags, isLegacyMotion } from '../characters/MotionConfig';

/**
 * M7 motion measurement (motion-model-plan section 5/M7, acceptance criteria section 8).
 *
 * Enabled with `?stats` or `?motionlog`. Every simulated frame it reads `ProceduralCharacter.getMotionProbe()`
 * for each player (the pose actually applied to the rig, after contact IK / leg IK), differentiates every
 * JointPose channel, tracks pelvis speed / acceleration and how far planted feet slide, and cuts a
 * contact +-0.3 s window around every racket contact. Per stroke kind it summarises angular-velocity peaks
 * (value + time relative to contact), proximal-to-distal ordering, shoulder internal rotation, the largest
 * single-frame joint jump, follow-through vs contact peaks and swing sync error.
 *
 * Console: window.__island.motion.summary() / .exportCSV(kind?) / .clear() / .compact()
 */

type Probe = ReturnType<ProceduralCharacter['getMotionProbe']>;
type XYZ = { x: number; y: number; z: number };

/** Channels that are positions (m), not angles: excluded from angular statistics */
const LINEAR_CHANNELS = new Set(['bodyY']);
/** Default kinetic chain checked for proximal-to-distal peak order: pelvis -> torso -> shoulder IR -> forearm -> wrist */
export const DEFAULT_CHAIN = ['bodyYaw', 'torsoYaw', 'rShY', 'rElY', 'rWristX'];
/** Upper-body channels used for the "follow-through slower than contact" test */
const UPPER_CHANNELS = [
  'bodyYaw',
  'torsoPitch',
  'torsoYaw',
  'torsoRoll',
  'rShX',
  'rShY',
  'rShZ',
  'rElX',
  'rElY',
  'rWristX',
  'rWristY',
  'rWristZ',
];
/** States that are not checked for joint continuity (scripted falls / point-end poses, see README) */
const NON_MOTION_STATES = new Set(['dive', 'celebrate', 'dejected']);
const OVERHEAD_KINDS = new Set(['swing_overhead', 'swing_smash', 'jump_smash']);
const LUNGE_KINDS = new Set(['swing_net_touch', 'swing_underhand_lunge']);
/** Half width of the stroke window (s) */
const WINDOW = 0.3;
/** Angular-velocity samples up to this long after contact still count as the forward swing / contact part */
const SWING_END = 0.02;
/** Single-frame joint jump limit (rad) at 240 Hz (plan section 8), scaled with dt for coarser frames */
const jumpLim240 = 0.15;
/** A channel whose peak stays below this (rad/s) is treated as unused */
const ACTIVE_OMEGA = 1.0;
const TRACK_KEEP = 1.6; // s of per-player history kept
const MAX_WINDOWS = 240; // raw windows kept for CSV export
const MAX_RESULTS = 6000;

interface Sample {
  /** recorder clock at the end of this frame (s) */
  t: number;
  dt: number;
  state: string;
  tRel: number | null;
  pose: Float32Array;
  /** (pose - previous pose) / dt, centred at t - dt/2; NaN when there is no valid previous frame */
  omega: Float32Array;
  pelvisSpeed: number;
  pelvisAccel: number;
  lLocked: boolean;
  rLocked: boolean;
  /** rally live on this frame */
  live: boolean;
  /** omega is a valid joint-continuity sample (live, previous frame valid, neither frame in a NON_MOTION state) */
  cont: boolean;
}

interface FootTrack {
  prevLocked: boolean;
  prevAnkle: XYZ | null;
  prevAnchor: XYZ | null;
  lockStartT: number;
  lockSlide: number;
}

interface StartTrack {
  t0: number;
  peak: number;
  peakT: number;
  limit: number;
  first: number;
  speed50: number | null;
  maxSpeed: number;
}

interface PlayerTrack {
  id: string;
  prevState: string;
  obj: ProceduralCharacter;
  gender: string;
  samples: Sample[];
  prevPose: Float32Array | null;
  prevPelvis: XYZ | null;
  prevVel: { x: number; z: number } | null;
  speedHist: Array<{ t: number; v: number }>;
  lastTouchdownT: number;
  restTime: number;
  start: StartTrack | null;
  feet: { l: FootTrack; r: FootTrack };
  lunge: { contactT: number; lockStart: number | null } | null;
}

interface PendingContact {
  playerId: string;
  kind: string;
  shotType: string;
  contactT: number;
  syncErr: number | null;
  gender: string;
  /** contactT not yet aligned with the animation's own contact clock */
  refine: boolean;
}

interface ChannelStat {
  /** Peak angular velocity in the swing direction, forward swing part of the window [-0.3, +0.02] s (rad/s) */
  swingPeak: number;
  /** Time of swingPeak relative to contact (s, sub-frame parabolic estimate) */
  tSwingPeak: number;
  /** Peak |omega| over [-0.3, +0.02] s */
  contactPeak: number;
  /** Peak |omega| over (+0.02, +0.3] s (follow-through) */
  followPeak: number;
  /** Peak |omega| over the whole window and its time */
  absPeak: number;
  tAbsPeak: number;
  /** Largest single-frame change (rad) */
  maxDelta: number;
}

interface StrokeResult {
  idx: number;
  kind: string;
  shotType: string;
  playerId: string;
  gender: string;
  contactT: number;
  syncErr: number | null;
  dt: number;
  n: number;
  ch: Record<string, ChannelStat>;
  maxJump: number;
  maxJumpCh: string;
  /** time (s, rel. contact) of maxJump */
  maxJumpT: number;
  followLower: boolean;
  followViolations: string[];
  /** end of the follow-through window (s after contact): the stroke state ended, or +0.3 s */
  followEnd: number;
  /** legacy definition: every frame (+0.02, +0.3] s, including the hand-over to run / ready / next prep */
  postLower: boolean;
}

interface StrokeWindow {
  res: StrokeResult;
  samples: Sample[];
}

export interface MotionSummaryOptions {
  /** Kinetic chain order to check (default pelvis -> torso -> shoulder IR -> forearm -> wrist) */
  chain?: string[];
  /** Shoulder internal-rotation peak range (rad/s), default [25, 35] */
  irRange?: [number, number];
  /** Allowed |time| of the IR peak from contact (ms), default 10 */
  irWindowMs?: number;
  /** Max single-frame joint jump (rad) at 240 Hz, default 0.15 (scaled up for coarser recordings) */
  jumpLimit?: number;
  /** Tolerance (ms) when testing that one chain peak comes after the previous one, default 2 */
  orderTolMs?: number;
}

function wrapPi(a: number): number {
  return Math.atan2(Math.sin(a), Math.cos(a));
}

function quantile(arr: number[], q: number): number | null {
  const a = arr.filter((v) => Number.isFinite(v)).sort((x, y) => x - y);
  if (a.length === 0) return null;
  const pos = (a.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return a[lo] + (a[hi] - a[lo]) * (pos - lo);
}

function mean(arr: number[]): number | null {
  const a = arr.filter((v) => Number.isFinite(v));
  return a.length ? a.reduce((s, v) => s + v, 0) / a.length : null;
}

function r3(v: number | null | undefined, digits = 3): number | null {
  if (v == null || !Number.isFinite(v)) return null;
  const f = Math.pow(10, digits);
  return Math.round(v * f) / f;
}

/** Sub-sample peak offset (in samples, -0.5..0.5) of a parabola through three equally spaced values */
function parabolicOffset(a: number, b: number, c: number): number {
  const den = a - 2 * b + c;
  if (!Number.isFinite(den) || Math.abs(den) < 1e-9) return 0;
  return Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / den));
}

export class MotionRecorder {
  public clock = 0;
  public frames = 0;
  private channels: string[] = [];
  private chIndex = new Map<string, number>();
  private tracks = new Map<string, PlayerTrack>();
  private pending: PendingContact[] = [];
  private results: StrokeResult[] = [];
  private windows: StrokeWindow[] = [];
  private strokeIdx = 0;
  private dtHist: number[] = [];

  // Locomotion aggregates
  private stepFluct: number[] = [];
  private stepFluctRaw: number[] = [];
  private starts: Array<{ peak: number; peakT: number; limit: number; first: number; avg50: number | null }> = [];
  private accelOverLimitTime = 0;
  private acceleratingTime = 0;
  private ankleSlide = 0;
  private anchorDrift = 0;
  private maxSlidePerLock = 0;
  /** debug: locked-ankle slide by cause | pattern | state */
  private slideBy = new Map<string, number>();
  private maxIkErr = 0;
  private lockedTime = 0;
  private pelvisTravel = 0;
  private lungeStance: number[] = [];
  // Joint continuity over every checked frame of live play (not only stroke windows)
  private contFrames = 0;
  private contMax = 0;
  private contMaxCh = '';
  private contMaxState = '';
  private contOver = new Map<string, number>();
  private contOverFrames = 0;
  /** Largest over-limit single-frame jumps (debug: what pops, where) */
  private contEvents: Array<{ t: number; id: string; state: string; prev: string; ch: string; d: number; tRel: number | null; same: Record<string, number> }> = [];
  private teleports = 0;
  private anchorTravel = 0;
  private ikErrSum = 0;
  private ikErrN = 0;
  /** ankle travel of feet the character drags on purpose (lunge rear-foot drag): not planted, reported apart */
  private dragSlide = 0;

  /**
   * Record one simulated frame. Call after every player's update() for the frame.
   * @param rallyLive locomotion statistics (steps, starts, foot slide) are only collected during live rallies
   * @param accelLimit current MoveLimits.accel for a player (m/s^2), used for the start-up acceleration check
   */
  public onFrame(
    dt: number,
    players: ProceduralCharacter[],
    rallyLive: boolean,
    accelLimit?: (p: ProceduralCharacter) => number
  ): void {
    if (!(dt > 0)) return;
    this.clock += dt;
    this.frames += 1;
    if (this.dtHist.length < 600) this.dtHist.push(dt);
    else this.dtHist[this.frames % 600] = dt;

    for (const p of players) {
      let probe: Probe;
      try {
        probe = p.getMotionProbe(false);
      } catch {
        continue;
      }
      if (this.channels.length === 0) this.initChannels(probe);
      const tr = this.getTrack(p);
      this.recordPlayer(tr, probe, dt, rallyLive, accelLimit);
    }
    this.flushPending();
  }

  /**
   * Call on the racket-contact frame, after triggerSwing / triggerDive (before the player's update).
   * Contact time convention: the instant the stroke animation passes its contact phase. It starts as the
   * clock at the end of the previous frame and is refined from the next sample's `tRelToContact` when the
   * stroke was scheduled in sync (|tRel| < 50 ms); reflex strokes keep the physical-contact clock.
   */
  public onContact(actor: ProceduralCharacter, info: { shotType: string; swingSyncErr?: number | null; isDive?: boolean }): void {
    const kind = info.isDive ? 'dive' : String(actor.animState);
    this.pending.push({
      playerId: actor.id,
      kind,
      shotType: info.shotType,
      contactT: this.clock,
      syncErr: info.swingSyncErr ?? null,
      gender: String(actor.palette?.gender ?? '?'),
      refine: !info.isDive,
    });
    if (LUNGE_KINDS.has(kind)) {
      const tr = this.tracks.get(actor.id);
      if (tr) tr.lunge = { contactT: this.clock, lockStart: tr.feet.r.prevLocked ? tr.feet.r.lockStartT : null };
    }
  }

  public clear(): void {
    this.pending = [];
    this.results = [];
    this.windows = [];
    this.strokeIdx = 0;
    this.stepFluct = [];
    this.stepFluctRaw = [];
    this.starts = [];
    this.accelOverLimitTime = 0;
    this.acceleratingTime = 0;
    this.ankleSlide = 0;
    this.anchorDrift = 0;
    this.maxSlidePerLock = 0;
    this.slideBy.clear();
    this.maxIkErr = 0;
    this.lockedTime = 0;
    this.pelvisTravel = 0;
    this.lungeStance = [];
    this.contFrames = 0;
    this.contMax = 0;
    this.contMaxCh = '';
    this.contMaxState = '';
    this.contOver.clear();
    this.contOverFrames = 0;
    this.contEvents = [];
    this.teleports = 0;
    this.anchorTravel = 0;
    this.ikErrSum = 0;
    this.ikErrN = 0;
    this.dragSlide = 0;
    this.frames = 0;
    this.dtHist = [];
    for (const tr of this.tracks.values()) {
      tr.samples = [];
      tr.speedHist = [];
      tr.start = null;
      tr.lunge = null;
    }
  }

  // ---------------------------------------------------------------- recording

  private initChannels(probe: Probe): void {
    this.channels = [...Object.keys(probe.pose), 'facingYaw', 'pelvisYawW'];
    this.channels.forEach((c, i) => this.chIndex.set(c, i));
  }

  private newFoot(): FootTrack {
    return { prevLocked: false, prevAnkle: null, prevAnchor: null, lockStartT: 0, lockSlide: 0 };
  }

  private getTrack(p: ProceduralCharacter): PlayerTrack {
    let tr = this.tracks.get(p.id);
    if (!tr || tr.obj !== p) {
      tr = {
        id: p.id,
        prevState: '',
        obj: p,
        gender: String(p.palette?.gender ?? '?'),
        samples: [],
        prevPose: null,
        prevPelvis: null,
        prevVel: null,
        speedHist: [],
        lastTouchdownT: -1,
        restTime: 0,
        start: null,
        feet: { l: this.newFoot(), r: this.newFoot() },
        lunge: null,
      };
      this.tracks.set(p.id, tr);
    }
    return tr;
  }

  private resetContinuity(tr: PlayerTrack): void {
    tr.prevPose = null;
    tr.prevPelvis = null;
    tr.prevVel = null;
    tr.speedHist = [];
    tr.start = null;
    tr.lastTouchdownT = -1;
    tr.feet.l = this.newFoot();
    tr.feet.r = this.newFoot();
  }

  private recordPlayer(
    tr: PlayerTrack,
    probe: Probe,
    dt: number,
    rallyLive: boolean,
    accelLimit?: (p: ProceduralCharacter) => number
  ): void {
    const nCh = this.channels.length;
    const pose = new Float32Array(nCh);
    for (let i = 0; i < nCh; i++) {
      const v = (probe.pose as Record<string, number>)[this.channels[i]];
      pose[i] = typeof v === 'number' ? v : NaN;
    }
    const fy = Number(probe.facingYaw);
    pose[this.chIndex.get('facingYaw')!] = fy;
    pose[this.chIndex.get('pelvisYawW')!] = fy + Number(probe.pose.bodyYaw ?? 0);

    const pelvis: XYZ = { x: Number(probe.pelvis.x), y: Number(probe.pelvis.y), z: Number(probe.pelvis.z) };
    // Teleports (serve reset, rebuilt roster) break finite differences
    if (tr.prevPelvis) {
      const jump = Math.hypot(pelvis.x - tr.prevPelvis.x, pelvis.z - tr.prevPelvis.z);
      if (jump / dt > 15) {
        this.resetContinuity(tr);
        if (rallyLive) this.teleports += 1;
      }
    }

    const omega = new Float32Array(nCh);
    if (tr.prevPose) {
      for (let i = 0; i < nCh; i++) {
        let d = pose[i] - tr.prevPose[i];
        if (!LINEAR_CHANNELS.has(this.channels[i])) d = wrapPi(d);
        omega[i] = d / dt;
      }
    } else {
      omega.fill(NaN);
    }

    let speed = NaN;
    let accel = NaN;
    if (tr.prevPelvis) {
      const vx = (pelvis.x - tr.prevPelvis.x) / dt;
      const vz = (pelvis.z - tr.prevPelvis.z) / dt;
      speed = Math.hypot(vx, vz);
      if (tr.prevVel) accel = Math.hypot(vx - tr.prevVel.x, vz - tr.prevVel.z) / dt;
      tr.prevVel = { x: vx, z: vz };
      if (rallyLive) this.pelvisTravel += speed * dt;
    }

    const sample: Sample = {
      t: this.clock,
      dt,
      state: String(probe.state),
      tRel: probe.tRelToContact ?? null,
      pose,
      omega,
      pelvisSpeed: speed,
      pelvisAccel: accel,
      lLocked: Boolean(probe.feet.l.locked),
      rLocked: Boolean(probe.feet.r.locked),
      live: rallyLive,
      cont:
        rallyLive &&
        tr.prevPose != null &&
        !NON_MOTION_STATES.has(String(probe.state)) &&
        !NON_MOTION_STATES.has(tr.prevState),
    };
    if (sample.cont) this.recordContinuity(sample, tr);
    tr.prevState = String(probe.state);
    tr.samples.push(sample);
    for (const pc of this.pending) {
      if (pc.refine && pc.playerId === tr.id) {
        pc.refine = false;
        if (sample.tRel != null && Math.abs(sample.tRel) < 0.05) pc.contactT = sample.t - sample.tRel;
      }
    }
    const keepFrom = this.clock - TRACK_KEEP;
    while (tr.samples.length > 2 && tr.samples[0].t < keepFrom) tr.samples.shift();

    tr.prevPose = pose;
    tr.prevPelvis = pelvis;

    if (rallyLive && Number.isFinite(speed)) {
      this.recordLocomotion(tr, probe, sample, dt, accelLimit);
    } else if (!rallyLive) {
      tr.start = null;
      tr.lastTouchdownT = -1;
      tr.feet.l.prevLocked = false;
      tr.feet.r.prevLocked = false;
      tr.feet.l.prevAnkle = null;
      tr.feet.r.prevAnkle = null;
    }
  }

  /** 240 Hz single-frame jump limit scaled to this frame's dt */
  private jumpLimitFor(dt: number, limit240 = 0.15): number {
    return limit240 * Math.max(1, dt * 240);
  }

  private recordContinuity(s: Sample, tr?: PlayerTrack): void {
    this.contFrames += 1;
    const lim = this.jumpLimitFor(s.dt);
    let over = false;
    for (let i = 0; i < this.channels.length; i++) {
      const name = this.channels[i];
      if (LINEAR_CHANNELS.has(name) || name === 'facingYaw' || name === 'pelvisYawW') continue;
      const w = s.omega[i];
      if (!Number.isFinite(w)) continue;
      const d = Math.abs(w) * s.dt;
      if (d > this.contMax) {
        this.contMax = d;
        this.contMaxCh = name;
        this.contMaxState = s.state;
      }
      if (d > lim) {
        over = true;
        this.contOver.set(`${name}@${s.state}`, (this.contOver.get(`${name}@${s.state}`) ?? 0) + 1);
        if (tr && d > 0.3) {
          const same: Record<string, number> = {};
          for (let j = 0; j < this.channels.length; j++) {
            const w2 = s.omega[j];
            if (j !== i && Number.isFinite(w2) && Math.abs(w2) * s.dt > 0.1) same[this.channels[j]] = Number((w2 * s.dt).toFixed(3));
          }
          this.contEvents.push({ t: Number(s.t.toFixed(4)), id: String(tr.id), state: s.state, prev: tr.prevState, ch: name, d: Number((w * s.dt).toFixed(3)), tRel: s.tRel, same });
          if (this.contEvents.length > 400) {
            this.contEvents.sort((a, b) => Math.abs(b.d) - Math.abs(a.d));
            this.contEvents.length = 200;
          }
        }
      }
    }
    if (over) this.contOverFrames += 1;
  }

  private speedAt(tr: PlayerTrack, t: number): number | null {
    for (let i = tr.speedHist.length - 1; i >= 0; i--) {
      if (tr.speedHist[i].t <= t + 1e-9) return tr.speedHist[i].v;
    }
    return null;
  }

  private recordLocomotion(
    tr: PlayerTrack,
    probe: Probe,
    s: Sample,
    dt: number,
    accelLimit?: (p: ProceduralCharacter) => number
  ): void {
    const t = s.t;
    const v = s.pelvisSpeed;
    tr.speedHist.push({ t, v });
    while (tr.speedHist.length > 2 && tr.speedHist[0].t < t - TRACK_KEEP) tr.speedHist.shift();

    // Tangential acceleration over >= 1/120 s so 240 Hz recordings are not dominated by quantisation
    let aT = NaN;
    for (let i = tr.speedHist.length - 2; i >= 0; i--) {
      const span = t - tr.speedHist[i].t;
      if (span >= 1 / 120 - 1e-6) {
        aT = (v - tr.speedHist[i].v) / span;
        break;
      }
    }
    const isDive = s.state === 'dive';
    const limit = accelLimit ? accelLimit(tr.obj) : NaN;

    if (Number.isFinite(aT) && aT > 0.5 && !isDive) {
      this.acceleratingTime += dt;
      if (Number.isFinite(limit) && aT > limit * 1.05) this.accelOverLimitTime += dt;
    }

    // Start-up from rest: peak acceleration in the first 0.35 s and how it ramps up
    if (v < 0.25) {
      if (tr.start) this.finishStart(tr);
      tr.restTime += dt;
    } else {
      if (!tr.start && tr.restTime >= 0.05 && !isDive) {
        tr.start = { t0: t - dt, peak: 0, peakT: 0, limit, first: Number.isFinite(aT) ? aT : v / dt, speed50: null, maxSpeed: v };
      }
      tr.restTime = 0;
      const st = tr.start;
      if (st && isDive) {
        // a start that ends in a dive: the dive launch (scripted slide) is not start-up acceleration
        this.finishStart(tr);
      } else if (st) {
        const since = t - st.t0;
        if (Number.isFinite(aT) && aT > st.peak) {
          st.peak = aT;
          st.peakT = since;
          if (Number.isFinite(limit)) st.limit = limit;
        }
        st.maxSpeed = Math.max(st.maxSpeed, v);
        if (st.speed50 == null && since >= 0.05) st.speed50 = v;
        if (since > 0.35) this.finishStart(tr);
      }
    }

    // Feet: slide while planted, touchdown events for per-step pelvis speed fluctuation
    const sides: Array<['l' | 'r', Probe['feet']['l']]> = [
      ['l', probe.feet.l],
      ['r', probe.feet.r],
    ];
    for (const [side, f] of sides) {
      const ft = tr.feet[side];
      const locked = Boolean(f.locked);
      const ankle: XYZ = { x: Number(f.ankle.x), y: Number(f.ankle.y), z: Number(f.ankle.z) };
      const anchor: XYZ = { x: Number(f.anchor.x), y: Number(f.anchor.y), z: Number(f.anchor.z) };
      if ((f as { dragging?: boolean }).dragging && ft.prevAnkle) {
        this.dragSlide += Math.hypot(ankle.x - ft.prevAnkle.x, ankle.z - ft.prevAnkle.z);
      }
      if (locked && ft.prevLocked && ft.prevAnkle && ft.prevAnchor) {
        const slide = Math.hypot(ankle.x - ft.prevAnkle.x, ankle.z - ft.prevAnkle.z);
        this.ankleSlide += slide;
        {
          const pr = probe as unknown as { pattern?: boolean; legIkBlend?: number };
          const resid = Number((f as { resid?: number }).resid ?? 0);
          const cause = resid > 0.012 ? 'outOfReach' : Number(pr.legIkBlend ?? 1) < 0.98 ? 'ikBlend' : 'inReach';
          const key = `${cause}|${pr.pattern ? 'pattern' : 'free'}|${probe.state}`;
          this.slideBy.set(key, (this.slideBy.get(key) ?? 0) + slide);
        }
        ft.lockSlide += slide;
        this.anchorDrift += Math.hypot(anchor.x - ft.prevAnchor.x, anchor.z - ft.prevAnchor.z);
        this.lockedTime += dt;
        const ikErr = Math.hypot(ankle.x - anchor.x, ankle.z - anchor.z);
        this.maxIkErr = Math.max(this.maxIkErr, ikErr);
        this.ikErrSum += ikErr;
        this.ikErrN += 1;
      }
      if (locked && !ft.prevLocked) {
        ft.lockStartT = t;
        ft.lockSlide = 0;
        this.onTouchdown(tr, t);
        if (side === 'r' && tr.lunge && tr.lunge.lockStart == null && t - tr.lunge.contactT < 0.3) {
          tr.lunge.lockStart = t;
        }
      }
      if (!locked && ft.prevLocked) {
        this.maxSlidePerLock = Math.max(this.maxSlidePerLock, ft.lockSlide);
        if (side === 'r' && tr.lunge) {
          if (tr.lunge.lockStart != null && t > tr.lunge.contactT) {
            this.lungeStance.push(t - tr.lunge.lockStart);
            tr.lunge = null;
          } else if (t - tr.lunge.contactT > 0.3) {
            tr.lunge = null;
          }
        }
      }
      if (tr.lunge && t - tr.lunge.contactT > 1.5) tr.lunge = null;
      ft.prevLocked = locked;
      ft.prevAnkle = ankle;
      ft.prevAnchor = anchor;
    }
  }

  private finishStart(tr: PlayerTrack): void {
    const st = tr.start;
    tr.start = null;
    if (!st || st.maxSpeed < 1.0) return;
    let avg50: number | null = null;
    if (st.speed50 != null) {
      const v0 = this.speedAt(tr, st.t0) ?? 0;
      avg50 = (st.speed50 - v0) / 0.05;
    }
    this.starts.push({ peak: st.peak, peakT: st.peakT, limit: st.limit, first: st.first, avg50 });
    if (this.starts.length > MAX_RESULTS) this.starts.shift();
  }

  private onTouchdown(tr: PlayerTrack, t: number): void {
    const t0 = tr.lastTouchdownT;
    tr.lastTouchdownT = t;
    if (t0 < 0) return;
    const d = t - t0;
    if (d < 0.08 || d > 0.7) return;
    const pts = tr.speedHist.filter((p) => p.t > t0 - 1e-9 && p.t <= t + 1e-9);
    if (pts.length < 3) return;
    const m = pts.reduce((s, p) => s + p.v, 0) / pts.length;
    if (m < 1.0) return;
    // Remove the linear trend over the step so a smooth accelerate/brake bell does not count as a pulse
    const tm = pts.reduce((s, p) => s + p.t, 0) / pts.length;
    let num = 0;
    let den = 0;
    for (const p of pts) {
      num += (p.t - tm) * (p.v - m);
      den += (p.t - tm) * (p.t - tm);
    }
    const slope = den > 0 ? num / den : 0;
    let rMin = Infinity;
    let rMax = -Infinity;
    let vMin = Infinity;
    let vMax = -Infinity;
    for (const p of pts) {
      const r = p.v - (m + slope * (p.t - tm));
      rMin = Math.min(rMin, r);
      rMax = Math.max(rMax, r);
      vMin = Math.min(vMin, p.v);
      vMax = Math.max(vMax, p.v);
    }
    this.stepFluct.push((rMax - rMin) / m);
    this.stepFluctRaw.push((vMax - vMin) / m);
    if (this.stepFluct.length > MAX_RESULTS) {
      this.stepFluct.shift();
      this.stepFluctRaw.shift();
    }
  }

  // ---------------------------------------------------------------- stroke windows

  private flushPending(): void {
    if (this.pending.length === 0) return;
    const keep: PendingContact[] = [];
    for (const pc of this.pending) {
      const tr = this.tracks.get(pc.playerId);
      if (!tr) continue;
      const last = tr.samples[tr.samples.length - 1];
      // The omega sample centred at +0.3 s arrives half a frame after it
      if (last && last.t - last.dt * 0.5 - pc.contactT >= WINDOW - 1e-6) {
        this.analyzeWindow(pc, tr);
      } else if (this.clock - pc.contactT > WINDOW + 1.0) {
        this.analyzeWindow(pc, tr);
      } else {
        keep.push(pc);
      }
    }
    this.pending = keep;
  }

  private analyzeWindow(pc: PendingContact, tr: PlayerTrack): void {
    const win = tr.samples.filter((s) => {
      const tm = s.t - s.dt * 0.5 - pc.contactT;
      return tm >= -WINDOW - 1e-6 && tm <= WINDOW + 1e-6;
    });
    if (win.length < 4) return;
    const tms = win.map((s) => s.t - s.dt * 0.5 - pc.contactT);
    const tPose = win.map((s) => s.t - pc.contactT);
    const dts = win.map((s) => s.dt);
    const dtMed = quantile(dts, 0.5) ?? 1 / 60;
    // Follow-through = from +20 ms until the stroke animation hands over (state leaves the stroke:
    // to run / idle / split step / the next prep) or +0.3 s. What follows is the transition to the
    // next action (inertialized in M2), not the follow-through.
    let followEnd = WINDOW;
    if (pc.kind !== 'dive') {
      for (let i = 0; i < win.length; i++) {
        if (tPose[i] > 0 && win[i].state !== pc.kind) {
          followEnd = Math.max(SWING_END, tms[i] - 1e-6);
          break;
        }
      }
    }

    const ch: Record<string, ChannelStat> = {};
    let maxJump = 0;
    let maxJumpCh = '';
    let maxJumpT = NaN;
    const postPeaks: Record<string, number> = {};
    for (let ci = 0; ci < this.channels.length; ci++) {
      const name = this.channels[ci];
      if (LINEAR_CHANNELS.has(name) || name === 'facingYaw') continue;
      // Swing direction: net change from -0.2 s to contact
      let iA = 0;
      let iC = 0;
      for (let i = 0; i < tPose.length; i++) {
        if (Math.abs(tPose[i] + 0.2) < Math.abs(tPose[iA] + 0.2)) iA = i;
        if (Math.abs(tPose[i]) < Math.abs(tPose[iC])) iC = i;
      }
      const dir = Math.sign(wrapPi(win[iC].pose[ci] - win[iA].pose[ci])) || 1;
      let swingPeak = -Infinity;
      let iSwing = -1;
      let contactPeak = 0;
      let followPeak = 0;
      let postPeak = 0;
      let absPeak = 0;
      let iAbs = -1;
      let maxDelta = 0;
      for (let i = 0; i < win.length; i++) {
        const w = win[i].omega[ci];
        if (!Number.isFinite(w)) continue;
        const aw = Math.abs(w);
        const tm = tms[i];
        // A single-frame discontinuity (> the jump limit) is not an angular velocity: it is reported by
        // maxFrameJump and must not inflate (or hide behind) the contact / follow-through peaks
        const isJump = aw * win[i].dt > jumpLim240 * Math.max(1, win[i].dt * 240);
        if (isJump || !win[i].cont) {
          if (win[i].cont && aw * win[i].dt > maxDelta) {
            maxDelta = aw * win[i].dt;
            if (name !== 'pelvisYawW' && maxDelta > maxJump) maxJumpT = tm;
          }
          continue;
        }
        if (win[i].cont && aw * win[i].dt > maxDelta) {
          maxDelta = aw * win[i].dt;
          if (name !== 'pelvisYawW' && maxDelta > maxJump) maxJumpT = tms[i];
        }
        if (aw > absPeak) {
          absPeak = aw;
          iAbs = i;
        }
        if (tm <= SWING_END + 1e-9) {
          contactPeak = Math.max(contactPeak, aw);
          if (w * dir > swingPeak) {
            swingPeak = w * dir;
            iSwing = i;
          }
        } else {
          postPeak = Math.max(postPeak, aw);
          if (tm <= followEnd + 1e-9) followPeak = Math.max(followPeak, aw);
        }
      }
      const refine = (i: number, f: (k: number) => number): number => {
        if (i <= 0 || i >= win.length - 1) return tms[Math.max(0, i)] ?? 0;
        const a = f(i - 1);
        const b = f(i);
        const c = f(i + 1);
        if (![a, b, c].every(Number.isFinite)) return tms[i];
        return tms[i] + parabolicOffset(a, b, c) * win[i].dt;
      };
      const tSwing = iSwing >= 0 ? refine(iSwing, (k) => win[k].omega[ci] * dir) : NaN;
      const tAbs = iAbs >= 0 ? refine(iAbs, (k) => Math.abs(win[k].omega[ci])) : NaN;
      ch[name] = {
        swingPeak: Number.isFinite(swingPeak) ? Math.max(0, swingPeak) : 0,
        tSwingPeak: tSwing,
        contactPeak,
        followPeak,
        absPeak,
        tAbsPeak: tAbs,
        maxDelta,
      };
      postPeaks[name] = postPeak;
      if (name !== 'pelvisYawW' && maxDelta > maxJump) {
        maxJump = maxDelta;
        maxJumpCh = name;
      }
    }

    const followViolations: string[] = [];
    for (const name of UPPER_CHANNELS) {
      const c = ch[name];
      if (!c) continue;
      if (Math.max(c.contactPeak, c.followPeak) < 2.0) continue;
      if (c.followPeak >= c.contactPeak) followViolations.push(name);
    }
    const postLower = UPPER_CHANNELS.every((name) => {
      const c = ch[name];
      if (!c) return true;
      const pp = postPeaks[name] ?? 0;
      return Math.max(c.contactPeak, pp) < 2.0 || pp < c.contactPeak;
    });

    const res: StrokeResult = {
      idx: this.strokeIdx++,
      kind: pc.kind,
      shotType: pc.shotType,
      playerId: pc.playerId,
      gender: pc.gender,
      contactT: pc.contactT,
      syncErr: pc.syncErr,
      dt: dtMed,
      n: win.length,
      ch,
      maxJump,
      maxJumpCh,
      maxJumpT,
      followLower: followViolations.length === 0,
      followViolations,
      followEnd,
      postLower,
    };
    this.results.push(res);
    if (this.results.length > MAX_RESULTS) this.results.shift();
    this.windows.push({ res, samples: win });
    if (this.windows.length > MAX_WINDOWS) this.windows.shift();
  }

  // ---------------------------------------------------------------- reporting

  private chainTimes(r: StrokeResult, chain: string[]): Array<number | null> {
    return chain.map((c) => {
      const s = r.ch[c];
      if (!s || s.swingPeak < ACTIVE_OMEGA || !Number.isFinite(s.tSwingPeak)) return null;
      return s.tSwingPeak;
    });
  }

  private isOrdered(times: Array<number | null>, tol: number): boolean {
    for (let i = 0; i < times.length; i++) {
      if (times[i] == null) return false;
      if (i > 0 && (times[i] as number) < (times[i - 1] as number) - tol) return false;
    }
    return true;
  }

  /** Trunk leads the arm: pelvis <= torso <= every arm channel (arm channels in any order) */
  private isTrunkToArm(times: Array<number | null>, tol: number): boolean {
    if (times.length < 3 || times.some((t) => t == null)) return false;
    const [p, t, ...arm] = times as number[];
    return t >= p - tol && arm.every((a) => a >= t - tol);
  }

  /** Median sample rate (Hz) of the recording */
  public sampleHz(): number {
    const d = quantile(this.dtHist, 0.5);
    return d ? 1 / d : 0;
  }

  public summary(opts: MotionSummaryOptions = {}) {
    const chain = opts.chain && opts.chain.length ? opts.chain : DEFAULT_CHAIN;
    const irRange = opts.irRange ?? [25, 35];
    const irWin = (opts.irWindowMs ?? 10) / 1000;
    const tol = (opts.orderTolMs ?? 2) / 1000;
    const hz = this.sampleHz();
    const jumpLimit = (opts.jumpLimit ?? 0.15) * Math.max(1, hz > 0 ? 240 / hz : 1);
    const ms = (v: number | null) => (v == null ? null : r3(v * 1000, 1));

    const byKind = new Map<string, StrokeResult[]>();
    for (const r of this.results) {
      if (!byKind.has(r.kind)) byKind.set(r.kind, []);
      byKind.get(r.kind)!.push(r);
    }

    const kinds: Record<string, unknown> = {};
    for (const [kind, rs] of byKind) {
      const chNames = Object.keys(rs[0].ch);
      const channels: Record<string, unknown> = {};
      for (const c of chNames) {
        const swing = rs.map((r) => r.ch[c]?.swingPeak ?? NaN);
        const tSw = rs.filter((r) => (r.ch[c]?.swingPeak ?? 0) >= ACTIVE_OMEGA).map((r) => r.ch[c].tSwingPeak);
        channels[c] = {
          swingPeakMedian: r3(quantile(swing, 0.5), 2),
          swingPeakMax: r3(Math.max(...swing.filter(Number.isFinite)), 2),
          tSwingPeakMedianMs: ms(quantile(tSw, 0.5)),
          contactPeakMedian: r3(quantile(rs.map((r) => r.ch[c]?.contactPeak ?? NaN), 0.5), 2),
          followPeakMedian: r3(quantile(rs.map((r) => r.ch[c]?.followPeak ?? NaN), 0.5), 2),
          absPeakMax: r3(Math.max(...rs.map((r) => r.ch[c]?.absPeak ?? 0)), 2),
          tAbsPeakMedianMs: ms(quantile(rs.map((r) => r.ch[c]?.tAbsPeak ?? NaN), 0.5)),
          maxFrameDelta: r3(Math.max(...rs.map((r) => r.ch[c]?.maxDelta ?? 0)), 3),
        };
      }
      const times = rs.map((r) => this.chainTimes(r, chain));
      const ordered = times.filter((t) => this.isOrdered(t, tol)).length;
      const trunk = times.filter((t) => this.isTrunkToArm(t, tol)).length;
      const ir = rs.map((r) => r.ch.rShY).filter(Boolean);
      const irIn = ir.filter((s) => s.swingPeak >= irRange[0] && s.swingPeak <= irRange[1] && Math.abs(s.tSwingPeak) <= irWin);
      const viol: Record<string, number> = {};
      rs.forEach((r) => r.followViolations.forEach((v) => (viol[v] = (viol[v] ?? 0) + 1)));
      const sync = rs.map((r) => r.syncErr).filter((v): v is number => v != null && Number.isFinite(v));
      const jumps = rs.map((r) => r.maxJump);
      const jumpCh: Record<string, number> = {};
      rs.forEach((r) => {
        if (r.maxJump > jumpLimit) jumpCh[r.maxJumpCh] = (jumpCh[r.maxJumpCh] ?? 0) + 1;
      });
      kinds[kind] = {
        count: rs.length,
        shotTypes: rs.reduce<Record<string, number>>((o, r) => ((o[r.shotType] = (o[r.shotType] ?? 0) + 1), o), {}),
        chain: {
          order: chain,
          medianPeakMs: Object.fromEntries(chain.map((c, i) => [c, ms(quantile(times.map((t) => t[i] ?? NaN), 0.5))])),
          orderedFraction: r3(ordered / rs.length),
          trunkToArmFraction: r3(trunk / rs.length),
        },
        shoulderIR: {
          n: ir.length,
          peakMedian: r3(quantile(ir.map((s) => s.swingPeak), 0.5), 2),
          peakMax: r3(Math.max(0, ...ir.map((s) => s.swingPeak)), 2),
          tPeakMedianMs: ms(quantile(ir.filter((s) => s.swingPeak >= ACTIVE_OMEGA).map((s) => s.tSwingPeak), 0.5)),
          inSpecFraction: r3(ir.length ? irIn.length / ir.length : 0),
        },
        maxFrameJump: {
          max: r3(Math.max(0, ...jumps)),
          tMedianMs: ms(quantile(rs.filter((r) => r.maxJump > jumpLimit).map((r) => r.maxJumpT), 0.5)),
          p95: r3(quantile(jumps, 0.95)),
          overLimit: jumps.filter((j) => j > jumpLimit).length,
          overLimitChannels: jumpCh,
        },
        followThrough: {
          lowerFraction: r3(rs.filter((r) => r.followLower).length / rs.length),
          windowEndMedianMs: ms(quantile(rs.map((r) => r.followEnd), 0.5)),
          postLowerFraction: r3(rs.filter((r) => r.postLower).length / rs.length),
          violations: viol,
        },
        swingSyncErr: {
          n: sync.length,
          meanAbsMs: ms(mean(sync.map(Math.abs))),
          p95AbsMs: ms(quantile(sync.map(Math.abs), 0.95)),
          maxAbsMs: ms(sync.length ? Math.max(...sync.map(Math.abs)) : null),
        },
      };
    }

    // Aggregates used for the section-8 checks
    const strokes = this.results.filter((r) => r.kind !== 'dive');
    const overhead = this.results.filter((r) => OVERHEAD_KINDS.has(r.kind));
    const ohTimes = overhead.map((r) => this.chainTimes(r, chain));
    const ohOrdered = overhead.length ? ohTimes.filter((t) => this.isOrdered(t, tol)).length / overhead.length : null;
    const ohTrunk = overhead.length ? ohTimes.filter((t) => this.isTrunkToArm(t, tol)).length / overhead.length : null;
    const ohIr = overhead.map((r) => r.ch.rShY).filter(Boolean);
    const irPeakMed = quantile(ohIr.map((s) => s.swingPeak), 0.5);
    const irTMed = quantile(ohIr.filter((s) => s.swingPeak >= ACTIVE_OMEGA).map((s) => s.tSwingPeak), 0.5);
    const followFrac = strokes.length ? strokes.filter((r) => r.followLower).length / strokes.length : null;
    const postFrac = strokes.length ? strokes.filter((r) => r.postLower).length / strokes.length : null;
    const contLimit = jumpLimit;
    const contOver = [...this.contOver.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12);
    const allJumps = strokes.map((r) => r.maxJump);
    const maxJumpAll = allJumps.length ? Math.max(...allJumps) : null;
    const syncAll = strokes.map((r) => r.syncErr).filter((v): v is number => v != null && Number.isFinite(v));
    const syncMeanAbs = mean(syncAll.map(Math.abs));
    const fluctMed = quantile(this.stepFluct, 0.5);
    const ratios = this.starts.filter((s) => Number.isFinite(s.limit) && s.limit > 0).map((s) => s.peak / s.limit);
    const ratioP95 = quantile(ratios, 0.95);
    const slidePerM = this.pelvisTravel > 0.5 ? this.ankleSlide / this.pelvisTravel : null;

    const check = (value: number | null, pass: boolean | null, limit: string) => ({ value: value == null ? null : r3(value), limit, pass: value == null ? null : pass });

    const flags = { ...getMotionFlags() };
    return {
      flags,
      legacy: isLegacyMotion(),
      sampleHz: r3(hz, 1),
      frames: this.frames,
      recordedSeconds: r3(this.clock, 2),
      strokesRecorded: this.results.length,
      kinds,
      run: {
        stepFluctuation: {
          n: this.stepFluct.length,
          detrendedMedian: r3(fluctMed),
          detrendedP25: r3(quantile(this.stepFluct, 0.25)),
          detrendedP75: r3(quantile(this.stepFluct, 0.75)),
          rawMedian: r3(quantile(this.stepFluctRaw, 0.5)),
        },
        starts: {
          n: this.starts.length,
          peakAccelMedian: r3(quantile(this.starts.map((s) => s.peak), 0.5), 2),
          peakAccelMax: r3(this.starts.length ? Math.max(...this.starts.map((s) => s.peak)) : null, 2),
          limitMedian: r3(quantile(this.starts.map((s) => s.limit), 0.5), 2),
          peakOverLimitP95: r3(ratioP95),
          overLimitCount: ratios.filter((r) => r > 1.05).length,
          peakTimeMedianMs: ms(quantile(this.starts.map((s) => s.peakT), 0.5)),
          firstFrameAccelMedian: r3(quantile(this.starts.map((s) => s.first), 0.5), 2),
          avgAccelFirst50msMedian: r3(quantile(this.starts.map((s) => s.avg50 ?? NaN), 0.5), 2),
        },
        accelOverLimitFraction: r3(this.acceleratingTime > 0 ? this.accelOverLimitTime / this.acceleratingTime : null),
        footSlide: {
          pelvisTravelM: r3(this.pelvisTravel, 2),
          lockedSeconds: r3(this.lockedTime, 2),
          ankleSlideM: r3(this.ankleSlide, 4),
          anchorDriftM: r3(this.anchorDrift, 4),
          slidePerMeter: r3(slidePerM, 5),
          maxSlidePerLockM: r3(this.maxSlidePerLock, 4),
          maxIkErrM: r3(this.maxIkErr, 4),
          meanIkErrM: r3(this.ikErrN ? this.ikErrSum / this.ikErrN : null, 4),
          dragM: r3(this.dragSlide, 3),
          dragPerMeter: r3(this.pelvisTravel > 0.5 ? this.dragSlide / this.pelvisTravel : null, 5),
          anchorDriftPerMeter: r3(this.pelvisTravel > 0.5 ? this.anchorDrift / this.pelvisTravel : null, 5),
          slideBy: Object.fromEntries([...this.slideBy.entries()].sort((a, b) => b[1] - a[1]).slice(0, 16).map(([k, v]) => [k, r3(v, 3)])),
        },
        lungeStanceS: {
          n: this.lungeStance.length,
          median: r3(quantile(this.lungeStance, 0.5)),
        },
      },
      continuity: {
        frames: this.contFrames,
        maxJump: r3(this.contMax),
        maxJumpChannel: this.contMaxCh,
        maxJumpState: this.contMaxState,
        overLimitFrames: this.contOverFrames,
        overLimitFraction: r3(this.contFrames ? this.contOverFrames / this.contFrames : null, 5),
        overLimitByChannelState: Object.fromEntries(contOver),
        teleportsExcluded: this.teleports,
        bigJumps: [...this.contEvents].sort((a, b) => Math.abs(b.d) - Math.abs(a.d)).slice(0, 60),
      },
      followThroughInfo: {
        strokeWindowLower: r3(followFrac),
        legacyPlus300msLower: r3(postFrac),
      },
      checks: {
        chainOrder: check(ohOrdered, ohOrdered != null && ohOrdered >= 0.8, `overhead strokes ordered ${chain.join('>')} >= 80%`),
        chainTrunkToArm: check(ohTrunk, ohTrunk != null && ohTrunk >= 0.8, 'overhead pelvis<=torso<=arm >= 80% (info)'),
        shoulderIRPeak: check(irPeakMed, irPeakMed != null && irPeakMed >= irRange[0] && irPeakMed <= irRange[1], `overhead rShY median peak ${irRange[0]}-${irRange[1]} rad/s`),
        shoulderIRTimeMs: check(irTMed == null ? null : irTMed * 1000, irTMed != null && Math.abs(irTMed) <= irWin, `|t| <= ${irWin * 1000} ms`),
        followThroughLower: check(followFrac, followFrac != null && followFrac >= 0.9, 'follow-through upper-body peaks < contact peaks in >= 90% of strokes'),
        maxFrameJump: check(maxJumpAll, maxJumpAll != null && maxJumpAll <= jumpLimit, `stroke windows: <= ${r3(jumpLimit)} rad/frame (0.15 @240 Hz, scaled to ${r3(hz, 0)} Hz)`),
        continuityAll: check(
          this.contFrames ? this.contMax : null,
          this.contFrames > 0 && this.contMax <= contLimit,
          `every live frame (dive / point-end poses excluded): <= ${r3(contLimit)} rad/frame`
        ),
        swingSyncMeanAbsMs: check(syncMeanAbs == null ? null : syncMeanAbs * 1000, null, 'compare with a baseline run'),
        pelvisStepFluctuation: check(fluctMed, fluctMed != null && fluctMed >= 0.05, 'median detrended per-step speed range >= 5% of mean'),
        startAccel: check(ratioP95, ratioP95 != null && ratioP95 <= 1.05, 'p95 start peak accel / MoveLimits.accel <= 1.05'),
        footSlide: check(slidePerM, slidePerM != null && slidePerM <= 0.02 && this.maxSlidePerLock <= 0.03, 'planted-foot slide <= 2 cm per m travelled and <= 3 cm per plant'),
      },
    };
  }

  /** One-line summary for the console / HUD */
  public compact(): string {
    const s = this.summary();
    const c = s.checks;
    const f = (v: number | null, d = 2) => (v == null ? '-' : v.toFixed(d));
    const flagStr = s.legacy
      ? 'legacy'
      : Object.entries(s.flags)
          .filter(([, v]) => v)
          .map(([k]) => k)
          .join(',');
    return (
      `motion[${flagStr}] ${s.sampleHz}Hz strokes ${s.strokesRecorded}` +
      ` | OH chain ${f(c.chainOrder.value)} | IR ${f(c.shoulderIRPeak.value, 1)}rad/s@${f(c.shoulderIRTimeMs.value, 0)}ms` +
      ` | FT<contact ${f(c.followThroughLower.value)} | jump ${f(c.maxFrameJump.value, 3)}` +
      ` | sync ${f(c.swingSyncMeanAbsMs.value, 1)}ms | step fl ${f(c.pelvisStepFluctuation.value)}` +
      ` | start a/lim ${f(c.startAccel.value)} | slide ${f(c.footSlide.value, 4)}m/m`
    );
  }

  /** CSV of the recorded stroke windows (optionally one stroke kind). In a browser it also offers a download. */
  public exportCSV(kind?: string, opts: { download?: boolean } = {}): string {
    const chs = this.channels;
    const head = [
      'kind',
      'shotType',
      'stroke',
      'player',
      'gender',
      'contactT',
      'tRelMs',
      'dt',
      'state',
      'animTRelMs',
      ...chs,
      ...chs.map((c) => `w_${c}`),
      'pelvisSpeed',
      'pelvisAccel',
      'lLocked',
      'rLocked',
    ];
    const lines = [head.join(',')];
    const num = (v: number, d = 5) => (Number.isFinite(v) ? String(Math.round(v * Math.pow(10, d)) / Math.pow(10, d)) : '');
    for (const w of this.windows) {
      if (kind && w.res.kind !== kind) continue;
      for (const s of w.samples) {
        const row = [
          w.res.kind,
          w.res.shotType,
          String(w.res.idx),
          w.res.playerId,
          w.res.gender,
          num(w.res.contactT, 4),
          num((s.t - w.res.contactT) * 1000, 2),
          num(s.dt, 6),
          s.state,
          s.tRel == null ? '' : num(s.tRel * 1000, 2),
          ...Array.from(s.pose, (v) => num(v)),
          ...Array.from(s.omega, (v) => num(v, 3)),
          num(s.pelvisSpeed, 4),
          num(s.pelvisAccel, 3),
          s.lLocked ? '1' : '0',
          s.rLocked ? '1' : '0',
        ];
        lines.push(row.join(','));
      }
    }
    const csv = lines.join('\n');
    if (opts.download !== false && typeof document !== 'undefined' && typeof Blob !== 'undefined') {
      try {
        const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
        const a = document.createElement('a');
        a.href = url;
        a.download = `motion-${kind ?? 'all'}-${Date.now()}.csv`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 5000);
      } catch {
        // download is best-effort
      }
    }
    return csv;
  }
}
