// WebRTC Transport: two DataChannels on one RTCPeerConnection, created in-band by the host (offerer):
//   'rel'   ordered, reliable         -> channel 'reliable'
//   'unrel' unordered, maxRetransmits 0 -> channel 'unreliable'
// The guest answers. Signalling (SDP + trickle ICE) goes through a `signal` callback and handleSignal(), so
// it works with SignalClient (see connectRtc) or with two peers wired directly (tests).

import type { NetChannel, Transport, TransportState, TransportStats } from './Transport.ts';
import { utf8Length } from './Transport.ts';
import type { SignalClient } from './SignalClient.ts';

export type RtcRole = 'host' | 'guest';

/** What goes through the signalling server (as SignalClient's `data`). */
export type RtcSignal =
  | { kind: 'offer'; sdp: string }
  | { kind: 'answer'; sdp: string }
  | { kind: 'candidate'; candidate: RTCIceCandidateInit | null };

export const DEFAULT_ICE_SERVERS: RTCIceServer[] = [{ urls: 'stun:stun.l.google.com:19302' }];

/**
 * ICE servers from URL parameters:
 *   (default)                      public Google STUN
 *   ?stun=none                     no STUN (same machine / LAN tests)
 *   ?stun=stun:host:port           another STUN server
 *   ?turn=turn:host:port&turnuser=U&turncred=C   add a TURN server
 */
export function getIceServers(search: URLSearchParams): RTCIceServer[] {
  const servers: RTCIceServer[] = [];
  const stun = search.get('stun');
  if (stun === null || stun === '') servers.push(...DEFAULT_ICE_SERVERS);
  else if (stun !== 'none') servers.push({ urls: stun.split(',') });
  const turn = search.get('turn');
  if (turn) {
    const s: RTCIceServer = { urls: turn.split(',') };
    const user = search.get('turnuser');
    const cred = search.get('turncred');
    if (user !== null) s.username = user;
    if (cred !== null) s.credential = cred;
    servers.push(s);
  }
  return servers;
}

/** Full RTCConfiguration from URL parameters: getIceServers() plus ?relay=1 = iceTransportPolicy 'relay'
 * (only TURN candidates: forces the relay path, for testing TURN). */
export function getRtcConfig(search: URLSearchParams): RTCConfiguration {
  const relay = search.get('relay');
  return {
    iceServers: getIceServers(search),
    iceTransportPolicy: relay === '1' || relay === 'true' ? 'relay' : 'all',
  };
}

export interface RtcTransportOptions {
  role: RtcRole;
  /** Sends a signalling message to the other peer. */
  signal: (data: RtcSignal) => void;
  config?: RTCConfiguration;
  /** How often getStats() data (RTT, path) is refreshed while open (default 1000 ms). */
  statsIntervalMs?: number;
  /** 'disconnected' for this long counts as a failure (default 5000 ms; ICE may recover before). */
  disconnectTimeoutMs?: number;
  /** Unreliable messages are dropped while the channel buffers more than this (default 256 KiB). */
  maxUnreliableBuffered?: number;
  /** RTCPeerConnection constructor (default: the global one). */
  PeerConnection?: typeof RTCPeerConnection;
}

/**
 * Close reasons: 'local_close' (or the caller's reason), 'ice_failed', 'ice_disconnected', 'channel_closed',
 * 'connection_closed', 'setup_failed'.
 */
export class RtcTransport implements Transport {
  state: TransportState = 'connecting';
  onMessage: ((channel: NetChannel, data: string) => void) | null = null;
  onStateChange: ((state: TransportState, reason?: string) => void) | null = null;
  readonly role: RtcRole;
  readonly pc: RTCPeerConnection;
  /** Reason of the last close (null while not closed). */
  closeReason: string | null = null;
  /** Unreliable messages dropped because the channel buffer was full. */
  droppedUnreliable = 0;
  /** performance.now() when the transport became open. */
  openedAt: number | null = null;

