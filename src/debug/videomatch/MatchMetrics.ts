/**
 * Video-match metrics: video vs game, side by side, in the same space with the same formulas.
 *
 *  court space  : pelvis speed |v(t)|, peak speed / tangential acceleration / deceleration (same local fit
 *                 on both), step landings (count, step length, interval, cadence, matched landing timing
 *                 and distance). Video: track pelvis / step events; game: rig pelvis joint / foot landings.
 *  image space  : trunk lean, knee angle L/R, hip angle L/R, arm swing L/R, pelvis vertical bob (px), from
 *                 BlazePose landmarks (video) and from rig joints projected through the solved camera (game).
 *
 * Plugin: a panel with a time window, a curve plot (video vs game) for one metric with the video-time
 * cursor, a summary table (means, extremes, mean |diff|, RMS, timing lag by cross-correlation) and
 * CSV / JSON export; window.__island.videoMatch.metrics() returns the same result.
 */
import {
  IMAGE_METRICS,
  IMAGE_METRIC_UNIT,
  imageSeries,
  matchSteps,
  resample,
  seriesDiff,
  skelFromLandmarks,
  speedProfile,
  stepStats,
  toCSV,
  type ImageMetric,
  type SeriesDiff,
  type Skel2D,
} from './MetricsMath';
import { projectGameSkel, GAME_COLOR, VIDEO_COLOR } from './PoseOverlay2D';
import { stepEvents, type NormPlayer, type NormTrack } from './TrackFormat';
import type { VideoMatchContext, VideoMatchPlugin } from './types';
import { GAME_JOINTS, jointsAt, vmApi, vmShared, type PuppetRecording } from './VmShared';

export type CurveName = ImageMetric | 'speed' | 'accel';
export const CURVES: CurveName[] = ['speed', 'accel', ...IMAGE_METRICS];
export const CURVE_LABEL: Record<CurveName, string> = {
  speed: '骨盆速度 m/s',
  accel: '骨盆加減速 m/s²',
  trunkLean: '身體前傾（畫面）°',
  kneeL: '左膝角 °',
  kneeR: '右膝角 °',
  hipL: '左髖角 °',
  hipR: '右髖角 °',
  armL: '左上臂擺動 °',
  armR: '右上臂擺動 °',
  pelvisBob: '骨盆上下起伏 px',
};

export interface MetricRow {
  metric: string;
  unit: string;
  n: number;
  videoMean: number;
  gameMean: number;
  videoMin: number;
  gameMin: number;
  videoMax: number;
  gameMax: number;
  meanAbsDiff: number;
  rms: number;
  lagMs: number;
  corr: number;
}

export interface ScalarRow {
  metric: string;
  unit: string;
  video: number;
  game: number;
  diff: number;
}

export interface MatchMetricsResult {
  window: [number, number];
  trackPlayer: string;
  gamePlayer: string;
  mode: string;
  frames: number;
  /** Frames where both skeletons exist (image metrics) */
  imageFrames: number;
  rows: MetricRow[];
  scalars: ScalarRow[];
  steps: {
    video: { n: number; meanLength: number; meanInterval: number; cadence: number };
    game: { n: number; meanLength: number; meanInterval: number; cadence: number };
    matched: number;
    meanDtMs: number;
    meanAbsDtMs: number;
    meanDist: number;
  };
  curves: { t: number[]; video: Record<CurveName, number[]>; game: Record<CurveName, number[]> };
  computedAt: string;
}

const finite = (v: number) => (Number.isFinite(v) ? v : NaN);

function rowFrom(metric: string, unit: string, d: SeriesDiff): MetricRow {
  return {
    metric,
    unit,
    n: d.n,
    videoMean: d.meanA,
    gameMean: d.meanB,
    videoMin: d.minA,
    gameMin: d.minB,
    videoMax: d.maxA,
    gameMax: d.maxB,
    meanAbsDiff: d.mad,
    rms: d.rms,
    lagMs: finite(d.lag * 1000),
    corr: d.corr0,
  };
}

/**
 * Compute everything for one track player vs the puppet recording over [t0, t1] (video s).
 * `project` maps court/world metres to video px (the solved camera); without it only court metrics exist.
 */
