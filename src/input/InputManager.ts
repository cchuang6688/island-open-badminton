import * as THREE from 'three';
import { ControlMode, ShotType } from '../types';
import { COURT } from '../engine/CourtConstants';

/** Touch timing grade of a button press relative to the ideal press moment (green ring window) */
export type TouchTimingGrade = 'perfect' | 'good' | 'early' | 'late';

export interface QueuedShotCommand {
  shotType: ShotType | 'auto_attack' | 'auto_soft' | 'auto_lob';
  wantsJumpSmash: boolean;
  timestamp: number;
  /** Set for touch button presses: graded against the timing ring when the press happened */
  timingGrade?: TouchTimingGrade | null;
  source?: 'keyboard' | 'mouse' | 'touch';
  /**
   * Online guest (Phase 4): the contact the player chose on the flight it was watching (flight clock, s) and
   * the host sim time (ms) of that flight's launch. The host swings at that contact, or rewinds the shuttle
   * to it when the press arrives a little late.
   */
  contactT?: number;
  launchH?: number;
}

export type TouchButtonId = 'hit' | 'lob' | 'drop' | 'smash';

/** DOM elements of the on-screen touch controls (built by GameUI, driven here) */
export interface TouchControlElements {
  joystickZone: HTMLElement;
  buttons: Partial<Record<TouchButtonId, HTMLElement>>;
}

/** Live state of the virtual joystick (screen-space, CSS px) for drawing */
export interface TouchJoystickState {
  active: boolean;
  baseX: number;
  baseY: number;
  knobDx: number;
  knobDy: number;
  /** Joystick vector on the court plane: x = right, z = toward the net (screen up = -z); length <= 1 */
  x: number;
  z: number;
}

const JOYSTICK_RADIUS = 54;
const JOYSTICK_DEADZONE = 0.14;

/**
 * Unified Keyboard + Mouse input handler supporting all 3 modes simultaneously:
 *  - 'hybrid': WASD/Arrows move, Mouse aims target reticle on opponent court, Left=Attack/Clear/Smash, Right=Drop/Net, Space=Split/Jump/Dive
 *  - 'keyboard': WASD/Arrows move & steer shot aim, J=Clear/Drive, K=Drop/Net, L=Smash, U=Lift, Space=Split/Jump/Dive
 *  - 'mouse': Mouse guides movement + aim on court, Left=Attack/Clear/Smash, Right=Drop/Net, Middle/Space=Dive/Jump
 */
export class InputManager {
  public controlMode: ControlMode = 'hybrid';
  public keys = new Set<string>();
  public mouseAimWorld = new THREE.Vector3(0, 0, -4.4);
  public mouseCourtRaw = new THREE.Vector3(0, 0, 3.0);
  public hasPointerMoved = false;
  /**
   * Clock for shot-buffer freshness, in seconds. The game points it at its simulation time (online Phase 0)
   * so a buffered press expires after 0.22 s of game time, not wall time.
   */
  public clock: () => number = () => performance.now() * 0.001;
  /**
   * +1 when the local player stands on the near half (default), -1 on the far half. Pointer positions on the
   * court are reported in the player's own frame (own half +z, opponent -z); the game maps them back to world.
   * Keys and the joystick are screen-relative, which is already the player's frame.
   */
  public frameSign: 1 | -1 = 1;

  // Input buffer (~0.20s) for ultra-responsive badminton timing!
  public pendingShot: QueuedShotCommand | null = null;
  public wantsSplitOrDive = false;
  public wantsPartnerSwap = false;

  // Callbacks for global hotkeys
  public onToggleCamera?: () => void;
  public onCycleVenue?: () => void;
  public onToggleCinematic?: () => void;
  public onToggleShowcase45?: () => void;
  public onToggleAiVsAi?: () => void;
  public onTogglePause?: () => void;
  public onAnyInteract?: () => void;
  /** Fired once when the first touch is seen (enables the touch UI automatically) */
  public onTouchDetected?: () => void;
  /** Fired on every touch shot press so the game can grade timing before the command is buffered */
  public onTouchShot?: (cmd: QueuedShotCommand, button: TouchButtonId) => void;

