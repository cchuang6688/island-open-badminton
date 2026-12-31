/**
 * Video-match mode shell (?videomatch, key V toggles the panel).
 *
 * Lines the game camera up with a real match video so game motion and real motion can be compared on the
 * same pixels: load a local video (or a still image), click named court points (or take them from a
 * TrackFile / calibration JSON), solve a pinhole camera (CameraSolve.ts), pose the three.js camera with it
 * and lay the WebGL canvas exactly over the displayed video rectangle. View modes: overlay (opacity),
 * side by side, wipe (draggable split), onion (game 50 % + edges of both), difference (blend).
 * Timeline: play/pause, frame step, rate 0.1-1x, video<->track time offset, loop A-B.
 *
 * Plugins (VIDEO_MATCH_PLUGINS) get a VideoMatchContext; the shell clears ctx.overlay every frame, then
 * draws its own court lines / points, then calls every plugin's onFrame (after the camera and the game
 * simulation have been synced to the video time), then the game renders.
 *
 * Headless / test API: window.__island.videoMatch (see VideoMatchApi below).
 */
import type { CameraSolution, CourtPointPx, TrackFile, VideoMatchContext, VideoMatchPlugin } from './types';
import { VIDEO_MATCH_PLUGINS } from './plugins';
import {
  COURT_POINTS_3D,
  COURT_POINT_NAMES,
  courtLineSegments,
  projectWithSolution,
  solveCamera,
  type PointResidual,
  type SolveResult,
} from './CameraSolve';

export type ViewMode = 'overlay' | 'side' | 'wipe' | 'onion' | 'diff';
/** How the game simulation runs: 'video' = stepped by the video's own time advance (frozen while paused,
 *  slowed with the rate), 'run' = the game's normal clock, 'pause' = frozen. */
export type SimMode = 'video' | 'run' | 'pause';

const VIEWS: Array<[ViewMode, string]> = [
  ['overlay', '疊圖'],
  ['side', '並排'],
  ['wipe', '滑動分割'],
  ['onion', '半透明＋輪廓'],
  ['diff', '差值'],
];

const SUGGESTED_ORDER = [
  'near_left',
  'near_right',
  'far_left',
  'far_right',
  'net_post_left_top',
  'net_post_right_top',
  'near_short_service_centre',
  'far_short_service_centre',
  'near_short_service_left_doubles',
  'near_short_service_right_doubles',
  'far_short_service_left_doubles',
  'far_short_service_right_doubles',
  'near_long_service_left_doubles',
  'near_long_service_right_doubles',
  'far_long_service_left_doubles',
  'far_long_service_right_doubles',
  'near_baseline_left_singles',
  'near_baseline_right_singles',
  'far_baseline_left_singles',
  'far_baseline_right_singles',
  'net_left_doubles',
  'net_right_doubles',
  'net_post_left_base',
  'net_post_right_base',
];
/** Names that duplicate another position (aliases) are listed but not drawn twice on the diagram. */
const ALIASES: Record<string, string> = {
  near_baseline_left_doubles: 'near_left',
  near_baseline_right_doubles: 'near_right',
  far_baseline_left_doubles: 'far_left',
  far_baseline_right_doubles: 'far_right',
};
const POINT_ORDER = [...SUGGESTED_ORDER, ...COURT_POINT_NAMES.filter((n) => !SUGGESTED_ORDER.includes(n))];

function zhLabel(name: string): string {
  if (name.startsWith('net_post_')) {
    const side = name.includes('_left_') ? '左' : '右';
    return `${side}網柱${name.endsWith('_top') ? '頂' : '底'}`;
  }
  if (name.startsWith('net_')) {
    return `網下${name.includes('_left_') ? '左' : '右'}${name.endsWith('_doubles') ? '雙打' : '單打'}邊線`;
  }
  const half = name.startsWith('near') ? '近端' : '遠端';
  if (/^(near|far)_(left|right)$/.test(name)) return `${half}${name.endsWith('left') ? '左' : '右'}底角`;
  const line = name.includes('baseline') ? '底線' : name.includes('long_service') ? '雙打後發球線' : '前發球線';
  if (name.endsWith('_centre')) return `${half}${line}×中線`;
  const side = name.includes('_left_') ? '左' : '右';
  const sl = name.endsWith('_doubles') ? '雙打邊線' : '單打邊線';
  return `${half}${line}×${side}${sl}`;
}

const CSS = `
#vm-panel{position:fixed;left:8px;top:8px;z-index:10000;width:318px;max-height:calc(100vh - 16px);overflow:auto;
  background:rgba(10,14,22,.92);color:#e5edf5;font:12px/1.4 system-ui,"Noto Sans TC",sans-serif;border:1px solid #334;
  border-radius:6px;padding:6px 8px;user-select:none;pointer-events:auto}
#vm-panel.vm-hidden{display:none}
#vm-panel details{border-top:1px solid #2a3344;padding:3px 0}
#vm-panel summary{cursor:pointer;font-weight:600;color:#9fd3ff;outline-offset:2px}
#vm-panel button{font:inherit;background:#1d2a3d;color:#e5edf5;border:1px solid #3b4d68;border-radius:4px;padding:2px 6px;margin:2px 2px 2px 0;cursor:pointer}
#vm-panel button.on{background:#0e7490;border-color:#22d3ee}
#vm-panel button:focus-visible,#vm-panel input:focus-visible,#vm-panel select:focus-visible{outline:2px solid #22d3ee}
#vm-panel input[type=number]{width:64px;background:#0b1220;color:#e5edf5;border:1px solid #3b4d68}
#vm-panel input[type=range]{width:150px;vertical-align:middle}
#vm-panel select{background:#0b1220;color:#e5edf5;border:1px solid #3b4d68;font:inherit}
#vm-panel label{display:inline-block;margin:1px 6px 1px 0}
#vm-panel .row{margin:3px 0}
#vm-panel .mono{font-family:ui-monospace,Menlo,monospace;font-size:11px}
#vm-panel .muted{color:#8899aa}
#vm-pts{max-height:170px;overflow:auto;border:1px solid #2a3344;margin:3px 0}
#vm-pts div{padding:1px 4px;cursor:pointer;display:flex;justify-content:space-between;gap:4px}
#vm-pts div.sel{background:#164e63}
#vm-pts div.set span:first-child::before{content:"● ";color:#34d399}
#vm-pts div.bad span:last-child{color:#f87171}
#vm-log{max-height:84px;overflow:auto;white-space:pre-wrap;color:#a7b6c6}
#vm-stage{position:fixed;inset:0;z-index:0;background:#0b0d12;pointer-events:none}
#vm-stage>*{position:fixed}
#canvas-container.vm-active::after{display:none}
#canvas-container.vm-active{box-shadow:none}
#vm-overlay{z-index:4}
#vm-edges{z-index:3;pointer-events:none}
#vm-wipe{z-index:5;width:4px;margin-left:-2px;background:#facc15;cursor:ew-resize;pointer-events:auto;display:none}
`;

interface PointPx {
  u: number;
  v: number;
}

interface CalibrationFile {
  format: 'island-video-calibration';
  version: 1;
  video: { width: number; height: number; file?: string };
  court_px: CourtPointPx[];
  offset_ms?: number;
  solution?: CameraSolution | null;
}

/** Accepts the formats tools/m6-auto/court_homography.parse_court_px does, plus {name,u,v}. */
export function parseCourtPx(raw: unknown): CourtPointPx[] {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let v: any = raw;
  if (typeof v === 'string') v = JSON.parse(v);
  if (v && !Array.isArray(v) && typeof v === 'object' && 'court_px' in v) v = v.court_px;
  const out: CourtPointPx[] = [];
  if (Array.isArray(v)) {
    for (const e of v) {
      if (Array.isArray(e) && e.length >= 3) out.push({ name: String(e[0]), u: Number(e[1]), v: Number(e[2]) });
      else if (e && typeof e === 'object') {
        if (typeof e.name === 'string' && Array.isArray(e.px)) out.push({ name: e.name, u: Number(e.px[0]), v: Number(e.px[1]) });
        else if (typeof e.name === 'string') out.push({ name: e.name, u: Number(e.u), v: Number(e.v) });
      }
    }
  } else if (v && typeof v === 'object') {
    for (const [k, p] of Object.entries(v)) if (Array.isArray(p)) out.push({ name: k, u: Number(p[0]), v: Number(p[1]) });
  }
  return out.filter((p) => p.name in COURT_POINTS_3D && Number.isFinite(p.u) && Number.isFinite(p.v));
}

