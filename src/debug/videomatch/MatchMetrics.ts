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
import {
  CYCLE_CURVES,
  CYCLE_CURVE_LABEL,
  CYCLE_CURVE_UNIT,
  GAIT_CLASSES,
  GAIT_CLASS_LABEL,
  compareGait,
  detectTouchdowns,
  mergeTouchdowns,
  strokeHits,
  videoTouchdowns,
  type CycleCurve,
  type Foot,
  type GaitComparison,
  type GaitOptions,
  type GaitSide,
} from './GaitCycles';
import type { StepLike } from './MetricsMath';
import { projectGameSkel, GAME_COLOR, VIDEO_COLOR } from './PoseOverlay2D';
import { type NormPlayer, type NormTrack } from './TrackFormat';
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
  /** Stride-cycle comparison (main result): each side cut into its own cycles, per movement class */
  gait: GaitComparison | null;
  /** Where the touchdowns came from */
  touchdowns: {
    video: { n: number; events: number; eventsKept: number; derived: number };
    game: { n: number; rig: number; derived: number };
  };
  /** Hit events used to mark 'stroke' cycles */
  hits: { raw: number; used: number; reliable: boolean };
  computedAt: string;
}

const GAME_JOINT_INDEX = (name: string) => (GAME_JOINTS as readonly string[]).indexOf(name) * 3;

/**
 * Game touchdowns: the rig's own foot landings (a foot that finished a planned step) completed with landings
 * detected from the rig's sole positions by the same detector as the video (some rig gaits move the feet
 * without flagging a step).
 */
