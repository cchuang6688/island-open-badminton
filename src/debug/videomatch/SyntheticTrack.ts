/**
 * Synthetic TrackFile from the game's own motion (tests and a no-video self-check of the shell):
 * joint world positions projected through a known camera become the 33 BlazePose landmarks, the rig
 * root becomes the court pelvis point, the ankles' ground positions the ankle points, foot landings
 * step_land events and the swings' contacts hit events.
 *
 * The source is a list of JointSamples (t, joints, root, optional foot landings / hits): either a puppet
 * recording (recordingSamples) or anything else that can read ProceduralCharacter.getMotionProbe(true).
 */
import type { CourtPointPx, Landmark2D, TrackEvent, TrackFile, TrackPlayerFrame } from './types';
import { BP } from './MetricsMath';
import type { StepLike } from './MetricsMath';
import { GAME_JOINTS, type GameJoint, type PuppetRecording, type XYZ } from './VmShared';

export type Projector = (x: number, y: number, z: number) => { u: number; v: number } | null;

export interface JointSample {
  t: number;
  joints: Record<GameJoint, XYZ>;
  /** Court position of the body (ProceduralCharacter.pos) */
  root: { x: number; z: number };
}

/** Court landmarks of tools/m6-auto/court_homography.COURT_POINTS used for the synthetic court_px */
export const SYNTH_COURT_POINTS: Array<[string, number, number]> = [
  ['near_left', -3.05, 6.7],
  ['near_right', 3.05, 6.7],
  ['far_left', -3.05, -6.7],
  ['far_right', 3.05, -6.7],
  ['near_short_service_centre', 0, 1.98],
  ['far_short_service_centre', 0, -1.98],
  ['net_left_doubles', -3.05, 0],
  ['net_right_doubles', 3.05, 0],
  ['near_long_service_left_doubles', -3.05, 5.94],
  ['near_long_service_right_doubles', 3.05, 5.94],
];

export function recordingSamples(rec: PuppetRecording): JointSample[] {
  return rec.frames.map((f) => {
    const joints = {} as Record<GameJoint, XYZ>;
    GAME_JOINTS.forEach((n, m) => (joints[n] = { x: f.joints[m * 3], y: f.joints[m * 3 + 1], z: f.joints[m * 3 + 2] }));
    return { t: f.t, joints, root: { x: f.snap.x, z: f.snap.z } };
  });
}

/** 33 BlazePose-ordered landmarks from projected rig joints (face points around the head, hands at the wrists) */
export function landmarksFromJoints(j: Record<GameJoint, XYZ>, project: Projector): Landmark2D[] | null {
  const P = (p: XYZ, dx = 0, dy = 0, dz = 0): Landmark2D => {
    const q = project(p.x + dx, p.y + dy, p.z + dz);
    return q && Number.isFinite(q.u) && Number.isFinite(q.v) ? [q.u, q.v, 0.99] : [NaN, NaN, 0];
  };
  const kp: Landmark2D[] = new Array(33);
  const head = j.head;
  for (let i = 0; i <= 10; i++) kp[i] = P(head, 0, -0.05 + (i % 3) * 0.02, 0);
  kp[BP.lSh] = P(j.lShoulder);
  kp[BP.rSh] = P(j.rShoulder);
  kp[BP.lEl] = P(j.lElbow);
  kp[BP.rEl] = P(j.rElbow);
  kp[BP.lWr] = P(j.lHand);
  kp[BP.rWr] = P(j.rWrist);
  for (const i of [17, 19, 21]) kp[i] = kp[BP.lWr];
  for (const i of [18, 20, 22]) kp[i] = kp[BP.rWr];
  kp[BP.lHip] = P(j.lHip);
  kp[BP.rHip] = P(j.rHip);
  kp[BP.lKnee] = P(j.lKnee);
  kp[BP.rKnee] = P(j.rKnee);
  kp[BP.lAnk] = P(j.lAnkle);
  kp[BP.rAnk] = P(j.rAnkle);
  kp[BP.lHeel] = P(j.lSole);
  kp[BP.rHeel] = P(j.rSole);
  kp[BP.lToe] = P(j.lSole, 0, 0, 0);
  kp[BP.rToe] = P(j.rSole, 0, 0, 0);
  return kp.every((l) => !Number.isFinite(l[0])) ? null : kp;
}

