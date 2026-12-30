#!/usr/bin/env node
/**
 * Video Timing Measurement Validator & Game Parameter Calibration Tool
 *
 * Usage:
 *   node scripts/calibrate-timing.mjs
 *   node scripts/calibrate-timing.mjs --csv docs/timing/video-timing-data.csv --write-report docs/timing/calibration-report.md
 *   node scripts/calibrate-timing.mjs --recalc   # auto-fill ms & default uncertainty_ms in CSV
 *   node scripts/calibrate-timing.mjs --write-params src/characters/M6TimingParams.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const EXPECTED_HEADERS = [
  'id',
  'category',
  'event',
  'video_title',
  'channel',
  'url',
  'timestamp',
  'fps',
  'slowmo_factor',
  'player',
  'gender',
  'shot_type',
  'frames',
  'ms',
  'uncertainty_ms',
  'view',
  'notes',
];

const VALID_CATEGORIES = new Set(['a_split', 'b_lunge', 'c_rear', 'd_overhead', 'e_drive_bh_net']);
const VALID_EVENTS = {
  a1: { cat: 'a_split', label: '分腿跳落地時機 (對手擊球 → 分腿跳落地)', minSamples: 5 },
  a2: { cat: 'a_split', label: '分腿跳啟動 (落地 → 第一步離地)', minSamples: 5 },
  b1: { cat: 'b_lunge', label: '啟動到網前弓步著地 (第一步離地 → 腳跟著地)', minSamples: 5 },
  b2: { cat: 'b_lunge', label: '弓步擊球時刻 (腳跟著地 → 擊球)', minSamples: 5 },
  b3: { cat: 'b_lunge', label: '弓步支撐時間 (腳跟著地 → 蹬離推回)', minSamples: 5 },
  b4: { cat: 'b_lunge', label: '網前回位節奏 (前腳蹬離 → 下一個分腿跳落地)', minSamples: 5 },
  b5: { cat: 'b_lunge', label: '回位第一步 (前腳蹬離 → 回位第一步著地)', minSamples: 5 },
  c1: { cat: 'c_rear', label: '後場啟動到起跳 (第一步啟動 → 起跳/剪刀腳離地)', minSamples: 5 },
  c2: { cat: 'c_rear', label: '跳殺落地緩衝 (落地 → 第一步回位離地)', minSamples: 5 },
  d1: { cat: 'd_overhead', label: '頭頂前揮全程 (拍頭下墜開始 → 擊球)', minSamples: 5 },
  d2: { cat: 'd_overhead', label: '頭頂後仰結束前揮 (lay-back結束 → 擊球)', minSamples: 5 },
  d3: { cat: 'd_overhead', label: '頭頂隨揮時間 (擊球 → 隨揮結束)', minSamples: 5 },
  e1: { cat: 'e_drive_bh_net', label: '平抽/反手/網前前揮 (引拍最遠點 → 擊球)', minSamples: 5 },
};

/**
 * Round-1 (M6) minSamples per event. Kept so the round-1 parameter set (M6_TIMING_PARAMS_R1) can be
 * regenerated exactly; round 2 (N3) uses VALID_EVENTS[ev].minSamples = 5 for every event.
 */
const R1_MIN_SAMPLES = { a1: 5, a2: 5, b1: 10, b2: 10, b3: 10, b4: 5, c1: 5, c2: 5, d1: 10, d2: 10, d3: 5, e1: 5 };

/**
 * N3 (round 2): row weights. A row whose measured interval does not exactly match its event's (new) definition
 * counts with this weight until it is re-measured. V015 was coded as "push-off -> midcourt recovery (short
 * recovery)"; b4 is now "front-foot push-off -> next split-step landing", so the end point is uncertain.
 */
const ROW_WEIGHTS = {
  V015: { weight: 0.5, reason: 'b4 終點記為「回到中場（短回位）」，不確定是否為下一個分腿跳落地；重新量測前只算半筆' },
  V041: { weight: 0, reason: '自動 CV「net recovery」終點是回到中心（1033 ms，超過實驗室「到中心」880 ms），不是 b4 的「下一個分腿跳落地」；N3 不採用' },
  V093: { weight: 0, reason: '自動 CV「net recovery」終點是回到中心（933 ms），不是 b4 的「下一個分腿跳落地」；N3 不採用（且為女子資料）' },
};

/**
 * N3 (round 2): the calibrated values are men's values; the game scales women by stature (211/183), so women's
 * rows must not be mixed into them (that would count the women's slower timing twice). Round 1 keeps all rows.
 */
const N3_GENDER = 'M';

/**
 * N3 (round 2): match-video priors (ms). The calibration starts from these match values instead of the
 * lab values; the lab value only caps the result (`labMaxMs`). Source: motion-model-plan-r2 section 3.1/4-N3.
 */
const MATCH_PRIORS = {
  a2: { priorMs: 140, loMs: 90, labMaxMs: 250, lab: '站姿到第一步約 250 ms（實驗室）' },
  b3: { priorMs: 450, loMs: 330, labMaxMs: 640, lab: 'LUNGE_STANCE_TARGET 640 ms（Kuntze 2010 / Lam 2017）' },
  b4: { priorMs: 350, loMs: 220, labMaxMs: 880, lab: 'NET_RECOVERY_TARGET 880 ms（Kuntze 2010，到中心）' },
  b5: { priorMs: 250, loMs: 160, labMaxMs: 320, lab: '— (回位第一步，無實驗室值；上限 320 ms)' },
  d3: { priorMs: 150, loMs: 120, labMaxMs: 300, lab: '舊隨揮 300 ms（STROKE_TIMING）' },
};

