// Clock synchronisation between guest and host (transport-agnostic, pure logic).
//
// The guest sends {t:'ping', id, c} (c = guest clock) over the unreliable channel; the host answers at once
// with {t:'pong', id, c, h} (h = host clock when the ping arrived). For each answer:
//   rtt = now - c,   offset = h - (c + rtt / 2)      (exact when the two one-way delays are equal)
// Each answer also bounds the offset: h - recv <= offset <= h - c (both one-way delays are >= 0). The guest
// keeps the last `windowSize` samples and, by default, takes the midpoint of the intersection of those bounds,
// which uses the smallest up delay and the smallest down delay seen separately (in the window). With
// independent jitter in the two directions this is much tighter than filtering by round-trip time: with
// ±20 ms jitter it stays within a few ms, while "median offset of the lowest-RTT third" (method 'lowestRtt')
// reaches about 11 ms. The offset used by
// hostNow() slews towards that estimate at a limited rate, so hostNow() never jumps or runs backwards
// (except for a re-sync when the estimate moves by more than `snapMs`).
//
// The host clock must be continuous (e.g. the simulation clock interpolated with performance.now()): a clock
// that only advances once per fixed step adds up to one step of error. The responder should answer from the
// transport's onMessage handler, not from the next game frame, for the same reason.

export interface ClockPingMsg {
  t: 'ping';
  id: number;
  c: number;
}

export interface ClockPongMsg {
  t: 'pong';
  id: number;
  c: number;
  h: number;
}

export type ClockMsg = ClockPingMsg | ClockPongMsg;

export interface ClockSyncOptions {
  /** Ping interval during the first fastPhaseMs (default 125 ms: 16 samples in the first 2 s). */
  fastIntervalMs?: number;
  /** Duration of the fast phase (default 2000 ms). */
  fastPhaseMs?: number;
  /** Ping interval afterwards (default 2000 ms). */
  slowIntervalMs?: number;
  /** Samples kept (default 24: 2 s of fast pings + ~44 s of slow ones). */
  windowSize?: number;
  /** 'minDelay' (default): offset = midpoint of [max(h - recv), min(h - sent)] over the window, i.e. the
   * smallest up and down delay seen are used separately. 'lowestRtt': median offset of the lowest-RTT
   * fraction (bestFraction) of the window. */
  method?: 'minDelay' | 'lowestRtt';
  /** For method 'lowestRtt': fraction of the window (lowest RTT first) whose median offset is used (1/3). */
  bestFraction?: number;
  /** Samples needed before `ready` (default 4). */
  minSamples?: number;
  /** Maximum slew of the applied offset, as a fraction of elapsed time (default 0.05 = 50 ms per second). */
  maxSlewRate?: number;
  /** An estimate further than this from the applied offset is applied at once (default 250 ms). */
  snapMs?: number;
  /** A contradiction between new and old samples larger than this counts as a host clock jump: old samples
   * are dropped and the fast ping phase restarts (default 20 ms). */
  jumpMs?: number;
  /** Unanswered pings older than this are forgotten (default 5000 ms). */
  pingTimeoutMs?: number;
}

interface Sample {
  rtt: number;
  /** h - (c + rtt/2) */
  offset: number;
  /** h - c = true offset + up delay (upper bound of the offset) */
  up: number;
  /** h - recv = true offset - down delay (lower bound of the offset) */
  down: number;
}

const isNum = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

/** Guest side. Call tick() every frame (or on a timer) and pass incoming messages to onMessage(). */
export class ClockSync {
  /** Smoothed round-trip time (EWMA, α = 1/8), null before the first answer. */
  rttMs: number | null = null;
  /** Lowest RTT in the current window. */
  minRttMs: number | null = null;
  /** Offset currently applied: hostNow() = now() + offsetMs. */
  offsetMs = 0;
  /** Raw estimate the applied offset is slewing towards. */
  targetOffsetMs = 0;
  /** True once minSamples answers arrived. hostNow() is only meaningful then. */
  ready = false;
  /** Counters for diagnostics. */
  pingsSent = 0;
  pongsReceived = 0;

  private readonly send: (msg: ClockPingMsg) => void;
  private readonly now: () => number;
  private readonly o: Required<ClockSyncOptions>;
  private samples: Sample[] = [];
  private outstanding = new Map<number, number>(); // id -> send time
  private nextId = 1;
  private startAt: number | null = null;
  private nextPingAt = 0;
  private lastSlewAt: number | null = null;

  constructor(send: (msg: ClockPingMsg) => void, now: () => number, opts: ClockSyncOptions = {}) {
    this.send = send;
    this.now = now;
    this.o = {
      fastIntervalMs: opts.fastIntervalMs ?? 125,
      fastPhaseMs: opts.fastPhaseMs ?? 2000,
      slowIntervalMs: opts.slowIntervalMs ?? 2000,
      windowSize: opts.windowSize ?? 24,
      method: opts.method ?? 'minDelay',
      bestFraction: opts.bestFraction ?? 1 / 3,
      minSamples: opts.minSamples ?? 4,
      maxSlewRate: opts.maxSlewRate ?? 0.05,
      snapMs: opts.snapMs ?? 250,
      pingTimeoutMs: opts.pingTimeoutMs ?? 5000,
      jumpMs: opts.jumpMs ?? 20,
    };
  }

