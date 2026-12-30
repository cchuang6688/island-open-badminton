import type { ProceduralCharacter } from '../characters/ProceduralCharacter';

/**
 * M7 stick-figure overlay: a bright skeleton (LineSegments through the procedural rig's joint world
 * positions, depthTest off so it is always visible) for every player, plus the last ~0.3 s of the
 * racket-tip path. Meant for the slow-motion replay, so every stroke can be inspected frame by frame.
 *
 *   ?stick            -> skeleton during replays only
 *   ?stick=all|live   -> skeleton always (live play and replays)
 *   key B             -> cycle off -> replay -> all -> off
 *   ?stick=...&sticktrail=0 -> no racket-tip trail
 *
 * The three.js namespace is passed in by the game (it already imports `three`), which keeps this debug
 * module free of a direct `three` import. Only long-standing three.js APIs are used (r0.172):
 * Group, BufferGeometry, BufferAttribute, LineSegments, Line, Points, LineBasicMaterial, PointsMaterial.
 */
export type StickMode = 'off' | 'replay' | 'all';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ThreeNamespace = any;
type XYZ = { x: number; y: number; z: number };
type JointName =
  | 'pelvis'
  | 'chest'
  | 'neck'
  | 'head'
  | 'lShoulder'
  | 'lElbow'
  | 'lHand'
  | 'rShoulder'
  | 'rElbow'
  | 'rWrist'
  | 'racketBase'
  | 'racketTip'
  | 'lHip'
  | 'lKnee'
  | 'lAnkle'
  | 'lSole'
  | 'rHip'
  | 'rKnee'
  | 'rAnkle'
  | 'rSole';
type SegGroup = 'body' | 'lArm' | 'rArm' | 'racket' | 'lLeg' | 'rLeg';

const SEGMENTS: Array<[JointName, JointName, SegGroup]> = [
  ['pelvis', 'chest', 'body'],
  ['chest', 'neck', 'body'],
  ['neck', 'head', 'body'],
  ['lShoulder', 'rShoulder', 'body'],
  ['lHip', 'rHip', 'body'],
  ['lShoulder', 'lElbow', 'lArm'],
  ['lElbow', 'lHand', 'lArm'],
  ['rShoulder', 'rElbow', 'rArm'],
  ['rElbow', 'rWrist', 'rArm'],
  ['rWrist', 'racketBase', 'racket'],
  ['racketBase', 'racketTip', 'racket'],
  ['lHip', 'lKnee', 'lLeg'],
  ['lKnee', 'lAnkle', 'lLeg'],
  ['lAnkle', 'lSole', 'lLeg'],
  ['rHip', 'rKnee', 'rLeg'],
  ['rKnee', 'rAnkle', 'rLeg'],
  ['rAnkle', 'rSole', 'rLeg'],
];
const DOT_JOINTS: JointName[] = [
  'pelvis',
  'neck',
  'head',
  'lShoulder',
  'lElbow',
  'lHand',
  'rShoulder',
  'rElbow',
  'rWrist',
  'racketTip',
  'lKnee',
  'lAnkle',
  'rKnee',
  'rAnkle',
];

const COLORS: Record<SegGroup, [number, number, number]> = {
  body: [0.0, 1.0, 0.85],
  lArm: [0.5, 0.85, 1.0],
  rArm: [1.0, 0.7, 0.0],
  racket: [1.0, 0.25, 0.95],
  lLeg: [0.0, 1.0, 0.85],
  rLeg: [0.0, 1.0, 0.85],
};
const FOOT_LOCKED: [number, number, number] = [0.15, 1.0, 0.35];
const FOOT_STEPPING: [number, number, number] = [1.0, 0.3, 0.3];
const TRAIL_SECONDS = 0.3;
const TRAIL_MAX = 160;

interface Figure {
  // three.js objects (untyped namespace)
  lines: any; // eslint-disable-line @typescript-eslint/no-explicit-any
  dots: any; // eslint-disable-line @typescript-eslint/no-explicit-any
  trail: any; // eslint-disable-line @typescript-eslint/no-explicit-any
  pos: Float32Array;
  col: Float32Array;
  dotPos: Float32Array;
  trailPos: Float32Array;
  trailCol: Float32Array;
  trailPts: Array<{ t: number; p: XYZ }>;
  lastClock: number;
  seen: boolean;
}

