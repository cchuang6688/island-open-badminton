import * as THREE from 'three';
import { CameraMode, MatchPhase } from '../types';

/**
 * Upgraded Cinematic Low-Angle Dynamic Broadcast Camera matching the Threads showcase:
 * - Punchier telephoto FOV (37.5°) & lower court-side elevation for vertical jump/smash drama
 * - Frames near player, net battle, umpire + service judge, LED scoreboards, crowd, and foreground yellow coach in golden composition
 * - Smoothly blends between 3/4 diagonal court view and centered broadcast angle mid-rally
 */
export class DynamicCamera {
  public readonly camera: THREE.PerspectiveCamera;
  public mode: CameraMode = 'dynamic';

  private currentPos = new THREE.Vector3(-4.15, 6.35, 10.25);
  private currentLook = new THREE.Vector3(0.22, 0.72, -0.45);
  private shakeTimer = 0;
  private shakeStrength = 0;
  private readonly baseFov = 37.5;
  private fovPulse = 0;

  constructor(aspect: number) {
    this.camera = new THREE.PerspectiveCamera(this.baseFov, aspect, 0.1, 120);
    this.camera.position.copy(this.currentPos);
    this.camera.lookAt(this.currentLook);
  }

  public resize(aspect: number): void {
    this.camera.aspect = aspect;
    this.camera.updateProjectionMatrix();
  }

  public addShake(strength: number, duration = 0.22): void {
    this.shakeStrength = Math.max(this.shakeStrength, strength);
    this.shakeTimer = Math.max(this.shakeTimer, duration);
  }

  /** Subtle punch-in FOV pulse on jump smashes, Black Flash strikes, and diving climaxes */
  public addFovPulse(deltaDeg: number): void {
    this.fovPulse = THREE.MathUtils.clamp(this.fovPulse + deltaDeg, -3.2, 1.8);
  }

  public update(params: {
    dt: number;
    phase: MatchPhase;
    rallyCount: number;
    shuttlePos: THREE.Vector3;
    focusPlayerPos: THREE.Vector3;
    elapsed: number;
    isPortrait45?: boolean;
  }): void {
    const { dt, phase, rallyCount, shuttlePos, focusPlayerPos, elapsed, isPortrait45 } = params;

    // Frame full court + near baseline + umpire + bottom-right yellow-shirt coach inside narrow 4:5 portrait frame!
    const distScale = isPortrait45 ? 1.46 : 1.0;
    const lookXBias = isPortrait45 ? 0.32 : 0.0;
    const lookZBias = isPortrait45 ? 0.72 : 0.0;
    // Gently pull back when the near player retreats behind the near baseline so feet stay cleanly above HUD!
    const baselinePull = phase === 'rally' ? Math.max(0, focusPlayerPos.z - 4.6) * 0.48 : 0;

    const targetPos = new THREE.Vector3();
    const targetLook = new THREE.Vector3();

    if (phase === 'menu') {
      const angle = Math.sin(elapsed * 0.20) * 0.36 - 0.36;
      const dist = 11.4 * distScale;
      targetPos.set(Math.sin(angle) * dist, 6.45 * distScale, Math.cos(angle) * dist);
      targetLook.set(0.15 + lookXBias, 0.75, -0.55 + lookZBias);
    } else if (this.mode === 'broadcast') {
      targetPos.set(
        THREE.MathUtils.clamp(shuttlePos.x * 0.22, -1.1, 1.1),
        (7.25 + baselinePull * 0.22) * distScale,
        (11.75 + baselinePull) * distScale
      );
      targetLook.set(
        THREE.MathUtils.clamp(shuttlePos.x * 0.18, -0.85, 0.85),
        0.78,
        -0.55 + baselinePull * 0.25 + lookZBias * 0.6 + THREE.MathUtils.clamp(shuttlePos.z * 0.08, -0.5, 0.5)
      );
    } else if (this.mode === 'isometric') {
      targetPos.set(
        (-4.85 + THREE.MathUtils.clamp(shuttlePos.x * 0.18, -0.7, 0.7)) * distScale,
        (6.75 + baselinePull * 0.18) * distScale,
        (10.25 + baselinePull * 0.85) * distScale
      );
      targetLook.set(0.26 + lookXBias, 0.62, -0.10 + baselinePull * 0.22 + lookZBias);
    } else {
      // 'dynamic' mode: exact Threads showcase choreography!
      if (phase === 'point_celebration') {
        targetPos.set(-4.85 * distScale, 6.65 * distScale, 9.95 * distScale);
        targetLook.set(0.32 + lookXBias, 0.65, 0.05 + lookZBias);
      } else if (phase === 'serve_ready' || rallyCount < 2) {
        targetPos.set(
          (-4.65 + focusPlayerPos.x * 0.14) * distScale,
          6.65 * distScale,
          10.35 * distScale
        );
        targetLook.set(0.22 + lookXBias, 0.68, -0.18 + lookZBias);
      } else {
        // Smooth pan to centered tournament view mid-rally, swinging diagonal for tight net play!
        const netDrama = Math.abs(shuttlePos.z) < 2.55 ? 0.76 : 0.28;
        const broadcastX = THREE.MathUtils.lerp(
          THREE.MathUtils.clamp(shuttlePos.x * 0.24, -1.3, 1.3),
          -4.75,
          netDrama
        );
        const broadcastY = THREE.MathUtils.lerp(7.45, 6.72, netDrama) + baselinePull * 0.20;
        const broadcastZ = THREE.MathUtils.lerp(11.65, 10.20, netDrama) + baselinePull;

        targetPos.set(broadcastX * distScale, broadcastY * distScale, broadcastZ * distScale);
        targetLook.set(
          THREE.MathUtils.clamp(shuttlePos.x * 0.2, -0.9, 0.9) + netDrama * (0.24 + lookXBias),
          0.68,
          -0.22 + baselinePull * 0.24 + lookZBias * netDrama + THREE.MathUtils.clamp(shuttlePos.z * 0.08, -0.45, 0.55)
        );
      }
    }

    const smooth = 1 - Math.exp(-dt * 3.6);
    this.currentPos.lerp(targetPos, smooth);
    this.currentLook.lerp(targetLook, smooth);

    // Smoothly relax FOV back to base telephoto FOV (+ any active pulse)
    const targetFov = this.baseFov + this.fovPulse;
    if (Math.abs(this.fovPulse) > 0.01) {
      this.fovPulse *= Math.exp(-dt * 7.2);
      if (Math.abs(this.fovPulse) <= 0.01) this.fovPulse = 0;
    }
    if (Math.abs(this.camera.fov - targetFov) > 0.02) {
      this.camera.fov += (targetFov - this.camera.fov) * Math.min(1, dt * 8);
      this.camera.updateProjectionMatrix();
    }

    const finalPos = this.currentPos.clone();
    if (this.shakeTimer > 0) {
      this.shakeTimer = Math.max(0, this.shakeTimer - dt);
      const decay = this.shakeTimer / 0.22;
      const amp = this.shakeStrength * decay;
      finalPos.x += (Math.random() - 0.5) * amp;
      finalPos.y += (Math.random() - 0.5) * amp;
      if (this.shakeTimer === 0) this.shakeStrength = 0;
    }

    this.camera.position.copy(finalPos);
    this.camera.lookAt(this.currentLook);
  }

