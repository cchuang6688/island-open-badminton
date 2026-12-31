/**
 * Video-match puppet: the game's own locomotion / footwork / stroke animation driven along the pelvis path
 * measured in the video, so game legs and arms can be compared with the real ones on the same frames.
 *
 * How it stays exact under seeking / slow motion: the whole track is simulated ONCE at a fixed step
 * (default 240 Hz) on an off-screen copy of the chosen game player (same palette, same side), and every
 * 1/recordHz s the rig pose (replay snapshot) and joint world positions are recorded. At video time t the
 * visible game player is posed from that recording (interpolated), so any seek, pause or frame step shows
 * the same pose. The match itself runs in the game's video-match sandbox (shuttle parked, AI off) and the
 * puppeted player is left alone by the game loop (BadmintonGame.videoMatchPuppets).
 *
 * Follow modes (what moves the body along the path):
 *   'path'  : the pelvis IS the video path (position and velocity from the smoothed track); the game rig
 *             generates its own steps, leg IK, trunk lean and arm swing for that motion. Main comparison.
 *   'steer' : the game's movement model (MoveLimits accel / decel / vmax, step pulse) chases the video path,
 *             and with `footwork` the game's FootworkPlanner plans its step pattern to each stop of the video
 *             path. Shows where the game's own movement limits / patterns disagree with the real path.
 * Strokes: at the track's `hit` events the puppet schedules a swing (shot type guessed from the contact
 *   height read off the video landmarks and the court depth) so the arm does not just run through contacts.
 * Ghost: the video's pelvis path and step landings as markers on the 3D court.
 */
import * as THREE from 'three';
import { ProceduralCharacter } from '../../characters/ProceduralCharacter';
import { planFootwork } from '../../characters/FootworkPlanner';
import { approachSpeed, getMoveLimits, stepVelocity } from '../../engine/MovementModel';
import { DEFAULT_REALISM } from '../../engine/RealismProfile';
import { getRosterForDiscipline } from '../../characters/RosterPresets';
import type { RealismMode, ShotType } from '../../types';
import type { StepLike } from './MetricsMath';
import { BP } from './MetricsMath';
import { strokeHits, videoTouchdowns } from './GaitCycles';
import {
  findPlayer,
  normaliseTrack,
  pelvisNoise,
  resmoothPelvis,
  samplePelvisHermite,
  samplePlayer,
  type NormPlayer,
  type NormTrack,
  type NormaliseOptions,
} from './TrackFormat';
import type { TrackFile, VideoMatchContext, VideoMatchPlugin } from './types';
import { GAME_JOINTS, bumpShared, frameAt, vmApi, vmShared, type GameFrame, type PuppetRecording } from './VmShared';

export type FollowMode = 'path' | 'steer';

export interface PuppetOptions {
  mode: FollowMode;
  /** steer mode: let the game's FootworkPlanner plan step patterns to the video path's stops */
  footwork: boolean;
  /** swing at the track's hit events: 'auto' = only when the hits look reliable (see plausibleHits) */
  strokes: boolean | 'auto';
  /**
   * Pelvis path smoothing for the puppet: half window (s) of the local quadratic fit the puppet follows, or
   * 'auto' (wider for a noisy path: pose jitter on the pelvis otherwise turns into extra game steps)
   */
  pathSmooth: number | 'auto';
  /** Simulate a body of the track player's gender (track players[].gender) when the game player differs */
  matchGender: boolean;
  /** simulation rate (Hz) */
  hz: number;
  /** recorded pose rate (Hz); must divide hz */
  recordHz: number;
  /** seconds of standing still on the first position before the track starts (rig settles) */
  warmup: number;
  /** steer mode: how far ahead on the video path the body aims (s) */
  lookahead: number;
  realism: RealismMode;
  /** Simulated window (video s); default: the player's whole track */
  t0?: number;
  t1?: number;
}

export const DEFAULT_PUPPET_OPTIONS: PuppetOptions = {
  mode: 'path',
  footwork: true,
  strokes: 'auto',
  pathSmooth: 'auto',
  matchGender: true,
  hz: 240,
  recordHz: 120,
  warmup: 0.5,
  lookahead: 0.12,
  realism: DEFAULT_REALISM,
};

let recVersion = 0;

/**
 * Path smoothing half window for 'auto': the track's own fit (0.1 s) for a clean path, growing with the
 * pelvis noise (RMS of the raw points around a 0.1 s fit) up to 0.3 s. Tuned so the MediaPipe track of the
 * game-rendered rally gives about as many puppet steps as the perfect track (tools/videomatch/README.md).
 */
