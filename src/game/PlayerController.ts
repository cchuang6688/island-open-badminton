import type { ControlMode } from '../types';
import type { InputManager, QueuedShotCommand } from '../input/InputManager';

/**
 * Online play Phase 1: who drives a human-controlled player.
 *
 * Every vector a controller reports is in the player's own frame: their own half is +z, the opponent's half
 * is -z, +x is to their right as they face the net. For the near team that is world space; for the far team
 * the game maps it with x -> -x, z -> -z. This keeps all the human stroke / aim / footwork logic identical on
 * both halves.
 */
export type HumanControlMode = Exclude<ControlMode, 'ai_vs_ai'>;

/** Stroke aim in the player's frame (opponent half has z < 0) */
export type ControllerAim =
  /** Mouse reticle on the opponent half */
  | { kind: 'mouse'; x: number; z: number }
  /** Touch SET joystick: line in metres, depth 0 = shortest .. 1 = deepest for the stroke */
  | { kind: 'touch'; x: number; depth: number };

export interface PlayerController {
  readonly kind: 'local' | 'remote' | 'bot';
  controlMode(): HumanControlMode;
  /** Movement intent, length <= 1 (frame) */
  getMoveVector(): { x: number; z: number };
  /** Buffered stroke command that is still fresh, or null */
  peekFreshShot(): QueuedShotCommand | null;
  consumeShot(): void;
  consumeSplitOrDive(): boolean;
  /** Aim for the next stroke, or null for keyboard aiming (move keys steer the line) */
  getAim(): ControllerAim | null;
  /** Intended stroke depth in metres from the net (picks auto strokes) */
  getAimDepth(): number;
  /** Where the pointer is on the court (frame): pure-mouse mode walks there when nothing is incoming */
  getCourtPointer(): { x: number; z: number };
  /** Touch SET mode: footwork runs automatically while the joystick steers the shot */
  autoFootworkHold(): boolean;
}

/** Touch aim state the game computes per frame for the local player (ring / SET mode) */
export interface LocalTouchAim {
  /** Touch UI is on and steering the aim (see BadmintonGame.usingTouchAim) */
  active: boolean;
  setMode: boolean;
  aimX: number;
  aimDepth: number;
  /** |z| of the touch aim point */
  depthMetres: number;
}

/** The keyboard / mouse / touch of this browser */
export class LocalController implements PlayerController {
  public readonly kind = 'local' as const;
  constructor(
    private readonly input: InputManager,
    private readonly getMode: () => HumanControlMode,
    private readonly getTouch: () => LocalTouchAim
  ) {}

  controlMode(): HumanControlMode {
    return this.getMode();
  }
  getMoveVector(): { x: number; z: number } {
    return this.input.getMoveVector();
  }
  peekFreshShot(): QueuedShotCommand | null {
    return this.input.peekFreshShot();
  }
  consumeShot(): void {
    this.input.consumeShot();
  }
  consumeSplitOrDive(): boolean {
    return this.input.consumeSplitOrDive();
  }
  getAim(): ControllerAim | null {
    const t = this.getTouch();
    if (t.active) return { kind: 'touch', x: t.aimX, depth: t.aimDepth };
    if (this.getMode() !== 'keyboard' && this.input.hasPointerMoved) {
      return { kind: 'mouse', x: this.input.mouseAimWorld.x, z: this.input.mouseAimWorld.z };
    }
    return null;
  }
  getAimDepth(): number {
    const t = this.getTouch();
    return t.active ? t.depthMetres : Math.abs(this.input.mouseAimWorld.z);
  }
  getCourtPointer(): { x: number; z: number } {
    return { x: this.input.mouseCourtRaw.x, z: this.input.mouseCourtRaw.z };
  }
  autoFootworkHold(): boolean {
    const t = this.getTouch();
    return this.input.touchEnabled && t.setMode;
  }
}

/** Input frame a remote player sends (frame coordinates), as the host sees it */
export interface RemoteInputState {
  mode: HumanControlMode;
  move: { x: number; z: number };
  aim: ControllerAim | null;
  aimDepth: number;
  pointer: { x: number; z: number };
  hold: boolean;
}

/**
 * A player driven from outside this browser (the online guest on the host, or a test script).
 * The host pushes the latest input state and discrete presses; shot freshness runs on the host's clock.
 */
export class RemoteController implements PlayerController {
  public readonly kind: 'remote' | 'bot';
  public state: RemoteInputState = {
    mode: 'hybrid',
    move: { x: 0, z: 0 },
    aim: null,
    aimDepth: 4.4,
    pointer: { x: 0, z: 3.0 },
    hold: false,
  };
  private pendingShot: QueuedShotCommand | null = null;
  private split = false;

  constructor(private readonly clock: () => number, kind: 'remote' | 'bot' = 'remote') {
    this.kind = kind;
  }

  setState(s: Partial<RemoteInputState>): void {
    this.state = { ...this.state, ...s };
  }
  /** A stroke press; timestamp defaults to now on the host clock */
  pressShot(cmd: Omit<QueuedShotCommand, 'timestamp'> & { timestamp?: number }): void {
    this.pendingShot = { ...cmd, timestamp: cmd.timestamp ?? this.clock() };
  }
  pressSplit(): void {
    this.split = true;
  }

  controlMode(): HumanControlMode {
    return this.state.mode;
  }
  getMoveVector(): { x: number; z: number } {
    const m = this.state.move;
    const l = Math.hypot(m.x, m.z);
    return l > 1 ? { x: m.x / l, z: m.z / l } : { x: m.x, z: m.z };
  }
  peekFreshShot(): QueuedShotCommand | null {
    if (!this.pendingShot) return null;
    if (this.clock() - this.pendingShot.timestamp > 0.22) {
      this.pendingShot = null;
      return null;
    }
    return this.pendingShot;
  }
  consumeShot(): void {
    this.pendingShot = null;
  }
  consumeSplitOrDive(): boolean {
    const v = this.split;
    this.split = false;
    return v;
  }
  getAim(): ControllerAim | null {
    return this.state.aim;
  }
  getAimDepth(): number {
    return this.state.aimDepth;
  }
  getCourtPointer(): { x: number; z: number } {
    return this.state.pointer;
  }
  autoFootworkHold(): boolean {
    return this.state.hold;
  }
}
