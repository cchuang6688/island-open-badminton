import { CameraMode, ControlMode, Difficulty, Discipline, VenueId } from '../types';
import { BadmintonGame, GameUIState, TouchHudState } from '../game/BadmintonGame';
import { TouchButtonId } from '../input/InputManager';
import { VENUES } from '../scenes/VenueManager';

const DISCIPLINES: Array<{ id: Discipline; title: string; sub: string }> = [
  { id: 'WS', title: '女單 WS', sub: '1v1 節奏拉吊' },
  { id: 'MS', title: '男單 MS', sub: '1v1 強攻跳殺' },
  { id: 'WD', title: '女雙 WD', sub: '2v2 默契防守' },
  { id: 'MD', title: '男雙 MD', sub: '2v2 高速平抽' },
  { id: 'XD', title: '混雙 XD', sub: '2v2 前後輪轉' },
];

const CONTROL_LABELS: Record<ControlMode, string> = {
  hybrid: '鍵鼠混合',
  keyboard: '純鍵盤',
  mouse: '純滑鼠',
  ai_vs_ai: '雙 AI 對打',
};

const MENU_CONTROL_LABELS: Record<ControlMode, string> = {
  hybrid: '鍵鼠',
  keyboard: '鍵盤',
  mouse: '滑鼠',
  ai_vs_ai: '雙AI',
};

const CAMERA_LABELS: Record<CameraMode, string> = {
  dynamic: '動態轉播',
  broadcast: '正後視角',
  isometric: '3/4 斜角',
};

/**
 * Renders the Japanese Open broadcast HUD (with surgical DOM updates so dropdowns & buttons never flicker)
 * and the start/pause/match-over tournament menus.
 */
export class GameUI {
  private hudRoot: HTMLElement;
  private menuRoot: HTMLElement;
  private game: BadmintonGame;
  private lastMenuSignature = '';
  private hudMode: 'none' | 'full' | 'cinematic' = 'none';

  // Cached HUD element refs for flicker-free updates
  private elSetTitle: HTMLElement | null = null;
  private elDiscTag: HTMLElement | null = null;
  private elServeNear: HTMLElement | null = null;
  private elServeFar: HTMLElement | null = null;
  private elNearName: HTMLElement | null = null;
  private elFarName: HTMLElement | null = null;
  private elNearSets: HTMLElement | null = null;
  private elFarSets: HTMLElement | null = null;
  private elNearPts: HTMLElement | null = null;
  private elFarPts: HTMLElement | null = null;
  private elRallyStrip: HTMLElement | null = null;
  private elVenueSelect: HTMLSelectElement | null = null;
  private elCamBtn: HTMLButtonElement | null = null;
  private elCtrlBtn: HTMLButtonElement | null = null;
  private elAiVsAiBtn: HTMLButtonElement | null = null;
  private elSndBtn: HTMLButtonElement | null = null;
  private elBanner: HTMLElement | null = null;
  private elServePrompt: HTMLElement | null = null;
  private elStaminaLabel: HTMLElement | null = null;
  private elStaminaFill: HTMLElement | null = null;
  private elStaminaVal: HTMLElement | null = null;
  private elLegend: HTMLElement | null = null;
  private elScorebug: HTMLElement | null = null;
  private elToolbar: HTMLElement | null = null;
  private elHudBottom: HTMLElement | null = null;
  private elReplayBtn: HTMLButtonElement | null = null;
  private elReplayOverlay: HTMLElement | null = null;
  private elReplayHeadline: HTMLElement | null = null;
  private elReplayShots: HTMLElement | null = null;
  private elReplayFill: HTMLElement | null = null;

  // Mobile touch overlay (joystick + HIT/LOB/DROP/SMASH + timing rings), lives outside hudRoot so HUD
  // remounts (cinematic / full) never drop an active touch
  private touchRoot: HTMLElement | null = null;
  private elJoyBase: HTMLElement | null = null;
  private elJoyKnob: HTMLElement | null = null;
  private elJoyLabel: HTMLElement | null = null;
  private elRingSvg: SVGSVGElement | null = null;
  private elRingMoving: SVGCircleElement | null = null;
  private elRingTarget: SVGCircleElement | null = null;
  private elWorldRing: HTMLElement | null = null;
  private elWorldRingMoving: HTMLElement | null = null;
  private elGrade: HTMLElement | null = null;
  private touchVisible = false;
  private touchRaf = 0;
  private lastGradeShown = '';

  constructor(hudRoot: HTMLElement, menuRoot: HTMLElement, game: BadmintonGame) {
    this.hudRoot = hudRoot;
    this.menuRoot = menuRoot;
    this.game = game;

    // Touch UI: automatic on coarse pointers (phones/tablets), forced with ?touch=1, off with ?touch=0;
    // otherwise it switches on at the first real touch.
    const force = new URLSearchParams(window.location.search).get('touch');
    const coarse = typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
    if (force === '1' || (force !== '0' && coarse)) {
      this.game.enableTouchControls();
    }
  }

