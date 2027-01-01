// Online play Phase 3: host-authoritative singles.
//  HostSession  - runs the full match (fixed 60 Hz, seeded RNG); the guest's player is a RemoteController fed
//                 by input messages; sends launch / reset / point / banner events, UI state and 20 Hz snapshots.
//  GuestSession - never simulates rallies: shows the host's world INTERP_DELAY_MS in the past (interpolated
//                 poses), re-runs the shuttle from each launch with the same ShuttlePhysics, sends its input.
import type { BadmintonGame, GuestNetView } from '../game/BadmintonGame';
import { RemoteController } from '../game/PlayerController';
import type { PlayerReplaySnapshot } from '../characters/ProceduralCharacter';
import type { MatchPhase, TeamSide } from '../types';
import type { ScoreSnapshot } from '../game/RulesEngine';
import type { Transport } from './Transport.ts';
import { ClockSync, ClockSyncResponder } from './ClockSync.ts';
import { setSimSeed } from '../engine/Rng';
import {
  GAME_PROTOCOL_VERSION,
  INPUT_HZ,
  INTERP_DELAY_MS,
  SNAPSHOT_HZ,
  aimFromWire,
  aimToWire,
  decodePose,
  encodePose,
  parseMsg,
  r3,
  v3,
} from './Protocol.ts';
import type {
  EventMsg,
  GameEvent,
  GuestToHost,
  HelloMsg,
  HostToGuest,
  InputMsg,
  ShotMsg,
  SnapMsg,
  StartMsg,
  UiMsg,
} from './Protocol.ts';

export const GAME_BUILD = 'mp1';

export interface SessionStatus {
  role: 'host' | 'guest';
  state: 'waiting' | 'playing' | 'closed';
  rttMs: number | null;
  path: string;
  reason?: string;
}

/** Debug ring buffer of shuttle positions (tests compare host and guest) */
export interface ShuttleLogEntry {
  h: number;
  x: number;
  y: number;
  z: number;
  a: 0 | 1;
}

function send(t: Transport, ch: 'reliable' | 'unreliable', msg: HostToGuest | GuestToHost | object): void {
  if (t.state === 'open') t.send(ch, JSON.stringify(msg));
}

// ---------------------------------------------------------------------------------------------- host

export class HostSession {
  readonly remote: RemoteController;
  status: SessionStatus = { role: 'host', state: 'waiting', rttMs: null, path: 'unknown' };
  onStatus: ((s: SessionStatus) => void) | null = null;
  readonly shuttleLog: ShuttleLogEntry[] = [];
  readonly counters = { snaps: 0, events: 0, inputs: 0, shots: 0, splits: 0, bytesSnap: 0 };
  guestTeam: TeamSide = 'far';
  guestSlot: 0 | 1 = 0;

  private responder: ClockSyncResponder;
  private stepCount = 0;
  private lastStepWall = performance.now();
  private lastInputSeq = -1;
  private lastUiKey = '';
  private lastUiAt = -1;
  private started = false;

  constructor(private readonly game: BadmintonGame, private readonly transport: Transport) {
    this.remote = new RemoteController(() => game.getSimTime(), 'remote');
    this.responder = new ClockSyncResponder((m) => send(transport, 'unreliable', m), () => this.hostNowMs());
    transport.onMessage = (_ch, data) => this.onMessage(data);
    transport.onStateChange = (state, reason) => {
      if (state === 'closed') this.close(reason ?? 'closed');
    };
    // A hidden tab stops the browser's frame loop, and with it the match: tell the guest
    this.onVisibility = () => {
      if (!this.started || this.status.state !== 'playing') return;
      if (document.hidden) {
        this.sendEvent({ k: 'banner', h: this.evTime(), text: '主機切到背景，比賽暫停中', accent: 'sky', dur: 30 });
      } else {
        this.sendEvent({ k: 'banner', h: this.evTime(), text: '主機回來了', accent: 'emerald', dur: 1.2 });
      }
    };
    document.addEventListener('visibilitychange', this.onVisibility);
  }

  private onVisibility: () => void;

  /** Continuous host clock (ms): sim time plus the wall time since the last step (at most one step) */
  hostNowMs(): number {
    return this.game.getSimTime() * 1000 + Math.min(1000 / 60, performance.now() - this.lastStepWall);
  }

