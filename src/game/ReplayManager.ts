import * as THREE from 'three';
import { ShotType } from '../types';
import { PlayerReplaySnapshot, ProceduralCharacter } from '../characters/ProceduralCharacter';

export type ReplayEventKind = 'jump_smash' | 'dive' | 'black_flash' | 'net_cord' | 'smash';

export interface ReplayFrame {
  t: number; // elapsed sim time in seconds
  shuttlePos: THREE.Vector3;
  shuttleVel: THREE.Vector3;
  shuttleActive: boolean;
  shuttleTumbling: boolean;
  lastShotType: ShotType;
  players: PlayerReplaySnapshot[];
  highlightEvent?: ReplayEventKind;
  highlightPos?: THREE.Vector3;
}

export interface ReplayPlaybackState {
  active: boolean;
  progress: number; // 0..1
  rallyShots: number;
  headline: string;
  focusPos: THREE.Vector3;
  shuttlePos: THREE.Vector3;
  shuttleVel: THREE.Vector3;
  shuttleActive: boolean;
  shuttleTumbling: boolean;
  lastShotType: ShotType;
  trail: THREE.Vector3[];
  cameraSideSign: number;
}

/**
 * Rolling ring-buffer highlight replay system inspired by Badminton 27's
 * `REPLAY | RALLY HIGHLIGHTS` slow-motion courtside showcase:
 * - Records ~3.6 s of live rally frames (shuttle + exact post-IK player poses)
 * - Auto-triggers on highlight points (Jump Smash, Diving Save, Black Flash, Net-Cord Winner, or Rally >= 6)
 * - Also supports manual instant replay via hotkey `R`
 * - Plays back with dramatic variable slow-motion (0.22x right through the highlight contact, 0.38x elsewhere)
 */
export class ReplayManager {
  private frames: ReplayFrame[] = [];
  private readonly maxFrames = 220; // ~3.65 s at 60 fps
  private pendingEvent: { kind: ReplayEventKind; pos: THREE.Vector3 } | null = null;
  private rallyHadHighlight: ReplayEventKind | null = null;

  public active = false;
  private playTime = 0;
  private startT = 0;
  private endT = 0;
  private rallyShots = 0;
  private headline = 'RALLY HIGHLIGHTS';
  private focusAnchor = new THREE.Vector3(0, 1.1, 0);
  private cameraSideSign = 1;
  private trailBuf: THREE.Vector3[] = [];

  public resetRally(): void {
    this.frames.length = 0;
    this.pendingEvent = null;
    this.rallyHadHighlight = null;
    this.active = false;
  }

  public markHighlight(kind: ReplayEventKind, pos: THREE.Vector3): void {
    this.pendingEvent = { kind, pos: pos.clone() };
    // Priority: black_flash > dive > jump_smash > net_cord > smash
    const prio: Record<ReplayEventKind, number> = {
      black_flash: 5,
      dive: 4,
      jump_smash: 3,
      net_cord: 2,
      smash: 1,
    };
    if (!this.rallyHadHighlight || prio[kind] >= prio[this.rallyHadHighlight]) {
      this.rallyHadHighlight = kind;
    }
  }

  public recordFrame(params: {
    t: number;
    shuttlePos: THREE.Vector3;
    shuttleVel: THREE.Vector3;
    shuttleActive: boolean;
    shuttleTumbling: boolean;
    lastShotType: ShotType;
    players: ProceduralCharacter[];
  }): void {
    if (this.active) return;
    const frame: ReplayFrame = {
      t: params.t,
      shuttlePos: params.shuttlePos.clone(),
      shuttleVel: params.shuttleVel.clone(),
      shuttleActive: params.shuttleActive,
      shuttleTumbling: params.shuttleTumbling,
      lastShotType: params.lastShotType,
      players: params.players.map((p) => p.captureReplaySnapshot()),
    };
    if (this.pendingEvent) {
      frame.highlightEvent = this.pendingEvent.kind;
      frame.highlightPos = this.pendingEvent.pos.clone();
      this.pendingEvent = null;
    }
    this.frames.push(frame);
    if (this.frames.length > this.maxFrames) {
      this.frames.shift();
    }
  }

  public shouldAutoReplay(rallyLength: number, wasNetCord: boolean): boolean {
    if (this.frames.length < 36) return false;
    if (
      this.rallyHadHighlight === 'black_flash' ||
      this.rallyHadHighlight === 'dive' ||
      this.rallyHadHighlight === 'jump_smash'
    ) {
      return true;
    }
    if (wasNetCord) return true;
    return rallyLength >= 6;
  }

  public canReplay(): boolean {
    return this.frames.length >= 24;
  }