/** N3: time from the split-step hop to the loaded (first) foot touching down, s (ProceduralCharacter.triggerSplitStep) */
const SPLIT_LOADED_LAND_S = 0.15;
/** N3: shortest post-contact overhead animation (s): the stroke curves need ~+180 ms to finish braking */
const N3_MIN_OVERHEAD_FOLLOW_MS = 180;

function parseArgs(argv) {
  const args = {
    csv: path.join(ROOT, 'docs/timing/video-timing-data.csv'),
    writeReport: null,
    writeParams: null,
    recalc: false,
  };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === '--csv' && argv[i + 1]) args.csv = path.resolve(argv[++i]);
    else if (argv[i] === '--write-report' && argv[i + 1]) args.writeReport = path.resolve(argv[++i]);
    else if (argv[i] === '--write-params' && argv[i + 1]) args.writeParams = path.resolve(argv[++i]);
    else if (argv[i] === '--recalc') args.recalc = true;
  }
  return args;
}

/** RFC-4180 CSV parser supporting quoted fields and escaped quotes */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      continue;
    } else if (ch === '\n') {
      row.push(field);
      if (row.some((c) => c.trim() !== '')) rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (row.some((c) => c.trim() !== '')) rows.push(row);
  }
  return rows;
}

function csvEscape(v) {
  const s = String(v ?? '');
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function parseNumericFps(raw) {
  const m = String(raw || '').match(/(\d+(?:\.\d+)?)/);
  return m ? Number(m[1]) : NaN;
}

function summarize(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  const mean = sorted.reduce((a, b) => a + b, 0) / n;
  const variance = sorted.reduce((acc, v) => acc + (v - mean) ** 2, 0) / Math.max(1, n - 1);
  const sd = n > 1 ? Math.sqrt(variance) : 0;
  const q = (p) => {
    const idx = (n - 1) * p;
    const lo = Math.floor(idx);
    const hi = Math.ceil(idx);
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
  };
  return { n, mean, median: q(0.5), p25: q(0.25), p75: q(0.75), sd, min: sorted[0], max: sorted[n - 1] };
}

/**
 * N3: weighted summary (ROW_WEIGHTS). n = effective sample count (sum of weights), median = weighted median
 * (smallest value whose cumulative weight reaches half), mean = weighted mean.
 */
function summarizeWeighted(rowsEv) {
  if (rowsEv.length === 0) return null;
  const items = rowsEv
    .map((r) => ({ v: r._ms, w: ROW_WEIGHTS[r.id]?.weight ?? 1 }))
    .filter((it) => it.w > 0)
    .sort((a, b) => a.v - b.v);
  if (items.length === 0) return null;
  const W = items.reduce((a, it) => a + it.w, 0);
  const mean = items.reduce((a, it) => a + it.v * it.w, 0) / W;
  let median = items[items.length - 1].v;
  let acc = 0;
  for (let i = 0; i < items.length; i++) {
    acc += items[i].w;
    if (Math.abs(acc - W / 2) < 1e-9 && i + 1 < items.length) {
      median = (items[i].v + items[i + 1].v) / 2;
      break;
    }
    if (acc > W / 2) {
      median = items[i].v;
      break;
    }
  }
  return { n: Math.round(W * 1000) / 1000, rows: items.length, mean, median };
}

/** Read actual live parameter values directly from the TypeScript game source files */
function readCurrentGameParams() {
  const procSrc = fs.readFileSync(path.join(ROOT, 'src/characters/ProceduralCharacter.ts'), 'utf8');
  const moveSrc = fs.readFileSync(path.join(ROOT, 'src/engine/MovementModel.ts'), 'utf8');
  const footSrc = fs.readFileSync(path.join(ROOT, 'src/characters/FootworkPlanner.ts'), 'utf8');
  const curvesPath = path.join(ROOT, 'src/characters/StrokeCurves.ts');
  const curvesSrc = fs.existsSync(curvesPath) ? fs.readFileSync(curvesPath, 'utf8') : '';

  const matchNum = (src, re, fallback = null) => {
    const m = src.match(re);
    return m ? Number(m[1]) : fallback;
  };

  const parseTiming = (name) => {
    const re = new RegExp(`${name}:\\s*\\{\\s*duration:\\s*([\\d.]+),\\s*contact:\\s*([\\d.]+),\\s*fwd:\\s*([\\d.]+)\\s*\\}`);
    const m = procSrc.match(re);
    if (!m) return null;
    return { duration: Number(m[1]), contact: Number(m[2]), fwd: Number(m[3]) };
  };

  return {
    splitStepBoostTimer: matchNum(procSrc, /this\.splitStepBoostTimer\s*=\s*([\d.]+)/),
    splitStepDuration: matchNum(procSrc, /animState\s*=\s*'split_step'[\s\S]{0,120}?animDuration\s*=\s*([\d.]+)/),
    moveSimVmax: matchNum(moveSrc, /sim:\s*\{\s*vmax:\s*([\d.]+)/),
    moveSimAccel: matchNum(moveSrc, /sim:\s*\{[^}]*accel:\s*([\d.]+)/),
    lungeRecoilTime: matchNum(moveSrc, /LUNGE_RECOIL_TIME\s*=\s*([\d.]+)/),
    lungeStanceTarget: matchNum(footSrc, /LUNGE_STANCE_TARGET\s*=\s*([\d.]+)/),
    netRecoveryTarget: matchNum(footSrc, /NET_RECOVERY_TARGET\s*=\s*([\d.]+)/),
    jumpLandBuffer: matchNum(procSrc, /JUMP_LAND_BUFFER\s*=\s*([\d.]+)/),
    overheadOnset: matchNum(curvesSrc, /function overheadTable[\s\S]{0,220}?onset:\s*-([\d.]+)/),
    forehandOnset: matchNum(curvesSrc, /function forehandTable[\s\S]{0,220}?onset:\s*-([\d.]+)/),
    netOnset: matchNum(curvesSrc, /function lungeTable[\s\S]{0,650}?onset:\s*net\s*\?\s*-([\d.]+)/),
    timings: {
      swing_overhead: parseTiming('swing_overhead'),
      swing_smash: parseTiming('swing_smash'),
      jump_smash: parseTiming('jump_smash'),
      swing_forehand: parseTiming('swing_forehand'),
      swing_backhand: parseTiming('swing_backhand'),
      swing_net_touch: parseTiming('swing_net_touch'),
      swing_underhand_lunge: parseTiming('swing_underhand_lunge'),
    },
  };
}

function getGameBaselineMs(event, params) {
  const t = params.timings;
  switch (event) {
    case 'a2':
      return params.splitStepDuration ? { label: `split_step animDuration`, ms: params.splitStepDuration * 1000 } : null;
    case 'b3':
      return params.lungeStanceTarget ? { label: `LUNGE_STANCE_TARGET`, ms: params.lungeStanceTarget * 1000 } : null;
    case 'b4':
      return params.netRecoveryTarget
        ? { label: `NET_RECOVERY_TARGET`, ms: params.netRecoveryTarget * 1000 }
        : params.lungeRecoilTime
          ? { label: `LUNGE_RECOIL_TIME`, ms: params.lungeRecoilTime * 1000 }
          : null;
    case 'c2':
      return t.jump_smash ? { label: `jump_smash (duration - contact)`, ms: (t.jump_smash.duration - t.jump_smash.contact) * 1000 } : null;
    case 'd1':
      return params.overheadOnset ? { label: `StrokeCurves.overheadTable.onset`, ms: params.overheadOnset * 1000 } : null;
    case 'd2':
      return t.swing_overhead ? { label: `STROKE_TIMING.swing_overhead.fwd`, ms: t.swing_overhead.fwd * 1000 } : null;
    case 'd3':
      return t.swing_overhead ? { label: `swing_overhead (duration - contact)`, ms: (t.swing_overhead.duration - t.swing_overhead.contact) * 1000 } : null;
    case 'e1':
      return t.swing_forehand ? { label: `STROKE_TIMING.swing_forehand.fwd`, ms: t.swing_forehand.fwd * 1000 } : null;
    default:
      return null;
  }
}

const clampNum = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const round3 = (v) => Math.round(v * 1000) / 1000;

/**
 * Confidence-weighted shrinkage from baseline toward measured video median:
 *   weight = n / (n + minSamples)
 * Guarantees zero shift at n = 0, gentle conservative blending when n < minSamples,
 * and smooth convergence to measured video timing as samples grow.
 */
function shrinkMs(baselineMs, stats, minSamples, loMs, hiMs) {
  if (!stats || stats.n === 0 || !Number.isFinite(baselineMs)) {
    return {
      n: 0,
      weight: 0,
      baselineMs: Math.round(baselineMs),
      measuredMedianMs: null,
      measuredMeanMs: null,
      calibratedMs: Math.round(baselineMs),
    };
  }
  const weight = stats.n / (stats.n + minSamples);
  const blended = baselineMs + weight * (stats.median - baselineMs);
  const calibratedMs = clampNum(blended, loMs, hiMs);
  return {
    n: stats.n,
    weight: round3(weight),
    baselineMs: Math.round(baselineMs),
    measuredMedianMs: Math.round(stats.median),
    measuredMeanMs: Math.round(stats.mean),
    calibratedMs: Math.round(calibratedMs),
  };
}

/** Round-1 (M6) calibration, unchanged: lab/game baselines, R1 minSamples, unweighted rows */
function buildCalibratedParamsR1(statsByEvent, params) {
  const splitStep = shrinkMs((params.splitStepDuration ?? 0.2) * 1000, statsByEvent.a2, R1_MIN_SAMPLES.a2, 120, 280);
  const lungeStance = shrinkMs((params.lungeStanceTarget ?? 0.64) * 1000, statsByEvent.b3, R1_MIN_SAMPLES.b3, 400, 780);
  const netRecovery = shrinkMs((params.netRecoveryTarget ?? 0.88) * 1000, statsByEvent.b4, R1_MIN_SAMPLES.b4, 550, 1050);
  const jumpLand = shrinkMs((params.jumpLandBuffer ?? 0.13) * 1000, statsByEvent.c2, R1_MIN_SAMPLES.c2, 100, 220);

  const overheadOnsetBase = (params.overheadOnset ?? 0.185) * 1000;
  const overheadOnset = shrinkMs(overheadOnsetBase, statsByEvent.d1, R1_MIN_SAMPLES.d1, 155, 225);
  const overheadForwardScale = round3(clampNum(overheadOnset.calibratedMs / overheadOnsetBase, 0.85, 1.2));

  const overheadFollowBase = params.timings.swing_overhead
    ? (params.timings.swing_overhead.duration - params.timings.swing_overhead.contact) * 1000
    : 300;
  const overheadFollow = shrinkMs(overheadFollowBase, statsByEvent.d3, R1_MIN_SAMPLES.d3, 220, 380);

  const driveFwdBase = (params.timings.swing_forehand?.fwd ?? 0.12) * 1000;
  const driveFwd = shrinkMs(driveFwdBase, statsByEvent.e1, R1_MIN_SAMPLES.e1, 85, 150);
  const driveForwardScale = round3(clampNum(driveFwd.calibratedMs / driveFwdBase, 0.78, 1.2));

  const t = params.timings;
  const scaleTiming = (base, fwdScale, followMsOverride = null) => {
    if (!base) return null;
    const fwd = round3(clampNum(base.fwd * fwdScale, 0.07, 0.25));
    const follow = followMsOverride != null ? followMsOverride / 1000 : base.duration - base.contact;
    const duration = round3(Math.max(base.contact + 0.18, base.contact + follow));
    return { duration, contact: round3(base.contact), fwd };
  };

  return {
    calibration: {
      splitStepDuration: splitStep,
      lungeStanceTarget: lungeStance,
      netRecoveryTarget: netRecovery,
      jumpLandBuffer: jumpLand,
      overheadOnset,
      overheadFollowThrough: overheadFollow,
      driveForward: driveFwd,
    },
    values: {
      splitStepDuration: round3(splitStep.calibratedMs / 1000),
      // round 1: the split-step animation length was compared with a2; landing -> first step was not modelled
      splitLandToFirstStep: round3(Math.max(0, splitStep.calibratedMs / 1000 - SPLIT_LOADED_LAND_S)),
      lungeStanceTarget: round3(lungeStance.calibratedMs / 1000),
      netRecoveryTarget: round3(netRecovery.calibratedMs / 1000),
      // round 1 hard-coded the push step (lead-foot lift -> first recovery step touchdown) at 0.26 s
      netRecoveryFirstStep: 0.26,
      jumpLandBuffer: round3(jumpLand.calibratedMs / 1000),
      overheadForwardScale,
      driveForwardScale,
      strokeTiming: {
        swing_overhead: scaleTiming(t.swing_overhead, overheadForwardScale, overheadFollow.calibratedMs),
        swing_smash: scaleTiming(t.swing_smash, overheadForwardScale, overheadFollow.calibratedMs),
        jump_smash: scaleTiming(t.jump_smash, overheadForwardScale),
        swing_forehand: scaleTiming(t.swing_forehand, driveForwardScale),
        swing_backhand: scaleTiming(t.swing_backhand, driveForwardScale),
        swing_net_touch: scaleTiming(t.swing_net_touch, driveForwardScale),
        swing_underhand_lunge: scaleTiming(t.swing_underhand_lunge, driveForwardScale),
      },
    },
  };
}


/**
 * N3 (round 2): match-video calibration.
 *  - base = the match prior (MATCH_PRIORS) for a2 / b3 / b4 / b5 / d3, the lab value only caps the result;
 *  - every event uses minSamples 5, so 3-5 samples get roughly half weight (w = n / (n + 5));
 *  - row weights (ROW_WEIGHTS) give an effective n and a weighted median;
 *  - men's rows only (N3_GENDER); the game scales them for women by stature (211/183). The women's rows in the
 *    CSV (auto CV, from main afe2324) are reported but not used until a women's timing set exists.
 */
function buildCalibratedParamsN3(statsByEvent, params) {
  const ms5 = (ev) => VALID_EVENTS[ev].minSamples;
  const prior = (ev) => {
    const pr = MATCH_PRIORS[ev];
    const c = shrinkMs(pr.priorMs, statsByEvent[ev], ms5(ev), pr.loMs, pr.labMaxMs);
    return { ...c, baselineMs: pr.priorMs, labMaxMs: pr.labMaxMs };
  };
  const splitLand = prior('a2');
  const lungeStance = prior('b3');
  const netRecovery = prior('b4');
  const netFirstStep = prior('b5');
  const follow = prior('d3');
  const jumpLand = shrinkMs((params.jumpLandBuffer ?? 0.13) * 1000, statsByEvent.c2, ms5('c2'), 100, 220);

  const overheadOnsetBase = (params.overheadOnset ?? 0.185) * 1000;
  const overheadOnset = shrinkMs(overheadOnsetBase, statsByEvent.d1, ms5('d1'), 155, 225);
  const overheadForwardScale = round3(clampNum(overheadOnset.calibratedMs / overheadOnsetBase, 0.85, 1.2));
  const driveFwdBase = (params.timings.swing_forehand?.fwd ?? 0.12) * 1000;
  const driveFwd = shrinkMs(driveFwdBase, statsByEvent.e1, ms5('e1'), 85, 150);
  const driveForwardScale = round3(clampNum(driveFwd.calibratedMs / driveFwdBase, 0.78, 1.2));
  // the overhead animation keeps >= 180 ms after contact (the curves brake until ~+180 ms); the racket itself
  // is down below the shoulder by ~+140 ms (StrokeCurves N3 follow-through keys)
  const overheadFollowAnimMs = Math.max(N3_MIN_OVERHEAD_FOLLOW_MS, follow.calibratedMs);

  const t = params.timings;
  const scaleTiming = (base, fwdScale, followMsOverride = null) => {
    if (!base) return null;
    const fwd = round3(clampNum(base.fwd * fwdScale, 0.07, 0.25));
    const fol = followMsOverride != null ? followMsOverride / 1000 : base.duration - base.contact;
    const duration = round3(Math.max(base.contact + 0.18, base.contact + fol));
    return { duration, contact: round3(base.contact), fwd };
  };

  return {
    calibration: {
      splitLandToFirstStep: splitLand,
      lungeStanceTarget: lungeStance,
      netRecoveryTarget: netRecovery,
      netRecoveryFirstStep: netFirstStep,
      jumpLandBuffer: jumpLand,
      overheadOnset,
      overheadFollowThrough: follow,
      driveForward: driveFwd,
    },
    values: {
      splitStepDuration: round3(SPLIT_LOADED_LAND_S + splitLand.calibratedMs / 1000),
      splitLandToFirstStep: round3(splitLand.calibratedMs / 1000),
      lungeStanceTarget: round3(lungeStance.calibratedMs / 1000),
      netRecoveryTarget: round3(netRecovery.calibratedMs / 1000),
      netRecoveryFirstStep: round3(netFirstStep.calibratedMs / 1000),
      jumpLandBuffer: round3(jumpLand.calibratedMs / 1000),
      overheadForwardScale,
      driveForwardScale,
      strokeTiming: {
        swing_overhead: scaleTiming(t.swing_overhead, overheadForwardScale, overheadFollowAnimMs),
        swing_smash: scaleTiming(t.swing_smash, overheadForwardScale, overheadFollowAnimMs),
        jump_smash: scaleTiming(t.jump_smash, overheadForwardScale),
        swing_forehand: scaleTiming(t.swing_forehand, driveForwardScale),
        swing_backhand: scaleTiming(t.swing_backhand, driveForwardScale),
        swing_net_touch: scaleTiming(t.swing_net_touch, driveForwardScale),
        swing_underhand_lunge: scaleTiming(t.swing_underhand_lunge, driveForwardScale),
      },
    },
  };
}

const PARAM_KEYS = [
  'splitStepDuration',
  'splitLandToFirstStep',
  'lungeStanceTarget',
  'netRecoveryTarget',
  'netRecoveryFirstStep',
  'jumpLandBuffer',
  'overheadForwardScale',
  'driveForwardScale',
  'strokeTiming',
];

function generateM6ParamsTs(csvRelPath, totalRows, usableRows, r1, n3) {
  const meta = (cal, scheme) => ({
    sourceCsv: csvRelPath,
    totalRows,
    measuredRows: usableRows,
    scheme,
    events: cal.calibration,
  });
  const getters = PARAM_KEYS.map(
    (k) => `  get ${k}() {\n    return activeSet().${k};\n  },`
  ).join('\n');
  return `/**
 * Auto-generated M6 video-timing calibration parameters (scripts/calibrate-timing.mjs, do not edit by hand).
 * Source: ${csvRelPath} (${usableRows} measured 1x rows / ${totalRows} total rows)
 *
 * Regenerate after adding measurements to the CSV:
 *   npm run m6:apply      # or: npm run m6:calibrate
 *
 * Two parameter sets:
 *   M6_TIMING_PARAMS_R1  round 1 (M6): lab/game baselines, minSamples 5-10, no row weights (exact round-1 values)
 *   M6_TIMING_PARAMS_N3  round 2 (N3): match-video priors, lab values only as upper bounds, minSamples 5,
 *                        b4 = push-off -> next split-step landing, b5 = push-off -> first recovery step touchdown
 * M6_TIMING_PARAMS reads the N3 set when motionOn('n3') (default) and the R1 set otherwise (?motion=r1 / -n3).
 * Women: R1 uses every row (as main does); N3 uses men's rows only. The game scales the values for women
 * by stature (211/183).
 * Active when MotionFlags.m6 is enabled; ?motion=-m6 / legacy uses the hard-coded pre-M6 constants.
 */
import { motionOn } from './MotionConfig';

export interface M6StrokeTimingOverride {
  duration: number;
  contact: number;
  fwd: number;
}

export interface M6EventCalibrationSummary {
  n: number;
  weight: number;
  baselineMs: number;
  measuredMedianMs: number | null;
  measuredMeanMs: number | null;
  calibratedMs: number;
  labMaxMs?: number;
}

export interface M6TimingParams {
  /** Split-step animation duration (s): R1 = event a2 vs the animation length; N3 = loaded-foot landing (0.15 s) + a2 */
  splitStepDuration: number;
  /** Split-step loaded-foot landing -> first step lift-off (s), event a2 (N3 target; R1: animation end - landing) */
  splitLandToFirstStep: number;
  /** Net lunge heel-strike to push-off stance target (s), calibrated from event b3 */
  lungeStanceTarget: number;
  /** Net recovery (s). R1: push-off -> base (old b4). N3: push-off -> next split-step landing (b4), i.e. the
   *  recovery pattern is split-ready (second recovery step down) this long after the lead foot lifts */
  netRecoveryTarget: number;
  /** Net recovery: lead-foot push-off -> first recovery step touchdown (s), event b5 (R1: fixed 0.26 s) */
  netRecoveryFirstStep: number;
  /** Jump-smash landing knee/hip absorption buffer (s), calibrated from event c2 */
  jumpLandBuffer: number;
  /** Overhead / smash curve forward-swing time scale, calibrated from event d1 */
  overheadForwardScale: number;
  /** Drive / backhand / net curve forward-swing time scale, calibrated from event e1 */
  driveForwardScale: number;
  /** Contact-aligned stroke timing overrides (s) */
  strokeTiming: Partial<Record<string, M6StrokeTimingOverride>>;
}

export interface M6TimingMeta {
  sourceCsv: string;
  totalRows: number;
  measuredRows: number;
  scheme: string;
  events: Record<string, M6EventCalibrationSummary>;
}

export const M6_TIMING_META_R1: M6TimingMeta = ${JSON.stringify(meta(r1, 'r1: lab/game baseline, minSamples 5-10'), null, 2)};

export const M6_TIMING_PARAMS_R1: M6TimingParams = ${JSON.stringify(r1.values, null, 2)};

export const M6_TIMING_META_N3: M6TimingMeta = ${JSON.stringify(meta(n3, 'n3: match prior, lab cap, minSamples 5, row weights'), null, 2)};

export const M6_TIMING_PARAMS_N3: M6TimingParams = ${JSON.stringify(n3.values, null, 2)};

function activeSet(): M6TimingParams {
  return motionOn('n3') ? M6_TIMING_PARAMS_N3 : M6_TIMING_PARAMS_R1;
}

/** Active parameter set (N3 when motionOn('n3'), else R1); read it every time, flags can change at runtime */
export const M6_TIMING_PARAMS: M6TimingParams = {
${getters}
};

export function getM6TimingMeta(): M6TimingMeta {
  return motionOn('n3') ? M6_TIMING_META_N3 : M6_TIMING_META_R1;
}

if (typeof window !== 'undefined') {
  (window as unknown as { __islandM6Timing: unknown }).__islandM6Timing = {
    get params() {
      return activeSet();
    },
    get meta() {
      return getM6TimingMeta();
    },
    r1: M6_TIMING_PARAMS_R1,
    n3: M6_TIMING_PARAMS_N3,
  };
}
`;
}

function main() {
  const args = parseArgs(process.argv);
  if (!fs.existsSync(args.csv)) {
    console.error(`[error] CSV not found: ${args.csv}`);
    process.exit(1);
  }

  const raw = fs.readFileSync(args.csv, 'utf8');
  const rows = parseCsv(raw);
  if (rows.length === 0) {
    console.error('[error] Empty CSV file.');
    process.exit(1);
  }

  const headers = rows[0].map((h) => h.trim());
  const headerMismatch =
    headers.length !== EXPECTED_HEADERS.length || headers.some((h, i) => h !== EXPECTED_HEADERS[i]);
  if (headerMismatch) {
    console.error('[error] CSV header mismatch.');
    console.error('  Expected:', EXPECTED_HEADERS.join(','));
    console.error('  Actual:  ', headers.join(','));
    process.exit(1);
  }

  const warnings = [];
  const records = [];
  let recalcModified = false;

  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    const rec = Object.fromEntries(EXPECTED_HEADERS.map((h, idx) => [h, (r[idx] ?? '').trim()]));
    const lineNo = i + 1;

    if (!VALID_CATEGORIES.has(rec.category)) {
      warnings.push(`Line ${lineNo} (${rec.id}): invalid category "${rec.category}"`);
    }
    const evDef = VALID_EVENTS[rec.event];
    if (!evDef) {
      warnings.push(`Line ${lineNo} (${rec.id}): unknown event "${rec.event}"`);
    } else if (evDef.cat !== rec.category) {
      warnings.push(`Line ${lineNo} (${rec.id}): event "${rec.event}" belongs to "${evDef.cat}", not "${rec.category}"`);
    }
    if (!/^https:\/\/www\.youtube\.com\/watch\?v=[\w-]+/.test(rec.url)) {
      warnings.push(`Line ${lineNo} (${rec.id}): URL does not match https://www.youtube.com/watch?v=...`);
    }

    const fps = parseNumericFps(rec.fps);
    const slowmo = rec.slowmo_factor.toLowerCase() === 'unknown' ? NaN : Number(rec.slowmo_factor);
    const frames = rec.frames === '' ? NaN : Number(rec.frames);
    let ms = rec.ms === '' ? NaN : Number(rec.ms);
    let unc = rec.uncertainty_ms === '' ? NaN : Number(rec.uncertainty_ms);

    const isRealtimeUsable = Number.isFinite(fps) && fps > 0 && slowmo === 1 && Number.isFinite(frames);
    if (isRealtimeUsable) {
      const calcMs = Math.round((frames * 1000) / fps / slowmo);
      const defaultUnc = Math.round((1000 / fps) * (rec.view === 'broadcast_rear' ? 2 : 1));
      if (!Number.isFinite(ms)) {
        ms = calcMs;
        if (args.recalc) {
          rec.ms = String(calcMs);
          recalcModified = true;
        }
      } else if (Math.abs(ms - calcMs) > 2) {
        warnings.push(`Line ${lineNo} (${rec.id}): ms=${ms} differs from frames*1000/fps=${calcMs}`);
        if (args.recalc) {
          rec.ms = String(calcMs);
          ms = calcMs;
          recalcModified = true;
        }
      }
      if (!Number.isFinite(unc)) {
        unc = defaultUnc;
        if (args.recalc) {
          rec.uncertainty_ms = String(defaultUnc);
          recalcModified = true;
        }
      }
    }

    records.push({ ...rec, _fps: fps, _slowmo: slowmo, _frames: frames, _ms: ms, _unc: unc, _usable: isRealtimeUsable });
  }

  if (args.recalc && recalcModified) {
    const outLines = [
      EXPECTED_HEADERS.join(','),
      ...records.map((rec) => EXPECTED_HEADERS.map((h) => csvEscape(rec[h])).join(',')),
    ];
    fs.writeFileSync(args.csv, outLines.join('\n') + '\n', 'utf8');
    console.log(`[recalc] Updated ms / uncertainty_ms in ${path.relative(ROOT, args.csv)}`);
  }

  const params = readCurrentGameParams();
  const usable = records.filter((r) => r._usable && Number.isFinite(r._ms));

  const lines = [];
  lines.push('# 羽球影片時序校正報告（Video Timing Calibration Report）');
  lines.push('');
  lines.push(`- **CSV 來源**：\`${path.relative(ROOT, args.csv)}\``);
  lines.push(`- **總筆數**：${records.length} 筆（即時 1× 可計入毫秒統計：${usable.length} 筆）`);
  lines.push(`- **驗證警告**：${warnings.length} 筆`);
  lines.push('');

  if (warnings.length > 0) {
    lines.push('## 資料驗證警告');
    warnings.forEach((w) => lines.push(`- ${w}`));
    lines.push('');
  }

  lines.push('## 實測統計 vs 遊戲現行參數對照表');
  lines.push('');
  lines.push('| Event | 說明 | n (M/W) | 實測 Mean ± SD (ms) | Median [P25–P75] (ms) | 遊戲現行參數 | 差異 Δms | 樣本狀態 |');
  lines.push('|---|---|---:|---:|---:|---|---:|---|');

  const statsByEvent = {};
  const statsByEventW = {};
  for (const [ev, meta] of Object.entries(VALID_EVENTS)) {
    const rowsEv = usable.filter((r) => r.event === ev);
    const mCount = rowsEv.filter((r) => r.gender === 'M').length;
    const wCount = rowsEv.filter((r) => r.gender === 'W').length;
    const st = summarize(rowsEv.map((r) => r._ms));
    statsByEvent[ev] = st;
    statsByEventW[ev] = summarizeWeighted(rowsEv.filter((r) => r.gender === N3_GENDER));
    const base = getGameBaselineMs(ev, params);
    const baseStr = base ? `${base.label} = ${Math.round(base.ms)} ms` : '—';
    if (!st) {
      lines.push(`| \`${ev}\` | ${meta.label} | 0 (0/0) | — | — | ${baseStr} | — | 待補樣本 (0/${meta.minSamples}) |`);
    } else {
      const delta = base ? `${Math.round(st.mean - base.ms) >= 0 ? '+' : ''}${Math.round(st.mean - base.ms)} ms` : '—';
      const status = st.n >= meta.minSamples ? '✅ 達標' : `⚠️ 偏少 (${st.n}/${meta.minSamples})`;
      lines.push(
        `| \`${ev}\` | ${meta.label} | ${st.n} (${mCount}/${wCount}) | ${st.mean.toFixed(0)} ± ${st.sd.toFixed(0)} | ${st.median.toFixed(0)} [${st.p25.toFixed(0)}–${st.p75.toFixed(0)}] | ${baseStr} | ${delta} | ${status} |`
      );
    }
  }

  const calibratedR1 = buildCalibratedParamsR1(statsByEvent, params);
  const calibratedN3 = buildCalibratedParamsN3(statsByEventW, params);

  const weighted = usable.filter((r) => ROW_WEIGHTS[r.id]);
  if (weighted.length > 0) {
    lines.push('');
    lines.push('## 權重不足 1 的資料列（N3，待重新量測）');
    lines.push('');
    for (const r of weighted) {
      lines.push(`- \`${r.id}\` (\`${r.event}\`, ${r._ms} ms)：權重 ${ROW_WEIGHTS[r.id].weight}。${ROW_WEIGHTS[r.id].reason}`);
    }
  }

  lines.push('');
  lines.push('## N3（第二輪，預設）校正輸出：比賽先驗、實驗室值只當上限、`w = n / (n + 5)`');
  lines.push('');
  lines.push('| 參數 | 來源事件 | 有效樣本 n | 權重 w | 比賽先驗 / 基準 (ms) | 上限 (ms) | 實測中位數 (ms) | 套用值 (ms) |');
  lines.push('|---|---|---:|---:|---:|---:|---:|---:|');
  const eventTag = {
    splitStepDuration: 'a2',
    splitLandToFirstStep: 'a2',
    lungeStanceTarget: 'b3',
    netRecoveryTarget: 'b4',
    netRecoveryFirstStep: 'b5',
    jumpLandBuffer: 'c2',
    overheadOnset: 'd1',
    overheadFollowThrough: 'd3',
    driveForward: 'e1',
  };
  for (const [key, info] of Object.entries(calibratedN3.calibration)) {
    lines.push(
      `| \`${key}\` | \`${eventTag[key] ?? '—'}\` | ${info.n} | ${(info.weight * 100).toFixed(0)}% | ${info.baselineMs} | ${info.labMaxMs ?? '—'} | ${info.measuredMedianMs ?? '—'} | **${info.calibratedMs}** |`
    );
  }
  lines.push('');
  lines.push(
    `- 遊戲用值：\`splitStepDuration = ${calibratedN3.values.splitStepDuration} s\`（先落地腳 ${SPLIT_LOADED_LAND_S} s + a2），` +
      `\`lungeStanceTarget = ${calibratedN3.values.lungeStanceTarget} s\`，\`netRecoveryTarget = ${calibratedN3.values.netRecoveryTarget} s\`（蹬離 → 可做下一個分腿跳），` +
      `\`netRecoveryFirstStep = ${calibratedN3.values.netRecoveryFirstStep} s\`，高壓隨揮動畫 ${Math.round((calibratedN3.values.strokeTiming.swing_overhead.duration - calibratedN3.values.strokeTiming.swing_overhead.contact) * 1000)} ms（下限 ${N3_MIN_OVERHEAD_FOLLOW_MS} ms）`
  );
  lines.push(`- \`overheadForwardScale = ${calibratedN3.values.overheadForwardScale}\`, \`driveForwardScale = ${calibratedN3.values.driveForwardScale}\``);
  lines.push('- 女子：V027–V038 尚無量測值，不自行填值；女子仍用男子數值，遊戲依身高比例 211/183 縮放。');

  lines.push('');
  lines.push('## R1（第一輪，`?motion=r1` / `-n3`）校正輸出（信賴權重收縮 `w = n / (n + minSamples)`，保留原值）');
  lines.push('');
  lines.push('| 參數 | 來源事件 | 樣本 n | 權重 w | 基準值 (ms) | 實測中位數 (ms) | 套用值 (ms) |');
  lines.push('|---|---|---:|---:|---:|---:|---:|');
  for (const [key, info] of Object.entries(calibratedR1.calibration)) {
    lines.push(
      `| \`${key}\` | \`${eventTag[key] ?? '—'}\` | ${info.n} | ${(info.weight * 100).toFixed(0)}% | ${info.baselineMs} | ${info.measuredMedianMs ?? '—'} | **${info.calibratedMs}** |`
    );
  }
  lines.push('');
  lines.push(`- \`overheadForwardScale = ${calibratedR1.values.overheadForwardScale}\`, \`driveForwardScale = ${calibratedR1.values.driveForwardScale}\``);
  lines.push('');
  lines.push('## 目前遊戲內讀取到的原始參數快照');
  lines.push('');
  lines.push(`- \`ProceduralCharacter.ts\`: \`splitStepBoostTimer = ${params.splitStepBoostTimer}s\`, \`split_step animDuration = ${params.splitStepDuration}s\``);
  lines.push(`- \`MovementModel.ts\`: \`MOVE_PROFILE.sim = { vmax: ${params.moveSimVmax} m/s, accel: ${params.moveSimAccel} m/s² }\`, \`LUNGE_RECOIL_TIME = ${params.lungeRecoilTime}s\``);
  for (const [k, v] of Object.entries(params.timings)) {
    if (v) {
      lines.push(`- \`STROKE_TIMING.${k}\`: duration=${Math.round(v.duration * 1000)}ms, contact=${Math.round(v.contact * 1000)}ms, fwd=${Math.round(v.fwd * 1000)}ms, followThrough=${Math.round((v.duration - v.contact) * 1000)}ms`);
    }
  }

  const report = lines.join('\n') + '\n';
  console.log(report);

  if (args.writeReport) {
    fs.mkdirSync(path.dirname(args.writeReport), { recursive: true });
    fs.writeFileSync(args.writeReport, report, 'utf8');
    console.log(`[ok] Wrote report to ${path.relative(ROOT, args.writeReport)}`);
  }

  if (args.writeParams) {
    const tsCode = generateM6ParamsTs(path.relative(ROOT, args.csv), records.length, usable.length, calibratedR1, calibratedN3);
    fs.mkdirSync(path.dirname(args.writeParams), { recursive: true });
    fs.writeFileSync(args.writeParams, tsCode, 'utf8');
    console.log(`[ok] Wrote M6 timing params to ${path.relative(ROOT, args.writeParams)}`);
  }
}

main();