  private onMessage(data: string): void {
    const raw = parseMsg<GuestToHost | { t: 'ping' }>(data);
    if (!raw) return;
    if (this.responder.onMessage(raw)) return;
    const msg = raw as GuestToHost;
    switch (msg.t) {
      case 'hello':
        this.onHello(msg);
        break;
      case 'in':
        this.onInput(msg);
        break;
      case 'shot':
        this.onShot(msg);
        break;
      case 'split':
        this.counters.splits++;
        this.remote.pressSplit();
        break;
    }
  }

  private onHello(msg: HelloMsg): void {
    const ok = msg.v === GAME_PROTOCOL_VERSION;
    send(this.transport, 'reliable', {
      t: 'welcome',
      v: GAME_PROTOCOL_VERSION,
      build: GAME_BUILD,
      ok,
      reason: ok ? undefined : 'version_mismatch',
    });
    if (!ok) {
      this.close('version_mismatch');
      return;
    }
    this.start();
  }

  private onInput(m: InputMsg): void {
    this.counters.inputs++;
    if (m.s <= this.lastInputSeq) return; // unreliable: late or duplicate
    this.lastInputSeq = m.s;
    this.remote.setState({
      mode: m.md,
      move: { x: m.m[0], z: m.m[1] },
      aim: aimFromWire(m.a),
      aimDepth: m.ad,
      pointer: { x: m.p[0], z: m.p[1] },
      hold: m.h === 1,
    });
  }

  private onShot(m: ShotMsg): void {
    this.counters.shots++;
    this.lastInputSeq = Math.max(this.lastInputSeq, m.s);
    this.remote.pressShot({
      shotType: m.st,
      wantsJumpSmash: m.j === 1,
      timingGrade: m.g,
      source: m.src ?? undefined,
      contactT: m.ct,
      launchH: m.lh,
    });
  }

  /** Start (or restart) the online match: guest on the far half, host keeps its own control mode */
  start(): void {
    const g = this.game;
    if (!this.started) {
      this.started = true;
      g.onlineMode = 'host';
      g.fixedStep60 = true;
      g.cosmeticHitStop = true;
      setSimSeed(Math.floor(Math.random() * 2 ** 31) + 1);
      g.setLocalSide(this.guestTeam === 'far' ? 'near' : 'far');
      g.setRemoteHuman(this.guestTeam, this.guestSlot, this.remote);
      g.netHooks = {
        onMatchStart: () => this.sendStart(),
        onLaunch: (e) =>
          this.sendEvent({
            k: 'launch',
            o: v3(e.origin),
            v: v3(e.vel),
            team: e.team,
            st: e.shotType,
            sl: r3(e.slice),
            tum: e.tumbling ? 1 : 0,
            q: e.quality,
            un: e.underhand ? 1 : 0,
            fn: v3(e.faceNormal),
            bf: e.blackFlash ? 1 : 0,
            js: e.jumpSmash ? 1 : 0,
            dv: e.dive ? 1 : 0,
            hitter: e.hitterId,
            serve: e.serve ? 1 : 0,
            h: Math.round((this.game.getSimTime() - e.lateBy) * 1000 * 10) / 10,
          }),
        onServeReset: (pos, team) => this.sendEvent({ k: 'reset', h: this.evTime(), pos: v3(pos), team }),
        onPoint: (info, score) => this.sendEvent({ k: 'point', h: this.evTime(), info, score }),
        onBanner: (text, accent, dur) => this.sendEvent({ k: 'banner', h: this.evTime(), text, accent, dur }),
        onStep: () => this.onStep(),
      };
    }
    this.status = { ...this.status, state: 'playing' };
    this.onStatus?.(this.status);
    g.onlineLeaveHandler = () => this.close('local_leave');
    const cfg = g.config.controlMode === 'ai_vs_ai' ? { controlMode: 'hybrid' as const } : {};
    g.startMatch(cfg);
  }

  private evTime(): number {
    return Math.round(this.game.getSimTime() * 1000 * 10) / 10;
  }

