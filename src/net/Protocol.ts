// Online play Phase 3: game messages between the host (runs the match) and the guest (sends input).
// All messages are JSON strings with a `t` field. ClockSync owns t:'ping' / t:'pong'.
//
//  guest -> host   reliable    hello, shot, split
//                  unreliable  in (input state, ~30 Hz)
//  host  -> guest  reliable    welcome, start, ev (launch / reset / point / banner / net), ui
//                  unreliable  snap (players + shuttle, 30 Hz)
//
// Vectors a player's input refers to are in that player's own frame (own half +z), see game/PlayerController.
import type { PlayerReplaySnapshot } from '../characters/ProceduralCharacter';
import type { HitQuality, MatchConfig, MatchPhase, PointEndInfo, ShotType, TeamSide } from '../types';
import type { ScoreSnapshot } from '../game/RulesEngine';
import type { ControllerAim, HumanControlMode } from '../game/PlayerController';
import type { QueuedShotCommand, TouchTimingGrade } from '../input/InputManager';

/** Bumped when the game messages change shape (separate from the signalling version) */
export const GAME_PROTOCOL_VERSION = 1;

/** Host sends players / shuttle snapshots this often (every 2nd 60 Hz step) */
export const SNAPSHOT_HZ = 30;
/** Guest sends its input state this often (presses go out at once on the reliable channel) */
export const INPUT_HZ = 30;
/** Guest shows the host's world this far in the past (ms), so two snapshots bracket the render time */
export const INTERP_DELAY_MS = 70;

export type WireAim = ['m', number, number] | ['t', number, number] | null;

export interface HelloMsg {
  t: 'hello';
  v: number;
  build: string;
}
export interface WelcomeMsg {
  t: 'welcome';
  v: number;
  build: string;
  ok: boolean;
  reason?: string;
}
export interface InputMsg {
  t: 'in';
  s: number;
  md: HumanControlMode;
  m: [number, number];
  a: WireAim;
  ad: number;
  p: [number, number];
  h: 0 | 1;
}
export interface ShotMsg {
  t: 'shot';
  s: number;
  st: QueuedShotCommand['shotType'];
  j: 0 | 1;
  g: TouchTimingGrade | null;
  src: 'keyboard' | 'mouse' | 'touch' | null;
  /** Phase 4: contact the guest chose (flight clock, s) and that flight's launch time (host ms) */
  ct?: number;
  lh?: number;
}
export interface SplitMsg {
  t: 'split';
  s: number;
}

export interface StartMsg {
  t: 'start';
  cfg: Pick<MatchConfig, 'discipline' | 'venue' | 'difficulty' | 'pointsToWin' | 'setsToWin' | 'realism'>;
  guestTeam: TeamSide;
  guestSlot: 0 | 1;
  /** Host sim time (ms) when the match started */
  h: number;
}

/** A racket contact (or serve): the guest re-runs the same ShuttlePhysics from this state */
export interface LaunchEvent {
  k: 'launch';
  h: number;
  o: [number, number, number];
  v: [number, number, number];
  team: TeamSide;
  st: ShotType;
  sl: number;
  tum: 0 | 1;
  q: HitQuality;
  un: 0 | 1;
  fn: [number, number, number];
  bf: 0 | 1;
  js: 0 | 1;
  dv: 0 | 1;
  hitter: string;
  serve: 0 | 1;
}
export interface ResetEvent {
  k: 'reset';
  h: number;
  pos: [number, number, number];
  team: TeamSide;
}
export interface PointEvent {
  k: 'point';
  h: number;
  info: PointEndInfo;
  score: ScoreSnapshot;
}
export interface BannerEvent {
  k: 'banner';
  h: number;
  text: string;
  accent: 'gold' | 'emerald' | 'crimson' | 'sky';
  dur: number;
}
export type GameEvent = LaunchEvent | ResetEvent | PointEvent | BannerEvent;
export interface EventMsg {
  t: 'ev';
  e: GameEvent;
}