  public render(state: GameUIState): void {
    if (state.touchEnabled && !this.touchRoot) this.mountTouchControls();
    this.renderHUD(state);
    this.renderMenu(state);
  }

  // --- Mobile touch controls ---------------------------------------------------------------------

  private mountTouchControls(): void {
    document.body.classList.add('touch-mode');
    const root = document.createElement('div');
    root.id = 'touch-root';
    root.className = 'touch-root';
    root.style.display = 'none';
    root.innerHTML = `
      <div id="tc-world-ring" class="tc-world-ring">
        <div class="tc-world-target"></div>
        <div id="tc-world-moving" class="tc-world-moving"></div>
      </div>
      <div id="tc-joy-zone" class="tc-joy-zone"></div>
      <div id="tc-joy-base" class="tc-joy-base">
        <div id="tc-joy-knob" class="tc-joy-knob"></div>
        <span id="tc-joy-label" class="tc-joy-label">MOVE</span>
      </div>
      <div class="tc-cluster">
        <svg id="tc-ring" class="tc-ring" viewBox="-110 -110 220 220" width="220" height="220" aria-hidden="true">
          <circle id="tc-ring-target" class="tc-ring-target" r="52" cx="0" cy="0"></circle>
          <circle id="tc-ring-moving" class="tc-ring-moving" r="96" cx="0" cy="0"></circle>
        </svg>
        <button class="tc-btn tc-hit" data-tc="hit" aria-label="HIT 擊球"><b>HIT</b><small>擊球</small></button>
        <button class="tc-btn tc-smash" data-tc="smash" aria-label="SMASH 殺球"><b>SMASH</b><small>殺球</small></button>
        <button class="tc-btn tc-drop" data-tc="drop" aria-label="DROP 吊球"><b>DROP</b><small>吊 / 放網</small></button>
        <button class="tc-btn tc-lob" data-tc="lob" aria-label="LOB 挑高"><b>LOB</b><small>高球</small></button>
        <div id="tc-grade" class="tc-grade"></div>
      </div>
    `;
    // Above the HUD, below the menu overlay
    this.menuRoot.parentElement?.insertBefore(root, this.menuRoot);
    this.touchRoot = root;
    this.elJoyBase = root.querySelector('#tc-joy-base');
    this.elJoyKnob = root.querySelector('#tc-joy-knob');
    this.elJoyLabel = root.querySelector('#tc-joy-label');
    this.elRingSvg = root.querySelector('#tc-ring');
    this.elRingMoving = root.querySelector('#tc-ring-moving');
    this.elRingTarget = root.querySelector('#tc-ring-target');
    this.elWorldRing = root.querySelector('#tc-world-ring');
    this.elWorldRingMoving = root.querySelector('#tc-world-moving');
    this.elGrade = root.querySelector('#tc-grade');

    const buttons: Partial<Record<TouchButtonId, HTMLElement>> = {};
    root.querySelectorAll<HTMLElement>('[data-tc]').forEach((el) => {
      buttons[el.dataset.tc as TouchButtonId] = el;
    });
    this.game.attachTouchControls({ joystickZone: root.querySelector('#tc-joy-zone')!, buttons });

    const tick = (): void => {
      this.touchRaf = requestAnimationFrame(tick);
      this.updateTouchControls(this.game.getTouchHudState());
    };
    this.touchRaf = requestAnimationFrame(tick);
  }

