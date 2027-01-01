import * as THREE from 'three';
import { simRandom } from '../engine/Rng';
import {
  CameraMode,
  ControlMode,
  Difficulty,
  Discipline,
  HitQuality,
  MatchConfig,
  MatchPhase,
  PointEndInfo,
  ShotEvent,
  ShotType,
  TeamSide,
  VenueId,
} from '../types';
import { COURT, getServePosition } from '../engine/CourtConstants';
import { ShuttlePhysics, solveShotWithRacketFace } from '../engine/ShuttlePhysics';
import { ShuttleVisuals } from '../engine/ShuttleVisuals';
import { AudioEngine } from '../engine/AudioEngine';
import { RulesEngine, ScoreSnapshot } from './RulesEngine';
import { ProceduralCharacter } from '../characters/ProceduralCharacter';
import { planFootwork, planRecovery, m3On } from '../characters/FootworkPlanner';
import { getRosterForDiscipline, DisciplineRoster } from '../characters/RosterPresets';
import { AIDecision, BadmintonAI, getHitQuality } from '../ai/BadmintonAI';
import {
  QueuedShotCommand,
  TouchButtonId,
  TouchControlElements,
  TouchJoystickState,
  TouchTimingGrade,
} from '../input/InputManager';
import { VenueManager } from '../scenes/VenueManager';
import { DynamicCamera } from '../camera/DynamicCamera';
import { InputManager } from '../input/InputManager';
import { RealismStats } from '../debug/RealismStats';
import { DEFAULT_REALISM, getBaseStrokeSpeed } from '../engine/RealismProfile';
import {
  LUNGE_RECOIL_SPEED,
  approachSpeed,
  getMoveLimits,
  stepVelocity,
} from '../engine/MovementModel';
import { ReplayManager } from './ReplayManager';
import { toggleCharacterStyle } from '../characters/CharacterStyle';
import { motionOn, toggleLegacyMotion } from '../characters/MotionConfig';
import {
  ContactMotionShape,
  N2_LUNGE_STEP_TIME,
  contactMotionRemaining,
  contactMotionSpeed,
  makeContactMotion,
} from '../characters/ContactMotion';
import type { MotionRecorder } from '../debug/MotionRecorder';
import { StickFigureOverlay, StickMode } from '../debug/StickFigureOverlay';
import { ControllerAim, HumanControlMode, LocalController, PlayerController } from './PlayerController';
import type { PlayerReplaySnapshot } from '../characters/ProceduralCharacter';

export interface GameUIState {
  phase: MatchPhase;
  config: MatchConfig;
  score: ScoreSnapshot;
  nearTeamLabel: string;
  farTeamLabel: string;
  playerStamina: number;
  partnerStamina: number | null;
  controlledPlayerName: string;
  lastBannerText: string;
  lastBannerAccent: 'gold' | 'emerald' | 'crimson' | 'sky';
  lastShotInfo: { label: string; speedKmh: number; quality: HitQuality; angleBadge: string } | null;
  canHumanServe: boolean;
  isPaused: boolean;
  lastPointInfo: PointEndInfo | null;
  replay: {
    active: boolean;
    progress: number;
    rallyShots: number;
    headline: string;
    canManualReplay: boolean;
  };
  /** Mobile touch controls are enabled (coarse pointer, first touch, or ?touch=1) */
  touchEnabled: boolean;
}

/** Per-frame state for the touch overlay (joystick, MOVE/SET label, timing ring) — polled by GameUI */
export interface TouchHudState {
  enabled: boolean;
  /** Controls should be on screen (live match, human in control, no menu/replay) */
  visible: boolean;
  mode: 'move' | 'set';
  joystick: TouchJoystickState;
  /** Timing ring for the human's upcoming stroke, or null when nothing is incoming */
  ring: {
    /** Seconds until the ideal press moment (ring closes on the target at 0) */
    toIdeal: number;
    /** Half-width of the green "perfect" window in seconds */
    perfectHalf: number;
    /** Seconds of lead the ring shows before the ideal moment (outer radius) */
    lead: number;
    inPerfect: boolean;
    /** A swing is already scheduled (press accepted) */
    locked: boolean;
  } | null;
  /** Last touch press grade, for the PERFECT/GOOD popup */
  lastGrade: TouchTimingGrade | null;
  lastGradeAge: number;
  /** Human player's feet in CSS px (for the world-space ring), null when off-screen */
  playerScreen: { x: number; y: number } | null;
  canServe: boolean;
}

/** Touch timing: seconds of lead shown by the ring, perfect / good half windows */
const TOUCH_RING_LEAD = 0.75;
const TOUCH_PERFECT_HALF = 0.085;
const TOUCH_GOOD_HALF = 0.2;
/** SET mode (joystick aims, footwork automatic) starts this long before the estimated contact */
const TOUCH_SET_WINDOW = 1.05;

const DEFAULT_CONFIG: MatchConfig = {
  discipline: 'WS',
  venue: 'japan-open',
  controlMode: 'hybrid',
  cameraMode: 'dynamic',
  difficulty: 'club',
  pointsToWin: 11,
  setsToWin: 2,
  cinematicHud: false,
  showcase45: false,
  soundEnabled: true,
};

/** A stroke whose swing has been (or will be) started ahead of the physical contact */
interface ScheduledHit {
  seq: number;
  contactT: number; // shuttle flight clock
  shotType: ShotType;
  aimX: number;
  aimZ: number;
  isJumpSmash: boolean;
  isUnderhand: boolean;
  isBackhand: boolean;
  began: boolean;
  /** Human auto-timing: aim is read from the input at contact */
  humanAim: boolean;
  /** Touch press timing grade (green ring) carried to the contact quality */
  timingGrade?: TouchTimingGrade | null;
}

/** What a scripted test controller may look at each step (see BotController) */
export interface BotTickContext {
  dt: number;
  now: number;
  phase: MatchPhase;
  actor: ProceduralCharacter;
  /** +1 near, -1 far: world -> player frame */
  s: 1 | -1;
  shuttle: ShuttlePhysics;
  shotSequence: number;
  isServer: boolean;
}

/** Online host: the game reports what the guest needs (see net/OnlineSession) */
export interface HostNetHooks {
  onMatchStart?(): void;
  onLaunch?(e: {
    origin: THREE.Vector3;
    vel: THREE.Vector3;
    team: TeamSide;
    shotType: ShotType;
    slice: number;
    tumbling: boolean;
    quality: HitQuality;
    underhand: boolean;
    faceNormal: THREE.Vector3;
    blackFlash: boolean;
    jumpSmash: boolean;
    dive: boolean;
    hitterId: string;
    serve: boolean;
    /** Phase 4: the launch happened this long ago in sim time (rewound late guest hit) */
    lateBy: number;
  }): void;
  onServeReset?(pos: THREE.Vector3, team: TeamSide): void;
  onPoint?(info: PointEndInfo, score: ScoreSnapshot): void;
  onBanner?(text: string, accent: GameUIState['lastBannerAccent'], duration: number): void;
  /** After every simulation step */
  onStep?(dt: number): void;
}

/** Online guest: what the game draws each frame comes from here (see net/OnlineSession GuestSession) */
export interface GuestNetView {
  /** Host sim time (ms) the guest is showing now */
  renderTimeMs(): number;
  /** Apply events whose host time is <= renderTimeMs (called once per frame) */
  drainEvents(upToMs: number, apply: (e: import('../net/Protocol').GameEvent) => void): void;
  /** Interpolated pose of a player at renderTimeMs, or null before the first snapshot */
  pose(id: string): { a: PlayerReplaySnapshot; b: PlayerReplaySnapshot; t: number; stamina: number } | null;
  /** Shuttle position from the latest snapshot and whether the host has it in flight */
  shuttle(): { x: number; y: number; z: number; active: boolean } | null;
  phase(): MatchPhase;
  score(): ScoreSnapshot | null;
  lastShot(): GameUIState['lastShotInfo'];
  /** Called after each guest frame (send input) */
  afterFrame(dt: number): void;
}

const SHOT_LABELS: Record<ShotType, string> = {
  serve: 'SERVE 發球',
  clear: 'CLEAR 高遠球',
  drop: 'DROP 切球',
  smash: 'SMASH 殺球',
  drive: 'DRIVE 平抽',
  net: 'NET 網前小球',
  lift: 'LIFT 挑球',
};

export class BadmintonGame {
  public config: MatchConfig = { ...DEFAULT_CONFIG };
  public phase: MatchPhase = 'menu';
  public isPaused = false;

  private container: HTMLElement;
  private renderer: THREE.WebGLRenderer;
  private scene: THREE.Scene;
  private dynamicCam: DynamicCamera;
  private venueManager: VenueManager;
  private shuttlePhysics = new ShuttlePhysics();
  private shuttleVisuals = new ShuttleVisuals();
  private rules: RulesEngine;
  private ai = new BadmintonAI();
  private audio = new AudioEngine();
  private input: InputManager;

  private playersGroup = new THREE.Group();
  private nearPlayers: ProceduralCharacter[] = [];
  private farPlayers: ProceduralCharacter[] = [];
  private controlledNearIndex: 0 | 1 = 0;
  private roster: DisciplineRoster;

  private shotSequence = 0;
  /** N2: per AI actor, the contact-anchored pelvis profile of the coming / just played contact */
  private contactMotion = new Map<
    string,
    {
      seq: number;
      shape: ContactMotionShape;
      dirX: number;
      dirZ: number;
      stopX: number;
      stopZ: number;
      tauPlan: number;
      lungeStepped: boolean;
    }
  >();
  private elapsed = 0;
  private phaseTimer = 0;
  private aiServeDelay = 0.7;
  private netFaultPending = false;
  private lastBannerText = '';
  private lastBannerAccent: GameUIState['lastBannerAccent'] = 'sky';
  private bannerTimer = 0;
  private lastShotInfo: GameUIState['lastShotInfo'] = null;
  private lastPointInfo: PointEndInfo | null = null;
  private squeakCooldown = 0;
  private footstepCooldown = 0;
  private hitStopTimer = 0;
  /** Sim time of each team's last racket contact (split-step beat timing) */
  private lastHitTime: Record<TeamSide, number> = { near: -99, far: -99 };
  private lastShotWasBlackFlash = false;
  private lastHumanControlMode: Exclude<ControlMode, 'ai_vs_ai'> = 'hybrid';
  private autoRematchTimer = 0;
  private replay = new ReplayManager();
  private replayPendingDelay = 0;
  private lastReplayProgress = 0;
  private lastReplayHeadline = 'RALLY HIGHLIGHTS';
  private lastReplayShots = 0;

  /** Opt-in realism telemetry (`?stats`) and fixed-step fast simulation for headless measurement */
  public stats: RealismStats | null = null;
  public simSpeed = 1;
  /** Debug (?stats&pausehit): freeze on every racket contact so frames can be inspected */
  public debugPauseOnHit = false;
  public debugFrozen = false;
  /** M7 motion telemetry (`?stats` / `?motionlog`), stick-figure overlay (`?stick`, key B) */
  public motionRec: MotionRecorder | null = null;
  public stickOverlay: StickFigureOverlay | null = null;
  /** Video-match mode (?videomatch): render hooks and an externally owned viewport (off / null in normal play) */
  public videoMatchHooks: { beforeRender?: (dt: number) => void; afterRender?: () => void } | null = null;
  public externalViewport = false;
  /** Fixed simulation step rate used with simSpeed > 1 (`?simhz=240` for finer motion sampling); simSpeed 0 = manual stepping */
  public simStepHz = 60;
  /**
   * Video-match sandbox (src/debug/videomatch, ?videomatch only): rally logic, AI and shuttle are parked,
   * the players stand idle, and players listed in videoMatchPuppets are not touched at all by the game
   * (a plugin poses them). Off by default; normal play never enters updateVideoMatchSandbox().
   */
  public videoMatchSandbox = false;
  public videoMatchPuppets = new Set<string>();

  private scheduledHits = new Map<string, ScheduledHit>();

  // --- Online play Phase 0 / 1 ---
  /** Phase 0: fixed 60 Hz simulation steps with an accumulator (online play, ?fixedstep); off = one variable step per frame */
  public fixedStep60 = false;
  private stepAccum = 0;
  /** Phase 0: hit-stop only slows the camera and never freezes the simulation (online play keeps host time linear) */
  public cosmeticHitStop = false;
  /** Phase 1: the half the local keyboard / mouse / touch player is on */
  private localSide: TeamSide = 'near';
  private localController!: LocalController;
  /** Test bots: drive the local slot instead of this browser's input */
  private localCtrlOverride: PlayerController | null = null;
  /** A second human on a given slot (the online guest, driven from the host), null = AI */
  private remoteHuman: { team: TeamSide; slot: 0 | 1; ctrl: PlayerController } | null = null;
  /** Controllers that want a tick each step (test bots) */
  private botTickers: Array<{ ctrl: PlayerController & { tick?: (ctx: BotTickContext) => void }; team: TeamSide; slot: 0 | 1 }> = [];
  private frameVec = new THREE.Vector3();
  /** Test switch (?renderevery=N): draw every Nth frame, 0 = never (headless network tests on software GL) */
  public renderEvery = 1;
  private renderCount = 0;
  /** Online host hooks (null offline) */
  public netHooks: HostNetHooks | null = null;
  /** Online: highlight replays and pause are off (they would stop the host's clock) */
  public onlineMode: 'offline' | 'host' | 'guest' = 'offline';
  /** Set by the online session: the player asked to leave (menu button) */
  public onlineLeaveHandler: (() => void) | null = null;
  private guestView: GuestNetView | null = null;
  private guestRenderMs = 0;
  private guestShuttleTarget = 0;
  private guestLaunchH = 0;
  /** Phase 4: last launch (re-simulated to rewind late guest hits) and its sim time */
  private lastLaunch: {
    origin: THREE.Vector3;
    vel: THREE.Vector3;
    team: TeamSide;
    shotType: ShotType;
    slice: number;
    tumbling: boolean;
  } | null = null;
  private launchSimTime = 0;
  private launchLateBy = 0;
  /** Phase 4 counters for the host (remote presses with a chosen contact) */
  public netHitStats = { chosenFuture: 0, rewound: 0, fallback: 0, lateMsSum: 0 };

  /** Touch controls: estimated contact of the human's upcoming stroke + SET-mode / aim state */
  private touchCtx = {
    seq: -1,
    contactT: 0,
    contactY: 0,
    ideal: 0.3,
    hasContact: false,
    setMode: false,
    setSeq: -1,
    aimX: 0,
    /** 0 = shortest, 1 = deepest for the chosen shot type */
    aimDepth: 0.55,
    lastGrade: null as TouchTimingGrade | null,
    lastGradeAt: -99,
  };
  private touchAimWorld = new THREE.Vector3(0, 0, -3.9);
  private screenVec = new THREE.Vector3();
  private pendingServe: {
    server: ProceduralCharacter;
    short: boolean;
    timer: number;
    /** M1: serve target picked when the swing starts (so the racket face is known before contact) */
    target?: { x: number; z: number };
  } | null = null;

  private rafId = 0;
  private lastFrameMs = 0;
  private uiCallback: (state: GameUIState) => void;
  private uiEmitAccum = 0;

  private replayKeyHandler = (e: KeyboardEvent): void => {
    // M: switch between the skinned player model and the original procedural character
    if (e.code === 'KeyM' && !e.repeat && !(e.target instanceof HTMLInputElement)) {
      toggleCharacterStyle();
      return;
    }
    // N: switch between the new motion model (M1-M10) and the legacy motion
    if (e.code === 'KeyN' && !e.repeat && !(e.target instanceof HTMLInputElement)) {
      const on = toggleLegacyMotion();
      console.info(`[motion] ${on ? 'new motion model' : 'legacy motion'}`);
      return;
    }
    if (this.phase === 'menu' || this.isPaused) return;
    if (e.code === 'KeyR' && this.onlineMode === 'offline' && !this.replay.active && this.replay.canReplay()) {
      e.preventDefault();
      this.triggerManualReplay();
    } else if (this.replay.active && (e.code === 'Space' || e.code === 'Escape')) {
      e.preventDefault();
      e.stopPropagation();
      this.skipReplay();
    }
  };