  // --- Multi-touch controls ---
  public touchEnabled = false;
  /** 'move' = joystick drives footwork; 'set' = joystick steers shot aim (footwork automatic). Set by the game. */
  public joystickMode: 'move' | 'set' = 'move';
  /** Which device last steered the aim: a mouse move after touch play hands aim back to the mouse */
  public lastAimSource: 'mouse' | 'touch' = 'mouse';
  public joystick: TouchJoystickState = { active: false, baseX: 0, baseY: 0, knobDx: 0, knobDy: 0, x: 0, z: 0 };
  private joystickPointerId: number | null = null;
  private buttonPointers = new Map<number, TouchButtonId>();
  private touchEls: TouchControlElements | null = null;
  private touchUnbinders: Array<() => void> = [];

  private raycaster = new THREE.Raycaster();
  private mouseNdc = new THREE.Vector2();
  private courtPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  private hitVec = new THREE.Vector3();
  private camera: THREE.Camera;
  private domElement: HTMLElement;

  constructor(camera: THREE.Camera, domElement: HTMLElement) {
    this.camera = camera;
    this.domElement = domElement;
    this.bindEvents();
  }

  private bindEvents(): void {
    window.addEventListener('keydown', this.handleKeyDown);
    window.addEventListener('keyup', this.handleKeyUp);
    this.domElement.addEventListener('pointermove', this.handlePointerMove);
    this.domElement.addEventListener('pointerdown', this.handlePointerDown);
    this.domElement.addEventListener('contextmenu', this.handleContextMenu);
    window.addEventListener('pointerdown', this.detectTouch, true);
    window.addEventListener('touchstart', this.detectTouch, { capture: true, passive: true });
  }

  private detectTouch = (e: Event): void => {
    const isTouch = e.type === 'touchstart' || (e as PointerEvent).pointerType === 'touch';
    if (!isTouch) return;
    window.removeEventListener('pointerdown', this.detectTouch, true);
    window.removeEventListener('touchstart', this.detectTouch, true);
    if (!this.touchEnabled) {
      this.touchEnabled = true;
      this.onTouchDetected?.();
    }
  };

  // ---------------------------------------------------------------------------------------------
  // Multi-touch virtual joystick + shot buttons (pointerId-tracked, so a thumb can hold the stick
  // while the other thumb taps HIT/LOB/DROP/SMASH)
  // ---------------------------------------------------------------------------------------------

  /** Bind the on-screen controls built by the UI. Re-binding replaces previous elements. */
  public attachTouchControls(els: TouchControlElements): void {
    this.detachTouchControls();
    this.touchEls = els;
    const on = <K extends keyof HTMLElementEventMap>(
      el: HTMLElement,
      type: K,
      fn: (e: HTMLElementEventMap[K]) => void
    ): void => {
      el.addEventListener(type, fn as EventListener, { passive: false });
      this.touchUnbinders.push(() => el.removeEventListener(type, fn as EventListener));
    };

    const zone = els.joystickZone;
    on(zone, 'pointerdown', (e) => this.joystickDown(e));
    on(zone, 'pointermove', (e) => this.joystickMove(e));
    on(zone, 'pointerup', (e) => this.joystickUp(e));
    on(zone, 'pointercancel', (e) => this.joystickUp(e));
    on(zone, 'lostpointercapture', (e) => this.joystickUp(e));
    on(zone, 'contextmenu', (e) => e.preventDefault());

    (Object.keys(els.buttons) as TouchButtonId[]).forEach((id) => {
      const el = els.buttons[id];
      if (!el) return;
      on(el, 'pointerdown', (e) => this.buttonDown(e, id, el));
      const release = (e: PointerEvent): void => {
        if (!this.buttonPointers.has(e.pointerId)) return;
        this.buttonPointers.delete(e.pointerId);
        if (![...this.buttonPointers.values()].includes(id)) el.classList.remove('pressed');
      };
      on(el, 'pointerup', release);
      on(el, 'pointercancel', release);
      on(el, 'lostpointercapture', release);
      on(el, 'contextmenu', (e) => e.preventDefault());
    });
  }

