/**
 * Video-match 2D overlay: on ctx.overlay (video pixels) the video skeleton (BlazePose landmarks of the
 * selected track player) and the game skeleton (puppet joints projected with ctx.project) on the same
 * pixels, in different colours, plus step footprints (video: from the track, game: rig foot landings)
 * and the video pelvis path around the current time.
 *
 * Expects the shell to clear the overlay canvas each frame before the plugins draw.
 */
import { SKEL_BONES, emptySkel, skelFromLandmarks, trunkLean, kneeAngle, type Skel2D, type SkelKey } from './MetricsMath';
import { videoTouchdowns, type VideoStep } from './GaitCycles';
import { samplePlayer } from './TrackFormat';
import type { VideoMatchContext, VideoMatchPlugin } from './types';
import { jointsAt, vmShared, type GameJoint, type XYZ } from './VmShared';

export const VIDEO_COLOR = '#00e5ff';
export const GAME_COLOR = '#ff8a00';

/** Game joint -> skeleton key (BlazePose naming); heels / toes are not drawn for the game rig */
const GAME_TO_SKEL: Array<[SkelKey, GameJoint]> = [
  ['nose', 'head'],
  ['lSh', 'lShoulder'],
  ['rSh', 'rShoulder'],
  ['lEl', 'lElbow'],
  ['rEl', 'rElbow'],
  ['lWr', 'lHand'],
  ['rWr', 'rWrist'],
  ['lHip', 'lHip'],
  ['rHip', 'rHip'],
  ['lKnee', 'lKnee'],
  ['rKnee', 'rKnee'],
  ['lAnk', 'lAnkle'],
  ['rAnk', 'rAnkle'],
];

/** Game skeleton in video px: joints projected through the solved camera (null when nothing projects) */
export function projectGameSkel(
  joints: Record<GameJoint, XYZ> | null,
  project: (x: number, y: number, z: number) => { u: number; v: number } | null
): Skel2D | null {
  if (!joints) return null;
  const s = emptySkel();
  let any = false;
  for (const [k, j] of GAME_TO_SKEL) {
    const p = joints[j];
    const q = p ? project(p.x, p.y, p.z) : null;
    if (q && Number.isFinite(q.u) && Number.isFinite(q.v)) {
      s[k] = [q.u, q.v];
      any = true;
    }
  }
  return any ? s : null;
}

export class PoseOverlay2DPlugin implements VideoMatchPlugin {
  public readonly name = 'pose-overlay-2d';
  public show = { video: true, game: true, footprints: true, path: true, labels: true };
  private box: HTMLElement | null = null;
  private stepsCache: { version: number; steps: VideoStep[] } = { version: -1, steps: [] };

  public attach(ctx: VideoMatchContext): void {
    const box = document.createElement('div');
    box.className = 'vm-plugin vm-pose2d';
    box.style.cssText = 'margin:6px 0;padding:6px;border:1px solid rgba(255,255,255,.18);font:12px/1.5 system-ui,sans-serif';
    const h = document.createElement('div');
    h.innerHTML = `骨架疊圖 <span style="color:${VIDEO_COLOR}">■ 影片</span> <span style="color:${GAME_COLOR}">■ 遊戲</span>`;
    h.style.fontWeight = '600';
    box.appendChild(h);
    const labels: Record<keyof typeof this.show, string> = {
      video: '影片骨架',
      game: '遊戲骨架',
      footprints: '腳印',
      path: '骨盆路徑',
      labels: '角度數字',
    };
    for (const k of Object.keys(this.show) as Array<keyof typeof this.show>) {
      const r = document.createElement('label');
      r.style.cssText = 'margin-right:8px;white-space:nowrap';
      const i = document.createElement('input');
      i.type = 'checkbox';
      i.checked = this.show[k];
      i.onchange = () => (this.show[k] = i.checked);
      r.append(i, document.createTextNode(labels[k]));
      box.appendChild(r);
    }
    ctx.panel.appendChild(box);
    this.box = box;
  }