export class VideoMatchMode {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly game: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private h: any;
  readonly ctx: VideoMatchContext;
  private plugins: VideoMatchPlugin[] = [];
  private pluginErrors = new Set<string>();

  // media
  private stage!: HTMLDivElement;
  private video: HTMLVideoElement | null = null;
  private image: HTMLImageElement | null = null;
  private blank: HTMLCanvasElement;
  private mediaW = 1280;
  private mediaH = 720;
  private mediaName = '';
  private overlayCanvas: HTMLCanvasElement;
  private edgesCanvas: HTMLCanvasElement;
  private wipeHandle: HTMLDivElement;
  private videoRect = { x: 0, y: 0, w: 1280, h: 720 };
  private gameRect = { x: 0, y: 0, w: 1280, h: 720 };

  // calibration
  private points = new Map<string, PointPx>();
  private selected = POINT_ORDER[0];
  private result: SolveResult | null = null;
  private solution: CameraSolution | null = null;
  private autoSolve = true;
  private solvePrincipal = false;
  private calibrating = false;
  private drag: { name: string; isNew: boolean } | null = null;

  // display
  private view: ViewMode = 'overlay';
  private opacity = 0.6;
  private wipe = 0.5;
  private courtOnly = false;
  private showLines = true;
  private showPoints = true;
  private showHud = false;
  private savedBackground: unknown = undefined;

  // time
  private track: TrackFile | null = null;
  private virtualTime = 0;
  private playing = false;
  private rate = 1;
  private offsetMs = 0;
  private loopA: number | null = null;
  private loopB: number | null = null;
  private loopOn = false;
  private fps = 30;
  private simMode: SimMode = 'video';
  private savedSimSpeed: number;
  private lastSimT: number | null = null;

  private frameNo = 0;

  // edges
  private edgeFrame = 0;
  private edgeVideoKey = '';
  private edgeWork: HTMLCanvasElement;
  private edgeVideoMag: Uint8ClampedArray | null = null;
  private edgeGameMag: Uint8ClampedArray | null = null;

  // ui
  private panel!: HTMLDivElement;
  private pluginPanel!: HTMLDivElement;
  private logEl!: HTMLDivElement;
  private els: Record<string, HTMLElement> = {};
  private loupe!: HTMLCanvasElement;
  private logLines: string[] = [];

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  constructor(game: any) {
    this.game = game;
    this.h = game.getVideoMatchHandles();
    this.savedSimSpeed = game.simSpeed;

    const style = document.createElement('style');
    style.textContent = CSS;
    document.head.appendChild(style);

    this.blank = document.createElement('canvas');
    this.overlayCanvas = document.createElement('canvas');
    this.overlayCanvas.id = 'vm-overlay';
    this.edgesCanvas = document.createElement('canvas');
    this.edgesCanvas.id = 'vm-edges';
    this.edgeWork = document.createElement('canvas');
    this.wipeHandle = document.createElement('div');
    this.wipeHandle.id = 'vm-wipe';

    const self = this;
    const overlay2d = this.overlayCanvas.getContext('2d')!;
    this.buildStage();
    this.buildPanel();
    this.ctx = {
      game,
      videoTime: () => self.trackTime(),
      get video() {
        return self.video;
      },
      get track() {
        return self.track;
      },
      get solution() {
        return self.solution;
      },
      overlay: overlay2d,
      project: (x: number, y: number, z: number) => (self.solution ? projectWithSolution(self.solution, x, y, z) : null),
      panel: this.pluginPanel,
      log: (msg: string) => self.log(msg),
    };

    // take over the camera and viewport
    game.externalViewport = true;
    this.h.dynamicCam.frozen = true;
    this.h.container.classList.add('vm-active');
    this.h.container.style.zIndex = '2';
    this.setHud(false);
    this.setMediaSize(1280, 720);
    this.setSimMode('video');

    game.videoMatchHooks = {
      beforeRender: (dt: number) => this.beforeRender(dt),
      afterRender: () => this.afterRender(),
    };
    window.addEventListener('resize', () => this.layout());
    window.addEventListener('keydown', this.onKey, true);
    setInterval(() => {
      if (this.video) this.checkLoop();
    }, 20);

    for (const make of VIDEO_MATCH_PLUGINS) {
      try {
        const p = make();
        p.attach(this.ctx);
        this.plugins.push(p);
      } catch (e) {
        this.log(`外掛載入失敗：${(e as Error).message}`);
      }
    }
    this.layout();
    this.refreshUI();
    this.log(`影片對照模式啟動（${this.plugins.length} 個外掛）。按 V 開關面板。`);
  }

  // ------------------------------------------------------------------ media / layout

  private buildStage(): void {
    this.stage = document.createElement('div');
    this.stage.id = 'vm-stage';
    document.body.appendChild(this.stage);
    this.blank.style.zIndex = '1';
    this.stage.appendChild(this.blank);
    document.body.appendChild(this.edgesCanvas);
    document.body.appendChild(this.overlayCanvas);
    document.body.appendChild(this.wipeHandle);
    this.overlayCanvas.style.position = 'fixed';
    this.edgesCanvas.style.position = 'fixed';
    this.wipeHandle.style.position = 'fixed';
    this.overlayCanvas.style.pointerEvents = 'none';

    this.overlayCanvas.addEventListener('pointerdown', this.onPointerDown);
    this.overlayCanvas.addEventListener('pointermove', this.onPointerMove);
    this.overlayCanvas.addEventListener('pointerup', this.onPointerUp);
    this.overlayCanvas.addEventListener('pointercancel', this.onPointerUp);

    let wipeDrag = false;
    this.wipeHandle.addEventListener('pointerdown', (e) => {
      wipeDrag = true;
      this.wipeHandle.setPointerCapture(e.pointerId);
    });
    this.wipeHandle.addEventListener('pointermove', (e) => {
      if (!wipeDrag) return;
      const r = this.videoRect;
      this.setWipe((e.clientX - r.x) / r.w);
    });
    this.wipeHandle.addEventListener('pointerup', () => (wipeDrag = false));
  }

  private mediaEl(): HTMLElement {
    return this.video ?? this.image ?? this.blank;
  }

  private mediaSource(): CanvasImageSource {
    return (this.video ?? this.image ?? this.blank) as CanvasImageSource;
  }

  /** Set the native media size (blank background when no video/image is loaded); rescales clicked points. */
  private setMediaSize(w: number, h: number): void {
    w = Math.max(16, Math.round(w));
    h = Math.max(16, Math.round(h));
    if (this.points.size && (w !== this.mediaW || h !== this.mediaH)) {
      const sx = w / this.mediaW, sy = h / this.mediaH;
      for (const p of this.points.values()) {
        p.u *= sx;
        p.v *= sy;
      }
      this.log(`點座標依影片尺寸縮放 ${sx.toFixed(3)}×${sy.toFixed(3)}`);
      this.solution = null;
      this.result = null;
    }
    this.mediaW = w;
    this.mediaH = h;
    this.overlayCanvas.width = w;
    this.overlayCanvas.height = h;
    if (!this.video && !this.image) {
      this.blank.width = w;
      this.blank.height = h;
      const g = this.blank.getContext('2d')!;
      g.fillStyle = '#20242c';
      g.fillRect(0, 0, w, h);
    }
    this.edgeVideoKey = '';
    this.layout();
  }