  private sendStart(): void {
    const c = this.game.config;
    const msg: StartMsg = {
      t: 'start',
      cfg: {
        discipline: c.discipline,
        venue: c.venue,
        difficulty: c.difficulty,
        pointsToWin: c.pointsToWin,
        setsToWin: c.setsToWin,
        realism: c.realism,
      },
      guestTeam: this.guestTeam,
      guestSlot: this.guestSlot,
      h: this.evTime(),
    };
    send(this.transport, 'reliable', msg);
    this.lastUiKey = '';
  }

  private sendEvent(e: GameEvent): void {
    this.counters.events++;
    const msg: EventMsg = { t: 'ev', e };
    send(this.transport, 'reliable', msg);
  }

  private onStep(): void {
    this.lastStepWall = performance.now();
    this.stepCount++;
    const g = this.game;
    const h = this.evTime();
    const sh = g.getShuttleState();
    this.shuttleLog.push({ h, x: sh.x, y: sh.y, z: sh.z, a: sh.active ? 1 : 0 });
    if (this.shuttleLog.length > 4000) this.shuttleLog.splice(0, 1000);

    if (this.stepCount % Math.round(60 / SNAPSHOT_HZ) === 0) {
      const snap: SnapMsg = {
        t: 'snap',
        h,
        ack: this.lastInputSeq,
        p: g.captureNetPlayers().map((p) => [p.id, Math.round(p.stamina), ...encodePose(p.snap)]),
        sh: [r3(sh.x), r3(sh.y), r3(sh.z), sh.active ? 1 : 0],
        ph: g.getPhase(),
      };
      const s = JSON.stringify(snap);
      this.counters.snaps++;
      this.counters.bytesSnap += s.length;
      if (this.transport.state === 'open') this.transport.send('unreliable', s);
    }
    if (this.stepCount % 6 === 0) {
      const ui: UiMsg = { t: 'ui', h, ph: g.getPhase(), score: g.getScore(), shot: g.getLastShotInfo() };
      const key = JSON.stringify([ui.ph, ui.score, ui.shot]);
      if (key !== this.lastUiKey || h - this.lastUiAt > 1000) {
        this.lastUiKey = key;
        this.lastUiAt = h;
        send(this.transport, 'reliable', ui);
      }
    }
    if (this.stepCount % 60 === 0) {
      const st = this.transport.getStats();
      this.status = { ...this.status, rttMs: st.rttMs, path: st.path };
      this.onStatus?.(this.status);
    }
  }

  close(reason: string): void {
    if (this.status.state === 'closed') return;
    this.status = { ...this.status, state: 'closed', reason };
    this.transport.onMessage = null;
    this.transport.close(reason);
    document.removeEventListener('visibilitychange', this.onVisibility);
    if (this.started) this.game.leaveOnline();
    setSimSeed(null);
    this.onStatus?.(this.status);
  }
}

// --------------------------------------------------------------------------------------------- guest

interface GuestSnap {
  h: number;
  ack: number;
  players: Map<string, { stamina: number; snap: PlayerReplaySnapshot }>;
  sh: { x: number; y: number; z: number; active: boolean };
  ph: MatchPhase;
}

export class GuestSession implements GuestNetView {
  status: SessionStatus = { role: 'guest', state: 'waiting', rttMs: null, path: 'unknown' };
  onStatus: ((s: SessionStatus) => void) | null = null;
  readonly shuttleLog: ShuttleLogEntry[] = [];
  readonly counters = { snaps: 0, snapsLate: 0, events: 0, inputsSent: 0, shotsSent: 0, splitsSent: 0 };

  private clock: ClockSync;
  private snaps: GuestSnap[] = [];
  private events: GameEvent[] = [];
  private uiQueue: UiMsg[] = [];
  private ui: UiMsg | null = null;
  private seq = 0;
  private inputAccum = 0;
  private lastShotRef: object | null = null;
  private started = false;
  private welcomed = false;
  private lastRender = 0;

  constructor(private readonly game: BadmintonGame, private readonly transport: Transport) {
    this.clock = new ClockSync((m) => send(transport, 'unreliable', m), () => performance.now());
    transport.onMessage = (_ch, data) => this.onMessage(data);
    transport.onStateChange = (state, reason) => {
      if (state === 'closed') this.close(reason ?? 'closed');
    };
    // Keep the clock going while the menu is up (before the first frame of the match)
    this.tickTimer = setInterval(() => this.clock.tick(), 50);
    send(transport, 'reliable', { t: 'hello', v: GAME_PROTOCOL_VERSION, build: GAME_BUILD } satisfies HelloMsg);
  }