  public detachTouchControls(): void {
    this.touchUnbinders.forEach((fn) => fn());
    this.touchUnbinders = [];
    this.touchEls = null;
    this.resetTouch();
  }

  /** Release every tracked touch (e.g. when the controls hide for a menu or replay) */
  public resetTouch(): void {
    this.joystickPointerId = null;
    this.joystick.active = false;
    this.joystick.knobDx = 0;
    this.joystick.knobDy = 0;
    this.joystick.x = 0;
    this.joystick.z = 0;
    this.buttonPointers.clear();
    if (this.touchEls) {
      Object.values(this.touchEls.buttons).forEach((el) => el?.classList.remove('pressed'));
    }
  }

  private joystickDown(e: PointerEvent): void {
    e.preventDefault();
    e.stopPropagation();
    this.onAnyInteract?.();
    if (this.joystickPointerId !== null) return; // one thumb owns the stick
    this.joystickPointerId = e.pointerId;
    try {
      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    } catch {
      /* synthetic events may not be capturable */
    }
    // Floating stick: the base spawns under the thumb
    this.joystick.active = true;
    this.joystick.baseX = e.clientX;
    this.joystick.baseY = e.clientY;
    this.updateJoystickVector(e.clientX, e.clientY);
    this.lastAimSource = 'touch';
  }

  private joystickMove(e: PointerEvent): void {
    if (e.pointerId !== this.joystickPointerId) return;
    e.preventDefault();
    this.updateJoystickVector(e.clientX, e.clientY);
  }

  private joystickUp(e: PointerEvent): void {
    if (e.pointerId !== this.joystickPointerId) return;
    this.joystickPointerId = null;
    this.joystick.active = false;
    this.joystick.knobDx = 0;
    this.joystick.knobDy = 0;
    this.joystick.x = 0;
    this.joystick.z = 0;
  }

  private updateJoystickVector(cx: number, cy: number): void {
    let dx = cx - this.joystick.baseX;
    let dy = cy - this.joystick.baseY;
    const len = Math.hypot(dx, dy);
    if (len > JOYSTICK_RADIUS) {
      // Drag the base along when the thumb overshoots (keeps the stick responsive on reversals)
      const over = len - JOYSTICK_RADIUS;
      this.joystick.baseX += (dx / len) * over;
      this.joystick.baseY += (dy / len) * over;
      dx = (dx / len) * JOYSTICK_RADIUS;
      dy = (dy / len) * JOYSTICK_RADIUS;
    }
    this.joystick.knobDx = dx;
    this.joystick.knobDy = dy;
    const mag = Math.min(1, Math.hypot(dx, dy) / JOYSTICK_RADIUS);
    if (mag < JOYSTICK_DEADZONE) {
      this.joystick.x = 0;
      this.joystick.z = 0;
      return;
    }
    // Rescale past the dead zone so small deflections still give fine analogue control
    const scaled = (mag - JOYSTICK_DEADZONE) / (1 - JOYSTICK_DEADZONE);
    const n = Math.hypot(dx, dy) || 1;
    this.joystick.x = (dx / n) * scaled;
    this.joystick.z = (dy / n) * scaled; // screen down = toward own baseline (+z)
  }