export function computeMatchMetrics(
  track: NormTrack,
  player: NormPlayer,
  rec: PuppetRecording | null,
  project: ((x: number, y: number, z: number) => { u: number; v: number } | null) | null,
  t0: number,
  t1: number,
  opts: { maxLag?: number; fitHalfWindow?: number; stepTol?: number } = {}
): MatchMetricsResult {
  const maxLag = opts.maxLag ?? 0.4;
  const h = opts.fitHalfWindow ?? 0.1;
  const idx: number[] = [];
  for (let i = 0; i < player.t.length; i++) if (player.t[i] >= t0 - 1e-9 && player.t[i] <= t1 + 1e-9) idx.push(i);
  const t = Float64Array.from(idx.map((i) => player.t[i]));
  const n = t.length;

  // --- court space: identical local fit on video (raw, gap-filled) and game (rig pelvis joint at the same times)
  const vx = Float64Array.from(idx.map((i) => player.pelvis.rawX[i]));
  const vz = Float64Array.from(idx.map((i) => player.pelvis.rawZ[i]));
  const gx = new Float64Array(n).fill(NaN);
  const gz = new Float64Array(n).fill(NaN);
  const gameSkels: Array<Skel2D | null> = new Array(n).fill(null);
  if (rec && rec.frames.length) {
    const rt = Float64Array.from(rec.frames.map((f) => f.t));
    const pi = GAME_JOINTS.indexOf('pelvis') * 3;
    const px = Float64Array.from(rec.frames.map((f) => f.joints[pi]));
    const pz = Float64Array.from(rec.frames.map((f) => f.joints[pi + 2]));
    gx.set(resample(rt, px, t));
    gz.set(resample(rt, pz, t));
    if (project) for (let k = 0; k < n; k++) gameSkels[k] = projectGameSkel(jointsAt(rec, t[k]), project);
  }
  const vsp = speedProfile(t, vx, vz, h);
  const gsp = speedProfile(t, gx, gz, h);

  // --- image space
  const videoSkels = idx.map((i) => skelFromLandmarks(player.frames[i].kp, track.options.minVisibility));
  // image metrics only where both exist, so the means / extremes cover the same frames
  const both = videoSkels.map((s, k) => (s && gameSkels[k] ? 1 : 0));
  const vImg = imageSeries(t, videoSkels.map((s, k) => (both[k] ? s : null)));
  const gImg = imageSeries(t, gameSkels.map((s, k) => (both[k] ? s : null)));

  const rows: MetricRow[] = [];
  rows.push(rowFrom('speed', 'm/s', seriesDiff(t, vsp.speed, gsp.speed, maxLag)));
  rows.push(rowFrom('accel', 'm/s2', seriesDiff(t, vsp.accel, gsp.accel, maxLag)));
  for (const m of IMAGE_METRICS) rows.push(rowFrom(m, IMAGE_METRIC_UNIT[m], seriesDiff(t, vImg[m], gImg[m], maxLag)));

  const scalars: ScalarRow[] = [
    { metric: 'peakSpeed', unit: 'm/s', video: vsp.peakSpeed, game: gsp.peakSpeed, diff: gsp.peakSpeed - vsp.peakSpeed },
    { metric: 'peakAccel', unit: 'm/s2', video: vsp.peakAccel, game: gsp.peakAccel, diff: gsp.peakAccel - vsp.peakAccel },
    { metric: 'peakDecel', unit: 'm/s2', video: vsp.peakDecel, game: gsp.peakDecel, diff: gsp.peakDecel - vsp.peakDecel },
  ];

  // --- steps
  const vSteps = stepEvents(track, player).filter((e) => e.t >= t0 && e.t <= t1);
  const gSteps = (rec?.steps ?? []).filter((e) => e.t >= t0 && e.t <= t1);
  const vs = stepStats(vSteps, t0, t1);
  const gs = stepStats(gSteps, t0, t1);
  const ms = matchSteps(vSteps, gSteps, opts.stepTol ?? 0.15);
  scalars.push(
    { metric: 'stepCount', unit: '', video: vs.n, game: gs.n, diff: gs.n - vs.n },
    { metric: 'stepLength', unit: 'm', video: vs.meanLength, game: gs.meanLength, diff: gs.meanLength - vs.meanLength },
    { metric: 'stepInterval', unit: 's', video: vs.meanInterval, game: gs.meanInterval, diff: gs.meanInterval - vs.meanInterval },
    { metric: 'cadence', unit: '1/s', video: vs.cadence, game: gs.cadence, diff: gs.cadence - vs.cadence },
    { metric: 'stepTimingMatched', unit: 'ms', video: ms.pairs.length, game: ms.pairs.length, diff: ms.meanDt * 1000 }
  );

  const arr = (a: ArrayLike<number>) => Array.from(a, (v) => (Number.isFinite(v) ? v : NaN));
  const curves = {
    t: Array.from(t),
    video: { speed: arr(vsp.speed), accel: arr(vsp.accel) } as Record<CurveName, number[]>,
    game: { speed: arr(gsp.speed), accel: arr(gsp.accel) } as Record<CurveName, number[]>,
  };
  for (const m of IMAGE_METRICS) {
    curves.video[m] = arr(vImg[m]);
    curves.game[m] = arr(gImg[m]);
  }
  return {
    window: [t0, t1],
    trackPlayer: player.id,
    gamePlayer: rec?.gameActorId ?? '',
    mode: rec?.mode ?? '',
    frames: n,
    imageFrames: both.reduce((a: number, b) => a + b, 0),
    rows,
    scalars,
    steps: {
      video: { n: vs.n, meanLength: vs.meanLength, meanInterval: vs.meanInterval, cadence: vs.cadence },
      game: { n: gs.n, meanLength: gs.meanLength, meanInterval: gs.meanInterval, cadence: gs.cadence },
      matched: ms.pairs.length,
      meanDtMs: ms.meanDt * 1000,
      meanAbsDtMs: ms.meanAbsDt * 1000,
      meanDist: ms.meanDist,
    },
    curves,
    computedAt: new Date().toISOString(),
  };
}