  private clearMedia(): void {
    if (this.video) {
      this.video.pause();
      URL.revokeObjectURL(this.video.src);
      this.video.remove();
      this.video = null;
    }
    if (this.image) {
      this.image.remove();
      this.image = null;
    }
    this.blank.style.display = '';
  }

  loadVideoFile(file: File): void {
    this.clearMedia();
    const v = document.createElement('video');
    v.muted = true;
    v.playsInline = true;
    v.preload = 'auto';
    v.style.zIndex = '1';
    v.src = URL.createObjectURL(file);
    this.mediaName = file.name;
    v.addEventListener('loadedmetadata', () => {
      this.blank.style.display = 'none';
      this.setMediaSize(v.videoWidth, v.videoHeight);
      this.log(`影片 ${file.name}：${v.videoWidth}×${v.videoHeight}，${v.duration.toFixed(1)} 秒`);
      this.checkTrackSize();
      this.refreshUI();
    });
    v.addEventListener('error', () => this.log('影片無法播放（格式不支援？）'));
    v.playbackRate = this.rate;
    this.video = v;
    this.stage.appendChild(v);
  }

  /** Still image as the "video" (also for tests). Resolves once loaded. */
  setBackgroundImage(url: string, name = 'image'): Promise<void> {
    this.clearMedia();
    const img = new Image();
    img.style.zIndex = '1';
    this.image = img;
    this.mediaName = name;
    return new Promise((resolve, reject) => {
      img.onload = () => {
        this.blank.style.display = 'none';
        this.stage.appendChild(img);
        this.setMediaSize(img.naturalWidth, img.naturalHeight);
        this.log(`背景圖 ${name}：${img.naturalWidth}×${img.naturalHeight}`);
        this.refreshUI();
        resolve();
      };
      img.onerror = () => reject(new Error('image failed to load'));
      img.src = url;
    });
  }

  private fit(availX: number, availY: number, availW: number, availH: number) {
    const s = Math.min(availW / this.mediaW, availH / this.mediaH);
    const w = this.mediaW * s, h = this.mediaH * s;
    return { x: availX + (availW - w) / 2, y: availY + (availH - h) / 2, w, h };
  }

  layout(): void {
    const W = window.innerWidth, H = Math.max(1, window.innerHeight);
    if (this.view === 'side') {
      this.videoRect = this.fit(0, 0, W / 2, H);
      this.gameRect = this.fit(W / 2, 0, W / 2, H);
    } else {
      this.videoRect = this.fit(0, 0, W, H);
      this.gameRect = { ...this.videoRect };
    }
    const place = (el: HTMLElement, r: { x: number; y: number; w: number; h: number }) => {
      el.style.left = `${r.x}px`;
      el.style.top = `${r.y}px`;
      el.style.width = `${r.w}px`;
      el.style.height = `${r.h}px`;
    };
    place(this.mediaEl(), this.videoRect);
    place(this.overlayCanvas, this.videoRect);
    place(this.edgesCanvas, this.videoRect);
    const c = this.h.container as HTMLElement;
    place(c, this.gameRect);
    this.h.renderer.setSize(this.gameRect.w, this.gameRect.h);
    this.applyViewStyle();
    this.applyCamera();
  }

  private applyViewStyle(): void {
    const c = this.h.container as HTMLElement;
    const v = this.view;
    c.style.opacity = v === 'side' || v === 'diff' ? '1' : v === 'onion' ? '0.5' : String(this.opacity);
    c.style.mixBlendMode = v === 'diff' ? 'difference' : '';
    c.style.clipPath = v === 'wipe' ? `inset(0 0 0 ${this.wipe * this.gameRect.w}px)` : '';
    this.wipeHandle.style.display = v === 'wipe' ? 'block' : 'none';
    this.wipeHandle.style.left = `${this.videoRect.x + this.wipe * this.videoRect.w}px`;
    this.wipeHandle.style.top = `${this.videoRect.y}px`;
    this.wipeHandle.style.height = `${this.videoRect.h}px`;
    this.edgesCanvas.style.display = v === 'onion' ? 'block' : 'none';
    // transparent clear whenever the game is drawn over the video
    const scene = this.h.scene;
    if (v === 'side') {
      if (this.savedBackground !== undefined) {
        scene.background = this.savedBackground;
        this.savedBackground = undefined;
      }
    } else if (scene.background) {
      this.savedBackground = scene.background;
      scene.background = null;
    }
  }

  // ------------------------------------------------------------------ camera

  /** Pose the three.js camera from the solution (or keep its pose, matching the video aspect only). */
  private applyCamera(): void {
    const cam = this.h.camera;
    const s = this.solution;
    if (!s) {
      cam.aspect = this.mediaW / this.mediaH;
      if (cam.view?.enabled) cam.clearViewOffset();
      cam.updateProjectionMatrix();
      return;
    }
    const W = s.width, H = s.height;
    const f = H / 2 / Math.tan((s.fovYDeg * Math.PI) / 360);
    const [cx, cy] = s.principal;
    if (Math.abs(cx - W / 2) < 1e-6 && Math.abs(cy - H / 2) < 1e-6) {
      if (cam.view?.enabled) cam.clearViewOffset();
      cam.fov = s.fovYDeg;
      cam.aspect = W / H;
    } else {
      // off-centre principal point: a larger virtual image centred on (cx, cy), rendered window = the video
      const fullW = 2 * Math.max(cx, W - cx);
      const fullH = 2 * Math.max(cy, H - cy);
      cam.fov = (2 * Math.atan(fullH / 2 / f) * 180) / Math.PI;
      cam.aspect = fullW / fullH;
      cam.setViewOffset(fullW, fullH, fullW / 2 - cx, fullH / 2 - cy, W, H);
    }
    cam.position.set(s.position[0], s.position[1], s.position[2]);
    cam.quaternion.set(s.quaternion[0], s.quaternion[1], s.quaternion[2], s.quaternion[3]);
    cam.updateProjectionMatrix();
    cam.updateMatrixWorld(true);
  }

  /** Project with the live three.js camera (what the renderer uses), in video px. */
  projectThree(x: number, y: number, z: number): { u: number; v: number } | null {
    const cam = this.h.camera;
    cam.updateMatrixWorld(true);
    const p = new this.h.THREE.Vector3(x, y, z);
    const pc = p.clone().applyMatrix4(cam.matrixWorldInverse);
    if (pc.z >= 0) return null;
    p.project(cam);
    return { u: ((p.x + 1) / 2) * this.mediaW, v: ((1 - p.y) / 2) * this.mediaH };
  }

  applySolution(s: CameraSolution | null): void {
    this.solution = s;
    this.applyCamera();
    this.refreshUI();
  }

  setCalibration(courtPx: CourtPointPx[] | unknown, w?: number, h?: number): void {
    if (w && h && !this.video && !this.image) this.setMediaSize(w, h);
    const pts = parseCourtPx(courtPx);
    this.points.clear();
    const sx = w && h ? this.mediaW / w : 1, sy = w && h ? this.mediaH / h : 1;
    for (const p of pts) this.points.set(p.name, { u: p.u * sx, v: p.v * sy });
    this.result = null;
    this.solution = null;
    if (this.autoSolve && this.floorCount() >= 4) this.trySolve();
    this.refreshUI();
  }

  private floorCount(): number {
    let n = 0;
    for (const k of this.points.keys()) if (COURT_POINTS_3D[k][1] === 0) n++;
    return n;
  }

  courtPx(): CourtPointPx[] {
    return [...this.points.entries()].map(([name, p]) => ({ name, u: p.u, v: p.v }));
  }