export interface SyntheticOptions {
  fps?: number;
  width: number;
  height: number;
  id?: string;
  side: 'near' | 'far';
  gender?: 'M' | 'W';
  t0?: number;
  t1?: number;
  /** Shift the landmarks' time by this (s): kp(t) = pose(t - kpDelay); for lag tests */
  kpDelay?: number;
  /** Scale the court path about its mean (pelvis + ankles + steps), for speed / stride tests */
  pathScale?: number;
  steps?: StepLike[];
  hits?: number[];
  title?: string;
}

function sampleAt(samples: JointSample[], t: number): JointSample | null {
  const n = samples.length;
  if (n === 0 || t < samples[0].t - 1e-9 || t > samples[n - 1].t + 1e-9) return null;
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const m = (lo + hi) >> 1;
    if (samples[m].t <= t) lo = m;
    else hi = m;
  }
  const a = samples[lo];
  const b = samples[hi];
  const k = b.t > a.t ? Math.max(0, Math.min(1, (t - a.t) / (b.t - a.t))) : 0;
  const joints = {} as Record<GameJoint, XYZ>;
  for (const name of GAME_JOINTS) {
    const p = a.joints[name];
    const q = b.joints[name];
    joints[name] = { x: p.x + (q.x - p.x) * k, y: p.y + (q.y - p.y) * k, z: p.z + (q.z - p.z) * k };
  }
  return { t, joints, root: { x: a.root.x + (b.root.x - a.root.x) * k, z: a.root.z + (b.root.z - a.root.z) * k } };
}

export function syntheticTrack(samples: JointSample[], project: Projector, o: SyntheticOptions): TrackFile {
  const fps = o.fps ?? 30;
  const id = o.id ?? `${o.side}-synthetic`;
  const t0 = o.t0 ?? samples[0].t;
  const t1 = o.t1 ?? samples[samples.length - 1].t;
  const delay = o.kpDelay ?? 0;
  const sc = o.pathScale ?? 1;
  // path scaling centre: mean root position
  let cx = 0;
  let cz = 0;
  for (const s of samples) {
    cx += s.root.x;
    cz += s.root.z;
  }
  cx /= Math.max(1, samples.length);
  cz /= Math.max(1, samples.length);
  const S = (x: number, z: number): [number, number] => [cx + (x - cx) * sc, cz + (z - cz) * sc];

  const frames: TrackPlayerFrame[] = [];
  const nF = Math.floor((t1 - t0) * fps + 1e-6);
  for (let f = 0; f <= nF; f++) {
    const t = t0 + f / fps;
    const s = sampleAt(samples, t);
    const sk = sampleAt(samples, t - delay) ?? s;
    if (!s) continue;
    frames.push({
      t,
      conf: 0.95,
      kp: sk ? landmarksFromJoints(sk.joints, project) : null,
      pelvis: S(s.root.x, s.root.z),
      lAnkle: S(s.joints.lAnkle.x, s.joints.lAnkle.z),
      rAnkle: S(s.joints.rAnkle.x, s.joints.rAnkle.z),
      lContact: S(s.joints.lSole.x, s.joints.lSole.z),
      rContact: S(s.joints.rSole.x, s.joints.rSole.z),
    });
  }
  const events: TrackEvent[] = [];
  for (const e of o.steps ?? []) {
    if (e.t < t0 || e.t > t1) continue;
    const [x, z] = S(e.x, e.z);
    events.push({ t: e.t, player: id, type: 'step_land', foot: e.foot, x, z });
  }
  for (const th of o.hits ?? []) if (th >= t0 && th <= t1) events.push({ t: th, player: id, type: 'hit' });
  events.sort((a, b) => a.t - b.t);
  const court_px: CourtPointPx[] = [];
  for (const [name, x, z] of SYNTH_COURT_POINTS) {
    const q = project(x, 0, z);
    if (q) court_px.push({ name, u: q.u, v: q.v });
  }
  return {
    format: 'island-video-track',
    version: 1,
    video: { fps, width: o.width, height: o.height, title: o.title ?? 'synthetic (game motion)' },
    court_px,
    homography: null,
    players: [{ id, side: o.side, gender: o.gender, frames }],
    events,
    notes: `synthetic: kpDelay=${delay} pathScale=${sc}`,
  };
}