  /** Sends a ping when one is due and advances the offset slew. Cheap; call it often. */
  tick(): void {
    const now = this.now();
    if (this.startAt === null) {
      this.startAt = now;
      this.nextPingAt = now;
    }
    this.slew(now);
    if (now >= this.nextPingAt) {
      const id = this.nextId++;
      this.outstanding.set(id, now);
      this.pingsSent++;
      this.send({ t: 'ping', id, c: now });
      const fast = now - this.startAt < this.o.fastPhaseMs;
      this.nextPingAt = now + (fast ? this.o.fastIntervalMs : this.o.slowIntervalMs);
      for (const [oid, at] of this.outstanding) if (now - at > this.o.pingTimeoutMs) this.outstanding.delete(oid);
    }
  }

  /** Feed any incoming message; returns true when it was a clock message (consumed). */
  onMessage(msg: unknown): boolean {
    const m = msg as Partial<ClockPongMsg> | null;
    if (!m || typeof m !== 'object' || m.t !== 'pong') return false;
    if (!isNum(m.id) || !isNum(m.c) || !isNum(m.h)) return true;
    const sentAt = this.outstanding.get(m.id);
    if (sentAt === undefined || sentAt !== m.c) return true; // unknown, duplicate or stale answer
    this.outstanding.delete(m.id);
    const now = this.now();
    const rtt = now - m.c;
    if (rtt < 0) return true;
    this.pongsReceived++;
    this.rttMs = this.rttMs === null ? rtt : this.rttMs + (rtt - this.rttMs) / 8;
    this.samples.push({ rtt, offset: m.h - (m.c + rtt / 2), up: m.h - m.c, down: m.h - now });
    if (this.samples.length > this.o.windowSize) this.samples.shift();
    this.minRttMs = Math.min(...this.samples.map((s) => s.rtt));
    this.targetOffsetMs = this.estimate();
    if (!this.ready) {
      if (this.samples.length >= this.o.minSamples) {
        this.ready = true;
        this.offsetMs = this.targetOffsetMs;
        this.lastSlewAt = now;
      } else {
        this.offsetMs = this.targetOffsetMs; // provisional until ready
      }
    } else {
      this.slew(now);
    }
    return true;
  }

  /** Estimated host clock now. */
  hostNow(): number {
    const now = this.now();
    this.slew(now);
    return now + this.offsetMs;
  }

  /** Converts a guest clock time to host clock (and back), using the applied offset. */
  toHost(guestMs: number): number {
    return guestMs + this.offsetMs;
  }

  toGuest(hostMs: number): number {
    return hostMs - this.offsetMs;
  }

  /** Forget all samples (e.g. after the host's clock was reset). */
  reset(): void {
    this.samples = [];
    this.outstanding.clear();
    this.ready = false;
    this.rttMs = null;
    this.minRttMs = null;
    this.startAt = null;
    this.lastSlewAt = null;
  }

  private estimate(): number {
    if (this.o.method === 'minDelay') {
      // every sample bounds the offset: down <= offset <= up. The intersection of those intervals is
      // [max down, min up]; its midpoint is exact when the smallest up and down delays in the window are equal.
      // Newest first: an older sample that contradicts the newer ones (the host clock jumped, or the clocks
      // drifted apart) ends the intersection, so a clock jump is followed within one ping.
      let lo = -Infinity;
      let hi = Infinity;
      for (let i = this.samples.length - 1; i >= 0; i--) {
        const s = this.samples[i];
        const nlo = Math.max(lo, s.down);
        const nhi = Math.min(hi, s.up);
        if (nlo > nhi) {
          // samples 0..i contradict the newer ones: forget them; after a real jump, ping fast again
          this.samples.splice(0, i + 1);
          if (nlo - nhi > this.o.jumpMs) {
            this.startAt = this.now();
            this.nextPingAt = this.startAt;
          }
          break;
        }
        lo = nlo;
        hi = nhi;
      }
      return (lo + hi) / 2;
    }
    const sorted = [...this.samples].sort((a, b) => a.rtt - b.rtt);
    const k = Math.max(1, Math.ceil(sorted.length * this.o.bestFraction));
    const offs = sorted
      .slice(0, k)
      .map((s) => s.offset)
      .sort((a, b) => a - b);
    const mid = offs.length >> 1;
    return offs.length % 2 ? offs[mid] : (offs[mid - 1] + offs[mid]) / 2;
  }

  private slew(now: number): void {
    if (!this.ready) return;
    const last = this.lastSlewAt ?? now;
    this.lastSlewAt = now;
    const diff = this.targetOffsetMs - this.offsetMs;
    if (Math.abs(diff) > this.o.snapMs) {
      this.offsetMs = this.targetOffsetMs;
      return;
    }
    const maxStep = Math.max(0, now - last) * this.o.maxSlewRate;
    this.offsetMs += Math.max(-maxStep, Math.min(maxStep, diff));
  }
}

/** Host side: answers pings with the host clock. Call onMessage() straight from the transport callback. */
export class ClockSyncResponder {
  private readonly send: (msg: ClockPongMsg) => void;
  private readonly hostNow: () => number;

  constructor(send: (msg: ClockPongMsg) => void, hostNow: () => number) {
    this.send = send;
    this.hostNow = hostNow;
  }

  /** Returns true when it was a clock message (consumed). */
  onMessage(msg: unknown): boolean {
    const m = msg as Partial<ClockPingMsg> | null;
    if (!m || typeof m !== 'object' || m.t !== 'ping') return false;
    if (!isNum(m.id) || !isNum(m.c)) return true;
    this.send({ t: 'pong', id: m.id, c: m.c, h: this.hostNow() });
    return true;
  }
}