  constructor(container: HTMLElement, onStateUpdate: (state: GameUIState) => void) {
    this.container = container;
    this.uiCallback = onStateUpdate;

    // Renderer
    // ?videomatch: transparent clear so the game can be laid over a match video (normal play unchanged)
    const videoMatch = typeof window !== 'undefined' && new URLSearchParams(window.location.search).has('videomatch');
    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      powerPreference: 'high-performance',
      ...(videoMatch ? { alpha: true } : {}),
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setSize(container.clientWidth || window.innerWidth, container.clientHeight || window.innerHeight);
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.06;
    container.appendChild(this.renderer.domElement);

    // Scene & Camera
    this.scene = new THREE.Scene();
    const aspect = (container.clientWidth || window.innerWidth) / Math.max(1, container.clientHeight || window.innerHeight);
    this.dynamicCam = new DynamicCamera(aspect);

    // Subsystems
    this.venueManager = new VenueManager(this.scene);
    this.scene.add(this.venueManager.root);
    this.shuttleVisuals.bindNetMesh(this.venueManager.netMesh);
    this.scene.add(this.shuttleVisuals.group);
    this.scene.add(this.playersGroup);

    this.rules = new RulesEngine(this.config);
    this.roster = getRosterForDiscipline(this.config.discipline);
    this.input = new InputManager(this.dynamicCam.camera, this.renderer.domElement);
    // Phase 0: buffered presses expire on simulation time
    this.input.clock = () => this.elapsed;
    this.localController = new LocalController(
      this.input,
      () => this.humanControlMode(),
      () => ({
        active: this.usingTouchAim(),
        setMode: this.touchCtx.setMode,
        aimX: this.touchCtx.aimX,
        aimDepth: this.touchCtx.aimDepth,
        depthMetres: Math.abs(this.touchAimWorld.z),
      })
    );

    // Bind hotkeys
    this.input.onAnyInteract = () => this.audio.unlock();
    this.input.onTouchDetected = () => {
      this.applyTouchViewOffset();
      this.emitUIState();
    };
    this.input.onTouchShot = (cmd, button) => this.gradeTouchPress(cmd, button);
    this.input.onToggleCamera = () => this.cycleCameraMode();
    this.input.onCycleVenue = () => this.cycleVenue();
    this.input.onToggleCinematic = () => this.setCinematicHud(!this.config.cinematicHud);
    this.input.onToggleShowcase45 = () => this.setShowcase45(!this.config.showcase45);
    this.input.onToggleAiVsAi = () => this.toggleAiVsAi();
    this.input.onTogglePause = () => {
      if (this.onlineMode !== 'offline') return;
      if (this.replay.active) {
        this.skipReplay();
        return;
      }
      if (this.phase !== 'menu' && this.phase !== 'match_over') {
        this.isPaused = !this.isPaused;
        this.emitUIState();
      }
    };

    window.addEventListener('resize', this.handleResize);
    window.addEventListener('keydown', this.replayKeyHandler, true);

    // Spawn initial roster and start lively background demo rally behind title screen
    this.rebuildPlayers();
    this.prepareServe(true);
    this.emitUIState();

    this.lastFrameMs = performance.now();
    this.loop(this.lastFrameMs);
  }

  private handleResize = (): void => {
    if (this.externalViewport) return;
    const fullW = window.innerWidth;
    const fullH = Math.max(1, window.innerHeight);
    if (this.config.showcase45) {
      // Exact 4:5 portrait framing matching the Threads post video!
      const targetH = fullH;
      const targetW = Math.min(fullW, Math.round(targetH * 0.8));
      this.container.style.width = `${targetW}px`;
      this.container.style.height = `${targetH}px`;
      this.container.style.left = `${Math.round((fullW - targetW) * 0.5)}px`;
      this.renderer.setSize(targetW, targetH);
      this.dynamicCam.resize(targetW / targetH);
    } else {
      this.container.style.width = '100%';
      this.container.style.height = '100%';
      this.container.style.left = '0px';
      this.renderer.setSize(fullW, fullH);
      this.dynamicCam.resize(fullW / fullH);
    }
    this.applyTouchViewOffset();
  };

  /**
   * Portrait phones with touch controls: the joystick/buttons cover the bottom of the screen where the near
   * player stands, so shift the rendered view (asymmetric frustum, same framing/FOV) to lift the court up.
   */
  private applyTouchViewOffset(): void {
    if (this.externalViewport) return;
    const cam = this.dynamicCam.camera;
    const size = this.renderer.getSize(new THREE.Vector2());
    const portrait = size.y > size.x * 1.2;
    if (this.input.touchEnabled && portrait && !this.config.showcase45) {
      cam.setViewOffset(size.x, size.y, 0, Math.round(size.y * 0.15), size.x, size.y);
    } else if (cam.view && cam.view.enabled) {
      cam.clearViewOffset();
    }
  }

  // --- Public UI Controls ---
  public startMatch(partial?: Partial<MatchConfig>): void {
    // The online guest's match is started by the host (startGuestMatch)
    if (this.onlineMode === 'guest' && !this.guestStarting) return;
    this.audio.unlock();
    if (partial) {
      const venueChanged = partial.venue && partial.venue !== this.config.venue;
      this.config = { ...this.config, ...partial };
      if (venueChanged) this.applyVenue(this.config.venue);
    }
    this.input.controlMode = this.config.controlMode;
    this.dynamicCam.mode = this.config.cameraMode;
    this.audio.enabled = this.config.soundEnabled;

    this.rules.resetMatch(this.config);
    this.replay.resetRally();
    this.replayPendingDelay = 0;
    this.lastReplayProgress = 0;
    this.rebuildPlayers();
    this.isPaused = false;
    this.lastPointInfo = null;
    this.lastShotInfo = null;
    this.phase = 'serve_ready';
    this.applyLocalSideView();
    this.updateSelectionRings();
    this.venueManager.updateScoreboards(0, 0, 0, 0);
    this.prepareServe(false);
    this.showBanner(`${this.config.discipline} MATCH START`, 'emerald', 1.6);
    this.emitUIState();
    this.netHooks?.onMatchStart?.();
  }

  private guestStarting = false;

  /** Online guest: start the match the host started, on the given half, then draw the host's world */
  public startGuestMatch(cfg: Partial<MatchConfig>, side: TeamSide, view: GuestNetView): void {
    this.onlineMode = 'guest';
    this.guestView = view;
    this.localSide = side;
    this.rebuildBotTickers();
    this.cosmeticHitStop = true;
    this.guestStarting = true;
    const mode = this.config.controlMode === 'ai_vs_ai' ? this.lastHumanControlMode : this.config.controlMode;
    try {
      this.startMatch({ ...cfg, controlMode: mode });
    } finally {
      this.guestStarting = false;
    }
    this.shuttlePhysics.resetAt(0, 1.0, 0, 'near');
    this.guestRenderMs = view.renderTimeMs();
    this.guestShuttleTarget = 0;
  }

  /** Leave online play (either role) and go back to the title menu */
  public leaveOnline(): void {
    this.onlineLeaveHandler = null;
    this.onlineMode = 'offline';
    this.guestView = null;
    this.netHooks = null;
    this.remoteHuman = null;
    this.rebuildBotTickers();
    this.fixedStep60 = false;
    this.cosmeticHitStop = false;
    this.localSide = 'near';
    this.returnToMenu();
  }

  public returnToMenu(): void {
    // Online: leaving the match ends the session (the session calls leaveOnline, which comes back here)
    if (this.onlineMode !== 'offline' && this.onlineLeaveHandler) {
      const h = this.onlineLeaveHandler;
      this.onlineLeaveHandler = null;
      h();
      return;
    }
    this.isPaused = false;
    this.replay.resetRally();
    this.replayPendingDelay = 0;
    this.lastReplayProgress = 0;
    this.phase = 'menu';
    this.applyLocalSideView();
    this.rules.resetMatch(this.config);
    this.rebuildPlayers();
    this.prepareServe(true);
    this.emitUIState();
  }

  public triggerManualReplay(): void {
    if (this.phase === 'menu' || this.replay.active || !this.replay.canReplay()) return;
    const shots = this.lastPointInfo?.rallyLength ?? Math.max(1, this.rules.rallyCount);
    if (this.replay.startReplay(shots)) {
      this.replayPendingDelay = 0;
      this.lastReplayProgress = 0;
      this.emitUIState();
    }
  }

  public skipReplay(): void {
    if (!this.replay.active) return;
    this.replay.stop();
    this.replayPendingDelay = 0;
    this.lastReplayProgress = 0;
    if (this.phase === 'point_celebration') {
      this.phaseTimer = Math.min(this.phaseTimer, 0.25);
    }
    this.emitUIState();
  }

  public resumeMatch(): void {
    this.isPaused = false;
    this.emitUIState();
  }

  public setDisciplinePreview(discipline: Discipline): void {
    if (this.config.discipline === discipline) return;
    this.config.discipline = discipline;
    this.rules.resetMatch(this.config);
    this.rebuildPlayers();
    if (this.phase === 'menu') {
      this.prepareServe(true);
    }
    this.emitUIState();
  }

  public setVenue(venue: VenueId): void {
    this.config.venue = venue;
    this.applyVenue(venue);
    this.emitUIState();
  }

  private applyVenue(venue: VenueId): void {
    this.venueManager.loadVenue(venue);
    this.shuttleVisuals.bindNetMesh(this.venueManager.netMesh);
    const snap = this.rules.getSnapshot();
    this.venueManager.updateScoreboards(snap.nearPoints, snap.farPoints, snap.nearSets, snap.farSets);
  }

  public cycleVenue(): void {
    const order: VenueId[] = ['japan-open', 'finals-night', 'school-gym', 'sakura-seaside'];
    const next = order[(order.indexOf(this.config.venue) + 1) % order.length];
    this.setVenue(next);
    const names: Record<VenueId, string> = {
      'japan-open': 'ISLAND OPEN 主場館',
      'finals-night': 'FINALS NIGHT 聚光燈主場',
      'school-gym': '日系學園體育館',
      'sakura-seaside': '櫻花海風露天球場',
    };
    this.showBanner(names[next], 'sky', 1.5);
  }

  public setControlMode(mode: ControlMode): void {
    if (mode !== 'ai_vs_ai') {
      this.lastHumanControlMode = mode;
    }
    this.config.controlMode = mode;
    this.input.controlMode = mode;
    this.updateSelectionRings();
    if (mode === 'ai_vs_ai' && this.phase === 'serve_ready') {
      this.aiServeDelay = Math.min(this.aiServeDelay, 0.55);
    }
    this.emitUIState();
  }

  public toggleAiVsAi(): void {
    if (this.config.controlMode === 'ai_vs_ai') {
      this.setControlMode(this.lastHumanControlMode);
      if (this.phase !== 'menu') {
        this.showBanner('PLAYER CONTROL · 玩家接手操控', 'sky', 1.4);
      }
    } else {
      this.setControlMode('ai_vs_ai');
      if (this.phase !== 'menu') {
        this.showBanner('AI VS AI · 雙 AI 自動對戰', 'gold', 1.5);
      }
    }
  }

  public setCameraMode(mode: CameraMode): void {
    this.config.cameraMode = mode;
    this.dynamicCam.mode = mode;
    this.emitUIState();
  }

  public cycleCameraMode(): void {
    const order: CameraMode[] = ['dynamic', 'broadcast', 'isometric'];
    const next = order[(order.indexOf(this.config.cameraMode) + 1) % order.length];
    this.setCameraMode(next);
  }

  public setDifficulty(diff: Difficulty): void {
    this.config.difficulty = diff;
    this.emitUIState();
  }

  public setPointsToWin(pts: 7 | 11 | 21): void {
    this.config.pointsToWin = pts;
    this.emitUIState();
  }

  public setCinematicHud(on: boolean): void {
    this.config.cinematicHud = on;
    if (!on && this.config.showcase45) {
      this.config.showcase45 = false;
      this.handleResize();
    }
    this.updateSelectionRings();
    this.emitUIState();
  }

  /** One-click Threads 4:5 Showcase Portrait Mode (4:5 aspect ratio + diegetic HUD-free view!) */
  public setShowcase45(on: boolean): void {
    this.config.showcase45 = on;
    this.config.cinematicHud = on;
    this.handleResize();
    this.updateSelectionRings();
    this.emitUIState();
  }

  public setSoundEnabled(on: boolean): void {
    this.config.soundEnabled = on;
    this.audio.enabled = on;
    if (on) this.audio.unlock();
    this.emitUIState();
  }

  // --- Player & Serve Setup ---
  private rebuildPlayers(): void {
    for (const p of this.nearPlayers) p.dispose();
    for (const p of this.farPlayers) p.dispose();
    while (this.playersGroup.children.length > 0) {
      this.playersGroup.remove(this.playersGroup.children[0]);
    }
    this.nearPlayers = [];
    this.farPlayers = [];
    this.roster = getRosterForDiscipline(this.config.discipline);
    this.controlledNearIndex = 0;

    const humanActive = this.phase !== 'menu' && this.config.controlMode !== 'ai_vs_ai';
    this.roster.near.forEach((pal, idx) => {
      const p = new ProceduralCharacter(`near-${idx}`, 'near', idx as 0 | 1, pal);
      p.isHumanControlled = this.isHumanSlot('near', idx, humanActive);
      this.nearPlayers.push(p);
      this.playersGroup.add(p.root, p.swingTrailMesh);
    });

    this.roster.far.forEach((pal, idx) => {
      const p = new ProceduralCharacter(`far-${idx}`, 'far', idx as 0 | 1, pal);
      p.isHumanControlled = this.isHumanSlot('far', idx, humanActive);
      this.farPlayers.push(p);
      this.playersGroup.add(p.root, p.swingTrailMesh);
    });

    this.updateSelectionRings();
  }

  private updateSelectionRings(): void {
    const humanActive = this.phase !== 'menu' && this.config.controlMode !== 'ai_vs_ai';
    const showRing = humanActive && !this.config.cinematicHud;
    for (const team of ['near', 'far'] as const) {
      this.teamPlayers(team).forEach((p, idx) => {
        p.isHumanControlled = this.isHumanSlot(team, idx, humanActive);
        const isLocal = humanActive && team === this.localSide && idx === this.controlledNearIndex;
        if (isLocal) p.setSelectionVisible(showRing, 0x38bdf8);
        else p.setSelectionVisible(false);
      });
    }
  }

  // --- Online play Phase 1: human slots on either half ---

  private sideSign(team: TeamSide): 1 | -1 {
    return team === 'near' ? 1 : -1;
  }

  private oppTeam(team: TeamSide): TeamSide {
    return team === 'near' ? 'far' : 'near';
  }

  private teamPlayers(team: TeamSide): ProceduralCharacter[] {
    return team === 'near' ? this.nearPlayers : this.farPlayers;
  }

  private localPlayers(): ProceduralCharacter[] {
    return this.teamPlayers(this.localSide);
  }

  private humanControlMode(): HumanControlMode {
    return this.config.controlMode === 'ai_vs_ai' ? this.lastHumanControlMode : this.config.controlMode;
  }

  private isHumanSlot(team: TeamSide, idx: number, humanActive: boolean): boolean {
    const r = this.remoteHuman;
    if (r && this.phase !== 'menu' && team === r.team && idx === r.slot) return true;
    return humanActive && team === this.localSide && idx === this.controlledNearIndex;
  }

  /** Who drives this human-controlled player (null = nobody: the AI plays it) */
  private controllerFor(actor: ProceduralCharacter): PlayerController | null {
    const r = this.remoteHuman;
    if (r && actor.team === r.team && actor.slotIndex === r.slot) return r.ctrl;
    if (actor.team === this.localSide && actor.slotIndex === this.controlledNearIndex) {
      return this.localCtrlOverride ?? this.localController;
    }
    return null;
  }

  /** The controller of this browser's player (a test bot when one is set) */
  public getActiveLocalController(): PlayerController {
    return this.localCtrlOverride ?? this.localController;
  }

  /** Simulation clock in seconds (what buffered presses and controllers run on) */
  public getSimTime(): number {
    return this.elapsed;
  }

  /** The half the local player is on ('near' = classic view). Takes effect at once (camera, aim, input). */
  public setLocalSide(side: TeamSide): void {
    this.localSide = side;
    this.rebuildBotTickers();
    this.applyLocalSideView();
    this.updateSelectionRings();
    this.emitUIState();
  }

  public getLocalSide(): TeamSide {
    return this.localSide;
  }

  /** Test bots: drive the local slot from a script instead of this browser's input (null = back to input) */
  public setLocalControllerOverride(ctrl: PlayerController | null): void {
    this.localCtrlOverride = ctrl;
    this.rebuildBotTickers();
  }

  /** Put a second human (driven by ctrl, e.g. the online guest) on team/slot; null hands it back to the AI */
  public setRemoteHuman(team: TeamSide, slot: 0 | 1, ctrl: PlayerController | null): void {
    this.remoteHuman = ctrl ? { team, slot, ctrl } : null;
    this.rebuildBotTickers();
    this.updateSelectionRings();
  }

  private rebuildBotTickers(): void {
    this.botTickers = [];
    const add = (ctrl: PlayerController | null, team: TeamSide, slot: 0 | 1): void => {
      const c = ctrl as (PlayerController & { tick?: (ctx: BotTickContext) => void }) | null;
      if (c && typeof c.tick === 'function') this.botTickers.push({ ctrl: c, team, slot });
    };
    add(this.localCtrlOverride, this.localSide, this.controlledNearIndex);
    if (this.remoteHuman) add(this.remoteHuman.ctrl, this.remoteHuman.team, this.remoteHuman.slot);
  }

  private applyLocalSideView(): void {
    const s = this.phase === 'menu' ? 1 : this.sideSign(this.localSide);
    this.dynamicCam.sideSign = s;
    this.input.frameSign = s;
  }

  private tickBots(dt: number): void {
    for (const b of this.botTickers) {
      const actor = this.teamPlayers(b.team)[b.slot];
      if (!actor || !actor.isHumanControlled) continue;
      const serverSlot = this.rules.getServerSlotIndex();
      b.ctrl.tick?.({
        dt,
        now: this.elapsed,
        phase: this.phase,
        actor,
        s: this.sideSign(b.team),
        shuttle: this.shuttlePhysics,
        shotSequence: this.shotSequence,
        isServer: this.rules.servingTeam === b.team && serverSlot === b.slot,
      });
    }
  }