  /**
   * Dramatic courtside telephoto highlight replay camera (matching Badminton 27's REPLAY mode):
   * - Sweeps smoothly at elevated courtside height (2.65-3.20m, cleanly above perimeter boards)
   * - Always looks slightly downward toward the highlight player & green court (y = 0.85-1.35m)
   *   so the player, court lines, net, and shuttle remain heroically framed!
   */
  public updateReplay(params: {
    dt: number;
    focusPos: THREE.Vector3;
    shuttlePos: THREE.Vector3;
    progress: number;
    sideSign: number;
    isPortrait45?: boolean;
  }): void {
    const { dt, focusPos, shuttlePos, progress, sideSign, isPortrait45 } = params;
    const sweepAngle = (progress - 0.5) * 0.46;
    const radius = isPortrait45 ? 7.4 : 6.4;

    // Anchor target on the highlight player / court center, blending gently toward shuttle XZ (never chasing high lobs into ceiling!)
    const targetLook = new THREE.Vector3(
      THREE.MathUtils.clamp(THREE.MathUtils.lerp(focusPos.x, shuttlePos.x, 0.28), -3.2, 3.2),
      THREE.MathUtils.clamp(THREE.MathUtils.lerp(focusPos.y, Math.min(shuttlePos.y, 1.9), 0.22), 0.82, 1.38),
      THREE.MathUtils.clamp(THREE.MathUtils.lerp(focusPos.z, shuttlePos.z, 0.28), -5.6, 5.6)
    );

    const camX = THREE.MathUtils.clamp(
      targetLook.x + sideSign * Math.cos(sweepAngle) * radius * 0.88,
      -6.2,
      6.2
    );
    const zBackSign = targetLook.z >= 0 ? 1 : -1;
    const camZ = THREE.MathUtils.clamp(
      targetLook.z + zBackSign * (3.6 + Math.sin(sweepAngle) * 1.4),
      -8.8,
      8.8
    );
    const camY = THREE.MathUtils.lerp(2.65, 3.22, Math.sin(progress * Math.PI));

    const targetPos = new THREE.Vector3(camX, camY, camZ);

    const smooth = 1 - Math.exp(-dt * 7.5);
    this.currentPos.lerp(targetPos, smooth);
    this.currentLook.lerp(targetLook, smooth);

    const replayFov = isPortrait45 ? 36 : 32;
    if (Math.abs(this.camera.fov - replayFov) > 0.05) {
      this.camera.fov += (replayFov - this.camera.fov) * Math.min(1, dt * 8);
      this.camera.updateProjectionMatrix();
    }

    this.camera.position.copy(this.currentPos);
    this.camera.lookAt(this.currentLook);
  }
}