  private readonly sig: (data: RtcSignal) => void;
  private readonly o: { statsIntervalMs: number; disconnectTimeoutMs: number; maxUnreliableBuffered: number };
  private rel: RTCDataChannel | null = null;
  private unrel: RTCDataChannel | null = null;
  private remoteSet = false;
  private pendingCandidates: (RTCIceCandidateInit | null)[] = [];
  private counters = { bytesSent: 0, bytesRecv: 0, msgsSent: 0, msgsRecv: 0 };
  private rttMs: number | null = null;
  private path: TransportStats['path'] = 'unknown';
  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private disconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private started = false;
  private closeHooks: (() => void)[] = [];

  constructor(opts: RtcTransportOptions) {
    this.role = opts.role;
    this.sig = opts.signal;
    this.o = {
      statsIntervalMs: opts.statsIntervalMs ?? 1000,
      disconnectTimeoutMs: opts.disconnectTimeoutMs ?? 5000,
      maxUnreliableBuffered: opts.maxUnreliableBuffered ?? 256 * 1024,
    };
    const PC = opts.PeerConnection ?? (globalThis as any).RTCPeerConnection;
    if (typeof PC !== 'function') throw new Error('RtcTransport: WebRTC is not available in this browser');
    this.pc = new PC(opts.config ?? { iceServers: DEFAULT_ICE_SERVERS });
    const pc = this.pc;
    pc.onicecandidate = (ev) => {
      if (this.state === 'closed') return;
      this.sig({ kind: 'candidate', candidate: ev.candidate ? ev.candidate.toJSON() : null });
    };
    pc.onconnectionstatechange = () => this.onPcState(pc.connectionState);
    if (this.role === 'guest') {
      pc.ondatachannel = (ev) => this.attachChannel(ev.channel);
    }
  }

  /** Host: creates the channels and sends the offer. Guest: no-op (waits for the offer). */
  async start(): Promise<void> {
    if (this.started || this.state === 'closed') return;
    this.started = true;
    if (this.role !== 'host') return;
    try {
      this.attachChannel(this.pc.createDataChannel('rel', { ordered: true }));
      this.attachChannel(this.pc.createDataChannel('unrel', { ordered: false, maxRetransmits: 0 }));
      const offer = await this.pc.createOffer();
      await this.pc.setLocalDescription(offer);
      this.sig({ kind: 'offer', sdp: this.pc.localDescription!.sdp });
    } catch (e) {
      this.shutdown('setup_failed');
      throw e;
    }
  }

  /** Feed every signalling message from the other peer here. Unknown messages are ignored. */
  async handleSignal(data: unknown): Promise<void> {
    if (this.state === 'closed') return;
    const m = data as Partial<RtcSignal> | null;
    if (!m || typeof m !== 'object') return;
    try {
      if (m.kind === 'offer' && this.role === 'guest' && typeof (m as any).sdp === 'string') {
        await this.pc.setRemoteDescription({ type: 'offer', sdp: (m as any).sdp });
        await this.flushCandidates();
        const answer = await this.pc.createAnswer();
        await this.pc.setLocalDescription(answer);
        this.sig({ kind: 'answer', sdp: this.pc.localDescription!.sdp });
      } else if (m.kind === 'answer' && this.role === 'host' && typeof (m as any).sdp === 'string') {
        await this.pc.setRemoteDescription({ type: 'answer', sdp: (m as any).sdp });
        await this.flushCandidates();
      } else if (m.kind === 'candidate') {
        const c = (m as any).candidate ?? null;
        if (!this.remoteSet) this.pendingCandidates.push(c);
        else await this.addCandidate(c);
      }
    } catch (e) {
      if ((this.state as TransportState) !== 'closed') {
        console.warn('[net] signalling error', e);
        this.shutdown('setup_failed');
      }
    }
  }

  send(channel: NetChannel, data: string): void {
    if (this.state !== 'open') return;
    const ch = channel === 'reliable' ? this.rel : this.unrel;
    if (!ch || ch.readyState !== 'open') return;
    if (channel === 'unreliable' && ch.bufferedAmount > this.o.maxUnreliableBuffered) {
      this.droppedUnreliable++;
      return;
    }
    try {
      ch.send(data);
    } catch {
      return; // channel closing
    }
    this.counters.msgsSent++;
    this.counters.bytesSent += utf8Length(data);
  }