export function metricsTableCSV(r: MatchMetricsResult): string {
  const header = ['metric', 'unit', 'n', 'video_mean', 'game_mean', 'video_min', 'game_min', 'video_max', 'game_max', 'mean_abs_diff', 'rms', 'lag_ms', 'corr'];
  const rows = r.rows.map((x) => [x.metric, x.unit, x.n, x.videoMean, x.gameMean, x.videoMin, x.gameMin, x.videoMax, x.gameMax, x.meanAbsDiff, x.rms, x.lagMs, x.corr]);
  const sc = r.scalars.map((x) => [x.metric, x.unit, '', x.video, x.game, '', '', '', '', x.diff, '', '', '']);
  return toCSV(header, [...rows, ...sc]);
}

export function metricsCurvesCSV(r: MatchMetricsResult): string {
  const header = ['t', ...CURVES.flatMap((c) => [`video_${c}`, `game_${c}`])];
  const rows = r.curves.t.map((t, i) => [t, ...CURVES.flatMap((c) => [r.curves.video[c]?.[i], r.curves.game[c]?.[i]])]);
  return toCSV(header, rows);
}

function download(name: string, text: string, type: string): void {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    URL.revokeObjectURL(a.href);
    a.remove();
  }, 0);
}

const fmt = (v: number, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : '–');

// ------------------------------------------------------------------ plugin

export class MatchMetricsPlugin implements VideoMatchPlugin {
  public readonly name = 'match-metrics';
  public window: [number, number] | null = null;
  public curve: CurveName = 'kneeR';
  public result: MatchMetricsResult | null = null;
  private ctx: VideoMatchContext | null = null;
  private box: HTMLElement | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private table: HTMLElement | null = null;
  private inT0: HTMLInputElement | null = null;
  private inT1: HTMLInputElement | null = null;
  private seen = { version: -1, solution: null as unknown };
  private lastPlot = 0;

  public attach(ctx: VideoMatchContext): void {
    this.ctx = ctx;
    this.buildPanel(ctx);
    const api = vmApi();
    api.metrics = (o?: { t0?: number; t1?: number }) => {
      if (o && (o.t0 !== undefined || o.t1 !== undefined)) this.setWindow(o.t0 ?? this.window?.[0] ?? -Infinity, o.t1 ?? this.window?.[1] ?? Infinity);
      return this.compute();
    };
    api.exportCSV = (kind: 'table' | 'curves' = 'table', o?: { download?: boolean }) => {
      const r = this.result ?? this.compute();
      if (!r) return null;
      const csv = kind === 'curves' ? metricsCurvesCSV(r) : metricsTableCSV(r);
      if (o?.download) download(`videomatch-${kind}.csv`, csv, 'text/csv');
      return csv;
    };
    api.exportJSON = (o?: { download?: boolean }) => {
      const r = this.result ?? this.compute();
      if (r && o?.download) download('videomatch-metrics.json', JSON.stringify(r), 'application/json');
      return r;
    };
  }

  public onTrack(): void {
    this.window = null;
    this.result = null;
  }

  public onFrame(ctx: VideoMatchContext): void {
    this.ctx = ctx;
    if (vmShared.version !== this.seen.version || ctx.solution !== this.seen.solution) {
      this.seen = { version: vmShared.version, solution: ctx.solution };
      this.compute();
    }
    const now = typeof performance !== 'undefined' ? performance.now() : 0;
    if (now - this.lastPlot > 60) {
      this.lastPlot = now;
      this.plot(ctx.videoTime());
    }
  }

  public detach(): void {
    this.box?.remove();
    this.box = null;
    this.ctx = null;
  }