export class StickFigureOverlay {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  public readonly root: any;
  public mode: StickMode;
  public showTrail: boolean;
  private readonly T: ThreeNamespace;
  private figures = new Map<string, Figure>();
  private keyHandler = (e: KeyboardEvent): void => {
    if (e.code !== 'KeyB' || e.repeat) return;
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return;
    this.cycleMode();
  };

  constructor(three: ThreeNamespace, mode: StickMode = 'off', opts: { trail?: boolean; hotkey?: boolean } = {}) {
    this.T = three;
    this.mode = mode;
    this.showTrail = opts.trail ?? true;
    this.root = new three.Group();
    this.root.name = 'M7StickFigureOverlay';
    this.root.visible = false;
    if (opts.hotkey !== false && typeof window !== 'undefined') {
      window.addEventListener('keydown', this.keyHandler);
    }
  }

  /** Parse the `?stick` URL value */
  public static parseMode(v: string | null): StickMode {
    if (v == null) return 'off';
    const s = v.trim().toLowerCase();
    if (s === 'all' || s === 'live' || s === 'always' || s === '2') return 'all';
    if (s === 'off' || s === '0' || s === 'false') return 'off';
    return 'replay';
  }

  public cycleMode(): StickMode {
    this.mode = this.mode === 'off' ? 'replay' : this.mode === 'replay' ? 'all' : 'off';
    console.info(`[motion] stick-figure overlay: ${this.mode}`);
    return this.mode;
  }

  public setMode(mode: StickMode): void {
    this.mode = mode;
  }

  /** Call once per rendered frame, after replay playback / player updates and before rendering */
  public update(players: ProceduralCharacter[], replayActive: boolean, clock: number): void {
    const visible = this.mode === 'all' || (this.mode === 'replay' && replayActive);
    this.root.visible = visible;
    if (!visible) return;

    for (const f of this.figures.values()) f.seen = false;
    for (const p of players) {
      let probe: ReturnType<ProceduralCharacter['getMotionProbe']>;
      try {
        probe = p.getMotionProbe(true);
      } catch {
        continue;
      }
      const j = probe.joints as Record<JointName, XYZ> | null;
      if (!j) continue;
      const fig = this.getFigure(p.id);
      fig.seen = true;

      for (let s = 0; s < SEGMENTS.length; s++) {
        const [a, b, g] = SEGMENTS[s];
        const pa = j[a];
        const pb = j[b];
        const o = s * 6;
        fig.pos[o] = pa.x;
        fig.pos[o + 1] = pa.y;
        fig.pos[o + 2] = pa.z;
        fig.pos[o + 3] = pb.x;
        fig.pos[o + 4] = pb.y;
        fig.pos[o + 5] = pb.z;
        let c = COLORS[g];
        if (g === 'lLeg' && b === 'lSole') c = probe.feet.l.locked ? FOOT_LOCKED : FOOT_STEPPING;
        if (g === 'rLeg' && b === 'rSole') c = probe.feet.r.locked ? FOOT_LOCKED : FOOT_STEPPING;
        fig.col.set(c, o);
        fig.col.set(c, o + 3);
      }
      fig.lines.geometry.attributes.position.needsUpdate = true;
      fig.lines.geometry.attributes.color.needsUpdate = true;

      DOT_JOINTS.forEach((name, i) => {
        const q = j[name];
        fig.dotPos[i * 3] = q.x;
        fig.dotPos[i * 3 + 1] = q.y;
        fig.dotPos[i * 3 + 2] = q.z;
      });
      fig.dots.geometry.attributes.position.needsUpdate = true;

      // Racket-tip trail over the last TRAIL_SECONDS of (replay) content time
      if (clock < fig.lastClock - 1e-6) fig.trailPts.length = 0;
      fig.lastClock = clock;
      const tip = j.racketTip;
      const last = fig.trailPts[fig.trailPts.length - 1];
      if (!last || clock > last.t + 1e-6) fig.trailPts.push({ t: clock, p: { x: tip.x, y: tip.y, z: tip.z } });
      while (fig.trailPts.length > 0 && (fig.trailPts[0].t < clock - TRAIL_SECONDS || fig.trailPts.length > TRAIL_MAX)) {
        fig.trailPts.shift();
      }
      const n = this.showTrail ? fig.trailPts.length : 0;
      for (let i = 0; i < n; i++) {
        const pt = fig.trailPts[i];
        const k = n > 1 ? i / (n - 1) : 1;
        fig.trailPos[i * 3] = pt.p.x;
        fig.trailPos[i * 3 + 1] = pt.p.y;
        fig.trailPos[i * 3 + 2] = pt.p.z;
        fig.trailCol[i * 3] = 1.0 * (0.25 + 0.75 * k);
        fig.trailCol[i * 3 + 1] = 0.95 * (0.25 + 0.75 * k);
        fig.trailCol[i * 3 + 2] = 0.2 * (0.25 + 0.75 * k);
      }
      fig.trail.geometry.setDrawRange(0, n);
      fig.trail.visible = n >= 2;
      fig.trail.geometry.attributes.position.needsUpdate = true;
      fig.trail.geometry.attributes.color.needsUpdate = true;
    }

    for (const [id, f] of this.figures) {
      if (!f.seen) {
        this.disposeFigure(f);
        this.figures.delete(id);
      }
    }
  }

