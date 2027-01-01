// Browser (and Node 22) WebSocket client for the signalling server in server.mjs.
//
// The server only does matchmaking (6-character room codes) and relays WebRTC signalling between the two
// peers of a room; game data never goes through it. Protocol: JSON text messages with a `t` field.

import { NET_PROTOCOL_VERSION } from './version.ts';

export { NET_PROTOCOL_VERSION };

export type SignalErrorCode =
  | 'no_room'
  | 'room_full'
  | 'version_mismatch'
  | 'bad_request'
  | 'rate_limited'
  | 'no_peer'
  | 'server_full'
  // client-side codes
  | 'timeout'
  | 'closed'
  | 'busy';

export type ServerMsg =
  | { t: 'created'; room: string }
  | { t: 'joined'; room: string }
  | { t: 'peer-joined' }
  | { t: 'peer-left' }
  | { t: 'signal'; data: unknown }
  | { t: 'left' }
  | { t: 'pong' }
  | { t: 'room-closed'; reason: string }
  | { t: 'error'; code: SignalErrorCode; v?: number };

export type ServerMsgType = ServerMsg['t'];
export type SignalRole = 'host' | 'guest';
export type SignalState = 'idle' | 'connecting' | 'open' | 'closed';

export class SignalError extends Error {
  code: SignalErrorCode;
  constructor(code: SignalErrorCode, message?: string) {
    super(message ?? `signalling: ${code}`);
    this.name = 'SignalError';
    this.code = code;
  }
}

export interface SignalClientOptions {
  /** ws:// or wss:// URL; default: same origin `/ws` (wss when the page is https). */
  url?: string;
  /** Keepalive interval for `{t:'ping'}` (default 20000 ms; Cloud Run drops idle connections). */
  pingIntervalMs?: number;
  /** Timeout for connect / createRoom / joinRoom (default 10000 ms). */
  requestTimeoutMs?: number;
  /** WebSocket constructor (default: globalThis.WebSocket; Node 22 has one built in). */
  WebSocketImpl?: typeof WebSocket;
}

