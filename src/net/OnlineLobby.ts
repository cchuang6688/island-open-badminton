// Online play: small lobby panel (create a room / join with a code) and the in-match connection badge.
// URL switches for tests: ?host (create a room at once), ?join=CODE, ?signal=ws://host:port/ws,
// ?netsim=latencyMs,jitterMs,lossPct (simulated network on what this side sends), ?stun= / ?turn= / ?relay=1.
import type { BadmintonGame, GameUIState } from '../game/BadmintonGame';
import { SignalClient, SignalError } from './SignalClient.ts';
import { connectRtc, getRtcConfig, RtcConnectError } from './RtcTransport.ts';
import type { Transport } from './Transport.ts';
import { ShapedTransport, parseNetsim } from './ShapedTransport.ts';
import { GuestSession, HostSession, SessionStatus } from './OnlineSession.ts';

const ERROR_TEXT: Record<string, string> = {
  no_room: '找不到這個房號，請確認對方給的代碼。',
  room_full: '這個房間已經有兩個人了。',
  version_mismatch: '雙方的遊戲版本不同，請兩邊都重新整理頁面。',
  rate_limited: '建立房間太頻繁，請稍後再試。',
  server_full: '伺服器房間已滿，請稍後再試。',
  timeout: '連不上對方：可能是網路防火牆擋住直連，之後會加中繼服務。',
  ice_failed: '連不上對方：可能是網路防火牆擋住直連，之後會加中繼服務。',
  peer_left: '對方離開了房間。',
  signal_closed: '和配對伺服器的連線中斷了。',
  closed: '連線已中斷。',
  channel_closed: '對方已離線。',
  peer_closed: '對方已離線。',
  ice_disconnected: '網路中斷，連線已結束。',
  local_leave: '你已離開連線對戰。',
  signal_unreachable: '連不上配對伺服器，請稍後再試。',
  local_close: '對方已離開連線對戰。',
};

function explain(reason: string | undefined): string {
  return (reason && ERROR_TEXT[reason]) || `連線結束（${reason ?? '未知原因'}）`;
}

export class OnlineLobby {
  readonly el: HTMLDivElement;
  private badge: HTMLDivElement;
  private statusEl!: HTMLDivElement;
  private signal: SignalClient | null = null;
  host: HostSession | null = null;
  guest: GuestSession | null = null;
  private busy = false;
  private lastPhase: GameUIState['phase'] = 'menu';
  private params: URLSearchParams;

  constructor(private readonly game: BadmintonGame) {
    this.params = new URLSearchParams(window.location.search);
    this.el = document.createElement('div');
    this.el.className = 'online-lobby';
    this.applyFloatingStyle();
    this.el.innerHTML = `
      <div style="font-weight:700;margin-bottom:6px">連線對戰（測試版，單打）</div>
      <div style="display:flex;gap:8px;margin-bottom:8px">
        <button data-act="create" class="btn-primary" style="flex:1">建立房間</button>
      </div>
      <div style="display:flex;gap:8px">
        <input data-field="code" maxlength="6" placeholder="輸入房號" autocomplete="off"
          style="flex:1;min-width:0;padding:6px 8px;border-radius:8px;border:1px solid #3b4a66;background:#0b1220;color:#fff;text-transform:uppercase;letter-spacing:2px">
        <button data-act="join" class="btn-secondary">加入</button>
      </div>
      <div data-field="status" style="margin-top:8px;color:#9fb3d1;min-height:1.4em"></div>
      <div style="margin-top:4px;color:#6f819f;font-size:12px">建房的一方在近端、加入的一方在遠端；用目前選單的賽制與分數。</div>`;
    this.statusEl = this.el.querySelector('[data-field="status"]') as HTMLDivElement;
    this.el.querySelector('[data-act="create"]')?.addEventListener('click', () => void this.createRoom());
    this.el.querySelector('[data-act="join"]')?.addEventListener('click', () => {
      const code = (this.el.querySelector('[data-field="code"]') as HTMLInputElement).value.trim();
      void this.joinRoom(code);
    });
    document.body.appendChild(this.el);

    this.badge = document.createElement('div');
    this.badge.className = 'online-badge';
    this.badge.style.cssText =
      'position:fixed;left:14px;top:150px;z-index:40;padding:3px 8px;border-radius:6px;background:rgba(0,0,0,.55);' +
      'color:#cfe3ff;font:12px/1.4 system-ui,"Noto Sans TC",sans-serif;display:none;pointer-events:none';
    document.body.appendChild(this.badge);

    if (this.params.has('host')) void this.createRoom();
    else if (this.params.get('join')) void this.joinRoom(this.params.get('join')!);
  }