export function gameTouchdowns(rec: PuppetRecording): { steps: StepLike[]; liftoffs: Record<Foot, number[]>; rig: number; derived: number } {
  const t = Float64Array.from(rec.frames.map((f) => f.t));
  const col = (n: string, o: number) => {
    const j = GAME_JOINT_INDEX(n) + o;
    return Float64Array.from(rec.frames.map((f) => f.joints[j]));
  };
  const det = detectTouchdowns(t, { L: { x: col('lSole', 0), z: col('lSole', 2) }, R: { x: col('rSole', 0), z: col('rSole', 2) } });
  const steps = mergeTouchdowns(rec.steps, det.touchdowns);
  return { steps, liftoffs: det.liftoffs, rig: rec.steps.length, derived: steps.filter((s) => s.source === 'derived').length };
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
  opts: { maxLag?: number; fitHalfWindow?: number; stepTol?: number; gait?: Partial<GaitOptions> } = {}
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

  // --- steps (video: extractor events + detected; game: rig landings + detected)
  const vtd = videoTouchdowns(track, player);
  const gtd = rec && rec.frames.length ? gameTouchdowns(rec) : null;
  const vSteps = vtd.steps.filter((e) => e.t >= t0 && e.t <= t1);
  const gSteps = (gtd?.steps ?? []).filter((e) => e.t >= t0 && e.t <= t1);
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

  // --- stride cycles: each side on its own skeleton frames (not only where both exist), own touchdowns
  const sh = rec?.hits ? { times: rec.hits.times, raw: rec.hits.raw, reliable: rec.hits.reliable } : strokeHits(track, player, 'auto');
  let gait: GaitComparison | null = null;
  if (rec && rec.frames.length && n >= 4) {
    const video: GaitSide = {
      t,
      img: imageSeries(t, videoSkels),
      pelvisX: vx,
      pelvisZ: vz,
      touchdowns: vSteps,
      liftoffs: vtd.liftoffs,
    };
    const game: GaitSide = {
      t,
      img: imageSeries(t, gameSkels),
      pelvisX: gx,
      pelvisZ: gz,
      touchdowns: gSteps,
      liftoffs: gtd!.liftoffs,
    };
    gait = compareGait(video, game, { side: player.side, hits: sh.times, ...opts.gait });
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
    gait,
    touchdowns: {
      video: { n: vSteps.length, events: vtd.eventsIn, eventsKept: vtd.eventsKept, derived: vtd.derived },
      game: { n: gSteps.length, rig: gtd?.rig ?? 0, derived: gtd?.derived ?? 0 },
    },
    hits: { raw: sh.raw, used: sh.times.length, reliable: sh.reliable },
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


// ------------------------------------------------------------------ gait tables / report

const GAIT_ROW_CLASSES = ['all', ...GAIT_CLASSES] as const;

/** Per-class table (one row per class and curve) */
export function gaitTableCSV(r: MatchMetricsResult): string {
  const g = r.gait;
  const header = [
    'class', 'n_video', 'n_game', 'curve', 'unit', 'rms', 'bias', 'shape_rms',
    'video_p10', 'video_p50', 'video_p90', 'video_rom', 'game_p10', 'game_p50', 'game_p90', 'game_rom',
  ];
  const rows: unknown[][] = [];
  for (const c of g?.classes ?? []) {
    for (const k of CYCLE_CURVES) {
      const x = c.curves[k];
      if (!x) continue;
      rows.push([c.cls, c.nVideo, c.nGame, k, CYCLE_CURVE_UNIT[k], x.rms, x.bias, x.shapeRms, x.video.p10, x.video.p50, x.video.p90, x.video.rom, x.game.p10, x.game.p50, x.game.p90, x.game.rom]);
    }
  }
  return toCSV(header, rows);
}

/** Per-class scalars (knee at touchdown, swing minimum, stance %, cycle time, speed, step length, cadence) */
export function gaitScalarsCSV(r: MatchMetricsResult): string {
  const keys = ['kneeAtTouchdown', 'swingMinKnee', 'stanceFraction', 'cycleTime', 'speed', 'stepLength', 'stepInterval', 'cadence'] as const;
  const header = ['class', 'n_video', 'n_game', ...keys.flatMap((k) => [`video_${k}`, `game_${k}`])];
  const rows = (r.gait?.classes ?? []).map((c) => [c.cls, c.nVideo, c.nGame, ...keys.flatMap((k) => [c.video[k], c.game[k]])]);
  return toCSV(header, rows);
}

/** Mean curves of every class (0..100 %), video and game mean / sd */
export function gaitCurvesCSV(r: MatchMetricsResult): string {
  const header = ['class', 'curve', 'pct', 'video_mean', 'video_sd', 'game_mean', 'game_sd'];
  const rows: unknown[][] = [];
  for (const c of r.gait?.classes ?? []) {
    for (const k of CYCLE_CURVES) {
      const x = c.curves[k];
      if (!x) continue;
      const n = x.video.mean.length;
      for (let i = 0; i < n; i++) rows.push([c.cls, k, (100 * i) / (n - 1), x.video.mean[i], x.video.sd[i], x.game.mean[i], x.game.sd[i]]);
    }
  }
  return toCSV(header, rows);
}

/** Everything in one CSV, sections separated by a "# name" line */
export function reportCSV(r: MatchMetricsResult): string {
  return [
    '# stride cycles: per class and curve (RMS of the mean-curve difference, distributions)',
    gaitTableCSV(r),
    '# stride cycles: per class scalars',
    gaitScalarsCSV(r),
    '# frame by frame (secondary)',
    metricsTableCSV(r),
    '# stride cycles: mean curves',
    gaitCurvesCSV(r),
  ].join('\n');
}

export interface VideoMatchReport {
  format: 'island-videomatch-report';
  version: 1;
  createdAt: string;
  track: { file?: string; title?: string; fps: number; player: string; side: string; window: [number, number] };
  puppet: Record<string, unknown> | null;
  camera: unknown;
  metrics: MatchMetricsResult;
}

function lightResult(r: MatchMetricsResult): MatchMetricsResult {
  // per-frame curves are large and already in the curves CSV: keep them, but round
  const round = (a: number[]) => a.map((v) => (Number.isFinite(v) ? Math.round(v * 1000) / 1000 : null) as number);
  const c = r.curves;
  const vid = {} as Record<CurveName, number[]>;
  const gam = {} as Record<CurveName, number[]>;
  for (const k of CURVES) {
    vid[k] = round(c.video[k] ?? []);
    gam[k] = round(c.game[k] ?? []);
  }
  return { ...r, curves: { t: round(c.t), video: vid, game: gam } };
}

// ------------------------------------------------------------------ plot helpers

interface Band {
  mean: number[];
  sd: number[];
  color: string;
}

/** Mean +- sd bands over 0..100 % in a box of the 2D context */
export function drawBands(g: CanvasRenderingContext2D, x0: number, y0: number, w: number, h: number, bands: Band[], title: string, sub = ''): void {
  g.save();
  g.fillStyle = 'rgba(0,0,0,.35)';
  g.fillRect(x0, y0, w, h);
  let lo = Infinity;
  let hi = -Infinity;
  for (const b of bands) {
    b.mean.forEach((m, i) => {
      const s = Number.isFinite(b.sd[i]) ? b.sd[i] : 0;
      if (Number.isFinite(m)) {
        lo = Math.min(lo, m - s);
        hi = Math.max(hi, m + s);
      }
    });
  }
  g.fillStyle = 'rgba(255,255,255,.85)';
  g.font = '10px system-ui, sans-serif';
  g.fillText(title, x0 + 3, y0 + 11);
  if (sub) g.fillText(sub, x0 + 3, y0 + 23);
  if (!Number.isFinite(lo)) {
    g.restore();
    return;
  }
  if (hi - lo < 1e-6) {
    hi += 1;
    lo -= 1;
  }
  const pad = 0.08 * (hi - lo);
  lo -= pad;
  hi += pad;
  const top = y0 + (sub ? 26 : 14);
  const ph = h - (top - y0) - 12;
  const X = (i: number, n: number) => x0 + (i / (n - 1)) * w;
  const Y = (v: number) => top + ph - ((v - lo) / (hi - lo)) * ph;
  for (const b of bands) {
    const n = b.mean.length;
    if (n < 2) continue;
    g.globalAlpha = 0.22;
    g.fillStyle = b.color;
    g.beginPath();
    for (let i = 0; i < n; i++) g.lineTo(X(i, n), Y(b.mean[i] + (Number.isFinite(b.sd[i]) ? b.sd[i] : 0)));
    for (let i = n - 1; i >= 0; i--) g.lineTo(X(i, n), Y(b.mean[i] - (Number.isFinite(b.sd[i]) ? b.sd[i] : 0)));
    g.closePath();
    g.fill();
    g.globalAlpha = 1;
    g.strokeStyle = b.color;
    g.lineWidth = 1.6;
    g.beginPath();
    for (let i = 0; i < n; i++) g.lineTo(X(i, n), Y(b.mean[i]));
    g.stroke();
  }
  g.fillStyle = 'rgba(255,255,255,.7)';
  g.fillText(hi.toFixed(0), x0 + w - 24, top + 9);
  g.fillText(lo.toFixed(0), x0 + w - 24, top + ph);
  g.fillText('0%', x0 + 2, y0 + h - 2);
  g.fillText('100%', x0 + w - 28, y0 + h - 2);
  g.restore();
}

/** Small multiples of the main classes (rows) x curves (columns) for the report PNG */
export function renderGaitPNG(r: MatchMetricsResult): HTMLCanvasElement | null {
  const g = r.gait;
  if (!g || typeof document === 'undefined') return null;
  const classes = g.classes
    .filter((c) => c.nVideo > 0 && c.nGame > 0)
    .sort((a, b) => (a.cls === 'all' ? -1 : b.cls === 'all' ? 1 : b.nVideo + b.nGame - (a.nVideo + a.nGame)))
    .slice(0, 5);
  const cw = 230;
  const ch = 150;
  const head = 46;
  const cv = document.createElement('canvas');
  cv.width = cw * CYCLE_CURVES.length + 8;
  cv.height = head + ch * Math.max(1, classes.length) + 8;
  const c2 = cv.getContext('2d');
  if (!c2) return null;
  c2.fillStyle = '#111';
  c2.fillRect(0, 0, cv.width, cv.height);
  c2.fillStyle = '#fff';
  c2.font = '14px system-ui, sans-serif';
  c2.fillText(`影片 vs 遊戲：每一步的平均曲線（0% = 該腳著地，100% = 同一腳下次著地）  ${r.window[0].toFixed(2)}–${r.window[1].toFixed(2)} 秒`, 6, 18);
  c2.font = '12px system-ui, sans-serif';
  c2.fillStyle = VIDEO_COLOR;
  c2.fillText('■ 影片（平均 ± 標準差）', 6, 36);
  c2.fillStyle = GAME_COLOR;
  c2.fillText('■ 遊戲', 170, 36);
  classes.forEach((c, row) => {
    CYCLE_CURVES.forEach((k, col) => {
      const x = c.curves[k];
      const bands: Band[] = x ? [
        { mean: x.video.mean, sd: x.video.sd, color: VIDEO_COLOR },
        { mean: x.game.mean, sd: x.game.sd, color: GAME_COLOR },
      ] : [];
      drawBands(c2, 4 + col * cw, head + row * ch, cw - 6, ch - 6, bands, `${GAIT_CLASS_LABEL[c.cls]} · ${CYCLE_CURVE_LABEL[k]}`,
        x ? `n ${c.nVideo}/${c.nGame} · RMS ${fmt(x.rms, 1)} · 偏差 ${fmt(x.bias, 1)}` : `n ${c.nVideo}/${c.nGame}`);
    });
  });
  return cv;
}

function download(name: string, data: string | Blob, type: string): void {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(typeof data === 'string' ? new Blob([data], { type }) : data);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    URL.revokeObjectURL(a.href);
    a.remove();
  }, 1000);
}