/** Same-origin signalling URL for a page location, e.g. https://x.run.app/?a → wss://x.run.app/ws */
export function defaultSignalUrl(loc: { protocol: string; host: string } = globalThis.location): string {
  const proto = loc.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${loc.host}/ws`;
}

type Listener = (msg: any) => void;

interface PendingRequest {
  expect: 'created' | 'joined';
  resolve: (room: string) => void;
  reject: (e: SignalError) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class SignalClient {
  readonly url: string;
  state: SignalState = 'idle';
  /** Room code after createRoom / joinRoom resolved (null when not in a room). */
  room: string | null = null;
  role: SignalRole | null = null;
  /** Every message from the server, after the typed listeners. */
  onMessage: ((msg: ServerMsg) => void) | null = null;
  /** Socket closed (by either side or network). */
  onClose: ((reason: string) => void) | null = null;

  private ws: WebSocket | null = null;
  private readonly opts: Required<Omit<SignalClientOptions, 'url' | 'WebSocketImpl'>>;
  private readonly WS: typeof WebSocket;
  private listeners = new Map<string, Set<Listener>>();
  private pending: PendingRequest | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  /** 'signal' messages that arrived while nobody listened for them (flushed to the first listener). */
  private signalBacklog: unknown[] = [];
  private connectPromise: Promise<void> | null = null;

  constructor(opts: SignalClientOptions = {}) {
    this.url = opts.url ?? defaultSignalUrl();
    this.opts = {
      pingIntervalMs: opts.pingIntervalMs ?? 20000,
      requestTimeoutMs: opts.requestTimeoutMs ?? 10000,
    };
    const WS = opts.WebSocketImpl ?? (globalThis as any).WebSocket;
    if (typeof WS !== 'function') throw new Error('SignalClient: no WebSocket implementation available');
    this.WS = WS;
  }

  /** Opens the socket (idempotent). createRoom / joinRoom call it for you. A closed client cannot reconnect:
   * make a new SignalClient. */
  connect(): Promise<void> {
    if (this.connectPromise) return this.connectPromise;
    this.state = 'connecting';
    this.connectPromise = new Promise<void>((resolve, reject) => {
      let settled = false;
      const ws = new this.WS(this.url);
      this.ws = ws;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new SignalError('timeout', `signalling: could not connect to ${this.url}`));
        try {
          ws.close();
        } catch {
          // ignore
        }
        this.shutdown('connect_timeout');
      }, this.opts.requestTimeoutMs);
      ws.addEventListener('open', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.state = 'open';
        this.pingTimer = setInterval(() => this.sendRaw({ t: 'ping' }), this.opts.pingIntervalMs);
        resolve();
      });
      ws.addEventListener('message', (ev: MessageEvent) => {
        if (typeof ev.data !== 'string') return;
        let msg: ServerMsg;
        try {
          msg = JSON.parse(ev.data);
        } catch {
          return;
        }
        if (msg && typeof msg === 'object' && typeof (msg as any).t === 'string') this.dispatch(msg);
      });
      ws.addEventListener('close', (ev: CloseEvent) => {
        const reason = ev.reason || `code_${ev.code}`;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new SignalError('closed', `signalling: connection to ${this.url} failed (${reason})`));
        }
        this.shutdown(reason);
      });
      ws.addEventListener('error', () => {
        // 'close' always follows
      });
    });
    return this.connectPromise;
  }

  /** Creates a room; resolves with its 6-character code. You become the host. */
  async createRoom(): Promise<string> {
    await this.connect();
    const room = await this.request('created', { t: 'create', v: NET_PROTOCOL_VERSION });
    this.room = room;
    this.role = 'host';
    return room;
  }

  /** Joins a room by code (case-insensitive); resolves with the normalised code. You become the guest. */
  async joinRoom(code: string): Promise<string> {
    await this.connect();
    const room = await this.request('joined', { t: 'join', v: NET_PROTOCOL_VERSION, room: code.trim().toUpperCase() });
    this.room = room;
    this.role = 'guest';
    return room;
  }

  /** Relays `data` (SDP / ICE candidate) to the other peer of the room. */
  sendSignal(data: unknown): void {
    this.sendRaw({ t: 'signal', data });
  }

  /** Leaves the room but keeps the socket open. */
  leave(): void {
    this.sendRaw({ t: 'leave' });
    this.room = null;
    this.role = null;
  }

  /** Subscribes to one message type; returns an unsubscribe function. */
  on<T extends ServerMsgType>(type: T, fn: (msg: Extract<ServerMsg, { t: T }>) => void): () => void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn as Listener);
    if (type === 'signal' && this.signalBacklog.length) {
      const backlog = this.signalBacklog;
      this.signalBacklog = [];
      for (const data of backlog) (fn as Listener)({ t: 'signal', data });
    }
    return () => {
      set!.delete(fn as Listener);
    };
  }

  /** Resolves with the next message of the given type (rejects after timeoutMs, default none). */
  waitFor<T extends ServerMsgType>(type: T, timeoutMs = 0): Promise<Extract<ServerMsg, { t: T }>> {
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const off = this.on(type, (msg) => {
        off();
        if (timer) clearTimeout(timer);
        resolve(msg);
      });
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          off();
          reject(new SignalError('timeout', `signalling: no '${type}' within ${timeoutMs} ms`));
        }, timeoutMs);
      }
    });
  }

  close(): void {
    if (this.ws && this.state !== 'closed') {
      try {
        this.ws.close(1000, 'client_close');
      } catch {
        // ignore
      }
    }
    this.shutdown('client_close');
  }

  private request(expect: 'created' | 'joined', msg: object): Promise<string> {
    if (this.pending) return Promise.reject(new SignalError('busy', 'signalling: another request is in progress'));
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending = null;
        reject(new SignalError('timeout', `signalling: no answer to '${(msg as any).t}'`));
      }, this.opts.requestTimeoutMs);
      this.pending = { expect, resolve, reject, timer };
      this.sendRaw(msg);
    });
  }

  private dispatch(msg: ServerMsg): void {
    const p = this.pending;
    if (p && (msg.t === p.expect || msg.t === 'error')) {
      this.pending = null;
      clearTimeout(p.timer);
      if (msg.t === 'error') p.reject(new SignalError(msg.code));
      else p.resolve((msg as { room: string }).room);
    }
    if (msg.t === 'room-closed') {
      this.room = null;
      this.role = null;
    }
    const set = this.listeners.get(msg.t);
    if (msg.t === 'signal' && (!set || set.size === 0)) this.signalBacklog.push(msg.data);
    if (set) for (const fn of [...set]) fn(msg);
    this.onMessage?.(msg);
  }

  private sendRaw(msg: object): void {
    if (!this.ws || this.state !== 'open') return;
    this.ws.send(JSON.stringify(msg));
  }

  private shutdown(reason: string): void {
    if (this.state === 'closed') return;
    this.state = 'closed';
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
    if (this.pending) {
      clearTimeout(this.pending.timer);
      this.pending.reject(new SignalError('closed', `signalling: connection closed (${reason})`));
      this.pending = null;
    }
    this.room = null;
    this.role = null;
    this.onClose?.(reason);
  }
}
