import * as THREE from 'three';
import { VenueId } from '../types';
import { COURT, getNetHeightAtX } from '../engine/CourtConstants';
import { AdBoardRing, BoardPlacement, boardRow } from './AdBoards';

export interface VenueMetadata {
  id: VenueId;
  name: string;
  subtitle: string;
  accentHex: string;
}

export const VENUES: VenueMetadata[] = [
  {
    id: 'japan-open',
    name: '日系公開賽・島嶼主館',
    subtitle: 'ISLAND OPEN CENTRE COURT',
    accentHex: '#2d9478',
  },
  {
    id: 'finals-night',
    name: '決賽之夜・聚光燈主場',
    subtitle: 'FINALS NIGHT SPOTLIGHT',
    accentHex: '#e11d48',
  },
  {
    id: 'school-gym',
    name: '日系學園體育館',
    subtitle: 'SUNSET HIGH SCHOOL GYM',
    accentHex: '#d97706',
  },
  {
    id: 'sakura-seaside',
    name: '櫻花海風露天球場',
    subtitle: 'SAKURA SEASIDE COURT',
    accentHex: '#ec4899',
  },
];

interface CoachRig {
  leftArm: THREE.Group;
  rightArm: THREE.Group;
  head: THREE.Group;
}

interface SpectatorEntry {
  basePos: THREE.Vector3;
  yaw: number;
  leanPitch: number;
  leanRoll: number;
  scale: number;
  phase: number;
  jumpBoost: number;
}

interface SakuraPetal {
  mesh: THREE.Mesh;
  vx: number;
  vy: number;
  vz: number;
  rotSpeed: number;
}

/**
 * Upgraded VenueManager closely matching the Threads showcase composition & atmosphere:
 * - Intimate tournament perimeter proportions, matte micro-grain court & apron textures
 * - Subdivided ultra-fine translucent badminton net with natural sag & localized vertex wave ripple
 * - Detailed Umpire + Service Judge (發球審) + Line Judges on proper chairs + Yellow-Shirt Coach
 * - Dense, varied, seated low-poly spectator crowd with diverse hairstyles, skin tones, and outfits
 * - Soft atmospheric arena depth fog & stadium lighting
 */
export class VenueManager {
  public readonly root = new THREE.Group();
  public netMesh: THREE.Mesh | null = null;
  public netTapeMesh: THREE.Mesh | null = null;
  public currentVenue: VenueId = 'japan-open';

  private scene: THREE.Scene;
  private lightGroup = new THREE.Group();
  private venueGroup = new THREE.Group();

  // Dynamic reactive elements
  private umpireHead: THREE.Object3D | null = null;
  private coachRig: CoachRig | null = null;
  private celebrateTimer = 0;
  private celebrationType: 'near' | 'far' | 'none' = 'none';

  // Net localized vertex wave state
  private netBasePositions: Float32Array | null = null;
  private netWaveTimer = 0;
  private netWaveCenterX = 0;

  // Instanced cheering seated crowd (Torso + Thighs + Head + Hair + Left/Right Arms)
  private crowdBodies: THREE.InstancedMesh | null = null;
  private crowdLegs: THREE.InstancedMesh | null = null;
  private crowdHeads: THREE.InstancedMesh | null = null;
  private crowdHair: THREE.InstancedMesh | null = null;
  private crowdArmsL: THREE.InstancedMesh | null = null;
  private crowdArmsR: THREE.InstancedMesh | null = null;
  private spectators: SpectatorEntry[] = [];
  private dummy = new THREE.Object3D();

  // Diegetic LED scoreboards
  private scoreboardCanvases: HTMLCanvasElement[] = [];
  private scoreboardTextures: THREE.CanvasTexture[] = [];
  private lastScoreState = { nearPts: 0, farPts: 0, nearSets: 0, farSets: 0 };

  // Sakura drifting petals for Venue 4
  private petals: SakuraPetal[] = [];

  // Courtside LED advertising board ring (fictional sponsors, animated)
  private adBoards: AdBoardRing | null = null;

  constructor(scene: THREE.Scene) {
    this.scene = scene;
    this.root.add(this.lightGroup);
    this.root.add(this.venueGroup);
    this.loadVenue('japan-open');
  }

  public loadVenue(id: VenueId): void {
    this.currentVenue = id;
    if (this.adBoards) {
      this.adBoards.dispose();
      this.adBoards = null;
    }
    this.clearGroup(this.venueGroup);
    this.clearGroup(this.lightGroup);

    this.umpireHead = null;
    this.coachRig = null;
    this.crowdBodies = null;
    this.crowdLegs = null;
    this.crowdHeads = null;
    this.crowdHair = null;
    this.crowdArmsL = null;
    this.crowdArmsR = null;
    this.spectators = [];
    this.scoreboardCanvases = [];
    this.scoreboardTextures = [];
    this.petals = [];
    this.netMesh = null;
    this.netTapeMesh = null;
    this.netBasePositions = null;
    this.netWaveTimer = 0;

    switch (id) {
      case 'japan-open':
        this.buildJapanOpenArena(false);
        break;
      case 'finals-night':
        this.buildJapanOpenArena(true);
        break;
      case 'school-gym':
        this.buildSchoolGym();
        break;
      case 'sakura-seaside':
        this.buildSakuraSeaside();
        break;
    }

    this.updateScoreboards(
      this.lastScoreState.nearPts,
      this.lastScoreState.farPts,
      this.lastScoreState.nearSets,
      this.lastScoreState.farSets
    );
    if (this.courtOnly) this.setCourtOnly(true);
  }

  /** Video-match mode: show only the court lines, net and posts (venue, crowd, officials, ad boards hidden). */
  public courtOnly = false;
  public setCourtOnly(on: boolean): void {
    this.courtOnly = on;
    for (const child of this.venueGroup.children) {
      if (on) {
        if (child.userData.vmPrevVisible === undefined) child.userData.vmPrevVisible = child.visible;
        child.visible = child.userData.vmCourt === true;
      } else if (child.userData.vmPrevVisible !== undefined) {
        child.visible = child.userData.vmPrevVisible;
        delete child.userData.vmPrevVisible;
      }
    }
  }

  private clearGroup(grp: THREE.Group): void {
    while (grp.children.length > 0) {
      const child = grp.children[0];
      grp.remove(child);
      child.traverse((obj) => {
        if ((obj as THREE.Mesh).geometry) {
          (obj as THREE.Mesh).geometry.dispose();
        }
        const mat = (obj as THREE.Mesh).material;
        if (mat) {
          const disposeMat = (m: THREE.Material) => {
            // Canvas textures are created per venue build, so free them with their material
            const tm = m as THREE.Material & {
              map?: THREE.Texture | null;
              roughnessMap?: THREE.Texture | null;
              bumpMap?: THREE.Texture | null;
              emissiveMap?: THREE.Texture | null;
            };
            const disposed = new Set<THREE.Texture>();
            for (const tex of [tm.map, tm.roughnessMap, tm.bumpMap, tm.emissiveMap]) {
              if (tex && !disposed.has(tex)) {
                disposed.add(tex);
                tex.dispose();
              }
            }
            m.dispose();
          };
          if (Array.isArray(mat)) mat.forEach(disposeMat);
          else disposeMat(mat);
        }
      });
    }
  }

  /** Trigger localized 3D net mesh wave ripple centered at netContactX */
  public triggerNetWave(contactX = 0): void {
    this.netWaveCenterX = contactX;
    this.netWaveTimer = 0.52;
  }

