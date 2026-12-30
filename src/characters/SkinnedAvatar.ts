import * as THREE from 'three';
import { CharacterPalette } from '../types';
import { AthleteMatOptions, createAthleteMat } from './CelMaterial';
import { AvatarClipKey, LAYER_BONES, LayerBone, buildAvatarClips } from './AvatarClips';
import { motionOn } from './MotionConfig';
import { RACKET_ARM_LIMITS } from './ArmLimits';
import { limitConeTwist, limitFlexDeviation, quatFromRotVec, quatToRotVec, swingTwist, twistAngle, wrapPi } from './SwingTwist';

/**
 * Code-generated rigged athlete (THREE.Bone skeleton + SkinnedMeshes, no external asset / licence).
 *
 * Layering, evaluated every frame after the procedural motion rig has finished its own pose,
 * stroke timeline, racket-contact IK and world-space foot-lock leg IK:
 *
 *   1. Retarget  - each skeleton bone copies the local transform of its procedural joint (the bind
 *                  pose was generated in the procedural rig's rest frame, so the mapping is 1:1).
 *   2. Mixer     - an AnimationMixer plays authored stroke / locomotion clips keyed to the stroke
 *                  phase (0 = stroke start, 0.5 = shuttle contact, 1 = recovered). The clips animate
 *                  the bones the primitive rig never had (spine/chest split, neck, clavicles,
 *                  non-racket arm & hand) and are composed on top of the retargeted pose as deltas.
 *   3. Correction - an analytic two-bone IK re-solves the racket arm so the skinned hand lands
 *                  exactly on the procedural wrist (position + orientation). The racket stays parented
 *                  to the procedural wrist, so the visible contact point and the swing trail are
 *                  unchanged and physics (getRacketHitOrigin) is untouched. Legs are pure copies of the
 *                  foot-locked IK legs, so the shoes stay planted exactly where the old feet were.
 *                  With motion feature M4 on (MotionConfig), the correction also keeps the procedural
 *                  arm's twist about each bone's long axis (swing-twist transfer: shoulder internal /
 *                  external rotation on the upper arm, pronation on the forearm, shared ~50% with a
 *                  forearm twist bone so the wrist no longer wraps like a candy wrapper) and applies
 *                  generous joint limits (ArmLimits.ts). With M4 off the twist bone stays at identity
 *                  (rigid with the forearm) and the legacy solve runs unchanged.
 */

export interface AvatarRigRefs {
  root: THREE.Group;
  bodyPivot: THREE.Group;
  torso: THREE.Group;
  headGroup: THREE.Group;
  leftShoulder: THREE.Group;
  leftElbow: THREE.Group;
  rightShoulder: THREE.Group;
  rightElbow: THREE.Group;
  rightWrist: THREE.Group;
  leftHip: THREE.Group;
  leftKnee: THREE.Group;
  leftAnkle: THREE.Group;
  rightHip: THREE.Group;
  rightKnee: THREE.Group;
  rightAnkle: THREE.Group;
  ponytailPivot: THREE.Group | null;
  skirtGroup: THREE.Group | null;
  racketGroup: THREE.Group;
}

export interface AvatarDrive {
  clip: AvatarClipKey | null;
  /** 0..1 position inside the clip (stroke phase / cycle phase) */
  phase: number;
  /** Faster cross-fade for strokes */
  fast: boolean;
}

/** Bind-pose (rest) height of the pelvis pivot, identical to ProceduralCharacter.buildRig() */
const PELVIS_REST_Y = 0.82;

type BoneName =
  | 'hips'
  | 'spine'
  | 'chest'
  | 'neck'
  | 'head'
  | 'clavL'
  | 'upperL'
  | 'foreL'
  | 'handL'
  | 'clavR'
  | 'upperR'
  | 'foreR'
  | 'handR'
  | 'thighL'
  | 'shinL'
  | 'footL'
  | 'thighR'
  | 'shinR'
  | 'footR'
  | 'skirt'
  /** M4: racket-forearm twist bone (child of foreR, halfway to the wrist; identity when M4 is off) */
  | 'foreTwistR';

type Influence = Array<[BoneName, number]>;

interface Ring {
  /** ring centre */
  c: THREE.Vector3;
  /** half-width along the first in-plane axis (+ / - side) */
  ru: number;
  ruN?: number;
  /** half-depth along the second in-plane axis (+ / - side) */
  rv: number;
  rvN?: number;
}

type MatKey =
  | 'skin'
  | 'jersey'
  | 'trim'
  | 'wristband'
  | 'bottom'
  | 'bottomTrim'
  | 'sock'
  | 'shoe'
  | 'sole'
  | 'accent';

interface UvRange {
  u0?: number;
  u1?: number;
  v0?: number;
  v1?: number;
}

interface GeoAccum {
  pos: number[];
  uv: number[];
  idx: number[];
  si: number[];
  sw: number[];
}

/** Smoothstep from a (0) to b (1); works for a > b too */
function ss(x: number, a: number, b: number): number {
  const t = THREE.MathUtils.clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
}

/** Catmull-Rom sampling of a 1D table [x, ...values] at x (table sorted by x ascending) */
function sampleTable(table: number[][], x: number, col: number): number {
  const n = table.length;
  if (x <= table[0][0]) return table[0][col];
  if (x >= table[n - 1][0]) return table[n - 1][col];
  let i = 0;
  while (i < n - 2 && table[i + 1][0] < x) i++;
  const p1 = table[i];
  const p2 = table[i + 1];
  const p0 = table[Math.max(0, i - 1)];
  const p3 = table[Math.min(n - 1, i + 2)];
  const t = (x - p1[0]) / (p2[0] - p1[0]);
  const v0 = p0[col];
  const v1 = p1[col];
  const v2 = p2[col];
  const v3 = p3[col];
  const t2 = t * t;
  const t3 = t2 * t;
  return 0.5 * (2 * v1 + (-v0 + v2) * t + (2 * v0 - 5 * v1 + 4 * v2 - v3) * t2 + (-v0 + 3 * v1 - 3 * v2 + v3) * t3);
}

const _v1 = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _v4 = new THREE.Vector3();
const _v5 = new THREE.Vector3();
const _q1 = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _q3 = new THREE.Quaternion();
const _qProc = new THREE.Quaternion();
// M4 solver scratch
const _m4q1 = new THREE.Quaternion();
const _m4q2 = new THREE.Quaternion();
const _m4q3 = new THREE.Quaternion();
const _m4q4 = new THREE.Quaternion();
const _m4q5 = new THREE.Quaternion();
const _m4rv = { x: 0, y: 0, z: 0 };

export class SkinnedAvatar {
  /** Debug telemetry: residual distance between skinned hand and procedural wrist (m) */
  public static stats = { frames: 0, sumHandErr: 0, maxHandErr: 0 };
  /** Debug telemetry (M4): how often each racket-arm joint limit acted (counters only, no logging) */
  public static m4Stats = { frames: 0, shoulder: 0, elbow: 0, wrist: 0, foreTwistCap: 0 };

  public readonly group = new THREE.Group();
  private readonly rig: AvatarRigRefs;
  private readonly palette: CharacterPalette;
  private readonly bones = new Map<BoneName, THREE.Bone>();
  private readonly boneOrder: BoneName[] = [];
  private readonly meshes: THREE.SkinnedMesh[] = [];
  private readonly geometries: THREE.BufferGeometry[] = [];
  private readonly materials: THREE.Material[] = [];
  private readonly textures: THREE.Texture[] = [];
  private readonly accum = new Map<MatKey, GeoAccum>();
  private headClone: THREE.Object3D | null = null;
  /** M10: racket-hand thumb (moves onto the back bevel for the backhand grip) */
  private rightThumb: THREE.Mesh | null = null;
  private ponytailClone: THREE.Object3D | null = null;
  private proceduralMeshes: THREE.Mesh[] = [];

  // Animation layer
  private readonly layerRoot = new THREE.Object3D();
  private readonly layerNodes = new Map<LayerBone, THREE.Object3D>();
  private readonly mixer: THREE.AnimationMixer;
  private readonly actions = new Map<AvatarClipKey, THREE.AnimationAction>();
  private readonly weights = new Map<AvatarClipKey, number>();
  private readonly phases = new Map<AvatarClipKey, number>();
  /** Replay override of the layer deltas (null = live mixer output) */
  private replayLayer: number[] | null = null;

  // M4 racket-arm frames (bone-local), filled once after the skeleton is built
  /** upper-arm long axis (unit, upperR local) */
  private readonly axisUpperR = new THREE.Vector3(0, -1, 0);
  /** forearm long axis (unit, foreR local; also the hand's twist axis) */
  private readonly axisForeR = new THREE.Vector3(0, -1, 0);
  /** wrist flexion axis (hand local X, orthogonalised to the forearm axis) */
  private readonly wristFlexAxisR = new THREE.Vector3(1, 0, 0);
  /** wrist deviation axis (hand local Z) */
  private readonly wristDevAxisR = new THREE.Vector3(0, 0, 1);
  /** shoulder swing-cone reference orientation (clavR local): rest arm rotated onto the cone centre */
  private readonly shoulderRefR = new THREE.Quaternion();
  /** last forearm twist (rad), to keep the twist branch continuous past +-180 deg */
  private foreTwistPrev = 0;

