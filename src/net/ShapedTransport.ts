// Wraps any Transport and adds simulated one-way latency, jitter and loss on what this side sends
// (unreliable messages are dropped, reliable ones are delayed by a retransmission and keep their order).
// Used for latency tests over a real connection: ?netsim=latencyMs,jitterMs,lossPct on each side.
import type { NetChannel, Transport, TransportState, TransportStats } from './Transport.ts';
import { createRng } from './LoopbackTransport.ts';

export interface ShapeOptions {
  latencyMs: number;
  jitterMs: number;
  lossPct: number;
  seed?: number;
}

export function parseNetsim(v: string | null): ShapeOptions | null {
  if (!v) return null;
  const [lat, jit, loss] = v.split(',').map((x) => Number(x));
  if (!Number.isFinite(lat)) return null;
  return { latencyMs: Math.max(0, lat), jitterMs: Math.max(0, jit || 0), lossPct: Math.max(0, Math.min(100, loss || 0)) };
}

export class ShapedTransport implements Transport {
  onMessage: ((channel: NetChannel, data: string) => void) | null = null;
  onStateChange: ((state: TransportState, reason?: string) => void) | null = null;
  private rng: () => number;
  private lastReliableAt = 0;
  readonly inner: Transport;
  opts: ShapeOptions;

  constructor(inner: Transport, opts: ShapeOptions) {
    this.inner = inner;
    this.opts = opts;
    this.rng = createRng(opts.seed ?? 12345);
    inner.onMessage = (ch, d) => this.onMessage?.(ch, d);
    inner.onStateChange = (s, r) => this.onStateChange?.(s, r);
  }

  get state(): TransportState {
    return this.inner.state;
  }

  send(channel: NetChannel, data: string): void {
    const { latencyMs, jitterMs, lossPct } = this.opts;
    const lost = this.rng() * 100 < lossPct;
    let delay = latencyMs + (this.rng() * 2 - 1) * jitterMs;
    if (channel === 'unreliable') {
      if (lost) return;
    } else {
      if (lost) delay += Math.max(20, 2 * latencyMs);
      // keep reliable order: never deliver before the previous reliable message
      const at = Math.max(performance.now() + delay, this.lastReliableAt);
      this.lastReliableAt = at;
      delay = at - performance.now();
    }
    if (delay <= 0) this.inner.send(channel, data);
    else setTimeout(() => this.inner.send(channel, data), delay);
  }

  close(reason?: string): void {
    this.inner.close(reason);
  }

  getStats(): TransportStats {
    return this.inner.getStats();
  }
}