export function autoPathSmooth(p: NormPlayer, base = 0.1): number {
  const noise = pelvisNoise(p, 0.1);
  if (!Number.isFinite(noise)) return base;
  return Math.max(base, Math.min(0.3, base + AUTO_SMOOTH_PER_M * Math.max(0, noise - 0.005)));
}
export let AUTO_SMOOTH_PER_M = 6.5;
export function setAutoSmoothGain(g: number): void {
  AUTO_SMOOTH_PER_M = g;
}



interface Target {
  x: number;
  z: number;
  vx: number;
  vz: number;
}

/**
 * Smoothed pelvis target at t (cubic Hermite through the fitted positions / velocities, so velocity is the
 * derivative of position); holds the last measured position through long gaps and past the ends.
 */
function makeTargetSampler(p: NormPlayer): (t: number) => Target {
  let last: Target | null = null;
  for (let i = 0; i < p.t.length; i++) {
    if (Number.isFinite(p.pelvis.x[i]) && Number.isFinite(p.pelvis.z[i])) {
      last = { x: p.pelvis.x[i], z: p.pelvis.z[i], vx: 0, vz: 0 };
      break;
    }
  }
  const tEnd = p.t[p.t.length - 1];
  return (t: number) => {
    const s = t >= p.t[0] && t <= tEnd ? samplePelvisHermite(p, t) : null;
    if (s) {
      last = { x: s.x, z: s.z, vx: s.vx, vz: s.vz };
      return last;
    }
    return last ? { ...last, vx: 0, vz: 0 } : { x: 0, z: p.side === 'near' ? 3.7 : -3.7, vx: 0, vz: 0 };
  };
}

interface PlannedStroke {
  tHit: number;
  shotType: ShotType;
  isBackhand: boolean;
  isUnderhand: boolean;
  contactY: number;
  began: boolean;
  fired: boolean;
}

/**
 * Guess the stroke at a hit event from the video: contact height from the racket-side (higher) wrist
 * relative to ankles and nose in the image, forehand / backhand from the wrist's side of the hips
 * (near player seen from behind: image right = player's right; far player: mirrored), shot from height
 * and court depth. Rough on purpose; it only decides which game swing plays through the contact.
 */
export function guessStroke(p: NormPlayer, tHit: number, stature: number): Omit<PlannedStroke, 'began' | 'fired'> {
  const s = samplePlayer(p, tHit);
  const kp = s.kp;
  let contactY = 1.6;
  let isBackhand = false;
  if (kp) {
    const ok = (i: number) => kp[i] && Number.isFinite(kp[i][0]) && kp[i][2] >= 0.3;
    const ankV = ok(BP.lAnk) && ok(BP.rAnk) ? (kp[BP.lAnk][1] + kp[BP.rAnk][1]) / 2 : NaN;
    const noseV = ok(BP.nose) ? kp[BP.nose][1] : NaN;
    const wr = [BP.lWr, BP.rWr].filter(ok).sort((a, b) => kp[a][1] - kp[b][1])[0];
    if (wr !== undefined && Number.isFinite(ankV) && Number.isFinite(noseV) && ankV - noseV > 10) {
      const noseH = 0.93 * stature;
      contactY = Math.max(0.3, Math.min(3.2, ((ankV - kp[wr][1]) / (ankV - noseV)) * noseH));
      if (ok(BP.lHip) && ok(BP.rHip) && ok(BP.lSh) && ok(BP.rSh)) {
        const hipU = (kp[BP.lHip][0] + kp[BP.rHip][0]) / 2;
        const shW = Math.abs(kp[BP.lSh][0] - kp[BP.rSh][0]);
        const rightSign = p.side === 'near' ? 1 : -1;
        isBackhand = (kp[wr][0] - hipU) * rightSign < -0.35 * Math.max(8, shW);
      }
    }
  }
  const z = s.pelvis ? Math.abs(s.pelvis[1]) : 3.5;
  let shotType: ShotType;
  let isUnderhand = false;
  if (contactY >= 2.05) shotType = z > 4.2 ? 'clear' : 'smash';
  else if (contactY >= 1.3) shotType = 'drive';
  else {
    isUnderhand = true;
    shotType = z < 2.9 ? 'net' : 'lift';
  }
  return { tHit, shotType, isBackhand, isUnderhand, contactY };
}

/** First time after t (within maxAhead) where the video pelvis slows below vStop, and that position */
function nextStop(p: NormPlayer, t: number, maxAhead = 1.6, vStop = 0.45, minAhead = 0.25): { t: number; x: number; z: number } | null {
  const step = 1 / 60;
  for (let tt = t + minAhead; tt <= t + maxAhead && tt <= p.t[p.t.length - 1]; tt += step) {
    const s = samplePlayer(p, tt);
    if (!s.pelvis || !s.vel) return null;
    if (Math.hypot(s.vel[0], s.vel[1]) < vStop) return { t: tt, x: s.pelvis[0], z: s.pelvis[1] };
  }
  return null;
}