  private updateTouchControls(t: TouchHudState): void {
    if (!this.touchRoot) return;
    if (t.visible !== this.touchVisible) {
      this.touchVisible = t.visible;
      this.touchRoot.style.display = t.visible ? 'block' : 'none';
      if (!t.visible) this.game.releaseTouchControls();
    }
    if (!t.visible) return;

    // Joystick: floats under the thumb while held, rests bottom-left otherwise
    const j = t.joystick;
    const isSet = t.mode === 'set';
    if (this.elJoyBase) {
      if (j.active) {
        this.elJoyBase.style.left = `${j.baseX}px`;
        this.elJoyBase.style.top = `${j.baseY}px`;
        this.elJoyBase.style.bottom = '';
      } else {
        this.elJoyBase.style.left = '';
        this.elJoyBase.style.top = '';
      }
      this.elJoyBase.classList.toggle('active', j.active);
      this.elJoyBase.classList.toggle('set', isSet);
    }
    if (this.elJoyKnob) {
      this.elJoyKnob.style.transform = `translate(calc(-50% + ${j.knobDx.toFixed(1)}px), calc(-50% + ${j.knobDy.toFixed(1)}px))`;
    }
    if (this.elJoyLabel) {
      const label = isSet ? 'SET' : 'MOVE';
      if (this.elJoyLabel.textContent !== label) this.elJoyLabel.textContent = label;
    }

    // Timing ring around HIT: closes onto the target at the ideal press moment, green inside the window
    const ring = t.ring;
    const state = !ring
      ? 'idle'
      : ring.locked
        ? 'locked'
        : ring.inPerfect
          ? 'perfect'
          : ring.toIdeal > 0
            ? Math.abs(ring.toIdeal) <= 0.2
              ? 'near'
              : 'far'
            : 'late';
    if (this.elRingSvg) this.elRingSvg.setAttribute('data-state', state);
    let radiusFrac = 1;
    if (ring) {
      const k = ring.toIdeal >= 0 ? ring.toIdeal / ring.lead : ring.toIdeal / 0.45;
      radiusFrac = k >= 0 ? 1 + Math.min(1, k) * 0.85 : Math.max(0.72, 1 + k * 0.28);
      if (this.elRingMoving) this.elRingMoving.setAttribute('r', (52 * radiusFrac).toFixed(1));
    }
    if (this.elRingTarget) this.elRingTarget.classList.toggle('hot', state === 'perfect');

    // World-space ring under the player's feet (same timing, readable where the eyes are)
    if (this.elWorldRing) {
      const ps = t.playerScreen;
      const show = !!ring && !!ps;
      this.elWorldRing.style.display = show ? 'block' : 'none';
      this.elWorldRing.setAttribute('data-state', state);
      if (show && ps) {
        this.elWorldRing.style.transform = `translate(${ps.x.toFixed(1)}px, ${ps.y.toFixed(1)}px)`;
        if (this.elWorldRingMoving) {
          this.elWorldRingMoving.style.transform = `translate(-50%, -50%) scale(${radiusFrac.toFixed(3)})`;
        }
      }
    }

    // PERFECT / GOOD / EARLY / LATE popup after a timed press
    if (this.elGrade) {
      const showGrade = t.lastGrade && t.lastGradeAge >= 0 && t.lastGradeAge < 0.75;
      const key = showGrade ? `${t.lastGrade}` : '';
      if (key !== this.lastGradeShown) {
        this.lastGradeShown = key;
        this.elGrade.className = `tc-grade ${key}`;
        this.elGrade.textContent =
          key === 'perfect' ? 'PERFECT!' : key === 'good' ? 'GOOD' : key === 'early' ? 'EARLY' : key === 'late' ? 'LATE' : '';
      }
    }
  }