  private prepareServe(isMenuDemo: boolean): void {
    const doubles = this.rules.isDoubles();
    const box = this.rules.getServiceBox();
    const servingTeam = this.rules.servingTeam;
    const serverSlot = this.rules.getServerSlotIndex();

    // Ensure human controls the server when near team serves in Doubles (feels super natural!)
    if (!isMenuDemo && doubles && servingTeam === this.localSide) {
      this.controlledNearIndex = serverSlot;
    }
    this.updateSelectionRings();

    const nearSrvPos = getServePosition('near', box, doubles);
    const farSrvPos = getServePosition('far', box, doubles);

    if (!doubles) {
      this.nearPlayers[0].resetPose(nearSrvPos.x, servingTeam === 'near' ? nearSrvPos.z : 3.45);
      this.farPlayers[0].resetPose(farSrvPos.x, servingTeam === 'far' ? farSrvPos.z : -3.45);
    } else {
      const nearRight = this.rules.nearRightSlotIndex;
      const farRight = this.rules.farRightSlotIndex;
      const nearLeft = nearRight === 0 ? 1 : 0;
      const farLeft = farRight === 0 ? 1 : 0;

      if (servingTeam === 'near') {
        const srv = this.nearPlayers[serverSlot];
        const mate = this.nearPlayers[serverSlot === 0 ? 1 : 0];
        srv.resetPose(nearSrvPos.x, nearSrvPos.z);
        mate.resetPose(-nearSrvPos.x * 0.55, 4.55);

        // Receivers diagonal
        const recvSlot = box === 'right' ? farRight : farLeft;
        const recvMate = recvSlot === 0 ? 1 : 0;
        this.farPlayers[recvSlot].resetPose(farSrvPos.x, -3.15);
        this.farPlayers[recvMate].resetPose(-farSrvPos.x * 0.8, -4.5);
      } else {
        const srv = this.farPlayers[serverSlot];
        const mate = this.farPlayers[serverSlot === 0 ? 1 : 0];
        srv.resetPose(farSrvPos.x, farSrvPos.z);
        mate.resetPose(-farSrvPos.x * 0.55, -4.55);

        const recvSlot = box === 'right' ? nearRight : nearLeft;
        const recvMate = recvSlot === 0 ? 1 : 0;
        this.nearPlayers[recvSlot].resetPose(nearSrvPos.x, 3.15);
        this.nearPlayers[recvMate].resetPose(-nearSrvPos.x * 0.8, 4.5);
      }
    }

    // Place shuttle at server's hand
    const serverActor =
      servingTeam === 'near' ? this.nearPlayers[serverSlot] : this.farPlayers[serverSlot];
    const holdPos = serverActor.getRacketHitOrigin(1.08);
    this.shuttlePhysics.resetAt(holdPos.x, holdPos.y, holdPos.z, servingTeam);
    this.netHooks?.onServeReset?.(holdPos, servingTeam);
    this.netFaultPending = false;
    this.scheduledHits.clear();
    this.pendingServe = null;
    this.aiServeDelay = isMenuDemo ? 0.55 : 0.85;
    this.ai.reset();
    this.input.consumeShot();
    this.localCtrlOverride?.consumeShot();
    this.remoteHuman?.ctrl.consumeShot();
  }

  /** Start the serve swing; the shuttle leaves the racket on the swing's contact frame */
  private beginServe(server: ProceduralCharacter, isShortLowServe: boolean): void {
    if (this.pendingServe) return;
    const lead = server.getLeadTimeFor('serve', false, false, true);
    // M1: pick the target now and give the swing its racket face (rWristY / aim offsets used to snap
    // to it on the contact frame)
    const target = motionOn('m1') ? this.pickServeTarget(isShortLowServe) : undefined;
    server.beginStroke({
      shotType: 'serve',
      isBackhand: false,
      isJumpSmash: false,
      isUnderhand: true,
      timeToContact: lead,
      faceContact: target ? this.solveServe(server, isShortLowServe, target).faceContact : undefined,
    });
    this.pendingServe = { server, short: isShortLowServe, timer: lead, target };
  }

  private pickServeTarget(isShortLowServe: boolean): { x: number; z: number } {
    const doubles = this.rules.isDoubles();
    const box = this.rules.getServiceBox();
    const server = this.rules.servingTeam;
    const oppSide: TeamSide = server === 'near' ? 'far' : 'near';
    const oppSignZ = oppSide === 'far' ? -1 : 1;
    const rightSign = oppSide === 'far' ? -1 : 1;
    const xSign = box === 'right' ? rightSign : -rightSign;
    return {
      x: xSign * (0.95 + simRandom() * 0.75),
      z: oppSignZ * (isShortLowServe ? 2.35 + simRandom() * 0.45 : doubles ? 5.15 : 5.65),
    };
  }

  private solveServe(server: ProceduralCharacter, isShortLowServe: boolean, target: { x: number; z: number }) {
    return solveShotWithRacketFace({
      origin: server.getRacketHitOrigin(1.08),
      actorPos: server.pos,
      hitterTeam: server.team,
      targetX: target.x,
      targetZ: target.z,
      shotType: isShortLowServe ? 'drop' : 'serve',
      quality: 'good',
      powerScale: this.roster.powerScale,
    });
  }

  private executeServe(server: ProceduralCharacter, isShortLowServe: boolean, picked?: { x: number; z: number }): void {
    const doubles = this.rules.isDoubles();
    const box = this.rules.getServiceBox();
    const oppSide: TeamSide = server.team === 'near' ? 'far' : 'near';
    const oppSignZ = oppSide === 'far' ? -1 : 1;
    // Diagonal target box X sign
    const rightSign = oppSide === 'far' ? -1 : 1;
    const xSign = box === 'right' ? rightSign : -rightSign;

    const targetX = picked ? picked.x : xSign * (0.95 + simRandom() * 0.75);
    const targetZ = picked ? picked.z : oppSignZ * (isShortLowServe ? 2.35 + simRandom() * 0.45 : doubles ? 5.15 : 5.65);

    const origin = server.getRacketHitOrigin(1.08);
    const { velocity: vel, faceContact } = solveShotWithRacketFace({
      origin,
      actorPos: server.pos,
      hitterTeam: server.team,
      targetX,
      targetZ,
      shotType: isShortLowServe ? 'drop' : 'serve',
      quality: 'good',
      powerScale: this.roster.powerScale,
    });

    server.triggerSwing('serve', false, false, origin.y, faceContact, origin);
    this.shuttlePhysics.launch(origin, vel, server.team, 'serve', faceContact.sliceFactor, isShortLowServe);
    this.noteLaunch(origin, vel, server.team, 'serve', faceContact.sliceFactor, isShortLowServe);
    this.netHooks?.onLaunch?.({
      origin,
      vel,
      team: server.team,
      shotType: 'serve',
      slice: faceContact.sliceFactor,
      tumbling: isShortLowServe,
      quality: 'good',
      underhand: true,
      faceNormal: faceContact.faceNormal,
      blackFlash: false,
      jumpSmash: false,
      dive: false,
      hitterId: server.id,
      serve: true,
      lateBy: 0,
    });
    this.shuttleVisuals.spawnHitShockwave(origin, vel, 'serve', 'good', true, faceContact.faceNormal);
    this.audio.playHit('serve', 'good', false);

    // Receiving team executes rhythmic badminton split-step on serve contact
    const receivers = server.team === 'near' ? this.farPlayers : this.nearPlayers;
    receivers.forEach((p) => p.triggerSplitStep(false));

    this.stats?.onServe();
    this.motionRec?.onContact(server, { shotType: 'serve', swingSyncErr: server.getSwingSyncError() });

    this.rules.isServeShotInFlight = true;
    this.rules.rallyCount = 1;
    this.shotSequence += 1;
    this.ai.notifyNewShot(
      this.shotSequence,
      this.config.difficulty,
      [...this.nearPlayers, ...this.farPlayers].map((p) => p.id),
      'serve'
    );
    this.lastHitTime[server.team] = this.elapsed;
    this.lastShotWasBlackFlash = false;
    this.replay.resetRally();
    this.replayPendingDelay = 0;

    if (this.phase !== 'menu') {
      this.phase = 'rally';
    }
    this.emitUIState();
  }

  private executeShot(params: {
    actor: ProceduralCharacter;
    shotType: ShotType;
    targetX: number;
    targetZ: number;
    isJumpSmash: boolean;
    isDive: boolean;
    timingGrade?: TouchTimingGrade | null;
  }): void {
    const { actor, shotType, targetX, targetZ, isJumpSmash, isDive } = params;
    const quality = this.applyTouchTiming(getHitQuality(actor, this.shuttlePhysics.pos, isDive), params.timingGrade, isDive);

    // Contact is where the shuttle really is: overhead/jump heights now come from body-height reach
    // and the contact planner instead of lifting the shuttle for jump smashes.
    const origin = this.shuttlePhysics.pos.clone();
    origin.y = THREE.MathUtils.clamp(origin.y, 0.3, 3.0);

    // Rare ultra-sweet-spot "Black Flash" (黑閃) when nailing exact apex timing on a jump smash!
    const horizContactDist = Math.hypot(origin.x - actor.pos.x, origin.z - actor.pos.z);
    const isBlackFlash =
      !isDive &&
      isJumpSmash &&
      quality === 'perfect' &&
      ((horizContactDist < 0.46 && origin.y >= 2.28) || simRandom() < 0.14);
    this.lastShotWasBlackFlash = isBlackFlash;

    const aiDiffPower = !actor.isHumanControlled ? this.ai.getPowerMultiplier(this.config.difficulty) : 1.0;
    const powerScale =
      this.roster.powerScale *
      actor.getPowerMultiplier() *
      aiDiffPower *
      (isBlackFlash ? 1.24 : isJumpSmash ? 1.14 : 1.0) *
      (quality === 'perfect' ? 1.05 : quality === 'late' ? 0.92 : 1.0);

    // Speed-first strokes: launch speed comes from the player's power (gender profile x stamina x difficulty),
    // and the solver finds the angle. Drops aimed close to the net are slow, deeper ones fast/sliced.
    const dropIsFast = Math.abs(targetZ) > 1.75;
    const launchSpeed =
      getBaseStrokeSpeed(this.config.realism ?? DEFAULT_REALISM, actor.palette.gender, shotType, dropIsFast) *
      actor.getPowerMultiplier() *
      aiDiffPower *
      (isBlackFlash ? 1.1 : isJumpSmash ? 1.05 : 1.0);

    const { velocity: vel, faceContact } = solveShotWithRacketFace({
      origin,
      actorPos: actor.pos,
      hitterTeam: actor.team,
      targetX,
      targetZ,
      shotType,
      quality,
      powerScale,
      allowRiskyNetCord: true,
      launchSpeed,
      courtHalfWidth: this.rules.isDoubles() ? COURT.HALF_DOUBLES_WIDTH : COURT.HALF_SINGLES_WIDTH,
    });

    // Determine backhand vs forehand side relative to right-handed actor facing net
    const relX = (origin.x - actor.pos.x) * (actor.team === 'near' ? 1 : -1);
    const isBackhand = relX < -0.18;

    if (isDive) {
      actor.triggerDive(origin.x - actor.pos.x, origin.z - actor.pos.z, origin);
    } else {
      actor.triggerSwing(shotType, isBackhand, isJumpSmash, origin.y, faceContact, origin, isBlackFlash);
    }

    // Sweet-spot tactile Hit-Stop + Camera FOV Pulse matching the Threads rally rhythm!
    if (this.phase !== 'menu') {
      if (isBlackFlash) {
        this.setHitStop(0.042);
        this.dynamicCam.addFovPulse(-2.2);
        this.dynamicCam.addShake(0.24, 0.24);
      } else if (isJumpSmash) {
        this.setHitStop(0.030);
        this.dynamicCam.addFovPulse(-1.35);
      } else if (isDive) {
        this.setHitStop(0.020);
        this.dynamicCam.addFovPulse(-1.05);
      } else if (shotType === 'smash') {
        this.setHitStop(quality === 'perfect' ? 0.024 : 0.015);
        if (quality === 'perfect') this.dynamicCam.addFovPulse(-0.75);
      } else if (quality === 'perfect' && (shotType === 'drive' || shotType === 'clear')) {
        this.setHitStop(0.011);
      }
    }

    // Stamina cost by shot intensity
    const drain =
      isJumpSmash ? 11 : shotType === 'smash' ? 7.5 : shotType === 'clear' || shotType === 'lift' ? 4.5 : 2.5;
    actor.drainStamina(drain);

    const isTumblingNet = faceContact.isUnderhand && (shotType === 'net' || shotType === 'drop');
    this.shuttlePhysics.launch(origin, vel, actor.team, shotType, faceContact.sliceFactor, isTumblingNet);
    this.noteLaunch(origin, vel, actor.team, shotType, faceContact.sliceFactor, isTumblingNet);
    this.netHooks?.onLaunch?.({
      origin,
      vel,
      team: actor.team,
      shotType,
      slice: faceContact.sliceFactor,
      tumbling: isTumblingNet,
      quality,
      underhand: faceContact.isUnderhand,
      faceNormal: faceContact.faceNormal,
      blackFlash: isBlackFlash,
      jumpSmash: isJumpSmash,
      dive: isDive,
      hitterId: actor.id,
      serve: false,
      lateBy: this.launchLateBy,
    });
    if (this.phase !== 'menu' && !this.stats) {
      if (isBlackFlash) this.replay.markHighlight('black_flash', origin, actor.id);
      else if (isDive) this.replay.markHighlight('dive', origin, actor.id);
      else if (isJumpSmash) this.replay.markHighlight('jump_smash', origin, actor.id);
      else if (shotType === 'smash' && quality === 'perfect') this.replay.markHighlight('smash', origin, actor.id);
    }
    this.shuttleVisuals.spawnHitShockwave(
      origin,
      vel,
      shotType,
      quality,
      faceContact.isUnderhand,
      faceContact.faceNormal,
      isBlackFlash
    );
    this.audio.playHit(shotType, quality, isJumpSmash, isBlackFlash);

    if (this.phase !== 'menu') {
      if (isJumpSmash || isDive || (shotType === 'smash' && quality === 'perfect')) {
        this.audio.playExertion(isJumpSmash || isDive);
      }
      if (isDive) {
        this.audio.playCrowdGasp();
      }
    }

    this.lastHitTime[actor.team] = this.elapsed;

    // Receiving team lands their rhythmic split-step right on contact beat!
    const defenders = actor.team === 'near' ? this.farPlayers : this.nearPlayers;
    let triggeredAnySplit = false;
    const ip = this.shuttlePhysics.prediction?.interceptPoint;
    defenders.forEach((p) => {
      if (!p.isLockedInStroke() && p.animState !== 'split_step') {
        const dx = ip ? ip.x - p.pos.x : 0;
        const dz = ip ? ip.z - p.pos.z : 0;
        if (p.triggerSplitStep(false, dx, dz)) {
          triggeredAnySplit = true;
        }
      }
    });
    if (triggeredAnySplit && this.phase !== 'menu') {
      this.audio.playSplitStep(false);
    }

    if (isJumpSmash || (shotType === 'smash' && quality === 'perfect')) {
      this.dynamicCam.addShake(isJumpSmash ? 0.16 : 0.09, 0.18);
    }

    this.rules.isServeShotInFlight = false;
    this.rules.rallyCount += 1;
    this.shotSequence += 1;
    this.ai.notifyNewShot(
      this.shotSequence,
      this.config.difficulty,
      [...this.nearPlayers, ...this.farPlayers].map((p) => p.id),
      shotType
    );

    // HUD shows the true physical launch speed (m/s -> km/h)
    const speedKmh = Math.round(vel.length() * 3.6);
    if (this.debugPauseOnHit) this.debugFrozen = true;
    if (this.stats) {
      const horiz = Math.hypot(vel.x, vel.z);
      this.stats.onShot({
        team: actor.team,
        shotType,
        isJumpSmash,
        isDive,
        quality,
        v0: vel.length(),
        elevDeg: THREE.MathUtils.radToDeg(Math.atan2(vel.y, horiz)),
        originY: origin.y,
        originZ: origin.z,
        hudKmh: speedKmh,
        swingSyncErr: isDive ? null : actor.getSwingSyncError(),
        airborneAtContact: isJumpSmash ? actor.getPelvisLift() > 0.12 : null,
      });
    }
    this.motionRec?.onContact(actor, { shotType, isDive, swingSyncErr: isDive ? null : actor.getSwingSyncError() });

    const event: ShotEvent = {
      hitterId: actor.id,
      team: actor.team,
      shotType,
      quality,
      origin,
      velocity: vel,
      targetX,
      targetZ,
      isJumpSmash,
      isDive,
      speedKmh,
      faceContact,
    };

    if (this.phase !== 'menu') {
      const underhandLabel =
        faceContact.isUnderhand && (shotType === 'net' || shotType === 'drop')
          ? Math.abs(faceContact.yawDeg) > 16
            ? '下手勾對角'
            : '下手放網'
          : faceContact.isUnderhand && (shotType === 'lift' || shotType === 'clear')
            ? '下手挑球'
            : SHOT_LABELS[event.shotType];

      this.lastShotInfo = {
        label: isBlackFlash
          ? 'BLACK FLASH 黑閃!!'
          : isDive
            ? 'DIVE SAVE 飛撲救球'
            : isJumpSmash
              ? 'JUMP SMASH 跳殺'
              : underhandLabel,
        speedKmh: event.speedKmh,
        quality: event.quality,
        angleBadge: faceContact.angleBadge,
      };
      if (isBlackFlash) {
        this.showBanner(`BLACK FLASH 黑閃!! · ${speedKmh} km/h`, 'crimson', 1.15);
      } else if (isDive) {
        this.showBanner('DIVE SAVE! 飛撲救球', 'sky', 1.0);
      } else if (isJumpSmash) {
        this.showBanner(`JUMP SMASH · ${speedKmh} km/h`, 'gold', 0.95);
      }
      this.emitUIState();
    }
  }