  constructor(rig: AvatarRigRefs, palette: CharacterPalette) {
    this.rig = rig;
    this.palette = palette;
    this.group.name = 'skinned-avatar';
    if (typeof window !== 'undefined' && new URLSearchParams(window.location.search).has('charfail')) {
      throw new Error('forced failure (?charfail)');
    }

    this.buildSkeleton();
    this.initArmFrames();
    this.buildBody();
    this.buildRigidParts();
    this.finalizeMeshes();

    // AnimationMixer layer on proxy nodes (their quaternions are deltas composed onto the bones)
    for (const name of LAYER_BONES) {
      const node = new THREE.Object3D();
      node.name = name;
      this.layerRoot.add(node);
      this.layerNodes.set(name, node);
    }
    this.mixer = new THREE.AnimationMixer(this.layerRoot);
    const clips = buildAvatarClips();
    for (const [key, clip] of clips) {
      const action = this.mixer.clipAction(clip);
      action.setLoop(THREE.LoopRepeat, Infinity);
      action.timeScale = 0; // time is set explicitly from the stroke phase every frame
      action.setEffectiveWeight(0);
      action.play();
      this.actions.set(key, action);
      this.weights.set(key, 0);
      this.phases.set(key, 0);
    }

    // Collect the primitive meshes that the skinned body replaces (racket stays visible)
    const racketMeshes = new Set<THREE.Object3D>();
    rig.racketGroup.traverse((o) => racketMeshes.add(o));
    rig.bodyPivot.traverse((o) => {
      if ((o as THREE.Mesh).isMesh && !racketMeshes.has(o)) this.proceduralMeshes.push(o as THREE.Mesh);
    });

    this.validate();
  }

  /** Show the skinned body (true) or the original primitive body (false) */
  public setActive(active: boolean): void {
    this.group.visible = active;
    for (const m of this.proceduralMeshes) m.visible = !active;
  }

  public dispose(): void {
    for (const m of this.meshes) m.geometry.dispose();
    for (const g of this.geometries) g.dispose();
    for (const m of this.materials) m.dispose();
    for (const t of this.textures) t.dispose();
    this.mixer.stopAllAction();
  }

  // ---------------------------------------------------------------------------------------------
  // Skeleton
  // ---------------------------------------------------------------------------------------------

  private addBone(name: BoneName, parent: BoneName | null, offset: THREE.Vector3): THREE.Bone {
    const b = new THREE.Bone();
    b.name = name;
    b.position.copy(offset);
    if (parent) this.bones.get(parent)!.add(b);
    else this.group.add(b);
    this.bones.set(name, b);
    this.boneOrder.push(name);
    return b;
  }

  private bone(name: BoneName): THREE.Bone {
    return this.bones.get(name)!;
  }

  private buildSkeleton(): void {
    const r = this.rig;
    const v = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);
    const torsoP = r.torso.position;
    const headP = r.headGroup.position; // torso local
    const lSh = r.leftShoulder.position; // torso local
    const rSh = r.rightShoulder.position;
    const chestY = 0.22;
    const neckY = 0.47; // torso local
    const clavY = 0.36; // torso local
    const clavX = 0.03;