  private tickTimer: ReturnType<typeof setInterval> | null;

  private onMessage(data: string): void {
    const raw = parseMsg<HostToGuest | { t: 'pong' }>(data);
    if (!raw) return;
    if (this.clock.onMessage(raw)) return;
    const msg = raw as HostToGuest;
    switch (msg.t) {
      case 'welcome':
        this.welcomed = msg.ok;
        if (!msg.ok) this.close(msg.reason ?? 'rejected');
        break;
      case 'start':
        this.onStart(msg);
        break;
      case 'ev':
        this.counters.events++;
        this.events.push(msg.e);
        break;
      case 'ui':
        this.uiQueue.push(msg);
        break;
      case 'snap':
        this.onSnap(msg);
        break;
    }
  }

  private onStart(msg: StartMsg): void {
    this.started = true;
    this.status = { ...this.status, state: 'playing' };
    this.onStatus?.(this.status);
    this.game.startGuestMatch(msg.cfg, msg.guestTeam, this);
    this.game.onlineLeaveHandler = () => this.close('local_leave');
  }

  private onSnap(msg: SnapMsg): void {
    this.counters.snaps++;
    const players = new Map<string, { stamina: number; snap: PlayerReplaySnapshot }>();
    for (const row of msg.p) {
      const [id, stamina, ...rest] = row;
      players.set(id, { stamina, snap: decodePose(id, rest as number[]) });
    }
    const s: GuestSnap = {
      h: msg.h,
      ack: msg.ack,
      players,
      sh: { x: msg.sh[0], y: msg.sh[1], z: msg.sh[2], active: msg.sh[3] === 1 },
      ph: msg.ph,
    };
    // unreliable channel: keep the buffer sorted, drop duplicates
    const last = this.snaps[this.snaps.length - 1];
    if (!last || s.h > last.h) this.snaps.push(s);
    else {
      this.counters.snapsLate++;
      if (!this.snaps.some((x) => x.h === s.h)) {
        this.snaps.push(s);
        this.snaps.sort((a, b) => a.h - b.h);
      }
    }
    if (this.snaps.length > 60) this.snaps.splice(0, this.snaps.length - 60);
  }

  // --- GuestNetView ---

  renderTimeMs(): number {
    let t: number;
    if (this.clock.ready) t = this.clock.hostNow() - INTERP_DELAY_MS;
    else t = this.snaps.length ? this.snaps[this.snaps.length - 1].h - INTERP_DELAY_MS : 0;
    // never run backwards
    if (t < this.lastRender) t = this.lastRender;
    this.lastRender = t;
    return t;
  }

  drainEvents(upToMs: number, apply: (e: GameEvent) => void): void {
    while (this.uiQueue.length && this.uiQueue[0].h <= upToMs) this.ui = this.uiQueue.shift()!;
    while (this.events.length && this.events[0].h <= upToMs) apply(this.events.shift()!);
  }

  private bracket(rt: number): { a: GuestSnap; b: GuestSnap; t: number } | null {
    const s = this.snaps;
    if (!s.length) return null;
    if (rt <= s[0].h) return { a: s[0], b: s[0], t: 0 };
    for (let i = s.length - 1; i >= 0; i--) {
      if (s[i].h <= rt) {
        const b = s[i + 1];
        if (!b) return { a: s[i], b: s[i], t: 0 };
        return { a: s[i], b, t: (rt - s[i].h) / (b.h - s[i].h) };
      }
    }
    return null;
  }

  pose(id: string): { a: PlayerReplaySnapshot; b: PlayerReplaySnapshot; t: number; stamina: number } | null {
    const br = this.bracket(this.lastRender);
    if (!br) return null;
    const pa = br.a.players.get(id);
    const pb = br.b.players.get(id) ?? pa;
    if (!pa || !pb) return null;
    return { a: pa.snap, b: pb.snap, t: br.t, stamina: pb.stamina };
  }

