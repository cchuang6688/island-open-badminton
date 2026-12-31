/**
 * State shared by the video-match track plugins (PuppetDriver, PoseOverlay2D, MatchMetrics).
 * The shell only talks to the plugins through types.ts; the plugins talk to each other through this.
 */
import type { PlayerReplaySnapshot } from '../../characters/ProceduralCharacter';
import type { StepLike } from './MetricsMath';
import type { NormPlayer, NormTrack } from './TrackFormat';

export type XYZ = { x: number; y: number; z: number };

/** Joint names of ProceduralCharacter.getMotionProbe(true).joints */
export const GAME_JOINTS = [
  'pelvis', 'chest', 'neck', 'head',
  'lShoulder', 'lElbow', 'lHand', 'rShoulder', 'rElbow', 'rWrist', 'racketBase', 'racketTip',
  'lHip', 'lKnee', 'lAnkle', 'lSole', 'rHip', 'rKnee', 'rAnkle', 'rSole',
] as const;
export type GameJoint = (typeof GAME_JOINTS)[number];

export interface GameFrame {
  t: number;
  snap: PlayerReplaySnapshot;
  /** Joint world positions, GAME_JOINTS order, flattened x,y,z */
  joints: Float32Array;
  state: string;
  lLocked: boolean;
  rLocked: boolean;
}

export interface PuppetRecording {
  trackPlayerId: string;
  gameActorId: string;
  mode: string;
  hz: number;
  recordHz: number;
  t0: number;
  t1: number;
  frames: GameFrame[];
  /** Foot landings of the game rig (a foot that finished its step), video time */
  steps: StepLike[];
  /** Strokes started by the puppet at the track's hit events */
  strokes: Array<{ t: number; tHit: number; shotType: string; contactY: number; isBackhand: boolean }>;
  /** Wall time to build (ms) */
  buildMs: number;
  version: number;
  /** Half window (s) of the pelvis path fit the puppet followed */
  pathSmooth?: number;
  /** Body that was simulated (preset short name, gender) */
  palette?: { name: string; gender: string };
  /** Track hit events: how many, whether they looked reliable, whether the puppet swung, the times used */
  hits?: { raw: number; used: number; reliable: boolean; on: boolean; times: number[] };
}

export const vmShared: {
  track: NormTrack | null;
  player: NormPlayer | null;
  rec: PuppetRecording | null;
  /** Bumped whenever track / player / recording change */
  version: number;
  showGhost: boolean;
} = { track: null, player: null, rec: null, version: 0, showGhost: true };

export function bumpShared(): void {
  vmShared.version++;
}

/** Interpolated joint world positions of a recording at video time t (null outside the recording) */
export function jointsAt(rec: PuppetRecording | null, t: number): Record<GameJoint, XYZ> | null {
  if (!rec || rec.frames.length === 0) return null;
  const fr = rec.frames;
  if (t < fr[0].t - 1e-6 || t > fr[fr.length - 1].t + 1e-6) return null;
  const { i, k } = frameAt(rec, t);
  const a = fr[i].joints;
  const b = fr[Math.min(fr.length - 1, i + 1)].joints;
  const out = {} as Record<GameJoint, XYZ>;
  GAME_JOINTS.forEach((name, m) => {
    const o = m * 3;
    out[name] = { x: a[o] + (b[o] - a[o]) * k, y: a[o + 1] + (b[o + 1] - a[o + 1]) * k, z: a[o + 2] + (b[o + 2] - a[o + 2]) * k };
  });
  return out;
}

/** Frame index at or before t and the fraction to the next frame (frames are uniform at recordHz) */
export function frameAt(rec: PuppetRecording, t: number): { i: number; k: number } {
  const fr = rec.frames;
  const n = fr.length;
  const f = (t - fr[0].t) * rec.recordHz;
  const i = Math.max(0, Math.min(n - 1, Math.floor(f)));
  const k = i >= n - 1 ? 0 : Math.max(0, Math.min(1, f - i));
  return { i, k };
}

export interface VideoMatchApi {
  [k: string]: unknown;
}

/** window.__island.videoMatch (created on first use, keeps other keys of window.__island) */
export function vmApi(): VideoMatchApi {
  const w = window as unknown as { __island?: Record<string, unknown> };
  const island = (w.__island ??= {});
  return (island.videoMatch ??= {}) as VideoMatchApi;
}
