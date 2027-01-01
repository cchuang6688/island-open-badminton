// In-process Transport pair with simulated network conditions, for tests, headless runs and local debugging.
//
// Per direction: one-way latency + uniform jitter (±jitterMs). The unreliable channel drops lossPct % of the
// messages and may reorder them (jitter). The reliable channel never drops: a "lost" packet (same lossPct,
// possibly several times in a row) arrives one retransmission delay (~1 RTT) later, and every later reliable
// message waits for it (head-of-line blocking, as with SCTP / TCP). Decisions come from a seeded PRNG, and the
// time source is injectable (real timers, or createManualClock() for deterministic runs).

import type { NetChannel, Transport, TransportState, TransportStats } from './Transport.ts';
import { utf8Length } from './Transport.ts';

// ------------------------------------------------------------------ time sources

export interface Scheduler {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/** Real time: performance.now() and setTimeout. */
export const realScheduler: Scheduler = {
  now: () => performance.now(),
  setTimeout: (fn, ms) => setTimeout(fn, Math.max(0, ms)),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export interface ManualClock extends Scheduler {
  /** Moves time forward by ms, running every timer that falls due (in time order, FIFO for equal times). */
  advance(ms: number): void;
  /** Number of timers not yet run. */
  pendingTimers(): number;
}

interface ManualTimer {
  at: number;
  seq: number;
  fn: () => void;
  cancelled: boolean;
}

/** Deterministic clock: time only moves when advance() is called. */
export function createManualClock(startMs = 0): ManualClock {
  let now = startMs;
  let seq = 0;
  const timers: ManualTimer[] = []; // sorted by (at, seq)
  const insert = (t: ManualTimer) => {
    let lo = 0;
    let hi = timers.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const m = timers[mid];
      if (m.at < t.at || (m.at === t.at && m.seq < t.seq)) lo = mid + 1;
      else hi = mid;
    }
    timers.splice(lo, 0, t);
  };
  return {
    now: () => now,
    setTimeout(fn, ms) {
      const t: ManualTimer = { at: now + Math.max(0, ms), seq: seq++, fn, cancelled: false };
      insert(t);
      return t;
    },
    clearTimeout(h) {
      if (h && typeof h === 'object') (h as ManualTimer).cancelled = true;
    },
    advance(ms) {
      const target = now + Math.max(0, ms);
      while (timers.length && timers[0].at <= target) {
        const t = timers.shift()!;
        if (t.cancelled) continue;
        now = t.at;
        t.fn();
      }
      now = target;
    },
    pendingTimers: () => timers.filter((t) => !t.cancelled).length,
  };
}

/** mulberry32: small, fast, seedable PRNG returning [0, 1). */
export function createRng(seed: number): () => number {
  let a = seed >>> 0 || 1;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ------------------------------------------------------------------ conditions

export interface NetConditions {
  /** One-way latency in ms. */
  latencyMs: number;
  /** Uniform jitter: each message gets latency + U(-jitterMs, +jitterMs), never below 0. */
  jitterMs: number;
  /** Packet loss in percent (0–100). Unreliable: dropped. Reliable: delayed by a retransmission. */
  lossPct: number;
  /** Unreliable channel may deliver out of order (true, default) or keeps send order (false). */
  reorder: boolean;
  /** Extra delay per reliable retransmission; null = one RTT (2 × latencyMs, at least 1 ms). */
  retransmitMs: number | null;
}

export const PERFECT_NETWORK: NetConditions = { latencyMs: 0, jitterMs: 0, lossPct: 0, reorder: true, retransmitMs: null };

export interface LoopbackOptions extends Partial<NetConditions> {
  /** PRNG seed for loss and jitter (default 1). */
  seed?: number;
  /** Time source (default realScheduler). */
  scheduler?: Scheduler;
  /** Delay before both ends become 'open' (default 0: on the next timer turn). */
  openDelayMs?: number;
}

export interface LoopbackCounters {
  /** Unreliable messages dropped by the simulated loss (sent by this end). */
  unreliableDropped: number;
  /** Reliable retransmissions simulated (sent by this end). */
  reliableRetransmits: number;
}

interface Pending {
  at: number;
  channel: NetChannel;
  data: string;
}

/** One direction of the link (messages sent by `from`). */
class Direction {
  cond: NetConditions;
  rng: () => number;
  relQueue: Pending[] = [];
  relTimer: unknown = null;
  relLastAt = -Infinity;
  unrelLastAt = -Infinity;
  unrelTimers = new Set<unknown>();

  constructor(cond: NetConditions, seed: number) {
    this.cond = { ...cond };
    this.rng = createRng(seed);
  }
}

export class LoopbackTransport implements Transport {
  state: TransportState = 'connecting';
  onMessage: ((channel: NetChannel, data: string) => void) | null = null;
  onStateChange: ((state: TransportState, reason?: string) => void) | null = null;
  readonly counters: LoopbackCounters = { unreliableDropped: 0, reliableRetransmits: 0 };

  /** @internal set by createLoopbackPair */
  peer!: LoopbackTransport;
  /** @internal direction of messages this end sends */
  out!: Direction;
  private readonly sched: Scheduler;
  private stats = { bytesSent: 0, bytesRecv: 0, msgsSent: 0, msgsRecv: 0 };

  constructor(sched: Scheduler) {
    this.sched = sched;
  }

  send(channel: NetChannel, data: string): void {
    if (this.state !== 'open') return;
    this.stats.msgsSent++;
    this.stats.bytesSent += utf8Length(data);
    const d = this.out;
    const c = d.cond;
    const now = this.sched.now();
    const lossP = Math.min(1, Math.max(0, c.lossPct / 100));
    // draw in a fixed order so that a run is reproducible from the seed
    const delay = () => Math.max(0, c.latencyMs + (c.jitterMs > 0 ? (d.rng() * 2 - 1) * c.jitterMs : 0));
    if (channel === 'unreliable') {
      const lost = lossP > 0 && d.rng() < lossP;
      const dt = delay();
      if (lost) {
        this.counters.unreliableDropped++;
        return;
      }
      let at = now + dt;
      if (!c.reorder) at = Math.max(at, d.unrelLastAt);
      d.unrelLastAt = at;
      const h = this.sched.setTimeout(() => {
        d.unrelTimers.delete(h);
        this.peer.deliver('unreliable', data);
      }, at - now);
      d.unrelTimers.add(h);
    } else {
      let at = now + delay();
      const rto = c.retransmitMs ?? Math.max(1, 2 * c.latencyMs);
      // each transmission attempt is lost with probability lossP (cap the loop for lossPct = 100)
      for (let tries = 0; tries < 50 && lossP > 0 && d.rng() < lossP; tries++) {
        at += rto;
        this.counters.reliableRetransmits++;
      }
      at = Math.max(at, d.relLastAt); // in order: wait for everything sent before
      d.relLastAt = at;
      d.relQueue.push({ at, channel, data });
      this.armReliable(d);
    }
  }

  /** Changes the simulated conditions at runtime. 'send' = messages this end sends, 'recv' = messages it
   * receives, 'both' (default) = both directions. */
  setConditions(c: Partial<NetConditions>, which: 'send' | 'recv' | 'both' = 'both'): void {
    if (which !== 'recv') Object.assign(this.out.cond, c);
    if (which !== 'send') Object.assign(this.peer.out.cond, c);
  }

  getConditions(): { send: NetConditions; recv: NetConditions } {
    return { send: { ...this.out.cond }, recv: { ...this.peer.out.cond } };
  }

  close(reason = 'local_close'): void {
    if (this.state === 'closed') return;
    this.shutdown(reason);
    this.peer.shutdown('peer_closed');
  }

  getStats(): TransportStats {
    return {
      rttMs: this.out.cond.latencyMs + this.peer.out.cond.latencyMs,
      path: 'loopback',
      ...this.stats,
    };
  }

  /** @internal */
  open(): void {
    if (this.state !== 'connecting') return;
    this.state = 'open';
    this.onStateChange?.('open');
  }

  /** @internal */
  deliver(channel: NetChannel, data: string): void {
    if (this.state !== 'open') return;
    this.stats.msgsRecv++;
    this.stats.bytesRecv += utf8Length(data);
    this.onMessage?.(channel, data);
  }

  private armReliable(d: Direction): void {
    if (d.relTimer !== null || !d.relQueue.length) return;
    const now = this.sched.now();
    d.relTimer = this.sched.setTimeout(() => {
      d.relTimer = null;
      // a real timer may fire a fraction of a ms early relative to performance.now(): re-armed below
      const t = this.sched.now() + 1e-6;
      while (d.relQueue.length && d.relQueue[0].at <= t) {
        const p = d.relQueue.shift()!;
        this.peer.deliver('reliable', p.data);
        if (this.state !== 'open') return;
      }
      this.armReliable(d);
    }, d.relQueue[0].at - now);
  }

  private shutdown(reason: string): void {
    if (this.state === 'closed') return;
    this.state = 'closed';
    const d = this.out;
    if (d.relTimer !== null) this.sched.clearTimeout(d.relTimer);
    d.relTimer = null;
    d.relQueue = [];
    for (const h of d.unrelTimers) this.sched.clearTimeout(h);
    d.unrelTimers.clear();
    this.onStateChange?.('closed', reason);
  }
}

/** Two connected in-process transports. Both start 'connecting' and become 'open' after openDelayMs. */
export function createLoopbackPair(opts: LoopbackOptions = {}): [LoopbackTransport, LoopbackTransport] {
  const sched = opts.scheduler ?? realScheduler;
  const cond: NetConditions = {
    latencyMs: opts.latencyMs ?? PERFECT_NETWORK.latencyMs,
    jitterMs: opts.jitterMs ?? PERFECT_NETWORK.jitterMs,
    lossPct: opts.lossPct ?? PERFECT_NETWORK.lossPct,
    reorder: opts.reorder ?? PERFECT_NETWORK.reorder,
    retransmitMs: opts.retransmitMs ?? PERFECT_NETWORK.retransmitMs,
  };
  const seed = (opts.seed ?? 1) >>> 0;
  const a = new LoopbackTransport(sched);
  const b = new LoopbackTransport(sched);
  a.peer = b;
  b.peer = a;
  a.out = new Direction(cond, seed);
  b.out = new Direction(cond, (seed ^ 0x9e3779b9) >>> 0);
  sched.setTimeout(() => {
    a.open();
    b.open();
  }, opts.openDelayMs ?? 0);
  return [a, b];
}
