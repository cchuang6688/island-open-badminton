import { ShotType, TeamSide } from '../types';

/**
 * Opt-in realism telemetry (enabled with `?stats` in the URL).
 * Collects per-shot / per-rally / per-player numbers so the physics & AI rhythm
 * can be compared against real match statistics (shuttle speed, flight time,
 * contact height, movement speed, shot mix, rally length, swing/contact sync).
 */
export interface ShotSample {
  t: number;
  team: TeamSide;
  shotType: ShotType;
  isJumpSmash: boolean;
  isDive: boolean;
  quality: string;
  v0: number; // m/s
  elevDeg: number;
  originY: number;
  originZ: number;
  hudKmh: number;
  /** Seconds since the previous shot of the same rally (inter-shot interval) */
  interval: number | null;
  /** Shot type the previous hitter used (what this hitter was answering) */
  prevShotType: ShotType | null;
  /** Animation phase error at launch: (contact phase time - current anim time) in seconds. 0 = synced */
  swingSyncErr: number | null;
  /** Whether the body was airborne (pelvis lifted) at contact on a jump smash */
  airborneAtContact: boolean | null;
}

export interface RallySample {
  shots: number;
  duration: number;
  winner: TeamSide;
  reason: string;
}

export class RealismStats {
  public shots: ShotSample[] = [];
  public rallies: RallySample[] = [];
  public speedHist: number[] = new Array(14).fill(0); // 0.5 m/s bins, player frames while moving
  public peakSpeeds: number[] = []; // per rally per player
  public peakAccels: number[] = [];
  private rallyStartT = 0;
  private rallyShots = 0;
  private lastShotT = -1;
  private lastShotType: ShotType | null = null;
  private rallyPeak = new Map<string, number>();
  private rallyAccPeak = new Map<string, number>();
  private prevVel = new Map<string, { x: number; z: number }>();
  public simTime = 0;
  public patterns: Record<string, { count: number; steps: number }> = {};

  public onPattern(zone: string, steps: number): void {
    const e = (this.patterns[zone] ??= { count: 0, steps: 0 });
    e.count += 1;
    e.steps += steps;
  }

  public onFrame(dt: number, players: Array<{ id: string; vx: number; vz: number }>, rallyLive: boolean): void {
    this.simTime += dt;
    if (!rallyLive) return;
    for (const p of players) {
      const sp = Math.hypot(p.vx, p.vz);
      if (sp > 0.3) {
        const bin = Math.min(this.speedHist.length - 1, Math.floor(sp / 0.5));
        this.speedHist[bin] += dt;
      }
      this.rallyPeak.set(p.id, Math.max(this.rallyPeak.get(p.id) ?? 0, sp));
      const pv = this.prevVel.get(p.id);
      if (pv && dt > 0) {
        const a = Math.hypot(p.vx - pv.x, p.vz - pv.z) / dt;
        this.rallyAccPeak.set(p.id, Math.max(this.rallyAccPeak.get(p.id) ?? 0, a));
      }
      this.prevVel.set(p.id, { x: p.vx, z: p.vz });
    }
  }

  public onServe(): void {
    this.rallyStartT = this.simTime;
    this.rallyShots = 1;
    this.lastShotT = this.simTime;
    this.lastShotType = 'serve';
    this.rallyPeak.clear();
    this.rallyAccPeak.clear();
    this.prevVel.clear();
  }

  public onShot(s: Omit<ShotSample, 't' | 'interval' | 'prevShotType'>): void {
    const interval = this.lastShotT >= 0 ? this.simTime - this.lastShotT : null;
    this.shots.push({ ...s, t: this.simTime, interval, prevShotType: this.lastShotType });
    this.lastShotT = this.simTime;
    this.lastShotType = s.shotType;
    this.rallyShots += 1;
  }

  public onPoint(winner: TeamSide, reason: string): void {
    this.rallies.push({
      shots: this.rallyShots,
      duration: this.simTime - this.rallyStartT,
      winner,
      reason,
    });
    for (const v of this.rallyPeak.values()) this.peakSpeeds.push(v);
    for (const v of this.rallyAccPeak.values()) this.peakAccels.push(v);
    this.lastShotT = -1;
    this.lastShotType = null;
  }

  public reset(): void {
    this.shots = [];
    this.rallies = [];
    this.speedHist.fill(0);
    this.peakSpeeds = [];
    this.peakAccels = [];
    this.patterns = {};
  }
}