    this.addBone('hips', null, v(0, PELVIS_REST_Y, 0));
    this.addBone('spine', 'hips', torsoP.clone());
    this.addBone('chest', 'spine', v(0, chestY, 0));
    this.addBone('neck', 'chest', v(0, neckY - chestY, 0));
    this.addBone('head', 'neck', v(headP.x, headP.y - neckY, headP.z));
    this.addBone('clavL', 'chest', v(clavX, clavY - chestY, 0));
    this.addBone('upperL', 'clavL', v(lSh.x - clavX, lSh.y - clavY, lSh.z));
    this.addBone('foreL', 'upperL', r.leftElbow.position.clone());
    this.addBone('handL', 'foreL', r.rightWrist.position.clone().setX(0));
    this.addBone('clavR', 'chest', v(-clavX, clavY - chestY, 0));
    this.addBone('upperR', 'clavR', v(rSh.x + clavX, rSh.y - clavY, rSh.z));
    this.addBone('foreR', 'upperR', r.rightElbow.position.clone());
    this.addBone('handR', 'foreR', r.rightWrist.position.clone());
    this.addBone('thighL', 'hips', r.leftHip.position.clone());
    this.addBone('shinL', 'thighL', r.leftKnee.position.clone());
    this.addBone('footL', 'shinL', r.leftAnkle.position.clone());
    this.addBone('thighR', 'hips', r.rightHip.position.clone());
    this.addBone('shinR', 'thighR', r.rightKnee.position.clone());
    this.addBone('footR', 'shinR', r.rightAnkle.position.clone());
    if (r.skirtGroup) this.addBone('skirt', 'spine', r.skirtGroup.position.clone());
    // M4 forearm twist bone, added last so every existing skin index is unchanged. Sits on the
    // forearm axis halfway to the wrist; skinned to the distal forearm of the racket arm only.
    this.addBone('foreTwistR', 'foreR', r.rightWrist.position.clone().multiplyScalar(0.5));
    this.group.updateMatrixWorld(true);
  }

  /** M4: bone axes and the shoulder cone reference of the racket arm (bind pose = identity rotations) */
  private initArmFrames(): void {
    const L = RACKET_ARM_LIMITS;
    const fore = this.bone('foreR').position;
    const hand = this.bone('handR').position;
    if (fore.lengthSq() > 1e-10) this.axisUpperR.copy(fore).normalize();
    if (hand.lengthSq() > 1e-10) this.axisForeR.copy(hand).normalize();
    const a = this.axisForeR;
    const fx = new THREE.Vector3(1, 0, 0);
    fx.addScaledVector(a, -fx.dot(a));
    if (fx.lengthSq() < 1e-8) fx.set(0, 0, 1).addScaledVector(a, -a.z);
    this.wristFlexAxisR.copy(fx.normalize());
    this.wristDevAxisR.crossVectors(a, this.wristFlexAxisR).normalize();
    const c = L.shoulder.coneCentre;
    const centre = new THREE.Vector3(c.x, c.y, c.z).normalize();
    this.shoulderRefR.setFromUnitVectors(this.axisUpperR, centre);
  }

  /** Bind-pose world (= avatar-group) position of a bone */
  private bindPos(name: BoneName): THREE.Vector3 {
    return new THREE.Vector3().setFromMatrixPosition(this.bone(name).matrixWorld);
  }

  // ---------------------------------------------------------------------------------------------
  // Geometry helpers
  // ---------------------------------------------------------------------------------------------

  private acc(key: MatKey): GeoAccum {
    let a = this.accum.get(key);
    if (!a) {
      a = { pos: [], uv: [], idx: [], si: [], sw: [] };
      this.accum.set(key, a);
    }
    return a;
  }

  /**
   * Loft a closed tube through rings lying in the (u, v) plane. Rings are superellipses (exponent n)
   * with independent +/- radii so chest, buttocks, calves etc. can bulge to one side only.
   * Vertex skin weights come from `weightFn(position)`.
   * Emits seam-free cylindrical UVs (seg + 1 vertices per ring) so textures wrap without stretching.
   */
  private loft(
    key: MatKey,
    rings: Ring[],
    u: THREE.Vector3,
    vAxis: THREE.Vector3,
    seg: number,
    weightFn: (p: THREE.Vector3) => Influence,
    n = 2,
    uvRange?: UvRange
  ): void {
    const a = this.acc(key);
    const base = a.pos.length / 3;
    const e = 2 / n;
    const stride = seg + 1;
    const u0 = uvRange?.u0 ?? 0;
    const u1 = uvRange?.u1 ?? 1;
    const v0 = uvRange?.v0 ?? 0;
    const v1 = uvRange?.v1 ?? 1;
    const denom = Math.max(1, rings.length - 1);

    for (let i = 0; i < rings.length; i++) {
      const ring = rings[i];
      const vCoord = THREE.MathUtils.lerp(v0, v1, i / denom);
      for (let j = 0; j <= seg; j++) {
        const jWrap = j === seg ? 0 : j;
        const th = (jWrap / seg) * Math.PI * 2;
        const c = Math.cos(th);
        const s = Math.sin(th);
        const cu = Math.sign(c) * Math.pow(Math.abs(c), e);
        const sv = Math.sign(s) * Math.pow(Math.abs(s), e);
        const ru = c >= 0 ? ring.ru : ring.ruN ?? ring.ru;
        const rv = s >= 0 ? ring.rv : ring.rvN ?? ring.rv;
        const p = _v1
          .copy(ring.c)
          .addScaledVector(u, cu * ru)
          .addScaledVector(vAxis, sv * rv);
        a.pos.push(p.x, p.y, p.z);
        // Flip horizontal fraction (1 - j/seg) so both front (+Z, u~0.75) and back (-Z, u~0.25) read left-to-right
        a.uv.push(THREE.MathUtils.lerp(u0, u1, 1 - j / seg), vCoord);
        this.pushWeights(a, weightFn(p));
      }
    }
    // Winding: decide once so faces point away from the ring centre
    const mid = Math.floor(rings.length / 2);
    const i0 = Math.min(mid, rings.length - 2);
    const pa = _v2.fromArray(a.pos, (base + i0 * stride) * 3);
    const pb = _v3.fromArray(a.pos, (base + i0 * stride + 1) * 3);
    const pc = _v4.fromArray(a.pos, (base + (i0 + 1) * stride) * 3);
    const nrm = new THREE.Vector3().subVectors(pb, pa).cross(new THREE.Vector3().subVectors(pc, pa));
    const outward = _v5.subVectors(pa, rings[i0].c);
    const flip = nrm.dot(outward) < 0;
    for (let i = 0; i < rings.length - 1; i++) {
      for (let j = 0; j < seg; j++) {
        const ia = base + i * stride + j;
        const ib = base + i * stride + j + 1;
        const ic = base + (i + 1) * stride + j;
        const id = base + (i + 1) * stride + j + 1;
        if (flip) a.idx.push(ia, ic, ib, ib, ic, id);
        else a.idx.push(ia, ib, ic, ib, id, ic);
      }
    }
    // Close both ends with a fan to a centre vertex (rings taper to ~0 so the cap is tiny)
    for (const end of [0, rings.length - 1]) {
      // Wide open ends (hems, cuffs) stay open: a flat fan there reads as a disc when the cloth bends
      const er = rings[end];
      if (Math.max(er.ru, er.ruN ?? 0, er.rv, er.rvN ?? 0) > 0.012) continue;
      const ci = a.pos.length / 3;
      const cc = rings[end].c;
      a.pos.push(cc.x, cc.y, cc.z);
      a.uv.push(0.5 * (u0 + u1), end === 0 ? v0 : v1);
      this.pushWeights(a, weightFn(cc));
      for (let j = 0; j < seg; j++) {
        const ia = base + end * stride + j;
        const ib = base + end * stride + j + 1;
        // Cap faces outward along the loft axis (orientation derived from the side winding)
        const iaFirst = (end !== 0) !== flip;
        if (iaFirst) a.idx.push(ci, ia, ib);
        else a.idx.push(ci, ib, ia);
      }
    }
  }

  private pushWeights(a: GeoAccum, inf: Influence): void {
    // Merge duplicates, keep the 4 strongest, normalise
    const m = new Map<BoneName, number>();
    for (const [b, w] of inf) if (w > 1e-4) m.set(b, (m.get(b) ?? 0) + w);
    const list = [...m.entries()].sort((x, y) => y[1] - x[1]).slice(0, 4);
    const sum = list.reduce((s, x) => s + x[1], 0) || 1;
    for (let k = 0; k < 4; k++) {
      const item = list[k];
      a.si.push(item ? this.boneOrder.indexOf(item[0]) : 0);
      a.sw.push(item ? item[1] / sum : 0);
    }
  }

  /** Vertical (along -Y) loft from a profile table: rows [y, r, rFront?, rBack?] relative to `origin` */
  private limb(
    key: MatKey,
    origin: THREE.Vector3,
    table: number[][],
    from: number,
    to: number,
    steps: number,
    seg: number,
    weightFn: (yRel: number, p: THREE.Vector3) => Influence,
    radiusScale = 1,
    sideScale: [number, number] = [1, 1],
    endTaper: 'both' | 'start' | 'end' | 'none' = 'both',
    uvRange?: UvRange
  ): void {
    const rings: Ring[] = [];
    const X = new THREE.Vector3(1, 0, 0);
    const Z = new THREE.Vector3(0, 0, 1);
    for (let i = 0; i <= steps; i++) {
      const y = from + ((to - from) * i) / steps;
      const r = sampleTable(table, y, 1) * radiusScale;
      const rf = (table[0].length > 2 ? sampleTable(table, y, 2) : 1) * r;
      const rb = (table[0].length > 3 ? sampleTable(table, y, 3) : 1) * r;
      let k = 1;
      // round the ends into a dome so the fan caps vanish
      const taperStart = endTaper === 'both' || endTaper === 'start';
      const taperEnd = endTaper === 'both' || endTaper === 'end';
      if ((taperStart && i === 0) || (taperEnd && i === steps)) k = 0.05;
      else if ((taperStart && i === 1) || (taperEnd && i === steps - 1)) k = 0.72;
      rings.push({
        c: new THREE.Vector3(origin.x, origin.y + y, origin.z),
        ru: r * sideScale[0] * k,
        ruN: r * sideScale[1] * k,
        rv: rf * k,
        rvN: rb * k,
      });
    }
    const o = origin;
    this.loft(key, rings, X, Z, seg, (p) => weightFn(p.y - o.y, p), 2, uvRange);
  }

  // ---------------------------------------------------------------------------------------------
  // Body (skinned)
  // ---------------------------------------------------------------------------------------------

  private buildBody(): void {
    const p = this.palette;
    const male = p.gender === 'M';
    const torsoBase = this.bindPos('spine'); // torso-local origin
    const shX = Math.abs(this.rig.leftShoulder.position.x);

    // Torso profile, torso-local y: [y, halfWidth, frontDepth, backDepth]
    const torsoM = [
      [-0.215, 0.03, 0.02, 0.02],
      [-0.2, 0.095, 0.07, 0.075],
      [-0.17, 0.15, 0.098, 0.106],
      [-0.12, 0.168, 0.102, 0.114],
      [-0.06, 0.166, 0.098, 0.11],
      [0.0, 0.152, 0.092, 0.096],
      [0.08, 0.142, 0.092, 0.088],
      [0.16, 0.152, 0.104, 0.092],
      [0.24, 0.176, 0.122, 0.1],
      [0.31, 0.19, 0.128, 0.104],
      [0.37, 0.188, 0.116, 0.104],
      [0.41, 0.165, 0.094, 0.092],
      [0.44, 0.118, 0.07, 0.074],
      [0.465, 0.06, 0.048, 0.05],
    ];
    const torsoF = [
      [-0.215, 0.03, 0.02, 0.02],
      [-0.2, 0.095, 0.07, 0.078],
      [-0.17, 0.152, 0.098, 0.11],
      [-0.12, 0.165, 0.1, 0.118],
      [-0.06, 0.158, 0.094, 0.11],
      [0.0, 0.138, 0.086, 0.09],
      [0.08, 0.124, 0.084, 0.082],
      [0.16, 0.132, 0.094, 0.084],
      [0.24, 0.15, 0.118, 0.09],
      [0.3, 0.16, 0.126, 0.094],
      [0.36, 0.158, 0.108, 0.094],
      [0.405, 0.14, 0.088, 0.084],
      [0.435, 0.1, 0.066, 0.068],
      [0.462, 0.052, 0.044, 0.046],
    ];
    const torsoT = male ? torsoM : torsoF;
    // Scale the shoulder line to the rig's actual shoulder joints
    const shoulderFit = shX / (male ? 0.211 : 0.178);

    const torsoWeights = (yT: number, pt: THREE.Vector3): Influence => {
      const a = ss(yT, -0.03, 0.07); // hips -> spine (waist twist)
      const c = ss(yT, 0.14, 0.26); // spine -> chest
      const nk = ss(yT, 0.43, 0.475); // chest -> neck
      const ax = Math.abs(pt.x);
      const clav = ss(ax, 0.1, 0.19) * ss(yT, 0.28, 0.38) * 0.5;
      const wHips = 1 - a;
      const wSpine = a * (1 - c);
      const upper = a * c;
      const wNeck = upper * nk;
      const wClav = upper * (1 - nk) * clav;
      const wChest = upper * (1 - nk) - wClav;
      return [
        ['hips', wHips],
        ['spine', wSpine],
        ['chest', wChest],
        ['neck', wNeck],
        [pt.x >= 0 ? 'clavL' : 'clavR', wClav],
      ];
    };

    const torsoRings = (from: number, to: number, steps: number, grow: (y: number) => number): Ring[] => {
      const rings: Ring[] = [];
      for (let i = 0; i <= steps; i++) {
        const y = from + ((to - from) * i) / steps;
        const g = grow(y);
        const fit = THREE.MathUtils.lerp(1, shoulderFit, ss(y, 0.18, 0.36));
        rings.push({
          c: new THREE.Vector3(0, torsoBase.y + y, 0),
          ru: sampleTable(torsoT, y, 1) * g * fit,
          rv: sampleTable(torsoT, y, 2) * g,
          rvN: sampleTable(torsoT, y, 3) * g,
        });
      }
      return rings;
    };
    const X = new THREE.Vector3(1, 0, 0);
    const Z = new THREE.Vector3(0, 0, 1);
    const wT = (pt: THREE.Vector3) => torsoWeights(pt.y - torsoBase.y, pt);

    // Shorts / pelvis
    // (ends just inside the jersey hem so the two cloth layers never run coplanar -> no z-fighting)
    this.loft('bottom', torsoRings(-0.215, -0.045, 9, () => 1), X, Z, 22, wT, 2.4);
    // Jersey (untucked: hem flares slightly over the shorts)
    this.loft(
      'jersey',
      torsoRings(-0.085, 0.466, 22, (y) => 1.0 + 0.07 * (1 - ss(y, -0.085, 0.02)) + 0.015),
      X,
      Z,
      22,
      wT,
      2.4
    );
    // Collar trim
    this.loft('trim', torsoRings(0.446, 0.47, 2, () => 1.035), X, Z, 22, wT, 2.4);

    // Neck (skin)
    const neckR = male ? 0.05 : 0.043;
    this.limb(
      'skin',
      torsoBase,
      [
        [0.38, neckR * 1.25],
        [0.46, neckR * 1.05],
        [0.52, neckR],
        [0.6, neckR * 0.95],
      ],
      0.6,
      0.4,
      5,
      14,
      (yT) => {
        const n = ss(yT, 0.43, 0.48);
        const h = ss(yT, 0.54, 0.6);
        return [
          ['chest', 1 - n],
          ['neck', n * (1 - h)],
          ['head', n * h],
        ];
      }
    );

    // Arms
    const armScale = male ? 1 : 0.88;
    const sleeveT = [
      [-0.135, 0.046],
      [-0.1, 0.047],
      [-0.05, 0.05],
      [0.0, 0.052],
      [0.025, 0.046],
      [0.048, 0.028],
      [0.058, 0.004],
    ];
    const armT = [
      [-0.525, 0.004],
      [-0.515, 0.014],
      [-0.505, 0.024],
      [-0.47, 0.026],
      [-0.41, 0.032],
      [-0.34, 0.039],
      [-0.3, 0.037],
      [-0.27, 0.035],
      [-0.22, 0.04],
      [-0.16, 0.046],
      [-0.1, 0.044],
      [-0.06, 0.04],
    ];
    for (const side of ['L', 'R'] as const) {
      const clav = side === 'L' ? 'clavL' : 'clavR';
      const upper = side === 'L' ? 'upperL' : 'upperR';
      const fore = side === 'L' ? 'foreL' : 'foreR';
      const hand = side === 'L' ? 'handL' : 'handR';
      const sh = this.bindPos(upper);
      const armW = (ys: number): Influence => {
        const f = ss(ys, -0.235, -0.305);
        const h = ss(ys, -0.46, -0.52) * 0.45;
        const c = ss(ys, -0.01, 0.05) * 0.35;
        // M4: the distal racket forearm blends from the forearm bone into the forearm twist bone.
        // The ramp starts below -0.305 where clav = upper = 0, so a vertex never has more than three
        // influences (fore / foreTwistR / hand) and the 4-influence cap drops nothing. With M4 off the
        // twist bone is rigid with the forearm, so the deformation equals the old fore-only weighting.
        const t = side === 'R' ? ss(ys, -0.33, -0.47) : 0;
        return [
          [clav, c],
          [upper, (1 - f) * (1 - c)],
          [fore, f * (1 - h) * (1 - t)],
          ['foreTwistR', f * (1 - h) * t],
          [hand, f * h],
        ];
      };
      // Map sleeves onto the jersey's clean shoulder/side weave band (avoiding chest/back text)
      this.limb('jersey', sh, sleeveT, 0.058, -0.135, 9, 16, armW, armScale, [1, 1], 'none', {
        u0: 0.44,
        u1: 0.56,
        v0: 0.96,
        v1: 0.72,
      });
      this.limb('trim', sh, [[-0.14, 0.0485], [-0.11, 0.0485]], -0.116, -0.138, 2, 16, armW, armScale, [1, 1], 'none');
      this.limb('skin', sh, armT, -0.06, -0.525, 18, 14, armW, armScale, [1, 1], 'none');

      // Plush terrycloth wristbands skinned to fore/hand on both wrists (longer pro sweatband on racket hand)
      if (side === 'R') {
        const bandR = [
          [-0.502, 0.0285],
          [-0.496, 0.035],
          [-0.484, 0.0365],
          [-0.456, 0.0365],
          [-0.444, 0.035],
          [-0.438, 0.0295],
        ];
        this.limb('wristband', sh, bandR, -0.438, -0.502, 6, 16, armW, armScale, [1, 1], 'none');
        this.limb(
          'trim',
          sh,
          [[-0.476, 0.0372], [-0.464, 0.0372]],
          -0.464,
          -0.476,
          2,
          16,
          armW,
          armScale,
          [1, 1],
          'none'
        );
      } else {
        const bandL = [
          [-0.498, 0.0285],
          [-0.493, 0.034],
          [-0.482, 0.0355],
          [-0.462, 0.0355],
          [-0.453, 0.034],
          [-0.448, 0.0295],
        ];
        this.limb('wristband', sh, bandL, -0.448, -0.498, 6, 16, armW, armScale, [1, 1], 'none');
        this.limb(
          'trim',
          sh,
          [[-0.478, 0.0362], [-0.468, 0.0362]],
          -0.468,
          -0.478,
          2,
          16,
          armW,
          armScale,
          [1, 1],
          'none'
        );
      }
    }

    // Legs
    const legScale = male ? 1 : 0.93;
    const shortsT = [
      [-0.23, 0.08],
      [-0.16, 0.083],
      [-0.08, 0.088],
      [0.0, 0.089],
      [0.025, 0.08],
      [0.045, 0.05],
      [0.052, 0.004],
    ];
    // [y, r, front, back]
    const legT = [
      [-0.855, 0.004, 1, 1],
      [-0.84, 0.024, 1, 1],
      [-0.82, 0.032, 1, 1],
      [-0.74, 0.034, 1, 1],
      [-0.68, 0.035, 1, 1],
      [-0.62, 0.041, 0.95, 1.08],
      [-0.54, 0.049, 0.95, 1.18],
      [-0.47, 0.047, 1, 1.05],
      [-0.42, 0.046, 1.04, 0.98],
      [-0.38, 0.049, 1.04, 0.98],
      [-0.31, 0.056, 1.06, 0.96],
      [-0.22, 0.064, 1.06, 0.96],
      [-0.12, 0.071, 1.04, 0.98],
      [-0.02, 0.076, 1, 1],
      [0.03, 0.072, 1, 1],
      [0.06, 0.004, 1, 1],
    ];
    for (const side of ['L', 'R'] as const) {
      const thigh = side === 'L' ? 'thighL' : 'thighR';
      const shin = side === 'L' ? 'shinL' : 'shinR';
      const foot = side === 'L' ? 'footL' : 'footR';
      const hip = this.bindPos(thigh);
      const legW = (yh: number): Influence => {
        const s = ss(yh, -0.37, -0.45);
        const f = ss(yh, -0.77, -0.83);
        const hp = ss(yh, -0.07, 0.06) * 0.5;
        return [
          ['hips', hp],
          [thigh, (1 - s) * (1 - hp)],
          [shin, s * (1 - f)],
          [foot, s * f],
        ];
      };
      // Inner side of the thigh slightly narrower than the outer side
      const sideScale: [number, number] = side === 'L' ? [1.04, 0.96] : [0.96, 1.04];
      if (!p.isSkirt) {
        this.limb('bottom', hip, shortsT, 0.052, -0.23, 10, 18, legW, legScale, sideScale, 'none');
        this.limb('bottomTrim', hip, [[-0.24, 0.082], [-0.2, 0.083]], -0.205, -0.232, 2, 18, legW, legScale, sideScale, 'none');
      }
      const skinTop = p.isSkirt ? 0.06 : -0.17;
      this.limb('skin', hip, legT, skinTop, -0.71, 21, 16, legW, legScale, sideScale, p.isSkirt ? 'none' : 'start');
      this.limb('sock', hip, legT, -0.68, -0.855, 8, 14, legW, legScale * 1.05, [1, 1], 'none');
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Rigid parts parented to bones (head, hands, shoes, skirt)
  // ---------------------------------------------------------------------------------------------

  private athleteMat(options: AthleteMatOptions): THREE.Material {
    const m = createAthleteMat(options);
    this.materials.push(m);
    return m;
  }

  private trackGeo<T extends THREE.BufferGeometry>(geo: T): T {
    this.geometries.push(geo);
    return geo;
  }

  /**
   * Procedural 512x512 BWF / Japan Open tournament jersey texture:
   * - Horizontal UV: left half (x = 0..256, center 128) = BACK, right half (x = 256..512, center 384) = FRONT
   * - Vertical UV (flipY=true): top (y = 0) = collar/shoulders, bottom (y = 512) = hem
   */
  private createJerseyTexture(p: CharacterPalette): THREE.CanvasTexture | null {
    if (typeof document === 'undefined') return null;
    const W = 512;
    const H = 512;
    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    const base = new THREE.Color(p.jersey);
    const trim = new THREE.Color(p.jerseyTrim);
    const bottom = new THREE.Color(p.bottom);

    const dark = base.clone().multiplyScalar(0.68);
    const deep = base.clone().lerp(bottom, 0.45).multiplyScalar(0.62);
    const light = base.clone().lerp(new THREE.Color(0xffffff), 0.24);
    const luma = 0.299 * base.r + 0.587 * base.g + 0.114 * base.b;
    const inkHex = luma > 0.64 ? '#0f172a' : '#f8fafc';
    const subtleInk = luma > 0.64 ? 'rgba(15, 23, 42, 0.22)' : 'rgba(248, 250, 252, 0.22)';

    const baseHex = `#${base.getHexString()}`;
    const darkHex = `#${dark.getHexString()}`;
    const deepHex = `#${deep.getHexString()}`;
    const lightHex = `#${light.getHexString()}`;
    const trimHex = `#${trim.getHexString()}`;

    // 1. Vertical athletic base gradient (subtle lift at shoulders, deeper tone toward hem)
    const bgGrad = ctx.createLinearGradient(0, 0, 0, H);
    bgGrad.addColorStop(0, lightHex);
    bgGrad.addColorStop(0.22, baseHex);
    bgGrad.addColorStop(0.72, baseHex);
    bgGrad.addColorStop(1, darkHex);
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, W, H);

    // 2. Dynamic BWF / Japan Open diagonal chevron & feather-speed bands (front + back)
    const drawChevronPanel = (cx: number, isFront: boolean) => {
      ctx.save();
      ctx.beginPath();
      ctx.rect(cx - 128, 0, 256, H);
      ctx.clip();

      // Deep asymmetric lower diagonal block
      ctx.fillStyle = deepHex;
      ctx.beginPath();
      ctx.moveTo(cx - 132, H * 0.54);
      ctx.lineTo(cx + 18, H * 0.72);
      ctx.lineTo(cx + 132, H * 0.48);
      ctx.lineTo(cx + 132, H);
      ctx.lineTo(cx - 132, H);
      ctx.closePath();
      ctx.fill();

      // Mid-tone energetic diagonal speed slash
      ctx.fillStyle = darkHex;
      ctx.globalAlpha = 0.75;
      ctx.beginPath();
      ctx.moveTo(cx - 132, H * 0.41);
      ctx.lineTo(cx + 12, H * 0.6);
      ctx.lineTo(cx + 132, H * 0.36);
      ctx.lineTo(cx + 132, H * 0.46);
      ctx.lineTo(cx + 14, H * 0.68);
      ctx.lineTo(cx - 132, H * 0.51);
      ctx.closePath();
      ctx.fill();

      // Bright tonal highlight chevron
      ctx.fillStyle = lightHex;
      ctx.globalAlpha = isFront ? 0.45 : 0.32;
      ctx.beginPath();
      ctx.moveTo(cx - 132, H * 0.35);
      ctx.lineTo(cx + 8, H * 0.53);
      ctx.lineTo(cx + 132, H * 0.3);
      ctx.lineTo(cx + 132, H * 0.35);
      ctx.lineTo(cx + 10, H * 0.58);
      ctx.lineTo(cx - 132, H * 0.4);
      ctx.closePath();
      ctx.fill();

      // Crisp jerseyTrim accent slashes
      ctx.globalAlpha = 0.95;
      ctx.fillStyle = trimHex;
      ctx.beginPath();
      ctx.moveTo(cx - 132, H * 0.515);
      ctx.lineTo(cx + 15, H * 0.695);
      ctx.lineTo(cx + 132, H * 0.455);
      ctx.lineTo(cx + 132, H * 0.478);
      ctx.lineTo(cx + 16, H * 0.722);
      ctx.lineTo(cx - 132, H * 0.542);
      ctx.closePath();
      ctx.fill();

      // Secondary thin speed pinstripe
      ctx.globalAlpha = 0.72;
      ctx.beginPath();
      ctx.moveTo(cx - 132, H * 0.575);
      ctx.lineTo(cx + 18, H * 0.755);
      ctx.lineTo(cx + 132, H * 0.515);
      ctx.lineTo(cx + 132, H * 0.528);
      ctx.lineTo(cx + 19, H * 0.768);
      ctx.lineTo(cx - 132, H * 0.588);
      ctx.closePath();
      ctx.fill();

      ctx.restore();
    };
    drawChevronPanel(384, true); // Front (+Z)
    drawChevronPanel(128, false); // Back (-Z)

    // 3. Side athletic ventilation panels & vertical piping (at u = 0, 0.5, 1.0)
    for (const sx of [0, 256, 512]) {
      ctx.fillStyle = 'rgba(0, 0, 0, 0.14)';
      ctx.fillRect(sx - 18, 80, 36, H - 80);
      ctx.fillStyle = trimHex;
      ctx.fillRect(sx - 20, 74, 3, H - 74);
      ctx.fillRect(sx + 17, 74, 3, H - 74);
    }

    // 4. Shoulder yoke trim stripes (clean region also sampled by sleeves)
    ctx.fillStyle = trimHex;
    ctx.fillRect(0, 0, W, 16);
    ctx.fillStyle = darkHex;
    ctx.globalAlpha = 0.5;
    ctx.fillRect(0, 16, W, 22);
    ctx.globalAlpha = 0.9;
    ctx.fillStyle = trimHex;
    ctx.fillRect(0, 38, W, 7);
    ctx.globalAlpha = 1;

    // 5. Crisp V-neck collar accent on the front (center x = 384)
    ctx.fillStyle = trimHex;
    ctx.beginPath();
    ctx.moveTo(384 - 44, 0);
    ctx.lineTo(384 + 44, 0);
    ctx.lineTo(384, 72);
    ctx.closePath();
    ctx.fill();

    ctx.fillStyle = deepHex;
    ctx.beginPath();
    ctx.moveTo(384 - 32, 0);
    ctx.lineTo(384 + 32, 0);
    ctx.lineTo(384, 54);
    ctx.closePath();
    ctx.fill();

    // 6. Subtle breathable athletic fabric micro-weave overlay
    ctx.fillStyle = 'rgba(255, 255, 255, 0.045)';
    for (let y = 0; y < H; y += 6) {
      const offset = (y / 6) % 2 === 0 ? 0 : 3;
      for (let x = offset; x < W; x += 6) {
        ctx.fillRect(x, y, 2, 2);
      }
    }
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.04)';
    ctx.lineWidth = 1;
    for (let y = 0; y < H; y += 8) {
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(W, y);
      ctx.stroke();
    }

    // 7. Front chest emblem, team accent bar & tournament wordmark (center x = 384)
    // Geometric shuttle-wing crest on left chest (viewer's right: x = 426, y = 122)
    ctx.save();
    ctx.translate(426, 122);
    ctx.fillStyle = inkHex;
    ctx.beginPath();
    ctx.moveTo(0, -10);
    ctx.lineTo(13, 3);
    ctx.lineTo(5, 8);
    ctx.lineTo(0, 0);
    ctx.lineTo(-5, 8);
    ctx.lineTo(-13, 3);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = trimHex;
    ctx.beginPath();
    ctx.arc(0, 7, 3.2, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    // Team accent bar on right chest (viewer's left: x = 342, y = 122)
    ctx.fillStyle = trimHex;
    ctx.fillRect(326, 117, 26, 5);
    ctx.fillStyle = inkHex;
    ctx.fillRect(326, 125, 18, 3);

    // Bold tournament wordmark across upper chest
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = inkHex;
    ctx.font = '800 22px system-ui, -apple-system, "Segoe UI", sans-serif';
    ctx.fillText('ISLAND OPEN', 384, 174);
    ctx.fillStyle = trimHex;
    ctx.fillRect(384 - 46, 191, 92, 4);
    ctx.fillStyle = subtleInk;
    ctx.font = '700 11px system-ui, -apple-system, "Segoe UI", sans-serif';
    ctx.fillText('PRO TOUR', 384, 206);

    // 8. Upper back athlete name (center x = 128, visible from behind-player broadcast camera)
    const backName = (p.shortName || p.name || 'PLAYER').toUpperCase().slice(0, 12);
    ctx.fillStyle = inkHex;
    ctx.font = '800 24px system-ui, -apple-system, "Segoe UI", sans-serif';
    ctx.fillText(backName, 128, 128);
    ctx.fillStyle = trimHex;
    ctx.fillRect(128 - 42, 147, 84, 4);

    // Bottom hem trim band
    ctx.fillStyle = trimHex;
    ctx.fillRect(0, H - 10, W, 10);

    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.anisotropy = 4;
    tex.needsUpdate = true;
    this.textures.push(tex);
    return tex;
  }

  private buildRigidParts(): void {
    const p = this.palette;
    const skinMat = this.athleteMat({ color: p.skin, surface: 'skin' });

    // Head: reuse the procedural head (face, hair style, headband) and add a jaw, ears and nose
    const head = this.rig.headGroup.clone(true);
    head.position.set(0, 0, 0);
    head.rotation.set(0, 0, 0);
    head.traverse((o) => {
      o.visible = true;
      const mesh = o as THREE.Mesh;
      if (mesh.isMesh) {
        mesh.castShadow = true;
        const mat = mesh.material as THREE.MeshToonMaterial | undefined;
        if (mat && mat.color && mat.color.getHex() === p.skin) {
          mesh.material = skinMat;
        }
      }
    });
    this.headClone = head;
    if (this.rig.ponytailPivot) {
      this.ponytailClone = head.getObjectByName('ponytail-pivot') ?? null;
    }
    const jawGeo = this.trackGeo(new THREE.SphereGeometry(1, 18, 12));
    const jaw = new THREE.Mesh(jawGeo, skinMat);
    jaw.scale.set(0.088, 0.062, 0.088);
    jaw.position.set(0, -0.058, 0.026);
    const noseGeo = this.trackGeo(new THREE.SphereGeometry(1, 10, 8));
    const nose = new THREE.Mesh(noseGeo, skinMat);
    nose.scale.set(0.012, 0.016, 0.014);
    nose.position.set(0, -0.022, 0.124);
    const mouthGeo = this.trackGeo(new THREE.BoxGeometry(0.03, 0.005, 0.006));
    const mouthMat = new THREE.MeshBasicMaterial({ color: 0x7f1d1d });
    this.materials.push(mouthMat);
    const mouth = new THREE.Mesh(mouthGeo, mouthMat);
    mouth.position.set(0, -0.07, 0.108);
    head.add(jaw, nose, mouth);
    const earGeo = this.trackGeo(new THREE.SphereGeometry(1, 10, 8));
    for (const sx of [-1, 1]) {
      const ear = new THREE.Mesh(earGeo, skinMat);
      ear.scale.set(0.012, 0.026, 0.02);
      ear.position.set(sx * 0.121, -0.012, -0.006);
      head.add(ear);
    }
    head.traverse((o) => {
      if ((o as THREE.Mesh).isMesh) o.castShadow = true;
    });
    this.bone('head').add(head);

    // Hands (closed fist around the grip on the racket side)
    const fistGeo = this.trackGeo(new THREE.SphereGeometry(1, 14, 10));
    const thumbGeo = this.trackGeo(new THREE.CapsuleGeometry(0.011, 0.03, 4, 8));
    for (const side of ['L', 'R'] as const) {
      const hb = this.bone(side === 'L' ? 'handL' : 'handR');
      const fist = new THREE.Mesh(fistGeo, skinMat);
      fist.castShadow = true;
      const thumb = new THREE.Mesh(thumbGeo, skinMat);
      if (side === 'R') {
        fist.scale.set(0.031, 0.044, 0.037);
        fist.position.set(0, -0.032, 0.006);
        thumb.position.set(0.012, -0.038, 0.03);
        thumb.rotation.set(0.5, 0, 0.3);
        this.rightThumb = thumb;
      } else {
        fist.scale.set(0.029, 0.05, 0.035);
        fist.position.set(0, -0.042, 0.004);
        thumb.position.set(-0.004, -0.03, 0.03);
        thumb.rotation.set(0.35, 0, -0.35);
      }
      hb.add(fist, thumb);
    }

    // Court shoes (foot-local: ankle pivot origin, gum outsole bottom at y = -0.056)
    const shoeMat = this.athleteMat({ color: p.shoes, surface: 'shoe' });
    const midsoleMat = this.athleteMat({ color: 0xf8fafc, surface: 'shoe' });
    const outsoleMat = this.athleteMat({ color: 0xd49448, surface: 'shoe' });
    const heelMat = this.athleteMat({ color: p.jersey, surface: 'shoe' });
    const stripeMat = this.athleteMat({ color: p.jerseyTrim, surface: 'shoe' });
    const toeGuardMat = this.athleteMat({ color: p.bottom, surface: 'shoe' });

    const shoeUpper = this.buildShoePart([
      [-0.072, -0.009, 0.004, 0.004, 0.004],
      [-0.066, -0.007, 0.032, 0.031, 0.025],
      [-0.048, -0.005, 0.04, 0.04, 0.028],
      [-0.012, -0.011, 0.043, 0.036, 0.025],
      [0.04, -0.019, 0.046, 0.029, 0.019],
      [0.1, -0.025, 0.045, 0.023, 0.014],
      [0.14, -0.029, 0.04, 0.018, 0.01],
      [0.165, -0.033, 0.028, 0.012, 0.007],
      [0.176, -0.035, 0.004, 0.004, 0.004],
    ], 2);
    // Contrast white cushioned EVA midsole between upper and gum outsole
    const midsole = this.buildShoePart([
      [-0.076, -0.041, 0.004, 0.004, 0.004],
      [-0.071, -0.041, 0.037, 0.009, 0.007],
      [-0.05, -0.041, 0.045, 0.009, 0.007],
      [0.025, -0.042, 0.047, 0.008, 0.006],
      [0.115, -0.042, 0.049, 0.008, 0.006],
      [0.165, -0.042, 0.036, 0.007, 0.006],
      [0.181, -0.043, 0.004, 0.004, 0.004],
    ], 3.5);
    // Non-marking gum rubber court outsole (bottom reaches y = -0.056)
    const outsole = this.buildShoePart([
      [-0.074, -0.051, 0.004, 0.004, 0.004],
      [-0.07, -0.051, 0.036, 0.005, 0.005],
      [-0.05, -0.051, 0.044, 0.005, 0.005],
      [0.03, -0.051, 0.048, 0.005, 0.005],
      [0.12, -0.051, 0.049, 0.005, 0.005],
      [0.165, -0.051, 0.036, 0.005, 0.005],
      [0.18, -0.051, 0.004, 0.004, 0.004],
    ], 4);
    // Molded heel counter / stabilizer cup
    const heel = this.buildShoePart([
      [-0.075, -0.011, 0.004, 0.004, 0.004],
      [-0.069, -0.009, 0.034, 0.031, 0.027],
      [-0.05, -0.007, 0.042, 0.04, 0.03],
      [-0.028, -0.01, 0.043, 0.035, 0.027],
      [-0.022, -0.012, 0.004, 0.004, 0.004],
    ], 2);
    // Reinforced toe-drag guard cap for badminton lunges
    const toeCap = this.buildShoePart([
      [0.128, -0.03, 0.004, 0.004, 0.004],
      [0.136, -0.03, 0.0415, 0.0185, 0.011],
      [0.164, -0.033, 0.0295, 0.0125, 0.008],
      [0.178, -0.036, 0.004, 0.004, 0.004],
    ], 2.2);
    const stripeGeo = this.trackGeo(new THREE.BoxGeometry(0.006, 0.01, 0.088));
    const stripeSubGeo = this.trackGeo(new THREE.BoxGeometry(0.005, 0.006, 0.062));
    const tongueGeo = this.trackGeo(new THREE.BoxGeometry(0.04, 0.008, 0.064));
    const laceGeo = this.trackGeo(new THREE.BoxGeometry(0.036, 0.0045, 0.0065));

    for (const side of ['L', 'R'] as const) {
      const fb = this.bone(side === 'L' ? 'footL' : 'footR');
      const u = new THREE.Mesh(shoeUpper, shoeMat);
      const ms = new THREE.Mesh(midsole, midsoleMat);
      const os = new THREE.Mesh(outsole, outsoleMat);
      const h = new THREE.Mesh(heel, heelMat);
      h.scale.setScalar(1.03);
      const tc = new THREE.Mesh(toeCap, toeGuardMat);

      // Contrast instep tongue & crisp athletic lace bars
      const tongue = new THREE.Mesh(tongueGeo, heelMat);
      tongue.position.set(0, 0.009, 0.038);
      tongue.rotation.x = 0.28;
      fb.add(tongue);
      for (let li = 0; li < 3; li++) {
        const lace = new THREE.Mesh(laceGeo, midsoleMat);
        lace.position.set(0, 0.014 - li * 0.0055, 0.022 + li * 0.019);
        lace.rotation.x = 0.28;
        fb.add(lace);
      }

      // Dynamic lateral upper accent stripes on both flanks
      for (const sx of [-1, 1]) {
        const s1 = new THREE.Mesh(stripeGeo, stripeMat);
        s1.position.set(sx * 0.0445, -0.018, 0.034);
        s1.rotation.set(-0.22, sx * 0.05, 0);
        const s2 = new THREE.Mesh(stripeSubGeo, midsoleMat);
        s2.position.set(sx * 0.045, -0.027, 0.042);
        s2.rotation.set(-0.18, sx * 0.05, 0);
        fb.add(s1, s2);
      }

      for (const m of [u, ms, os, h, tc]) m.castShadow = true;
      fb.add(u, ms, os, h, tc);
    }

    // Skirt (rigid, follows the procedural skirt flare)
    if (p.isSkirt && this.bones.has('skirt')) {
      const pts: THREE.Vector2[] = [];
      for (let i = 0; i <= 8; i++) {
        const t = i / 8;
        pts.push(new THREE.Vector2(THREE.MathUtils.lerp(0.13, 0.236, Math.pow(t, 0.85)), 0.1375 - t * 0.275));
      }
      const geo = this.trackGeo(new THREE.LatheGeometry(pts, 42));
      const pos = geo.getAttribute('position') as THREE.BufferAttribute;
      for (let i = 0; i < pos.count; i++) {
        const x = pos.getX(i);
        const z = pos.getZ(i);
        const y = pos.getY(i);
        const ang = Math.atan2(x, z);
        const depth = (0.1375 - y) / 0.275; // pleats deepen toward the hem
        const k = 1 + Math.abs(Math.sin(ang * 7)) * 0.07 * depth;
        pos.setXYZ(i, x * k, y, z * k * 0.88);
      }
      geo.computeVertexNormals();
      const bottomMat = this.athleteMat({ color: p.bottom, surface: 'fabric', side: THREE.DoubleSide });
      const skirt = new THREE.Mesh(geo, bottomMat);
      skirt.castShadow = true;
      const hemGeo = this.trackGeo(new THREE.CylinderGeometry(0.25, 0.258, 0.026, 42, 1, true));
      const hem = new THREE.Mesh(
        hemGeo,
        this.athleteMat({ color: p.bottomTrim, surface: 'fabric', side: THREE.DoubleSide })
      );
      hem.scale.set(1, 1, 0.88);
      hem.position.y = -0.128;
      this.bone('skirt').add(skirt, hem);
    }
  }

  /** Shoe piece lofted along +Z: rows [z, centreY, halfWidth, up, down] */
  private buildShoePart(rows: number[][], n: number): THREE.BufferGeometry {
    const rings: Ring[] = rows.map((r) => ({
      c: new THREE.Vector3(0, r[1], r[0]),
      ru: r[2],
      rv: r[3],
      rvN: r[4],
    }));
    const saved = this.accum.get('accent');
    this.accum.delete('accent');
    this.loft('accent', rings, new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 1, 0), 18, () => [['footL', 1]], n);
    const a = this.accum.get('accent')!;
    this.accum.delete('accent');
    if (saved) this.accum.set('accent', saved);
    const geo = this.trackGeo(new THREE.BufferGeometry());
    geo.setAttribute('position', new THREE.Float32BufferAttribute(a.pos, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(a.uv, 2));
    geo.setIndex(a.idx);
    geo.computeVertexNormals();
    return geo;
  }

  private finalizeMeshes(): void {
    const p = this.palette;
    const jerseyTex = this.createJerseyTexture(p);
    const matConfig: Record<MatKey, AthleteMatOptions> = {
      skin: { color: p.skin, surface: 'skin' },
      jersey: {
        color: jerseyTex ? 0xffffff : p.jersey,
        map: jerseyTex ?? undefined,
        surface: 'fabric',
      },
      trim: { color: p.jerseyTrim, surface: 'fabric' },
      wristband: { color: 0xf8fafc, surface: 'fabric' },
      bottom: { color: p.bottom, surface: 'fabric' },
      bottomTrim: { color: p.bottomTrim, surface: 'fabric' },
      sock: { color: 0xf8fafc, surface: 'fabric' },
      shoe: { color: p.shoes, surface: 'shoe' },
      sole: { color: 0xd49448, surface: 'shoe' },
      accent: { color: p.jersey, surface: 'shoe' },
    };
    const bonesArr = this.boneOrder.map((n) => this.bone(n));
    this.group.updateMatrixWorld(true);
    const skeleton = new THREE.Skeleton(bonesArr);
    for (const [key, a] of this.accum) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(a.pos, 3));
      geo.setAttribute('uv', new THREE.Float32BufferAttribute(a.uv, 2));
      geo.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(a.si, 4));
      geo.setAttribute('skinWeight', new THREE.Float32BufferAttribute(a.sw, 4));
      geo.setIndex(a.idx);
      geo.computeVertexNormals();
      const mat = this.athleteMat(matConfig[key]);
      const mesh = new THREE.SkinnedMesh(geo, mat);
      mesh.name = `avatar-${key}`;
      mesh.castShadow = true;
      mesh.frustumCulled = false;
      this.group.add(mesh);
      mesh.bind(skeleton, new THREE.Matrix4());
      this.meshes.push(mesh);
    }
    this.accum.clear();
  }

  private validate(): void {
    for (const m of this.meshes) {
      const arr = (m.geometry.getAttribute('position') as THREE.BufferAttribute).array as Float32Array;
      for (let i = 0; i < arr.length; i++) {
        if (!Number.isFinite(arr[i])) throw new Error(`SkinnedAvatar: invalid vertex data in ${m.name}`);
      }
    }
    if (this.meshes.length === 0) throw new Error('SkinnedAvatar: no meshes generated');
  }

  // ---------------------------------------------------------------------------------------------
  // Per-frame drive
  // ---------------------------------------------------------------------------------------------

  /** Advance the clip layer (live play). */
  public updateLayer(drive: AvatarDrive, dt: number): void {
    this.replayLayer = null;
    for (const [key, action] of this.actions) {
      const active = key === drive.clip;
      const target = active ? 1 : 0;
      const rate = drive.fast ? 18 : 9;
      let w = this.weights.get(key)!;
      w += (target - w) * (1 - Math.exp(-dt * rate));
      if (!active && w < 0.002) w = 0;
      this.weights.set(key, w);
      if (active) this.phases.set(key, THREE.MathUtils.clamp(drive.phase, 0, 0.9999));
      action.setEffectiveWeight(w);
      action.time = this.phases.get(key)! * action.getClip().duration;
    }
    this.mixer.update(dt);
  }

  /** Reset the layer instantly (new point / teleport) */
  public resetLayer(): void {
    for (const [key, action] of this.actions) {
      this.weights.set(key, 0);
      action.setEffectiveWeight(0);
    }
    this.mixer.update(0);
  }

  /** Flattened layer delta quaternions (for replay snapshots) */
  public getLayerState(): number[] {
    const out: number[] = [];
    for (const name of LAYER_BONES) {
      const q = this.layerNodes.get(name)!.quaternion;
      out.push(q.x, q.y, q.z, q.w);
    }
    return out;
  }

  public setReplayLayer(a: number[] | undefined, b: number[] | undefined, t: number): void {
    if (!a || !b || a.length !== b.length) {
      this.replayLayer = null;
      for (const node of this.layerNodes.values()) node.quaternion.identity();
      return;
    }
    const out: number[] = [];
    for (let i = 0; i < a.length; i += 4) {
      _q1.fromArray(a, i);
      _q2.fromArray(b, i);
      _q1.slerp(_q2, t);
      out.push(_q1.x, _q1.y, _q1.z, _q1.w);
    }
    this.replayLayer = out;
  }

  private layerDelta(name: LayerBone, target: THREE.Quaternion): THREE.Quaternion {
    if (this.replayLayer) {
      const i = LAYER_BONES.indexOf(name) * 4;
      return target.fromArray(this.replayLayer, i);
    }
    return target.copy(this.layerNodes.get(name)!.quaternion);
  }

  /**
   * M10 (realism S7): 0 = forehand grip (thumb wrapped round the handle), 1 = backhand thumb
   * grip (thumb extended flat along the back bevel). The racket itself turns in the procedural
   * racket holder, which the skinned hand matches exactly.
   */
  public setGripBlend(b: number): void {
    const t = this.rightThumb;
    if (!t) return;
    const k = Math.max(0, Math.min(1, b));
    t.position.set(0.012 + 0.006 * k, -0.038 - 0.014 * k, 0.03 - 0.01 * k);
    t.rotation.set(0.5 - 0.32 * k, 0, 0.3 - 0.26 * k);
  }

  /**
   * Retarget the procedural joints onto the skeleton, compose the clip layer, then re-solve the
   * racket arm so the skinned hand coincides with the procedural wrist (racket + contact unchanged).
   */
  public syncFromRig(): void {
    const r = this.rig;
    const B = (n: BoneName) => this.bone(n);
    const d = _q3;

    const hips = B('hips');
    hips.position.copy(r.bodyPivot.position);
    hips.quaternion.copy(r.bodyPivot.quaternion);
    hips.scale.copy(r.bodyPivot.scale);

    B('spine').quaternion.copy(r.torso.quaternion).multiply(this.layerDelta('spine', d));
    B('chest').quaternion.copy(this.layerDelta('chest', d));
    B('neck').quaternion.copy(this.layerDelta('neck', d));
    B('head').quaternion.copy(r.headGroup.quaternion).multiply(this.layerDelta('head', d));
    B('clavL').quaternion.copy(this.layerDelta('clavL', d));
    B('clavR').quaternion.copy(this.layerDelta('clavR', d));
    B('upperL').quaternion.copy(r.leftShoulder.quaternion).multiply(this.layerDelta('upperL', d));
    B('foreL').quaternion.copy(r.leftElbow.quaternion).multiply(this.layerDelta('foreL', d));
    B('handL').quaternion.copy(this.layerDelta('handL', d));
    B('upperR').quaternion.copy(r.rightShoulder.quaternion).multiply(this.layerDelta('upperR', d));
    B('foreR').quaternion.copy(r.rightElbow.quaternion).multiply(this.layerDelta('foreR', d));
    B('handR').quaternion.copy(r.rightWrist.quaternion);
    B('foreTwistR').quaternion.identity();

    B('thighL').quaternion.copy(r.leftHip.quaternion);
    B('shinL').quaternion.copy(r.leftKnee.quaternion);
    B('footL').quaternion.copy(r.leftAnkle.quaternion);
    B('thighR').quaternion.copy(r.rightHip.quaternion);
    B('shinR').quaternion.copy(r.rightKnee.quaternion);
    B('footR').quaternion.copy(r.rightAnkle.quaternion);

    if (r.skirtGroup && this.bones.has('skirt')) {
      B('skirt').quaternion.copy(r.skirtGroup.quaternion);
      B('skirt').scale.copy(r.skirtGroup.scale);
    }
    if (r.ponytailPivot && this.ponytailClone) {
      this.ponytailClone.quaternion.copy(r.ponytailPivot.quaternion);
    }

    // World matrices for both the procedural rig (source) and the skeleton
    r.root.updateMatrixWorld(true);
    if (motionOn('m4')) {
      this.solveRacketArmM4();
    } else {
      this.foreTwistPrev = 0;
      this.solveRacketArm();
    }
  }

  private solveRacketArm(): void {
    const r = this.rig;
    const upper = this.bone('upperR');
    const fore = this.bone('foreR');
    const hand = this.bone('handR');

    const Sp = _v1.setFromMatrixPosition(r.rightShoulder.matrixWorld);
    const Ep = _v2.setFromMatrixPosition(r.rightElbow.matrixWorld);
    const W = _v3.setFromMatrixPosition(r.rightWrist.matrixWorld);
    const a = Sp.distanceTo(Ep);
    const b = Ep.distanceTo(W);
    let S = new THREE.Vector3().setFromMatrixPosition(upper.matrixWorld);
    // If the layer moved the shoulder so far that the procedural wrist is out of reach, swing the
    // clavicle back toward the procedural shoulder (smoothly, only near full extension)
    const reach = a + b;
    const k = ss(S.distanceTo(W), reach - 0.04, reach - 0.002);
    if (k > 0) {
      const clav = this.bone('clavR');
      const C = new THREE.Vector3().setFromMatrixPosition(clav.matrixWorld);
      const fromC = new THREE.Vector3().subVectors(S, C).normalize();
      const toC = new THREE.Vector3().subVectors(Sp, C).normalize();
      const rotC = new THREE.Quaternion().setFromUnitVectors(fromC, toC);
      rotC.slerp(new THREE.Quaternion(), 1 - k);
      const clavWorld = clav.getWorldQuaternion(new THREE.Quaternion());
      const parentC = clav.parent!.getWorldQuaternion(new THREE.Quaternion());
      clav.quaternion.copy(parentC.invert().multiply(rotC.multiply(clavWorld)));
      clav.updateMatrixWorld(true);
      S = new THREE.Vector3().setFromMatrixPosition(upper.matrixWorld);
    }
    const pole = new THREE.Vector3().subVectors(Ep, Sp); // procedural bend direction

    const toW = new THREE.Vector3().subVectors(W, S);
    const dRaw = toW.length();
    if (dRaw < 1e-5) return;
    const dir = toW.divideScalar(dRaw);
    const dist = THREE.MathUtils.clamp(dRaw, Math.abs(a - b) + 1e-4, a + b - 1e-4);
    pole.addScaledVector(dir, -pole.dot(dir));
    if (pole.lengthSq() < 1e-10) {
      pole.set(0, 0, 1).applyQuaternion(upper.getWorldQuaternion(_q1));
      pole.addScaledVector(dir, -pole.dot(dir));
    }
    pole.normalize();
    const x = (a * a - b * b + dist * dist) / (2 * dist);
    const h = Math.sqrt(Math.max(0, a * a - x * x));
    const Enew = new THREE.Vector3().copy(S).addScaledVector(dir, x).addScaledVector(pole, h);

    // Upper arm: minimal rotation from the FK elbow direction to the solved one
    const Ecur = new THREE.Vector3().setFromMatrixPosition(fore.matrixWorld);
    const from = _v4.subVectors(Ecur, S).normalize();
    const to = _v5.subVectors(Enew, S).normalize();
    const rot = _q1.setFromUnitVectors(from, to);
    const upperWorld = upper.getWorldQuaternion(_q2);
    const desired = rot.multiply(upperWorld);
    const parentWorld = upper.parent!.getWorldQuaternion(new THREE.Quaternion());
    upper.quaternion.copy(parentWorld.invert().multiply(desired));
    upper.updateMatrixWorld(true);

    // Forearm: aim at the procedural wrist
    const Enow = new THREE.Vector3().setFromMatrixPosition(fore.matrixWorld);
    const Hcur = new THREE.Vector3().setFromMatrixPosition(hand.matrixWorld);
    const from2 = new THREE.Vector3().subVectors(Hcur, Enow).normalize();
    const to2 = new THREE.Vector3().subVectors(W, Enow).normalize();
    const rot2 = new THREE.Quaternion().setFromUnitVectors(from2, to2);
    const foreWorld = fore.getWorldQuaternion(new THREE.Quaternion());
    const desired2 = rot2.multiply(foreWorld);
    const upperW2 = upper.getWorldQuaternion(new THREE.Quaternion());
    fore.quaternion.copy(upperW2.invert().multiply(desired2));
    fore.updateMatrixWorld(true);

    // Hand: match the procedural wrist orientation exactly (racket is parented there)
    r.rightWrist.getWorldQuaternion(_qProc);
    const foreW3 = fore.getWorldQuaternion(new THREE.Quaternion());
    hand.quaternion.copy(foreW3.invert().multiply(_qProc));
    hand.updateMatrixWorld(true);

    const Hfinal = new THREE.Vector3().setFromMatrixPosition(hand.matrixWorld);
    const err = Hfinal.distanceTo(W);
    const st = SkinnedAvatar.stats;
    st.frames += 1;
    st.sumHandErr += err;
    if (err > st.maxHandErr) st.maxHandErr = err;
  }

  /**
   * M4 racket-arm solve. Same two-bone IK as solveRacketArm() for the bone directions, but the twist
   * about each bone's long axis is taken from the procedural rig instead of being whatever the
   * minimal-rotation alignment leaves behind:
   *
   *   upper arm  aim at the solved elbow, then swing-twist transfer of the procedural shoulder's world
   *              twist (internal / external rotation, rShY); shoulder cone + twist limit.
   *   forearm    aim at the procedural wrist, keep only the elbow hinge (swing) and re-add the full
   *              elbow-to-hand twist (pronation rElY + the procedural wrist twist rWristY), split
   *              between foreR and the foreTwistR bone (RACKET_ARM_LIMITS.foreTwistShare).
   *   hand       still lands exactly on the procedural wrist orientation (the racket is parented
   *              there); relative to the twist bone it carries only flexion / deviation.
   *
   * Limits (ArmLimits.ts): shoulder swing cone + twist, elbow flexion (via the IK reach), wrist
   * flexion / deviation measured in the procedural forearm frame (rWristX / rWristZ convention).
   */
  private solveRacketArmM4(): void {
    const r = this.rig;
    const L = RACKET_ARM_LIMITS;
    const upper = this.bone('upperR');
    const fore = this.bone('foreR');
    const twistBone = this.bone('foreTwistR');
    const hand = this.bone('handR');
    const axU = this.axisUpperR;
    const axF = this.axisForeR;

    const Sp = new THREE.Vector3().setFromMatrixPosition(r.rightShoulder.matrixWorld);
    const Ep = new THREE.Vector3().setFromMatrixPosition(r.rightElbow.matrixWorld);
    const W = new THREE.Vector3().setFromMatrixPosition(r.rightWrist.matrixWorld);
    const a = Sp.distanceTo(Ep);
    const b = Ep.distanceTo(W);
    let S = new THREE.Vector3().setFromMatrixPosition(upper.matrixWorld);
    // Clavicle reach correction (as in solveRacketArm)
    const reach = a + b;
    const k = ss(S.distanceTo(W), reach - 0.04, reach - 0.002);
    if (k > 0) {
      const clav = this.bone('clavR');
      const C = new THREE.Vector3().setFromMatrixPosition(clav.matrixWorld);
      const fromC = new THREE.Vector3().subVectors(S, C).normalize();
      const toC = new THREE.Vector3().subVectors(Sp, C).normalize();
      const rotC = new THREE.Quaternion().setFromUnitVectors(fromC, toC);
      rotC.slerp(new THREE.Quaternion(), 1 - k);
      const clavWorld = clav.getWorldQuaternion(new THREE.Quaternion());
      const parentC = clav.parent!.getWorldQuaternion(new THREE.Quaternion());
      clav.quaternion.copy(parentC.invert().multiply(rotC.multiply(clavWorld)));
      clav.updateMatrixWorld(true);
      S = new THREE.Vector3().setFromMatrixPosition(upper.matrixWorld);
    }
    const pole = new THREE.Vector3().subVectors(Ep, Sp);

    const toW = new THREE.Vector3().subVectors(W, S);
    const dRaw = toW.length();
    if (dRaw < 1e-5) return;
    const dir = toW.divideScalar(dRaw);
    // Elbow flexion limit through the reach: flex = pi - interior angle, |SW|^2 = a^2 + b^2 + 2ab cos(flex)
    const dFlexMax = Math.sqrt(Math.max(0, a * a + b * b + 2 * a * b * Math.cos(L.elbow.flexMax)));
    const dFlexMin = Math.sqrt(Math.max(0, a * a + b * b + 2 * a * b * Math.cos(L.elbow.flexMin)));
    const dLo = Math.max(Math.abs(a - b) + 1e-4, dFlexMax);
    const dHi = Math.max(dLo, Math.min(a + b - 1e-4, dFlexMin));
    const dist = THREE.MathUtils.clamp(dRaw, dLo, dHi);
    pole.addScaledVector(dir, -pole.dot(dir));
    if (pole.lengthSq() < 1e-10) {
      pole.set(0, 0, 1).applyQuaternion(upper.getWorldQuaternion(_m4q1));
      pole.addScaledVector(dir, -pole.dot(dir));
    }
    pole.normalize();
    const x = (a * a - b * b + dist * dist) / (2 * dist);
    const h = Math.sqrt(Math.max(0, a * a - x * x));
    const Enew = new THREE.Vector3().copy(S).addScaledVector(dir, x).addScaledVector(pole, h);

    // ---- Upper arm: aim, then transfer the procedural twist about the bone axis
    const Ecur = new THREE.Vector3().setFromMatrixPosition(fore.matrixWorld);
    const from = new THREE.Vector3().subVectors(Ecur, S).normalize();
    const to = new THREE.Vector3().subVectors(Enew, S).normalize();
    const upperAim = _m4q1.setFromUnitVectors(from, to).multiply(upper.getWorldQuaternion(_m4q2));
    const procShoulder = r.rightShoulder.getWorldQuaternion(_m4q2);
    // delta = aim^-1 * proc: rotation (in the bone frame) from the aimed arm to the procedural arm;
    // both point (nearly) the same way, so its twist about the bone axis is the lost roll
    const deltaU = _m4q3.copy(upperAim).invert().multiply(procShoulder);
    upperAim.multiply(_m4q4.setFromAxisAngle(axU, twistAngle(deltaU, axU)));
    const upperLocal = _m4q3.copy(upper.parent!.getWorldQuaternion(_m4q2)).invert().multiply(upperAim);
    const m4 = SkinnedAvatar.m4Stats;
    m4.frames += 1;
    const shoulderClamped = limitConeTwist(
      upperLocal,
      upperLocal,
      this.shoulderRefR,
      axU,
      L.shoulder.coneHalfAngle,
      L.shoulder.twistMin,
      L.shoulder.twistMax
    );
    if (shoulderClamped) m4.shoulder += 1;
    upper.quaternion.copy(upperLocal);
    upper.updateMatrixWorld(true);

    // ---- Forearm: aim at the wrist, keep the elbow hinge (swing) only
    const Enow = new THREE.Vector3().setFromMatrixPosition(fore.matrixWorld);
    const Hcur = new THREE.Vector3().setFromMatrixPosition(hand.matrixWorld);
    const from2 = new THREE.Vector3().subVectors(Hcur, Enow).normalize();
    const to2 = new THREE.Vector3().subVectors(W, Enow).normalize();
    const foreAim = _m4q1.setFromUnitVectors(from2, to2).multiply(fore.getWorldQuaternion(_m4q2));
    const upperW = upper.getWorldQuaternion(new THREE.Quaternion());
    const hinge = _m4q3.copy(upperW).invert().multiply(foreAim); // forearm local (upper frame)
    swingTwist(hinge, axF, hinge, null);
    // explicit elbow flexion clamp (the reach clamp covers the IK; this covers a cone-clamped shoulder)
    quatToRotVec(hinge, _m4rv);
    const flex = Math.sqrt(_m4rv.x * _m4rv.x + _m4rv.y * _m4rv.y + _m4rv.z * _m4rv.z);
    if (flex > L.elbow.flexMax && flex > 1e-9) {
      m4.elbow += 1;
      const kf = L.elbow.flexMax / flex;
      quatFromRotVec(hinge, _m4rv.x * kf, _m4rv.y * kf, _m4rv.z * kf);
    }
    const foreSwingW = new THREE.Quaternion().copy(upperW).multiply(hinge); // world, hinge only

    // Procedural forearm twist (pronation) -> anatomical wrist frame for the wrist limit
    const procElbow = r.rightElbow.getWorldQuaternion(_m4q1);
    const twE = twistAngle(_m4q2.copy(foreSwingW).invert().multiply(procElbow), axF);
    const radiusW = _m4q4.copy(foreSwingW).multiply(_m4q5.setFromAxisAngle(axF, twE));
    const handTarget = r.rightWrist.getWorldQuaternion(new THREE.Quaternion());
    const wristLocal = _m4q2.copy(radiusW).invert().multiply(handTarget);
    if (
      limitFlexDeviation(
        wristLocal,
        wristLocal,
        axF,
        this.wristFlexAxisR,
        this.wristDevAxisR,
        L.wrist.flexMin,
        L.wrist.flexMax,
        L.wrist.devMin,
        L.wrist.devMax
      )
    ) {
      m4.wrist += 1;
      handTarget.copy(radiusW).multiply(wristLocal);
    }

    // Full elbow-to-hand twist, distributed over forearm + twist bone; the hand keeps only the swing
    let twT = twistAngle(_m4q1.copy(foreSwingW).invert().multiply(handTarget), axF);
    // Near +-180 deg follow the previous frame's branch so the forearm does not flip sides; elsewhere
    // use the shortest twist so a stale value (new point, replay seek) can never lock in a wrong branch
    if (Math.abs(twT) > 0.75 * Math.PI) {
      const cont = this.foreTwistPrev + wrapPi(twT - this.foreTwistPrev);
      if (Math.abs(cont) <= L.foreTwistMax) twT = cont;
    }
    if (Math.abs(twT) > L.foreTwistMax) {
      m4.foreTwistCap += 1;
      twT = THREE.MathUtils.clamp(twT, -L.foreTwistMax, L.foreTwistMax);
    }
    this.foreTwistPrev = twT;
    const share = L.foreTwistShare;
    fore.quaternion.copy(hinge).multiply(_m4q1.setFromAxisAngle(axF, twT * (1 - share)));
    twistBone.quaternion.setFromAxisAngle(axF, twT * share);
    fore.updateMatrixWorld(true);

    // Hand: match the (limited) procedural wrist orientation
    const foreW = fore.getWorldQuaternion(_m4q1);
    hand.quaternion.copy(foreW.invert().multiply(handTarget));
    hand.updateMatrixWorld(true);

    const Hfinal = new THREE.Vector3().setFromMatrixPosition(hand.matrixWorld);
    const err = Hfinal.distanceTo(W);
    const st = SkinnedAvatar.stats;
    st.frames += 1;
    st.sumHandErr += err;
    if (err > st.maxHandErr) st.maxHandErr = err;
  }
}

// Telemetry hook for headless verification (`?stats`): hand-vs-procedural-wrist residuals
if (typeof window !== 'undefined' && new URLSearchParams(window.location.search).has('stats')) {
  (window as unknown as { __avatarStats: typeof SkinnedAvatar.stats }).__avatarStats = SkinnedAvatar.stats;
  (window as unknown as { __avatarM4Stats: typeof SkinnedAvatar.m4Stats }).__avatarM4Stats = SkinnedAvatar.m4Stats;
}