/** Palette of the simulated body: the game player's, or a preset of the track player's gender when it differs */
export function puppetPalette(player: NormPlayer, template: ProceduralCharacter, matchGender: boolean): ProceduralCharacter['palette'] {
  const want = player.gender === 'M' ? 'M' : player.gender === 'W' ? 'F' : null;
  if (!matchGender || !want || template.palette.gender === want) return template.palette;
  const roster = getRosterForDiscipline(want === 'M' ? 'MS' : 'WS');
  return (player.side === 'near' ? roster.near[0] : roster.far[0]) ?? template.palette;
}

/** Singles discipline for a track (from the players' genders; MS when unknown) */
export function disciplineForTrack(track: NormTrack, player: NormPlayer | null): 'MS' | 'WS' {
  const g = player?.gender ?? track.players.find((p) => p.gender)?.gender;
  return g === 'W' ? 'WS' : 'MS';
}

/**
 * Simulate the puppet over the track window and record poses. `template` gives palette / gender
 * (the visible game player); the simulation runs on a fresh off-screen character, so the game is untouched.
 */
export function recordPuppet(track: NormTrack, player: NormPlayer, template: ProceduralCharacter, opts: Partial<PuppetOptions> = {}): PuppetRecording {
  const o: PuppetOptions = { ...DEFAULT_PUPPET_OPTIONS, ...opts };
  const wall0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const every = Math.max(1, Math.round(o.hz / o.recordHz));
  const hz = o.recordHz * every;
  const dt = 1 / hz;
  const t0 = Math.max(o.t0 ?? player.t[0], player.t[0]);
  const t1 = Math.min(o.t1 ?? player.t[player.t.length - 1], player.t[player.t.length - 1]);
  const sWarm = Math.round(o.warmup * hz);
  const nSteps = sWarm + Math.floor((t1 - t0) * hz + 1e-6);
  const smoothH = o.pathSmooth === 'auto' ? autoPathSmooth(player, track.options.smoothHalfWindow) : o.pathSmooth;
  const pathPlayer = smoothH > track.options.smoothHalfWindow + 1e-9 ? resmoothPelvis(player, smoothH) : player;
  const target = makeTargetSampler(pathPlayer);

  const palette = puppetPalette(player, template, o.matchGender);
  const pup = new ProceduralCharacter(`vm-puppet-${player.side}`, player.side, 0, palette);
  const start = target(t0);
  pup.resetPose(start.x, start.z);
  const stature = pup.getStature();

  const sh = strokeHits(track, player, o.strokes);
  const strokes: PlannedStroke[] = sh.times
    .filter((th) => th >= t0 && th <= t1)
    .map((th) => ({ ...guessStroke(player, th, stature), began: false, fired: false }));
  const strokeLog: PuppetRecording['strokes'] = [];

  const frames: GameFrame[] = [];
  const steps: StepLike[] = [];
  const wasStepping = { l: false, r: false };
  let patternSeq = 0;
  const fwdZ = player.side === 'near' ? -1 : 1;
  const fwd = new THREE.Vector3(0, 0, fwdZ);
  const right = new THREE.Vector3(player.side === 'near' ? 1 : -1, 0, 0);
  let patternGoal: { x: number; z: number } | null = null;

  for (let s = 0; s <= nSteps; s++) {
    const t = t0 + (s - sWarm) * dt;
    const live = s >= sWarm;
    const tq = Math.max(t, t0);
    pup.stamina = 100; // fatigue would change the rig's speed limits over a long track

    if (!live) {
      pup.pos.set(start.x, 0, start.z);
      pup.vel.set(0, 0, 0);
    } else if (o.mode === 'path') {
      const g = target(tq);
      pup.pos.set(g.x, 0, g.z);
      pup.vel.set(g.vx, 0, g.vz);
    } else {
      const limits = getMoveLimits(pup, o.realism, 1);
      if (o.footwork) {
        const stop = nextStop(pathPlayer, tq);
        if (pup.hasFootPattern() && patternGoal && stop && Math.hypot(stop.x - patternGoal.x, stop.z - patternGoal.z) > 0.45) {
          pup.abortFootPattern();
          patternGoal = null;
        }
        if (!pup.hasFootPattern() && stop && pup.animState !== 'split_step' && pup.animState !== 'dive') {
          const goal = new THREE.Vector3(stop.x, 0, stop.z);
          const pattern = planFootwork({
            pos: pup.pos,
            goal,
            fwd,
            right,
            timeAvail: stop.t - tq,
            limits,
            isFrontCourtContact: Math.abs(stop.z) < 2.9,
            landBeforeContact: 0,
            lungeAtEnd: false,
            vel: pup.vel,
            feet: { L: pup.getFootWorld(true), R: pup.getFootWorld(false) },
            gender: pup.palette.gender,
          });
          if (pattern) {
            pup.startFootPattern(pattern, ++patternSeq);
            patternGoal = { x: stop.x, z: stop.z };
          }
        }
      }
      const body = pup.animState !== 'dive' ? pup.advanceFootPattern(dt) : null;
      if (body) {
        pup.vel.set((body.x - pup.pos.x) / dt, 0, (body.z - pup.pos.z) / dt);
        pup.pos.set(body.x, 0, body.z);
      } else {
        patternGoal = null;
        const g = target(Math.min(t1, tq + o.lookahead));
        const dx = g.x - pup.pos.x;
        const dz = g.z - pup.pos.z;
        // chase the moving point: its own velocity plus a position correction, then the game's bounded
        // accel / braking and its free-running step pulse
        let vx = g.vx + 4 * dx;
        let vz = g.vz + 4 * dz;
        const vl = Math.hypot(vx, vz);
        const cap = Math.min(limits.vmax, Math.max(approachSpeed(Math.hypot(dx, dz), limits), Math.hypot(g.vx, g.vz)));
        if (vl > cap && vl > 1e-6) {
          vx *= cap / vl;
          vz *= cap / vl;
        }
        const pulse = pup.getStepPulse();
        stepVelocity(pup.vel, vx * pulse, vz * pulse, limits, dt);
        pup.pos.x += pup.vel.x * dt;
        pup.pos.z += pup.vel.z * dt;
      }
    }

    // strokes at the video's hit events: begin at the swing's lead time, fire on the contact instant
    if (live) {
      for (const st of strokes) {
        if (st.fired) continue;
        const contact = new THREE.Vector3(
          pup.pos.x + right.x * (st.isBackhand ? -0.45 : 0.45) + fwd.x * 0.45,
          st.contactY,
          pup.pos.z + fwd.z * 0.45
        );
        if (!st.began) {
          const lead = pup.getLeadTimeFor(st.shotType, st.isBackhand, false, st.isUnderhand, st.contactY);
          if (t >= st.tHit - lead && t < st.tHit) {
            st.began = true;
            pup.beginStroke({
              shotType: st.shotType,
              isBackhand: st.isBackhand,
              isJumpSmash: false,
              isUnderhand: st.isUnderhand,
              timeToContact: st.tHit - t,
              contactWorldPos: contact,
            });
            strokeLog.push({ t, tHit: st.tHit, shotType: st.shotType, contactY: st.contactY, isBackhand: st.isBackhand });
          }
        }
        if (t >= st.tHit - 1e-9) {
          st.fired = true;
          pup.triggerSwing(st.shotType, st.isBackhand, false, st.contactY, undefined, contact);
          if (!st.began) strokeLog.push({ t, tHit: st.tHit, shotType: st.shotType, contactY: st.contactY, isBackhand: st.isBackhand });
        }
        break; // strokes are in time order: only the next one matters
      }
    }

    pup.setApproachPrep('none');
    pup.setLookTarget(null);
    pup.update(dt, true);

    const rec = live && (s - sWarm) % every === 0;
    const probe = pup.getMotionProbe(rec);
    if (live) {
      for (const side of ['l', 'r'] as const) {
        const f = probe.feet[side];
        if (wasStepping[side] && !f.stepping) steps.push({ t, foot: side === 'l' ? 'L' : 'R', x: f.anchor.x, z: f.anchor.z });
        wasStepping[side] = f.stepping;
      }
    } else {
      wasStepping.l = probe.feet.l.stepping;
      wasStepping.r = probe.feet.r.stepping;
    }
    if (rec && probe.joints) {
      const j = probe.joints as unknown as Record<string, { x: number; y: number; z: number }>;
      const arr = new Float32Array(GAME_JOINTS.length * 3);
      GAME_JOINTS.forEach((name, m) => {
        arr[m * 3] = j[name].x;
        arr[m * 3 + 1] = j[name].y;
        arr[m * 3 + 2] = j[name].z;
      });
      frames.push({
        t,
        snap: pup.captureReplaySnapshot(),
        joints: arr,
        state: probe.state,
        lLocked: probe.feet.l.locked,
        rLocked: probe.feet.r.locked,
      });
    }
  }
  pup.dispose();
  const wall1 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  return {
    trackPlayerId: player.id,
    gameActorId: template.id,
    mode: o.mode === 'steer' ? (o.footwork ? 'steer+footwork' : 'steer') : 'path',
    hz,
    recordHz: o.recordHz,
    t0,
    t1,
    frames,
    steps,
    strokes: strokeLog,
    buildMs: wall1 - wall0,
    version: ++recVersion,
    pathSmooth: smoothH,
    palette: { name: palette.shortName ?? '', gender: palette.gender },
    hits: { raw: sh.raw, used: strokes.length, reliable: sh.reliable, on: sh.on, times: sh.times },
  };
}