  private mountFullHUD(): void {
    const venueOptions = VENUES.map(
      (v) => `<option value="${v.id}">${v.name}</option>`
    ).join('');

    this.hudRoot.innerHTML = `
      <div id="hud-scorebug" class="hud-scorebug">
        <div class="score-card">
          <div class="score-header">
            <span id="hud-set-title">ISLAND OPEN · SET 1</span>
            <span id="hud-disc-tag" class="score-header-tag">WS</span>
          </div>
          <div class="score-row">
            <span id="hud-serve-near" class="serve-dot"></span>
            <span id="hud-near-name" class="team-name near"></span>
            <span id="hud-near-sets" class="team-sets">0</span>
            <span id="hud-near-pts" class="team-pts">0</span>
          </div>
          <div class="score-row">
            <span id="hud-serve-far" class="serve-dot"></span>
            <span id="hud-far-name" class="team-name"></span>
            <span id="hud-far-sets" class="team-sets">0</span>
            <span id="hud-far-pts" class="team-pts">0</span>
          </div>
        </div>
        <div id="hud-rally-strip" class="rally-strip"></div>
      </div>

      <div id="hud-toolbar" class="hud-toolbar">
        <select id="hud-venue-select" class="hud-select tb-optional" title="即時切換場景 (V)">
          ${venueOptions}
        </select>
        <button id="hud-cam-btn" class="hud-btn" title="切換鏡頭 (C)"></button>
        <button id="hud-ctrl-btn" class="hud-btn tb-optional" title="切換操控模式"></button>
        <button id="hud-aivsai-btn" class="hud-btn" title="一鍵切換雙 AI 自動對戰 / 玩家接手 (P)">雙 AI 對打</button>
        <button id="hud-replay-btn" class="hud-btn" title="慢動作重播上一分精華 (R)" style="display:none;">重播 (R)</button>
        <button id="hud-45-btn" class="hud-btn tb-optional" title="還原 Threads 影片 4:5 無介面劇場比例 (F)">4:5 劇場</button>
        <button id="hud-cine-btn" class="hud-btn tb-optional" title="純淨全螢幕無介面視角 (H)">純淨模式</button>
        <button id="hud-snd-btn" class="hud-btn"></button>
        <button id="hud-menu-btn" class="hud-btn">選單 (Esc)</button>
      </div>

      <div id="hud-banner" class="hud-banner" style="display:none;"></div>
      <div id="hud-serve-prompt" class="serve-prompt" style="display:none;">
        輪到你發球！按 左鍵 / J / Space 發高遠球，或 右鍵 / K 發網前短球
      </div>

      <div id="hud-bottom" class="hud-bottom">
        <div class="stamina-wrap">
          <span id="hud-stamina-label" class="stamina-label">體力</span>
          <div class="stamina-track">
            <div id="hud-stamina-fill" class="stamina-fill"></div>
          </div>
          <span id="hud-stamina-val" class="stamina-val">100%</span>
        </div>
        <div id="hud-legend" class="controls-legend"></div>
      </div>

      <div id="hud-replay-overlay" class="replay-overlay" style="display:none;">
        <div class="replay-header">
          <div class="replay-header-row">
            <span class="replay-badge"><span class="replay-dot"></span>REPLAY</span>
            <span class="replay-sep">|</span>
            <span id="hud-replay-headline" class="replay-headline">RALLY HIGHLIGHTS</span>
            <span id="hud-replay-shots" class="replay-shots">0 SHOTS</span>
          </div>
          <div class="replay-progress-track">
            <div id="hud-replay-fill" class="replay-progress-fill"></div>
          </div>
        </div>
        <button id="hud-replay-skip" class="replay-skip-btn" title="跳過慢動作重播 (Space)">TAP SKIP</button>
      </div>
    `;

    this.elScorebug = this.hudRoot.querySelector('#hud-scorebug');
    this.elToolbar = this.hudRoot.querySelector('#hud-toolbar');
    this.elHudBottom = this.hudRoot.querySelector('#hud-bottom');
    this.elSetTitle = this.hudRoot.querySelector('#hud-set-title');
    this.elDiscTag = this.hudRoot.querySelector('#hud-disc-tag');
    this.elServeNear = this.hudRoot.querySelector('#hud-serve-near');
    this.elServeFar = this.hudRoot.querySelector('#hud-serve-far');
    this.elNearName = this.hudRoot.querySelector('#hud-near-name');
    this.elFarName = this.hudRoot.querySelector('#hud-far-name');
    this.elNearSets = this.hudRoot.querySelector('#hud-near-sets');
    this.elFarSets = this.hudRoot.querySelector('#hud-far-sets');
    this.elNearPts = this.hudRoot.querySelector('#hud-near-pts');
    this.elFarPts = this.hudRoot.querySelector('#hud-far-pts');
    this.elRallyStrip = this.hudRoot.querySelector('#hud-rally-strip');
    this.elVenueSelect = this.hudRoot.querySelector('#hud-venue-select');
    this.elCamBtn = this.hudRoot.querySelector('#hud-cam-btn');
    this.elCtrlBtn = this.hudRoot.querySelector('#hud-ctrl-btn');
    this.elAiVsAiBtn = this.hudRoot.querySelector('#hud-aivsai-btn');
    this.elReplayBtn = this.hudRoot.querySelector('#hud-replay-btn');
    this.elSndBtn = this.hudRoot.querySelector('#hud-snd-btn');
    this.elBanner = this.hudRoot.querySelector('#hud-banner');
    this.elServePrompt = this.hudRoot.querySelector('#hud-serve-prompt');
    this.elStaminaLabel = this.hudRoot.querySelector('#hud-stamina-label');
    this.elStaminaFill = this.hudRoot.querySelector('#hud-stamina-fill');
    this.elStaminaVal = this.hudRoot.querySelector('#hud-stamina-val');
    this.elLegend = this.hudRoot.querySelector('#hud-legend');
    this.elReplayOverlay = this.hudRoot.querySelector('#hud-replay-overlay');
    this.elReplayHeadline = this.hudRoot.querySelector('#hud-replay-headline');
    this.elReplayShots = this.hudRoot.querySelector('#hud-replay-shots');
    this.elReplayFill = this.hudRoot.querySelector('#hud-replay-fill');

    this.elVenueSelect?.addEventListener('change', (e) => {
      this.game.setVenue((e.target as HTMLSelectElement).value as VenueId);
      (e.target as HTMLSelectElement).blur();
    });
    this.elCamBtn?.addEventListener('click', () => {
      this.game.cycleCameraMode();
      this.elCamBtn?.blur();
    });
    this.elCtrlBtn?.addEventListener('click', () => {
      const order: ControlMode[] = ['hybrid', 'keyboard', 'mouse', 'ai_vs_ai'];
      const next = order[(order.indexOf(this.game.config.controlMode) + 1) % order.length];
      this.game.setControlMode(next);
      this.elCtrlBtn?.blur();
    });
    this.elAiVsAiBtn?.addEventListener('click', () => {
      this.game.toggleAiVsAi();
      this.elAiVsAiBtn?.blur();
    });
    this.elReplayBtn?.addEventListener('click', () => {
      this.game.triggerManualReplay();
      this.elReplayBtn?.blur();
    });
    this.hudRoot.querySelector('#hud-replay-skip')?.addEventListener('click', () => {
      this.game.skipReplay();
    });
    this.hudRoot.querySelector('#hud-45-btn')?.addEventListener('click', () => {
      this.game.setShowcase45(true);
    });
    this.hudRoot.querySelector('#hud-cine-btn')?.addEventListener('click', () => {
      this.game.setCinematicHud(true);
    });
    this.elSndBtn?.addEventListener('click', () => {
      this.game.setSoundEnabled(!this.game.config.soundEnabled);
      this.elSndBtn?.blur();
    });
    this.hudRoot.querySelector('#hud-menu-btn')?.addEventListener('click', () => {
      // Online play cannot pause (it would stop the host's clock): the button offers to leave instead
      if (this.game.onlineMode !== 'offline') {
        if (window.confirm('離開連線對戰？')) this.game.returnToMenu();
        return;
      }
      this.game.isPaused = !this.game.isPaused;
      this.render({
        ...this.getCurrentStateFallback(),
        isPaused: this.game.isPaused,
      });
    });
  }