const fmt = (v: number, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : '–');

// ------------------------------------------------------------------ plugin

type Tab = 'gait' | 'frames';

export class MatchMetricsPlugin implements VideoMatchPlugin {
  public readonly name = 'match-metrics';
  public window: [number, number] | null = null;
  public curve: CurveName = 'kneeR';
  public tab: Tab = 'gait';
  public gaitClass: (typeof GAIT_ROW_CLASSES)[number] = 'all';
  public gaitCurve: CycleCurve = 'knee';
  public result: MatchMetricsResult | null = null;
  private ctx: VideoMatchContext | null = null;
  private box: HTMLElement | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private gaitCanvas: HTMLCanvasElement | null = null;
  private table: HTMLElement | null = null;
  private gaitTable: HTMLElement | null = null;
  private gaitBox: HTMLElement | null = null;
  private framesBox: HTMLElement | null = null;
  private selClass: HTMLSelectElement | null = null;
  private tabBtns: Record<Tab, HTMLButtonElement> | null = null;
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
    api.exportCSV = (kind: 'table' | 'curves' | 'gait' | 'report' = 'table', o?: { download?: boolean }) => {
      const r = this.result ?? this.compute();
      if (!r) return null;
      const csv = kind === 'curves' ? metricsCurvesCSV(r) : kind === 'gait' ? gaitTableCSV(r) : kind === 'report' ? reportCSV(r) : metricsTableCSV(r);
      if (o?.download) download(`videomatch-${kind}.csv`, csv, 'text/csv');
      return csv;
    };
    api.exportJSON = (o?: { download?: boolean }) => {
      const r = this.result ?? this.compute();
      if (r && o?.download) download('videomatch-metrics.json', JSON.stringify(r), 'application/json');
      return r;
    };
    api.report = (o?: { download?: boolean }) => this.report(o?.download ?? false);
    api.setGaitView = (o: { tab?: Tab; cls?: string; curve?: CycleCurve }) => {
      if (o.tab) this.setTab(o.tab);
      if (o.cls) this.gaitClass = o.cls as typeof this.gaitClass;
      if (o.curve) this.gaitCurve = o.curve;
      this.renderTable();
      this.plot(this.ctx?.videoTime() ?? 0);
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

  /** One-click report: JSON (everything), CSV (all tables) and a PNG of the per-class curves */
  public report(doDownload: boolean): { json: VideoMatchReport; csv: string; png: string | null } | null {
    const r = this.compute();
    if (!r) return null;
    const track = vmShared.track;
    const api = vmApi() as Record<string, unknown>;
    const pup = api.puppet as { summary?: () => Record<string, unknown> } | undefined;
    const json: VideoMatchReport = {
      format: 'island-videomatch-report',
      version: 1,
      createdAt: new Date().toISOString(),
      track: {
        file: track?.file.video.file,
        title: track?.file.video.title,
        fps: track?.fps ?? 0,
        player: vmShared.player?.id ?? '',
        side: vmShared.player?.side ?? '',
        window: r.window,
      },
      puppet: pup?.summary ? pup.summary() : null,
      camera: this.ctx?.solution ?? null,
      metrics: lightResult(r),
    };
    const csv = reportCSV(r);
    const cv = renderGaitPNG(r);
    const png = cv ? cv.toDataURL('image/png') : null;
    if (doDownload) {
      const stamp = json.createdAt.replace(/[:.]/g, '-').slice(0, 19);
      const base = `videomatch-report-${(json.track.title ?? json.track.file ?? 'track').replace(/[^\w.-]+/g, '_')}-${stamp}`;
      download(`${base}.json`, JSON.stringify(json), 'application/json');
      download(`${base}.csv`, csv, 'text/csv');
      if (png) {
        // synchronous (a toBlob callback lands outside the click and can be blocked as an extra download)
        const bin = atob(png.split(',')[1]);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        download(`${base}.png`, new Blob([bytes], { type: 'image/png' }), 'image/png');
      }
    }
    return { json, csv, png };
  }

  // --- panel

  private setTab(t: Tab): void {
    this.tab = t;
    if (this.gaitBox) this.gaitBox.style.display = t === 'gait' ? '' : 'none';
    if (this.framesBox) this.framesBox.style.display = t === 'frames' ? '' : 'none';
    if (this.tabBtns) for (const k of Object.keys(this.tabBtns) as Tab[]) this.tabBtns[k].style.fontWeight = k === t ? '700' : '400';
  }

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
    const btn = (label: string, fn: () => void, parent: HTMLElement) => {
      const b = document.createElement('button');
      b.textContent = label;
      b.onclick = fn;
      parent.appendChild(b);
      return b;
    };
    win.append('時間', this.inT0, '–', this.inT1, '秒');
    btn('套用', () => {
      this.setWindow(Number(this.inT0!.value), Number(this.inT1!.value));
      this.compute();
    }, win);
    btn('整段', () => {
      const p = vmShared.player;
      if (p) this.setWindow(p.t[0], p.t[p.t.length - 1]);
      this.compute();
    }, win);
    btn('目前 ±2 秒', () => {
      const t = this.ctx?.videoTime() ?? 0;
      this.setWindow(t - 2, t + 2);
      this.compute();
    }, win);
    box.appendChild(win);

    const top = document.createElement('div');
    top.style.cssText = 'display:flex;gap:4px;flex-wrap:wrap;margin:3px 0';
    btn('重新計算', () => this.compute(), top);
    const rep = btn('匯出報告（JSON＋CSV＋圖）', () => this.report(true), top);
    rep.style.fontWeight = '600';
    rep.title = '下載三個檔：完整數據 JSON、所有表格 CSV、每一步平均曲線 PNG；可以直接傳回來分析';
    box.appendChild(top);

    const tabs = document.createElement('div');
    tabs.style.cssText = 'display:flex;gap:4px;margin:4px 0';
    this.tabBtns = {
      gait: btn('每一步對齊（主要）', () => this.setTab('gait'), tabs),
      frames: btn('逐幀對照（次要）', () => this.setTab('frames'), tabs),
    };
    box.appendChild(tabs);

    // --- gait tab
    const gb = document.createElement('div');
    const note = document.createElement('div');
    note.style.cssText = 'opacity:.75;margin:2px 0';
    note.textContent = '兩邊各自用自己的腳步著地切成一步一步（0% 著地 → 100% 同一腳再著地），按動作分類後比平均曲線，落腳時機差幾十毫秒不影響。';
    gb.appendChild(note);
    const selRow = document.createElement('div');
    selRow.style.cssText = 'display:flex;gap:4px;flex-wrap:wrap';
    this.selClass = document.createElement('select');
    this.selClass.onchange = () => {
      this.gaitClass = this.selClass!.value as typeof this.gaitClass;
      this.renderTable();
      this.plot(this.ctx?.videoTime() ?? 0);
    };
    const selCurve = document.createElement('select');
    for (const k of CYCLE_CURVES) {
      const op = document.createElement('option');
      op.value = k;
      op.textContent = CYCLE_CURVE_LABEL[k];
      selCurve.appendChild(op);
    }
    selCurve.value = this.gaitCurve;
    selCurve.onchange = () => {
      this.gaitCurve = selCurve.value as CycleCurve;
      this.plot(this.ctx?.videoTime() ?? 0);
    };
    selRow.append(this.selClass, selCurve);
    gb.appendChild(selRow);
    const gc = document.createElement('canvas');
    gc.width = 360;
    gc.height = 150;
    gc.style.cssText = 'display:block;width:100%;max-width:360px;margin:4px 0';
    gb.appendChild(gc);
    this.gaitCanvas = gc;
    this.gaitTable = document.createElement('div');
    this.gaitTable.style.cssText = 'overflow-x:auto;margin-top:4px';
    gb.appendChild(this.gaitTable);
    box.appendChild(gb);
    this.gaitBox = gb;

    // --- frame-by-frame tab (secondary)
    const fb = document.createElement('div');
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
    fb.appendChild(sel);
    const cv = document.createElement('canvas');
    cv.width = 360;
    cv.height = 140;
    cv.style.cssText = 'display:block;width:100%;max-width:360px;background:rgba(0,0,0,.35);margin:4px 0;cursor:crosshair';
    cv.onclick = (e) => {
      const r = this.result;
      const v = this.ctx?.video;
      if (!r || !v || r.curves.t.length < 2) return;
      const rect = cv.getBoundingClientRect();
      const f = (e.clientX - rect.left) / rect.width;
      v.currentTime = r.window[0] + f * (r.window[1] - r.window[0]);
    };
    fb.appendChild(cv);
    this.canvas = cv;
    const ex = document.createElement('div');
    ex.style.cssText = 'display:flex;gap:4px;flex-wrap:wrap';
    const api = vmApi() as Record<string, (...a: unknown[]) => unknown>;
    btn('下載表格 CSV', () => api.exportCSV('table', { download: true }), ex);
    btn('下載曲線 CSV', () => api.exportCSV('curves', { download: true }), ex);
    btn('下載 JSON', () => api.exportJSON({ download: true }), ex);
    fb.appendChild(ex);
    this.table = document.createElement('div');
    this.table.style.cssText = 'overflow-x:auto;margin-top:4px';
    fb.appendChild(this.table);
    box.appendChild(fb);
    this.framesBox = fb;

    ctx.panel.appendChild(box);
    this.box = box;
    this.setTab(this.tab);
  }