/** Pose a (visible) game player from the recording at video time t; false outside the recording */
export function applyRecording(actor: ProceduralCharacter, rec: PuppetRecording, t: number): boolean {
  if (rec.frames.length === 0) return false;
  const tc = Math.max(rec.frames[0].t, Math.min(rec.frames[rec.frames.length - 1].t, t));
  const { i, k } = frameAt(rec, tc);
  const a = rec.frames[i];
  const b = rec.frames[Math.min(rec.frames.length - 1, i + 1)];
  actor.applyReplaySnapshot(a.snap, b.snap, k);
  actor.pos.set(a.snap.x + (b.snap.x - a.snap.x) * k, 0, a.snap.z + (b.snap.z - a.snap.z) * k);
  actor.vel.set((b.snap.x - a.snap.x) * rec.recordHz, 0, (b.snap.z - a.snap.z) * rec.recordHz);
  actor.facingYaw = a.snap.facingYaw;
  return t >= rec.frames[0].t - 1e-6 && t <= rec.frames[rec.frames.length - 1].t + 1e-6;
}

// ------------------------------------------------------------------ ghost markers (3D court)

class GhostMarkers {
  public readonly root = new THREE.Group();
  private path: THREE.Line | null = null;
  private prints: THREE.Mesh[] = [];
  private now: THREE.Mesh;
  private readonly mats = {
    path: new THREE.LineBasicMaterial({ color: 0x00e5ff, transparent: true, opacity: 0.85, depthTest: false }),
    L: new THREE.MeshBasicMaterial({ color: 0x22c55e, transparent: true, opacity: 0.8, depthTest: false, side: THREE.DoubleSide }),
    R: new THREE.MeshBasicMaterial({ color: 0x3b82f6, transparent: true, opacity: 0.8, depthTest: false, side: THREE.DoubleSide }),
    now: new THREE.MeshBasicMaterial({ color: 0x00e5ff, transparent: true, opacity: 0.9, depthTest: false, side: THREE.DoubleSide }),
  };
  private printGeo = new THREE.CircleGeometry(0.09, 20);
  private times: number[] = [];