  /** Hit-stop freezes the simulation briefly, unless it is cosmetic (online play) */
  private setHitStop(seconds: number): void {
    if (!this.cosmeticHitStop) this.hitStopTimer = seconds;
  }

  // --- Main Frame Loop ---
  private loop = (nowMs: number): void => {
    this.rafId = requestAnimationFrame(this.loop);
    const rawDt = Math.max(0, (nowMs - this.lastFrameMs) * 0.001);
    const dt = Math.min(0.04, Math.max(0.001, rawDt));
    this.lastFrameMs = nowMs;

    const fixedStep = this.simSpeed > 1 || this.simStepHz !== 60;
    if (this.fixedStep60 && !fixedStep && this.simSpeed > 0) {
      // Phase 0: deterministic 60 Hz steps; at most 0.25 s is caught up after a stall (background tab)
      this.stepAccum = Math.min(this.stepAccum + rawDt, 0.25);
      let n = 0;
      while (this.stepAccum >= 1 / 60 - 1e-9 && n < 15) {
        this.stepFrame(1 / 60);
        this.stepAccum -= 1 / 60;
        n++;
      }
    } else {
      const steps =
        this.simSpeed <= 0 ? 0 : fixedStep ? Math.max(1, Math.round((this.simSpeed * this.simStepHz) / 60)) : 1;
      for (let i = 0; i < steps; i++) {
        this.stepFrame(fixedStep ? 1 / this.simStepHz : dt);
      }
    }

    this.videoMatchHooks?.beforeRender?.(dt);
    this.updateStickOverlay();
    this.renderCount++;
    if (this.renderEvery > 0 && this.renderCount % this.renderEvery === 0) {
      this.renderer.render(this.scene, this.dynamicCam.camera);
    }
    this.videoMatchHooks?.afterRender?.();
  };

  /** Video-match mode: the objects it needs to pose the camera, size the canvas and hide the venue */
  public getVideoMatchHandles() {
    return {
      THREE,
      renderer: this.renderer,
      scene: this.scene,
      camera: this.dynamicCam.camera,
      dynamicCam: this.dynamicCam,
      venueManager: this.venueManager,
      container: this.container,
      playersGroup: this.playersGroup,
      players: () => [...this.nearPlayers, ...this.farPlayers],
    };
  }

  public stepFrame(dt: number): void {
    if (this.debugFrozen) return;
    if (this.onlineMode === 'guest' && this.guestView) {
      this.elapsed += dt;
      this.updateGuest(dt);
      return;
    }
    if (!this.isPaused) {
      if (this.hitStopTimer > 0) {
        // Tactile sweet-spot hit-stop: freeze shuttle & player rig right at contact while shockwave & camera pulse!
        this.hitStopTimer = Math.max(0, this.hitStopTimer - dt);
        const focusPlayer = this.localPlayers()[this.controlledNearIndex] ?? this.localPlayers()[0];
        this.dynamicCam.update({
          dt: dt * 0.35,
          phase: this.phase,
          rallyCount: this.rules.rallyCount,
          shuttlePos: this.shuttlePhysics.pos,
          focusPlayerPos: focusPlayer.pos,
          elapsed: this.elapsed,
          isPortrait45: this.config.showcase45,
        });
      } else {
        this.elapsed += dt;
        this.updateSimulation(dt);
      }
      this.netHooks?.onStep?.(dt);
    }
  }

  private updateSimulation(dt: number): void {
    if (this.replay.active) {
      const allPlayers = [...this.nearPlayers, ...this.farPlayers];
      const pb = this.replay.step(dt, allPlayers);
      if (!pb) {
        this.lastReplayProgress = 0;
        if (this.phase === 'point_celebration') {
          this.phaseTimer = Math.min(this.phaseTimer, 0.35);
        }
        this.emitUIState();
        return;
      }
      this.venueManager.update(dt * 0.35, this.elapsed, pb.shuttlePos);
      this.dynamicCam.updateReplay({
        dt,
        focusPos: pb.focusPos,
        shuttlePos: pb.shuttlePos,
        progress: pb.progress,
        sideSign: pb.cameraSideSign,
        isPortrait45: this.config.showcase45,
      });
      this.shuttleVisuals.update({
        dt: dt * 0.32,
        pos: pb.shuttlePos,
        vel: pb.shuttleVel,
        trail: pb.trail,
        active: pb.shuttleActive,
        isTumbling: pb.shuttleTumbling,
        lastShotType: pb.lastShotType,
        showLandingRing: false,
        landX: 0,
        landZ: 0,
        timeToLand: 0.5,
        showAimReticle: false,
        aimX: 0,
        aimZ: 0,
        cameraPos: this.dynamicCam.camera.position,
      });
      this.lastReplayProgress = pb.progress;
      this.lastReplayHeadline = pb.headline;
      this.lastReplayShots = pb.rallyShots;
      this.uiEmitAccum += dt;
      if (this.uiEmitAccum >= 0.04) {
        this.uiEmitAccum = 0;
        this.emitUIState();
      }
      return;
    }

    if (this.videoMatchSandbox) {
      this.updateVideoMatchSandbox(dt);
      return;
    }

    if (this.bannerTimer > 0) {
      this.bannerTimer = Math.max(0, this.bannerTimer - dt);
      if (this.bannerTimer === 0) {
        this.lastBannerText = '';
      }
    }
    if (this.squeakCooldown > 0) this.squeakCooldown = Math.max(0, this.squeakCooldown - dt);
    if (this.footstepCooldown > 0) this.footstepCooldown = Math.max(0, this.footstepCooldown - dt);

    const isMenuDemo = this.phase === 'menu';
    const isAiVsAi = this.config.controlMode === 'ai_vs_ai';
    const isRallyLive = this.phase === 'rally' || (isMenuDemo && this.shuttlePhysics.active);

    if (this.stats) {
      this.stats.onFrame(
        dt,
        [...this.nearPlayers, ...this.farPlayers].map((p) => ({ id: p.id, vx: p.vel.x, vz: p.vel.z })),
        this.phase === 'rally'
      );
    }

    // Handle Doubles partner manual swap (Tab) when human is playing
    if (!isMenuDemo && !isAiVsAi && this.rules.isDoubles() && this.input.consumePartnerSwap()) {
      this.controlledNearIndex = this.controlledNearIndex === 0 ? 1 : 0;
      this.updateSelectionRings();
      this.emitUIState();
    }

    // Continuous exhibition auto-rematch when watching AI vs AI
    if (this.phase === 'match_over' && isAiVsAi && this.autoRematchTimer > 0) {
      this.autoRematchTimer -= dt;
      if (this.autoRematchTimer <= 0) {
        this.startMatch();
        return;
      }
    }

    if (this.botTickers.length > 0 && !isMenuDemo) this.tickBots(dt);

    // 1. Phase state handling
    if (this.phase === 'serve_ready' || (isMenuDemo && !this.shuttlePhysics.active)) {
      const serverSlot = this.rules.getServerSlotIndex();
      const server =
        this.rules.servingTeam === 'near'
          ? this.nearPlayers[serverSlot]
          : this.farPlayers[serverSlot];
      const hold = server.getRacketHitOrigin(1.08);
      this.shuttlePhysics.pos.copy(hold);

      const serveCtrl = !isMenuDemo && server.isHumanControlled ? this.controllerFor(server) : null;
      if (serveCtrl) {
        const queued = serveCtrl.peekFreshShot();
        const splitPressed = serveCtrl.consumeSplitOrDive();
        if ((queued || splitPressed) && !this.pendingServe) {
          serveCtrl.consumeShot();
          const shortServe = queued?.shotType === 'auto_soft' || queued?.shotType === 'drop';
          this.beginServe(server, shortServe);
        }
      } else if (!this.pendingServe) {
        this.aiServeDelay -= dt;
        if (this.aiServeDelay <= 0) {
          const shortServe = this.rules.isDoubles()
            ? simRandom() < 0.75
            : simRandom() < 0.42;
          this.beginServe(server, shortServe);
        }
      }
      if (this.pendingServe) {
        this.pendingServe.timer -= dt;
        if (this.pendingServe.timer <= 0) {
          const ps = this.pendingServe;
          this.pendingServe = null;
          this.executeServe(ps.server, ps.short, ps.target);
        }
      }
    } else if (this.phase === 'point_celebration') {
      if (this.replayPendingDelay > 0) {
        this.replayPendingDelay -= dt;
        if (this.replayPendingDelay <= 0) {
          const shots = this.lastPointInfo?.rallyLength ?? Math.max(1, this.rules.rallyCount);
          if (this.replay.startReplay(shots)) {
            this.lastReplayProgress = 0;
            this.emitUIState();
            return;
          }
        }
      }
      this.phaseTimer -= dt;
      if (this.phaseTimer <= 0) {
        if (this.lastPointInfo?.matchWonBy) {
          this.phase = 'match_over';
          this.autoRematchTimer = isAiVsAi ? 4.5 : 0;
          this.emitUIState();
        } else if (this.lastPointInfo?.setWonBy) {
          this.rules.startNextSet();
          this.phase = 'serve_ready';
          this.prepareServe(false);
          this.showBanner(`SET ${this.rules.currentSet} START`, 'gold', 1.6);
          this.emitUIState();
        } else {
          this.phase = 'serve_ready';
          this.prepareServe(false);
          this.emitUIState();
        }
      }
    }

    // 2. Step shuttle physics during live flight
    if (this.shuttlePhysics.active) {
      const res = this.shuttlePhysics.step(dt);
      if (res.netCollision) {
        this.shuttleVisuals.triggerNetRipple();
        this.venueManager.triggerNetWave(res.netContactPos?.x ?? 0);
        this.audio.playNetCord(res.netCollision === 'over_cord');
        if (res.netCollision === 'over_cord') {
          if (!isMenuDemo && !this.stats) {
            this.replay.markHighlight('net_cord', res.netContactPos ?? this.shuttlePhysics.pos);
          }
          if (!isMenuDemo) {
            this.audio.playCrowdGasp();
            this.showBanner('NET CORD! 擦網滾過！', 'gold', 1.25);
          }
        } else {
          this.netFaultPending = true;
        }
      }

      if (res.hitFloor && res.floorPos) {
        if (this.lastShotWasBlackFlash) {
          this.shuttleVisuals.spawnBlackFlashShatter(res.floorPos.x, res.floorPos.z);
          if (!isMenuDemo) {
            this.audio.playBlackFlashShatter();
            this.dynamicCam.addShake(0.20, 0.24);
          }
          this.lastShotWasBlackFlash = false;
        }
        if (isMenuDemo) {
          // Seamless attract loop
          this.rules.servingTeam = this.rules.servingTeam === 'near' ? 'far' : 'near';
          this.prepareServe(true);
        } else {
          this.handlePointEnd(res.floorPos.x, res.floorPos.z);
        }
      }
    }

    // 3. Update Players (Human + Partner AI + Opponent AI)
    if (this.input.touchEnabled) this.updateTouchContext(dt);
    const baseMoveSpeed = 5.45 * this.roster.speedScale;
    const allPlayers = [...this.nearPlayers, ...this.farPlayers];

    // Split steps are triggered on the opponent's racket contact (executeShot / executeServe): elite players
    // leave the ground ~15-35 ms after the opponent's contact and land with the direction already read.

    for (const actor of allPlayers) {
      const teammate =
        actor.team === 'near'
          ? this.nearPlayers.find((p) => p !== actor) ?? null
          : this.farPlayers.find((p) => p !== actor) ?? null;
      const opponents = actor.team === 'near' ? this.farPlayers : this.nearPlayers;

      const ctrl = actor.isHumanControlled && !isMenuDemo && this.phase === 'rally' ? this.controllerFor(actor) : null;
      if (ctrl) {
        this.updateHumanPlayer(actor, ctrl, baseMoveSpeed, dt);
      } else if (isRallyLive) {
        this.updateAIPlayer(actor, teammate, opponents, baseMoveSpeed, dt);
      } else {
        actor.vel.multiplyScalar(Math.max(0, 1 - dt * 10));
      }
      this.processScheduledHit(actor);

      // Clamp player within legal half-court apron
      const maxW = COURT.HALF_DOUBLES_WIDTH + 1.15;
      actor.pos.x = THREE.MathUtils.clamp(actor.pos.x, -maxW, maxW);
      if (actor.team === 'near') {
        actor.pos.z = THREE.MathUtils.clamp(actor.pos.z, 0.38, COURT.HALF_LENGTH + 1.25);
      } else {
        actor.pos.z = THREE.MathUtils.clamp(actor.pos.z, -(COURT.HALF_LENGTH + 1.25), -0.38);
      }

      // Video-accurate early pre-swing wind-up (0.88s bow-and-arrow trophy coil / backhand turn / deep lunge)!
      const predInfo = this.shuttlePhysics.prediction;
      if (
        isRallyLive &&
        this.shuttlePhysics.active &&
        this.shuttlePhysics.lastHitterTeam !== actor.team &&
        predInfo &&
        !predInfo.willHitNet
      ) {
        const timeLeft = predInfo.interceptTime - this.shuttlePhysics.flightTime;
        const distToIntercept = Math.hypot(
          predInfo.interceptPoint.x - actor.pos.x,
          predInfo.interceptPoint.z - actor.pos.z
        );
        if (timeLeft > -0.05 && timeLeft < 0.68 && distToIntercept < 2.75) {
          const relX = (predInfo.interceptPoint.x - actor.pos.x) * (actor.team === 'near' ? 1 : -1);
          const isFrontCourt = Math.abs(predInfo.interceptPoint.z) < 2.98;
          // Front court is predominantly underhand lunge unless ball pops high above net (>= 1.82m)!
          if (isFrontCourt && predInfo.interceptPoint.y < 1.82) {
            actor.setApproachPrep('lunge', relX < -0.2 ? -1 : 1);
          } else if (predInfo.interceptPoint.y >= 1.50 || (!isFrontCourt && predInfo.peakY > 3.0)) {
            if (relX < -0.35) {
              actor.setApproachPrep('backhand', -1);
            } else {
              actor.setApproachPrep('overhead', 1);
            }
          } else {
            actor.setApproachPrep('lunge', relX < -0.2 ? -1 : 1);
          }
        } else {
          actor.setApproachPrep('none');
        }
      } else {
        actor.setApproachPrep('none');
      }

      // M5: head / eyes track the shuttle while it is in play (null -> legacy net-facing head)
      actor.setLookTarget(this.shuttlePhysics.active ? this.shuttlePhysics.pos : null);
      const { shouldPant, steppedFoot, dustType } = actor.update(dt, isRallyLive);
      if (steppedFoot && !isMenuDemo && this.footstepCooldown <= 0) {
        this.audio.playFootstep(actor.team === 'near');
        this.footstepCooldown = 0.09;
      }
      if (dustType !== 'none') {
        this.shuttleVisuals.spawnFootDust(
          actor.pos.x,
          actor.pos.z,
          dustType,
          actor.vel.x,
          actor.vel.z
        );
        if (
          (dustType === 'brake' || dustType === 'lunge') &&
          !isMenuDemo &&
          this.squeakCooldown <= 0
        ) {
          this.audio.playShoeSqueak();
          this.squeakCooldown = 0.34;
        }
      }
      if (
        shouldPant &&
        !isMenuDemo &&
        (actor.isHumanControlled || (isAiVsAi && actor.team === 'near' && actor.slotIndex === 0))
      ) {
        const intensity = Math.max(0, 1 - actor.stamina / 40);
        this.audio.playPant(intensity);
      }
    }

    this.motionRec?.onFrame(dt, allPlayers, isRallyLive, (p) => this.getMotionAccelLimit(p));

    // 4. Update Venue, Camera, and Shuttle Visuals
    this.updateViewLayer(dt);

    if (
      !isMenuDemo &&
      !this.stats &&
      (isRallyLive || (this.phase === 'point_celebration' && this.replayPendingDelay > 0))
    ) {
      this.replay.recordFrame({
        t: this.elapsed,
        shuttlePos: this.shuttlePhysics.pos,
        shuttleVel: this.shuttlePhysics.vel,
        shuttleActive: this.shuttlePhysics.active,
        shuttleTumbling: this.shuttlePhysics.isTumbling,
        lastShotType: this.shuttlePhysics.lastShotType,
        players: allPlayers,
      });
    }

    // Periodic UI sync for smooth stamina bar
    this.uiEmitAccum += dt;
    if (this.uiEmitAccum >= 0.08) {
      this.uiEmitAccum = 0;
      this.emitUIState();
    }
  }

