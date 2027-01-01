// Transport interface used by the online game code. Implementations: LoopbackTransport (in-process, with
// simulated latency / jitter / loss) and RtcTransport (WebRTC DataChannels).

/** 'reliable': ordered, every message arrives (may be late: head-of-line blocking).
 *  'unreliable': unordered, no retransmission; messages may be lost or arrive out of order. */
export type NetChannel = 'reliable' | 'unreliable';
export type TransportState = 'connecting' | 'open' | 'closed';

export interface TransportStats {
  /** Round-trip time of the underlying link in ms (null until known). */
  rttMs: number | null;
  /** 'direct' = peer-to-peer, 'relay' = through a TURN server. */
  path: 'direct' | 'relay' | 'loopback' | 'unknown';
  /** Application payload bytes (UTF-8) and message counts, both channels together. */
  bytesSent: number;
  bytesRecv: number;
  msgsSent: number;
  msgsRecv: number;
}

export interface Transport {
  readonly state: TransportState;
  /** Sends a string (JSON is fine). Dropped silently when the transport is not open. */
  send(channel: NetChannel, data: string): void;
  onMessage: ((channel: NetChannel, data: string) => void) | null;
  onStateChange: ((state: TransportState, reason?: string) => void) | null;
  close(reason?: string): void;
  getStats(): TransportStats;
}

/** Byte length of a string in UTF-8 (for the stats), without allocating. */
export function utf8Length(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}