export interface UiMsg {
  t: 'ui';
  h: number;
  ph: MatchPhase;
  score: ScoreSnapshot;
  shot: { label: string; speedKmh: number; quality: HitQuality; angleBadge: string } | null;
}

export interface SnapMsg {
  t: 'snap';
  /** host sim time (ms) */
  h: number;
  /** last guest input sequence the host had applied */
  ack: number;
  /** per player: [id, stamina, ...pose] */
  p: Array<[string, number, ...number[]]>;
  /** shuttle position (check / serve hold) and active flag */
  sh: [number, number, number, 0 | 1];
  ph: MatchPhase;
}

export type GuestToHost = HelloMsg | InputMsg | ShotMsg | SplitMsg;
export type HostToGuest = WelcomeMsg | StartMsg | EventMsg | UiMsg | SnapMsg;

export function aimToWire(a: ControllerAim | null): WireAim {
  if (!a) return null;
  return a.kind === 'mouse' ? ['m', r3(a.x), r3(a.z)] : ['t', r3(a.x), r3(a.depth)];
}
export function aimFromWire(w: WireAim): ControllerAim | null {
  if (!w) return null;
  return w[0] === 'm' ? { kind: 'mouse', x: w[1], z: w[2] } : { kind: 'touch', x: w[1], depth: w[2] };
}

export function r3(v: number): number {
  return Math.round(v * 1000) / 1000;
}
function r4(v: number): number {
  return Math.round(v * 10000) / 10000;
}
export function v3(v: { x: number; y: number; z: number }): [number, number, number] {
  return [r4(v.x), r4(v.y), r4(v.z)];
}

// --- Pose codec: PlayerReplaySnapshot <-> flat number array (fixed key order) ---

const POSE_KEYS = [
  'x', 'z', 'facingYaw', 'bodyY', 'bodyPitch', 'bodyYaw', 'bodyRoll', 'torsoPitch', 'torsoYaw', 'torsoRoll',
  'headPitch', 'headYaw', 'lShX', 'lShY', 'lShZ', 'lElX', 'rShX', 'rShY', 'rShZ', 'rElX', 'rElY', 'rWristX',
  'rWristY', 'rWristZ', 'lHipX', 'lHipZ', 'lKneeX', 'lAnkleX', 'lAnkleY', 'lAnkleZ', 'rHipX', 'rHipZ', 'rKneeX',
  'rAnkleX', 'rAnkleY', 'rAnkleZ', 'ponytailX', 'ponytailZ',
] as const;
type PoseKey = (typeof POSE_KEYS)[number];

/** [flags, ...38 pose numbers, ...avatar layer quaternions] ; flags bit0 = highlight pose, bit1 = has layer */
export function encodePose(s: PlayerReplaySnapshot): number[] {
  const out: number[] = [(s.isHighlightPose ? 1 : 0) | (s.avatarLayer ? 2 : 0)];
  for (const k of POSE_KEYS) out.push(r4(s[k]));
  if (s.avatarLayer) for (const q of s.avatarLayer) out.push(r4(q));
  return out;
}

export function decodePose(id: string, arr: number[], offset = 0): PlayerReplaySnapshot {
  const flags = arr[offset];
  const snap = { id, isHighlightPose: (flags & 1) !== 0 } as PlayerReplaySnapshot;
  const rec = snap as unknown as Record<PoseKey, number>;
  for (let i = 0; i < POSE_KEYS.length; i++) rec[POSE_KEYS[i]] = arr[offset + 1 + i];
  if (flags & 2) snap.avatarLayer = arr.slice(offset + 1 + POSE_KEYS.length);
  return snap;
}

export function parseMsg<T>(data: string): T | null {
  try {
    const m = JSON.parse(data);
    return m && typeof m === 'object' && typeof m.t === 'string' ? (m as T) : null;
  } catch {
    return null;
  }
}
