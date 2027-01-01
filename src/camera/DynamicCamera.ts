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
  /** Video-match mode (?videomatch): when true, update()/updateReplay() leave the camera untouched so an
   *  external owner can pose it (fov, aspect, view offset). Off by default; normal play never sets it. */
  public frozen = false;
  /**
   * Online play Phase 1: +1 = classic view from behind the near baseline, -1 = the same framing from behind
   * the far baseline (the whole shot is rotated 180 degrees about the court centre).
   */
  public sideSign: 1 | -1 = 1;
  private mirrorShuttle = new THREE.Vector3();
  private mirrorFocus = new THREE.Vector3();

  private currentPos = new THREE.Vector3(-4.45, 7.15, 11.65);
  private currentLook = new THREE.Vector3(0.18, 0.85, -0.35);
  private shakeTimer = 0;
  private shakeStrength = 0;
  private readonly baseFov = 47;
  private fovPulse = 0;

  constructor(aspect: number) {
    this.camera = new THREE.PerspectiveCamera(this.baseFov, aspect, 0.1, 120);
    this.camera.position.copy(this.currentPos);
    this.camera.lookAt(this.currentLook);
  }

  public resize(aspect: number): void {
    if (this.frozen) return;
    this.camera.aspect = aspect;
    this.camera.updateProjectionMatrix();
  }

  public addShake(strength: number, duration = 0.22): void {
    this.shakeStrength = Math.max(this.shakeStrength, strength);
    this.shakeTimer = Math.max(this.shakeTimer, duration);
  }

  /** Subtle punch-in FOV pulse on jump smashes, Black Flash strikes, and diving climaxes */
  public addFovPulse(deltaDeg: number): void {
    this.fovPulse = THREE.MathUtils.clamp(this.fovPulse + deltaDeg, -2.6, 1.8);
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
    if (this.frozen) return;
    const { dt, phase, rallyCount, elapsed, isPortrait45 } = params;
    const side = phase === 'menu' ? 1 : this.sideSign;
    // Compute the framing in the local player's frame, then rotate it back to world space
    const shuttlePos =
      side < 0 ? this.mirrorShuttle.set(-params.shuttlePos.x, params.shuttlePos.y, -params.shuttlePos.z) : params.shuttlePos;
    const focusPlayerPos =
      side < 0
        ? this.mirrorFocus.set(-params.focusPlayerPos.x, params.focusPlayerPos.y, -params.focusPlayerPos.z)
        : params.focusPlayerPos;

    // Frame full court + near baseline + sidelines + overhead apex comfortably
    const distScale = isPortrait45 ? 1.38 : 1.0;
    const lookXBias = isPortrait45 ? 0.28 : 0.0;
    const lookZBias = isPortrait45 ? 0.65 : 0.0;
    // Pull back smoothly when near player retreats toward/behind the near baseline so feet & swings never clip!
    const baselinePull = phase === 'rally' ? Math.max(0, focusPlayerPos.z - 4.0) * 0.62 : 0;
    // Gently track high clears / jump-smash apexes so high contact points never leave the top of the screen
    const highShuttleLift =
      phase === 'rally' ? THREE.MathUtils.clamp((shuttlePos.y - 2.4) * 0.16, 0, 0.55) : 0;

    const targetPos = new THREE.Vector3();
    const targetLook = new THREE.Vector3();

    if (phase === 'menu') {
      const angle = Math.sin(elapsed * 0.20) * 0.36 - 0.36;
      const dist = 12.2 * distScale;
      targetPos.set(Math.sin(angle) * dist, 7.1 * distScale, Math.cos(angle) * dist);
      targetLook.set(0.15 + lookXBias, 0.85, -0.45 + lookZBias);
    } else if (this.mode === 'broadcast') {
      targetPos.set(
        THREE.MathUtils.clamp(shuttlePos.x * 0.24, -1.25, 1.25),
        (7.85 + baselinePull * 0.22) * distScale,
        (12.75 + baselinePull) * distScale
      );
      targetLook.set(
        THREE.MathUtils.clamp(shuttlePos.x * 0.20, -0.95, 0.95),
        0.88 + highShuttleLift,
        -0.42 + baselinePull * 0.24 + lookZBias * 0.6 + THREE.MathUtils.clamp(shuttlePos.z * 0.08, -0.5, 0.55)
      );
    } else if (this.mode === 'isometric') {
      targetPos.set(
        (-5.15 + THREE.MathUtils.clamp(shuttlePos.x * 0.20, -0.8, 0.8)) * distScale,
        (7.35 + baselinePull * 0.18) * distScale,
        (11.45 + baselinePull * 0.85) * distScale
      );
      targetLook.set(0.24 + lookXBias, 0.78 + highShuttleLift, -0.05 + baselinePull * 0.22 + lookZBias);
    } else {
      // 'dynamic' mode: wide tournament coverage that keeps both baselines, sidelines & high smashes in frame!
      if (phase === 'point_celebration') {
        targetPos.set(-4.95 * distScale, 7.25 * distScale, 11.25 * distScale);
        targetLook.set(0.28 + lookXBias, 0.78, 0.05 + lookZBias);
      } else if (phase === 'serve_ready' || rallyCount < 2) {
        targetPos.set(
          (-4.65 + focusPlayerPos.x * 0.14) * distScale,
          7.35 * distScale,
          11.65 * distScale
        );
        targetLook.set(0.20 + lookXBias, 0.82, -0.12 + lookZBias);
      } else {
        // Smooth pan to centered tournament view mid-rally, swinging diagonal for tight net play!
        const netDrama = Math.abs(shuttlePos.z) < 2.55 ? 0.68 : 0.24;
        const broadcastX = THREE.MathUtils.lerp(
          THREE.MathUtils.clamp(shuttlePos.x * 0.25, -1.35, 1.35),
          -4.65,
          netDrama
        );
        const broadcastY = THREE.MathUtils.lerp(7.95, 7.25, netDrama) + baselinePull * 0.22;
        const broadcastZ = THREE.MathUtils.lerp(12.65, 11.45, netDrama) + baselinePull;

        targetPos.set(broadcastX * distScale, broadcastY * distScale, broadcastZ * distScale);
        targetLook.set(
          THREE.MathUtils.clamp(shuttlePos.x * 0.22, -1.0, 1.0) + netDrama * (0.20 + lookXBias),
          0.84 + highShuttleLift,
          -0.16 + baselinePull * 0.24 + lookZBias * netDrama + THREE.MathUtils.clamp(shuttlePos.z * 0.09, -0.45, 0.60)
        );
      }
    }

    if (side < 0) {
      targetPos.set(-targetPos.x, targetPos.y, -targetPos.z);
      targetLook.set(-targetLook.x, targetLook.y, -targetLook.z);
    }
    const smooth = 1 - Math.exp(-dt * 3.8);
    this.currentPos.lerp(targetPos, smooth);
    this.currentLook.lerp(targetLook, smooth);

    // Widen FOV slightly on high clears/lobs and on narrower-than-16:9 viewports so sidelines & apex shots never clip
    const narrowBoost = THREE.MathUtils.clamp((1.55 - this.camera.aspect) * 9.5, 0, 9.0);
    const highShotFovBoost =
      phase === 'rally' ? THREE.MathUtils.clamp((shuttlePos.y - 2.6) * 1.6, 0, 4.5) : 0;
    const targetFov = this.baseFov + narrowBoost + highShotFovBoost + this.fovPulse;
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
   * - Sweeps smoothly at courtside height (1.95-2.45m, cleanly above 0.9m perimeter LED boards)
   * - Wider 42° FOV and 6.3m orbit so both the hero player's full jump/dive reach AND the shuttle stay cleanly in frame!
   */
  public updateReplay(params: {
    dt: number;
    focusPos: THREE.Vector3;
    shuttlePos: THREE.Vector3;
    progress: number;
    sideSign: number;
    isPortrait45?: boolean;
  }): void {
    if (this.frozen) return;
    const { dt, focusPos, progress, sideSign, isPortrait45 } = params;
    const sweepAngle = (progress - 0.5) * 0.44;
    const radius = isPortrait45 ? 7.4 : 6.3;

    // Anchor directly on focusPos (already 76% hero + 24% clamped shuttle) with generous Y range for jump smashes
    const targetLook = new THREE.Vector3(
      THREE.MathUtils.clamp(focusPos.x, -3.2, 3.2),
      THREE.MathUtils.clamp(focusPos.y, 0.72, 1.62),
      THREE.MathUtils.clamp(focusPos.z, -5.8, 5.8)
    );

    const camX = THREE.MathUtils.clamp(
      targetLook.x + sideSign * Math.cos(sweepAngle) * radius * 0.84,
      -6.6,
      6.6
    );
    // Position on the opposite/diagonal Z side of the hero so we see their front and the LED boards behind them
    const zOppositeSign = targetLook.z >= 0 ? -1 : 1;
    const zOffset = zOppositeSign * (radius * 0.56 + Math.sin(sweepAngle) * 1.15);
    const camZ = THREE.MathUtils.clamp(targetLook.z + zOffset, -8.8, 8.8);
    const camY = THREE.MathUtils.lerp(1.95, 2.45, Math.sin(progress * Math.PI));

    const targetPos = new THREE.Vector3(camX, camY, camZ);

    const smooth = 1 - Math.exp(-dt * 7.5);
    this.currentPos.lerp(targetPos, smooth);
    this.currentLook.lerp(targetLook, smooth);

    const narrowBoost = THREE.MathUtils.clamp((1.55 - this.camera.aspect) * 7.0, 0, 7.0);
    const replayFov = (isPortrait45 ? 46 : 42) + narrowBoost;
    if (Math.abs(this.camera.fov - replayFov) > 0.05) {
      this.camera.fov += (replayFov - this.camera.fov) * Math.min(1, dt * 8);
      this.camera.updateProjectionMatrix();
    }

    this.camera.position.copy(this.currentPos);
    this.camera.lookAt(this.currentLook);
  }
}