  private buttonDown(e: PointerEvent, id: TouchButtonId, el: HTMLElement): void {
    e.preventDefault();
    e.stopPropagation();
    this.onAnyInteract?.();
    this.buttonPointers.set(e.pointerId, id);
    try {
      el.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    el.classList.add('pressed');
    this.pressTouchShot(id);
  }

  /** Queue a shot exactly like a click/key would, tagged as a touch press */
  public pressTouchShot(id: TouchButtonId): void {
    const now = this.clock();
    const shotType: QueuedShotCommand['shotType'] =
      id === 'hit' ? 'auto_attack' : id === 'lob' ? 'auto_lob' : id === 'drop' ? 'drop' : 'smash';
    const cmd: QueuedShotCommand = {
      shotType,
      wantsJumpSmash: false,
      timestamp: now,
      timingGrade: null,
      source: 'touch',
    };
    this.onTouchShot?.(cmd, id);
    this.pendingShot = cmd;
  }

  /** Joystick vector for shot aim while in SET mode (zero otherwise) */
  public getTouchAimVector(): { x: number; z: number } {
    if (this.joystickMode !== 'set' || !this.joystick.active) return { x: 0, z: 0 };
    return { x: this.joystick.x, z: this.joystick.z };
  }

  public dispose(): void {
    this.detachTouchControls();
    window.removeEventListener('pointerdown', this.detectTouch, true);
    window.removeEventListener('touchstart', this.detectTouch, true);
    window.removeEventListener('keydown', this.handleKeyDown);
    window.removeEventListener('keyup', this.handleKeyUp);
    this.domElement.removeEventListener('pointermove', this.handlePointerMove);
    this.domElement.removeEventListener('pointerdown', this.handlePointerDown);
    this.domElement.removeEventListener('contextmenu', this.handleContextMenu);
  }

  private handleContextMenu = (e: MouseEvent): void => {
    e.preventDefault();
  };

  private handleKeyDown = (e: KeyboardEvent): void => {
    // Ignore typing in inputs if any
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return;

    const code = e.code;
    this.keys.add(code);
    this.onAnyInteract?.();

    if (
      code === 'Space' ||
      code === 'ArrowUp' ||
      code === 'ArrowDown' ||
      code === 'ArrowLeft' ||
      code === 'ArrowRight' ||
      code === 'Tab'
    ) {
      e.preventDefault();
    }

    if (e.repeat) return;

    const now = this.clock();
    switch (code) {
      case 'KeyJ':
        this.pendingShot = { shotType: 'clear', wantsJumpSmash: false, timestamp: now };
        break;
      case 'KeyK':
        this.pendingShot = { shotType: 'drop', wantsJumpSmash: false, timestamp: now };
        break;
      case 'KeyL':
        this.pendingShot = {
          shotType: 'smash',
          wantsJumpSmash: this.keys.has('Space') || this.keys.has('ShiftLeft'),
          timestamp: now,
        };
        break;
      case 'KeyU':
      case 'KeyI':
        this.pendingShot = { shotType: 'lift', wantsJumpSmash: false, timestamp: now };
        break;
      case 'Space':
      case 'ShiftLeft':
      case 'ShiftRight':
        this.wantsSplitOrDive = true;
        break;
      case 'Tab':
        this.wantsPartnerSwap = true;
        break;
      case 'KeyC':
        this.onToggleCamera?.();
        break;
      case 'KeyV':
        this.onCycleVenue?.();
        break;
      case 'KeyH':
        this.onToggleCinematic?.();
        break;
      case 'KeyF':
        this.onToggleShowcase45?.();
        break;
      case 'KeyP':
        this.onToggleAiVsAi?.();
        break;
      case 'Escape':
        this.onTogglePause?.();
        break;
    }
  };

  private handleKeyUp = (e: KeyboardEvent): void => {
    this.keys.delete(e.code);
  };

  private handlePointerMove = (e: PointerEvent): void => {
    // Finger drags on the court never steer the mouse aim reticle
    if (e.pointerType === 'touch') return;
    this.lastAimSource = 'mouse';
    const rect = this.domElement.getBoundingClientRect();
    this.mouseNdc.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    this.mouseNdc.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;

    this.raycaster.setFromCamera(this.mouseNdc, this.camera);
    if (this.raycaster.ray.intersectPlane(this.courtPlane, this.hitVec)) {
      this.hasPointerMoved = true;
      if (this.frameSign < 0) {
        this.hitVec.x = -this.hitVec.x;
        this.hitVec.z = -this.hitVec.z;
      }
      this.mouseCourtRaw.copy(this.hitVec);

      // Map cursor position onto opponent half (-Z) cleanly for aiming
      const clampedX = THREE.MathUtils.clamp(
        this.hitVec.x,
        -COURT.HALF_DOUBLES_WIDTH + 0.15,
        COURT.HALF_DOUBLES_WIDTH - 0.15
      );
      let clampedZ = this.hitVec.z;
      if (clampedZ > -0.4) {
        // If user points on their own half, mirror depth smoothly to opponent court
        clampedZ = -THREE.MathUtils.clamp(Math.abs(this.hitVec.z), 0.75, COURT.HALF_LENGTH - 0.25);
      } else {
        clampedZ = THREE.MathUtils.clamp(clampedZ, -(COURT.HALF_LENGTH - 0.2), -0.5);
      }
      this.mouseAimWorld.set(clampedX, 0, clampedZ);
    }
  };

  private handlePointerDown = (e: PointerEvent): void => {
    this.onAnyInteract?.();
    if (e.pointerType === 'touch') {
      // A tap on the open court acts like the HIT button (aim stays on the joystick)
      e.preventDefault();
      this.pressTouchShot('hit');
      return;
    }
    this.handlePointerMove(e);
    const now = this.clock();

    if (e.button === 0) {
      // Left Click -> Attack / Clear / Smash (with Space/Shift = Jump Smash!)
      this.pendingShot = {
        shotType: 'auto_attack',
        wantsJumpSmash: this.keys.has('Space') || this.keys.has('ShiftLeft') || this.keys.has('ShiftRight'),
        timestamp: now,
      };
    } else if (e.button === 2) {
      // Right Click -> Soft Touch (Drop / Tight Net Shot)
      this.pendingShot = {
        shotType: 'auto_soft',
        wantsJumpSmash: false,
        timestamp: now,
      };
    } else if (e.button === 1) {
      this.wantsSplitOrDive = true;
    }
  };

  /** Compute desired 2D movement vector on court XZ plane */
  public getMoveVector(): { x: number; z: number } {
    let x = 0;
    let z = 0;
    if (this.keys.has('KeyA') || this.keys.has('ArrowLeft')) x -= 1;
    if (this.keys.has('KeyD') || this.keys.has('ArrowRight')) x += 1;
    if (this.keys.has('KeyW') || this.keys.has('ArrowUp')) z -= 1;
    if (this.keys.has('KeyS') || this.keys.has('ArrowDown')) z += 1;

    const len = Math.hypot(x, z);
    if (len > 0) {
      return { x: x / len, z: z / len };
    }
    // Virtual joystick (analogue, length <= 1) moves the player only in MOVE mode
    if (this.joystickMode === 'move' && this.joystick.active) {
      const jl = Math.hypot(this.joystick.x, this.joystick.z);
      if (jl > 1e-3) {
        const k = jl > 1 ? 1 / jl : 1;
        return { x: this.joystick.x * k, z: this.joystick.z * k };
      }
    }
    return { x: 0, z: 0 };
  }

  /** Consume buffered shot if still fresh (within 0.22s window) */
  public peekFreshShot(): QueuedShotCommand | null {
    if (!this.pendingShot) return null;
    const now = this.clock();
    if (now - this.pendingShot.timestamp > 0.22) {
      this.pendingShot = null;
      return null;
    }
    return this.pendingShot;
  }

  public consumeShot(): void {
    this.pendingShot = null;
  }

  public consumeSplitOrDive(): boolean {
    const v = this.wantsSplitOrDive;
    this.wantsSplitOrDive = false;
    return v;
  }

  public consumePartnerSwap(): boolean {
    const v = this.wantsPartnerSwap;
    this.wantsPartnerSwap = false;
    return v;
  }
}