  /** Venue, camera and shuttle visuals for the current state (shared by the simulation and the online guest) */
  private updateViewLayer(dt: number): void {
    const isMenuDemo = this.phase === 'menu';
    const isAiVsAi = this.config.controlMode === 'ai_vs_ai';
    this.venueManager.update(dt, this.elapsed, this.shuttlePhysics.pos);

    const focusPlayer = this.localPlayers()[this.controlledNearIndex] ?? this.localPlayers()[0];
    this.dynamicCam.update({
      dt,
      phase: this.phase,
      rallyCount: this.rules.rallyCount,
      shuttlePos: this.shuttlePhysics.pos,
      focusPlayerPos: focusPlayer.pos,
      elapsed: this.elapsed,
      isPortrait45: this.config.showcase45,
    });

    const pred = this.shuttlePhysics.prediction;
    const showLanding =
      !isMenuDemo &&
      !isAiVsAi &&
      !this.config.cinematicHud &&
      this.shuttlePhysics.active &&
      this.shuttlePhysics.lastHitterTeam === this.oppTeam(this.localSide) &&
      pred !== null &&
      !pred.willHitNet;

    const showAim =
      !isMenuDemo &&
      !isAiVsAi &&
      !this.config.cinematicHud &&
      (this.phase === 'rally' || this.phase === 'serve_ready') &&
      ((this.config.controlMode !== 'keyboard' && this.input.hasPointerMoved && !this.usingTouchAim()) ||
        (this.usingTouchAim() && this.touchCtx.setMode));
    const aimFrame = this.usingTouchAim() ? this.touchAimWorld : this.input.mouseAimWorld;
    const ls = this.sideSign(this.localSide);
    const aimPoint = this.frameVec.set(ls * aimFrame.x, 0, ls * aimFrame.z);

    this.shuttleVisuals.update({
      dt,
      pos: this.shuttlePhysics.pos,
      vel: this.shuttlePhysics.vel,
      trail: this.shuttlePhysics.trail,
      active: this.shuttlePhysics.active,
      isTumbling: this.shuttlePhysics.isTumbling,
      lastShotType: this.shuttlePhysics.lastShotType,
      showLandingRing: showLanding,
      landX: pred ? pred.interceptPoint.x : 0,
      landZ: pred ? pred.interceptPoint.z : 3.5,
      timeToLand: pred ? Math.max(0, pred.interceptTime - this.shuttlePhysics.flightTime) : 0.5,
      showAimReticle: showAim,
      aimX: aimPoint.x,
      aimZ: aimPoint.z,
      cameraPos: this.dynamicCam.camera.position,
    });
  }

  // --- Online guest: draw the host's world ---

  /** Host sim time (ms) of the online world, for net sessions (host: now, guest: what is on screen) */
  public getNetTimeMs(): number {
    return this.onlineMode === 'guest' ? this.guestRenderMs : this.elapsed * 1000;
  }

  /** Snapshot of every player for the network (host) */
  public captureNetPlayers(): Array<{ id: string; stamina: number; snap: PlayerReplaySnapshot }> {
    return [...this.nearPlayers, ...this.farPlayers].map((p) => ({ id: p.id, stamina: p.stamina, snap: p.captureReplaySnapshot() }));
  }

  public getShuttleState(): { x: number; y: number; z: number; active: boolean } {
    const sp = this.shuttlePhysics;
    return { x: sp.pos.x, y: sp.pos.y, z: sp.pos.z, active: sp.active };
  }

  public getPhase(): MatchPhase {
    return this.phase;
  }

  public getScore(): ScoreSnapshot {
    return this.rules.getSnapshot();
  }

  public getLastShotInfo(): GameUIState['lastShotInfo'] {
    return this.lastShotInfo;
  }

  private applyGuestEvent(e: import('../net/Protocol').GameEvent): void {
    const sp = this.shuttlePhysics;
    if (e.k === 'launch') {
      const origin = new THREE.Vector3(e.o[0], e.o[1], e.o[2]);
      const vel = new THREE.Vector3(e.v[0], e.v[1], e.v[2]);
      sp.launch(origin, vel, e.team, e.st, e.sl, e.tum === 1);
      this.guestLaunchH = e.h;
      this.guestShuttleTarget = 0;
      const fn = new THREE.Vector3(e.fn[0], e.fn[1], e.fn[2]);
      this.shuttleVisuals.spawnHitShockwave(origin, vel, e.st, e.q, e.un === 1, fn, e.bf === 1);
      this.audio.playHit(e.st, e.q, e.js === 1, e.bf === 1);
      if (e.serve) {
        this.rules.rallyCount = 1;
      } else {
        this.rules.rallyCount += 1;
      }
      this.shotSequence += 1;
      this.lastShotWasBlackFlash = e.bf === 1;
    } else if (e.k === 'reset') {
      sp.resetAt(e.pos[0], e.pos[1], e.pos[2], e.team);
      this.scheduledHits.clear();
    } else if (e.k === 'point') {
      this.lastPointInfo = e.info;
      this.venueManager.updateScoreboards(e.score.nearPoints, e.score.farPoints, e.score.nearSets, e.score.farSets);
      this.venueManager.triggerCelebration(e.info.winner);
      this.audio.playPointChime(e.info.winner === this.localSide);
      this.audio.playCrowdCheer(e.info.rallyLength >= 6 || e.info.isMatchPoint || e.info.wasNetCord);
      this.showPointBanner(e.info);
      this.emitUIState();
    } else if (e.k === 'banner') {
      this.showBanner(e.text, e.accent, e.dur, 'local');
    }
  }

  private updateGuest(dt: number): void {
    const view = this.guestView!;
    const renderMs = view.renderTimeMs();
    this.guestRenderMs = renderMs;
    view.drainEvents(renderMs, (e) => this.applyGuestEvent(e));

    const prevPhase = this.phase;
    this.phase = view.phase();
    if (this.phase !== prevPhase) this.emitUIState();
    const score = view.score();
    if (score) {
      this.rules.servingTeam = score.servingTeam;
      this.rules.currentSet = score.currentSet;
    }
    if (this.botTickers.length > 0) this.tickBots(dt);

    if (this.bannerTimer > 0) {
      this.bannerTimer = Math.max(0, this.bannerTimer - dt);
      if (this.bannerTimer === 0) this.lastBannerText = '';
    }

    // Shuttle: re-run the host's physics from the launch, in the host's own 1/60 s steps
    const sp = this.shuttlePhysics;
    if (sp.active) {
      const target = (renderMs - this.guestLaunchH) / 1000;
      let n = 0;
      while (sp.active && sp.flightTime + 1 / 60 <= target + 1e-6 && n < 30) {
        const res = sp.step(1 / 60);
        n++;
        if (res.netCollision) {
          this.shuttleVisuals.triggerNetRipple();
          this.venueManager.triggerNetWave(res.netContactPos?.x ?? 0);
          this.audio.playNetCord(res.netCollision === 'over_cord');
        }
        if (res.hitFloor && res.floorPos) {
          if (this.lastShotWasBlackFlash) {
            this.shuttleVisuals.spawnBlackFlashShatter(res.floorPos.x, res.floorPos.z);
            this.audio.playBlackFlashShatter();
            this.lastShotWasBlackFlash = false;
          }
        }
      }
      // Far behind (tab was hidden): jump to the host's snapshot
      if (sp.active && target - sp.flightTime > 0.6) {
        const hs = view.shuttle();
        if (hs) sp.pos.set(hs.x, hs.y, hs.z);
      }
    } else {
      const hs = view.shuttle();
      if (hs && !hs.active) sp.pos.set(hs.x, hs.y, hs.z);
    }

    // Players: interpolated host poses
    for (const actor of [...this.nearPlayers, ...this.farPlayers]) {
      const ps = view.pose(actor.id);
      if (!ps) continue;
      actor.applyReplaySnapshot(ps.a, ps.b, ps.t);
      actor.pos.x = THREE.MathUtils.lerp(ps.a.x, ps.b.x, ps.t);
      actor.pos.z = THREE.MathUtils.lerp(ps.a.z, ps.b.z, ps.t);
      actor.stamina = ps.stamina;
    }

    if (this.input.touchEnabled) this.updateTouchContext(dt);
    // Draw the shuttle at the render time, between two physics steps (the physics state stays on the host's grid)
    let restore: THREE.Vector3 | null = null;
    if (sp.active) {
      const rem = (renderMs - this.guestLaunchH) / 1000 - sp.flightTime;
      if (rem > 0 && rem < 1 / 60) {
        restore = sp.pos.clone();
        sp.pos.addScaledVector(sp.vel, rem);
      }
    }
    this.updateViewLayer(dt);
    view.afterFrame(dt);
    if (restore) sp.pos.copy(restore);

    this.uiEmitAccum += dt;
    if (this.uiEmitAccum >= 0.08) {
      this.uiEmitAccum = 0;
      this.emitUIState();
    }
  }

  // --- Video-match sandbox (src/debug/videomatch) ---

  /** Enter / leave the video-match sandbox (parked shuttle, idle players, puppets left alone) */
  public setVideoMatchSandbox(on: boolean): void {
    if (on === this.videoMatchSandbox) return;
    this.videoMatchSandbox = on;
    this.replay.resetRally();
    this.replayPendingDelay = 0;
    this.scheduledHits.clear();
    this.pendingServe = null;
    if (on) {
      this.shuttlePhysics.active = false;
      this.shuttlePhysics.pos.set(0, -5, 0);
      // everyone stands where they are (no half-finished stroke / dive pose in the sandbox)
      for (const p of [...this.nearPlayers, ...this.farPlayers]) p.resetPose(p.pos.x, p.pos.z);
    } else {
      this.videoMatchPuppets.clear();
      if (this.phase !== 'menu') {
        this.phase = 'serve_ready';
        this.prepareServe(false);
      } else {
        this.prepareServe(true);
      }
      this.emitUIState();
    }
  }

  /** All players of the current match (near first), for debug tools */
  public getPlayers(): ProceduralCharacter[] {
    return [...this.nearPlayers, ...this.farPlayers];
  }

  /** The three.js scene (debug overlays add their own objects) */
  public getScene(): THREE.Scene {
    return this.scene;
  }

  private updateVideoMatchSandbox(dt: number): void {
    for (const actor of [...this.nearPlayers, ...this.farPlayers]) {
      if (this.videoMatchPuppets.has(actor.id)) continue;
      actor.vel.multiplyScalar(Math.max(0, 1 - dt * 10));
      actor.setApproachPrep('none');
      actor.setLookTarget(null);
      actor.update(dt, false);
    }
    this.venueManager.update(dt, this.elapsed, this.shuttlePhysics.pos);
    const focusPlayer = this.localPlayers()[this.controlledNearIndex] ?? this.localPlayers()[0];
    this.dynamicCam.update({
      dt,
      phase: this.phase,
      rallyCount: this.rules.rallyCount,
      shuttlePos: this.shuttlePhysics.pos,
      focusPlayerPos: focusPlayer.pos,
      elapsed: this.elapsed,
      isPortrait45: this.config.showcase45,
    });
    this.shuttleVisuals.update({
      dt,
      pos: this.shuttlePhysics.pos,
      vel: this.shuttlePhysics.vel,
      trail: this.shuttlePhysics.trail,
      active: false,
      isTumbling: false,
      lastShotType: this.shuttlePhysics.lastShotType,
      showLandingRing: false,
      landX: 0,
      landZ: 0,
      timeToLand: 0.5,
      showAimReticle: false,
      aimX: 0,
      aimZ: 0,
      cameraPos: this.dynamicCam.camera.position,
    });
  }

  // --- M7 motion debug (src/debug/MotionRecorder.ts, StickFigureOverlay.ts) ---

  /** Create (once) the stick-figure skeleton overlay; mode 'off' still allows the B hotkey to turn it on */
  public enableStickOverlay(mode: StickMode = 'replay', trail = true): StickFigureOverlay {
    if (!this.stickOverlay) {
      this.stickOverlay = new StickFigureOverlay(THREE, mode, { trail });
      this.scene.add(this.stickOverlay.root);
    } else {
      this.stickOverlay.setMode(mode);
      this.stickOverlay.showTrail = trail;
    }
    return this.stickOverlay;
  }

  private updateStickOverlay(): void {
    if (!this.stickOverlay) return;
    this.stickOverlay.update(
      [...this.nearPlayers, ...this.farPlayers],
      this.replay.active,
      this.replay.active ? this.replay.playClock : this.elapsed
    );
  }

  /** Current MoveLimits.accel for a player, as the movement integrator uses it (M7 start-up check) */
  public getMotionAccelLimit(actor: ProceduralCharacter): number {
    const realism = this.config.realism ?? DEFAULT_REALISM;
    if (actor.isHumanControlled && this.phase !== 'menu' && this.config.controlMode !== 'ai_vs_ai') {
      return getMoveLimits(actor, realism, this.roster.speedScale).accel;
    }
    const team = actor.team === 'near' ? this.nearPlayers : this.farPlayers;
    const mate = team.find((p) => p !== actor);
    const scale =
      this.roster.speedScale *
      this.ai.getSpeedMultiplier(this.config.difficulty, actor.team === 'near' && Boolean(mate?.isHumanControlled));
    return getMoveLimits(actor, realism, scale).accel;
  }