  public setWindow(t0: number, t1: number): void {
    const p = vmShared.player;
    if (!p || p.t.length === 0) return;
    const a = Math.max(p.t[0], Math.min(t0, t1));
    const b = Math.min(p.t[p.t.length - 1], Math.max(t0, t1));
    this.window = [a, b];
    if (this.inT0) this.inT0.value = a.toFixed(2);
    if (this.inT1) this.inT1.value = b.toFixed(2);
  }

  public compute(): MatchMetricsResult | null {
    const ctx = this.ctx;
    const track = vmShared.track;
    const p = vmShared.player;
    if (!track || !p || p.t.length === 0) {
      this.result = null;
      this.renderTable();
      return null;
    }
    if (!this.window) this.setWindow(p.t[0], p.t[p.t.length - 1]);
    const [t0, t1] = this.window!;
    const project = ctx && ctx.solution ? ctx.project.bind(ctx) : null;
    this.result = computeMatchMetrics(track, p, vmShared.rec, project, t0, t1);
    this.renderTable();
    return this.result;
  }

  // --- panel

  private buildPanel(ctx: VideoMatchContext): void {
    const box = document.createElement('div');
    box.className = 'vm-plugin vm-metrics';
    box.style.cssText = 'margin:6px 0;padding:6px;border:1px solid rgba(255,255,255,.18);font:12px/1.45 system-ui,sans-serif';
    const h = document.createElement('div');
    h.textContent = '數值比較（影片 vs 遊戲）';
    h.style.fontWeight = '600';
    box.appendChild(h);

    const win = document.createElement('div');
    win.style.cssText = 'display:flex;gap:4px;align-items:center;flex-wrap:wrap;margin:3px 0';
    const num = () => {
      const i = document.createElement('input');
      i.type = 'number';
      i.step = '0.1';
      i.style.width = '5.5em';
      return i;
    };
    this.inT0 = num();
    this.inT1 = num();
    const apply = document.createElement('button');
    apply.textContent = '套用';
    apply.onclick = () => {
      this.setWindow(Number(this.inT0!.value), Number(this.inT1!.value));
      this.compute();
    };
    const all = document.createElement('button');
    all.textContent = '整段';
    all.onclick = () => {
      const p = vmShared.player;
      if (p) this.setWindow(p.t[0], p.t[p.t.length - 1]);
      this.compute();
    };
    const around = document.createElement('button');
    around.textContent = '目前 ±2 秒';
    around.onclick = () => {
      const t = this.ctx?.videoTime() ?? 0;
      this.setWindow(t - 2, t + 2);
      this.compute();
    };
    win.append('時間', this.inT0, '–', this.inT1, '秒', apply, all, around);
    box.appendChild(win);

    const sel = document.createElement('select');
    for (const c of CURVES) {
      const op = document.createElement('option');
      op.value = c;
      op.textContent = CURVE_LABEL[c];
      sel.appendChild(op);
    }
    sel.value = this.curve;
    sel.onchange = () => {
      this.curve = sel.value as CurveName;
      this.plot(this.ctx?.videoTime() ?? 0);
    };
    box.appendChild(sel);

    const cv = document.createElement('canvas');
    cv.width = 360;
    cv.height = 140;
    cv.style.cssText = 'display:block;width:100%;max-width:360px;background:rgba(0,0,0,.35);margin:4px 0;cursor:crosshair';
    cv.onclick = (e) => {
      // click on the plot: jump the video there (if the shell's video element is seekable)
      const r = this.result;
      const v = this.ctx?.video;
      if (!r || !v || r.curves.t.length < 2) return;
      const rect = cv.getBoundingClientRect();
      const f = (e.clientX - rect.left) / rect.width;
      v.currentTime = r.window[0] + f * (r.window[1] - r.window[0]);
    };
    box.appendChild(cv);
    this.canvas = cv;

    const ex = document.createElement('div');
    ex.style.cssText = 'display:flex;gap:4px;flex-wrap:wrap';
    const mk = (label: string, fn: () => void) => {
      const b = document.createElement('button');
      b.textContent = label;
      b.onclick = fn;
      ex.appendChild(b);
    };
    const api = vmApi() as Record<string, (...a: unknown[]) => unknown>;
    mk('重新計算', () => this.compute());
    mk('下載表格 CSV', () => api.exportCSV('table', { download: true }));
    mk('下載曲線 CSV', () => api.exportCSV('curves', { download: true }));
    mk('下載 JSON', () => api.exportJSON({ download: true }));
    box.appendChild(ex);

    this.table = document.createElement('div');
    this.table.style.cssText = 'overflow-x:auto;margin-top:4px';
    box.appendChild(this.table);
    ctx.panel.appendChild(box);
    this.box = box;
  }