  close(reason = 'local_close'): void {
    this.shutdown(reason);
  }

  /** Runs fn once when the transport closes (independent of onStateChange). */
  onceClosed(fn: () => void): void {
    if (this.state === 'closed') fn();
    else this.closeHooks.push(fn);
  }

  getStats(): TransportStats {
    return { rttMs: this.rttMs, path: this.path, ...this.counters };
  }

  /** Reads RTT and path from the selected ICE candidate pair now (also done every statsIntervalMs). */
  async refreshStats(): Promise<void> {
    let report: RTCStatsReport;
    try {
      report = await this.pc.getStats();
    } catch {
      return;
    }
    let pair: any = null;
    let selectedId: string | null = null;
    report.forEach((s: any) => {
      if (s.type === 'transport' && s.selectedCandidatePairId) selectedId = s.selectedCandidatePairId;
    });
    if (selectedId) pair = report.get(selectedId);
    if (!pair) {
      report.forEach((s: any) => {
        if (s.type !== 'candidate-pair') return;
        // Firefox: `selected`; others: nominated + succeeded
        if (s.selected || (s.nominated && s.state === 'succeeded' && !pair)) pair = s;
      });
    }
    if (!pair) return;
    if (typeof pair.currentRoundTripTime === 'number') this.rttMs = pair.currentRoundTripTime * 1000;
    else if (typeof pair.totalRoundTripTime === 'number' && pair.responsesReceived > 0)
      this.rttMs = (pair.totalRoundTripTime / pair.responsesReceived) * 1000;
    const local: any = report.get(pair.localCandidateId);
    const remote: any = report.get(pair.remoteCandidateId);
    const lt = local?.candidateType;
    const rt = remote?.candidateType;
    if (lt || rt) this.path = lt === 'relay' || rt === 'relay' ? 'relay' : 'direct';
  }

  private attachChannel(ch: RTCDataChannel): void {
    if (ch.label === 'rel') this.rel = ch;
    else if (ch.label === 'unrel') this.unrel = ch;
    else return;
    const channel: NetChannel = ch.label === 'rel' ? 'reliable' : 'unreliable';
    ch.onopen = () => this.checkOpen();
    ch.onclose = () => {
      if (this.state !== 'closed') this.shutdown('channel_closed');
    };
    ch.onmessage = (ev) => {
      if (this.state !== 'open' || typeof ev.data !== 'string') return;
      this.counters.msgsRecv++;
      this.counters.bytesRecv += utf8Length(ev.data);
      this.onMessage?.(channel, ev.data);
    };
    this.checkOpen();
  }

  private checkOpen(): void {
    if (this.state !== 'connecting') return;
    if (this.rel?.readyState !== 'open' || this.unrel?.readyState !== 'open') return;
    this.state = 'open';
    this.openedAt = performance.now();
    this.statsTimer = setInterval(() => void this.refreshStats(), this.o.statsIntervalMs);
    void this.refreshStats();
    this.onStateChange?.('open');
  }

  private onPcState(s: RTCPeerConnectionState): void {
    if (this.state === 'closed') return;
    if (s === 'failed') return this.shutdown('ice_failed');
    if (s === 'closed') return this.shutdown('connection_closed');
    if (s === 'disconnected') {
      if (!this.disconnectTimer) {
        this.disconnectTimer = setTimeout(() => this.shutdown('ice_disconnected'), this.o.disconnectTimeoutMs);
      }
    } else if (this.disconnectTimer) {
      clearTimeout(this.disconnectTimer);
      this.disconnectTimer = null;
    }
  }

  private async flushCandidates(): Promise<void> {
    this.remoteSet = true;
    const list = this.pendingCandidates;
    this.pendingCandidates = [];
    for (const c of list) await this.addCandidate(c);
  }

  private async addCandidate(c: RTCIceCandidateInit | null): Promise<void> {
    try {
      // null / empty candidate = end of candidates
      await this.pc.addIceCandidate(c && c.candidate ? c : undefined);
    } catch (e) {
      // a single bad candidate (e.g. an unresolvable mDNS name) must not kill the connection
      console.warn('[net] addIceCandidate failed', e);
    }
  }