  shuttle(): { x: number; y: number; z: number; active: boolean } | null {
    const br = this.bracket(this.lastRender);
    if (!br) return null;
    const { a, b, t } = br;
    return {
      x: a.sh.x + (b.sh.x - a.sh.x) * t,
      y: a.sh.y + (b.sh.y - a.sh.y) * t,
      z: a.sh.z + (b.sh.z - a.sh.z) * t,
      active: a.sh.active,
    };
  }

  phase(): MatchPhase {
    const br = this.bracket(this.lastRender);
    return br ? br.a.ph : this.ui?.ph ?? 'serve_ready';
  }

  score(): ScoreSnapshot | null {
    return this.ui?.score ?? null;
  }

  lastShot() {
    return this.ui?.shot ?? null;
  }

  afterFrame(dt: number): void {
    this.clock.tick();
    const g = this.game;
    const sh = g.getShuttleState();
    this.shuttleLog.push({ h: Math.round(this.lastRender * 10) / 10, x: sh.x, y: sh.y, z: sh.z, a: sh.active ? 1 : 0 });
    if (this.shuttleLog.length > 4000) this.shuttleLog.splice(0, 1000);

    const ctrl = g.getActiveLocalController();
    // Presses go out at once, reliably, with the input state of the moment
    const q = ctrl.peekFreshShot();
    let sendState = false;
    if (q && q !== this.lastShotRef) {
      this.lastShotRef = q;
      if (!this.noContact) g.guestPickContact(q);
      this.sendInput('reliable');
      sendState = true;
      const shot: ShotMsg = {
        t: 'shot',
        s: this.seq,
        st: q.shotType,
        j: q.wantsJumpSmash ? 1 : 0,
        g: q.timingGrade ?? null,
        src: q.source ?? null,
        ct: q.contactT,
        lh: q.launchH,
      };
      send(this.transport, 'reliable', shot);
      this.counters.shotsSent++;
      ctrl.consumeShot();
    }
    if (ctrl.consumeSplitOrDive()) {
      if (!sendState) this.sendInput('reliable');
      send(this.transport, 'reliable', { t: 'split', s: this.seq });
      this.counters.splitsSent++;
    }
    this.inputAccum += dt;
    if (this.inputAccum >= 1 / INPUT_HZ) {
      this.inputAccum = 0;
      this.sendInput('unreliable');
    }
    if (++this.statusTick % 60 === 0) {
      const st = this.transport.getStats();
      this.status = { ...this.status, rttMs: this.clock.rttMs ?? st.rttMs, path: st.path };
      this.onStatus?.(this.status);
    }
  }

  private statusTick = 0;
  /** Test switch (?nocontact): send presses without the chosen contact (Phase 3 behaviour) */
  noContact = typeof location !== 'undefined' && new URLSearchParams(location.search).has('nocontact');

  private sendInput(ch: 'reliable' | 'unreliable'): void {
    const ctrl = this.game.getActiveLocalController();
    const m = ctrl.getMoveVector();
    const p = ctrl.getCourtPointer();
    const msg: InputMsg = {
      t: 'in',
      s: ++this.seq,
      md: ctrl.controlMode(),
      m: [r3(m.x), r3(m.z)],
      a: aimToWire(ctrl.getAim()),
      ad: r3(ctrl.getAimDepth()),
      p: [r3(p.x), r3(p.z)],
      h: ctrl.autoFootworkHold() ? 1 : 0,
    };
    send(this.transport, ch, msg);
    this.counters.inputsSent++;
  }

  clockInfo(): { ready: boolean; rttMs: number | null; offsetMs: number } {
    return { ready: this.clock.ready, rttMs: this.clock.rttMs, offsetMs: this.clock.offsetMs };
  }

  get isStarted(): boolean {
    return this.started && this.welcomed;
  }

  close(reason: string): void {
    if (this.status.state === 'closed') return;
    this.status = { ...this.status, state: 'closed', reason };
    if (this.tickTimer) clearInterval(this.tickTimer);
    this.tickTimer = null;
    this.transport.onMessage = null;
    this.transport.close(reason);
    if (this.started) this.game.leaveOnline();
    this.onStatus?.(this.status);
  }
}