  private renderTable(): void {
    const el = this.table;
    if (!el) return;
    const r = this.result;
    if (!r) {
      el.textContent = vmShared.track ? '' : '尚未載入軌跡檔';
      return;
    }
    const td = 'style="padding:1px 5px;text-align:right;white-space:nowrap"';
    const th = 'style="padding:1px 5px;text-align:right;font-weight:600;white-space:nowrap"';
    const rows = r.rows
      .map(
        (x) =>
          `<tr><td style="padding:1px 5px">${CURVE_LABEL[x.metric as CurveName] ?? x.metric}</td><td ${td}>${fmt(x.videoMean, 1)}</td><td ${td}>${fmt(x.gameMean, 1)}</td>` +
          `<td ${td}>${fmt(x.meanAbsDiff, 2)}</td><td ${td}>${fmt(x.lagMs, 0)}</td><td ${td}>${fmt(x.corr, 2)}</td></tr>`
      )
      .join('');
    const sc = r.scalars
      .map((x) => `<tr><td style="padding:1px 5px">${x.metric}</td><td ${td}>${fmt(x.video, 2)}</td><td ${td}>${fmt(x.game, 2)}</td><td ${td}>${fmt(x.diff, 2)}</td><td></td><td></td></tr>`)
      .join('');
    el.innerHTML =
      `<div style="opacity:.8">${r.window[0].toFixed(2)}–${r.window[1].toFixed(2)} 秒 · ${r.frames} 幀（骨架 ${r.imageFrames}）· ${r.mode}` +
      `${this.ctx?.solution ? '' : ' · 尚未解出鏡頭，只有球場數值'}</div>` +
      `<table style="border-collapse:collapse;font-size:11px"><tr><th style="text-align:left">項目</th><th ${th}><span style="color:${VIDEO_COLOR}">影片</span></th>` +
      `<th ${th}><span style="color:${GAME_COLOR}">遊戲</span></th><th ${th}>平均差</th><th ${th}>時差 ms</th><th ${th}>相關</th></tr>${rows}` +
      `<tr><th style="text-align:left;padding-top:4px">單值</th><th ${th}>影片</th><th ${th}>遊戲</th><th ${th}>遊戲−影片</th><th></th><th></th></tr>${sc}</table>`;
  }

  private plot(tNow: number): void {
    const cv = this.canvas;
    const r = this.result;
    if (!cv) return;
    const g = cv.getContext('2d');
    if (!g) return;
    g.clearRect(0, 0, cv.width, cv.height);
    if (!r || r.curves.t.length < 2) return;
    const T = r.curves.t;
    const a = r.curves.video[this.curve] ?? [];
    const b = r.curves.game[this.curve] ?? [];
    let lo = Infinity;
    let hi = -Infinity;
    for (const v of [...a, ...b]) {
      if (Number.isFinite(v)) {
        lo = Math.min(lo, v);
        hi = Math.max(hi, v);
      }
    }
    if (!Number.isFinite(lo)) return;
    if (hi - lo < 1e-6) {
      hi += 1;
      lo -= 1;
    }
    const pad = 0.06 * (hi - lo);
    lo -= pad;
    hi += pad;
    const [w0, w1] = r.window;
    const X = (t: number) => ((t - w0) / Math.max(1e-6, w1 - w0)) * cv.width;
    const Y = (v: number) => cv.height - ((v - lo) / (hi - lo)) * cv.height;
    const line = (ys: number[], color: string) => {
      g.strokeStyle = color;
      g.lineWidth = 1.5;
      g.beginPath();
      let pen = false;
      ys.forEach((v, i) => {
        if (!Number.isFinite(v)) {
          pen = false;
          return;
        }
        if (pen) g.lineTo(X(T[i]), Y(v));
        else g.moveTo(X(T[i]), Y(v));
        pen = true;
      });
      g.stroke();
    };
    line(a, VIDEO_COLOR);
    line(b, GAME_COLOR);
    g.fillStyle = 'rgba(255,255,255,.75)';
    g.font = '10px system-ui, sans-serif';
    g.fillText(hi.toFixed(1), 2, 10);
    g.fillText(lo.toFixed(1), 2, cv.height - 3);
    if (tNow >= w0 && tNow <= w1) {
      g.strokeStyle = 'rgba(255,255,255,.8)';
      g.lineWidth = 1;
      g.beginPath();
      g.moveTo(X(tNow), 0);
      g.lineTo(X(tNow), cv.height);
      g.stroke();
    }
  }
}
