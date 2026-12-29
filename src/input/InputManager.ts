import * as THREE from 'three';
import { ControlMode, ShotType } from '../types';
import { COURT } from '../engine/CourtConstants';

export interface QueuedShotCommand {
  shotType: ShotType | 'auto_attack' | 'auto_soft';
  wantsJumpSmash: boolean;
  timestamp: number;
}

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
  }

  public dispose(): void {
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

    const now = performance.now() * 0.001;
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
    const rect = this.domElement.getBoundingClientRect();
    this.mouseNdc.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    this.mouseNdc.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;

    this.raycaster.setFromCamera(this.mouseNdc, this.camera);
    if (this.raycaster.ray.intersectPlane(this.courtPlane, this.hitVec)) {
      this.hasPointerMoved = true;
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
    this.handlePointerMove(e);
    const now = performance.now() * 0.001;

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
    return { x: 0, z: 0 };
  }

  /** Consume buffered shot if still fresh (within 0.22s window) */
  public peekFreshShot(): QueuedShotCommand | null {
    if (!this.pendingShot) return null;
    const now = performance.now() * 0.001;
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
