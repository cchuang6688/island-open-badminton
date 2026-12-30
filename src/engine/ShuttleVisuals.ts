import * as THREE from 'three';
import { HitQuality, ShotType } from '../types';
import { COURT } from './CourtConstants';
import type { FootDustType } from '../characters/ProceduralCharacter';

interface ShockwaveRing {
  mesh: THREE.Mesh;
  age: number;
  maxAge: number;
  maxScale: number;
}

interface FootDustPuff {
  mesh: THREE.Mesh;
  velX: number;
  velY: number;
  velZ: number;
  age: number;
  maxAge: number;
  baseScale: number;
  endScale: number;
  baseOpacity: number;
}

interface FeatherShard {
  mesh: THREE.Mesh;
  velX: number;
  velY: number;
  velZ: number;
  rotX: number;
  rotY: number;
  rotZ: number;
  age: number;
  maxAge: number;
  isSpark: boolean;
}

/**
 * Manages 3D shuttlecock model, velocity-aligned orientation,
 * tapered motion trail, hit shockwave rings, floor shadow,
 * incoming landing/timing ring, mouse aim reticle, court footwork dust VFX,
 * and Black Flash shuttle-shatter feather burst VFX.
 */
export class ShuttleVisuals {
  public readonly group = new THREE.Group();
  private shuttleGroup = new THREE.Group();
  private floorShadow: THREE.Mesh;
  private trailMesh: THREE.Mesh;
  private trailGeo: THREE.BufferGeometry;
  private readonly maxTrailSegs = 20;

  // Player-side landing & timing ring
  private landingRingGroup = new THREE.Group();
  private landingOuter: THREE.Mesh;
  private landingInner: THREE.Mesh;

  // Opponent-side mouse aim reticle
  private aimReticle: THREE.Group;

  // Hit shockwaves
  private shockwaves: ShockwaveRing[] = [];
  // Court footwork dust/skid puffs
  private footDusts: FootDustPuff[] = [];
  private dustGeo: THREE.CircleGeometry;
  // Black Flash shuttle-shatter feather & spark shards
  private featherShards: FeatherShard[] = [];
  private featherGeo: THREE.PlaneGeometry;
  private sparkGeo: THREE.BoxGeometry;
  private netMeshRef: THREE.Mesh | null = null;
  private netRippleTimer = 0;