  /** Called with every UI state: show the panel only on the title menu when no session is running */
  update(state: GameUIState): void {
    this.lastPhase = state.phase;
    const inSession = !!(this.host || this.guest);
    const show = state.phase === 'menu' && (!inSession || this.host?.status.state === 'waiting');
    const visible = show || (inSession && this.host?.status.state === 'waiting');
    // Sit inside the title menu, under 開始比賽, in normal flow: a floating panel covered the menu's lower
    // controls on phones. The menu re-renders its HTML, so move the (same) element back in after each render.
    const slot = visible ? document.getElementById('online-lobby-slot') : null;
    if (slot) {
      if (this.el.parentElement !== slot) {
        slot.appendChild(this.el);
        this.applyDockedStyle();
      }
    } else if (this.el.parentElement !== document.body) {
      document.body.appendChild(this.el);
      this.applyFloatingStyle();
    }
    this.el.style.display = visible ? 'block' : 'none';
  }

  private applyDockedStyle(): void {
    this.el.style.cssText =
      'position:static;width:auto;margin-top:16px;padding:12px 0 0;border-top:1px solid rgba(255,255,255,.1);' +
      'background:none;color:#e8f0ff;font:14px/1.45 system-ui,"Noto Sans TC",sans-serif';
  }

  private applyFloatingStyle(): void {
    this.el.style.cssText =
      'position:fixed;right:14px;bottom:14px;z-index:60;width:min(320px,calc(100vw - 28px));padding:12px 14px;border-radius:12px;' +
      'background:rgba(12,18,32,.92);color:#e8f0ff;font:14px/1.45 system-ui,"Noto Sans TC",sans-serif;box-shadow:0 8px 30px rgba(0,0,0,.35)';
  }

  private setStatus(text: string): void {
    this.statusEl.textContent = text;
  }