  private renderTable(): void {
    this.renderGaitTable();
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
      `<div style="opacity:.75">逐幀差主要反映落腳時機，不適合判斷參數；請看「每一步對齊」。</div>` +
      `<table style="border-collapse:collapse;font-size:11px"><tr><th style="text-align:left">項目</th><th ${th}><span style="color:${VIDEO_COLOR}">影片</span></th>` +
      `<th ${th}><span style="color:${GAME_COLOR}">遊戲</span></th><th ${th}>平均差</th><th ${th}>時差 ms</th><th ${th}>相關</th></tr>${rows}` +
      `<tr><th style="text-align:left;padding-top:4px">單值</th><th ${th}>影片</th><th ${th}>遊戲</th><th ${th}>遊戲−影片</th><th></th><th></th></tr>${sc}</table>`;
  }

  private renderGaitTable(): void {
    const el = this.gaitTable;
    const sel = this.selClass;
    if (!el || !sel) return;
    const r = this.result;
    const g = r?.gait;
    if (!r || !g) {
      el.textContent = !vmShared.track ? '尚未載入軌跡檔' : !vmShared.rec ? '還沒有遊戲動作（需要遊戲球員）' : '';
      sel.innerHTML = '';
      return;
    }
    // class selector with counts
    const prev = this.gaitClass;
    sel.innerHTML = '';
    for (const c of g.classes) {
      const op = document.createElement('option');
      op.value = c.cls;
      op.textContent = `${GAIT_CLASS_LABEL[c.cls]}（${c.nVideo}／${c.nGame} 步）`;
      sel.appendChild(op);
    }
    if (!g.classes.some((c) => c.cls === prev)) this.gaitClass = 'all';
    sel.value = this.gaitClass;
    const td = 'style="padding:1px 4px;text-align:right;white-space:nowrap"';
    const th = 'style="padding:1px 4px;text-align:right;font-weight:600;white-space:nowrap"';
    const pair = (a: number, b: number, d = 0) => `${fmt(a, d)}<span style="opacity:.6">／</span><span style="color:${GAME_COLOR}">${fmt(b, d)}</span>`;
    const rows = g.classes
      .map((c) => {
        const k = c.curves;
        const bold = c.cls === this.gaitClass ? 'font-weight:700;' : '';
        return `<tr style="${bold}"><td style="padding:1px 4px;white-space:nowrap">${GAIT_CLASS_LABEL[c.cls]}</td><td ${td}>${c.nVideo}／${c.nGame}</td>` +
          `<td ${td}>${pair(c.video.speed, c.game.speed, 1)}</td>` +
          `<td ${td}>${fmt(k.knee?.rms ?? NaN, 1)}</td><td ${td}>${fmt(k.hip?.rms ?? NaN, 1)}</td><td ${td}>${fmt(k.trunk?.rms ?? NaN, 1)}</td><td ${td}>${fmt(k.arm?.rms ?? NaN, 1)}</td>` +
          `<td ${td}>${pair(c.video.kneeAtTouchdown, c.game.kneeAtTouchdown)}</td><td ${td}>${pair(c.video.swingMinKnee, c.game.swingMinKnee)}</td>` +
          `<td ${td}>${pair(c.video.stepLength, c.game.stepLength, 2)}</td><td ${td}>${pair(c.video.cadence, c.game.cadence, 1)}</td></tr>`;
      })
      .join('');
    const cur = g.classes.find((c) => c.cls === this.gaitClass);
    const dist = cur
      ? CYCLE_CURVES.map((k) => {
          const x = cur.curves[k];
          if (!x) return '';
          return `<tr><td style="padding:1px 4px;white-space:nowrap">${CYCLE_CURVE_LABEL[k]}</td><td ${td}>${fmt(x.video.p10, 0)}／${fmt(x.video.p50, 0)}／${fmt(x.video.p90, 0)}</td>` +
            `<td ${td}><span style="color:${GAME_COLOR}">${fmt(x.game.p10, 0)}／${fmt(x.game.p50, 0)}／${fmt(x.game.p90, 0)}</span></td>` +
            `<td ${td}>${pair(x.video.rom, x.game.rom)}</td><td ${td}>${fmt(x.rms, 1)}</td><td ${td}>${fmt(x.bias, 1)}</td></tr>`;
        }).join('')
      : '';
    const cvs = g.cadenceVsSpeed;
    const bins = g.speedBins
      .map((b) => `<tr><td style="padding:1px 4px">${b.lo.toFixed(1)}–${Number.isFinite(b.hi) ? b.hi.toFixed(1) : '∞'} m/s</td><td ${td}>${b.video.n}／${b.game.n}</td>` +
        `<td ${td}>${pair(b.video.stepLength, b.game.stepLength, 2)}</td><td ${td}>${pair(b.video.cadence, b.game.cadence, 1)}</td></tr>`)
      .join('');
    const tdn = r.touchdowns;
    const rec = vmShared.rec;
    el.innerHTML =
      `<div style="opacity:.8">著地：影片 ${tdn.video.n} 次（擷取 ${tdn.video.eventsKept}/${tdn.video.events} 留用，補 ${tdn.video.derived}）· ` +
      `遊戲 ${tdn.game.n} 次（遊戲自報 ${tdn.game.rig}，補 ${tdn.game.derived}）· 擊球點 ${r.hits.used}/${r.hits.raw}${r.hits.reliable ? '' : '（不可靠，未用）'}` +
      `${rec?.pathSmooth ? ` · 路徑平滑 ±${rec.pathSmooth.toFixed(2)} 秒` : ''}${this.ctx?.solution ? '' : ' · 尚未解出鏡頭：沒有角度，只有步幅步頻'}</div>` +
      `<table style="border-collapse:collapse;font-size:11px;margin-top:3px"><tr><th style="text-align:left">類別</th><th ${th}>步數</th><th ${th}>速度</th>` +
      `<th ${th}>膝 RMS</th><th ${th}>髖 RMS</th><th ${th}>側傾 RMS</th><th ${th}>臂 RMS</th><th ${th}>著地膝角</th><th ${th}>擺盪最彎</th><th ${th}>步幅 m</th><th ${th}>步頻 /s</th></tr>${rows}</table>` +
      `<div style="opacity:.7;font-size:11px">RMS = 兩條平均曲線差的均方根（度）；成對數字是 <span style="color:${VIDEO_COLOR}">影片</span>／<span style="color:${GAME_COLOR}">遊戲</span>，取各步中位數。</div>` +
      (cur
        ? `<div style="margin-top:4px;font-weight:600">${GAIT_CLASS_LABEL[cur.cls]}：分布（10%／50%／90%）與每步活動範圍</div>` +
          `<table style="border-collapse:collapse;font-size:11px"><tr><th style="text-align:left">曲線</th><th ${th}>影片</th><th ${th}>遊戲</th><th ${th}>活動範圍</th><th ${th}>RMS</th><th ${th}>偏差</th></tr>${dist}</table>` +
          `<div style="font-size:11px">著地比例（腳在地上佔一步的 %）：${pair(cur.video.stanceFraction, cur.game.stanceFraction)} · 一步時間 ${pair(cur.video.cycleTime, cur.game.cycleTime, 2)} 秒</div>`
        : '') +
      `<div style="margin-top:4px;font-weight:600">步頻與速度</div>` +
      `<div style="font-size:11px">步頻 ≈ a + b×速度：影片 a ${fmt(cvs.video.a, 2)}、b ${fmt(cvs.video.b, 2)}（${cvs.video.n} 步）；遊戲 a ${fmt(cvs.game.a, 2)}、b ${fmt(cvs.game.b, 2)}（${cvs.game.n} 步）</div>` +
      `<table style="border-collapse:collapse;font-size:11px"><tr><th style="text-align:left">速度</th><th ${th}>步數</th><th ${th}>步幅 m</th><th ${th}>步頻 /s</th></tr>${bins}</table>`;
  }

  private plot(tNow: number): void {
    if (this.tab === 'gait') this.plotGait();
    else this.plotFrames(tNow);
  }

  private plotGait(): void {
    const cv = this.gaitCanvas;
    if (!cv) return;
    const g = cv.getContext('2d');
    if (!g) return;
    g.clearRect(0, 0, cv.width, cv.height);
    const c = this.result?.gait?.classes.find((x) => x.cls === this.gaitClass);
    const x = c?.curves[this.gaitCurve];
    const bands: Band[] = x ? [
      { mean: x.video.mean, sd: x.video.sd, color: VIDEO_COLOR },
      { mean: x.game.mean, sd: x.game.sd, color: GAME_COLOR },
    ] : [];
    drawBands(g, 0, 0, cv.width, cv.height, bands, `${c ? GAIT_CLASS_LABEL[c.cls] : ''} · ${CYCLE_CURVE_LABEL[this.gaitCurve]}`,
      x ? `影片 ${c!.nVideo} 步／遊戲 ${c!.nGame} 步 · RMS ${fmt(x.rms, 1)} · 偏差 ${fmt(x.bias, 1)}` : '沒有足夠的步');
  }

  private plotFrames(tNow: number): void {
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