  constructor() {
    this.root.name = 'VideoMatchGhost';
    this.root.renderOrder = 998;
    this.now = new THREE.Mesh(new THREE.RingGeometry(0.16, 0.22, 32), this.mats.now);
    this.now.rotation.x = -Math.PI / 2;
    this.now.renderOrder = 999;
    this.root.add(this.now);
  }

  public build(track: NormTrack, p: NormPlayer): void {
    this.clear();
    const pts: THREE.Vector3[] = [];
    for (let i = 0; i < p.t.length; i++) {
      if (Number.isFinite(p.pelvis.x[i])) pts.push(new THREE.Vector3(p.pelvis.x[i], 0.015, p.pelvis.z[i]));
    }
    if (pts.length >= 2) {
      this.path = new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), this.mats.path);
      this.path.renderOrder = 998;
      this.path.frustumCulled = false;
      this.root.add(this.path);
    }
    for (const e of videoTouchdowns(track, p).steps) {
      const m = new THREE.Mesh(this.printGeo, e.foot === 'L' ? this.mats.L : this.mats.R);
      m.rotation.x = -Math.PI / 2;
      m.position.set(e.x, 0.02, e.z);
      m.renderOrder = 999;
      this.root.add(m);
      this.prints.push(m);
      this.times.push(e.t);
    }
  }

  public update(p: NormPlayer | null, t: number): void {
    const s = p ? samplePlayer(p, t) : null;
    this.now.visible = Boolean(s?.pelvis);
    if (s?.pelvis) this.now.position.set(s.pelvis[0], 0.025, s.pelvis[1]);
    // footprints: full for the last 1.5 s, faint otherwise
    this.prints.forEach((m, i) => {
      const age = t - this.times[i];
      m.scale.setScalar(age >= 0 && age < 1.5 ? 1.25 : 0.8);
      m.visible = age > -3 && age < 6;
    });
  }

  public clear(): void {
    if (this.path) {
      this.path.geometry.dispose();
      this.root.remove(this.path);
      this.path = null;
    }
    for (const m of this.prints) this.root.remove(m);
    this.prints = [];
    this.times = [];
  }

  public dispose(): void {
    this.clear();
    this.root.removeFromParent();
    this.printGeo.dispose();
    this.now.geometry.dispose();
    Object.values(this.mats).forEach((m) => m.dispose());
  }
}

// ------------------------------------------------------------------ plugin