  public startReplay(rallyLength: number): boolean {
    if (!this.canReplay()) return false;
    const lastFrame = this.frames[this.frames.length - 1];
    this.endT = lastFrame.t;
    // Play back the decisive last ~2.2 seconds of the rally
    const windowSec = 2.25;
    this.startT = Math.max(this.frames[0].t, this.endT - windowSec);
    this.playTime = this.startT;
    this.rallyShots = Math.max(1, rallyLength);
    this.active = true;

    // Pick headline & primary focus point from the highest-priority highlight frame in the window
    let bestFrame: ReplayFrame | null = null;
    const prio: Record<ReplayEventKind, number> = {
      black_flash: 5,
      dive: 4,
      jump_smash: 3,
      net_cord: 2,
      smash: 1,
    };
    for (const f of this.frames) {
      if (f.t < this.startT || !f.highlightEvent) continue;
      if (!bestFrame || prio[f.highlightEvent] >= prio[bestFrame.highlightEvent!]) {
        bestFrame = f;
      }
    }

    if (bestFrame?.highlightEvent && bestFrame.highlightPos) {
      this.focusAnchor.copy(bestFrame.highlightPos);
      this.cameraSideSign = bestFrame.highlightPos.x >= 0 ? -1 : 1;
      switch (bestFrame.highlightEvent) {
        case 'black_flash':
          this.headline = 'BLACK FLASH HIGHLIGHT';
          break;
        case 'dive':
          this.headline = 'DIVING SAVE HIGHLIGHT';
          break;
        case 'jump_smash':
          this.headline = 'JUMP SMASH HIGHLIGHT';
          break;
        case 'net_cord':
          this.headline = 'NET CORD HIGHLIGHT';
          break;
        default:
          this.headline = 'RALLY HIGHLIGHTS';
          break;
      }
    } else {
      this.focusAnchor.set(lastFrame.shuttlePos.x * 0.5, 1.0, lastFrame.shuttlePos.z * 0.5);
      this.cameraSideSign = lastFrame.shuttlePos.x >= 0 ? -1 : 1;
      this.headline = 'RALLY HIGHLIGHTS';
    }
    return true;
  }

  public stop(): void {
    this.active = false;
  }

  public step(dt: number, players: ProceduralCharacter[]): ReplayPlaybackState | null {
    if (!this.active || this.frames.length < 2) return null;

    // Variable dramatic slow-motion: dip to 0.22x around highlight moments, 0.42x elsewhere!
    let nearHighlight = false;
    for (const f of this.frames) {
      if (f.highlightEvent && Math.abs(f.t - this.playTime) < 0.28) {
        nearHighlight = true;
        break;
      }
    }
    const timeScale = nearHighlight ? 0.22 : 0.42;
    this.playTime += dt * timeScale;

    if (this.playTime >= this.endT) {
      this.active = false;
      return null;
    }

    // Locate bracketing frames A & B
    let idx = 0;
    for (let i = 0; i < this.frames.length - 1; i++) {
      if (this.frames[i + 1].t >= this.playTime) {
        idx = i;
        break;
      }
      idx = i;
    }
    const a = this.frames[idx];
    const b = this.frames[Math.min(this.frames.length - 1, idx + 1)];
    const span = Math.max(1e-4, b.t - a.t);
    const k = THREE.MathUtils.clamp((this.playTime - a.t) / span, 0, 1);

    // Apply exact interpolated poses to all players
    for (const p of players) {
      const pa = a.players.find((s) => s.id === p.id);
      const pb = b.players.find((s) => s.id === p.id);
      if (pa && pb) {
        p.applyReplaySnapshot(pa, pb, k);
      }
    }

    const shuttlePos = new THREE.Vector3().lerpVectors(a.shuttlePos, b.shuttlePos, k);
    const shuttleVel = new THREE.Vector3().lerpVectors(a.shuttleVel, b.shuttleVel, k);

    // Build smooth shuttle trail up to current replay frame
    this.trailBuf.length = 0;
    const trailStart = Math.max(0, idx - 16);
    for (let i = trailStart; i <= idx; i++) {
      if (this.frames[i].shuttleActive) {
        this.trailBuf.push(this.frames[i].shuttlePos);
      }
    }
    if (a.shuttleActive) this.trailBuf.push(shuttlePos);

    // Smoothly track the highlight player (if diving/jumping) or shuttle midpoint
    const focus = this.focusAnchor.clone().lerp(shuttlePos, 0.35);
    const highlightSnap = a.players.find((s) => s.isHighlightPose);
    if (highlightSnap) {
      focus.lerp(new THREE.Vector3(highlightSnap.x, Math.max(0.45, highlightSnap.bodyY), highlightSnap.z), 0.72);
    }

    const progress = THREE.MathUtils.clamp(
      (this.playTime - this.startT) / Math.max(0.05, this.endT - this.startT),
      0,
      1
    );

    return {
      active: true,
      progress,
      rallyShots: this.rallyShots,
      headline: this.headline,
      focusPos: focus,
      shuttlePos,
      shuttleVel,
      shuttleActive: a.shuttleActive,
      shuttleTumbling: a.shuttleTumbling,
      lastShotType: a.lastShotType,
      trail: this.trailBuf,
      cameraSideSign: this.cameraSideSign,
    };
  }
}