  private updateHumanPlayer(actor: ProceduralCharacter, ctrl: PlayerController, baseMoveSpeed: number, dt: number): void {
    // Phase 1: ctrl reports in the player's frame (own half +z); s maps frame <-> world (near: identity)
    const s = this.sideSign(actor.team);
    const opp = this.oppTeam(actor.team);
    const moveVec = ctrl.getMoveVector();
    let desiredVx = 0;
    let desiredVz = 0;
    void baseMoveSpeed;
    const limits = getMoveLimits(actor, this.config.realism ?? DEFAULT_REALISM, this.roster.speedScale);
    const maxSpeed = limits.vmax;

    // Touch SET mode reuses the mouse auto-footwork: the joystick is steering the shot instead
    const touchSet = ctrl.autoFootworkHold();
    if ((ctrl.controlMode() === 'mouse' || touchSet) && moveVec.x === 0 && moveVec.z === 0) {
      // Pure mouse auto-footwork: guides character smoothly toward shuttle intercept or base recovery!
      let targetX = 0;
      let targetZ = s * 3.85;
      const pred = this.shuttlePhysics.prediction;
      const pointer = ctrl.getCourtPointer();
      if (this.shuttlePhysics.active && this.shuttlePhysics.lastHitterTeam === opp && pred && !pred.willHitNet) {
        targetX = pred.interceptPoint.x;
        targetZ = s * Math.max(0.45, s * pred.interceptPoint.z);
      } else if (touchSet) {
        targetX = actor.pos.x;
        targetZ = actor.pos.z;
      } else if (pointer.z > 0.3) {
        targetX = s * THREE.MathUtils.clamp(pointer.x, -3.2, 3.2);
        targetZ = s * THREE.MathUtils.clamp(pointer.z, 0.5, 6.6);
      }
      const dx = targetX - actor.pos.x;
      const dz = targetZ - actor.pos.z;
      const dist = Math.hypot(dx, dz);
      if (dist > 0.14) {
        const sp = approachSpeed(dist, limits);
        desiredVx = (dx / dist) * sp;
        desiredVz = (dz / dist) * sp;
      }
    } else {
      desiredVx = s * moveVec.x * maxSpeed;
      desiredVz = s * moveVec.z * maxSpeed;
    }

    // Play sharp court squeak on rapid direction reversal
    if (
      this.squeakCooldown <= 0 &&
      actor.vel.lengthSq() > 6 &&
      desiredVx * actor.vel.x + desiredVz * actor.vel.z < -4
    ) {
      this.audio.playShoeSqueak();
      this.squeakCooldown = 0.45;
    }

    if (actor.animState !== 'dive') {
      // Assist human player with crisp backward push-off recoil hop out of a front-court lunge unless holding forward!
      if (actor.lungeRecoilTimer > 0 && moveVec.z >= -0.15) {
        desiredVx = actor.lungeRecoilDir.x * LUNGE_RECOIL_SPEED * 0.7 + desiredVx * 0.35;
        desiredVz = actor.lungeRecoilDir.y * LUNGE_RECOIL_SPEED;
      }
      // M10: jump-smash flight keeps its velocity, the landing absorption brakes
      const landPhase = actor.getLandingHoldPhase();
      if (landPhase === 2) {
        desiredVx = 0;
        desiredVz = 0;
      }
      actor.setMotionIntent('velocity', desiredVx, desiredVz, limits); // M8 matcher trajectory (stored only)
      if (landPhase !== 1) stepVelocity(actor.vel, desiredVx, desiredVz, limits, dt);
      actor.pos.x += actor.vel.x * dt;
      actor.pos.z += actor.vel.z * dt;
    }

    // Evaluate Split-Step / Dive Save / Shot Input
    const shuttleIncoming = this.shuttlePhysics.active && this.shuttlePhysics.lastHitterTeam === opp;
    const distXZ = Math.hypot(
      this.shuttlePhysics.pos.x - actor.pos.x,
      this.shuttlePhysics.pos.z - actor.pos.z
    );
    const shuttleY = this.shuttlePhysics.pos.y;
    const shuttleOnNearSide = s * this.shuttlePhysics.pos.z > -0.15;
    const frameZ = s * actor.pos.z;
    const aimIn = ctrl.getAim();

    const splitOrDive = ctrl.consumeSplitOrDive();
    if (splitOrDive) {
      // If shuttle is dropping out of normal reach -> full-body Diving Save!
      if (
        shuttleIncoming &&
        shuttleOnNearSide &&
        actor.diveCooldown <= 0 &&
        actor.hitCooldown <= 0 &&
        distXZ > 1.25 &&
        distXZ <= 2.65 &&
        shuttleY >= 0.22 &&
        shuttleY <= 1.55
      ) {
        const aim = this.computeHumanAimTarget(actor, 'lift', moveVec, aimIn);
        this.executeShot({
          actor,
          shotType: frameZ < 2.6 ? 'net' : 'lift',
          targetX: aim.x,
          targetZ: s * (frameZ < 2.6 ? -1.15 : -5.6),
          isJumpSmash: false,
          isDive: true,
        });
        return;
      }
      // If shuttle is high overhead & close -> Jump Smash!
      if (
        shuttleIncoming &&
        shuttleOnNearSide &&
        actor.hitCooldown <= 0 &&
        distXZ <= 1.55 &&
        shuttleY >= 1.78
      ) {
        const aim = this.computeHumanAimTarget(actor, 'smash', moveVec, aimIn);
        this.executeShot({
          actor,
          shotType: 'smash',
          targetX: aim.x,
          targetZ: aim.z,
          isJumpSmash: true,
          isDive: false,
        });
        return;
      }
      // Otherwise -> Rhythmic Split-Step footwork burst!
      // Nailing Space/Shift within ±0.26s of opponent contact triggers PERFECT SPLIT-STEP!
      const pred = this.shuttlePhysics.prediction;
      const preBeat =
        this.shuttlePhysics.active &&
        this.shuttlePhysics.lastHitterTeam === actor.team &&
        pred !== null &&
        pred.interceptTime - this.shuttlePhysics.flightTime < 0.24;
      const postBeat = this.elapsed - this.lastHitTime[opp] <= 0.26;
      const isPerfectBeat = preBeat || postBeat;

      if (actor.triggerSplitStep()) {
        if (isPerfectBeat) {
          actor.splitStepBoostTimer = 0.52;
          this.audio.playSplitStep(true);
          this.shuttleVisuals.spawnSplitPulse(actor.pos.x, actor.pos.z, true);
          if (ctrl.kind === 'local') this.showBanner('PERFECT SPLIT-STEP! 節奏啟動', 'emerald', 0.75, 'local');
        } else {
          this.audio.playSplitStep(false);
          this.audio.playShoeSqueak();
          this.shuttleVisuals.spawnSplitPulse(actor.pos.x, actor.pos.z, false);
        }
      }
    }

    // Check buffered shot commands (Left/Right Click or J/K/L/U)
    const queued = ctrl.peekFreshShot();
    if (queued && shuttleIncoming && actor.hitCooldown <= 0 && !this.scheduledHits.has(actor.id)) {
      // Auto-timing: schedule the swing onto the best contact point in reach over the next ~0.45 s
      if (this.scheduleHumanShot(actor, queued, ctrl)) {
        ctrl.consumeShot();
        return;
      }
    }
    if (queued && shuttleIncoming && shuttleOnNearSide && actor.hitCooldown <= 0 && !this.scheduledHits.has(actor.id)) {
      if (distXZ <= 1.58 && shuttleY >= 0.22 && shuttleY <= 2.95) {
        ctrl.consumeShot();
        const resolved = this.resolveHumanShotType(actor, queued.shotType, queued.wantsJumpSmash, shuttleY, ctrl);
        const aim = this.computeHumanAimTarget(actor, resolved.shotType, moveVec, aimIn);
        this.executeShot({
          actor,
          shotType: resolved.shotType,
          targetX: aim.x,
          targetZ: aim.z,
          isJumpSmash: resolved.isJumpSmash,
          isDive: false,
          timingGrade: queued.timingGrade,
        });
      } else if (
        actor.diveCooldown <= 0 &&
        distXZ > 1.58 &&
        distXZ <= 2.45 &&
        shuttleY >= 0.20 &&
        shuttleY <= 1.38
      ) {
        // Automatic dramatic diving save when reaching desperately for a low drop/smash!
        ctrl.consumeShot();
        const aim = this.computeHumanAimTarget(actor, 'lift', moveVec, aimIn);
        this.executeShot({
          actor,
          shotType: frameZ < 2.6 ? 'net' : 'lift',
          targetX: aim.x,
          targetZ: s * (frameZ < 2.6 ? -1.15 : -5.6),
          isJumpSmash: false,
          isDive: true,
        });
      }
    }
  }

  private noteLaunch(origin: THREE.Vector3, vel: THREE.Vector3, team: TeamSide, shotType: ShotType, slice: number, tumbling: boolean): void {
    this.lastLaunch = { origin: origin.clone(), vel: vel.clone(), team, shotType, slice, tumbling };
    this.launchSimTime = this.elapsed - this.launchLateBy;
  }

  /** Shuttle position on the current flight at a whole number of 1/60 s steps after launch (host grid) */
  private simulateLaunchSteps(steps: number): THREE.Vector3 | null {
    const L = this.lastLaunch;
    if (!L) return null;
    const tmp = new ShuttlePhysics();
    tmp.launch(L.origin, L.vel, L.team, L.shotType, L.slice, L.tumbling);
    for (let i = 0; i < steps; i++) {
      const res = tmp.step(1 / 60);
      if (res.hitFloor || !tmp.active) return null;
    }
    return tmp.pos.clone();
  }

  /**
   * Phase 4: a remote press that carries the contact the guest chose on what it saw.
   * 'ok' = scheduled or hit, 'fallback' = use the normal auto-timing.
   */
  private scheduleRemoteContact(actor: ProceduralCharacter, queued: QueuedShotCommand, ctrl: PlayerController): 'ok' | 'fallback' {
    const sp = this.shuttlePhysics;
    const pred = sp.prediction;
    const ct = queued.contactT;
    if (ct === undefined || queued.launchH === undefined || !pred || pred.willHitNet || !sp.active) return 'fallback';
    // The press must refer to the flight in the air now
    if (Math.abs(queued.launchH - this.launchSimTime * 1000) > 2) return 'fallback';
    const s = this.sideSign(actor.team);
    const now = sp.flightTime;
    if (ct >= now + 0.004) {
      const smp = pred.samples.length
        ? pred.samples.reduce((a, b) => (Math.abs(b.t - ct) < Math.abs(a.t - ct) ? b : a))
        : null;
      if (!smp || s * smp.z < -0.15 || smp.y < 0.22 || smp.y > 2.95) return 'fallback';
      const ahead = Math.min(0.3, ct - now);
      const px = actor.pos.x + actor.vel.x * ahead * 0.6;
      const pz = actor.pos.z + actor.vel.z * ahead * 0.6;
      if (Math.hypot(smp.x - px, smp.z - pz) > 1.55) return 'fallback';
      this.scheduleHumanSwing(actor, queued, ctrl, ct, smp);
      this.netHitStats.chosenFuture++;
      return 'ok';
    }
    // Late: rewind only the shuttle (its flight is deterministic) to the chosen contact, hit, fast-forward
    const late = now - ct;
    if (late > 0.15) return 'fallback';
    const k = Math.max(1, Math.round(late * 60));
    const stepsNow = Math.round(now * 60);
    const at = this.simulateLaunchSteps(stepsNow - k);
    if (!at) return 'fallback';
    if (Math.hypot(at.x - actor.pos.x, at.z - actor.pos.z) > 1.62 || at.y < 0.18 || at.y > 3.0 || s * at.z < -0.15) {
      return 'fallback';
    }
    sp.pos.copy(at);
    const resolved = this.resolveHumanShotType(actor, queued.shotType, queued.wantsJumpSmash, at.y, ctrl);
    const aim = this.computeHumanAimTarget(actor, resolved.shotType, ctrl.getMoveVector(), ctrl.getAim());
    this.launchLateBy = k / 60;
    try {
      this.executeShot({
        actor,
        shotType: resolved.shotType,
        targetX: aim.x,
        targetZ: aim.z,
        isJumpSmash: resolved.isJumpSmash,
        isDive: false,
        timingGrade: queued.timingGrade,
      });
    } finally {
      this.launchLateBy = 0;
    }
    for (let i = 0; i < k && sp.active; i++) {
      const res = sp.step(1 / 60);
      if (res.hitFloor && res.floorPos) {
        this.handlePointEnd(res.floorPos.x, res.floorPos.z);
        break;
      }
    }
    this.netHitStats.rewound++;
    this.netHitStats.lateMsSum += (k / 60) * 1000;
    return 'ok';
  }

  /** Online guest: the contact this press would take on the flight on screen (what the host will use) */
  public guestPickContact(q: QueuedShotCommand): void {
    if (this.onlineMode !== 'guest') return;
    const actor = this.localPlayers()[this.controlledNearIndex];
    const sp = this.shuttlePhysics;
    const pred = sp.prediction;
    if (!actor || !sp.active || sp.lastHitterTeam === actor.team || !pred || pred.willHitNet) return;
    const s = this.sideSign(actor.team);
    const now = sp.flightTime;
    let best: { t: number } | null = null;
    let bestScore = Infinity;
    for (const smp of pred.samples) {
      if (smp.t < now + 0.02 || smp.t > now + 0.45) continue;
      if (s * smp.z < -0.15 || smp.y < 0.22 || smp.y > 2.95) continue;
      const dist = Math.hypot(smp.x - actor.pos.x, smp.z - actor.pos.z);
      if (dist > 1.45) continue;
      const score = dist + (smp.t - now) * 0.4;
      if (score < bestScore) {
        bestScore = score;
        best = smp;
      }
    }
    if (!best) return;
    q.contactT = Math.round(best.t * 10000) / 10000;
    q.launchH = this.guestLaunchH;
  }

  /** Pick the contact sample for a buffered human shot and schedule the swing onto it */
  private scheduleHumanShot(actor: ProceduralCharacter, queued: QueuedShotCommand, ctrl: PlayerController): boolean {
    if (queued.contactT !== undefined && ctrl.kind === 'remote') {
      const r = this.scheduleRemoteContact(actor, queued, ctrl);
      if (r === 'ok') return true;
      this.netHitStats.fallback++;
    }
    const s = this.sideSign(actor.team);
    const pred = this.shuttlePhysics.prediction;
    if (!pred || pred.willHitNet) return false;
    const now = this.shuttlePhysics.flightTime;
    let best: { t: number; x: number; y: number; z: number } | null = null;
    let bestScore = Infinity;
    for (const smp of pred.samples) {
      if (smp.t < now + 0.02 || smp.t > now + 0.45) continue;
      if (s * smp.z < -0.15 || smp.y < 0.22 || smp.y > 2.95) continue;
      const ahead = Math.min(0.3, smp.t - now);
      const px = actor.pos.x + actor.vel.x * ahead * 0.6;
      const pz = actor.pos.z + actor.vel.z * ahead * 0.6;
      const dist = Math.hypot(smp.x - px, smp.z - pz);
      if (dist > 1.45) continue;
      const score = dist + (smp.t - now) * 0.4;
      if (score < bestScore) {
        bestScore = score;
        best = smp;
      }
    }
    if (!best) return false;
    this.scheduleHumanSwing(actor, queued, ctrl, best.t, best);
    return true;
  }

  private scheduleHumanSwing(
    actor: ProceduralCharacter,
    queued: QueuedShotCommand,
    ctrl: PlayerController,
    contactT: number,
    best: { x: number; y: number; z: number }
  ): void {
    const s = this.sideSign(actor.team);
    const resolved = this.resolveHumanShotType(actor, queued.shotType, queued.wantsJumpSmash, best.y, ctrl);
    const isUnderhand =
      resolved.shotType === 'net' ||
      resolved.shotType === 'lift' ||
      (Math.abs(best.z) <= 2.98 && best.y < 1.85) ||
      best.y < 1.28;
    const relX = s * (best.x - actor.pos.x);
    this.scheduledHits.set(actor.id, {
      seq: this.shotSequence,
      contactT,
      shotType: resolved.shotType,
      aimX: 0,
      aimZ: 0,
      isJumpSmash: resolved.isJumpSmash,
      isUnderhand,
      isBackhand: relX < -0.18,
      began: false,
      humanAim: true,
      timingGrade: queued.timingGrade,
    });
  }

  /** M1: racket face the scheduled shot will most likely use (deterministic: no risky net-cord roll) */
  private previewFaceContact(
    actor: ProceduralCharacter,
    sh: { shotType: ShotType; aimX: number; aimZ: number; humanAim: boolean },
    contact: THREE.Vector3
  ) {
    if (sh.humanAim) return undefined; // the human aim is read on the contact frame
    const origin = contact.clone();
    origin.y = THREE.MathUtils.clamp(origin.y, 0.3, 3.0);
    const launchSpeed =
      getBaseStrokeSpeed(this.config.realism ?? DEFAULT_REALISM, actor.palette.gender, sh.shotType, Math.abs(sh.aimZ) > 1.75) *
      actor.getPowerMultiplier();
    return solveShotWithRacketFace({
      origin,
      actorPos: actor.pos,
      hitterTeam: actor.team,
      targetX: sh.aimX,
      targetZ: sh.aimZ,
      shotType: sh.shotType,
      quality: 'good',
      powerScale: this.roster.powerScale * actor.getPowerMultiplier(),
      allowRiskyNetCord: false,
      launchSpeed,
      courtHalfWidth: this.rules.isDoubles() ? COURT.HALF_DOUBLES_WIDTH : COURT.HALF_SINGLES_WIDTH,
    }).faceContact;
  }

  /** Start scheduled swings on time and fire the shot on the contact frame */
  private processScheduledHit(actor: ProceduralCharacter): void {
    const sh = this.scheduledHits.get(actor.id);
    if (!sh) return;
    const shuttle = this.shuttlePhysics;
    const valid =
      shuttle.active && sh.seq === this.shotSequence && shuttle.lastHitterTeam !== actor.team && actor.animState !== 'dive';
    if (!valid) {
      this.scheduledHits.delete(actor.id);
      actor.cancelScheduledStroke();
      return;
    }
    const ttc = sh.contactT - shuttle.flightTime;
    if (!sh.began) {
      const pred = shuttle.prediction;
      const smp = pred?.samples.length
        ? pred.samples.reduce((a, b) => (Math.abs(b.t - sh.contactT) < Math.abs(a.t - sh.contactT) ? b : a))
        : undefined;
      // M10: the contact height picks round-the-head (forehand overhead timing) on the backhand side
      const lead = actor.getLeadTimeFor(sh.shotType, sh.isBackhand, sh.isJumpSmash, sh.isUnderhand, smp?.y);
      if (ttc <= lead) {
        sh.began = true;
        const contactWorldPos = smp ? new THREE.Vector3(smp.x, smp.y, smp.z) : undefined;
        actor.beginStroke({
          shotType: sh.shotType,
          isBackhand: sh.isBackhand,
          isJumpSmash: sh.isJumpSmash,
          isUnderhand: sh.isUnderhand,
          timeToContact: ttc,
          contactWorldPos,
          // M1: the racket face / aim is known when the swing starts, so the curves (aim-weighted
          // trunk / shoulder offsets, rWristY face yaw) do not snap to it on the contact frame
          faceContact: motionOn('m1') && contactWorldPos ? this.previewFaceContact(actor, sh, contactWorldPos) : undefined,
        });
      }
      return;
    }
    if (ttc > 0.004) return;

    this.scheduledHits.delete(actor.id);
    const distXZ = Math.hypot(shuttle.pos.x - actor.pos.x, shuttle.pos.z - actor.pos.z);
    const reach = actor.isHumanControlled ? 1.62 : 1.4;
    const onMySide = actor.team === 'near' ? shuttle.pos.z > -0.15 : shuttle.pos.z < 0.15;
    if (distXZ > reach || shuttle.pos.y < 0.18 || !onMySide) {
      // Shuttle is not where the swing expected it: whiff, and let the AI re-plan
      actor.cancelScheduledStroke();
      this.ai.clearPlan(actor.id);
      return;
    }
    let aimX = sh.aimX;
    let aimZ = sh.aimZ;
    if (sh.humanAim) {
      const hc = this.controllerFor(actor);
      const aim = this.computeHumanAimTarget(actor, sh.shotType, hc ? hc.getMoveVector() : { x: 0, z: 0 }, hc ? hc.getAim() : null);
      aimX = aim.x;
      aimZ = aim.z;
    }
    this.executeShot({
      actor,
      shotType: sh.shotType,
      targetX: aimX,
      targetZ: aimZ,
      isJumpSmash: sh.isJumpSmash,
      isDive: false,
      timingGrade: sh.timingGrade,
    });
  }

