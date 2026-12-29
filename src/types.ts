import * as THREE from 'three';

export type Discipline = 'WS' | 'MS' | 'WD' | 'MD' | 'XD';
export type VenueId = 'japan-open' | 'finals-night' | 'school-gym' | 'sakura-seaside';
export type ControlMode = 'hybrid' | 'keyboard' | 'mouse' | 'ai_vs_ai';
export type CameraMode = 'dynamic' | 'broadcast' | 'isometric';
export type Difficulty = 'rookie' | 'club' | 'open';
export type TeamSide = 'near' | 'far';
export type ShotType = 'serve' | 'clear' | 'drop' | 'smash' | 'drive' | 'net' | 'lift';
export type HitQuality = 'perfect' | 'good' | 'stretch' | 'late';
export type ServiceBox = 'right' | 'left';
/** 'sim' = measured elite speeds; 'arcade' = same trajectory shapes, fastest strokes scaled down for playability */
export type RealismMode = 'sim' | 'arcade';

export interface MatchConfig {
  discipline: Discipline;
  venue: VenueId;
  controlMode: ControlMode;
  cameraMode: CameraMode;
  difficulty: Difficulty;
  pointsToWin: 7 | 11 | 21;
  setsToWin: 1 | 2;
  cinematicHud: boolean;
  showcase45?: boolean;
  soundEnabled: boolean;
  realism?: RealismMode;
}

/** One point of the predicted shuttle trajectory (flight time t is measured from launch) */
export interface PredictionSample {
  t: number;
  x: number;
  y: number;
  z: number;
  vy: number;
  hSpeed: number;
}

export interface ShuttlePrediction {
  landX: number;
  landZ: number;
  timeToLand: number;
  netCrossX: number;
  netCrossY: number;
  willHitNet: boolean;
  interceptPoint: THREE.Vector3;
  interceptTime: number;
  peakY: number;
  /** Trajectory samples every ~24 ms from launch until landing (used for contact planning) */
  samples: PredictionSample[];
  /** Flight time already elapsed when this prediction was computed (re-predictions after net cord) */
  t0: number;
}

export interface RacketFaceContact {
  /** Vertical racket-face tilt in degrees: positive = open/upward (仰拍), negative = closed/downward (壓拍) */
  pitchDeg: number;
  /** Horizontal racket-face angle relative to net normal in degrees (negative = left, positive = right) */
  yawDeg: number;
  /** True when struck with an underhand stroke (front-court lifts, net hairpins, low saves) */
  isUnderhand: boolean;
  /** Slice / cross-court cut intensity (-1..1) affecting lateral curve and net tumble */
  sliceFactor: number;
  /** Unit normal of the racket stringbed pointing in the launch direction */
  faceNormal: THREE.Vector3;
  /** Concise Chinese badge describing face angle (e.g. '仰拍 +36°' / '壓拍 -12°') */
  angleBadge: string;
}

export interface ShotEvent {
  hitterId: string;
  team: TeamSide;
  shotType: ShotType;
  quality: HitQuality;
  origin: THREE.Vector3;
  velocity: THREE.Vector3;
  targetX: number;
  targetZ: number;
  isJumpSmash: boolean;
  isDive: boolean;
  speedKmh: number;
  faceContact: RacketFaceContact;
}

export interface PointEndInfo {
  winner: TeamSide;
  reason: 'in' | 'out' | 'net' | 'service_fault';
  landX: number;
  landZ: number;
  rallyLength: number;
  wasNetCord: boolean;
  isGamePoint: boolean;
  isMatchPoint: boolean;
  setWonBy: TeamSide | null;
  matchWonBy: TeamSide | null;
}

export interface CharacterPalette {
  name: string;
  shortName: string;
  gender: 'F' | 'M';
  skin: number;
  hair: number;
  hairStyle: 'ponytail' | 'bob' | 'short' | 'spiky';
  headband?: number;
  jersey: number;
  jerseyTrim: number;
  bottom: number;
  bottomTrim: number;
  isSkirt: boolean;
  shoes: number;
  racketFrame: number;
}

export type MatchPhase =
  | 'menu'
  | 'serve_ready'
  | 'rally'
  | 'point_celebration'
  | 'set_break'
  | 'match_over';