  solve(): SolveResult {
    const res = solveCamera(this.courtPx(), this.mediaW, this.mediaH, { solvePrincipal: this.solvePrincipal });
    this.result = res;
    this.solution = res.solution;
    this.applyCamera();
    const s = res.solution;
    this.log(
      `解算：視角 ${s.fovYDeg.toFixed(2)}°，位置 (${s.position.map((v) => v.toFixed(2)).join(', ')}) m，` +
        `誤差 RMS ${s.rmsPx.toFixed(2)} px（${s.pointsUsed} 點，${res.init === 'zhang' ? '解析初值' : '視角搜尋初值'}）`
    );
    this.refreshUI();
    return res;
  }

  private trySolve(): void {
    try {
      this.solve();
    } catch (e) {
      this.log(`無法解算：${(e as Error).message}`);
    }
  }

  // ------------------------------------------------------------------ track / calibration files

  loadTrack(obj: unknown): void {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let t: any = obj;
    if (typeof t === 'string') t = JSON.parse(t);
    if (t === null) {
      this.track = null;
      this.notifyTrack();
      return;
    }
    if (!t || t.format !== 'island-video-track') throw new Error('不是 island-video-track 檔');
    if (t.version !== 1) this.log(`軌跡檔版本 ${t.version}（預期 1），照樣載入`);
    this.track = t as TrackFile;
    if (t.video?.fps > 0) this.fps = t.video.fps;
    const nFrames = (t.players ?? []).reduce((a: number, p: { frames?: unknown[] }) => a + (p.frames?.length ?? 0), 0);
    this.log(`軌跡檔：${t.players?.length ?? 0} 位球員、${nFrames} 幀、${t.events?.length ?? 0} 個事件，${this.fps} fps`);
    if (Array.isArray(t.court_px) && t.court_px.length) {
      this.setCalibration(t.court_px, t.video?.width, t.video?.height);
    } else if (t.video?.width && t.video?.height && !this.video && !this.image) {
      this.setMediaSize(t.video.width, t.video.height);
    }
    this.checkTrackSize();
    this.notifyTrack();
    this.refreshUI();
  }

  /** Track landmarks are in the track's own video px; warn when the loaded media has another size. */
  private checkTrackSize(): void {
    const tv = this.track?.video;
    if (!tv || (!this.video && !this.image)) return;
    if (tv.width !== this.mediaW || tv.height !== this.mediaH) {
      this.log(`注意：軌跡檔是 ${tv.width}×${tv.height}，載入的影片是 ${this.mediaW}×${this.mediaH}；骨架座標不會自動縮放`);
    }
  }

  private notifyTrack(): void {
    for (const p of this.plugins) {
      try {
        p.onTrack?.(this.ctx, this.track);
      } catch (e) {
        this.log(`外掛 ${p.name} onTrack 錯誤：${(e as Error).message}`);
      }
    }
  }

  calibrationJSON(): CalibrationFile {
    return {
      format: 'island-video-calibration',
      version: 1,
      video: { width: this.mediaW, height: this.mediaH, ...(this.mediaName ? { file: this.mediaName } : {}) },
      court_px: this.courtPx(),
      offset_ms: this.offsetMs,
      solution: this.solution,
    };
  }

  loadCalibration(obj: unknown): void {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let c: any = obj;
    if (typeof c === 'string') c = JSON.parse(c);
    if (c?.format === 'island-video-track') {
      this.loadTrack(c);
      return;
    }
    const w = c?.video?.width, h = c?.video?.height;
    if (typeof c?.offset_ms === 'number') this.offsetMs = c.offset_ms;
    this.setCalibration(c, w, h);
    if (!this.solution && this.floorCount() >= 4) this.trySolve();
    this.log(`校正檔：${this.points.size} 點`);
  }