/** Short labels for the panel (Traditional Chinese UI, as the game's) */
const L = {
  title: '球員對照（影片軌跡）',
  trackPlayer: '影片球員',
  gamePlayer: '遊戲球員',
  follow: '跟隨影片路徑',
  ghost: '場上顯示影片軌跡',
  mode: '移動方式',
  path: '骨盆照影片走（主要比較）',
  steer: '遊戲移動模型追影片',
  footwork: '用遊戲步法規劃',
  strokes: '擊球點揮拍',
  strokesAuto: '自動（擊球點可靠才揮）',
  strokesOn: '開（只用合理的擊球點）',
  strokesOff: '關',
  rebuild: '重新模擬',
};

export class PuppetDriverPlugin implements VideoMatchPlugin {
  public readonly name = 'track-puppet';
  public options: PuppetOptions = { ...DEFAULT_PUPPET_OPTIONS };
  public follow = true;
  public ghost = true;
  public normaliseOptions: NormaliseOptions = {};
  private ctx: VideoMatchContext | null = null;
  private box: HTMLElement | null = null;
  private status: HTMLElement | null = null;
  private selTrack: HTMLSelectElement | null = null;
  private selGame: HTMLSelectElement | null = null;
  private selStrokes: HTMLSelectElement | null = null;
  private gameActorId: string | null = null;
  private markers: GhostMarkers | null = null;
  private puppetActor: ProceduralCharacter | null = null;
  private autoStartPending = false;
  /** Start a match automatically when a track is loaded and the game has no match (menu / no players) */
  public autoStartMatch = true;

  public attach(ctx: VideoMatchContext): void {
    this.ctx = ctx;
    this.buildPanel(ctx);
    const api = vmApi();
    api.puppet = {
      rebuild: (o?: Partial<PuppetOptions> & { follow?: boolean; ghost?: boolean; trackPlayer?: string; gamePlayer?: string }) => this.configure(o ?? {}),
      recording: () => vmShared.rec,
      options: () => ({ ...this.options, follow: this.follow, ghost: this.ghost, trackPlayer: vmShared.player?.id ?? null, gamePlayer: this.gameActorId }),
      summary: () => this.summary(),
    };
    if (ctx.track) this.onTrack(ctx, ctx.track);
  }

  public onTrack(ctx: VideoMatchContext, track: TrackFile | null): void {
    this.ctx = ctx;
    if (!track) {
      vmShared.track = null;
      vmShared.player = null;
      vmShared.rec = null;
      bumpShared();
      this.releasePuppet();
      this.markers?.clear();
      this.refreshSelects();
      return;
    }
    try {
      vmShared.track = normaliseTrack(track, this.normaliseOptions);
    } catch (e) {
      ctx.log(`track: ${(e as Error).message}`);
      vmShared.track = null;
      bumpShared();
      return;
    }
    for (const w of vmShared.track.warnings) ctx.log(`track: ${w}`);
    const players = vmShared.track.players;
    vmShared.player = players.find((p) => p.side === 'near') ?? players[0] ?? null;
    this.gameActorId = null;
    // the game still shows its menu (or has no players): start an AI match of the track's discipline and
    // enter the sandbox, so loading a track is enough
    this.autoStartPending = this.ctx?.game?.phase === 'menu';
    this.refreshSelects();
    this.rebuild();
  }

  public onFrame(ctx: VideoMatchContext): void {
    const t = ctx.videoTime();
    const game = ctx.game;
    const rec = vmShared.rec;
    if (this.follow && rec) {
      const actor = this.getGameActor();
      if (actor) {
        if (this.puppetActor && this.puppetActor !== actor) this.releasePuppet();
        if (typeof game?.setVideoMatchSandbox === 'function' && !game.videoMatchSandbox) game.setVideoMatchSandbox(true);
        game?.videoMatchPuppets?.add(actor.id);
        this.puppetActor = actor;
        applyRecording(actor, rec, t);
      }
    } else if (this.puppetActor) {
      this.releasePuppet();
    }
    if (this.ghost && vmShared.player) {
      if (!this.markers) {
        this.markers = new GhostMarkers();
        const scene = typeof game?.getScene === 'function' ? game.getScene() : null;
        scene?.add(this.markers.root);
        if (vmShared.track) this.markers.build(vmShared.track, vmShared.player);
      }
      this.markers.root.visible = true;
      this.markers.update(vmShared.player, t);
    } else if (this.markers) {
      this.markers.root.visible = false;
    }
    vmShared.showGhost = this.ghost;
  }

  public detach(): void {
    this.releasePuppet();
    const game = this.ctx?.game;
    if (typeof game?.setVideoMatchSandbox === 'function') game.setVideoMatchSandbox(false);
    this.markers?.dispose();
    this.markers = null;
    this.box?.remove();
    this.box = null;
    this.ctx = null;
  }