  /**
   * Where the signalling server is: ?signal= > the game server's /island-config.json (SIGNAL_URL on Cloud Run)
   * > build-time VITE_SIGNAL_URL > same origin /ws. Accepts https://host or wss://host/ws forms.
   */
  private async resolveSignalUrl(): Promise<string | undefined> {
    let url: string | null | undefined = this.params.get('signal');
    if (!url && location.protocol.startsWith('http')) {
      try {
        const r = await fetch('/island-config.json', { cache: 'no-store' });
        if (r.ok) url = ((await r.json()) as { signalUrl?: string | null }).signalUrl ?? null;
      } catch {
        /* no config: same origin */
      }
    }
    if (!url) url = (import.meta as unknown as { env?: Record<string, string | undefined> }).env?.VITE_SIGNAL_URL;
    if (!url) return undefined;
    let u = url.trim().replace(/\/$/, '');
    u = u.replace(/^http(s?):\/\//, 'ws$1://');
    if (!/\/ws$/.test(u)) u += '/ws';
    return u;
  }

  /**
   * Connect to the signalling server. A free Render instance sleeps after 15 minutes idle and takes about a
   * minute to wake, so wake it over HTTP first and keep retrying for up to ~100 s, showing the wait.
   */
  private async connectSignal(): Promise<SignalClient> {
    const url = await this.resolveSignalUrl();
    if (url) {
      const httpBase = url.replace(/^ws(s?):\/\//, 'http$1://').replace(/\/ws$/, '');
      fetch(`${httpBase}/healthz`, { cache: 'no-store' }).catch(() => undefined);
    }
    const t0 = performance.now();
    const ticker = setInterval(() => {
      const waited = Math.round((performance.now() - t0) / 1000);
      if (waited >= 3) this.setStatus(`喚醒配對伺服器中…已等 ${waited} 秒（閒置一段時間後第一次連線約需 1 分鐘）`);
    }, 1000);
    try {
      for (;;) {
        const sig = new SignalClient({ ...(url ? { url } : {}), requestTimeoutMs: 15000 });
        try {
          await sig.connect();
          return sig;
        } catch {
          sig.close();
        }
        if (performance.now() - t0 > 100000) throw new Error('signal_unreachable');
        await new Promise((r) => setTimeout(r, 3000));
      }
    } finally {
      clearInterval(ticker);
    }
  }

  private wrap(t: Transport): Transport {
    const shape = parseNetsim(this.params.get('netsim'));
    return shape ? new ShapedTransport(t, shape) : t;
  }

  async createRoom(): Promise<void> {
    if (this.busy || this.host || this.guest) return;
    this.busy = true;
    try {
      this.setStatus('連線到配對伺服器…');
      const sig = (this.signal = await this.connectSignal());
      const room = await sig.createRoom();
      (window as unknown as { __onlineRoom?: string }).__onlineRoom = room;
      this.setStatus(`房號 ${room}，把它給對手。等待對方加入…`);
      await sig.waitFor('peer-joined', 30 * 60 * 1000);
      this.setStatus('對方已加入，建立直連中…');
      const rtc = await connectRtc({ signal: sig, role: 'host', config: getRtcConfig(this.params) });
      const host = (this.host = new HostSession(this.game, this.wrap(rtc)));
      host.onStatus = (s) => this.onStatus(s);
      this.setStatus('已連上，等對方準備好就開賽。');
    } catch (e) {
      this.fail(e);
    } finally {
      this.busy = false;
    }
  }

  async joinRoom(code: string): Promise<void> {
    if (this.busy || this.host || this.guest) return;
    if (!/^[A-Za-z0-9]{6}$/.test(code)) {
      this.setStatus('房號是 6 個英數字。');
      return;
    }
    this.busy = true;
    try {
      this.setStatus('連線到配對伺服器…');
      const sig = (this.signal = await this.connectSignal());
      await sig.joinRoom(code.toUpperCase());
      this.setStatus('已加入房間，建立直連中…');
      const rtc = await connectRtc({ signal: sig, role: 'guest', config: getRtcConfig(this.params) });
      const guest = (this.guest = new GuestSession(this.game, this.wrap(rtc)));
      guest.onStatus = (s) => this.onStatus(s);
      this.setStatus('已連上，等主機開賽…');
    } catch (e) {
      this.fail(e);
    } finally {
      this.busy = false;
    }
  }

  private fail(e: unknown): void {
    const reason =
      e instanceof SignalError
        ? e.code
        : e instanceof RtcConnectError
          ? e.reason
          : e instanceof Error && e.message === 'signal_unreachable'
            ? 'signal_unreachable'
            : 'closed';
    this.setStatus(explain(reason));
    console.warn('[online]', e);
    this.signal?.close();
    this.signal = null;
  }

  private onStatus(s: SessionStatus): void {
    if (s.state === 'playing') {
      const rtt = s.rttMs != null ? `${Math.round(s.rttMs)} ms` : '—';
      const path = s.path === 'relay' ? ' · 經中繼' : s.path === 'direct' ? ' · 直連' : '';
      this.badge.textContent = `連線對戰 · ${s.role === 'host' ? '主機' : '客端'} · 延遲 ${rtt}${path}`;
      this.badge.style.display = 'block';
    } else if (s.state === 'closed') {
      this.badge.style.display = 'none';
      this.host = null;
      this.guest = null;
      this.signal?.close();
      this.signal = null;
      this.setStatus(explain(s.reason));
      this.update({ phase: this.lastPhase } as GameUIState);
    }
  }
}
