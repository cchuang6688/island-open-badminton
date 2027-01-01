import { RemoteController } from './PlayerController';
import type { BotTickContext } from './BadmintonGame';

/**
 * Scripted "human" for headless tests (online play Phase 1): plays through the same human code path as the
 * keyboard / mouse (auto-footwork in mouse mode, buffered presses, aim reticle), so the same bot can be put on
 * either half and its numbers compared. ?bot=1 puts it on the local slot.
 */
export class BotController extends RemoteController {
  private rng: () => number;
  private pressedSeq = -1;
  private pressCount = 0;
  private serveWait = -1;

  /** Chance to let an incoming shuttle go without pressing (so rallies end in tests) */
  public missRate = 0;
  /** Seconds before the intercept (on what the bot sees) of its first press; a retry follows at 45 % of it */
  public pressLead = 0.35;
  /** Rally shots the bot tried to return (not counting deliberate misses) */
  public attempts = 0;
  private skipThis = false;

  constructor(clock: () => number, seed = 7) {
    super(clock, 'bot');
    let a = seed >>> 0 || 1;
    this.rng = () => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    this.setState({ mode: 'mouse', pointer: { x: 0, z: 3.6 }, aim: { kind: 'mouse', x: 0, z: -4.4 }, aimDepth: 4.4 });
  }

  tick(ctx: BotTickContext): void {
    const { shuttle, actor } = ctx;
    if (ctx.phase === 'serve_ready') {
      this.pressedSeq = -1;
      if (ctx.isServer) {
        if (this.serveWait < 0) this.serveWait = 0.5 + this.rng() * 0.6;
        this.serveWait -= ctx.dt;
        if (this.serveWait <= 0) {
          this.serveWait = -1;
          this.pickAim();
          this.pressShot({ shotType: this.rng() < 0.45 ? 'auto_soft' : 'auto_attack', wantsJumpSmash: false, source: 'mouse' });
        }
      }
      return;
    }
    this.serveWait = -1;
    if (ctx.phase !== 'rally' || !shuttle.active || shuttle.lastHitterTeam === actor.team) return;
    const pred = shuttle.prediction;
    if (!pred || pred.willHitNet) return;
    const tti = pred.interceptTime - shuttle.flightTime;
    if (this.pressedSeq !== ctx.shotSequence) {
      this.pressedSeq = ctx.shotSequence;
      this.pressCount = 0;
      this.skipThis = this.rng() < this.missRate;
      this.pickAim();
    }
    // First press ~0.35 s before the intercept, one retry closer in (auto-timing picks the contact)
    if (this.skipThis) return;
    const due = this.pressCount === 0 ? tti < this.pressLead : this.pressCount === 1 ? tti < this.pressLead * 0.45 : false;
    if (due) {
      if (this.pressCount === 0) this.attempts++;
      this.pressCount++;
      const r = this.rng();
      this.pressShot({
        shotType: r < 0.62 ? 'auto_attack' : 'auto_soft',
        wantsJumpSmash: r < 0.12,
        source: 'mouse',
      });
    }
  }

  private pickAim(): void {
    const x = (this.rng() * 2 - 1) * 2.3;
    const z = -(1.2 + this.rng() * 4.9);
    this.setState({ aim: { kind: 'mouse', x, z }, aimDepth: Math.abs(z) });
  }
}
