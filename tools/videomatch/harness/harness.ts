/**
 * Stand-in for the video-match shell (vm-cam): a fake VideoMatchContext with a known broadcast-like camera,
 * so the track plugins can be tested before the shell exists. Driven by tools/videomatch/e2e.mjs.
 */
import * as THREE from 'three';
import { BadmintonGame } from '../../../src/game/BadmintonGame';
import { VIDEO_MATCH_PLUGINS } from '../../../src/debug/videomatch/plugins';
import type { CameraSolution, TrackFile, VideoMatchContext, VideoMatchPlugin } from '../../../src/debug/videomatch/types';
import { syntheticTrack, recordingSamples, type JointSample } from '../../../src/debug/videomatch/SyntheticTrack';
import { computeMatchMetrics } from '../../../src/debug/videomatch/MatchMetrics';
import { normaliseTrack, findPlayer } from '../../../src/debug/videomatch/TrackFormat';
import { recordPuppet } from '../../../src/debug/videomatch/PuppetDriver';
import { GAME_JOINTS, jointsAt, vmShared, type GameJoint, type XYZ } from '../../../src/debug/videomatch/VmShared';
import type { StepLike } from '../../../src/debug/videomatch/MetricsMath';
import type { ProceduralCharacter } from '../../../src/characters/ProceduralCharacter';

const W = 1280;
const H = 720;
// the harness has a fixed 1280x720 'video' area: keep the game's own resize handler from resizing the canvas
window.addEventListener('resize', (e) => e.stopImmediatePropagation(), true);
const game = new BadmintonGame(document.getElementById('canvas-container')!, () => {});
game.simSpeed = 0; // the harness steps the simulation itself
game.simStepHz = 240;

// Known camera: behind and above the near baseline, like a TV main camera
const cam = new THREE.PerspectiveCamera(30, W / H, 0.1, 200);
cam.position.set(0.4, 8.2, 15.8);
cam.lookAt(0, 0, 0.6);
cam.updateMatrixWorld(true);
const v3 = new THREE.Vector3();
const project = (x: number, y: number, z: number): { u: number; v: number } | null => {
  v3.set(x, y, z).applyMatrix4(cam.matrixWorldInverse);
  if (v3.z > -0.05) return null; // behind the camera
  v3.applyMatrix4(cam.projectionMatrix);
  return { u: ((v3.x + 1) / 2) * W, v: ((1 - v3.y) / 2) * H };
};
const solution: CameraSolution = {
  width: W,
  height: H,
  fovYDeg: cam.fov,
  principal: [W / 2, H / 2],
  position: [cam.position.x, cam.position.y, cam.position.z],
  quaternion: [cam.quaternion.x, cam.quaternion.y, cam.quaternion.z, cam.quaternion.w],
  rmsPx: 0,
  pointsUsed: 10,
};
const overlay = (document.getElementById('overlay') as HTMLCanvasElement).getContext('2d')!;
let vt = 0;
const logs: string[] = [];
const ctx: VideoMatchContext = {
  game,
  videoTime: () => vt,
  video: null,
  track: null,
  solution,
  overlay,
  project,
  panel: document.getElementById('panel')!,
  log: (m) => {
    logs.push(m);
    console.info(`[vm] ${m}`);
  },
};
let plugins: VideoMatchPlugin[] = [];

function nearActor(): ProceduralCharacter {
  return game.getPlayers().find((p) => p.team === 'near' && p.slotIndex === 0)!;
}

function jointsOf(p: ProceduralCharacter): Record<GameJoint, XYZ> {
  const pr = p.getMotionProbe(true);
  return pr.joints as unknown as Record<GameJoint, XYZ>;
}