  /** Change options / players and rebuild the recording (also window.__island.videoMatch.puppet.rebuild) */
  public configure(o: Partial<PuppetOptions> & { follow?: boolean; ghost?: boolean; trackPlayer?: string; gamePlayer?: string }): PuppetRecording | null {
    const { follow, ghost, trackPlayer, gamePlayer, ...rest } = o;
    if (follow !== undefined) this.follow = follow;
    if (ghost !== undefined) this.ghost = ghost;
    if (trackPlayer && vmShared.track) vmShared.player = findPlayer(vmShared.track, trackPlayer) ?? vmShared.player;
    if (gamePlayer) this.gameActorId = gamePlayer;
    this.options = { ...this.options, ...rest };
    this.refreshSelects();
    return this.rebuild();
  }

  public rebuild(): PuppetRecording | null {
    const ctx = this.ctx;
    const track = vmShared.track;
    const player = vmShared.player;
    if (!ctx || !track || !player) return null;
    let actor = this.getGameActor();
    if (!actor || this.autoStartPending) {
      this.autoStartPending = false;
      actor = this.autoStart(track, player) ?? actor;
    }
    if (!actor) {
      ctx.log('puppet: no game player (start a match first)');
      return null;
    }
    this.releasePuppet();
    try {
      vmShared.rec = recordPuppet(track, player, actor, this.options);
    } catch (e) {
      ctx.log(`puppet: simulation failed: ${(e as Error).message}`);
      vmShared.rec = null;
    }
    bumpShared();
    if (this.markers && vmShared.track && vmShared.player) this.markers.build(vmShared.track, vmShared.player);
    const r = vmShared.rec;
    if (r?.palette && r.palette.gender !== actor.palette.gender) {
      ctx.log(`puppet: 影片球員性別和遊戲球員不同，模擬改用 ${r.palette.name}（${r.palette.gender === 'M' ? '男' : '女'}）的體型；畫面上的遊戲球員仍是原本那位`);
    }
    if (r) {
      ctx.log(
        `puppet: ${player.id} -> ${actor.id}, ${r.mode}, ${(r.t1 - r.t0).toFixed(2)} s in ${r.buildMs.toFixed(0)} ms, ` +
          `${r.steps.length} game steps, ${r.strokes.length} swings`
      );
    }
    this.setStatus();
    return r;
  }

  /** Start an AI-vs-AI singles match of the track's discipline and enter the sandbox; returns the actor */
  private autoStart(track: NormTrack, player: NormPlayer): ProceduralCharacter | null {
    const game = this.ctx?.game;
    if (!this.autoStartMatch || typeof game?.startMatch !== 'function') return null;
    const discipline = disciplineForTrack(track, player);
    try {
      game.startMatch({ controlMode: 'ai_vs_ai', discipline });
      if (typeof game.setVideoMatchSandbox === 'function') game.setVideoMatchSandbox(true);
      this.ctx?.log(`puppet: 自動開始 ${discipline} 對打（沙盒），因為載入軌跡時遊戲還沒有比賽`);
    } catch (e) {
      this.ctx?.log(`puppet: 無法自動開始比賽：${(e as Error).message}`);
      return null;
    }
    this.gameActorId = null;
    this.refreshSelects();
    return this.getGameActor();
  }

  public summary(): Record<string, unknown> {
    const r = vmShared.rec;
    return {
      trackPlayer: vmShared.player?.id ?? null,
      gamePlayer: this.gameActorId ?? this.getGameActor()?.id ?? null,
      follow: this.follow,
      ghost: this.ghost,
      options: { ...this.options },
      recording: r
        ? {
            mode: r.mode, t0: r.t0, t1: r.t1, frames: r.frames.length, steps: r.steps.length, strokes: r.strokes, buildMs: r.buildMs,
            pathSmooth: r.pathSmooth, palette: r.palette, hits: r.hits,
          }
        : null,
    };
  }

  private getGameActor(): ProceduralCharacter | null {
    const game = this.ctx?.game;
    const players: ProceduralCharacter[] = typeof game?.getPlayers === 'function' ? game.getPlayers() : [];
    if (players.length === 0) return null;
    if (this.gameActorId) {
      const a = players.find((p) => p.id === this.gameActorId);
      if (a) return a;
    }
    const side = vmShared.player?.side ?? 'near';
    return players.find((p) => p.team === side && p.slotIndex === 0) ?? players.find((p) => p.team === side) ?? players[0];
  }

  private releasePuppet(): void {
    const game = this.ctx?.game;
    if (this.puppetActor) {
      game?.videoMatchPuppets?.delete(this.puppetActor.id);
      this.puppetActor.resetPose(this.puppetActor.pos.x, this.puppetActor.pos.z);
      this.puppetActor = null;
    }
  }

  // --- panel