  private shutdown(reason: string): void {
    if (this.state === 'closed') return;
    this.state = 'closed';
    this.closeReason = reason;
    if (this.statsTimer) clearInterval(this.statsTimer);
    if (this.disconnectTimer) clearTimeout(this.disconnectTimer);
    this.statsTimer = null;
    this.disconnectTimer = null;
    for (const ch of [this.rel, this.unrel]) {
      if (!ch) continue;
      ch.onclose = null;
      ch.onmessage = null;
      try {
        ch.close();
      } catch {
        // ignore
      }
    }
    try {
      this.pc.close();
    } catch {
      // ignore
    }
    for (const fn of this.closeHooks.splice(0)) fn();
    this.onStateChange?.('closed', reason);
  }
}

export interface ConnectRtcOptions {
  signal: SignalClient;
  role: RtcRole;
  /** ICE servers (default DEFAULT_ICE_SERVERS); ignored when `config` is given. */
  iceServers?: RTCIceServer[];
  /** Full configuration, e.g. getRtcConfig(new URLSearchParams(location.search)). */
  config?: RTCConfiguration;
  /** Give up after this long (default 15000 ms). */
  timeoutMs?: number;
  /** Passed through to RtcTransport. */
  transportOptions?: Partial<Omit<RtcTransportOptions, 'role' | 'signal' | 'config'>>;
}

/** Error thrown by connectRtc; `reason` is one of 'timeout', 'peer_left', 'signal_closed', or a close
 * reason of RtcTransport ('ice_failed', 'setup_failed', ...). */
export class RtcConnectError extends Error {
  reason: string;
  constructor(reason: string, message?: string) {
    super(message ?? `WebRTC connection failed: ${reason}`);
    this.name = 'RtcConnectError';
    this.reason = reason;
  }
}

/**
 * Connects a WebRTC transport through a SignalClient that is already in a room. The host calls it after
 * 'peer-joined' (it sends the offer at once); the guest calls it after joinRoom() resolved. Signalling
 * messages keep flowing after 'open' (late ICE candidates) until the transport closes.
 */
export function connectRtc(opts: ConnectRtcOptions): Promise<RtcTransport> {
  const { signal, role } = opts;
  const timeoutMs = opts.timeoutMs ?? 15000;
  const config: RTCConfiguration = opts.config ?? { iceServers: opts.iceServers ?? DEFAULT_ICE_SERVERS };
  return new Promise<RtcTransport>((resolve, reject) => {
    let done = false;
    const cleanups: (() => void)[] = [];
    const t = new RtcTransport({
      ...opts.transportOptions,
      role,
      config,
      signal: (data) => signal.sendSignal(data),
    });
    const fail = (reason: string, message?: string) => {
      if (done) return;
      done = true;
      for (const c of cleanups) c();
      t.close(reason);
      reject(new RtcConnectError(reason, message));
    };
    const offSignal = signal.on('signal', (m) => void t.handleSignal(m.data));
    const offLeft = signal.on('peer-left', () => {
      if (!done) fail('peer_left', 'the other player left before the connection was made');
    });
    const prevOnClose = signal.onClose;
    signal.onClose = (reason) => {
      prevOnClose?.(reason);
      if (!done) fail('signal_closed', `signalling connection closed (${reason})`);
    };
    const timer = setTimeout(
      () => fail('timeout', `no WebRTC connection within ${Math.round(timeoutMs / 1000)} s (firewall or NAT; TURN may be needed)`),
      timeoutMs
    );
    cleanups.push(() => clearTimeout(timer), offLeft, () => (signal.onClose = prevOnClose));
    t.onceClosed(offSignal); // stop listening once this transport is gone
    t.onStateChange = (state, reason) => {
      if (done) return;
      if (state === 'open') {
        done = true;
        for (const c of cleanups) c();
        t.onStateChange = null; // the game sets its own
        resolve(t);
      } else if (state === 'closed') {
        fail(reason ?? 'connection_closed');
      }
    };
    t.start().catch((e) => fail('setup_failed', String(e?.message ?? e)));
  });
}