const H_ = {
  W,
  H,
  logs,
  startMatch(discipline = 'MS'): void {
    game.startMatch({ discipline: discipline as never, controlMode: 'ai_vs_ai', soundEnabled: false, pointsToWin: 21, setsToWin: 2, difficulty: 'open' });
  },
  /** Run the AI rally and record a player (joints @ recordHz, root, foot landings, contacts); `far` keeps the far one too */
  recordAi(seconds: number, hz = 240, recordHz = 120): { samples: JointSample[]; steps: StepLike[]; hits: number[]; far: { samples: JointSample[]; steps: StepLike[]; hits: number[] } } {
    const dt = 1 / hz;
    const every = Math.round(hz / recordHz);
    const mk = () => ({ samples: [] as JointSample[], steps: [] as StepLike[], hits: [] as number[], was: { l: false, r: false }, lastRel: null as number | null });
    const rec = { near: mk(), far: mk() };
    const n = Math.round(seconds * hz);
    for (let s = 0; s < n; s++) {
      game.stepFrame(dt);
      const t = s * dt;
      for (const side of ['near', 'far'] as const) {
        const a = game.getPlayers().find((p) => p.team === side && p.slotIndex === 0)!;
        const R = rec[side];
        const pr = a.getMotionProbe(s % every === 0);
        for (const f of ['l', 'r'] as const) {
          const ft = pr.feet[f];
          if (R.was[f] && !ft.stepping) R.steps.push({ t, foot: f === 'l' ? 'L' : 'R', x: ft.anchor.x, z: ft.anchor.z });
          R.was[f] = ft.stepping;
        }
        const rel = pr.tRelToContact;
        if (rel !== null && R.lastRel !== null && R.lastRel < 0 && rel >= 0) R.hits.push(t);
        R.lastRel = rel;
        if (s % every === 0) R.samples.push({ t, joints: pr.joints as unknown as Record<GameJoint, XYZ>, root: { x: a.pos.x, z: a.pos.z } });
      }
    }
    const out = (R: ReturnType<typeof mk>) => ({ samples: R.samples, steps: R.steps, hits: R.hits });
    return { ...out(rec.near), far: out(rec.far) };
  },
  /** Mean (right - left) lateral offset of shoulders / hips / ankles along the player's right vector (m) */
  handedness(samples: JointSample[], side: 'near' | 'far'): Record<string, number> {
    const sgn = side === 'near' ? 1 : -1;
    const o: Record<string, number> = { shoulders: 0, hips: 0, ankles: 0, racketHandHeightOverOther: 0 };
    for (const s of samples) {
      o.shoulders += sgn * (s.joints.rShoulder.x - s.joints.lShoulder.x);
      o.hips += sgn * (s.joints.rHip.x - s.joints.lHip.x);
      o.ankles += sgn * (s.joints.rAnkle.x - s.joints.lAnkle.x);
    }
    for (const k of Object.keys(o)) o[k] /= Math.max(1, samples.length);
    return o;
  },
  attach(): void {
    plugins = VIDEO_MATCH_PLUGINS.map((f) => f());
    for (const p of plugins) p.attach(ctx);
  },
  detach(): void {
    for (const p of plugins) p.detach();
    plugins = [];
  },
  loadTrack(tf: TrackFile | null): void {
    ctx.track = tf;
    for (const p of plugins) p.onTrack?.(ctx, tf);
  },
  /** One shell frame at video time t: (clear overlay) -> step the game -> plugins -> render */
  frame(t: number, simDt = 1 / 60): void {
    vt = t;
    overlay.clearRect(0, 0, W, H);
    game.stepFrame(simDt);
    // what the shell does after a camera solve: the game camera = the solved video camera
    const gc = (game as unknown as { dynamicCam: { camera: THREE.PerspectiveCamera } }).dynamicCam.camera;
    gc.position.copy(cam.position);
    gc.quaternion.copy(cam.quaternion);
    gc.fov = cam.fov;
    gc.aspect = W / H;
    gc.updateProjectionMatrix();
    for (const p of plugins) p.onFrame(ctx);
    const r = (game as unknown as { renderer: THREE.WebGLRenderer }).renderer;
    r.setSize(W, H, true);
    r.render(game.getScene(), gc);
  },
  step(dt: number): string {
    game.stepFrame(dt);
    return game.phase;
  },
  synth(samples: JointSample[], o: Partial<Parameters<typeof syntheticTrack>[2]> = {}): TrackFile {
    return syntheticTrack(samples, project, { width: W, height: H, side: 'near', ...o });
  },
  recordingSamples: () => (vmShared.rec ? recordingSamples(vmShared.rec) : []),
  rec: () => vmShared.rec,
  /** Metrics for any track vs the current recording, bypassing the plugin (for the scale test) */
  metricsFor(tf: TrackFile, t0?: number, t1?: number) {
    const nt = normaliseTrack(tf);
    const p = findPlayer(nt, 'near')!;
    return computeMatchMetrics(nt, p, vmShared.rec, project, t0 ?? p.t[0], t1 ?? p.t[p.t.length - 1]);
  },
  /** Simulate a puppet for a track without the plugin (returns the recording) */
  recordFor(tf: TrackFile, opts: Record<string, unknown> = {}, norm: Record<string, unknown> = {}) {
    const nt = normaliseTrack(tf, norm);
    const p = findPlayer(nt, 'near')!;
    return recordPuppet(nt, p, nearActor(), opts);
  },
  /** Max joint distance (m) between two recordings over common frames */
  recDiff(a: ReturnType<typeof recordPuppet>, b: ReturnType<typeof recordPuppet>): number {
    let m = 0;
    const n = Math.min(a.frames.length, b.frames.length);
    for (let i = 0; i < n; i++) {
      const x = a.frames[i].joints;
      const y = b.frames[i].joints;
      for (let k = 0; k < x.length; k++) m = Math.max(m, Math.abs(x[k] - y[k]));
    }
    return m;
  },
  /** Max distance (m) between the visible (posed) actor's joints and the recording's joints at video time t */
  poseError(t: number): number {
    const a = nearActor();
    const want = jointsAt(vmShared.rec, t);
    if (!want) return NaN;
    const got = jointsOf(a);
    let m = 0;
    for (const j of GAME_JOINTS) m = Math.max(m, Math.hypot(got[j].x - want[j].x, got[j].y - want[j].y, got[j].z - want[j].z));
    return m;
  },
  gc: () => (game as unknown as { dynamicCam: { camera: THREE.PerspectiveCamera } }).dynamicCam.camera,
  cam: () => cam,
  proj: project,
  sandbox: () => ({ on: game.videoMatchSandbox, puppets: [...game.videoMatchPuppets], phase: game.phase, shuttleActive: (game as unknown as { shuttlePhysics: { active: boolean } }).shuttlePhysics.active }),
  api: () => (window as unknown as { __island?: { videoMatch?: unknown } }).__island?.videoMatch,
};
(window as unknown as { __vmh: typeof H_ }).__vmh = H_;