  private lastStateCache: GameUIState | null = null;
  private getCurrentStateFallback(): GameUIState {
    return this.lastStateCache!;
  }

  private renderHUD(state: GameUIState): void {
    this.lastStateCache = state;

    if (state.phase === 'menu') {
      if (this.hudMode !== 'none') {
        this.hudRoot.innerHTML = '';
        this.hudMode = 'none';
      }
      return;
    }

    if (state.config.cinematicHud) {
      if (this.hudMode !== 'cinematic') {
        this.hudMode = 'cinematic';
        const exitLabel = state.config.showcase45 ? '退出 4:5 劇場 (F/H)' : '顯示介面 (H)';
        this.hudRoot.innerHTML = `
          <div id="hud-replay-overlay" class="replay-overlay" style="display:none;">
            <div class="replay-header">
              <div class="replay-header-row">
                <span class="replay-badge"><span class="replay-dot"></span>REPLAY</span>
                <span class="replay-sep">|</span>
                <span id="hud-replay-headline" class="replay-headline">RALLY HIGHLIGHTS</span>
                <span id="hud-replay-shots" class="replay-shots">0 SHOTS</span>
              </div>
              <div class="replay-progress-track">
                <div id="hud-replay-fill" class="replay-progress-fill"></div>
              </div>
            </div>
            <button id="hud-replay-skip" class="replay-skip-btn" title="跳過慢動作重播 (Space)">TAP SKIP</button>
          </div>
          <div class="cinematic-hint">
            <button id="btn-exit-cinematic" class="hud-btn">${exitLabel}</button>
          </div>
        `;
        this.elReplayOverlay = this.hudRoot.querySelector('#hud-replay-overlay');
        this.elReplayHeadline = this.hudRoot.querySelector('#hud-replay-headline');
        this.elReplayShots = this.hudRoot.querySelector('#hud-replay-shots');
        this.elReplayFill = this.hudRoot.querySelector('#hud-replay-fill');
        this.hudRoot.querySelector('#hud-replay-skip')?.addEventListener('click', () => {
          this.game.skipReplay();
        });
        this.hudRoot.querySelector('#btn-exit-cinematic')?.addEventListener('click', () => {
          this.game.setCinematicHud(false);
        });
      }
      if (this.elReplayOverlay) {
        this.elReplayOverlay.style.display = state.replay.active ? 'block' : 'none';
      }
      if (state.replay.active) {
        if (this.elReplayHeadline) this.elReplayHeadline.textContent = state.replay.headline;
        if (this.elReplayShots) this.elReplayShots.textContent = `${state.replay.rallyShots} SHOTS`;
        if (this.elReplayFill) {
          this.elReplayFill.style.width = `${Math.round(state.replay.progress * 100)}%`;
        }
      }
      return;
    }

    if (this.hudMode !== 'full') {
      this.hudMode = 'full';
      this.mountFullHUD();
    }

    const replayActive = state.replay.active;
    if (this.elScorebug) this.elScorebug.style.display = replayActive ? 'none' : 'flex';
    if (this.elToolbar) this.elToolbar.style.display = replayActive ? 'none' : 'flex';
    if (this.elHudBottom) this.elHudBottom.style.display = replayActive ? 'none' : 'flex';
    if (this.elReplayOverlay) this.elReplayOverlay.style.display = replayActive ? 'block' : 'none';
    if (replayActive) {
      if (this.elBanner) this.elBanner.style.display = 'none';
      if (this.elServePrompt) this.elServePrompt.style.display = 'none';
      if (this.elReplayHeadline) this.elReplayHeadline.textContent = state.replay.headline;
      if (this.elReplayShots) this.elReplayShots.textContent = `${state.replay.rallyShots} SHOTS`;
      if (this.elReplayFill) {
        this.elReplayFill.style.width = `${Math.round(state.replay.progress * 100)}%`;
      }
      return;
    }

    const s = state.score;
    const isAiVsAi = state.config.controlMode === 'ai_vs_ai';

    if (this.elSetTitle) this.elSetTitle.textContent = `ISLAND OPEN · SET ${s.currentSet}`;
    if (this.elDiscTag) this.elDiscTag.textContent = state.config.discipline;
    this.elServeNear?.classList.toggle('active', s.servingTeam === 'near');
    this.elServeFar?.classList.toggle('active', s.servingTeam === 'far');
    if (this.elNearName) this.elNearName.textContent = state.nearTeamLabel;
    if (this.elFarName) this.elFarName.textContent = state.farTeamLabel;
    if (this.elNearSets) this.elNearSets.textContent = String(s.nearSets);
    if (this.elFarSets) this.elFarSets.textContent = String(s.farSets);
    if (this.elNearPts) this.elNearPts.textContent = String(s.nearPoints);
    if (this.elFarPts) this.elFarPts.textContent = String(s.farPoints);

    if (this.elRallyStrip) {
      this.elRallyStrip.innerHTML = `
        <span class="mini-pill">拍數 <strong>${s.rallyCount}</strong></span>
        ${isAiVsAi ? `<span class="mini-pill"><strong>AI VS AI 觀戰</strong></span>` : ''}
        ${
          state.lastShotInfo
            ? `<span class="mini-pill">${state.lastShotInfo.label} · <strong>${state.lastShotInfo.speedKmh} km/h</strong></span>
               <span class="mini-pill">${state.lastShotInfo.angleBadge}</span>`
            : ''
        }
        ${s.isDeuce ? `<span class="mini-pill"><strong>DEUCE</strong></span>` : ''}
      `;
    }

    if (this.elVenueSelect && document.activeElement !== this.elVenueSelect) {
      this.elVenueSelect.value = state.config.venue;
    }
    if (this.elCamBtn) this.elCamBtn.textContent = `鏡頭：${CAMERA_LABELS[state.config.cameraMode]}`;
    if (this.elCtrlBtn) this.elCtrlBtn.textContent = `操控：${CONTROL_LABELS[state.config.controlMode]}`;
    if (this.elAiVsAiBtn) {
      this.elAiVsAiBtn.textContent = isAiVsAi ? '接手操控 (P)' : '雙 AI 對打 (P)';
      this.elAiVsAiBtn.classList.toggle('active', isAiVsAi);
    }
    if (this.elReplayBtn) {
      this.elReplayBtn.style.display = state.replay.canManualReplay ? 'inline-flex' : 'none';
    }
    if (this.elSndBtn) {
      this.elSndBtn.textContent = state.config.soundEnabled ? '音效 開' : '音效 關';
      this.elSndBtn.classList.toggle('active', state.config.soundEnabled);
    }

    if (this.elBanner) {
      if (state.lastBannerText) {
        this.elBanner.style.display = 'block';
        this.elBanner.className = `hud-banner ${state.lastBannerAccent}`;
        this.elBanner.textContent = state.lastBannerText;
      } else {
        this.elBanner.style.display = 'none';
      }
    }

    if (this.elServePrompt) {
      this.elServePrompt.style.display = state.canHumanServe ? 'block' : 'none';
      const prompt = state.touchEnabled
        ? '輪到你發球！點 HIT / LOB 發高遠球，DROP 發網前短球'
        : '輪到你發球！按 左鍵 / J / Space 發高遠球，或 右鍵 / K 發網前短球';
      if (state.canHumanServe && this.elServePrompt.textContent !== prompt) this.elServePrompt.textContent = prompt;
    }

    const staminaPct = Math.round(state.playerStamina);
    const staminaColor =
      staminaPct < 30 ? '#ef4444' : staminaPct < 55 ? '#f59e0b' : '#10b981';
    if (this.elStaminaLabel) {
      const prefix = isAiVsAi ? '近端 AI 體力' : '體力';
      this.elStaminaLabel.textContent = staminaPct < 35 ? `${prefix} (喘氣中)` : prefix;
    }
    if (this.elStaminaFill) {
      this.elStaminaFill.style.width = `${staminaPct}%`;
      this.elStaminaFill.style.background = staminaColor;
    }
    if (this.elStaminaVal) {
      this.elStaminaVal.textContent = `${staminaPct}%`;
    }

    if (this.elLegend) {
      const legendHtml =
        state.config.controlMode === 'ai_vs_ai'
          ? `<strong>雙 AI 自動對戰觀戰中</strong> · <kbd>P</kbd> 接手操控 · <kbd>R</kbd> 慢動作重播 · <kbd>M</kbd> 角色 · <kbd>V</kbd> 場館 · <kbd>C</kbd> 鏡頭 · <kbd>F</kbd> 4:5 劇場`
          : state.config.controlMode === 'hybrid'
            ? `<kbd>WASD</kbd>/<kbd>方向鍵</kbd> 移動 · <kbd>滑鼠</kbd> 瞄準 · <kbd>左鍵</kbd> 強攻 · <kbd>右鍵</kbd> 放網 · <kbd>Space</kbd> 墊步/飛撲 · <kbd>R</kbd> 重播 · <kbd>M</kbd> 角色 · <kbd>P</kbd> 雙AI${state.partnerStamina !== null ? ' · <kbd>Tab</kbd> 換人' : ''}`
            : state.config.controlMode === 'keyboard'
              ? `<kbd>WASD</kbd>/<kbd>方向鍵</kbd> 移動 · <kbd>J</kbd> 高遠 · <kbd>K</kbd> 放網 · <kbd>L</kbd> 殺球 · <kbd>U</kbd> 挑球 · <kbd>Space</kbd> 墊步/飛撲 · <kbd>R</kbd> 重播 · <kbd>M</kbd> 角色 · <kbd>P</kbd> 雙AI${state.partnerStamina !== null ? ' · <kbd>Tab</kbd> 換人' : ''}`
              : `<kbd>滑鼠</kbd> 跑位與落點 · <kbd>左鍵</kbd> 強攻 · <kbd>右鍵</kbd> 放網 · <kbd>Space</kbd> 跳殺/飛撲 · <kbd>R</kbd> 重播 · <kbd>M</kbd> 角色 · <kbd>P</kbd> 雙AI`;
      if (this.elLegend.innerHTML !== legendHtml) {
        this.elLegend.innerHTML = legendHtml;
      }
    }
  }