  public dispose(): void {
    for (const f of this.figures.values()) this.disposeFigure(f);
    this.figures.clear();
    if (typeof window !== 'undefined') window.removeEventListener('keydown', this.keyHandler);
    this.root.removeFromParent?.();
  }

  private getFigure(id: string): Figure {
    const existing = this.figures.get(id);
    if (existing) return existing;
    const T = this.T;
    const pos = new Float32Array(SEGMENTS.length * 6);
    const col = new Float32Array(SEGMENTS.length * 6);
    const lineGeo = new T.BufferGeometry();
    lineGeo.setAttribute('position', new T.BufferAttribute(pos, 3));
    lineGeo.setAttribute('color', new T.BufferAttribute(col, 3));
    const lineMat = new T.LineBasicMaterial({
      vertexColors: true,
      depthTest: false,
      depthWrite: false,
      transparent: true,
      opacity: 0.95,
      toneMapped: false,
    });
    const lines = new T.LineSegments(lineGeo, lineMat);

    const dotPos = new Float32Array(DOT_JOINTS.length * 3);
    const dotGeo = new T.BufferGeometry();
    dotGeo.setAttribute('position', new T.BufferAttribute(dotPos, 3));
    const dotMat = new T.PointsMaterial({
      color: 0xffffff,
      size: 0.045,
      sizeAttenuation: true,
      depthTest: false,
      depthWrite: false,
      transparent: true,
      toneMapped: false,
    });
    const dots = new T.Points(dotGeo, dotMat);

    const trailPos = new Float32Array(TRAIL_MAX * 3);
    const trailCol = new Float32Array(TRAIL_MAX * 3);
    const trailGeo = new T.BufferGeometry();
    trailGeo.setAttribute('position', new T.BufferAttribute(trailPos, 3));
    trailGeo.setAttribute('color', new T.BufferAttribute(trailCol, 3));
    trailGeo.setDrawRange(0, 0);
    const trailMat = new T.LineBasicMaterial({
      vertexColors: true,
      depthTest: false,
      depthWrite: false,
      transparent: true,
      opacity: 0.9,
      toneMapped: false,
    });
    const trail = new T.Line(trailGeo, trailMat);

    for (const o of [lines, dots, trail]) {
      o.frustumCulled = false;
      o.renderOrder = 999;
      this.root.add(o);
    }
    const fig: Figure = {
      lines,
      dots,
      trail,
      pos,
      col,
      dotPos,
      trailPos,
      trailCol,
      trailPts: [],
      lastClock: -Infinity,
      seen: true,
    };
    this.figures.set(id, fig);
    return fig;
  }

  private disposeFigure(f: Figure): void {
    for (const o of [f.lines, f.dots, f.trail]) {
      this.root.remove(o);
      o.geometry.dispose();
      o.material.dispose();
    }
  }
}