  private download(name: string, text: string): void {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      URL.revokeObjectURL(a.href);
      a.remove();
    }, 1000);
  }

  // ------------------------------------------------------------------ time

  /** Media (video file) time in seconds. */
  mediaTime(): number {
    return this.video ? this.video.currentTime : this.virtualTime;
  }

  /** Track/game time = media time + offset (ctx.videoTime()). */
  trackTime(): number {
    return this.mediaTime() + this.offsetMs / 1000;
  }

  duration(): number {
    if (this.video && Number.isFinite(this.video.duration)) return this.video.duration;
    let d = 0;
    for (const p of this.track?.players ?? []) {
      const f = p.frames;
      if (f.length) d = Math.max(d, f[f.length - 1].t);
    }
    return d > 0 ? d : 60;
  }

  setVideoTime(t: number): void {
    t = Math.max(0, Math.min(this.duration(), t));
    if (this.video) this.video.currentTime = t;
    else this.virtualTime = t;
    this.refreshTime();
  }

  play(): void {
    this.playing = true;
    if (this.video) void this.video.play().catch(() => this.log('影片無法播放'));
    this.refreshTime();
  }

  pause(): void {
    this.playing = false;
    this.video?.pause();
    this.refreshTime();
  }

  togglePlay(): void {
    if (this.isPlaying()) this.pause();
    else this.play();
  }

  isPlaying(): boolean {
    return this.video ? !this.video.paused : this.playing;
  }

  /** Step whole frames (snapped to the frame grid; +0.1 ms so the browser shows that frame, not the one before). */
  stepFrames(n: number): void {
    this.pause();
    const k = Math.max(0, Math.round(this.mediaTime() * this.fps) + n);
    this.setVideoTime(k / this.fps + (this.video ? 1e-4 : 0));
  }

  setRate(r: number): void {
    this.rate = Math.max(0.1, Math.min(1, r));
    if (this.video) this.video.playbackRate = this.rate;
    this.refreshTime();
  }

  setOffsetMs(ms: number): void {
    this.offsetMs = Math.round(ms * 10) / 10;
    this.refreshTime();
  }

  setLoop(a: number | null, b: number | null, on = true): void {
    this.loopA = a;
    this.loopB = b;
    this.loopOn = on && a != null && b != null && b > a;
    this.refreshTime();
  }

  /** Loop A-B: also polled every 20 ms so a slow render frame does not overshoot B by much. */
  private checkLoop(): void {
    if (!this.loopOn || this.loopA == null || this.loopB == null || !this.isPlaying()) return;
    const t = this.mediaTime();
    if (t >= this.loopB || t < this.loopA - 0.5) this.setVideoTime(this.loopA);
  }

  setSimMode(m: SimMode): void {
    this.simMode = m;
    this.game.simSpeed = m === 'run' ? this.savedSimSpeed || 1 : 0;
    this.lastSimT = null;
    this.refreshUI();
  }

  // ------------------------------------------------------------------ per frame

  private beforeRender(dt: number): void {
    // timeline
    if (!this.video && this.playing) {
      this.virtualTime += dt * this.rate;
      if (this.virtualTime >= this.duration()) {
        this.virtualTime = this.duration();
        if (!this.loopOn) this.playing = false;
      }
    }
    this.checkLoop();
    // game simulation follows the video clock
    const t = this.mediaTime();
    if (this.simMode === 'video') {
      if (this.lastSimT != null) {
        const d = t - this.lastSimT;
        if (d > 0 && d < 0.5) {
          const n = Math.max(1, Math.ceil(d * 240 - 1e-9));
          for (let i = 0; i < n; i++) this.game.stepFrame(d / n);
        }
      }
      this.lastSimT = t;
    }
    this.applyCamera();
    if (this.view !== 'side' && this.h.scene.background) {
      this.savedBackground = this.h.scene.background;
      this.h.scene.background = null;
    }

    const g = this.ctx.overlay;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, this.mediaW, this.mediaH);
    this.drawCalibration(g);
    for (const p of this.plugins) {
      try {
        p.onFrame(this.ctx);
      } catch (e) {
        if (!this.pluginErrors.has(p.name)) {
          this.pluginErrors.add(p.name);
          this.log(`外掛 ${p.name} onFrame 錯誤：${(e as Error).message}`);
        }
      }
    }
    if ((++this.frameNo & 7) === 0) this.refreshTime();
  }

  private afterRender(): void {
    if (this.view !== 'onion') return;
    this.edgeFrame++;
    const key = `${this.mediaName}|${this.mediaTime().toFixed(4)}|${this.mediaW}`;
    const ew = Math.min(640, this.mediaW);
    const eh = Math.round((this.mediaH * ew) / this.mediaW);
    if (this.edgesCanvas.width !== ew || this.edgesCanvas.height !== eh) {
      this.edgesCanvas.width = ew;
      this.edgesCanvas.height = eh;
      this.edgeVideoKey = '';
    }
    let changed = false;
    if (key !== this.edgeVideoKey && (this.edgeFrame % 3 === 0 || !this.edgeVideoMag)) {
      this.edgeVideoMag = this.sobel(this.mediaSource(), ew, eh);
      this.edgeVideoKey = key;
      changed = true;
    }
    if (this.edgeFrame % 2 === 0 || !this.edgeGameMag) {
      this.edgeGameMag = this.sobel(this.h.renderer.domElement, ew, eh);
      changed = true;
    }
    if (!changed || !this.edgeVideoMag || !this.edgeGameMag) return;
    const g = this.edgesCanvas.getContext('2d')!;
    const img = g.createImageData(ew, eh);
    const d = img.data;
    const vm = this.edgeVideoMag, gm = this.edgeGameMag;
    for (let i = 0; i < ew * eh; i++) {
      const a = vm[i], b = gm[i];
      const o = i * 4;
      d[o] = b; // game edges magenta (R+B), video edges cyan (G+B)
      d[o + 1] = a;
      d[o + 2] = Math.max(a, b);
      d[o + 3] = Math.max(a, b);
    }
    g.putImageData(img, 0, 0);
  }

  private sobel(src: CanvasImageSource, w: number, h: number): Uint8ClampedArray {
    const c = this.edgeWork;
    if (c.width !== w || c.height !== h) {
      c.width = w;
      c.height = h;
    }
    const g = c.getContext('2d', { willReadFrequently: true })!;
    g.clearRect(0, 0, w, h);
    try {
      g.drawImage(src, 0, 0, w, h);
    } catch {
      return new Uint8ClampedArray(w * h);
    }
    const px = g.getImageData(0, 0, w, h).data;
    const gray = new Float32Array(w * h);
    for (let i = 0; i < w * h; i++) gray[i] = (0.299 * px[i * 4] + 0.587 * px[i * 4 + 1] + 0.114 * px[i * 4 + 2]) * (px[i * 4 + 3] / 255);
    const out = new Uint8ClampedArray(w * h);
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const i = y * w + x;
        const gx = -gray[i - w - 1] - 2 * gray[i - 1] - gray[i + w - 1] + gray[i - w + 1] + 2 * gray[i + 1] + gray[i + w + 1];
        const gy = -gray[i - w - 1] - 2 * gray[i - w] - gray[i - w + 1] + gray[i + w - 1] + 2 * gray[i + w] + gray[i + w + 1];
        const m = Math.hypot(gx, gy);
        out[i] = m > 60 ? Math.min(255, 80 + m * 0.5) : 0;
      }
    }
    return out;
  }

  private drawCalibration(g: CanvasRenderingContext2D): void {
    const s = this.solution;
    const lw = Math.max(1, this.mediaW / 900);
    if (s && this.showLines) {
      g.lineWidth = 1.5 * lw;
      g.strokeStyle = 'rgba(250, 204, 21, 0.9)';
      g.beginPath();
      for (const [a, b] of courtLineSegments()) {
        // subdivide so a segment partly behind the camera is still drawn where visible
        let prev: { u: number; v: number } | null = null;
        for (let k = 0; k <= 16; k++) {
          const t = k / 16;
          const p = projectWithSolution(s, a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t);
          if (p && prev) {
            g.moveTo(prev.u, prev.v);
            g.lineTo(p.u, p.v);
          }
          prev = p;
        }
      }
      g.stroke();
    }
    if (this.showPoints || this.calibrating) {
      const res = new Map<string, PointResidual>();
      for (const r of this.result?.residuals ?? []) res.set(r.name, r);
      g.font = `${Math.round(11 * lw)}px system-ui, sans-serif`;
      for (const [name, p] of this.points) {
        const r = res.get(name);
        const sel = name === this.selected;
        if (r && Number.isFinite(r.pu)) {
          g.strokeStyle = '#f87171';
          g.lineWidth = lw;
          g.beginPath();
          g.moveTo(p.u, p.v);
          g.lineTo(r.pu, r.pv);
          g.stroke();
          g.fillStyle = '#f87171';
          g.fillRect(r.pu - 1.5 * lw, r.pv - 1.5 * lw, 3 * lw, 3 * lw);
        }
        g.strokeStyle = sel ? '#22d3ee' : '#34d399';
        g.lineWidth = (sel ? 2 : 1.2) * lw;
        const R = (sel ? 9 : 6) * lw;
        g.beginPath();
        g.moveTo(p.u - R, p.v);
        g.lineTo(p.u + R, p.v);
        g.moveTo(p.u, p.v - R);
        g.lineTo(p.u, p.v + R);
        g.stroke();
        if (this.calibrating || sel) {
          g.fillStyle = sel ? '#22d3ee' : 'rgba(52, 211, 153, 0.85)';
          g.fillText(zhLabel(name), p.u + R + 2, p.v - 3);
        }
      }
    }
  }

  // ------------------------------------------------------------------ calibration clicks

  private toMedia(e: PointerEvent): PointPx {
    const r = this.videoRect;
    return { u: ((e.clientX - r.x) * this.mediaW) / r.w, v: ((e.clientY - r.y) * this.mediaH) / r.h };
  }

  private onPointerDown = (e: PointerEvent): void => {
    if (!this.calibrating) return;
    e.preventDefault();
    const m = this.toMedia(e);
    const tol = (12 * this.mediaW) / this.videoRect.w;
    let hit: string | null = null;
    let best = tol;
    for (const [name, p] of this.points) {
      const d = Math.hypot(p.u - m.u, p.v - m.v);
      if (d < best) {
        best = d;
        hit = name;
      }
    }
    if (hit) {
      this.selected = hit;
      this.drag = { name: hit, isNew: false };
    } else {
      this.points.set(this.selected, m);
      this.drag = { name: this.selected, isNew: true };
    }
    this.overlayCanvas.setPointerCapture(e.pointerId);
    this.drawLoupe(m);
    this.refreshUI();
  };

  private onPointerMove = (e: PointerEvent): void => {
    if (!this.calibrating) return;
    const m = this.toMedia(e);
    if (this.drag) this.points.set(this.drag.name, m);
    this.drawLoupe(m);
  };

  private onPointerUp = (): void => {
    if (!this.drag) return;
    const wasNew = this.drag.isNew;
    this.drag = null;
    if (this.autoSolve && this.floorCount() >= 4) this.trySolve();
    if (wasNew) this.selectNext(1, true);
    this.refreshUI();
  };

  private selectNext(dir: number, unsetOnly = false): void {
    const i = POINT_ORDER.indexOf(this.selected);
    for (let k = 1; k <= POINT_ORDER.length; k++) {
      const n = POINT_ORDER[(i + dir * k + POINT_ORDER.length * 2) % POINT_ORDER.length];
      if (ALIASES[n] && this.points.has(ALIASES[n])) continue;
      if (!unsetOnly || !this.points.has(n)) {
        this.selected = n;
        break;
      }
    }
    this.refreshUI();
  }

  private drawLoupe(m: PointPx): void {
    const c = this.loupe;
    const g = c.getContext('2d')!;
    const half = 20;
    g.imageSmoothingEnabled = false;
    g.fillStyle = '#000';
    g.fillRect(0, 0, c.width, c.height);
    try {
      g.drawImage(this.mediaSource(), m.u - half, m.v - half, half * 2, half * 2, 0, 0, c.width, c.height);
    } catch {
      /* media not ready */
    }
    g.strokeStyle = '#22d3ee';
    g.beginPath();
    g.moveTo(c.width / 2, 0);
    g.lineTo(c.width / 2, c.height);
    g.moveTo(0, c.height / 2);
    g.lineTo(c.width, c.height / 2);
    g.stroke();
  }

  setCalibrating(on: boolean): void {
    this.calibrating = on;
    this.overlayCanvas.style.pointerEvents = on ? 'auto' : 'none';
    this.overlayCanvas.style.cursor = on ? 'crosshair' : '';
    if (on) this.pause();
    this.refreshUI();
  }

  // ------------------------------------------------------------------ display setters

  setView(v: ViewMode): void {
    if (!VIEWS.some(([k]) => k === v)) throw new Error(`unknown view ${v}`);
    this.view = v;
    this.layout();
    this.refreshUI();
  }

  setOpacity(a: number): void {
    this.opacity = Math.max(0, Math.min(1, a));
    this.applyViewStyle();
    this.refreshUI();
  }

  setWipe(x: number): void {
    this.wipe = Math.max(0, Math.min(1, x));
    this.applyViewStyle();
  }

  setCourtOnly(on: boolean): void {
    this.courtOnly = on;
    this.h.venueManager.setCourtOnly(on);
    this.refreshUI();
  }

  setShowCourtLines(on: boolean): void {
    this.showLines = on;
    this.refreshUI();
  }

  setShowPoints(on: boolean): void {
    this.showPoints = on;
    this.refreshUI();
  }

  setHud(on: boolean): void {
    this.showHud = on;
    for (const id of ['hud-root', 'menu-root']) {
      const el = document.getElementById(id);
      if (el) el.style.display = on ? '' : 'none';
    }
    this.refreshUI();
  }

  showPanel(on: boolean): void {
    this.panel.classList.toggle('vm-hidden', !on);
  }

  log(msg: string): void {
    const d = new Date();
    const ts = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
    this.logLines.push(`${ts} ${msg}`);
    if (this.logLines.length > 40) this.logLines.shift();
    if (this.logEl) {
      this.logEl.textContent = this.logLines.join('\n');
      this.logEl.scrollTop = this.logEl.scrollHeight;
    }
    console.info('[videomatch]', msg);
  }

  // ------------------------------------------------------------------ keyboard

  private onKey = (e: KeyboardEvent): void => {
    const t = e.target as HTMLElement | null;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'SELECT' || t.tagName === 'TEXTAREA')) {
      if (e.code !== 'KeyV' || (t as HTMLInputElement).type === 'number') return;
    }
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const sh = e.shiftKey;
    let used = true;
    switch (e.code) {
      case 'KeyV':
        this.showPanel(this.panel.classList.contains('vm-hidden'));
        break;
      case 'KeyK':
      case 'Space':
        if (t && t.tagName === 'BUTTON' && e.code === 'Space') {
          used = false;
          break;
        }
        this.togglePlay();
        break;
      case 'Comma':
        this.stepFrames(sh ? -10 : -1);
        break;
      case 'Period':
        this.stepFrames(sh ? 10 : 1);
        break;
      case 'BracketLeft':
        this.setOffsetMs(this.offsetMs - (sh ? 100 : 10));
        break;
      case 'BracketRight':
        this.setOffsetMs(this.offsetMs + (sh ? 100 : 10));
        break;
      case 'Minus':
        this.setRate(this.rate <= 0.25 ? 0.1 : this.rate <= 0.5 ? 0.25 : this.rate <= 0.75 ? 0.5 : 0.75);
        break;
      case 'Equal':
        this.setRate(this.rate >= 0.75 ? 1 : this.rate >= 0.5 ? 0.75 : this.rate >= 0.25 ? 0.5 : 0.25);
        break;
      case 'Digit1':
      case 'Digit2':
      case 'Digit3':
      case 'Digit4':
      case 'Digit5':
        this.setView(VIEWS[Number(e.code.slice(5)) - 1][0]);
        break;
      case 'KeyC':
        this.setCalibrating(!this.calibrating);
        break;
      case 'KeyX':
        this.selectNext(1);
        break;
      case 'KeyZ':
        this.selectNext(-1);
        break;
      case 'Enter':
        if (t && t.tagName === 'BUTTON') {
          used = false;
          break;
        }
        this.trySolve();
        break;
      case 'Delete':
      case 'Backspace':
        this.points.delete(this.selected);
        if (this.autoSolve && this.floorCount() >= 4) this.trySolve();
        this.refreshUI();
        break;
      case 'KeyI':
        this.setLoop(this.mediaTime(), this.loopB, this.loopOn || this.loopB != null);
        break;
      case 'KeyO':
        this.setLoop(this.loopA, this.mediaTime(), true);
        break;
      case 'KeyL':
        this.setLoop(this.loopA, this.loopB, !this.loopOn);
        break;
      case 'KeyG':
        this.setShowCourtLines(!this.showLines);
        break;
      case 'KeyH':
        this.setCourtOnly(!this.courtOnly);
        break;
      case 'ArrowLeft':
      case 'ArrowRight':
      case 'ArrowUp':
      case 'ArrowDown': {
        const p = this.points.get(this.selected);
        if (!this.calibrating || !p) {
          used = false;
          break;
        }
        const st = sh ? 5 : 0.5;
        if (e.code === 'ArrowLeft') p.u -= st;
        if (e.code === 'ArrowRight') p.u += st;
        if (e.code === 'ArrowUp') p.v -= st;
        if (e.code === 'ArrowDown') p.v += st;
        if (this.autoSolve && this.floorCount() >= 4) this.trySolve();
        this.drawLoupe(p);
        this.refreshUI();
        break;
      }
      default:
        used = false;
    }
    if (used) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  };

  // ------------------------------------------------------------------ panel

  private buildPanel(): void {
    const p = document.createElement('div');
    p.id = 'vm-panel';
    this.panel = p;
    p.innerHTML = `
<div class="row" style="display:flex;justify-content:space-between;align-items:center">
  <b>影片對照模式</b><button data-a="hide" title="V 鍵">收起 (V)</button></div>
<details open><summary>檔案</summary>
  <div class="row"><label>影片或圖片 <input type="file" data-f="video" accept="video/*,image/*"></label></div>
  <div class="row"><label>軌跡檔 JSON <input type="file" data-f="track" accept=".json,application/json"></label></div>
  <div class="row"><label>校正檔 JSON <input type="file" data-f="calib" accept=".json,application/json"></label>
    <button data-a="saveCalib">存校正檔</button></div>
  <div class="row muted mono" data-e="media"></div>
</details>
<details open><summary>鏡頭校正</summary>
  <div class="row"><button data-a="calib">標點模式 (C)</button><button data-a="solve">解算 (Enter)</button>
    <button data-a="clearPts">清除點</button></div>
  <div class="row"><label><input type="checkbox" data-c="auto"> 每次標點自動解算</label>
    <label><input type="checkbox" data-c="pp"> 一併解主點</label></div>
  <div style="display:flex;gap:6px;align-items:flex-start">
    <svg data-e="diagram" width="96" height="180" viewBox="-4 -7.5 8 15" style="flex:none;background:#0b1220"></svg>
    <div style="flex:1">
      <div class="muted">點 <b data-e="selname"></b><br>在影片上點一下放點，拖曳可調，方向鍵微調 0.5 px（Shift 5 px），X／Z 換點，Delete 刪點。</div>
      <canvas data-e="loupe" width="120" height="120" style="width:120px;height:120px;background:#000;margin-top:3px"></canvas>
    </div>
  </div>
  <div id="vm-pts"></div>
  <div class="row mono" data-e="sol"></div>
</details>
<details open><summary>顯示</summary>
  <div class="row" data-e="views"></div>
  <div class="row"><label>遊戲透明度 <input type="range" data-r="opacity" min="0" max="1" step="0.05"></label></div>
  <div class="row"><label><input type="checkbox" data-c="courtOnly"> 只留球場線、網與球員 (H)</label></div>
  <div class="row"><label><input type="checkbox" data-c="lines"> 畫出解算後的球場線 (G)</label>
    <label><input type="checkbox" data-c="points"> 顯示標點</label></div>
  <div class="row"><label><input type="checkbox" data-c="hud"> 顯示遊戲介面</label></div>
  <div class="row"><select data-e="disc"><option>MS</option><option>WS</option><option>MD</option><option>WD</option><option>XD</option></select>
    <button data-a="aiMatch">開始 AI 對打</button></div>
</details>
<details open><summary>時間軸</summary>
  <div class="row"><button data-a="play">播放／暫停 (K)</button><button data-a="back">◀ 一格 (,)</button><button data-a="fwd">一格 ▶ (.)</button></div>
  <div class="row"><input type="range" data-r="scrub" min="0" max="1" step="0.001" style="width:290px"></div>
  <div class="row mono" data-e="time"></div>
  <div class="row"><label>速度 <input type="range" data-r="rate" min="0.1" max="1" step="0.05"></label> <span class="mono" data-e="rate"></span></div>
  <div class="row"><label>影片↔軌跡時間差 <input type="number" data-n="offset" step="10"> ms</label>
    <button data-a="off-">−10</button><button data-a="off+">+10</button> <span class="muted">([ ])</span></div>
  <div class="row"><button data-a="loopA">設 A (I)</button><button data-a="loopB">設 B (O)</button><button data-a="loop">循環 (L)</button>
    <span class="mono" data-e="loop"></span></div>
  <div class="row"><label>遊戲模擬 <select data-e="sim"><option value="video">跟著影片時間</option><option value="run">正常執行</option><option value="pause">暫停</option></select></label></div>
</details>
<details open><summary>外掛</summary><div data-e="plugins"></div></details>
<details open><summary>訊息</summary><div id="vm-log"></div>
  <div class="muted">鍵：V 面板、K 播放、, . 逐格、- = 速度、[ ] 時間差、1–5 檢視、C 標點、G 線、H 場館、I O L 循環</div></details>`;
    document.body.appendChild(p);
    const q = <T extends HTMLElement>(sel: string) => p.querySelector(sel) as T;
    this.logEl = q('#vm-log');
    this.pluginPanel = q('[data-e=plugins]');
    this.loupe = q('[data-e=loupe]');
    for (const el of p.querySelectorAll<HTMLElement>('[data-e]')) this.els[el.dataset.e!] = el;

    // view buttons
    this.els.views.innerHTML = VIEWS.map(([k, label], i) => `<button data-view="${k}">${i + 1} ${label}</button>`).join('');
    this.els.views.addEventListener('click', (e) => {
      const b = (e.target as HTMLElement).closest('button');
      if (b?.dataset.view) this.setView(b.dataset.view as ViewMode);
    });

    // court diagram (top view, near half at the bottom, x to the right)
    const svg = this.els.diagram;
    const lines = courtLineSegments()
      .filter(([a, b]) => a[1] === 0 && b[1] === 0)
      .map(([a, b]) => `<line x1="${a[0]}" y1="${a[2]}" x2="${b[0]}" y2="${b[2]}" stroke="#64748b" stroke-width="0.06"/>`)
      .join('');
    const dots = POINT_ORDER.filter((n) => !ALIASES[n])
      .map((n) => {
        const X = COURT_POINTS_3D[n];
        const top = X[1] > 0;
        const dx = n.startsWith('net_post') ? (n.includes('left') ? -0.55 : 0.55) * (top ? 1 : 0.4) : 0;
        return `<circle data-pt="${n}" cx="${X[0] + dx}" cy="${X[2] + (top ? -0.45 : 0)}" r="${top ? 0.32 : 0.24}" fill="#334155" stroke="#94a3b8" stroke-width="0.05"><title>${zhLabel(n)}</title></circle>`;
      })
      .join('');
    svg.innerHTML = `${lines}<line x1="-3.4" y1="0" x2="3.4" y2="0" stroke="#e2e8f0" stroke-width="0.1"/>${dots}`;
    svg.addEventListener('click', (e) => {
      const n = (e.target as Element).getAttribute('data-pt');
      if (n) {
        this.selected = n;
        this.refreshUI();
      }
    });
    this.els.ptsList = q('#vm-pts');
    this.els.ptsList.addEventListener('click', (e) => {
      const row = (e.target as HTMLElement).closest('[data-pt]') as HTMLElement | null;
      if (row) {
        this.selected = row.dataset.pt!;
        this.refreshUI();
      }
    });

    p.addEventListener('click', (e) => {
      const a = (e.target as HTMLElement).closest('button')?.dataset.a;
      if (!a) return;
      switch (a) {
        case 'hide': this.showPanel(false); break;
        case 'saveCalib': this.download('calibration.json', JSON.stringify(this.calibrationJSON(), null, 2)); break;
        case 'calib': this.setCalibrating(!this.calibrating); break;
        case 'solve': this.trySolve(); break;
        case 'clearPts':
          this.points.clear();
          this.result = null;
          this.solution = null;
          this.selected = POINT_ORDER[0];
          this.refreshUI();
          break;
        case 'aiMatch':
          this.game.startMatch({ controlMode: 'ai_vs_ai', discipline: (this.els.disc as HTMLSelectElement).value });
          this.setHud(this.showHud);
          break;
        case 'play': this.togglePlay(); break;
        case 'back': this.stepFrames(-1); break;
        case 'fwd': this.stepFrames(1); break;
        case 'off-': this.setOffsetMs(this.offsetMs - 10); break;
        case 'off+': this.setOffsetMs(this.offsetMs + 10); break;
        case 'loopA': this.setLoop(this.mediaTime(), this.loopB, this.loopB != null); break;
        case 'loopB': this.setLoop(this.loopA, this.mediaTime(), true); break;
        case 'loop': this.setLoop(this.loopA, this.loopB, !this.loopOn); break;
      }
    });
    p.addEventListener('change', (e) => {
      const el = e.target as HTMLInputElement;
      if (el.dataset.f) {
        const file = el.files?.[0];
        if (!file) return;
        if (el.dataset.f === 'video') {
          if (file.type.startsWith('image/')) void this.setBackgroundImage(URL.createObjectURL(file), file.name);
          else this.loadVideoFile(file);
        } else {
          file.text().then((txt) => {
            try {
              if (el.dataset.f === 'track') this.loadTrack(txt);
              else this.loadCalibration(txt);
            } catch (err) {
              this.log(`讀檔失敗：${(err as Error).message}`);
            }
          });
        }
        el.value = '';
        return;
      }
      const c = el.dataset.c;
      if (c === 'auto') this.autoSolve = el.checked;
      if (c === 'pp') this.solvePrincipal = el.checked;
      if (c === 'courtOnly') this.setCourtOnly(el.checked);
      if (c === 'lines') this.setShowCourtLines(el.checked);
      if (c === 'points') this.setShowPoints(el.checked);
      if (c === 'hud') this.setHud(el.checked);
      if (el.dataset.n === 'offset') this.setOffsetMs(Number(el.value) || 0);
      if ((el as unknown as HTMLSelectElement) === this.els.sim) this.setSimMode((el as unknown as HTMLSelectElement).value as SimMode);
    });
    p.addEventListener('input', (e) => {
      const el = e.target as HTMLInputElement;
      if (el.dataset.r === 'opacity') this.setOpacity(Number(el.value));
      if (el.dataset.r === 'rate') this.setRate(Number(el.value));
      if (el.dataset.r === 'scrub') {
        this.pause();
        this.setVideoTime(Number(el.value) * this.duration());
      }
    });
  }

  private refreshTime(): void {
    if (!this.els.time) return;
    const t = this.mediaTime();
    const d = this.duration();
    this.els.time.textContent = `影片 ${t.toFixed(3)} s · 第 ${Math.round(t * this.fps)} 格 · 軌跡 ${this.trackTime().toFixed(3)} s · ${this.isPlaying() ? '播放中' : '暫停'}`;
    const scrub = this.panel.querySelector('[data-r=scrub]') as HTMLInputElement;
    if (document.activeElement !== scrub) scrub.value = String(d > 0 ? t / d : 0);
    this.els.rate.textContent = `${this.rate.toFixed(2)}×`;
    (this.panel.querySelector('[data-r=rate]') as HTMLInputElement).value = String(this.rate);
    const off = this.panel.querySelector('[data-n=offset]') as HTMLInputElement;
    if (document.activeElement !== off) off.value = String(this.offsetMs);
    this.els.loop.textContent = `A ${this.loopA?.toFixed(2) ?? '–'} B ${this.loopB?.toFixed(2) ?? '–'} ${this.loopOn ? '循環中' : ''}`;
  }

  private refreshUI(): void {
    if (!this.panel || !this.els.sol) return;
    const p = this.panel;
    const setCheck = (k: string, v: boolean) => ((p.querySelector(`[data-c=${k}]`) as HTMLInputElement).checked = v);
    setCheck('auto', this.autoSolve);
    setCheck('pp', this.solvePrincipal);
    setCheck('courtOnly', this.courtOnly);
    setCheck('lines', this.showLines);
    setCheck('points', this.showPoints);
    setCheck('hud', this.showHud);
    (p.querySelector('[data-r=opacity]') as HTMLInputElement).value = String(this.opacity);
    (this.els.sim as HTMLSelectElement).value = this.simMode;
    p.querySelector('[data-a=calib]')!.classList.toggle('on', this.calibrating);
    for (const b of this.els.views.querySelectorAll<HTMLElement>('button')) b.classList.toggle('on', b.dataset.view === this.view);
    this.els.media.textContent = `${this.video ? '影片' : this.image ? '圖片' : '無影片'} ${this.mediaName} ${this.mediaW}×${this.mediaH}` +
      (this.track ? ` · 軌跡 ${this.track.players.length} 人` : '');
    this.els.selname.textContent = zhLabel(this.selected);

    const res = new Map<string, PointResidual>();
    for (const r of this.result?.residuals ?? []) res.set(r.name, r);
    const rows = POINT_ORDER.filter((n) => !ALIASES[n] || this.points.has(n)).map((n) => {
      const pt = this.points.get(n);
      const r = res.get(n);
      const cls = [n === this.selected ? 'sel' : '', pt ? 'set' : '', r && r.errPx > 3 ? 'bad' : ''].join(' ');
      const right = pt ? `${pt.u.toFixed(1)}, ${pt.v.toFixed(1)}${r ? ` · ${r.errPx.toFixed(2)} px` : ''}` : '';
      return `<div class="${cls}" data-pt="${n}" title="${n}"><span>${zhLabel(n)}</span><span class="mono">${right}</span></div>`;
    });
    this.els.ptsList.innerHTML = rows.join('');
    this.els.ptsList.querySelector('.sel')?.scrollIntoView({ block: 'nearest' });
    for (const c of this.els.diagram.querySelectorAll<SVGCircleElement>('circle')) {
      const n = c.getAttribute('data-pt')!;
      c.setAttribute('fill', this.points.has(n) ? '#34d399' : '#334155');
      c.setAttribute('stroke', n === this.selected ? '#22d3ee' : '#94a3b8');
      c.setAttribute('stroke-width', n === this.selected ? '0.14' : '0.05');
    }
    const s = this.solution;
    this.els.sol.innerHTML = s
      ? `垂直視角 ${s.fovYDeg.toFixed(2)}°<br>鏡頭位置 x ${s.position[0].toFixed(2)}、高 ${s.position[1].toFixed(2)}、z ${s.position[2].toFixed(2)} m<br>` +
        `重投影誤差 RMS ${s.rmsPx.toFixed(2)} px（${s.pointsUsed} 點）` +
        (Math.abs(s.principal[0] - s.width / 2) > 0.01 || Math.abs(s.principal[1] - s.height / 2) > 0.01
          ? `<br>主點 (${s.principal[0].toFixed(1)}, ${s.principal[1].toFixed(1)})`
          : '')
      : `<span class="muted">已標 ${this.points.size} 點（地面 ${this.floorCount()}），至少 4 個地面點才能解算</span>`;
    this.refreshTime();
  }

  getState() {
    return {
      media: { kind: this.video ? 'video' : this.image ? 'image' : 'blank', name: this.mediaName, width: this.mediaW, height: this.mediaH },
      videoRect: { ...this.videoRect },
      gameRect: { ...this.gameRect },
      view: this.view,
      opacity: this.opacity,
      courtOnly: this.courtOnly,
      points: this.courtPx(),
      solution: this.solution,
      residuals: this.result?.residuals ?? [],
      time: { media: this.mediaTime(), track: this.trackTime(), playing: this.isPlaying(), rate: this.rate, offsetMs: this.offsetMs, fps: this.fps, loopA: this.loopA, loopB: this.loopB, loopOn: this.loopOn },
      simMode: this.simMode,
      plugins: this.plugins.map((p) => p.name),
      hasTrack: !!this.track,
    };
  }
}