  public onFrame(ctx: VideoMatchContext): void {
    const g = ctx.overlay;
    const p = vmShared.player;
    const track = vmShared.track;
    if (!g || !p || !track) return;
    const t = ctx.videoTime();
    const lw = Math.max(1.5, g.canvas.width / 640);
    g.save();
    g.lineCap = 'round';
    g.lineJoin = 'round';

    if (this.show.path) {
      g.strokeStyle = VIDEO_COLOR;
      g.globalAlpha = 0.55;
      g.lineWidth = lw;
      g.beginPath();
      let pen = false;
      for (let i = 0; i < p.t.length; i++) {
        if (Math.abs(p.t[i] - t) > 2) continue;
        const x = p.pelvis.x[i];
        const z = p.pelvis.z[i];
        const q = Number.isFinite(x) ? ctx.project(x, 0, z) : null;
        if (!q) {
          pen = false;
          continue;
        }
        if (pen) g.lineTo(q.u, q.v);
        else g.moveTo(q.u, q.v);
        pen = true;
      }
      g.stroke();
      g.globalAlpha = 1;
    }

    if (this.show.footprints) {
      if (this.stepsCache.version !== vmShared.version) this.stepsCache = { version: vmShared.version, steps: videoTouchdowns(track, p).steps };
      for (const e of this.stepsCache.steps) this.drawPrint(ctx, e.x, e.z, t - e.t, VIDEO_COLOR, e.foot, 'circle', lw);
      for (const e of vmShared.rec?.steps ?? []) this.drawPrint(ctx, e.x, e.z, t - e.t, GAME_COLOR, e.foot, 'square', lw);
    }

    const vs = this.show.video || this.show.labels ? skelFromLandmarks(samplePlayer(p, t).kp) : null;
    const gs = this.show.game || this.show.labels ? projectGameSkel(jointsAt(vmShared.rec, t), ctx.project) : null;
    if (this.show.video && vs) drawSkel(g, vs, VIDEO_COLOR, lw * 1.6);
    if (this.show.game && gs) drawSkel(g, gs, GAME_COLOR, lw * 1.6);

    if (this.show.labels) {
      const f = (v: number) => (Number.isFinite(v) ? `${v.toFixed(0)}°` : '–');
      const line = (s: Skel2D | null) =>
        s ? `前傾 ${f(trunkLean(s))}  左膝 ${f(kneeAngle(s, 'l'))}  右膝 ${f(kneeAngle(s, 'r'))}` : '–';
      const fs = Math.round(Math.max(12, g.canvas.height / 45));
      g.font = `${fs}px system-ui, sans-serif`;
      g.fillStyle = 'rgba(0,0,0,.55)';
      g.fillRect(8, 8, fs * 19, fs * 2.9);
      g.fillStyle = VIDEO_COLOR;
      g.fillText(`影片 ${line(vs)}`, 14, 8 + fs * 1.2);
      g.fillStyle = GAME_COLOR;
      g.fillText(`遊戲 ${line(gs)}`, 14, 8 + fs * 2.4);
    }
    g.restore();
  }

  public detach(): void {
    this.box?.remove();
    this.box = null;
  }

  private drawPrint(ctx: VideoMatchContext, x: number, z: number, age: number, color: string, foot: 'L' | 'R', shape: 'circle' | 'square', lw: number): void {
    if (age < -0.05 || age > 1.5) return;
    const q = ctx.project(x, 0, z);
    if (!q) return;
    const g = ctx.overlay;
    const r = lw * 4.5;
    g.globalAlpha = Math.max(0.15, 1 - age / 1.5);
    g.strokeStyle = color;
    g.lineWidth = lw;
    g.beginPath();
    if (shape === 'circle') g.arc(q.u, q.v, r, 0, Math.PI * 2);
    else g.rect(q.u - r, q.v - r, 2 * r, 2 * r);
    g.stroke();
    g.fillStyle = color;
    g.font = `${Math.round(r * 1.5)}px system-ui, sans-serif`;
    g.fillText(foot, q.u + r + 2, q.v + r * 0.5);
    g.globalAlpha = 1;
  }
}

export function drawSkel(g: CanvasRenderingContext2D, s: Skel2D, color: string, lw: number): void {
  g.strokeStyle = color;
  g.lineWidth = lw;
  g.beginPath();
  for (const [a, b] of SKEL_BONES) {
    const pa = s[a];
    const pb = s[b];
    if (!pa || !pb) continue;
    g.moveTo(pa[0], pa[1]);
    g.lineTo(pb[0], pb[1]);
  }
  g.stroke();
  g.fillStyle = color;
  for (const k of Object.keys(s) as SkelKey[]) {
    const p = s[k];
    if (!p) continue;
    g.beginPath();
    g.arc(p[0], p[1], lw * 1.3, 0, Math.PI * 2);
    g.fill();
  }
}