  private resolveHumanShotType(
    actor: ProceduralCharacter,
    cmd: QueuedShotCommand['shotType'],
    wantsJump: boolean,
    shuttleY: number,
    ctrl: PlayerController
  ): { shotType: ShotType; isJumpSmash: boolean } {
    const frameZ = this.sideSign(actor.team) * actor.pos.z;
    const isFrontCourt = frameZ < 2.98;

    // Touch LOB: overhead clear off a high shuttle, underhand lift otherwise
    if (cmd === 'auto_lob') {
      if (!(isFrontCourt && shuttleY < 1.85) && shuttleY >= 1.55) return { shotType: 'clear', isJumpSmash: false };
      return { shotType: 'lift', isJumpSmash: false };
    }

    // Front court below net-kill height is authentically underhand (下手放網 / 勾對角 / 下手挑球 / 推後場)!
    if (isFrontCourt && shuttleY < 1.85) {
      if (cmd === 'auto_soft' || cmd === 'drop' || cmd === 'net') {
        return { shotType: 'net', isJumpSmash: false };
      }
      if (cmd === 'auto_attack') {
        const aimDepth = ctrl.getAimDepth();
        if (aimDepth < 2.3) return { shotType: 'net', isJumpSmash: false };
        if (aimDepth < 4.7 && shuttleY >= 1.2) return { shotType: 'drive', isJumpSmash: false };
        return { shotType: 'lift', isJumpSmash: false };
      }
      if (cmd === 'smash') {
        return { shotType: shuttleY >= 1.45 ? 'drive' : 'lift', isJumpSmash: false };
      }
      if (cmd === 'clear') {
        return { shotType: 'lift', isJumpSmash: false };
      }
      return { shotType: cmd, isJumpSmash: false };
    }

    if (cmd === 'auto_attack') {
      const aimDepth = ctrl.getAimDepth();
      if (shuttleY >= 1.82 && aimDepth < 5.15 && frameZ < 5.5) {
        return { shotType: 'smash', isJumpSmash: wantsJump || (shuttleY >= 2.18 && actor.stamina > 35) };
      }
      if (shuttleY >= 1.55 && aimDepth >= 5.15) {
        return { shotType: 'clear', isJumpSmash: false };
      }
      if (shuttleY >= 1.15 && shuttleY < 1.82) {
        return { shotType: aimDepth < 4.7 ? 'drive' : 'clear', isJumpSmash: false };
      }
      return { shotType: 'lift', isJumpSmash: false };
    }

    if (cmd === 'auto_soft') {
      if (frameZ < 2.98 && shuttleY < 1.85) {
        return { shotType: 'net', isJumpSmash: false };
      }
      return { shotType: 'drop', isJumpSmash: false };
    }

    // Explicit Keyboard Shot Keys (J/K/L/U)
    if (cmd === 'smash') {
      if (shuttleY < 1.45) {
        return { shotType: 'drive', isJumpSmash: false };
      }
      return { shotType: 'smash', isJumpSmash: wantsJump || (shuttleY >= 2.1 && actor.stamina > 35) };
    }
    if (cmd === 'drop' && frameZ < 2.98 && shuttleY < 1.85) {
      return { shotType: 'net', isJumpSmash: false };
    }
    return { shotType: cmd, isJumpSmash: false };
  }

  /** Aim point for a human stroke in world space (computed in the player's frame, see PlayerController) */
  private computeHumanAimTarget(
    actor: ProceduralCharacter,
    shotType: ShotType,
    moveVec: { x: number; z: number },
    aim: ControllerAim | null
  ): { x: number; z: number } {
    const s = this.sideSign(actor.team);
    const f = this.computeHumanAimFrame(actor, shotType, moveVec, aim, s);
    return { x: s * f.x, z: s * f.z };
  }

  private computeHumanAimFrame(
    actor: ProceduralCharacter,
    shotType: ShotType,
    moveVec: { x: number; z: number },
    aim: ControllerAim | null,
    s: 1 | -1
  ): { x: number; z: number } {
    const doubles = this.rules.isDoubles();
    const halfW = doubles ? COURT.HALF_DOUBLES_WIDTH - 0.24 : COURT.HALF_SINGLES_WIDTH - 0.22;

    if (aim && aim.kind === 'touch') {
      // Touch SET joystick: left/right = line, up = deeper / down = shorter within each shot's sensible range
      const range: Record<ShotType, [number, number]> = {
        net: [-0.7, -1.6],
        drop: [-1.1, -2.5],
        smash: [-2.4, -5.1],
        drive: [-3.2, -5.4],
        clear: [-5.0, -6.3],
        lift: [-5.0, -6.3],
        serve: [-2.0, -6.3],
      };
      const [shortZ, deepZ] = range[shotType];
      const x = THREE.MathUtils.clamp(aim.x, -halfW, halfW);
      return { x, z: THREE.MathUtils.lerp(shortZ, deepZ, aim.depth) };
    }

    if (aim && aim.kind === 'mouse') {
      const x = THREE.MathUtils.clamp(aim.x, -halfW, halfW);
      let z = aim.z;
      // Keep shot depths physically sensible for each shot type
      if (shotType === 'net') z = THREE.MathUtils.clamp(z, -1.65, -0.62);
      else if (shotType === 'drop') z = THREE.MathUtils.clamp(z, -2.55, -1.05);
      else if (shotType === 'smash') z = THREE.MathUtils.clamp(z, -5.2, -2.25);
      else if (shotType === 'clear' || shotType === 'lift') z = THREE.MathUtils.clamp(z, -6.35, -4.95);
      else if (shotType === 'drive') z = THREE.MathUtils.clamp(z, -5.5, -3.1);
      return { x, z };
    }

    // Pure keyboard directional aiming
    const aimX = THREE.MathUtils.clamp(
      moveVec.x !== 0 ? moveVec.x * halfW * 0.86 : -(s * actor.pos.x) * 0.35 + (simRandom() - 0.5) * 0.8,
      -halfW,
      halfW
    );
    let aimZ = -5.65;
    switch (shotType) {
      case 'net':
        aimZ = -0.95;
        break;
      case 'drop':
        aimZ = -1.65;
        break;
      case 'smash':
        aimZ = moveVec.z < 0 ? -3.2 : -4.3;
        break;
      case 'drive':
        aimZ = -4.4;
        break;
      case 'clear':
      case 'lift':
        aimZ = -5.95;
        break;
    }
    return { x: aimX, z: aimZ };
  }

  // --- Mobile touch controls (virtual joystick MOVE/SET + HIT/LOB/DROP/SMASH + timing ring) ---

  /** Touch-steered aim is in charge (touch UI on, and the mouse has not taken the aim back) */
  private usingTouchAim(): boolean {
    return this.input.touchEnabled && (this.input.lastAimSource === 'touch' || !this.input.hasPointerMoved);
  }

  private getHumanActor(): ProceduralCharacter | null {
    const actor = this.localPlayers()[this.controlledNearIndex] ?? null;
    return actor && actor.isHumanControlled && !this.localCtrlOverride ? actor : null;
  }

  /**
   * Estimated contact of the human's upcoming stroke on the shuttle flight clock: the scheduled swing when
   * one exists, else the sample the auto-timing would pick from here, else the predicted intercept (where
   * the auto-footwork is heading).
   */
  private estimateHumanContact(actor: ProceduralCharacter): { t: number; y: number; z: number } | null {
    const pred = this.shuttlePhysics.prediction;
    const sh = this.scheduledHits.get(actor.id);
    if (sh) {
      const smp = pred?.samples.reduce((a, b) => (Math.abs(b.t - sh.contactT) < Math.abs(a.t - sh.contactT) ? b : a));
      return { t: sh.contactT, y: smp?.y ?? 1.5, z: smp?.z ?? actor.pos.z };
    }
    if (!pred || pred.willHitNet) return null;
    const s = this.sideSign(actor.team);
    const now = this.shuttlePhysics.flightTime;
    let best: { t: number; y: number; z: number } | null = null;
    let bestScore = Infinity;
    for (const smp of pred.samples) {
      if (smp.t < now + 0.02 || smp.t > now + 0.7) continue;
      if (s * smp.z < -0.15 || smp.y < 0.22 || smp.y > 2.95) continue;
      const dist = Math.hypot(smp.x - actor.pos.x, smp.z - actor.pos.z);
      if (dist > 1.45) continue;
      const score = dist + (smp.t - now) * 0.4;
      if (score < bestScore) {
        bestScore = score;
        best = smp;
      }
    }
    if (best) return best;
    return { t: pred.interceptTime, y: pred.interceptPoint.y, z: pred.interceptPoint.z };
  }

  /** Per frame: contact estimate, MOVE/SET joystick mode and the touch aim point */
  private updateTouchContext(dt: number): void {
    const ctx = this.touchCtx;
    const actor = this.phase === 'rally' ? this.getHumanActor() : null;
    const shuttle = this.shuttlePhysics;
    const incoming = !!actor && shuttle.active && shuttle.lastHitterTeam === this.oppTeam(actor.team);
    const est = incoming && actor ? this.estimateHumanContact(actor) : null;

    if (!est || !actor) {
      ctx.hasContact = false;
      ctx.setMode = false;
    } else {
      const scheduled = this.scheduledHits.has(actor.id);
      if (!ctx.hasContact || ctx.seq !== this.shotSequence || scheduled) {
        ctx.contactT = est.t;
      } else {
        ctx.contactT += (est.t - ctx.contactT) * Math.min(1, dt * 8);
      }
      ctx.contactY += (est.y - ctx.contactY) * Math.min(1, dt * 8);
      ctx.seq = this.shotSequence;
      ctx.hasContact = true;
      // Overhead strokes need a longer wind-up: their ideal press comes earlier
      ctx.ideal = est.y >= 1.6 && Math.abs(est.z) >= 2.98 ? 0.4 : 0.28;
      const ttc = ctx.contactT - shuttle.flightTime;
      const inWindow = (scheduled || ttc <= TOUCH_SET_WINDOW) && ttc > -0.15;
      ctx.setMode = inWindow || (ctx.setSeq === this.shotSequence && ttc > -0.15);
      if (ctx.setMode) ctx.setSeq = this.shotSequence;
    }
    this.input.joystickMode = ctx.setMode ? 'set' : 'move';

    // Joystick -> aim (left/right line, up = deep / down = short); neutral = cross-court, mid depth
    const j = this.input.getTouchAimVector();
    const steer = Math.hypot(j.x, j.z) > 0.18;
    const halfW = this.rules.isDoubles() ? COURT.HALF_DOUBLES_WIDTH - 0.24 : COURT.HALF_SINGLES_WIDTH - 0.22;
    const ax = actor ? -(this.sideSign(actor.team) * actor.pos.x) * 0.45 : 0;
    ctx.aimX = steer ? THREE.MathUtils.clamp(j.x * 1.15, -1, 1) * halfW * 0.92 : ax;
    ctx.aimDepth = steer ? THREE.MathUtils.clamp(0.55 - j.z * 0.5, 0, 1) : 0.55;
    this.touchAimWorld.set(THREE.MathUtils.clamp(ctx.aimX, -halfW, halfW), 0, -(1.0 + ctx.aimDepth * 5.3));
  }

  /** Grade a touch button press against the ring (called synchronously on the press) */
  private gradeTouchPress(cmd: QueuedShotCommand, button: TouchButtonId): void {
    const ctx = this.touchCtx;
    const actor = this.getHumanActor();
    if (this.phase !== 'rally' || !actor || !ctx.hasContact || this.scheduledHits.has(actor.id)) return;
    const toIdeal = ctx.contactT - this.shuttlePhysics.flightTime - ctx.ideal;
    if (toIdeal > TOUCH_RING_LEAD + 0.4) return; // far too early to be a stroke attempt: just buffer it
    const a = Math.abs(toIdeal);
    const grade: TouchTimingGrade =
      a <= TOUCH_PERFECT_HALF ? 'perfect' : a <= TOUCH_GOOD_HALF ? 'good' : toIdeal > 0 ? 'early' : 'late';
    cmd.timingGrade = grade;
    // A perfectly timed SMASH on a high shuttle becomes a jump smash (like L + Space)
    if (button === 'smash' && grade === 'perfect' && ctx.contactY >= 1.95 && actor.stamina > 20) {
      cmd.wantsJumpSmash = true;
    }
    ctx.lastGrade = grade;
    ctx.lastGradeAt = this.elapsed;
  }

  /** Touch timing modifies the positional contact quality: green-window presses give the best quality */
  private applyTouchTiming(q: HitQuality, grade: TouchTimingGrade | null | undefined, isDive: boolean): HitQuality {
    if (!grade || isDive) return q;
    if (grade === 'perfect') return q === 'late' ? 'good' : 'perfect';
    if (grade === 'good') return q;
    return q === 'perfect' ? 'good' : q;
  }

  /** Bind the touch overlay elements built by the UI */
  public attachTouchControls(els: TouchControlElements): void {
    this.input.attachTouchControls(els);
  }

  public releaseTouchControls(): void {
    this.input.resetTouch();
  }

  public enableTouchControls(): void {
    if (this.input.touchEnabled) return;
    this.input.touchEnabled = true;
    this.applyTouchViewOffset();
    this.emitUIState();
  }

  public isTouchEnabled(): boolean {
    return this.input.touchEnabled;
  }

  public getTouchHudState(): TouchHudState {
    const ctx = this.touchCtx;
    const enabled = this.input.touchEnabled;
    const visible =
      enabled &&
      !this.isPaused &&
      !this.replay.active &&
      this.config.controlMode !== 'ai_vs_ai' &&
      (this.phase === 'serve_ready' || this.phase === 'rally' || this.phase === 'point_celebration');
    const actor = this.getHumanActor();
    let ring: TouchHudState['ring'] = null;
    if (visible && ctx.hasContact && this.phase === 'rally' && actor) {
      const toIdeal = ctx.contactT - this.shuttlePhysics.flightTime - ctx.ideal;
      if (toIdeal <= TOUCH_RING_LEAD && toIdeal > -0.45) {
        ring = {
          toIdeal,
          perfectHalf: TOUCH_PERFECT_HALF,
          lead: TOUCH_RING_LEAD,
          inPerfect: Math.abs(toIdeal) <= TOUCH_PERFECT_HALF,
          locked: this.scheduledHits.has(actor.id),
        };
      }
    }
    let playerScreen: TouchHudState['playerScreen'] = null;
    if (visible && actor) {
      this.screenVec.set(actor.pos.x, 0.03, actor.pos.z).project(this.dynamicCam.camera);
      if (this.screenVec.z < 1) {
        const rect = this.renderer.domElement.getBoundingClientRect();
        playerScreen = {
          x: rect.left + (this.screenVec.x * 0.5 + 0.5) * rect.width,
          y: rect.top + (-this.screenVec.y * 0.5 + 0.5) * rect.height,
        };
      }
    }
    return {
      enabled,
      visible,
      mode: this.input.joystickMode,
      joystick: this.input.joystick,
      ring,
      lastGrade: ctx.lastGrade,
      lastGradeAge: this.elapsed - ctx.lastGradeAt,
      playerScreen,
      canServe:
        this.phase === 'serve_ready' && this.rules.servingTeam === this.localSide && this.config.controlMode !== 'ai_vs_ai',
    };
  }

  /**
   * N2: keep the contact-anchored pelvis profile of this actor's coming (or just played) contact
   * and return it with the time relative to contact, or null when none applies. Before the swing the
   * time comes from the contact plan (flight clock); once the stroke animation runs, from the
   * animation's own contact phase (the instant the recorder and the swing sync use).
   */
  private updateContactMotion(
    actor: ProceduralCharacter,
    decision: AIDecision
  ): { m: NonNullable<ReturnType<BadmintonGame['contactMotion']['get']>>; tau: number } | null {
    let m = this.contactMotion.get(actor.id);
    const tr = actor.getStrokeTRel();
    if (decision.n2 && decision.contactT !== undefined) {
      const tauPlan = this.shuttlePhysics.flightTime - decision.contactT;
      if (!m || m.seq !== this.shotSequence || m.shape.kind !== decision.n2.kind) {
        m = {
          seq: this.shotSequence,
          shape: makeContactMotion(decision.n2.kind, decision.n2.lead),
          dirX: decision.n2.dirX,
          dirZ: decision.n2.dirZ,
          stopX: decision.n2.stopX,
          stopZ: decision.n2.stopZ,
          tauPlan,
          lungeStepped: false,
        };
        this.contactMotion.set(actor.id, m);
      }
      if (tauPlan < m.shape.t0) {
        // the profile has not started: follow the plan (shape, direction); frozen once it runs
        m.shape = makeContactMotion(decision.n2.kind, decision.n2.lead);
        m.dirX = decision.n2.dirX;
        m.dirZ = decision.n2.dirZ;
      }
      m.stopX = decision.n2.stopX;
      m.stopZ = decision.n2.stopZ;
      m.tauPlan = tauPlan;
    }
    if (!m) return null;
    let tau: number | null = null;
    if (m.seq === this.shotSequence) {
      // before contact: the swing of this contact (tr < 0) or the plan
      if (decision.contactT === undefined && !(tr !== null && tr < 0)) tau = null;
      else tau = tr !== null && tr < 0 ? tr : m.tauPlan;
    } else if (m.seq === this.shotSequence - 1 && tr !== null && tr >= -0.02) {
      tau = tr; // after this actor's contact (the hit advanced the shot sequence)
    }
    if (tau === null || tau > m.shape.t1 + 0.3) {
      this.contactMotion.delete(actor.id);
      return null;
    }
    return { m, tau };
  }