/** Public headless/test API on window.__island.videoMatch (plugins may add their own members). */
export interface VideoMatchApi {
  mode: VideoMatchMode;
  ctx: VideoMatchContext;
  loadTrack(obj: unknown): void;
  setCalibration(courtPx: unknown, w?: number, h?: number): void;
  solve(): SolveResult;
  setVideoTime(t: number): void;
  getSolution(): CameraSolution | null;
  setView(mode: ViewMode): void;
  project(x: number, y: number, z: number): { u: number; v: number } | null;
  [extra: string]: unknown;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function startVideoMatch(game: any): VideoMatchMode {
  const m = new VideoMatchMode(game);
  const api: VideoMatchApi = {
    mode: m,
    ctx: m.ctx,
    loadTrack: (o) => m.loadTrack(o),
    setCalibration: (c, w, h) => m.setCalibration(c, w, h),
    solve: () => m.solve(),
    setVideoTime: (t) => m.setVideoTime(t),
    getSolution: () => m.ctx.solution,
    setView: (v) => m.setView(v),
    project: (x, y, z) => m.ctx.project(x, y, z),
    // extras
    projectThree: (x: number, y: number, z: number) => m.projectThree(x, y, z),
    applySolution: (s: CameraSolution | null) => m.applySolution(s),
    loadCalibration: (o: unknown) => m.loadCalibration(o),
    calibration: () => m.calibrationJSON(),
    setBackgroundImage: (url: string) => m.setBackgroundImage(url),
    setOpacity: (a: number) => m.setOpacity(a),
    setWipe: (x: number) => m.setWipe(x),
    setCourtOnly: (on: boolean) => m.setCourtOnly(on),
    setShowCourtLines: (on: boolean) => m.setShowCourtLines(on),
    setShowPoints: (on: boolean) => m.setShowPoints(on),
    setHud: (on: boolean) => m.setHud(on),
    showPanel: (on: boolean) => m.showPanel(on),
    setCalibrating: (on: boolean) => m.setCalibrating(on),
    play: () => m.play(),
    pause: () => m.pause(),
    stepFrames: (n: number) => m.stepFrames(n),
    setRate: (r: number) => m.setRate(r),
    setOffsetMs: (ms: number) => m.setOffsetMs(ms),
    setLoop: (a: number | null, b: number | null, on?: boolean) => m.setLoop(a, b, on),
    setSimMode: (s: SimMode) => m.setSimMode(s),
    videoTime: () => m.trackTime(),
    mediaTime: () => m.mediaTime(),
    getState: () => m.getState(),
    courtPoints: COURT_POINTS_3D,
  };
  const w = window as unknown as { __island?: Record<string, unknown> };
  const island: Record<string, unknown> = (w.__island ??= { game });
  island.game ??= game;
  // plugins attached in the constructor may already have added members (metrics, puppet): keep them
  island.videoMatch = Object.assign((island.videoMatch as Record<string, unknown> | undefined) ?? {}, api);
  return m;
}
