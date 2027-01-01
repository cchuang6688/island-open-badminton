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
    this.el.style.cssText =
      'position:fixed;right:14px;bottom:14px;z-index:60;width:min(320px,calc(100vw - 28px));padding:12px 14px;border-radius:12px;' +
      'background:rgba(12,18,32,.92);color:#e8f0ff;font:14px/1.45 system-ui,"Noto Sans TC",sans-serif;box-shadow:0 8px 30px rgba(0,0,0,.35)';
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
    this.el.style.display = show || (inSession && this.host?.status.state === 'waiting') ? 'block' : 'none';
  }

  private setStatus(text: string): void {
    this.statusEl.textContent = text;
  }

  private newSignal(): SignalClient {
    const url = this.params.get('signal') || undefined;
    return new SignalClient(url ? { url } : {});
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
      const sig = (this.signal = this.newSignal());
      await sig.connect();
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
      const sig = (this.signal = this.newSignal());
      await sig.connect();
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
    const reason = e instanceof SignalError ? e.code : e instanceof RtcConnectError ? e.reason : 'closed';
    this.setStatus(explain(reason));
    console.warn('[online]', e);
    this.signal?.close();
    this.signal = null;
  }

  private onStatus(s: SessionStatus): void {
    if (s.state === 'playing') {
      const rtt = s.rttMs != null ? `${Math.round(s.rttMs)} ms` : '—';
      const path = s.path === 'relay' ? '經中繼' : s.path === 'direct' ? '直連' : s.path;
      this.badge.textContent = `連線對戰 · ${s.role === 'host' ? '主機' : '客端'} · 延遲 ${rtt} · ${path}`;
      this.badge.style.display = 'block';
    } else if (s.state === 'closed') {
      this.badge.style.display = 'none';
      this.host = null;
      this.guest = null;
      this.signal?.close();
      this.signal = null;
      this.setStatus(explain(s.reason));
      this.el.style.display = 'block';
    }
  }
}