  private updateAIPlayer(
    actor: ProceduralCharacter,
    teammate: ProceduralCharacter | null,
    opponents: ProceduralCharacter[],
    baseMoveSpeed: number,
    dt: number
  ): void {
    void baseMoveSpeed;
    const limits = getMoveLimits(
      actor,
      this.config.realism ?? DEFAULT_REALISM,
      this.roster.speedScale *
        this.ai.getSpeedMultiplier(
          this.config.difficulty,
          actor.team === 'near' && Boolean(teammate?.isHumanControlled)
        )
    );
    const decision = this.ai.computeDecision({
      actor,
      teammate,
      opponents,
      shuttle: this.shuttlePhysics,
      isDoubles: this.rules.isDoubles(),
      difficulty: this.config.difficulty,
      moveLimits: limits,
      dt,
    });
    actor.setMotionIntent('goal', decision.moveTargetX, decision.moveTargetZ, limits); // M8 matcher trajectory (stored only)

    // N2: contact-anchored pelvis profile (weight shift / braking lunge through contact)
    const cmo = motionOn('n2') ? this.updateContactMotion(actor, decision) : null;
    const cmoRunning = cmo !== null && cmo.tau >= cmo.m.shape.t0;
    if (cmo && cmo.m.shape.kind === 'lunge') {
      const sh = cmo.m.shape;
      if (!cmo.m.lungeStepped && cmo.tau >= sh.tHeel - N2_LUNGE_STEP_TIME) {
        cmo.m.lungeStepped = true;
        const st = actor.animState;
        // heel-first lead-foot strike ~100 ms before contact (only when the stroke is a lunge)
        // (or while still running in: the swing of a net lunge may start after the step)
        const lungeOk =
          st === 'prep_lunge' || st === 'swing_net_touch' || st === 'swing_underhand_lunge' || actor.getStrokeTRel() === null;
        if (cmo.tau < 0 && lungeOk && actor.animState !== 'split_step' && actor.animState !== 'dive') {
          actor.n2LungeStep(cmo.m.stopX, cmo.m.stopZ);
        }
      }
      actor.n2LungeStepPending = !cmo.m.lungeStepped && cmo.tau < 0;
    } else {
      actor.n2LungeStepPending = false;
    }

    // Footwork patterns: once the AI knows where & when it will hit, plan the textbook step sequence
    // for that corner and let the planned steps carry the body there.
    // M3: patterns may also start while moving (continuing from the current velocity), the first
    // push after a split step comes from the loaded foot, and recovery patterns carry the body
    // back to base after a lunge / overhead / side shot (the lunge recoil hands over to them).
    const m3 = m3On();
    const goalDist = Math.hypot(decision.moveTargetX - actor.pos.x, decision.moveTargetZ - actor.pos.z);
    const curSpeed = Math.hypot(actor.vel.x, actor.vel.z);
    const headingOk =
      curSpeed < 1.6 ||
      (m3 &&
        goalDist > 1e-3 &&
        (actor.vel.x * (decision.moveTargetX - actor.pos.x) + actor.vel.z * (decision.moveTargetZ - actor.pos.z)) /
          (curSpeed * goalDist) >
          0.3);
    if (actor.hasFootPattern()) {
      const g = actor.getFootPatternGoal()!;
      const drift = Math.hypot(g.x - decision.moveTargetX, g.z - decision.moveTargetZ);
      if (
        drift > 0.45 ||
        actor.patternSeq !== this.shotSequence ||
        actor.lungeRecoilTimer > 0 ||
        (cmoRunning && !actor.isRecoveryPattern())
      ) {
        actor.abortFootPattern();
      }
    } else if (
      decision.contactT !== undefined &&
      decision.contactPos &&
      actor.patternSeq !== this.shotSequence &&
      actor.lungeRecoilTimer <= 0 &&
      actor.animState !== 'split_step' &&
      actor.animState !== 'dive' &&
      headingOk &&
      goalDist > 0.55 &&
      !(cmo && cmo.tau >= cmo.m.shape.t0 - 0.06)
    ) {
      actor.patternSeq = this.shotSequence;
      const fwdZ = actor.team === 'near' ? -1 : 1;
      const lowContact = decision.contactPos.y < 1.8;
      const isFront = Math.abs(decision.contactPos.z) < 2.9 && decision.contactPos.y < 1.85;
      const pattern = planFootwork({
        pos: actor.pos,
        goal: new THREE.Vector3(decision.moveTargetX, 0, decision.moveTargetZ),
        fwd: new THREE.Vector3(0, 0, fwdZ),
        right: new THREE.Vector3(actor.team === 'near' ? 1 : -1, 0, 0),
        timeAvail: decision.contactT - this.shuttlePhysics.flightTime,
        limits,
        isFrontCourtContact: isFront,
        // M3: a net lunge lands heel first just before contact
        // N2: the pattern ends where the contact-anchored profile starts (that carries the lunge step)
        landBeforeContact: cmo ? -cmo.m.shape.t0 : !lowContact ? 0.14 : m3 && isFront ? 0.06 : 0.0,
        lungeAtEnd: !(cmo && cmo.m.shape.kind === 'lunge'),
        vel: m3 ? actor.vel : undefined,
        pushFoot: m3
          ? actor.getLoadedFootWorld(decision.moveTargetX - actor.pos.x, decision.moveTargetZ - actor.pos.z)
          : undefined,
        feet: m3 ? { L: actor.getFootWorld(true), R: actor.getFootWorld(false) } : undefined,
        gender: actor.palette.gender,
      });
      if (pattern) {
        actor.startFootPattern(pattern, this.shotSequence);
        this.stats?.onPattern(pattern.zone, pattern.steps.length);
      }
    } else if (
      m3 &&
      decision.contactT === undefined &&
      actor.recoverySeq !== this.shotSequence &&
      actor.animState !== 'dive' &&
      goalDist > 0.55
    ) {
      const kind = actor.getRecoveryKind();
      if (kind) {
        actor.recoverySeq = this.shotSequence;
        const pred = this.shuttlePhysics.prediction;
        const oppT =
          this.shuttlePhysics.active && this.shuttlePhysics.lastHitterTeam === actor.team && pred
            ? Math.max(0, pred.interceptTime - this.shuttlePhysics.flightTime)
            : Infinity;
        const pattern = planRecovery({
          kind,
          pos: actor.pos,
          goal: new THREE.Vector3(decision.moveTargetX, 0, decision.moveTargetZ),
          fwd: new THREE.Vector3(0, 0, actor.team === 'near' ? -1 : 1),
          right: new THREE.Vector3(actor.team === 'near' ? 1 : -1, 0, 0),
          vel: actor.vel,
          limits,
          timeAvail: oppT,
          stanceSoFar: actor.getLungeStanceTime(),
          leftFoot: actor.getFootWorld(true),
          rightFoot: actor.getFootWorld(false),
          gender: actor.palette.gender,
        });
        if (pattern) {
          actor.startFootPattern(pattern, this.shotSequence);
          // the recovery pattern's first push replaces the free-running lunge recoil
          actor.lungeRecoilTimer = 0;
          this.stats?.onPattern(pattern.zone, pattern.steps.length);
        }
      }
    }

    const patternBody = actor.animState !== 'dive' ? actor.advanceFootPattern(dt) : null;
    if (patternBody) {
      const nvx = (patternBody.x - actor.pos.x) / Math.max(1e-4, dt);
      const nvz = (patternBody.z - actor.pos.z) / Math.max(1e-4, dt);
      if (m3) {
        // M3: the pattern moves the body, so its velocity is the pattern's own (the lagged estimate
        // handed a stale velocity to free running when the pattern ended: a one-frame speed step)
        actor.vel.x = nvx;
        actor.vel.z = nvz;
      } else {
        actor.vel.x += (nvx - actor.vel.x) * Math.min(1, dt * 30);
        actor.vel.z += (nvz - actor.vel.z) * Math.min(1, dt * 30);
      }
      actor.pos.x = patternBody.x;
      actor.pos.z = patternBody.z;
    } else if (actor.animState !== 'dive') {
      const dx = decision.moveTargetX - actor.pos.x;
      const dz = decision.moveTargetZ - actor.pos.z;
      const dist = Math.hypot(dx, dz);
      // M3: hold the net lunge (absorption) until the recovery push may start
      // M10: no steering in the air after a jump smash, brake through the landing absorption
      const landPhase = actor.getLandingHoldPhase();
      const lungeHold = (m3 && actor.isInLungeHold()) || landPhase === 2;
      // M3: free running gets a per-step speed pulse (push-off / landing) like the footwork patterns
      const sp = dist > 0.08 && !lungeHold ? approachSpeed(dist, limits) * actor.getStepPulse() : 0;
      let desiredVx = dist > 0.08 ? (dx / dist) * sp : 0;
      let desiredVz = dist > 0.08 ? (dz / dist) * sp : 0;

      // Push back out of a deep front-court lunge (~2.3 m/s), then the normal recovery steps take over
      if (actor.lungeRecoilTimer > 0) {
        desiredVx = actor.lungeRecoilDir.x * LUNGE_RECOIL_SPEED;
        desiredVz = actor.lungeRecoilDir.y * LUNGE_RECOIL_SPEED;
      }

      // N2: inside the contact-anchored window the profile sets the speed (no stop-and-wait at the
      // stance, no recovery start at the contact instant); before contact a small correction keeps
      // the profile's end on the stance
      if (cmoRunning && cmo && actor.lungeRecoilTimer <= 0 && landPhase === 0) {
        const m = cmo.m;
        const sh = m.shape;
        if (cmo.tau <= sh.t1 + (sh.kind === 'oh' ? 0.04 : 0)) {
          const v = contactMotionSpeed(sh, cmo.tau);
          let cx = 0;
          let cz = 0;
          // the lunge brakes on its own profile once the lead heel is down (no catching up)
          if (cmo.tau < (sh.kind === 'lunge' ? sh.tHeel : 0)) {
            const rem = contactMotionRemaining(sh, cmo.tau);
            cx = (m.stopX - m.dirX * rem - actor.pos.x) * 4;
            cz = (m.stopZ - m.dirZ * rem - actor.pos.z) * 4;
          }
          desiredVx = m.dirX * v + cx;
          desiredVz = m.dirZ * v + cz;
          const dl = Math.hypot(desiredVx, desiredVz);
          if (dl > limits.vmax) {
            desiredVx *= limits.vmax / dl;
            desiredVz *= limits.vmax / dl;
          }
        }
      }

      if (landPhase !== 1) stepVelocity(actor.vel, desiredVx, desiredVz, limits, dt);
      actor.pos.x += actor.vel.x * dt;
      actor.pos.z += actor.vel.z * dt;
    }

    if (decision.beginStroke) {
      const b = decision.beginStroke;
      this.scheduledHits.set(actor.id, {
        seq: this.shotSequence,
        contactT: b.contactT,
        shotType: b.shotType,
        aimX: b.aimX,
        aimZ: b.aimZ,
        isJumpSmash: b.isJumpSmash,
        isUnderhand: b.isUnderhand,
        isBackhand: b.isBackhand,
        began: false,
        humanAim: false,
      });
    }

    if (decision.wantsShot && !this.scheduledHits.has(actor.id)) {
      this.executeShot({
        actor,
        shotType: decision.shotType,
        targetX: decision.aimX,
        targetZ: decision.aimZ,
        isJumpSmash: decision.isJumpSmash,
        isDive: decision.wantsDive,
      });
    }
  }

  private handlePointEnd(landX: number, landZ: number): void {
    const info = this.rules.evaluateLanding(
      landX,
      landZ,
      this.shuttlePhysics.lastHitterTeam,
      this.netFaultPending,
      this.shuttlePhysics.netCordTouched
    );
    this.lastPointInfo = info;
    this.stats?.onPoint(info.winner, info.reason);

    const snap = this.rules.getSnapshot();
    this.venueManager.updateScoreboards(snap.nearPoints, snap.farPoints, snap.nearSets, snap.farSets);

    // Trigger winner fist-pump, beaten defender dive-miss or dejected pose, coach celebration, & crowd wave!
    const winners = info.winner === 'near' ? this.nearPlayers : this.farPlayers;
    const losers = info.winner === 'near' ? this.farPlayers : this.nearPlayers;
    winners.forEach((p) => p.triggerCelebration(true));
    losers.forEach((p) => {
      const dist = Math.hypot(landX - p.pos.x, landZ - p.pos.z);
      if (info.reason === 'in' && dist > 0.7 && dist < 3.1 && p.animState !== 'dive') {
        p.triggerDive(landX - p.pos.x, landZ - p.pos.z, undefined, true);
      } else {
        p.triggerCelebration(false);
      }
    });
    this.venueManager.triggerCelebration(info.winner);

    this.audio.playPointChime(info.winner === this.localSide);
    this.audio.playCrowdCheer(info.rallyLength >= 6 || info.isMatchPoint || info.wasNetCord);

    this.showPointBanner(info);
    this.netHooks?.onPoint?.(info, snap);

    this.phase = 'point_celebration';
    this.phaseTimer = info.setWonBy ? 2.5 : 1.95;
    if (!this.stats && this.onlineMode === 'offline' && this.replay.shouldAutoReplay(info.rallyLength, info.wasNetCord)) {
      this.replayPendingDelay = 0.72;
      this.phaseTimer = Math.max(this.phaseTimer, 2.2);
    } else {
      this.replayPendingDelay = 0;
    }
    this.emitUIState();
  }

  /** Point / set / match banner from this player's point of view */
  private showPointBanner(info: PointEndInfo): void {
    const isAiVsAi = this.config.controlMode === 'ai_vs_ai';
    const winnerName =
      info.winner === 'near' ? this.roster.nearTeamLabel : this.roster.farTeamLabel;

    // Broadcast callout banner
    const reasonText =
      info.reason === 'out'
        ? 'OUT 界外'
        : info.reason === 'net'
          ? 'NET 掛網'
          : info.reason === 'service_fault'
            ? 'FAULT 發球失誤'
            : info.wasNetCord
              ? 'NET CORD WINNER!'
              : 'POINT 得分';

    if (info.matchWonBy) {
      this.showBanner(
        isAiVsAi
          ? `CHAMPION · ${winnerName} 奪冠！`
          : info.matchWonBy === this.localSide
            ? 'CHAMPION! 贏得比賽！'
            : 'MATCH OVER 對手獲勝',
        info.matchWonBy === this.localSide ? 'gold' : isAiVsAi ? 'sky' : 'crimson',
        3.2,
        'local'
      );
    } else if (info.setWonBy) {
      this.showBanner(
        isAiVsAi
          ? `SET WON · ${winnerName} 拿下本局`
          : info.setWonBy === this.localSide
            ? 'SET WON 拿下本局！'
            : 'SET LOST 失掉本局',
        info.setWonBy === this.localSide ? 'emerald' : isAiVsAi ? 'sky' : 'crimson',
        2.4,
        'local'
      );
    } else {
      const prefix = isAiVsAi
        ? `${winnerName} · `
        : info.winner === this.localSide
          ? 'YOU · '
          : 'OPP · ';
      const gp = info.isMatchPoint ? ' — MATCH POINT!' : info.isGamePoint ? ' — GAME POINT!' : '';
      this.showBanner(
        `${prefix}${reasonText}${gp}`,
        info.winner === this.localSide ? 'emerald' : isAiVsAi ? 'sky' : 'crimson',
        2.0,
        'local'
      );
    }

  }

  /** scope 'all' banners are also shown to the online guest; 'local' ones are this player's own */
  private showBanner(
    text: string,
    accent: GameUIState['lastBannerAccent'],
    duration: number,
    scope: 'all' | 'local' = 'all'
  ): void {
    this.lastBannerText = text;
    this.lastBannerAccent = accent;
    this.bannerTimer = duration;
    if (scope === 'all') this.netHooks?.onBanner?.(text, accent, duration);
  }

  private emitUIState(): void {
    const team = this.localPlayers();
    const controlled = team[this.controlledNearIndex] ?? team[0];
    const partner = team.length > 1 ? team[this.controlledNearIndex === 0 ? 1 : 0] : null;
    this.uiCallback({
      phase: this.phase,
      config: { ...this.config },
      score: (this.onlineMode === 'guest' ? this.guestView?.score() : null) ?? this.rules.getSnapshot(),
      nearTeamLabel: this.roster.nearTeamLabel,
      farTeamLabel: this.roster.farTeamLabel,
      playerStamina: controlled ? controlled.stamina : 100,
      partnerStamina: partner ? partner.stamina : null,
      controlledPlayerName: controlled ? controlled.palette.name : '',
      lastBannerText: this.lastBannerText,
      lastBannerAccent: this.lastBannerAccent,
      lastShotInfo: this.onlineMode === 'guest' ? this.guestView?.lastShot() ?? null : this.lastShotInfo,
      canHumanServe:
        this.phase === 'serve_ready' &&
        this.rules.servingTeam === this.localSide &&
        this.config.controlMode !== 'ai_vs_ai',
      isPaused: this.isPaused,
      lastPointInfo: this.lastPointInfo,
      replay: {
        active: this.replay.active,
        progress: this.lastReplayProgress,
        rallyShots: this.lastReplayShots,
        headline: this.lastReplayHeadline,
        canManualReplay:
          !this.replay.active &&
          this.replay.canReplay() &&
          this.phase !== 'menu',
      },
      touchEnabled: this.input.touchEnabled,
    });
  }

  public destroy(): void {
    cancelAnimationFrame(this.rafId);
    window.removeEventListener('resize', this.handleResize);
    window.removeEventListener('keydown', this.replayKeyHandler, true);
    this.input.dispose();
    this.renderer.dispose();
  }
}