  /** Shared BWF regulation court surface + matte micro-grain texture + crisp lines + fine net */
  private buildCourtAndNet(options: {
    matHex: string;
    apronHex: string;
    lineColor?: number;
    woodFloor?: boolean;
    courtText?: string;
    boxLogo?: string;
    apronNote?: string;
  }): void {
    const lineColor = options.lineColor ?? 0xf8fafc;

    const apronMat = options.woodFloor
      ? new THREE.MeshStandardMaterial({
          map: this.createWoodTexture('#c78d4e', '#b57b3d'),
          roughness: 0.46,
          metalness: 0.04,
        })
      : new THREE.MeshStandardMaterial({
          map: this.createMatteSurfaceTexture(options.apronHex, 10),
          roughness: 0.86,
          metalness: 0.02,
        });

    const apron = new THREE.Mesh(new THREE.PlaneGeometry(34, 34), apronMat);
    apron.rotation.x = -Math.PI / 2;
    apron.position.y = -0.005;
    apron.receiveShadow = true;
    this.venueGroup.add(apron);

    if (!options.woodFloor) {
      const matTex = this.createMatteSurfaceTexture(options.matHex, 8);
      matTex.repeat.set(4, 7);
      const grainTex = this.createCourtMicroGrainTexture();
      grainTex.repeat.set(6, 10);
      const matMesh = new THREE.Mesh(
        new THREE.PlaneGeometry(COURT.DOUBLES_WIDTH + 1.55, COURT.LENGTH + 2.75),
        new THREE.MeshStandardMaterial({
          map: matTex,
          roughnessMap: grainTex,
          bumpMap: grainTex,
          bumpScale: 0.008,
          roughness: 0.68,
          metalness: 0.06,
        })
      );
      matMesh.rotation.x = -Math.PI / 2;
      matMesh.position.y = 0.001;
      matMesh.receiveShadow = true;
      this.venueGroup.add(matMesh);
    }

    // Crisp BWF court lines
    const lineMat = new THREE.MeshBasicMaterial({ color: lineColor });
    const addLine = (w: number, l: number, x: number, z: number) => {
      const m = new THREE.Mesh(new THREE.PlaneGeometry(w, l), lineMat);
      m.rotation.x = -Math.PI / 2;
      m.position.set(x, 0.005, z);
      m.userData.vmCourt = true;
      this.venueGroup.add(m);
    };

    const lw = COURT.LINE_WIDTH;
    const hwD = COURT.HALF_DOUBLES_WIDTH;
    const hwS = COURT.HALF_SINGLES_WIDTH;
    const hl = COURT.HALF_LENGTH;
    const ss = COURT.SHORT_SERVICE_Z;
    const dls = COURT.DOUBLES_LONG_SERVICE_Z;

    addLine(COURT.DOUBLES_WIDTH + lw, lw, 0, hl);
    addLine(COURT.DOUBLES_WIDTH + lw, lw, 0, -hl);
    addLine(lw, COURT.LENGTH + lw, hwD, 0);
    addLine(lw, COURT.LENGTH + lw, -hwD, 0);
    addLine(lw, COURT.LENGTH, hwS, 0);
    addLine(lw, COURT.LENGTH, -hwS, 0);
    addLine(COURT.DOUBLES_WIDTH, lw, 0, dls);
    addLine(COURT.DOUBLES_WIDTH, lw, 0, -dls);
    addLine(COURT.DOUBLES_WIDTH, lw, 0, ss);
    addLine(COURT.DOUBLES_WIDTH, lw, 0, -ss);

    const centerLen = hl - ss;
    addLine(lw, centerLen, 0, ss + centerLen * 0.5);
    addLine(lw, centerLen, 0, -(ss + centerLen * 0.5));

    // Floor branding text (ISLAND OPEN + ◇ KAIMANA + FINALS NIGHT)
    if (options.courtText) {
      const texNear = this.createFloorTextTexture(options.courtText, 512, 110, 58, '#ffffff');
      const matNear = new THREE.MeshBasicMaterial({
        map: texNear,
        transparent: true,
        opacity: 0.92,
        depthWrite: false,
      });
      const nearBanner = new THREE.Mesh(new THREE.PlaneGeometry(3.15, 0.68), matNear);
      nearBanner.rotation.x = -Math.PI / 2;
      nearBanner.position.set(0, 0.006, hl + 0.68);
      this.venueGroup.add(nearBanner);

      const farBanner = new THREE.Mesh(new THREE.PlaneGeometry(3.15, 0.68), matNear);
      farBanner.rotation.x = -Math.PI / 2;
      farBanner.rotation.z = Math.PI;
      farBanner.position.set(0, 0.006, -(hl + 0.68));
      this.venueGroup.add(farBanner);
    }

    if (options.boxLogo) {
      const boxTex = this.createFloorTextTexture(options.boxLogo, 512, 96, 50, '#ffffff');
      const boxMat = new THREE.MeshBasicMaterial({
        map: boxTex,
        transparent: true,
        opacity: 0.80,
        depthWrite: false,
      });
      const frontNear = new THREE.Mesh(new THREE.PlaneGeometry(2.2, 0.42), boxMat);
      frontNear.rotation.x = -Math.PI / 2;
      frontNear.position.set(0, 0.006, 1.02);
      this.venueGroup.add(frontNear);

      const frontFar = new THREE.Mesh(new THREE.PlaneGeometry(2.2, 0.42), boxMat);
      frontFar.rotation.x = -Math.PI / 2;
      frontFar.rotation.z = Math.PI;
      frontFar.position.set(0, 0.006, -1.02);
      this.venueGroup.add(frontFar);
    }

    if (options.apronNote) {
      const noteTex = this.createFloorTextTexture(options.apronNote, 360, 64, 32, '#e2e8f0');
      const noteMat = new THREE.MeshBasicMaterial({
        map: noteTex,
        transparent: true,
        opacity: 0.68,
        depthWrite: false,
      });
      for (const [nx, nz] of [
        [3.95, 4.35],
        [-3.95, 3.85],
      ]) {
        const note = new THREE.Mesh(new THREE.PlaneGeometry(1.25, 0.23), noteMat);
        note.rotation.x = -Math.PI / 2;
        note.position.set(nx, 0.006, nz);
        this.venueGroup.add(note);
      }
    }

    // Net Posts & Ultra-fine Subdivided Regulation Net with natural BWF center sag!
    const postMat = new THREE.MeshStandardMaterial({
      color: 0x1e293b,
      roughness: 0.35,
      metalness: 0.65,
    });
    const baseMat = new THREE.MeshStandardMaterial({
      color: 0x0f172a,
      roughness: 0.5,
      metalness: 0.4,
    });
    for (const sx of [-1, 1]) {
      const post = new THREE.Mesh(
        new THREE.CylinderGeometry(0.024, 0.026, COURT.NET_HEIGHT_POST, 14),
        postMat
      );
      post.position.set(sx * COURT.POST_X, COURT.NET_HEIGHT_POST * 0.5, 0);
      post.castShadow = true;
      post.userData.vmCourt = true;
      this.venueGroup.add(post);

      const foot = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.055, 0.38), baseMat);
      foot.position.set(sx * (COURT.POST_X + 0.06), 0.028, 0);
      foot.castShadow = true;
      foot.userData.vmCourt = true;
      this.venueGroup.add(foot);
    }

    const netGeo = new THREE.PlaneGeometry(COURT.POST_X * 2, COURT.NET_DEPTH, 32, 6);
    // Bake realistic BWF net sag (1.55m at posts -> 1.524m at center) into vertices!
    const posAttr = netGeo.getAttribute('position') as THREE.BufferAttribute;
    for (let i = 0; i < posAttr.count; i++) {
      const vx = posAttr.getX(i);
      const vy = posAttr.getY(i);
      const sagOffset = getNetHeightAtX(vx) - COURT.NET_HEIGHT_CENTER;
      posAttr.setY(i, vy + sagOffset);
    }
    posAttr.needsUpdate = true;
    this.netBasePositions = new Float32Array(posAttr.array as Float32Array);

    const netTex = this.createFineNetTexture();
    const netPlane = new THREE.Mesh(
      netGeo,
      new THREE.MeshBasicMaterial({
        map: netTex,
        transparent: true,
        opacity: 0.86,
        side: THREE.DoubleSide,
        depthWrite: false,
      })
    );
    netPlane.position.set(0, COURT.NET_HEIGHT_CENTER - COURT.NET_DEPTH * 0.5, 0);
    this.netMesh = netPlane;
    netPlane.userData.vmCourt = true;
    this.venueGroup.add(netPlane);

    // Crisp white top net tape + doubles side vertical white markers
    const tapeGeo = new THREE.BoxGeometry(COURT.POST_X * 2, 0.062, 0.014, 24, 1, 1);
    const tPos = tapeGeo.getAttribute('position') as THREE.BufferAttribute;
    for (let i = 0; i < tPos.count; i++) {
      const vx = tPos.getX(i);
      tPos.setY(i, tPos.getY(i) + (getNetHeightAtX(vx) - COURT.NET_HEIGHT_CENTER));
    }
    tPos.needsUpdate = true;
    const tape = new THREE.Mesh(
      tapeGeo,
      new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.35 })
    );
    tape.position.set(0, COURT.NET_HEIGHT_CENTER - 0.031, 0);
    tape.castShadow = true;
    this.netTapeMesh = tape;
    tape.userData.vmCourt = true;
    this.venueGroup.add(tape);

    for (const sx of [-1, 1]) {
      const sideMarker = new THREE.Mesh(
        new THREE.BoxGeometry(0.038, COURT.NET_DEPTH, 0.016),
        new THREE.MeshBasicMaterial({ color: 0xf8fafc })
      );
      sideMarker.position.set(
        sx * COURT.HALF_DOUBLES_WIDTH,
        COURT.NET_HEIGHT_POST - COURT.NET_DEPTH * 0.5,
        0
      );
      sideMarker.userData.vmCourt = true;
      this.venueGroup.add(sideMarker);
    }
  }

  /** Venue 1 (Japan/Island Open) & Venue 2 (Finals Night Spotlight) */
  private buildJapanOpenArena(isFinalsNight: boolean): void {
    const bgHex = isFinalsNight ? 0x0b101b : 0x161d2b;
    this.scene.background = new THREE.Color(bgHex);
    // Atmospheric arena haze so the bright emerald court & LED ad boards pop against dark stands
    this.scene.fog = new THREE.FogExp2(bgHex, isFinalsNight ? 0.022 : 0.018);

    const hemi = new THREE.HemisphereLight(
      isFinalsNight ? 0x93a8f4 : 0xdbeafe,
      isFinalsNight ? 0x1d111e : 0x3b1824,
      isFinalsNight ? 0.54 : 0.78
    );
    this.lightGroup.add(hemi);

    const key = new THREE.DirectionalLight(0xfff9ee, isFinalsNight ? 1.85 : 1.52);
    key.position.set(7.5, 15.5, 6.5);
    key.castShadow = true;
    key.shadow.mapSize.set(2048, 2048);
    key.shadow.camera.left = -10.5;
    key.shadow.camera.right = 10.5;
    key.shadow.camera.top = 11.5;
    key.shadow.camera.bottom = -11.5;
    key.shadow.camera.near = 2;
    key.shadow.camera.far = 34;
    key.shadow.bias = -0.0004;
    this.lightGroup.add(key);

    // Focused overhead stadium court spotlights for realistic mat sheen & dramatic contrast
    const spotIntensity = isFinalsNight ? 50 : 34;
    const spotAngle = isFinalsNight ? Math.PI * 0.32 : Math.PI * 0.36;
    for (const sz of [-3.3, 3.3]) {
      const spot = new THREE.SpotLight(0xfff9f0, spotIntensity, 28, spotAngle, 0.58, 1.35);
      spot.position.set(0, 11.8, sz);
      spot.target.position.set(0, 0, sz * 0.55);
      this.lightGroup.add(spot, spot.target);
    }

    if (isFinalsNight) {
      const rim = new THREE.PointLight(0xe11d48, 9, 22);
      rim.position.set(0, 4, -10.0);
      this.lightGroup.add(rim);
    } else {
      const fill = new THREE.DirectionalLight(0xbfdbfe, 0.42);
      fill.position.set(-8, 10, -7);
      this.lightGroup.add(fill);
    }

    this.buildCourtAndNet({
      matHex: isFinalsNight ? '#166552' : '#1f7f66',
      apronHex: isFinalsNight ? '#38111b' : '#6b1f2c',
      courtText: 'ISLAND OPEN',
      boxLogo: '◇ KAIMANA',
      apronNote: 'FINALS NIGHT',
    });

    this.buildAdBoardRing(isFinalsNight ? 'finals-night' : 'japan-open');
    this.buildUmpireAndServiceJudge();
    this.buildLineJudges();
    this.buildCoachStation();
    this.buildShuttleRack();

    // Freestanding courtside LED scoreboard centered cleanly in the far ad-board gap (no overlap)
    this.buildLedScoreboard(0, -8.85, isFinalsNight);

    this.buildSpectatorStands(isFinalsNight);
    this.buildArenaDepthProps(isFinalsNight);
  }

  /** Venue 3: Japanese High School Sunset Gymnasium */
  private buildSchoolGym(): void {
    this.scene.background = new THREE.Color(0x3a261c);
    this.scene.fog = new THREE.FogExp2(0x3a261c, 0.014);

    const hemi = new THREE.HemisphereLight(0xffedd5, 0x7c4a26, 0.98);
    this.lightGroup.add(hemi);

    const sun = new THREE.DirectionalLight(0xffc98b, 1.65);
    sun.position.set(-12, 13, 5);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    sun.shadow.camera.left = -11;
    sun.shadow.camera.right = 11;
    sun.shadow.camera.top = 12;
    sun.shadow.camera.bottom = -12;
    sun.shadow.bias = -0.0004;
    this.lightGroup.add(sun);

    this.buildCourtAndNet({
      matHex: '#c78d4e',
      apronHex: '#b67b3e',
      woodFloor: true,
      lineColor: 0xffffff,
    });

    const wallUpper = new THREE.MeshStandardMaterial({ color: 0xe7d8c5, roughness: 0.85 });
    const wallWood = new THREE.MeshStandardMaterial({ color: 0x8f5b34, roughness: 0.72 });

    const backWall = new THREE.Mesh(new THREE.BoxGeometry(24, 8, 0.4), wallUpper);
    backWall.position.set(0, 4, -10.2);
    this.venueGroup.add(backWall);

    const backWainscot = new THREE.Mesh(new THREE.BoxGeometry(24, 2.4, 0.46), wallWood);
    backWainscot.position.set(0, 1.2, -10.15);
    this.venueGroup.add(backWainscot);

    const leftWall = new THREE.Mesh(new THREE.BoxGeometry(0.4, 8, 24), wallUpper);
    leftWall.position.set(-8.8, 4, 0);
    this.venueGroup.add(leftWall);

    const winMat = new THREE.MeshBasicMaterial({ color: 0xffd7a1 });
    for (let z = -7; z <= 7; z += 3.5) {
      const win = new THREE.Mesh(new THREE.PlaneGeometry(2.4, 2.2), winMat);
      win.rotation.y = Math.PI / 2;
      win.position.set(-8.55, 5.2, z);
      this.venueGroup.add(win);
    }

    const bannerTex1 = this.createBannerTexture('一 球 入 魂', '#1e3a5f', '#f8fafc');
    const b1 = new THREE.Mesh(
      new THREE.PlaneGeometry(4.2, 1.2),
      new THREE.MeshBasicMaterial({ map: bannerTex1 })
    );
    b1.position.set(-4.4, 5.1, -9.92);
    this.venueGroup.add(b1);

    const bannerTex2 = this.createBannerTexture('全 国 制 覇', '#7f1d1d', '#fef3c7');
    const b2 = new THREE.Mesh(
      new THREE.PlaneGeometry(4.2, 1.2),
      new THREE.MeshBasicMaterial({ map: bannerTex2 })
    );
    b2.position.set(4.4, 5.1, -9.92);
    this.venueGroup.add(b2);

    const backboard = new THREE.Mesh(
      new THREE.BoxGeometry(2.0, 1.2, 0.08),
      new THREE.MeshStandardMaterial({ color: 0xf8fafc, roughness: 0.3 })
    );
    backboard.position.set(0, 5.0, -9.6);
    const hoop = new THREE.Mesh(
      new THREE.TorusGeometry(0.28, 0.025, 8, 18),
      new THREE.MeshStandardMaterial({ color: 0xea580c })
    );
    hoop.rotation.x = Math.PI / 2;
    hoop.position.set(0, 4.65, -9.25);
    this.venueGroup.add(backboard, hoop);

    this.buildLedScoreboard(0, -8.85, false);
    this.buildAdBoardRing('school-gym');
    this.buildUmpireAndServiceJudge();
    this.buildCoachStation();
    this.buildShuttleRack();
    this.buildGymBench(-5.8, -3.5);
    this.buildGymBench(-5.8, 3.5);
  }

  private buildGymBench(x: number, z: number): void {
    const wood = new THREE.MeshStandardMaterial({ color: 0x92582c, roughness: 0.65 });
    const leg = new THREE.MeshStandardMaterial({ color: 0x334155, roughness: 0.5 });
    const top = new THREE.Mesh(new THREE.BoxGeometry(0.45, 0.06, 2.8), wood);
    top.position.set(x, 0.44, z);
    top.castShadow = true;
    const l1 = new THREE.Mesh(new THREE.BoxGeometry(0.38, 0.42, 0.08), leg);
    l1.position.set(x, 0.21, z - 1.1);
    const l2 = l1.clone();
    l2.position.z = z + 1.1;
    this.venueGroup.add(top, l1, l2);
  }

  /** Venue 4: Sakura Seaside Outdoor Court */
  private buildSakuraSeaside(): void {
    this.scene.background = new THREE.Color(0x93d5f6);
    this.scene.fog = new THREE.Fog(0xbce3fa, 26, 62);

    const hemi = new THREE.HemisphereLight(0xe0f2fe, 0x9a6b5e, 1.05);
    this.lightGroup.add(hemi);

    const sun = new THREE.DirectionalLight(0xfffbeb, 1.55);
    sun.position.set(10, 18, 9);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    sun.shadow.camera.left = -12;
    sun.shadow.camera.right = 12;
    sun.shadow.camera.top = 12;
    sun.shadow.camera.bottom = -12;
    sun.shadow.bias = -0.0004;
    this.lightGroup.add(sun);

    this.buildCourtAndNet({
      matHex: '#2677b0',
      apronHex: '#c96d5a',
      courtText: 'SAKURA OPEN',
      boxLogo: '✿ SEASIDE',
    });

    const seaWall = new THREE.Mesh(
      new THREE.BoxGeometry(28, 0.9, 0.5),
      new THREE.MeshStandardMaterial({ color: 0xe2e8f0, roughness: 0.7 })
    );
    seaWall.position.set(0, 0.45, -10.4);
    this.venueGroup.add(seaWall);

    const ocean = new THREE.Mesh(
      new THREE.PlaneGeometry(90, 45),
      new THREE.MeshStandardMaterial({ color: 0x0284c7, roughness: 0.25, metalness: 0.15 })
    );
    ocean.rotation.x = -Math.PI / 2;
    ocean.position.set(0, -0.35, -33);
    this.venueGroup.add(ocean);

    const treePositions = [
      [-7.2, -8.2],
      [-8.0, -2.5],
      [-7.8, 4.2],
      [7.4, -8.0],
      [8.0, -1.5],
      [0, -11.6],
    ];
    for (const [tx, tz] of treePositions) {
      this.buildSakuraTree(tx, tz);
    }

    const petalGeo = new THREE.PlaneGeometry(0.11, 0.075);
    const petalMat = new THREE.MeshBasicMaterial({
      color: 0xfbcfe8,
      side: THREE.DoubleSide,
    });
    for (let i = 0; i < 48; i++) {
      const mesh = new THREE.Mesh(petalGeo, petalMat);
      mesh.position.set(
        (Math.random() - 0.5) * 16,
        1 + Math.random() * 6.5,
        (Math.random() - 0.5) * 16
      );
      mesh.rotation.set(Math.random() * 3, Math.random() * 3, Math.random() * 3);
      this.venueGroup.add(mesh);
      this.petals.push({
        mesh,
        vx: 0.45 + Math.random() * 0.55,
        vy: -(0.35 + Math.random() * 0.35),
        vz: (Math.random() - 0.5) * 0.3,
        rotSpeed: 1.5 + Math.random() * 2.0,
      });
    }

    this.buildLedScoreboard(0, -8.8, false);
    this.buildAdBoardRing('sakura-seaside');
    this.buildUmpireAndServiceJudge();
    this.buildCoachStation();
    this.buildShuttleRack();
  }

  private buildSakuraTree(x: number, z: number): void {
    const trunk = new THREE.Mesh(
      new THREE.CylinderGeometry(0.18, 0.28, 2.8, 8),
      new THREE.MeshStandardMaterial({ color: 0x5c3d2e, roughness: 0.9 })
    );
    trunk.position.set(x, 1.4, z);
    trunk.castShadow = true;
    this.venueGroup.add(trunk);

    const pink1 = new THREE.MeshStandardMaterial({ color: 0xf9a8d4, roughness: 0.8 });
    const pink2 = new THREE.MeshStandardMaterial({ color: 0xfbcfe8, roughness: 0.8 });
    const offsets = [
      [0, 3.2, 0, 1.45],
      [-0.9, 2.9, 0.5, 1.05],
      [0.85, 3.0, -0.4, 1.1],
      [0.2, 3.8, 0.4, 0.95],
    ];
    offsets.forEach(([ox, oy, oz, r], idx) => {
      const puff = new THREE.Mesh(
        new THREE.DodecahedronGeometry(r, 1),
        idx % 2 === 0 ? pink1 : pink2
      );
      puff.position.set(x + ox, oy, z + oz);
      puff.castShadow = true;
      this.venueGroup.add(puff);
    });
  }

  /**
   * Ring of animated LED perimeter advertising boards (fictional sponsors only).
   * Ring order (for the continuous ticker): left side near->far, far end left->right,
   * right side far->near, near end right->left. Openings are left at the near corners
   * (player walk-on) and, per venue, around benches / scoreboards.
   */
  private buildAdBoardRing(venue: VenueId): void {
    const P = 2.7; // pitch: 2.66 m boards with 4 cm seams
    const SIDE_X = 5.6;
    const sideZ = [6.55, 6.55 - P, 6.55 - 2 * P, 6.55 - 3 * P, 6.55 - 4 * P, 6.55 - 5 * P];
    const left = (zs: number[]) => boardRow(zs, -SIDE_X, 'z', Math.PI / 2);
    const right = (zs: number[]) => boardRow([...zs].reverse(), SIDE_X, 'z', -Math.PI / 2);
    const far = (xs: number[], z: number, w?: number) => boardRow(xs, z, 'x', 0, w);
    const near = boardRow([P, 0, -P], 8.9, 'x', Math.PI);

    let placements: BoardPlacement[];
    switch (venue) {
      case 'school-gym':
        // Keep the team benches (x = -5.8, |z| 2.1..4.9) open and leave a center gap for scoreboard
        placements = [
          ...left([6.55, -0.25, -6.95]),
          ...far([-4.6, -2.3, 2.3, 4.6], -8.9, 2.26),
          ...right(sideZ),
          ...near,
        ];
        break;
      case 'sakura-seaside':
        // Far row sits in front of the sea wall with a gap behind the scoreboard
        placements = [
          ...left(sideZ),
          ...far([-4.9, -2.2, 2.2, 4.9], -9.45),
          ...right(sideZ),
          ...near,
        ];
        break;
      default: {
        // Symmetric far row with a clean 2.34 m center gap for the courtside LED scoreboard
        // Leftmost panel ends at x = -5.73, clearing the left spectator stand (x < -6.17)
        placements = [
          ...left(sideZ),
          ...far([-4.6, -2.3, 2.3, 4.6], -8.9, 2.26),
          ...right(sideZ),
          ...near,
        ];
      }
    }

    this.adBoards = new AdBoardRing(venue, placements);
    this.venueGroup.add(this.adBoards.group);
  }

  /** Helper to build a well-proportioned seated official NPC with neck, collared shirt/jacket, tapered limbs, shoes, hair cap, & headset/clipboard! */
  private createSeatedOfficial(opts: {
    shirtColor: number;
    pantsColor: number;
    hairColor: number;
    seatHeight: number;
    chairColor?: number;
    withPodiumBase?: boolean;
    role?: 'umpire' | 'service' | 'line';
    collarColor?: number;
  }): { group: THREE.Group; head: THREE.Group } {
    const grp = new THREE.Group();
    const role = opts.role ?? 'line';
    const chairMat = new THREE.MeshStandardMaterial({
      color: opts.chairColor ?? 0x334155,
      roughness: 0.6,
    });
    const metalMat = new THREE.MeshStandardMaterial({
      color: 0x94a3b8,
      metalness: 0.6,
      roughness: 0.35,
    });
    const h = opts.seatHeight;

    if (opts.withPodiumBase) {
      const podium = new THREE.Mesh(new THREE.BoxGeometry(0.84, h * 0.66, 0.84), chairMat);
      podium.position.y = h * 0.33;
      podium.castShadow = true;
      grp.add(podium);
      for (const lx of [-0.26, 0.26]) {
        for (const lz of [-0.24, 0.24]) {
          const post = new THREE.Mesh(new THREE.CylinderGeometry(0.02, 0.02, h * 0.36, 8), metalMat);
          post.position.set(lx, h * 0.82, lz);
          grp.add(post);
        }
      }
      // Footrest bar for high umpire chair
      const footrest = new THREE.Mesh(new THREE.BoxGeometry(0.56, 0.03, 0.14), metalMat);
      footrest.position.set(0, h - 0.34, 0.28);
      grp.add(footrest);
    } else {
      for (const lx of [-0.2, 0.2]) {
        for (const lz of [-0.19, 0.19]) {
          const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.016, 0.014, h, 8), metalMat);
          leg.position.set(lx, h * 0.5, lz);
          grp.add(leg);
        }
      }
    }

    const seat = new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.05, 0.44), chairMat);
    seat.position.y = h;
    const back = new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.48, 0.05), chairMat);
    back.position.set(0, h + 0.26, -0.2);
    grp.add(seat, back);

    const shirtMat = new THREE.MeshStandardMaterial({ color: opts.shirtColor, roughness: 0.62 });
    const collarMat = new THREE.MeshStandardMaterial({
      color: opts.collarColor ?? (role === 'line' ? 0xe2e8f0 : 0xf8fafc),
      roughness: 0.55,
    });
    const pantsMat = new THREE.MeshStandardMaterial({ color: opts.pantsColor, roughness: 0.74 });
    const skinMat = new THREE.MeshStandardMaterial({ color: 0xf1c8ae, roughness: 0.68 });
    const hairMat = new THREE.MeshStandardMaterial({ color: opts.hairColor, roughness: 0.74 });
    const shoeUpperMat = new THREE.MeshStandardMaterial({
      color: role === 'umpire' ? 0x1e293b : 0xf8fafc,
      roughness: 0.48,
    });
    const shoeSoleMat = new THREE.MeshStandardMaterial({ color: 0x0f172a, roughness: 0.85 });

    // Tapered torso (broader shoulders tapering to waist) + rounded shoulder yoke
    const torso = new THREE.Mesh(new THREE.CylinderGeometry(0.15, 0.12, 0.36, 12), shirtMat);
    torso.scale.set(1.06, 1, 0.74);
    torso.position.set(0, h + 0.25, -0.02);
    torso.castShadow = true;
    grp.add(torso);

    const shoulders = new THREE.Mesh(new THREE.SphereGeometry(0.15, 12, 8), shirtMat);
    shoulders.scale.set(1.12, 0.42, 0.74);
    shoulders.position.set(0, h + 0.42, -0.02);
    grp.add(shoulders);

    // Collared shirt / blazer V-placket
    const collarRing = new THREE.Mesh(
      new THREE.CylinderGeometry(0.068, 0.082, 0.045, 12),
      collarMat
    );
    collarRing.position.set(0, h + 0.445, -0.005);
    grp.add(collarRing);

    if (role === 'umpire' || role === 'service') {
      // Crisp white inner dress shirt front + dark blazer lapels
      const shirtV = new THREE.Mesh(new THREE.BoxGeometry(0.075, 0.16, 0.02), collarMat);
      shirtV.position.set(0, h + 0.36, 0.095);
      grp.add(shirtV);
      for (const sx of [-1, 1]) {
        const lapel = new THREE.Mesh(new THREE.BoxGeometry(0.042, 0.18, 0.024), shirtMat);
        lapel.position.set(sx * 0.048, h + 0.35, 0.102);
        lapel.rotation.z = sx * 0.16;
        grp.add(lapel);
      }
    } else {
      // Tournament line-judge polo collar flaps
      for (const sx of [-1, 1]) {
        const flap = new THREE.Mesh(new THREE.BoxGeometry(0.048, 0.042, 0.025), collarMat);
        flap.position.set(sx * 0.036, h + 0.435, 0.072);
        flap.rotation.z = sx * 0.32;
        grp.add(flap);
      }
    }

    // Proper anatomical neck
    const neck = new THREE.Mesh(new THREE.CylinderGeometry(0.044, 0.052, 0.09, 10), skinMat);
    neck.position.set(0, h + 0.485, 0.0);
    grp.add(neck);

    // Tapered seated thighs + knee joints + tapered calves + two-tone shoes
    for (const sx of [-0.095, 0.095]) {
      const thigh = new THREE.Mesh(new THREE.CylinderGeometry(0.062, 0.05, 0.28, 10), pantsMat);
      thigh.rotation.x = Math.PI / 2 - 0.08;
      thigh.position.set(sx, h + 0.075, 0.12);
      const knee = new THREE.Mesh(new THREE.SphereGeometry(0.05, 8, 8), pantsMat);
      knee.position.set(sx, h + 0.06, 0.26);
      const calf = new THREE.Mesh(new THREE.CylinderGeometry(0.048, 0.034, 0.31, 10), pantsMat);
      calf.position.set(sx, h - 0.11, 0.265);
      const shoeUpper = new THREE.Mesh(new THREE.BoxGeometry(0.078, 0.046, 0.165), shoeUpperMat);
      shoeUpper.position.set(sx, h - 0.29, 0.305);
      const shoeSole = new THREE.Mesh(new THREE.BoxGeometry(0.082, 0.016, 0.172), shoeSoleMat);
      shoeSole.position.set(sx, h - 0.318, 0.305);
      grp.add(thigh, knee, calf, shoeUpper, shoeSole);
    }

    // Tapered articulated upper arms, forearms, and hands resting naturally forward
    for (const sx of [-1, 1]) {
      const upperArm = new THREE.Mesh(new THREE.CylinderGeometry(0.042, 0.034, 0.21, 10), shirtMat);
      upperArm.position.set(sx * 0.185, h + 0.31, 0.01);
      upperArm.rotation.z = sx * 0.12;
      upperArm.rotation.x = -0.22;

      const forearm = new THREE.Mesh(
        new THREE.CylinderGeometry(0.032, 0.025, 0.21, 10),
        role === 'line' ? skinMat : shirtMat
      );
      forearm.position.set(sx * 0.165, h + 0.17, 0.12);
      forearm.rotation.x = Math.PI / 2 - 0.38;
      forearm.rotation.z = -sx * 0.22;

      const hand = new THREE.Mesh(new THREE.SphereGeometry(0.032, 8, 8), skinMat);
      hand.position.set(sx * 0.125, h + 0.135, 0.22);
      grp.add(upperArm, forearm, hand);
    }

    // Clipboard / Match tablet resting on lap for Umpire & Service Judge
    if (role === 'umpire' || role === 'service') {
      const board = new THREE.Mesh(
        new THREE.BoxGeometry(0.19, 0.012, 0.24),
        new THREE.MeshStandardMaterial({ color: 0x0f172a, roughness: 0.45 })
      );
      board.position.set(0, h + 0.145, 0.22);
      board.rotation.x = -0.26;
      const sheet = new THREE.Mesh(
        new THREE.BoxGeometry(0.165, 0.006, 0.205),
        new THREE.MeshStandardMaterial({ color: 0xf8fafc, roughness: 0.85 })
      );
      sheet.position.set(0, h + 0.153, 0.22);
      sheet.rotation.x = -0.26;
      const clip = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.014, 0.022), metalMat);
      clip.position.set(0, h + 0.184, 0.12);
      clip.rotation.x = -0.26;
      grp.add(board, sheet, clip);
    }

    // Sculpted Head + Ears + Hair Cap (+ Umpire Broadcast Headset)
    const headGrp = new THREE.Group();
    headGrp.position.set(0, h + 0.59, 0.008);

    const head = new THREE.Mesh(new THREE.SphereGeometry(0.112, 14, 12), skinMat);
    head.scale.set(0.92, 1.05, 0.96);
    headGrp.add(head);

    for (const sx of [-1, 1]) {
      const ear = new THREE.Mesh(new THREE.SphereGeometry(0.024, 8, 8), skinMat);
      ear.scale.set(0.55, 1.1, 0.8);
      ear.position.set(sx * 0.102, -0.005, -0.005);
      headGrp.add(ear);
    }

    const hairCap = new THREE.Mesh(
      new THREE.SphereGeometry(0.118, 14, 10, 0, Math.PI * 2, 0, Math.PI * 0.62),
      hairMat
    );
    hairCap.scale.set(0.94, 1.04, 0.98);
    hairCap.position.set(0, 0.014, -0.004);
    const hairBack = new THREE.Mesh(new THREE.BoxGeometry(0.175, 0.11, 0.065), hairMat);
    hairBack.position.set(0, -0.015, -0.088);
    headGrp.add(hairCap, hairBack);

    if (role === 'umpire') {
      const headsetMat = new THREE.MeshStandardMaterial({
        color: 0x090d14,
        roughness: 0.35,
        metalness: 0.4,
      });
      const band = new THREE.Mesh(
        new THREE.TorusGeometry(0.118, 0.009, 6, 18, Math.PI),
        headsetMat
      );
      band.position.set(0, 0.012, -0.005);
      const earCup = new THREE.Mesh(new THREE.CylinderGeometry(0.028, 0.028, 0.02, 10), headsetMat);
      earCup.rotation.z = Math.PI / 2;
      earCup.position.set(0.114, -0.005, -0.005);
      const micBoom = new THREE.Mesh(new THREE.CylinderGeometry(0.004, 0.004, 0.12, 6), headsetMat);
      micBoom.rotation.x = Math.PI / 2 + 0.18;
      micBoom.rotation.z = 0.28;
      micBoom.position.set(0.082, -0.032, 0.062);
      const micTip = new THREE.Mesh(new THREE.SphereGeometry(0.011, 6, 6), headsetMat);
      micTip.position.set(0.048, -0.044, 0.118);
      headGrp.add(band, earCup, micBoom, micTip);
    }

    grp.add(headGrp);

    return { group: grp, head: headGrp };
  }

  /** Umpire on high podium chair + Service Judge seated beside + Blue/White cooler box! */
  private buildUmpireAndServiceJudge(): void {
    // 1. Umpire High Chair (left of net at x = -4.05, facing +X across net)
    const umpire = this.createSeatedOfficial({
      shirtColor: 0x0f172a,
      pantsColor: 0x1e293b,
      hairColor: 0xd1d5db,
      seatHeight: 1.45,
      chairColor: 0x3b4454,
      withPodiumBase: true,
      role: 'umpire',
    });
    umpire.group.position.set(-4.05, 0, -0.15);
    umpire.group.rotation.y = Math.PI / 2;
    this.umpireHead = umpire.head;
    this.venueGroup.add(umpire.group);

    // 2. Service Judge (發球審) seated right next to the umpire chair
    const serviceJudge = this.createSeatedOfficial({
      shirtColor: 0x1e293b,
      pantsColor: 0x0f172a,
      hairColor: 0x1f2937,
      seatHeight: 0.46,
      role: 'service',
    });
    serviceJudge.group.position.set(-4.15, 0, -1.12);
    serviceJudge.group.rotation.y = Math.PI / 2;
    this.venueGroup.add(serviceJudge.group);

    // 3. Blue & white ice/towel cooler box beside umpire podium
    const coolerBlue = new THREE.MeshStandardMaterial({ color: 0x1e40af, roughness: 0.42 });
    const coolerWhite = new THREE.MeshStandardMaterial({ color: 0xf1f5f9, roughness: 0.4 });
    const cooler = new THREE.Mesh(new THREE.BoxGeometry(0.72, 0.68, 0.56), coolerBlue);
    cooler.position.set(-4.35, 0.34, 1.05);
    cooler.castShadow = true;
    const stripe = new THREE.Mesh(new THREE.BoxGeometry(0.74, 0.13, 0.58), coolerWhite);
    stripe.position.set(-4.35, 0.54, 1.05);
    this.venueGroup.add(cooler, stripe);
  }

  private buildLineJudges(): void {
    const specs: Array<[number, number, number, number]> = [
      [-4.45, 2.55, Math.PI / 2, 0xb45309], // left sideline judge
      [-1.75, -7.85, 0, 0x92400e], // far-left baseline judge
      [2.05, -7.85, 0, 0x1e293b], // far-right baseline judge
    ];
    for (const [x, z, rotY, hairCol] of specs) {
      const lj = this.createSeatedOfficial({
        shirtColor: 0x2563eb,
        pantsColor: 0x1e293b,
        hairColor: hairCol,
        seatHeight: 0.45,
        role: 'line',
      });
      lj.group.position.set(x, 0, z);
      lj.group.rotation.y = rotY;
      this.venueGroup.add(lj.group);
    }
  }

  /** Foreground right coaching chair + Yellow-shirt coach with neck, collared track jacket, tapered limbs, two-tone shoes, & two-arm celebration! */
  private buildCoachStation(): void {
    const grp = new THREE.Group();
    grp.position.set(3.95, 0, 4.75);
    grp.rotation.y = -Math.PI * 0.75; // angled naturally toward center court

    const chairMat = new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.55 });
    const legMat = new THREE.MeshStandardMaterial({
      color: 0x64748b,
      metalness: 0.5,
      roughness: 0.4,
    });
    for (const lx of [-0.21, 0.21]) {
      for (const lz of [-0.2, 0.2]) {
        const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.017, 0.015, 0.46, 8), legMat);
        leg.position.set(lx, 0.23, lz);
        grp.add(leg);
      }
    }
    const seat = new THREE.Mesh(new THREE.BoxGeometry(0.48, 0.05, 0.46), chairMat);
    seat.position.y = 0.46;
    const back = new THREE.Mesh(new THREE.BoxGeometry(0.48, 0.54, 0.05), chairMat);
    back.position.set(0, 0.74, -0.21);
    back.castShadow = true;
    grp.add(seat, back);

    const yellowJacket = new THREE.MeshStandardMaterial({ color: 0xeab308, roughness: 0.52 });
    const darkTrim = new THREE.MeshStandardMaterial({ color: 0x111827, roughness: 0.65 });
    const darkPants = new THREE.MeshStandardMaterial({ color: 0x111827, roughness: 0.75 });
    const skin = new THREE.MeshStandardMaterial({ color: 0xf0c7aa, roughness: 0.68 });
    const whiteShoe = new THREE.MeshStandardMaterial({ color: 0xf8fafc, roughness: 0.48 });
    const grayHairMat = new THREE.MeshStandardMaterial({ color: 0x9ca3af, roughness: 0.72 });

    // Seated tapered thighs, knee joints, tapered calves, and two-tone white sneakers
    for (const sx of [-0.11, 0.11]) {
      const thigh = new THREE.Mesh(new THREE.CylinderGeometry(0.068, 0.054, 0.30, 10), darkPants);
      thigh.rotation.x = Math.PI / 2 - 0.1;
      thigh.rotation.y = sx * 0.6;
      thigh.position.set(sx * 1.15, 0.54, 0.14);
      const knee = new THREE.Mesh(new THREE.SphereGeometry(0.054, 8, 8), darkPants);
      knee.position.set(sx * 1.25, 0.515, 0.275);
      const calf = new THREE.Mesh(new THREE.CylinderGeometry(0.052, 0.036, 0.34, 10), darkPants);
      calf.position.set(sx * 1.3, 0.30, 0.28);
      const shoe = new THREE.Mesh(new THREE.BoxGeometry(0.085, 0.048, 0.18), whiteShoe);
      shoe.position.set(sx * 1.3, 0.044, 0.315);
      shoe.castShadow = true;
      const sole = new THREE.Mesh(new THREE.BoxGeometry(0.09, 0.016, 0.188), darkTrim);
      sole.position.set(sx * 1.3, 0.012, 0.315);
      grp.add(thigh, knee, calf, shoe, sole);
    }

    // Tapered yellow tournament track jacket + collar + center zipper trim
    const torso = new THREE.Mesh(new THREE.CylinderGeometry(0.165, 0.132, 0.38, 12), yellowJacket);
    torso.scale.set(1.08, 1, 0.76);
    torso.position.set(0, 0.74, -0.02);
    torso.castShadow = true;

    const shoulders = new THREE.Mesh(new THREE.SphereGeometry(0.165, 12, 8), yellowJacket);
    shoulders.scale.set(1.14, 0.42, 0.76);
    shoulders.position.set(0, 0.92, -0.02);

    const collar = new THREE.Mesh(new THREE.CylinderGeometry(0.072, 0.088, 0.055, 12), darkTrim);
    collar.position.set(0, 0.955, -0.005);
    const zipLine = new THREE.Mesh(new THREE.BoxGeometry(0.018, 0.34, 0.015), darkTrim);
    zipLine.position.set(0, 0.75, 0.108);

    const neck = new THREE.Mesh(new THREE.CylinderGeometry(0.048, 0.056, 0.095, 10), skin);
    neck.position.set(0, 1.00, 0.0);

    // Sculpted head + ears + layered gray hair cap
    const headGrp = new THREE.Group();
    headGrp.position.set(0, 1.11, 0.01);
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.12, 14, 12), skin);
    head.scale.set(0.93, 1.05, 0.96);
    headGrp.add(head);
    for (const sx of [-1, 1]) {
      const ear = new THREE.Mesh(new THREE.SphereGeometry(0.025, 8, 8), skin);
      ear.scale.set(0.55, 1.1, 0.8);
      ear.position.set(sx * 0.11, -0.005, -0.005);
      headGrp.add(ear);
    }
    const grayHair = new THREE.Mesh(
      new THREE.SphereGeometry(0.126, 14, 10, 0, Math.PI * 2, 0, Math.PI * 0.62),
      grayHairMat
    );
    grayHair.scale.set(0.95, 1.04, 0.98);
    grayHair.position.set(0, 0.015, -0.004);
    const hairBack = new THREE.Mesh(new THREE.BoxGeometry(0.185, 0.11, 0.068), grayHairMat);
    hairBack.position.set(0, -0.015, -0.092);
    headGrp.add(grayHair, hairBack);

    const makeArm = (sx: number) => {
      const pivot = new THREE.Group();
      pivot.position.set(sx * 0.215, 0.92, 0);
      const upper = new THREE.Mesh(
        new THREE.CylinderGeometry(0.048, 0.039, 0.22, 10),
        yellowJacket
      );
      upper.position.y = -0.11;
      upper.castShadow = true;
      const lower = new THREE.Mesh(
        new THREE.CylinderGeometry(0.038, 0.03, 0.20, 10),
        yellowJacket
      );
      lower.position.y = -0.29;
      lower.castShadow = true;
      const cuff = new THREE.Mesh(new THREE.CylinderGeometry(0.033, 0.033, 0.036, 10), darkTrim);
      cuff.position.y = -0.38;
      const hand = new THREE.Mesh(new THREE.SphereGeometry(0.036, 8, 8), skin);
      hand.position.y = -0.43;
      pivot.add(upper, lower, cuff, hand);
      return pivot;
    };

    const leftArm = makeArm(-1);
    const rightArm = makeArm(1);
    leftArm.rotation.x = -0.55;
    rightArm.rotation.x = -0.55;

    // Coaching clipboard resting beside right hip on chair edge
    const clipBoard = new THREE.Mesh(
      new THREE.BoxGeometry(0.18, 0.012, 0.24),
      new THREE.MeshStandardMaterial({ color: 0x0f172a, roughness: 0.45 })
    );
    clipBoard.position.set(0.02, 0.59, 0.22);
    clipBoard.rotation.x = -0.18;
    const clipSheet = new THREE.Mesh(
      new THREE.BoxGeometry(0.155, 0.006, 0.20),
      new THREE.MeshStandardMaterial({ color: 0xf8fafc, roughness: 0.85 })
    );
    clipSheet.position.set(0.02, 0.598, 0.22);
    clipSheet.rotation.x = -0.18;

    grp.add(torso, shoulders, collar, zipLine, neck, headGrp, leftArm, rightArm, clipBoard, clipSheet);
    this.venueGroup.add(grp);
    this.coachRig = { leftArm, rightArm, head: headGrp };
  }

  private buildShuttleRack(): void {
    const metal = new THREE.MeshStandardMaterial({
      color: 0xa8a29e,
      metalness: 0.55,
      roughness: 0.4,
    });
    // Twin-upright tournament racket/shuttle stand right of net post (matching Threads screenshot!)
    for (const dz of [-0.32, 0.32]) {
      const foot = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.03, 0.08), metal);
      foot.position.set(3.82, 0.015, 0.35 + dz);
      const post = new THREE.Mesh(new THREE.CylinderGeometry(0.016, 0.016, 1.05, 8), metal);
      post.position.set(3.82, 0.53, 0.35 + dz);
      this.venueGroup.add(foot, post);
    }
    const bar = new THREE.Mesh(new THREE.CylinderGeometry(0.014, 0.014, 0.68, 8), metal);
    bar.rotation.x = Math.PI / 2;
    bar.position.set(3.82, 1.02, 0.35);
    this.venueGroup.add(bar);
  }

  private buildLedScoreboard(x: number, z: number, brightGlow: boolean): void {
    const canvas = document.createElement('canvas');
    canvas.width = 256;
    canvas.height = 128;
    const texture = new THREE.CanvasTexture(canvas);
    this.scoreboardCanvases.push(canvas);
    this.scoreboardTextures.push(texture);

    const frameMat = new THREE.MeshStandardMaterial({
      color: 0x0b111c,
      roughness: 0.42,
      metalness: 0.35,
    });
    const standMat = new THREE.MeshStandardMaterial({
      color: 0x1e293b,
      roughness: 0.48,
      metalness: 0.45,
    });

    const frame = new THREE.Mesh(new THREE.BoxGeometry(1.68, 0.90, 0.16), frameMat);
    frame.position.set(x, 0.80, z);
    frame.castShadow = true;

    // Dual-leg freestanding tournament pedestal + wide floor plate
    for (const sx of [-0.48, 0.48]) {
      const leg = new THREE.Mesh(new THREE.BoxGeometry(0.11, 0.38, 0.14), standMat);
      leg.position.set(x + sx, 0.19, z);
      this.venueGroup.add(leg);
    }
    const basePlate = new THREE.Mesh(new THREE.BoxGeometry(1.36, 0.04, 0.34), standMat);
    basePlate.position.set(x, 0.02, z);

    const screen = new THREE.Mesh(
      new THREE.PlaneGeometry(1.54, 0.78),
      new THREE.MeshBasicMaterial({
        map: texture,
        toneMapped: !brightGlow,
      })
    );
    screen.position.set(x, 0.80, z + 0.088);

    this.venueGroup.add(frame, basePlate, screen);
  }

  /** Tournament arena depth props behind the far perimeter: broadcast TV cameras on tripods, dark architectural pillars, and back-wall tournament banners */
  private buildArenaDepthProps(isFinalsNight: boolean): void {
    // 1. Two courtside broadcast TV cameras on tripods (with lens hood + glowing red tally LED)
    const bodyMat = new THREE.MeshStandardMaterial({
      color: 0x111827,
      roughness: 0.38,
      metalness: 0.52,
    });
    const metalMat = new THREE.MeshStandardMaterial({
      color: 0x334155,
      roughness: 0.32,
      metalness: 0.72,
    });
    const lensGlassMat = new THREE.MeshStandardMaterial({
      color: 0x0f172a,
      roughness: 0.12,
      metalness: 0.85,
    });
    const tallyMat = new THREE.MeshBasicMaterial({
      color: 0xff1e38,
      toneMapped: false,
    });

    const camSpecs: Array<[number, number, number]> = [
      [-5.25, -9.18, 0.24],
      [5.25, -9.18, -0.24],
    ];
    for (const [cx, cz, yaw] of camSpecs) {
      const camGrp = new THREE.Group();
      camGrp.position.set(cx, 0, cz);
      camGrp.rotation.y = yaw;

      // 3 angled tripod legs + center column + fluid head
      for (let i = 0; i < 3; i++) {
        const a = (i / 3) * Math.PI * 2 + Math.PI / 6;
        const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.014, 0.011, 1.38, 8), metalMat);
        leg.position.set(Math.cos(a) * 0.11, 0.66, Math.sin(a) * 0.11);
        leg.rotation.z = Math.cos(a) * 0.14;
        leg.rotation.x = -Math.sin(a) * 0.14;
        camGrp.add(leg);
      }
      const col = new THREE.Mesh(new THREE.CylinderGeometry(0.022, 0.022, 0.34, 10), metalMat);
      col.position.y = 1.30;
      const head = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.09, 0.16), metalMat);
      head.position.y = 1.46;
      camGrp.add(col, head);

      // Broadcast camera housing + top handle + side monitor
      const body = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.21, 0.44), bodyMat);
      body.position.set(0, 1.60, 0.02);
      body.castShadow = true;
      const handle = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.04, 0.26), metalMat);
      handle.position.set(0, 1.74, 0.01);
      const lensBarrel = new THREE.Mesh(
        new THREE.CylinderGeometry(0.055, 0.062, 0.24, 12),
        bodyMat
      );
      lensBarrel.rotation.x = Math.PI / 2;
      lensBarrel.position.set(0, 1.59, 0.32);
      const lensHood = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.14, 0.11), bodyMat);
      lensHood.position.set(0, 1.59, 0.46);
      const lensGlass = new THREE.Mesh(new THREE.CylinderGeometry(0.048, 0.048, 0.01, 12), lensGlassMat);
      lensGlass.rotation.x = Math.PI / 2;
      lensGlass.position.set(0, 1.59, 0.515);

      // Tiny glowing red tally LED on top front of camera
      const tallyLed = new THREE.Mesh(new THREE.SphereGeometry(0.018, 8, 8), tallyMat);
      tallyLed.position.set(0, 1.72, 0.21);

      camGrp.add(body, handle, lensBarrel, lensHood, lensGlass, tallyLed);
      this.venueGroup.add(camGrp);
    }

    // 2. Architectural dark arena pillars & overhead back truss beam
    const pillarMat = new THREE.MeshStandardMaterial({
      color: isFinalsNight ? 0x0d1320 : 0x1b2434,
      roughness: 0.78,
      metalness: 0.25,
    });
    const ribMat = new THREE.MeshStandardMaterial({
      color: isFinalsNight ? 0x1e293b : 0x2c384e,
      roughness: 0.55,
      metalness: 0.45,
    });

    for (const px of [-11.5, -6.9, -2.3, 2.3, 6.9, 11.5]) {
      const pillar = new THREE.Mesh(new THREE.BoxGeometry(0.68, 12.0, 0.78), pillarMat);
      pillar.position.set(px, 6.0, -15.35);
      const rib = new THREE.Mesh(new THREE.BoxGeometry(0.16, 12.0, 0.84), ribMat);
      rib.position.set(px, 6.0, -15.32);
      this.venueGroup.add(pillar, rib);
    }
    for (const pz of [-7.5, 0.0, 7.5]) {
      const sidePillar = new THREE.Mesh(new THREE.BoxGeometry(0.75, 11.0, 0.68), pillarMat);
      sidePillar.position.set(-11.4, 5.5, pz);
      this.venueGroup.add(sidePillar);
    }

    const upperTruss = new THREE.Mesh(new THREE.BoxGeometry(28.0, 0.48, 0.62), ribMat);
    upperTruss.position.set(0, 8.35, -14.95);
    this.venueGroup.add(upperTruss);

    // 3. Large overhead/back-wall tournament banners ("ISLAND OPEN · TOKYO ARENA")
    const mainBannerTex = this.createArenaBannerTexture(
      'ISLAND OPEN · TOKYO ARENA',
      isFinalsNight ? 'CHAMPIONSHIP FINALS NIGHT' : 'CENTRE COURT · SUPER 750',
      isFinalsNight
    );
    const mainBannerMat = new THREE.MeshStandardMaterial({
      map: mainBannerTex,
      emissive: 0xffffff,
      emissiveMap: mainBannerTex,
      emissiveIntensity: isFinalsNight ? 0.36 : 0.44,
      roughness: 0.72,
    });
    const mainBanner = new THREE.Mesh(new THREE.PlaneGeometry(10.8, 1.65), mainBannerMat);
    mainBanner.position.set(0, 6.65, -14.88);
    this.venueGroup.add(mainBanner);

    const wingBannerTex = this.createArenaBannerTexture(
      'ISLAND OPEN',
      'TOKYO ARENA',
      isFinalsNight
    );
    const wingBannerMat = new THREE.MeshStandardMaterial({
      map: wingBannerTex,
      emissive: 0xffffff,
      emissiveMap: wingBannerTex,
      emissiveIntensity: isFinalsNight ? 0.28 : 0.36,
      roughness: 0.75,
    });
    for (const bx of [-9.1, 9.1]) {
      const wing = new THREE.Mesh(new THREE.PlaneGeometry(5.6, 1.35), wingBannerMat);
      wing.position.set(bx, 6.65, -14.88);
      this.venueGroup.add(wing);
    }
  }

  /** Dense, natural, varied seated spectator stands closely matching the Threads arena crowd! */
  private buildSpectatorStands(isFinalsNight: boolean): void {
    const riserMat = new THREE.MeshStandardMaterial({
      color: isFinalsNight ? 0x101622 : 0x1f2736,
      roughness: 0.88,
    });

    // Far stands (6 tiers starting close behind perimeter boards, wide enough to fill diagonal views)
    for (let row = 0; row < 6; row++) {
      const step = new THREE.Mesh(new THREE.BoxGeometry(28, 0.68, 0.96), riserMat);
      step.position.set(1.2, 0.68 + row * 0.66, -9.85 - row * 0.92);
      this.venueGroup.add(step);
    }
    // Left sideline stands (5 tiers)
    for (let row = 0; row < 5; row++) {
      const step = new THREE.Mesh(new THREE.BoxGeometry(0.96, 0.68, 21), riserMat);
      step.position.set(-6.65 - row * 0.92, 0.68 + row * 0.66, -0.2);
      this.venueGroup.add(step);
    }

    // Seeded pseudo-random helper so crowd layout looks organic yet stable
    let seed = 1337;
    const rand = () => {
      seed = (seed * 16807) % 2147483647;
      return (seed - 1) / 2147483646;
    };

    this.spectators = [];
    for (let row = 0; row < 6; row++) {
      for (let col = -9.6; col <= 12.4; col += 0.68) {
        if (rand() < 0.11) continue;
        this.spectators.push({
          basePos: new THREE.Vector3(
            col + (rand() - 0.5) * 0.24,
            1.20 + row * 0.66,
            -9.78 - row * 0.92 + (rand() - 0.5) * 0.12
          ),
          yaw: (rand() - 0.5) * 0.26,
          leanPitch: 0.05 + (rand() - 0.5) * 0.14,
          leanRoll: (rand() - 0.5) * 0.10,
          scale: 0.90 + rand() * 0.18,
          phase: rand() * Math.PI * 2,
          jumpBoost: 0.55 + rand() * 0.75,
        });
      }
    }
    for (let row = 0; row < 5; row++) {
      for (let z = -8.6; z <= 7.8; z += 0.68) {
        if (rand() < 0.14) continue;
        this.spectators.push({
          basePos: new THREE.Vector3(
            -6.58 - row * 0.92 + (rand() - 0.5) * 0.12,
            1.20 + row * 0.66,
            z + (rand() - 0.5) * 0.24
          ),
          yaw: Math.PI / 2 + (rand() - 0.5) * 0.26,
          leanPitch: 0.05 + (rand() - 0.5) * 0.14,
          leanRoll: (rand() - 0.5) * 0.10,
          scale: 0.90 + rand() * 0.18,
          phase: rand() * Math.PI * 2,
          jumpBoost: 0.55 + rand() * 0.75,
        });
      }
    }

    const count = this.spectators.length;
    const bodyGeo = new THREE.CapsuleGeometry(0.145, 0.24, 6, 10);
    const legsGeo = new THREE.BoxGeometry(0.28, 0.16, 0.28);
    const headGeo = new THREE.SphereGeometry(0.115, 10, 8);
    const hairGeo = new THREE.SphereGeometry(0.124, 10, 8, 0, Math.PI * 2, 0, Math.PI * 0.64);
    const armGeo = new THREE.CapsuleGeometry(0.038, 0.26, 5, 8);

    const whiteBaseMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.82 });

    this.crowdBodies = new THREE.InstancedMesh(bodyGeo, whiteBaseMat, count);
    this.crowdLegs = new THREE.InstancedMesh(legsGeo, whiteBaseMat, count);
    this.crowdHeads = new THREE.InstancedMesh(headGeo, whiteBaseMat, count);
    this.crowdHair = new THREE.InstancedMesh(hairGeo, whiteBaseMat, count);
    this.crowdArmsL = new THREE.InstancedMesh(armGeo, whiteBaseMat, count);
    this.crowdArmsR = new THREE.InstancedMesh(armGeo, whiteBaseMat, count);

    // Rich, atmospheric muted tournament wardrobe matching Threads audience!
    const shirtPalette = isFinalsNight
      ? [0x2c364c, 0x3f4a5e, 0x572631, 0x1e3a5f, 0x3f3f46, 0x364d42, 0x6b343e, 0x4b5563]
      : [
          0x3b6ea5, 0x9f3a3e, 0x3f7a68, 0xc2854c, 0x4b5563, 0xd6d3d1,
          0x526079, 0x8b4557, 0x4d6b53, 0xb85d43, 0x2c4c7e, 0xe5e7eb,
        ];
    const pantsPalette = [0x1e293b, 0x111827, 0x334155, 0x27272a, 0x3f3f46];
    const skinPalette = [0xf5cfb5, 0xeec1a2, 0xe0ac8b, 0xf7d8c2, 0xd29978];
    const hairPalette = [0x18181b, 0x27201c, 0x452c1e, 0x6b442a, 0x3f3f46, 0x9ca3af, 0x7c3f23];

    const col = new THREE.Color();
    for (let i = 0; i < count; i++) {
      const shirtHex = shirtPalette[Math.floor(rand() * shirtPalette.length)];
      col.setHex(shirtHex);
      this.crowdBodies.setColorAt(i, col);
      this.crowdArmsL.setColorAt(i, col);
      this.crowdArmsR.setColorAt(i, col);

      col.setHex(pantsPalette[Math.floor(rand() * pantsPalette.length)]);
      this.crowdLegs.setColorAt(i, col);

      col.setHex(skinPalette[Math.floor(rand() * skinPalette.length)]);
      this.crowdHeads.setColorAt(i, col);

      col.setHex(hairPalette[Math.floor(rand() * hairPalette.length)]);
      this.crowdHair.setColorAt(i, col);
    }

    this.crowdBodies.instanceColor!.needsUpdate = true;
    this.crowdLegs.instanceColor!.needsUpdate = true;
    this.crowdHeads.instanceColor!.needsUpdate = true;
    this.crowdHair.instanceColor!.needsUpdate = true;
    this.crowdArmsL.instanceColor!.needsUpdate = true;
    this.crowdArmsR.instanceColor!.needsUpdate = true;

    this.venueGroup.add(
      this.crowdBodies,
      this.crowdLegs,
      this.crowdHeads,
      this.crowdHair,
      this.crowdArmsL,
      this.crowdArmsR
    );
    this.updateCrowdTransforms(0);
  }

  public triggerCelebration(winner: 'near' | 'far'): void {
    this.celebrationType = winner;
    this.celebrateTimer = 2.25;
  }

  public updateScoreboards(
    nearPts: number,
    farPts: number,
    nearSets: number,
    farSets: number
  ): void {
    this.lastScoreState = { nearPts, farPts, nearSets, farSets };
    for (let i = 0; i < this.scoreboardCanvases.length; i++) {
      const canvas = this.scoreboardCanvases[i];
      const ctx = canvas.getContext('2d');
      if (!ctx) continue;

      ctx.fillStyle = '#090d14';
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      ctx.strokeStyle = '#334155';
      ctx.lineWidth = 4;
      ctx.strokeRect(4, 4, canvas.width - 8, canvas.height - 8);

      ctx.fillStyle = '#38bdf8';
      ctx.font = 'bold 20px monospace';
      ctx.fillText('JPN', 18, 46);
      ctx.fillStyle = '#facc15';
      ctx.font = 'bold 34px monospace';
      ctx.fillText(String(nearSets), 110, 50);
      ctx.fillStyle = '#ef4444';
      ctx.font = 'bold 42px monospace';
      ctx.fillText(String(nearPts).padStart(2, '0'), 174, 52);

      ctx.fillStyle = '#1e293b';
      ctx.fillRect(14, 63, canvas.width - 28, 2);

      ctx.fillStyle = '#e2e8f0';
      ctx.font = 'bold 20px monospace';
      ctx.fillText('OPP', 18, 102);
      ctx.fillStyle = '#facc15';
      ctx.font = 'bold 34px monospace';
      ctx.fillText(String(farSets), 110, 106);
      ctx.fillStyle = '#f59e0b';
      ctx.font = 'bold 42px monospace';
      ctx.fillText(String(farPts).padStart(2, '0'), 174, 108);

      this.scoreboardTextures[i].needsUpdate = true;
    }
  }

  public update(dt: number, elapsed: number, shuttlePos: THREE.Vector3): void {
    if (this.celebrateTimer > 0) {
      this.celebrateTimer = Math.max(0, this.celebrateTimer - dt);
      if (this.celebrateTimer === 0) this.celebrationType = 'none';
    }

    // Localized 3D net wave deformation when shuttle hits/clips the net!
    if (this.netMesh && this.netBasePositions && this.netWaveTimer > 0) {
      this.netWaveTimer = Math.max(0, this.netWaveTimer - dt);
      const posAttr = this.netMesh.geometry.getAttribute('position') as THREE.BufferAttribute;
      const decay = this.netWaveTimer / 0.52;
      const phase = (0.52 - this.netWaveTimer) * 42;

      for (let i = 0; i < posAttr.count; i++) {
        const bx = this.netBasePositions[i * 3];
        const by = this.netBasePositions[i * 3 + 1];
        // Posts at ±POST_X are pinned rigid; wave attenuates cleanly with distance from contact X
        const postPin = 1 - Math.pow(Math.min(1, Math.abs(bx) / COURT.POST_X), 4);
        const distFromHit = Math.abs(bx - this.netWaveCenterX);
        const spatialEnv = Math.exp(-distFromHit * 1.15) * postPin;
        const wz =
          decay > 0.001
            ? Math.sin(phase - distFromHit * 4.2) * 0.095 * decay * spatialEnv
            : 0;
        posAttr.setXYZ(i, bx, by, wz);
      }
      posAttr.needsUpdate = true;
      if (this.netTapeMesh) {
        this.netTapeMesh.position.z = Math.sin(phase) * 0.025 * decay;
      }
    }

    if (this.umpireHead) {
      const targetYaw = THREE.MathUtils.clamp(-shuttlePos.z * 0.09, -0.58, 0.58);
      this.umpireHead.rotation.y += (targetYaw - this.umpireHead.rotation.y) * Math.min(1, dt * 6);
    }

    if (this.coachRig) {
      if (this.celebrationType === 'near' && this.celebrateTimer > 0) {
        const cheer = Math.sin(elapsed * 13) * 0.16;
        this.coachRig.leftArm.rotation.x = -2.75 + cheer;
        this.coachRig.leftArm.rotation.z = 0.28;
        this.coachRig.rightArm.rotation.x = -2.75 - cheer;
        this.coachRig.rightArm.rotation.z = -0.28;
      } else {
        this.coachRig.leftArm.rotation.x +=
          (-0.55 - this.coachRig.leftArm.rotation.x) * Math.min(1, dt * 5);
        this.coachRig.rightArm.rotation.x +=
          (-0.55 - this.coachRig.rightArm.rotation.x) * Math.min(1, dt * 5);
        this.coachRig.leftArm.rotation.z *= 0.9;
        this.coachRig.rightArm.rotation.z *= 0.9;
      }
    }

    if (this.crowdBodies) {
      this.updateCrowdTransforms(elapsed);
    }

    this.adBoards?.update(dt);

    for (const p of this.petals) {
      p.mesh.position.x += (p.vx + Math.sin(elapsed * 1.4 + p.rotSpeed) * 0.25) * dt;
      p.mesh.position.y += p.vy * dt;
      p.mesh.position.z += p.vz * dt;
      p.mesh.rotation.x += p.rotSpeed * dt;
      p.mesh.rotation.y += p.rotSpeed * 0.7 * dt;
      if (p.mesh.position.y < 0.05 || p.mesh.position.x > 10) {
        p.mesh.position.set(
          -9 + Math.random() * 14,
          5.5 + Math.random() * 3,
          (Math.random() - 0.5) * 16
        );
      }
    }
  }

  private updateCrowdTransforms(elapsed: number): void {
    if (
      !this.crowdBodies ||
      !this.crowdLegs ||
      !this.crowdHeads ||
      !this.crowdHair ||
      !this.crowdArmsL ||
      !this.crowdArmsR
    ) {
      return;
    }
    const cheering = this.celebrateTimer > 0;
    const cheerStrength = cheering ? Math.min(1, this.celebrateTimer * 1.2) : 0;

    for (let i = 0; i < this.spectators.length; i++) {
      const s = this.spectators[i];
      const sc = s.scale;
      const bounce = cheering
        ? Math.abs(Math.sin(elapsed * 8.2 + s.phase)) * 0.14 * s.jumpBoost * cheerStrength
        : Math.sin(elapsed * 1.7 + s.phase) * 0.012;

      const cosY = Math.cos(s.yaw);
      const sinY = Math.sin(s.yaw);

      // Seated thighs/lap on bench
      this.dummy.position.set(
        s.basePos.x + sinY * 0.11,
        s.basePos.y - 0.16,
        s.basePos.z + cosY * 0.11
      );
      this.dummy.rotation.set(0, s.yaw, 0);
      this.dummy.scale.setScalar(sc);
      this.dummy.updateMatrix();
      this.crowdLegs.setMatrixAt(i, this.dummy.matrix);

      // Torso
      this.dummy.position.set(s.basePos.x, s.basePos.y + bounce, s.basePos.z);
      this.dummy.rotation.set(s.leanPitch, s.yaw, s.leanRoll);
      this.dummy.scale.setScalar(sc);
      this.dummy.updateMatrix();
      this.crowdBodies.setMatrixAt(i, this.dummy.matrix);

      // Head + Hair
      this.dummy.position.set(s.basePos.x, s.basePos.y + 0.34 * sc + bounce, s.basePos.z);
      this.dummy.rotation.set(0, s.yaw + Math.sin(elapsed * 0.9 + s.phase) * 0.12, 0);
      this.dummy.scale.setScalar(sc);
      this.dummy.updateMatrix();
      this.crowdHeads.setMatrixAt(i, this.dummy.matrix);

      this.dummy.position.set(s.basePos.x, s.basePos.y + 0.355 * sc + bounce, s.basePos.z);
      this.dummy.updateMatrix();
      this.crowdHair.setMatrixAt(i, this.dummy.matrix);

      // Arms (natural resting pose, or staggered raised cheers!)
      const activeCheer = cheering && s.jumpBoost > 0.72;
      const armRaise = activeCheer ? Math.PI * 0.84 * cheerStrength : 0.35;
      const sideOffset = 0.19 * sc;

      this.dummy.position.set(
        s.basePos.x - cosY * sideOffset,
        s.basePos.y + 0.06 * sc + bounce + (activeCheer ? 0.16 * cheerStrength : 0),
        s.basePos.z + sinY * sideOffset
      );
      this.dummy.rotation.set(-armRaise, s.yaw, activeCheer ? 0.22 : -0.08);
      this.dummy.scale.setScalar(sc);
      this.dummy.updateMatrix();
      this.crowdArmsL.setMatrixAt(i, this.dummy.matrix);

      this.dummy.position.set(
        s.basePos.x + cosY * sideOffset,
        s.basePos.y + 0.06 * sc + bounce + (activeCheer ? 0.16 * cheerStrength : 0),
        s.basePos.z - sinY * sideOffset
      );
      this.dummy.rotation.set(-armRaise, s.yaw, activeCheer ? -0.22 : 0.08);
      this.dummy.updateMatrix();
      this.crowdArmsR.setMatrixAt(i, this.dummy.matrix);
    }

    this.crowdBodies.instanceMatrix.needsUpdate = true;
    this.crowdLegs.instanceMatrix.needsUpdate = true;
    this.crowdHeads.instanceMatrix.needsUpdate = true;
    this.crowdHair.instanceMatrix.needsUpdate = true;
    this.crowdArmsL.instanceMatrix.needsUpdate = true;
    this.crowdArmsR.instanceMatrix.needsUpdate = true;
  }

  // --- Procedural Textures ---
  private createMatteSurfaceTexture(baseHex: string, noiseAmp: number): THREE.CanvasTexture {
    const c = document.createElement('canvas');
    c.width = 256;
    c.height = 256;
    const ctx = c.getContext('2d')!;
    ctx.fillStyle = baseHex;
    ctx.fillRect(0, 0, 256, 256);

    const img = ctx.getImageData(0, 0, 256, 256);
    const d = img.data;
    let s = 4242;
    for (let i = 0; i < d.length; i += 4) {
      s = (s * 16807) % 2147483647;
      const n = ((s / 2147483647) - 0.5) * noiseAmp;
      d[i] = Math.max(0, Math.min(255, d[i] + n));
      d[i + 1] = Math.max(0, Math.min(255, d[i + 1] + n));
      d[i + 2] = Math.max(0, Math.min(255, d[i + 2] + n));
    }
    ctx.putImageData(img, 0, 0);
    const tex = new THREE.CanvasTexture(c);
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.repeat.set(10, 10);
    return tex;
  }

  /** Subtle procedural PVC court-mat micro-grain roughness/bump texture for realistic overhead spotlight sheen */
  private createCourtMicroGrainTexture(): THREE.CanvasTexture {
    const c = document.createElement('canvas');
    c.width = 256;
    c.height = 256;
    const ctx = c.getContext('2d')!;
    const img = ctx.createImageData(256, 256);
    const d = img.data;
    let s = 9187;
    for (let y = 0; y < 256; y++) {
      for (let x = 0; x < 256; x++) {
        s = (s * 16807) % 2147483647;
        const fine = (s / 2147483647 - 0.5) * 44;
        // Subtle synthetic pebble micro-pattern + faint broad sheen roll
        const pebble = Math.sin(x * 0.78) * Math.cos(y * 0.78) * 14;
        const broad = Math.sin((x + y) * 0.049) * 10;
        const v = Math.max(96, Math.min(242, Math.round(176 + fine + pebble + broad)));
        const idx = (y * 256 + x) * 4;
        d[idx] = v;
        d[idx + 1] = v;
        d[idx + 2] = v;
        d[idx + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    const tex = new THREE.CanvasTexture(c);
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.anisotropy = 4;
    return tex;
  }

  /** Wide tournament back-wall arena banner texture ("ISLAND OPEN · TOKYO ARENA") */
  private createArenaBannerTexture(
    title: string,
    subtitle: string,
    isFinalsNight: boolean
  ): THREE.CanvasTexture {
    const c = document.createElement('canvas');
    c.width = 1024;
    c.height = 192;
    const ctx = c.getContext('2d')!;

    const grad = ctx.createLinearGradient(0, 0, 1024, 0);
    if (isFinalsNight) {
      grad.addColorStop(0, '#120816');
      grad.addColorStop(0.5, '#2b0d22');
      grad.addColorStop(1, '#120816');
    } else {
      grad.addColorStop(0, '#0b1c26');
      grad.addColorStop(0.5, '#123836');
      grad.addColorStop(1, '#0b1c26');
    }
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 1024, 192);

    const accent = isFinalsNight ? '#e11d48' : '#10b981';
    const gold = '#f8d77a';
    ctx.fillStyle = accent;
    ctx.fillRect(0, 0, 1024, 8);
    ctx.fillRect(0, 184, 1024, 8);

    // Subtle geometric diagonal accent stripes at edges
    ctx.fillStyle = 'rgba(255, 255, 255, 0.05)';
    for (let x = -40; x < 180; x += 26) {
      ctx.beginPath();
      ctx.moveTo(x, 192);
      ctx.lineTo(x + 14, 192);
      ctx.lineTo(x + 56, 0);
      ctx.lineTo(x + 42, 0);
      ctx.closePath();
      ctx.fill();
    }
    for (let x = 840; x < 1060; x += 26) {
      ctx.beginPath();
      ctx.moveTo(x, 192);
      ctx.lineTo(x + 14, 192);
      ctx.lineTo(x + 56, 0);
      ctx.lineTo(x + 42, 0);
      ctx.closePath();
      ctx.fill();
    }

    ctx.fillStyle = '#f8fafc';
    ctx.font = '900 54px "Inter", "Noto Sans JP", system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(title, 512, 78);

    ctx.fillStyle = gold;
    ctx.font = '700 26px "Inter", "Noto Sans JP", system-ui, sans-serif';
    ctx.fillText(subtitle, 512, 138);

    const tex = new THREE.CanvasTexture(c);
    tex.anisotropy = 4;
    return tex;
  }

  private createFloorTextTexture(
    text: string,
    w: number,
    h: number,
    fontSize: number,
    color: string
  ): THREE.CanvasTexture {
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const ctx = c.getContext('2d')!;
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = color;
    ctx.font = `900 ${fontSize}px "Inter", "Noto Sans JP", system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, w / 2, h / 2);
    const tex = new THREE.CanvasTexture(c);
    tex.anisotropy = 4;
    return tex;
  }

  private createBannerTexture(text: string, bg: string, fg: string): THREE.CanvasTexture {
    const c = document.createElement('canvas');
    c.width = 512;
    c.height = 128;
    const ctx = c.getContext('2d')!;
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, 512, 128);
    ctx.fillStyle = 'rgba(255,255,255,0.08)';
    ctx.fillRect(0, 0, 512, 8);
    ctx.fillStyle = fg;
    ctx.font = '800 42px "Inter", "Noto Sans JP", system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, 256, 66);
    const tex = new THREE.CanvasTexture(c);
    tex.anisotropy = 4;
    return tex;
  }

  /** Ultra-fine, translucent dark-cord badminton mesh matching the delicate net in Threads video! */
  private createFineNetTexture(): THREE.CanvasTexture {
    const c = document.createElement('canvas');
    c.width = 1024;
    c.height = 256;
    const ctx = c.getContext('2d')!;
    ctx.clearRect(0, 0, 1024, 256);

    // Subtle dark translucent backing tint + ultra-crisp fine mesh cords
    ctx.fillStyle = 'rgba(18, 22, 30, 0.14)';
    ctx.fillRect(0, 0, 1024, 256);

    ctx.strokeStyle = 'rgba(235, 240, 248, 0.34)';
    ctx.lineWidth = 1.1;
    for (let x = 0; x <= 1024; x += 10) {
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, 256);
      ctx.stroke();
    }
    for (let y = 0; y <= 256; y += 10) {
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(1024, y);
      ctx.stroke();
    }

    // Bottom tension hem rope
    ctx.fillStyle = 'rgba(255, 255, 255, 0.55)';
    ctx.fillRect(0, 250, 1024, 6);

    const tex = new THREE.CanvasTexture(c);
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.anisotropy = 4;
    return tex;
  }

  private createWoodTexture(baseHex: string, plankHex: string): THREE.CanvasTexture {
    const c = document.createElement('canvas');
    c.width = 512;
    c.height = 512;
    const ctx = c.getContext('2d')!;
    ctx.fillStyle = baseHex;
    ctx.fillRect(0, 0, 512, 512);
    const plankW = 32;
    for (let x = 0; x < 512; x += plankW) {
      ctx.fillStyle = (x / plankW) % 2 === 0 ? baseHex : plankHex;
      ctx.fillRect(x, 0, plankW - 1, 512);
      ctx.fillStyle = 'rgba(70, 35, 10, 0.14)';
      ctx.fillRect(x, 0, 1, 512);
    }
    const tex = new THREE.CanvasTexture(c);
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.repeat.set(8, 8);
    return tex;
  }
}