  private renderMenu(state: GameUIState): void {
    const showOverlay = state.phase === 'menu' || state.isPaused || state.phase === 'match_over';
    const sig = showOverlay
      ? `${state.phase}|${state.isPaused}|${state.config.discipline}|${state.config.venue}|${state.config.controlMode}|${state.config.difficulty}|${state.config.pointsToWin}|${state.config.cameraMode}|${state.score.nearSets}-${state.score.farSets}-${state.score.nearPoints}-${state.score.farPoints}`
      : 'hidden';

    if (sig === this.lastMenuSignature) return;
    this.lastMenuSignature = sig;

    if (!showOverlay) {
      this.menuRoot.innerHTML = '';
      return;
    }

    if (state.phase === 'match_over') {
      const won = state.score.nearSets > state.score.farSets;
      const isAiVsAi = state.config.controlMode === 'ai_vs_ai';
      const champLabel = won ? state.nearTeamLabel : state.farTeamLabel;
      this.menuRoot.innerHTML = `
        <div class="modal-backdrop">
          <div class="tournament-panel" style="max-width:480px;text-align:center;">
            <div class="panel-eyebrow">ISLAND OPEN · FULL TIME</div>
            <h1 class="panel-title">${isAiVsAi ? `🏆 ${champLabel} 奪冠！` : won ? '🏆 奪得冠軍！' : '惜敗落幕'}</h1>
            <p class="panel-sub">
              最終局數 <strong>${state.score.nearSets} - ${state.score.farSets}</strong>（本局 ${state.score.nearPoints} - ${state.score.farPoints}）· 最長多拍 ${state.score.longestRally} 拍${isAiVsAi ? '<br/><span>雙 AI 觀戰模式：即將自動開始下一場...</span>' : ''}
            </p>
            <div class="primary-actions" style="justify-content:center;">
              <button id="btn-rematch" class="btn-primary">立即再戰</button>
              <button id="btn-back-title" class="btn-secondary">回主選單</button>
            </div>
          </div>
        </div>
      `;
      this.menuRoot.querySelector('#btn-rematch')?.addEventListener('click', () => {
        this.game.startMatch();
      });
      this.menuRoot.querySelector('#btn-back-title')?.addEventListener('click', () => {
        this.game.returnToMenu();
      });
      return;
    }

    const isPause = state.isPaused && state.phase !== 'menu';
    const c = state.config;

    this.menuRoot.innerHTML = `
      <div class="modal-backdrop">
        <div class="tournament-panel">
          <div class="panel-eyebrow">${isPause ? 'MATCH PAUSED' : 'JAPAN OPEN 3D BADMINTON'}</div>
          <h1 class="panel-title">${isPause ? '比賽暫停與場館設定' : 'ISLAND OPEN 3D 羽毛球'}</h1>
          <p class="panel-sub">
            真實羽球氣動下墜與擦網物理、程式化步法與飛撲救球、單雙打即時切換、雙 AI 觀戰與四大日系場景。
          </p>

          <div class="section-block">
            <div class="section-label">1. 賽制項目（單打 ＋ 雙打）</div>
            <div class="option-grid">
              ${DISCIPLINES.map(
                (d) => `
                  <button class="choice-btn ${c.discipline === d.id ? 'selected' : ''}" data-disc="${d.id}">
                    <div class="choice-title">${d.title}</div>
                    <div class="choice-sub">${d.sub}</div>
                  </button>
                `
              ).join('')}
            </div>
          </div>

          <div class="section-block">
            <div class="section-label">2. 比賽場景（點擊即時預覽 3D 場館）</div>
            <div class="option-grid venues">
              ${VENUES.map(
                (v) => `
                  <button class="choice-btn ${c.venue === v.id ? 'selected' : ''}" data-venue="${v.id}">
                    <div class="choice-title">
                      <span class="venue-dot" style="background:${v.accentHex}"></span>
                      ${v.name}
                    </div>
                    <div class="choice-sub">${v.subtitle}</div>
                  </button>
                `
              ).join('')}
            </div>
          </div>

          <div class="settings-row">
            <div>
              <div class="section-label">操控 ／ 雙 AI 對打</div>
              <div class="seg-group">
                ${(['hybrid', 'keyboard', 'mouse', 'ai_vs_ai'] as ControlMode[])
                  .map(
                    (m) =>
                      `<button class="seg-btn ${c.controlMode === m ? 'selected' : ''}" data-ctrl="${m}" title="${CONTROL_LABELS[m]}">${MENU_CONTROL_LABELS[m]}</button>`
                  )
                  .join('')}
              </div>
            </div>
            <div>
              <div class="section-label">AI 強度</div>
              <div class="seg-group">
                ${(
                  [
                    ['rookie', '新手'],
                    ['club', '社團'],
                    ['open', '公開賽'],
                  ] as Array<[Difficulty, string]>
                )
                  .map(
                    ([id, label]) =>
                      `<button class="seg-btn ${c.difficulty === id ? 'selected' : ''}" data-diff="${id}">${label}</button>`
                  )
                  .join('')}
              </div>
            </div>
            <div>
              <div class="section-label">單局分數</div>
              <div class="seg-group">
                ${([7, 11, 21] as Array<7 | 11 | 21>)
                  .map(
                    (pts) =>
                      `<button class="seg-btn ${c.pointsToWin === pts ? 'selected' : ''}" data-pts="${pts}">${pts} 分</button>`
                  )
                  .join('')}
              </div>
            </div>
          </div>

          <div class="primary-actions">
            ${
              isPause
                ? `<button id="btn-restart" class="btn-secondary">重新開賽</button>
                   <button id="btn-resume" class="btn-primary">繼續比賽</button>`
                : `<button id="btn-start-match" class="btn-primary">開始比賽</button>`
            }
          </div>
          ${isPause ? '' : '<div id="online-lobby-slot" class="online-lobby-slot"></div>'}
        </div>
      </div>
    `;

    this.menuRoot.querySelectorAll('[data-disc]').forEach((el) => {
      el.addEventListener('click', () => {
        const disc = (el as HTMLElement).dataset.disc as Discipline;
        this.game.setDisciplinePreview(disc);
      });
    });

    this.menuRoot.querySelectorAll('[data-venue]').forEach((el) => {
      el.addEventListener('click', () => {
        const venue = (el as HTMLElement).dataset.venue as VenueId;
        this.game.setVenue(venue);
      });
    });

    this.menuRoot.querySelectorAll('[data-ctrl]').forEach((el) => {
      el.addEventListener('click', () => {
        this.game.setControlMode((el as HTMLElement).dataset.ctrl as ControlMode);
      });
    });

    this.menuRoot.querySelectorAll('[data-diff]').forEach((el) => {
      el.addEventListener('click', () => {
        this.game.setDifficulty((el as HTMLElement).dataset.diff as Difficulty);
      });
    });

    this.menuRoot.querySelectorAll('[data-pts]').forEach((el) => {
      el.addEventListener('click', () => {
        this.game.setPointsToWin(Number((el as HTMLElement).dataset.pts) as 7 | 11 | 21);
      });
    });

    this.menuRoot.querySelector('#btn-start-match')?.addEventListener('click', () => {
      this.game.startMatch();
    });
    this.menuRoot.querySelector('#btn-resume')?.addEventListener('click', () => {
      this.game.resumeMatch();
    });
    this.menuRoot.querySelector('#btn-restart')?.addEventListener('click', () => {
      this.game.startMatch();
    });
  }
}