  constructor() {
    this.dustGeo = new THREE.CircleGeometry(0.11, 12);
    this.dustGeo.rotateX(-Math.PI / 2);
    this.featherGeo = new THREE.PlaneGeometry(0.026, 0.088);
    this.sparkGeo = new THREE.BoxGeometry(0.018, 0.018, 0.095);
    this.buildShuttleModel();
    this.group.add(this.shuttleGroup);

    // High-contrast soft-edged radial ground contact shadow under shuttle
    const shadowGeo = new THREE.PlaneGeometry(2, 2);
    shadowGeo.rotateX(-Math.PI / 2);
    const shadowTex = this.createShadowDiscTexture();
    this.floorShadow = new THREE.Mesh(
      shadowGeo,
      new THREE.MeshBasicMaterial({
        map: shadowTex,
        transparent: true,
        opacity: 0.68,
        depthWrite: false,
      })
    );
    this.floorShadow.position.y = 0.016;
    this.floorShadow.renderOrder = 2;
    this.group.add(this.floorShadow);

    // Tapered ribbon trail
    this.trailGeo = new THREE.BufferGeometry();
    const positions = new Float32Array(this.maxTrailSegs * 2 * 3);
    const colors = new Float32Array(this.maxTrailSegs * 2 * 3);
    const indices: number[] = [];
    for (let i = 0; i < this.maxTrailSegs - 1; i++) {
      const a = i * 2;
      const b = a + 1;
      const c = a + 2;
      const d = a + 3;
      indices.push(a, b, c, b, d, c);
    }
    this.trailGeo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    this.trailGeo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    this.trailGeo.setIndex(indices);
    const trailMat = new THREE.MeshBasicMaterial({
      vertexColors: true,
      transparent: true,
      opacity: 0.72,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    this.trailMesh = new THREE.Mesh(this.trailGeo, trailMat);
    this.trailMesh.frustumCulled = false;
    this.group.add(this.trailMesh);

    // Landing prediction + timing contraction ring
    const outerGeo = new THREE.RingGeometry(0.32, 0.38, 32);
    outerGeo.rotateX(-Math.PI / 2);
    this.landingOuter = new THREE.Mesh(
      outerGeo,
      new THREE.MeshBasicMaterial({
        color: 0xfef08a,
        transparent: true,
        opacity: 0.72,
        side: THREE.DoubleSide,
        depthWrite: false,
      })
    );
    const innerGeo = new THREE.RingGeometry(0.08, 0.14, 32);
    innerGeo.rotateX(-Math.PI / 2);
    this.landingInner = new THREE.Mesh(
      innerGeo,
      new THREE.MeshBasicMaterial({
        color: 0xffffff,
        transparent: true,
        opacity: 0.85,
        side: THREE.DoubleSide,
        depthWrite: false,
      })
    );
    this.landingRingGroup.add(this.landingOuter, this.landingInner);
    this.landingRingGroup.position.y = 0.018;
    this.landingRingGroup.visible = false;
    this.group.add(this.landingRingGroup);

    // Mouse aim reticle on opponent's half
    this.aimReticle = new THREE.Group();
    const aimRingGeo = new THREE.RingGeometry(0.24, 0.30, 28);
    aimRingGeo.rotateX(-Math.PI / 2);
    const aimRing = new THREE.Mesh(
      aimRingGeo,
      new THREE.MeshBasicMaterial({
        color: 0x38bdf8,
        transparent: true,
        opacity: 0.65,
        side: THREE.DoubleSide,
        depthWrite: false,
      })
    );
    const dotGeo = new THREE.CircleGeometry(0.06, 16);
    dotGeo.rotateX(-Math.PI / 2);
    const aimDot = new THREE.Mesh(
      dotGeo,
      new THREE.MeshBasicMaterial({
        color: 0xe0f2fe,
        transparent: true,
        opacity: 0.85,
        depthWrite: false,
      })
    );
    this.aimReticle.add(aimRing, aimDot);
    this.aimReticle.position.y = 0.018;
    this.aimReticle.visible = false;
    this.group.add(this.aimReticle);
  }

  private buildShuttleModel(): void {
    // Sleek video-accurate shuttlecock proportions (~0.56x of oversized arcade mesh, crisp bright white!)
    // Cork nose faces +Z in local space
    const cork = new THREE.Mesh(
      new THREE.SphereGeometry(0.024, 12, 10),
      new THREE.MeshStandardMaterial({ color: 0xffffff, emissive: 0x475569, roughness: 0.4 })
    );
    cork.position.z = 0.024;
    this.shuttleGroup.add(cork);

    // Subtle red accent band around cork base
    const band = new THREE.Mesh(
      new THREE.CylinderGeometry(0.023, 0.026, 0.011, 12),
      new THREE.MeshBasicMaterial({ color: 0xe11d48 })
    );
    band.rotation.x = Math.PI / 2;
    band.position.z = 0.009;
    this.shuttleGroup.add(band);

    // Flared crisp white feather skirt extending backward (-Z)
    const skirt = new THREE.Mesh(
      new THREE.ConeGeometry(0.050, 0.084, 14, 1, true),
      new THREE.MeshStandardMaterial({
        color: 0xffffff,
        emissive: 0x64748b,
        roughness: 0.35,
        side: THREE.DoubleSide,
      })
    );
    skirt.rotation.x = Math.PI / 2;
    skirt.position.z = -0.032;
    this.shuttleGroup.add(skirt);
  }

  private createShadowDiscTexture(): THREE.CanvasTexture {
    const size = 128;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d')!;
    const half = size * 0.5;
    const grad = ctx.createRadialGradient(half, half, 0, half, half, half);
    grad.addColorStop(0.0, 'rgba(0, 0, 0, 1.0)');
    grad.addColorStop(0.38, 'rgba(0, 0, 0, 0.88)');
    grad.addColorStop(0.68, 'rgba(0, 0, 0, 0.34)');
    grad.addColorStop(1.0, 'rgba(0, 0, 0, 0.0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, size, size);
    const tex = new THREE.CanvasTexture(canvas);
    tex.needsUpdate = true;
    return tex;
  }

  public bindNetMesh(mesh: THREE.Mesh | null): void {
    this.netMeshRef = mesh;
  }

  public triggerNetRipple(): void {
    this.netRippleTimer = 0.45;
  }

  /** Spawn crisp expanding translucent contact-plane ring aligned with the racket face normal! */
  public spawnHitShockwave(
    origin: THREE.Vector3,
    velocity: THREE.Vector3,
    shotType: ShotType,
    quality: HitQuality,
    isUnderhand = false,
    faceNormal?: THREE.Vector3,
    isBlackFlash = false
  ): void {
    const dir = (faceNormal ? faceNormal.clone() : velocity.clone()).normalize();
    const spawnRing = (color: number, innerR: number, outerR: number, maxAge: number, maxScale: number) => {
      const ringGeo = new THREE.RingGeometry(innerR, outerR, 28);
      const ringMat = new THREE.MeshBasicMaterial({
        color,
        transparent: true,
        opacity: 0.92,
        side: THREE.DoubleSide,
        depthWrite: false,
      });
      const mesh = new THREE.Mesh(ringGeo, ringMat);
      mesh.position.copy(origin);
      if (dir.lengthSq() > 0.01) {
        mesh.lookAt(origin.clone().add(dir));
      }
      this.group.add(mesh);
      this.shockwaves.push({ mesh, age: 0, maxAge, maxScale });
    };

    if (isBlackFlash) {
      // Signature rare "Black Flash" dual crimson + obsidian impact rings!
      spawnRing(0xe11d48, 0.16, 0.25, 0.42, 5.4);
      spawnRing(0x09090b, 0.09, 0.16, 0.34, 4.1);
      return;
    }

    // Crisp translucent white shockwave matching the Threads showcase aesthetic!
    const color =
      shotType === 'smash' && quality === 'perfect'
        ? 0xfef9c3
        : isUnderhand
          ? 0xf8fafc
          : 0xffffff;
    spawnRing(
      color,
      0.14,
      0.20,
      shotType === 'smash' ? 0.34 : 0.26,
      shotType === 'smash' ? 4.4 : shotType === 'net' ? 2.1 : 3.1
    );
  }

  /** Subtle expanding floor ring under the player's shoes on a rhythmic split-step beat */
  public spawnSplitPulse(x: number, z: number, perfect = false): void {
    const ringGeo = new THREE.RingGeometry(0.18, 0.23, 24);
    ringGeo.rotateX(-Math.PI / 2);
    const ringMat = new THREE.MeshBasicMaterial({
      color: perfect ? 0x4ade80 : 0xffffff,
      transparent: true,
      opacity: perfect ? 0.72 : 0.35,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const mesh = new THREE.Mesh(ringGeo, ringMat);
    mesh.position.set(x, 0.018, z);
    this.group.add(mesh);
    this.shockwaves.push({
      mesh,
      age: 0,
      maxAge: perfect ? 0.32 : 0.22,
      maxScale: perfect ? 3.2 : 2.1,
    });
  }

  /** Dramatic Black Flash shuttle-shatter burst: fluttering white feather shards + crimson/obsidian sparks + ground rings! */
  public spawnBlackFlashShatter(x: number, z: number): void {
    // 1. Dual crimson & obsidian ground shockwave rings
    const addGroundRing = (color: number, innerR: number, outerR: number, maxAge: number, maxScale: number) => {
      const geo = new THREE.RingGeometry(innerR, outerR, 32);
      geo.rotateX(-Math.PI / 2);
      const mat = new THREE.MeshBasicMaterial({
        color,
        transparent: true,
        opacity: 0.95,
        side: THREE.DoubleSide,
        depthWrite: false,
      });
      const ring = new THREE.Mesh(geo, mat);
      ring.position.set(x, 0.022, z);
      this.group.add(ring);
      this.shockwaves.push({ mesh: ring, age: 0, maxAge, maxScale });
    };
    addGroundRing(0xe11d48, 0.14, 0.24, 0.48, 6.2);
    addGroundRing(0x09090b, 0.08, 0.16, 0.38, 4.4);

    // 2. 16 fluttering white feather blades bursting outward and drifting onto the green court
    for (let i = 0; i < 16; i++) {
      const mat = new THREE.MeshBasicMaterial({
        color: i % 5 === 0 ? 0xfef2f2 : 0xffffff,
        transparent: true,
        opacity: 0.95,
        side: THREE.DoubleSide,
        depthWrite: false,
      });
      const mesh = new THREE.Mesh(this.featherGeo, mat);
      mesh.position.set(
        x + (Math.random() - 0.5) * 0.08,
        0.05 + Math.random() * 0.06,
        z + (Math.random() - 0.5) * 0.08
      );
      mesh.rotation.set(Math.random() * Math.PI, Math.random() * Math.PI, Math.random() * Math.PI);
      this.group.add(mesh);

      const angle = (i / 16) * Math.PI * 2 + (Math.random() - 0.5) * 0.45;
      const speed = 1.6 + Math.random() * 2.6;
      this.featherShards.push({
        mesh,
        velX: Math.cos(angle) * speed,
        velY: 1.8 + Math.random() * 2.4,
        velZ: Math.sin(angle) * speed,
        rotX: (Math.random() - 0.5) * 14,
        rotY: (Math.random() - 0.5) * 14,
        rotZ: (Math.random() - 0.5) * 14,
        age: 0,
        maxAge: 1.15 + Math.random() * 0.45,
        isSpark: false,
      });
    }

    // 3. 8 high-speed crimson/obsidian Black Flash spark streaks
    for (let i = 0; i < 8; i++) {
      const mat = new THREE.MeshBasicMaterial({
        color: i % 2 === 0 ? 0xe11d48 : 0x09090b,
        transparent: true,
        opacity: 0.96,
        depthWrite: false,
      });
      const mesh = new THREE.Mesh(this.sparkGeo, mat);
      mesh.position.set(x, 0.06, z);
      const angle = (i / 8) * Math.PI * 2 + (Math.random() - 0.5) * 0.35;
      const speed = 3.8 + Math.random() * 3.2;
      mesh.rotation.y = Math.atan2(Math.cos(angle), Math.sin(angle));
      this.group.add(mesh);

      this.featherShards.push({
        mesh,
        velX: Math.cos(angle) * speed,
        velY: 1.4 + Math.random() * 2.2,
        velZ: Math.sin(angle) * speed,
        rotX: (Math.random() - 0.5) * 8,
        rotY: (Math.random() - 0.5) * 8,
        rotZ: (Math.random() - 0.5) * 8,
        age: 0,
        maxAge: 0.38 + Math.random() * 0.16,
        isSpark: true,
      });
    }
  }

  /** Spawn crisp cel-shaded court dust/skid puffs for footsteps, hard braking, lunges, and jump smashes */
  public spawnFootDust(
    x: number,
    z: number,
    type: FootDustType,
    velX = 0,
    velZ = 0
  ): void {
    if (type === 'none') return;

    // Cap particle count to keep frame times crisp in doubles rallies
    const maxPuffs = 48;
    while (this.footDusts.length >= maxPuffs) {
      const oldest = this.footDusts.shift();
      if (oldest) {
        this.group.remove(oldest.mesh);
        (oldest.mesh.material as THREE.Material).dispose();
      }
    }

    const count =
      type === 'lunge' ? 4 : type === 'brake' ? 3 : type === 'jump' ? 4 : 1;
    const baseOpacity =
      type === 'lunge' ? 0.52 : type === 'brake' ? 0.46 : type === 'jump' ? 0.48 : 0.22;
    const maxAge =
      type === 'lunge' ? 0.44 : type === 'brake' ? 0.38 : type === 'jump' ? 0.36 : 0.22;
    const colorHex =
      type === 'lunge' || type === 'brake' ? 0xf1f5f9 : type === 'jump' ? 0xe2e8f0 : 0xffffff;

    const speed = Math.hypot(velX, velZ);
    const dirX = speed > 0.2 ? velX / speed : 0;
    const dirZ = speed > 0.2 ? velZ / speed : 0;

    for (let i = 0; i < count; i++) {
      const mat = new THREE.MeshBasicMaterial({
        color: colorHex,
        transparent: true,
        opacity: baseOpacity,
        side: THREE.DoubleSide,
        depthWrite: false,
      });
      const mesh = new THREE.Mesh(this.dustGeo, mat);

      const angle = (i / count) * Math.PI * 2 + (Math.random() - 0.5) * 0.7;
      const spreadR = type === 'step' ? 0.08 : type === 'jump' ? 0.20 : 0.16;
      const ox = Math.cos(angle) * spreadR;
      const oz = Math.sin(angle) * spreadR;
      mesh.position.set(x + ox, 0.026 + Math.random() * 0.014, z + oz);

      let pvx = Math.cos(angle) * (type === 'jump' ? 1.15 : 0.55);
      let pvz = Math.sin(angle) * (type === 'jump' ? 1.15 : 0.55);
      if (type === 'brake' || type === 'lunge') {
        // Spray slightly along the skid inertia direction
        pvx += dirX * (0.75 + Math.random() * 0.65);
        pvz += dirZ * (0.75 + Math.random() * 0.65);
      }

      const baseScale =
        type === 'step'
          ? 0.55 + Math.random() * 0.25
          : (0.75 + Math.random() * 0.4) * (type === 'lunge' ? 1.18 : 1.0);
      const endScale = baseScale * (type === 'step' ? 1.75 : 2.65);
      mesh.scale.setScalar(baseScale);
      this.group.add(mesh);

      this.footDusts.push({
        mesh,
        velX: pvx,
        velY: type === 'step' ? 0.14 : 0.32 + Math.random() * 0.22,
        velZ: pvz,
        age: 0,
        maxAge: maxAge * (0.85 + Math.random() * 0.3),
        baseScale,
        endScale,
        baseOpacity,
      });
    }
  }

  public update(params: {
    dt: number;
    pos: THREE.Vector3;
    vel: THREE.Vector3;
    trail: THREE.Vector3[];
    active: boolean;
    isTumbling?: boolean;
    lastShotType: ShotType;
    showLandingRing: boolean;
    landX: number;
    landZ: number;
    timeToLand: number;
    showAimReticle: boolean;
    aimX: number;
    aimZ: number;
    cameraPos: THREE.Vector3;
  }): void {
    const { dt, pos, vel, trail, active, isTumbling, lastShotType, cameraPos } = params;

    // Position & orient shuttle along flight velocity (with tumble wobble on underhand net spins!)
    this.shuttleGroup.position.copy(pos);
    if (active && vel.lengthSq() > 0.25) {
      const lookTarget = pos.clone().add(vel);
      this.shuttleGroup.lookAt(lookTarget);
      if (isTumbling) {
        const wobble = performance.now() * 0.022;
        this.shuttleGroup.rotateX(Math.sin(wobble) * 0.55);
        this.shuttleGroup.rotateZ(wobble);
      }
    } else {
      this.shuttleGroup.rotation.set(Math.PI * 0.5, 0, 0);
    }

    // Dynamic ground contact shadow: tight & dark near court floor, wider & softer high in the air
    this.floorShadow.visible = active || pos.y > 0.01;
    const h = Math.max(0, pos.y);
    const lowT = THREE.MathUtils.clamp(h / 1.2, 0, 1);
    const highT = THREE.MathUtils.clamp((h - 1.2) / 4.6, 0, 1);
    const shadowRadius =
      h < 1.2
        ? THREE.MathUtils.lerp(0.125, 0.155, lowT)
        : THREE.MathUtils.lerp(0.155, 0.34, highT);
    const shadowOpacity =
      h < 1.2
        ? THREE.MathUtils.lerp(0.74, 0.64, lowT)
        : THREE.MathUtils.lerp(0.64, 0.22, highT);
    this.floorShadow.position.set(pos.x, 0.016, pos.z);
    this.floorShadow.scale.setScalar(shadowRadius);
    (this.floorShadow.material as THREE.MeshBasicMaterial).opacity = shadowOpacity;

    // Update tapered white motion trail
    const posAttr = this.trailGeo.getAttribute('position') as THREE.BufferAttribute;
    const colAttr = this.trailGeo.getAttribute('color') as THREE.BufferAttribute;
    const count = Math.min(this.maxTrailSegs, trail.length);

    if (active && count >= 2) {
      this.trailMesh.visible = true;
      const baseWidth = lastShotType === 'smash' ? 0.068 : lastShotType === 'drive' ? 0.048 : 0.036;
      const isSmash = lastShotType === 'smash';

      for (let i = 0; i < this.maxTrailSegs; i++) {
        const idx = Math.min(count - 1, Math.floor((i / (this.maxTrailSegs - 1)) * (count - 1)));
        const pt = trail[idx];
        const nextPt = trail[Math.min(count - 1, idx + 1)];
        const prevPt = trail[Math.max(0, idx - 1)];

        const tangent = new THREE.Vector3().subVectors(nextPt, prevPt).normalize();
        const toCam = new THREE.Vector3().subVectors(cameraPos, pt).normalize();
        const side = new THREE.Vector3().crossVectors(tangent, toCam).normalize();
        if (side.lengthSq() < 0.001) side.set(1, 0, 0);

        const t = i / (this.maxTrailSegs - 1); // 0 = tail, 1 = shuttle
        const halfW = baseWidth * t * t;

        const vIdx = i * 2;
        posAttr.setXYZ(vIdx, pt.x - side.x * halfW, pt.y - side.y * halfW, pt.z - side.z * halfW);
        posAttr.setXYZ(
          vIdx + 1,
          pt.x + side.x * halfW,
          pt.y + side.y * halfW,
          pt.z + side.z * halfW
        );

        const brightness = 0.25 + 0.75 * t;
        const r = brightness;
        const g = isSmash ? brightness * 0.96 : brightness;
        const b = isSmash ? brightness * 0.78 : brightness;
        colAttr.setXYZ(vIdx, r, g, b);
        colAttr.setXYZ(vIdx + 1, r, g, b);
      }
      posAttr.needsUpdate = true;
      colAttr.needsUpdate = true;
    } else {
      this.trailMesh.visible = false;
    }

    // Landing prediction ring + contraction timing feedback
    this.landingRingGroup.visible = params.showLandingRing;
    if (params.showLandingRing) {
      this.landingRingGroup.position.set(params.landX, 0.018, params.landZ);
      const norm = THREE.MathUtils.clamp(params.timeToLand / 1.15, 0.15, 1.35);
      this.landingOuter.scale.setScalar(norm);
      const sweet = params.timeToLand < 0.35;
      (this.landingOuter.material as THREE.MeshBasicMaterial).color.setHex(
        sweet ? 0x4ade80 : 0xfef08a
      );
    }

    // Aim reticle on opponent half
    this.aimReticle.visible = params.showAimReticle;
    if (params.showAimReticle) {
      this.aimReticle.position.set(
        THREE.MathUtils.clamp(params.aimX, -COURT.HALF_DOUBLES_WIDTH, COURT.HALF_DOUBLES_WIDTH),
        0.018,
        THREE.MathUtils.clamp(params.aimZ, -COURT.HALF_LENGTH, -0.35)
      );
    }

    // Update hit shockwave rings
    for (let i = this.shockwaves.length - 1; i >= 0; i--) {
      const sw = this.shockwaves[i];
      sw.age += dt;
      const frac = sw.age / sw.maxAge;
      if (frac >= 1) {
        this.group.remove(sw.mesh);
        sw.mesh.geometry.dispose();
        (sw.mesh.material as THREE.Material).dispose();
        this.shockwaves.splice(i, 1);
      } else {
        const eased = 1 - Math.pow(1 - frac, 3);
        sw.mesh.scale.setScalar(0.6 + eased * sw.maxScale);
        (sw.mesh.material as THREE.MeshBasicMaterial).opacity = (1 - frac) * 0.88;
      }
    }

    // Update court footwork dust/skid puffs
    for (let i = this.footDusts.length - 1; i >= 0; i--) {
      const d = this.footDusts[i];
      d.age += dt;
      const frac = d.age / d.maxAge;
      if (frac >= 1) {
        this.group.remove(d.mesh);
        (d.mesh.material as THREE.Material).dispose();
        this.footDusts.splice(i, 1);
      } else {
        const damp = Math.exp(-5.5 * dt);
        d.velX *= damp;
        d.velZ *= damp;
        d.mesh.position.x += d.velX * dt;
        d.mesh.position.y += d.velY * dt * (1 - frac * 0.65);
        d.mesh.position.z += d.velZ * dt;
        const eased = 1 - Math.pow(1 - frac, 2.2);
        const s = THREE.MathUtils.lerp(d.baseScale, d.endScale, eased);
        d.mesh.scale.setScalar(s);
        (d.mesh.material as THREE.MeshBasicMaterial).opacity = d.baseOpacity * (1 - frac) * (1 - frac);
      }
    }

    // Update Black Flash shattered feather shards & sparks (high air drag flutter down to mat!)
    for (let i = this.featherShards.length - 1; i >= 0; i--) {
      const f = this.featherShards[i];
      f.age += dt;
      const frac = f.age / f.maxAge;
      if (frac >= 1) {
        this.group.remove(f.mesh);
        (f.mesh.material as THREE.Material).dispose();
        this.featherShards.splice(i, 1);
      } else {
        const drag = Math.exp((f.isSpark ? -5.0 : -3.4) * dt);
        f.velX *= drag;
        f.velZ *= drag;
        f.velY = (f.velY - (f.isSpark ? 9.8 : 4.6) * dt) * (f.isSpark ? 1 : Math.exp(-2.0 * dt));
        f.mesh.position.x += f.velX * dt;
        f.mesh.position.y = Math.max(0.015, f.mesh.position.y + f.velY * dt);
        f.mesh.position.z += f.velZ * dt;
        if (f.mesh.position.y <= 0.016) {
          f.velX *= 0.82;
          f.velZ *= 0.82;
          f.velY = 0;
        } else {
          f.mesh.rotation.x += f.rotX * dt;
          f.mesh.rotation.y += f.rotY * dt;
          f.mesh.rotation.z += f.rotZ * dt;
        }
        (f.mesh.material as THREE.MeshBasicMaterial).opacity =
          frac < 0.65 ? 0.95 : 0.95 * (1 - (frac - 0.65) / 0.35);
      }
    }

    // Net ripple vibration when net-cord is touched
    if (this.netMeshRef && this.netRippleTimer > 0) {
      this.netRippleTimer = Math.max(0, this.netRippleTimer - dt);
      const amp = (this.netRippleTimer / 0.45) * 0.032;
      this.netMeshRef.position.z = Math.sin(this.netRippleTimer * 52) * amp;
      if (this.netRippleTimer === 0) {
        this.netMeshRef.position.z = 0;
      }
    }
  }
}