  private buildPanel(ctx: VideoMatchContext): void {
    const box = document.createElement('div');
    box.className = 'vm-plugin vm-puppet';
    box.style.cssText = 'margin:6px 0;padding:6px;border:1px solid rgba(255,255,255,.18);font:12px/1.5 system-ui,sans-serif';
    const h = document.createElement('div');
    h.textContent = L.title;
    h.style.fontWeight = '600';
    box.appendChild(h);
    const row = (label: string, el: HTMLElement) => {
      const r = document.createElement('label');
      r.style.cssText = 'display:flex;gap:6px;align-items:center;margin:2px 0';
      const s = document.createElement('span');
      s.textContent = label;
      r.append(s, el);
      box.appendChild(r);
      return el;
    };
    this.selTrack = row(L.trackPlayer, document.createElement('select')) as HTMLSelectElement;
    this.selTrack.onchange = () => this.configure({ trackPlayer: this.selTrack!.value });
    this.selGame = row(L.gamePlayer, document.createElement('select')) as HTMLSelectElement;
    this.selGame.onchange = () => this.configure({ gamePlayer: this.selGame!.value });
    const cb = (label: string, get: () => boolean, set: (v: boolean) => void, rebuild: boolean) => {
      const i = document.createElement('input');
      i.type = 'checkbox';
      i.checked = get();
      i.onchange = () => {
        set(i.checked);
        if (rebuild) this.rebuild();
      };
      row(label, i);
    };
    cb(L.follow, () => this.follow, (v) => (this.follow = v), false);
    cb(L.ghost, () => this.ghost, (v) => (this.ghost = v), false);
    const mode = row(L.mode, document.createElement('select')) as HTMLSelectElement;
    for (const [v, t] of [['path', L.path], ['steer', L.steer]]) {
      const op = document.createElement('option');
      op.value = v;
      op.textContent = t;
      mode.appendChild(op);
    }
    mode.value = this.options.mode;
    mode.onchange = () => this.configure({ mode: mode.value as FollowMode });
    cb(L.footwork, () => this.options.footwork, (v) => (this.options.footwork = v), true);
    const st = row(L.strokes, document.createElement('select')) as HTMLSelectElement;
    for (const [v, t] of [['auto', L.strokesAuto], ['on', L.strokesOn], ['off', L.strokesOff]]) {
      const op = document.createElement('option');
      op.value = v;
      op.textContent = t;
      st.appendChild(op);
    }
    st.value = this.options.strokes === 'auto' ? 'auto' : this.options.strokes ? 'on' : 'off';
    st.onchange = () => this.configure({ strokes: st.value === 'auto' ? 'auto' : st.value === 'on' });
    this.selStrokes = st;
    const btn = document.createElement('button');
    btn.textContent = L.rebuild;
    btn.onclick = () => this.rebuild();
    box.appendChild(btn);
    this.status = document.createElement('div');
    this.status.style.cssText = 'opacity:.8;white-space:pre-wrap';
    box.appendChild(this.status);
    ctx.panel.appendChild(box);
    this.box = box;
    this.refreshSelects();
  }

  private refreshSelects(): void {
    if (this.selTrack) {
      this.selTrack.innerHTML = '';
      for (const p of vmShared.track?.players ?? []) {
        const op = document.createElement('option');
        op.value = p.id;
        op.textContent = `${p.id} (${p.side === 'near' ? '近場' : '遠場'})`;
        this.selTrack.appendChild(op);
      }
      if (vmShared.player) this.selTrack.value = vmShared.player.id;
    }
    if (this.selGame) {
      const game = this.ctx?.game;
      const players: ProceduralCharacter[] = typeof game?.getPlayers === 'function' ? game.getPlayers() : [];
      this.selGame.innerHTML = '';
      for (const p of players) {
        const op = document.createElement('option');
        op.value = p.id;
        op.textContent = `${p.id} ${p.palette.shortName ?? ''}`;
        this.selGame.appendChild(op);
      }
      const a = this.getGameActor();
      if (a) this.selGame.value = a.id;
    }
  }

  private setStatus(): void {
    if (!this.status) return;
    const r = vmShared.rec;
    this.status.textContent = r
      ? `${r.mode} · ${(r.t1 - r.t0).toFixed(1)} s · ${r.frames.length} 姿勢 · 遊戲落步 ${r.steps.length} · 揮拍 ${r.strokes.length}` +
        (r.hits && r.hits.raw ? `（擊球點 ${r.hits.raw} 個${r.hits.reliable ? `，合理 ${r.hits.times.length}` : '，看起來不可靠'}）` : '') +
        ` · 路徑平滑 ±${(r.pathSmooth ?? 0.1).toFixed(2)} 秒 · ${r.buildMs.toFixed(0)} ms`
      : '';
  }
}
