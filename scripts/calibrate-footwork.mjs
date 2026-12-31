#!/usr/bin/env node
/**
 * Footwork kinematics calibration (Phase 1): docs/timing/footwork-kinematics-data.csv -> src/characters/M6FootworkParams.ts
 *
 * Usage:
 *   node scripts/calibrate-footwork.mjs                         # print the summary only
 *   npm run footwork:calibrate                                  # write params + report
 *   node scripts/calibrate-footwork.mjs --csv FILE --write-params FILE --write-report FILE
 *   node scripts/calibrate-footwork.mjs --min-conf 0.5          # QC threshold (default 0.6)
 *   node scripts/calibrate-footwork.mjs --allow-synthetic ...   # test only: also use source=synthetic rows;
 *                                                               # refuses to write anything under src/ or docs/
 *   node scripts/calibrate-footwork.mjs --self-test             # builds synthetic CSVs in /tmp and checks the rules
 *
 * Schema: docs/timing/footwork-kinematics-schema.md. Row filters: source=synthetic is ignored (unless
 * --allow-synthetic), conf < --min-conf is ignored (an empty conf passes only for source=manual), gender must be
 * M or W (F is read as W). Men and women are calibrated separately.
 *
 * Shrinkage (same as scripts/calibrate-timing.mjs): w = n / (n + minSamples), calibrated = clamp(baseline +
 * w * (stat - baseline)). With no usable rows w = 0 and every value is exactly the current hard-coded value
 * (M6_FOOTWORK_DEFAULTS), so the game behaves byte-for-byte as before.
 *
 * Statistics per parameter:
 *   netTwoStepDist / netThreeStepDist / rearChasseDist / sideChasseDist  (step-count thresholds)
 *     Rows: phase=approach with dist_m and step_count; NET = FH_NET+BH_NET, REAR = FH_REAR+BH_REAR, SIDE = FH_SIDE.
 *     Real step counts are not the game's counts (the game uses 1/2/3 steps at the net, 2/4 in the rear court,
 *     1/2 on the forehand side), so only the *switch distance* is transferred:
 *       1. For every integer cut c (observed counts <= c = "fewer", > c = "more", both classes non-empty) find
 *          the distance threshold t that misclassifies the fewest rows (fewer above t / more below t).
 *          Candidates are the midpoints between consecutive distinct sorted distances; when several tie,
 *          the middle candidate (median) is taken = the midpoint of the best gap.
 *       2. One-boundary zones (REAR, SIDE): the cut with the lowest error rate wins (ties: more balanced classes).
 *          NET (two boundaries): the pair c1 < c2 with the lowest summed error rate and t(c1) < t(c2) wins;
 *          c1 -> netTwoStepDist, c2 -> netThreeStepDist. With fewer than 3 distinct counts at the net the
 *          single best cut is used for the boundary its threshold is closer to (the other stays at baseline).
 *     n = rows within +-0.8 m of the estimated threshold (0 when no threshold could be estimated).
 *   lungeLead     median lunge_lead_m (FH_NET, BH_NET)
 *   fhSideStep    median side_step_m (FH_SIDE)
 *   bhSideCross   median |side_step_m| (BH_SIDE)
 *   plantedReach  90th percentile plant_reach_max_m (all zones); hard clamp [0.74, 0.92] (leg IK tether 0.96 m)
 *   overlap       median overlap_ratio (approach + recovery rows); clamp [0.05, 0.35]
 *   splitHalfWidth  median(split_width_m / (2 * stature)), stature = the game's getStature() for that gender
 *   splitPelvisDrop median(pelvis_drop_ratio) * stature (metres); medium confidence -> minSamples 15
 *   rearFootHopBelow / rearFootDragBelow
 *     Rows: zone=RECOVER_FROM_NET with time_avail_s and rear_foot_mode. Ordered hop < drag < stepin; the
 *     hop|drag+stepin and hop+drag|stepin thresholds on time_avail_s are found as in step 1 above (fixed cuts).
 *     n = rows within +-0.3 s of the threshold. After the clamps hop < drag - 0.1 is enforced.
 *   move.vmax / move.accel / move.decel
 *     These are CEILINGS in the game (MovementModel), so the 90th percentile of the per-segment peaks
 *     (vmax_mps, accel_mps2, decel_mps2; split rows excluded) is used, not the median.
 *     vmax: only moves long enough to reach the baseline top speed at the baseline accel / decel count
 *     (dist_m >= vmax^2 / 2 * (1/accel + 1/decel) = 1.2 m); a short move is slow for lack of room.
 *     Clamps vmax [3.0, 4.6], accel [6, 14], decel [9, 20].
 *
 * Angle columns (hip_yaw_deg, foot_yaw_deg, knee_deg) are reserved in the CSV but deliberately not calibrated:
 * broadcast MediaPipe world-landmark error (>= ~15 deg) is as large as the 15-30 deg effect we would tune.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DEFAULT_CSV = path.join(ROOT, 'docs/timing/footwork-kinematics-data.csv');
const REL_CSV = 'docs/timing/footwork-kinematics-data.csv';

export const EXPECTED_HEADERS = [
  'id', 'video_title', 'channel', 'url', 'timestamp', 'fps', 'player', 'gender', 'zone', 'phase', 'dist_m',
  'time_avail_s', 'step_count', 'stride_mean_m', 'lunge_lead_m', 'side_step_m', 'plant_reach_max_m',
  'split_width_m', 'pelvis_drop_ratio', 'overlap_ratio', 'rear_foot_mode', 'vmax_mps', 'accel_mps2',
  'decel_mps2', 'hip_yaw_deg', 'foot_yaw_deg', 'knee_deg', 'view', 'conf', 'source', 'notes',
];

/**
 * Game stature per gender (m) = ProceduralCharacter.getStature(): 1.8 (M) / 1.66 (women, palette 'F').
 * (The mesh scale heightScale is 1.07 / 0.98; getStature() is what the split-step foot width multiplies.)
 */
export const GAME_STATURE = { M: 1.8, W: 1.66 };

/** Current hard-coded values (must equal the pre-calibration game constants exactly) */
export const DEFAULTS = {
  netTwoStepDist: 1.25,
  netThreeStepDist: 2.3,
  rearChasseDist: 1.4,
  sideChasseDist: 1.3,
  lungeLead: 0.5,
  plantedReach: 0.86,
  fhSideStep: 0.42,
  bhSideCross: 0.38,
  overlap: 0.18,
  splitHalfWidth: 0.25,
  splitPelvisDrop: 0.16,
  rearFootHopBelow: 0.75,
  rearFootDragBelow: 1.05,
  move: { vmax: 3.8, accel: 10, decel: 15 },
};

/** Per-field rule: minSamples, clamp [lo, hi], statistic label, where it lives in the game */
export const FIELDS = {
  netTwoStepDist: { minSamples: 8, lo: 0.9, hi: 1.8, stat: 'switch distance 1|2 steps (NET)', game: 'FootworkPlanner planFootwork NET `D > 1.25`' },
  netThreeStepDist: { minSamples: 8, lo: 1.8, hi: 3.0, stat: 'switch distance 2|3 steps (NET)', game: 'FootworkPlanner planFootwork NET `D > 2.3`' },
  rearChasseDist: { minSamples: 8, lo: 1.0, hi: 2.0, stat: 'switch distance (REAR)', game: 'FootworkPlanner planFootwork REAR `D > 1.4`' },
  sideChasseDist: { minSamples: 8, lo: 0.9, hi: 1.9, stat: 'switch distance (FH_SIDE)', game: 'FootworkPlanner planFootwork FH_SIDE `D > 1.3`' },
  lungeLead: { minSamples: 8, lo: 0.4, hi: 0.62, stat: 'median lunge_lead_m', game: 'lungeLeadFore() M3 0.5 + ProceduralCharacter lunge foot fore' },
  plantedReach: { minSamples: 8, lo: 0.74, hi: 0.92, stat: 'p90 plant_reach_max_m', game: 'FootworkPlanner PLANTED_REACH 0.86' },
  fhSideStep: { minSamples: 8, lo: 0.3, hi: 0.55, stat: 'median side_step_m (FH_SIDE)', game: 'FootworkPlanner FH_SIDE final step 0.42' },
  bhSideCross: { minSamples: 8, lo: 0.26, hi: 0.5, stat: 'median |side_step_m| (BH_SIDE)', game: 'FootworkPlanner BH_SIDE cross step 0.38' },
  overlap: { minSamples: 8, lo: 0.05, hi: 0.35, stat: 'median overlap_ratio', game: 'FootworkPlanner step overlap 0.18' },
  splitHalfWidth: { minSamples: 8, lo: 0.18, hi: 0.32, stat: 'median split_width_m / (2 stature)', game: 'ProceduralCharacter split foot lateral getStature() * 0.25' },
  splitPelvisDrop: { minSamples: 15, lo: 0.08, hi: 0.24, stat: 'median pelvis_drop_ratio * stature (m)', game: 'ProceduralCharacter split pose squat 0.16 m' },
  rearFootHopBelow: { minSamples: 8, lo: 0.5, hi: 1.0, stat: 'switch time hop|drag (s)', game: 'chooseLungeRearFoot `< 0.75` hop' },
  rearFootDragBelow: { minSamples: 8, lo: 0.75, hi: 1.4, stat: 'switch time drag|stepin (s)', game: 'chooseLungeRearFoot `< 1.05` drag' },
  'move.vmax': { minSamples: 10, lo: 3.0, hi: 4.6, stat: 'p90 vmax_mps', game: 'MovementModel MOVE_PROFILE.sim.vmax 3.8' },
  'move.accel': { minSamples: 10, lo: 6, hi: 14, stat: 'p90 accel_mps2', game: 'MovementModel MOVE_PROFILE.sim.accel 10' },
  'move.decel': { minSamples: 10, lo: 9, hi: 20, stat: 'p90 decel_mps2', game: 'MovementModel MOVE_PROFILE.sim.decel 15' },
};
const FIELD_KEYS = Object.keys(FIELDS);
/** Shortest move that can reach the baseline top speed (m) */
const VMAX_MIN_DIST = (DEFAULTS.move.vmax ** 2 / 2) * (1 / DEFAULTS.move.accel + 1 / DEFAULTS.move.decel);
const STEP_WINDOW_M = 0.8;
const REAR_FOOT_WINDOW_S = 0.3;
const MODE_RANK = { hop: 0, drag: 1, stepin: 2 };

function parseArgs(argv) {
  const args = { csv: DEFAULT_CSV, writeParams: null, writeReport: null, minConf: 0.6, allowSynthetic: false, selfTest: false, quiet: false };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--csv' && argv[i + 1]) args.csv = path.resolve(argv[++i]);
    else if (a === '--write-params' && argv[i + 1]) args.writeParams = path.resolve(argv[++i]);
    else if (a === '--write-report' && argv[i + 1]) args.writeReport = path.resolve(argv[++i]);
    else if (a === '--min-conf' && argv[i + 1]) args.minConf = Number(argv[++i]);
    else if (a === '--allow-synthetic') args.allowSynthetic = true;
    else if (a === '--self-test') args.selfTest = true;
    else if (a === '--quiet') args.quiet = true;
    else {
      console.error(`unknown argument: ${a}`);
      process.exit(2);
    }
  }
  return args;
}

/** RFC-4180 CSV parser (quoted fields, escaped quotes) */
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
        } else inQuotes = false;
      } else field += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r') continue;
    else if (ch === '\n') {
      row.push(field);
      if (row.some((c) => c.trim() !== '')) rows.push(row);
      row = [];
      field = '';
    } else field += ch;
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (row.some((c) => c.trim() !== '')) rows.push(row);
  }
  return rows;
}

const num = (s) => {
  const t = String(s ?? '').trim();
  if (t === '') return null;
  const v = Number(t);
  return Number.isFinite(v) ? v : null;
};

export function loadRows(csvPath, { minConf = 0.6, allowSynthetic = false } = {}) {
  const text = fs.readFileSync(csvPath, 'utf8');
  const table = parseCsv(text);
  if (table.length === 0) throw new Error(`${csvPath}: empty file (expected the header row)`);
  const header = table[0].map((h) => h.trim());
  const missing = EXPECTED_HEADERS.filter((h) => !header.includes(h));
  if (missing.length) throw new Error(`${csvPath}: missing columns ${missing.join(', ')}`);
  const counts = { total: 0, used: 0, synthetic: 0, lowConf: 0, noGender: 0, M: 0, W: 0 };
  const rows = { M: [], W: [] };
  for (const cells of table.slice(1)) {
    counts.total++;
    const r = {};
    header.forEach((h, i) => (r[h] = (cells[i] ?? '').trim()));
    const source = r.source.toLowerCase();
    if (source === 'synthetic' && !allowSynthetic) {
      counts.synthetic++;
      continue;
    }
    const conf = num(r.conf);
    if (conf === null ? source !== 'manual' : conf < minConf) {
      counts.lowConf++;
      continue;
    }
    const g = r.gender.toUpperCase();
    const gender = g === 'M' ? 'M' : g === 'W' || g === 'F' ? 'W' : null;
    if (!gender) {
      counts.noGender++;
      continue;
    }
    counts.used++;
    counts[gender]++;
    rows[gender].push({
      id: r.id,
      zone: r.zone.toUpperCase(),
      phase: r.phase.toLowerCase(),
      dist: num(r.dist_m),
      timeAvail: num(r.time_avail_s),
      steps: num(r.step_count),
      lungeLead: num(r.lunge_lead_m),
      sideStep: num(r.side_step_m),
      plantReach: num(r.plant_reach_max_m),
      splitWidth: num(r.split_width_m),
      pelvisDrop: num(r.pelvis_drop_ratio),
      overlap: num(r.overlap_ratio),
      rearFoot: r.rear_foot_mode.toLowerCase(),
      vmax: num(r.vmax_mps),
      accel: num(r.accel_mps2),
      decel: num(r.decel_mps2),
    });
  }
  return { rows, counts };
}

function quantile(values, p) {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const idx = (s.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return s[lo] + (s[hi] - s[lo]) * (idx - lo);
}
const median = (v) => quantile(v, 0.5);

/**
 * Best 1-D threshold separating "fewer" (label 0, expected below) from "more" (label 1, expected above).
 * items: [{ x, y: 0|1 }]. Returns { t, errors, rate } or null when a class is empty.
 */
export function bestThreshold(items) {
  const n0 = items.filter((it) => it.y === 0).length;
  const n1 = items.length - n0;
  if (n0 === 0 || n1 === 0) return null;
  const xs = [...new Set(items.map((it) => it.x))].sort((a, b) => a - b);
  if (xs.length < 2) return null;
  let best = Infinity;
  let tied = [];
  for (let i = 0; i + 1 < xs.length; i++) {
    const t = (xs[i] + xs[i + 1]) / 2;
    let err = 0;
    for (const it of items) if ((it.x > t ? 1 : 0) !== it.y) err++;
    if (err < best) {
      best = err;
      tied = [t];
    } else if (err === best) tied.push(t);
  }
  const t = tied[Math.floor((tied.length - 1) / 2)] * 0.5 + tied[Math.ceil((tied.length - 1) / 2)] * 0.5;
  return { t, errors: best, rate: best / items.length, balance: Math.min(n0, n1) / items.length };
}

/** Threshold for every integer cut of the observed counts (counts <= c = fewer) */
function cutThresholds(pts) {
  const counts = [...new Set(pts.map((p) => p.c))].sort((a, b) => a - b);
  const out = [];
  for (let i = 0; i + 1 < counts.length; i++) {
    const c = counts[i];
    const r = bestThreshold(pts.map((p) => ({ x: p.x, y: p.c <= c ? 0 : 1 })));
    if (r) out.push({ cut: c, ...r });
  }
  return out;
}

const within = (pts, t, w) => pts.filter((p) => Math.abs(p.x - t) <= w).length;

/** Step-count switch distances: returns { [field]: { stat, n, detail } } */
function stepThresholds(rows) {
  const out = {};
  const pts = (zones) =>
    rows
      .filter((r) => r.phase === 'approach' && zones.includes(r.zone) && r.dist !== null && r.steps !== null)
      .map((r) => ({ x: r.dist, c: Math.round(r.steps) }));
  const single = (field, zones) => {
    const p = pts(zones);
    const cuts = cutThresholds(p);
    cuts.sort((a, b) => a.rate - b.rate || b.balance - a.balance);
    const best = cuts[0];
    out[field] = best
      ? { stat: best.t, n: within(p, best.t, STEP_WINDOW_M), detail: `rows ${p.length}, cut ≤${best.cut}|>${best.cut} steps, errors ${best.errors}` }
      : { stat: null, n: 0, detail: `rows ${p.length}, no separable step counts` };
  };
  single('rearChasseDist', ['FH_REAR', 'BH_REAR']);
  single('sideChasseDist', ['FH_SIDE']);

  const pn = pts(['FH_NET', 'BH_NET']);
  const cuts = cutThresholds(pn);
  let pair = null;
  for (let i = 0; i < cuts.length; i++)
    for (let j = i + 1; j < cuts.length; j++) {
      if (!(cuts[i].t < cuts[j].t)) continue;
      const score = cuts[i].rate + cuts[j].rate;
      if (!pair || score < pair.score) pair = { a: cuts[i], b: cuts[j], score };
    }
  const none = { stat: null, n: 0, detail: `rows ${pn.length}, no separable step counts` };
  out.netTwoStepDist = none;
  out.netThreeStepDist = none;
  const put = (field, c) =>
    (out[field] = { stat: c.t, n: within(pn, c.t, STEP_WINDOW_M), detail: `rows ${pn.length}, cut ≤${c.cut}|>${c.cut} steps, errors ${c.errors}` });
  if (pair) {
    put('netTwoStepDist', pair.a);
    put('netThreeStepDist', pair.b);
  } else if (cuts.length) {
    cuts.sort((a, b) => a.rate - b.rate || b.balance - a.balance);
    const c = cuts[0];
    const closerToTwo = Math.abs(c.t - DEFAULTS.netTwoStepDist) <= Math.abs(c.t - DEFAULTS.netThreeStepDist);
    put(closerToTwo ? 'netTwoStepDist' : 'netThreeStepDist', c);
  }
  return out;
}

function rearFootThresholds(rows) {
  const p = rows
    .filter((r) => r.zone === 'RECOVER_FROM_NET' && r.timeAvail !== null && r.rearFoot in MODE_RANK)
    .map((r) => ({ x: r.timeAvail, rank: MODE_RANK[r.rearFoot] }));
  const one = (k) => {
    const r = bestThreshold(p.map((q) => ({ x: q.x, y: q.rank <= k ? 0 : 1 })));
    return r
      ? { stat: r.t, n: within(p, r.t, REAR_FOOT_WINDOW_S), detail: `rows ${p.length}, errors ${r.errors}` }
      : { stat: null, n: 0, detail: `rows ${p.length}, both classes needed` };
  };
  return { rearFootHopBelow: one(0), rearFootDragBelow: one(1) };
}

/** Measured statistic and n for every field, one gender */
export function measure(rows, gender) {
  const S = GAME_STATURE[gender];
  const col = (pred, get) => rows.filter(pred).map(get).filter((v) => v !== null && Number.isFinite(v));
  const m = { ...stepThresholds(rows), ...rearFootThresholds(rows) };
  const simple = (field, values, stat, detail) => (m[field] = { stat: values.length ? stat(values) : null, n: values.length, detail });
  simple('lungeLead', col((r) => r.zone === 'FH_NET' || r.zone === 'BH_NET', (r) => r.lungeLead), median, 'FH_NET + BH_NET');
  simple('fhSideStep', col((r) => r.zone === 'FH_SIDE', (r) => r.sideStep), median, 'FH_SIDE');
  simple('bhSideCross', col((r) => r.zone === 'BH_SIDE', (r) => (r.sideStep === null ? null : Math.abs(r.sideStep))), median, 'BH_SIDE, |x|');
  simple('plantedReach', col(() => true, (r) => r.plantReach), (v) => quantile(v, 0.9), 'all zones');
  simple('overlap', col((r) => r.phase === 'approach' || r.phase === 'recovery', (r) => r.overlap), median, 'approach + recovery');
  simple('splitHalfWidth', col(() => true, (r) => (r.splitWidth === null ? null : r.splitWidth / (2 * S))), median, `stature ${S} m`);
  simple('splitPelvisDrop', col(() => true, (r) => (r.pelvisDrop === null ? null : r.pelvisDrop * S)), median, `stature ${S} m`);
  const moving = (r) => r.phase !== 'split';
  simple('move.vmax', col((r) => moving(r) && r.dist !== null && r.dist >= VMAX_MIN_DIST, (r) => r.vmax), (v) => quantile(v, 0.9), `p90 of segment peaks, moves >= ${VMAX_MIN_DIST.toFixed(1)} m`);
  simple('move.accel', col(moving, (r) => r.accel), (v) => quantile(v, 0.9), 'p90 of segment peaks');
  simple('move.decel', col(moving, (r) => r.decel), (v) => quantile(v, 0.9), 'p90 of segment peaks');
  return m;
}

const getField = (obj, key) => (key.startsWith('move.') ? obj.move[key.slice(5)] : obj[key]);
const setField = (obj, key, v) => {
  if (key.startsWith('move.')) obj.move[key.slice(5)] = v;
  else obj[key] = v;
};
const r3 = (x) => Math.round(x * 1000) / 1000;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/** Shrink every field toward its measured statistic; n = 0 -> exactly the baseline */
export function calibrate(rows, gender) {
  const meas = measure(rows, gender);
  const params = structuredClone(DEFAULTS);
  const meta = {};
  for (const key of FIELD_KEYS) {
    const f = FIELDS[key];
    const baseline = getField(DEFAULTS, key);
    const m = meas[key];
    const n = m.stat === null ? 0 : m.n;
    const weight = n / (n + f.minSamples);
    const value = n === 0 ? baseline : r3(clamp(baseline + weight * (m.stat - baseline), f.lo, f.hi));
    setField(params, key, value);
    meta[key] = {
      n,
      minSamples: f.minSamples,
      weight: r3(weight),
      baseline,
      measured: m.stat === null ? null : r3(m.stat),
      calibrated: value,
      clamp: [f.lo, f.hi],
      detail: m.detail,
    };
  }
  // ordering guards (never touch the defaults: their gaps are 1.05 m and 0.3 s)
  if (params.netThreeStepDist < params.netTwoStepDist + 0.4) {
    params.netThreeStepDist = r3(Math.min(FIELDS.netThreeStepDist.hi, params.netTwoStepDist + 0.4));
    meta.netThreeStepDist.calibrated = params.netThreeStepDist;
    meta.netThreeStepDist.detail += '; raised to netTwoStepDist + 0.4';
  }
  if (params.rearFootDragBelow < params.rearFootHopBelow + 0.1) {
    params.rearFootDragBelow = r3(params.rearFootHopBelow + 0.1);
    meta.rearFootDragBelow.calibrated = params.rearFootDragBelow;
    meta.rearFootDragBelow.detail += '; raised to rearFootHopBelow + 0.1';
  }
  return { params, meta };
}

export function run({ csv, minConf, allowSynthetic }) {
  const { rows, counts } = loadRows(csv, { minConf, allowSynthetic });
  const M = calibrate(rows.M, 'M');
  const W = calibrate(rows.W, 'W');
  return { counts, M, W, csv, minConf, allowSynthetic };
}

function relCsv(csv) {
  const rel = path.relative(ROOT, csv);
  return rel.startsWith('..') ? path.basename(csv) : rel.split(path.sep).join('/');
}

export function renderParams(res) {
  const j = (v) => JSON.stringify(v, null, 2);
  const c = res.counts;
  const metaObj = {
    sourceCsv: relCsv(res.csv),
    minConf: res.minConf,
    rows: c,
    stature: GAME_STATURE,
    M: res.M.meta,
    W: res.W.meta,
  };
  return `/**
 * Auto-generated M6 footwork calibration parameters (scripts/calibrate-footwork.mjs, do not edit by hand).
 * Source: ${relCsv(res.csv)} (${c.used} usable rows: M ${c.M}, W ${c.W}; ${c.total} rows in the file,
 * ignored: ${c.synthetic} synthetic, ${c.lowConf} conf < ${res.minConf}, ${c.noGender} without gender)${res.allowSynthetic ? '\n * TEST BUILD: synthetic rows were allowed (--allow-synthetic). Never commit this file.' : ''}
 *
 * Regenerate after adding measurements to the CSV:
 *   npm run footwork:calibrate
 *
 * Each value: calibrated = clamp(baseline + w * (stat - baseline)), w = n / (n + minSamples), men and women
 * separately. With no rows every value equals M6_FOOTWORK_DEFAULTS (the pre-calibration constants).
 * Active when MotionFlags.m6 is on (default); ?motion=-m6 / legacy uses M6_FOOTWORK_DEFAULTS.
 *
 * Angles (hip yaw, foot yaw, knee flexion) are NOT parameters: the CSV reserves hip_yaw_deg / foot_yaw_deg /
 * knee_deg, but they are deliberately not wired, because broadcast MediaPipe world-landmark error (>= ~15 deg)
 * is about the size of the 15-30 deg effect they would tune.
 */
import { motionOn } from './MotionConfig';

export interface FootworkParams {
  /** NET approach: D above this adds a small step before the lunge (m) */
  netTwoStepDist: number;
  /** NET approach: D above this uses small + cross step before the lunge (m) */
  netThreeStepDist: number;
  /** REAR approach: D above this adds the chasse pair (m) */
  rearChasseDist: number;
  /** FH side: D above this adds a chasse before the side step (m) */
  sideChasseDist: number;
  /** Net lunge lead foot ahead of the pelvis goal (m, M3; legacy 0.62 stays hard-coded) */
  lungeLead: number;
  /** Largest planted-foot distance from the pelvis before the foot lifts early (m; leg IK tether 0.96 m) */
  plantedReach: number;
  /** FH side final step: racket foot this far to the racket side of the pelvis goal (m) */
  fhSideStep: number;
  /** BH side cross step: racket foot this far to the backhand side of the pelvis goal (m) */
  bhSideCross: number;
  /** Next foot lifts this fraction of the previous step's swing before it lands */
  overlap: number;
  /** Split-step foot lateral offset from the pelvis, as a fraction of stature */
  splitHalfWidth: number;
  /** Split-step loaded squat: pelvis drop after landing (m) */
  splitPelvisDrop: number;
  /** Net lunge recovery: time available below this -> rear foot hops (s) */
  rearFootHopBelow: number;
  /** Net lunge recovery: time available below this -> rear foot drags, else steps in (s) */
  rearFootDragBelow: number;
  /** Realism 'sim' movement ceilings (MovementModel; 'arcade' is not calibrated) */
  move: { vmax: number; accel: number; decel: number };
}

export interface FootworkFieldMeta {
  n: number;
  minSamples: number;
  weight: number;
  baseline: number;
  measured: number | null;
  calibrated: number;
  clamp: [number, number];
  detail: string;
}

/** Pre-calibration hard-coded values (exact) */
export const M6_FOOTWORK_DEFAULTS: FootworkParams = ${j(DEFAULTS)};

export const M6_FOOTWORK_PARAMS_BY_GENDER: { M: FootworkParams; W: FootworkParams } = ${j({ M: res.M.params, W: res.W.params })};

export const M6_FOOTWORK_META = ${j(metaObj)} as const;

/**
 * Footwork parameters for a character: the calibrated set for the gender when M6 is on, else the defaults.
 * The game palette uses 'F' for women (mapped to 'W'); unknown -> 'M'.
 */
export function footworkParams(gender?: 'M' | 'F' | 'W'): FootworkParams {
  if (!motionOn('m6')) return M6_FOOTWORK_DEFAULTS;
  return gender === 'F' || gender === 'W' ? M6_FOOTWORK_PARAMS_BY_GENDER.W : M6_FOOTWORK_PARAMS_BY_GENDER.M;
}
`;
}

export function renderReport(res) {
  const c = res.counts;
  const L = [];
  L.push('# 步法運動學校正報告 / Footwork kinematics calibration report');
  L.push('');
  L.push('自動產生：`npm run footwork:calibrate`（scripts/calibrate-footwork.mjs），請勿手改。');
  L.push('Auto-generated by `npm run footwork:calibrate` (scripts/calibrate-footwork.mjs); do not edit by hand.');
  L.push('');
  L.push(`- 資料 / Source: \`${relCsv(res.csv)}\``);
  L.push(`- 可用列 / Usable rows: ${c.used}（男 M ${c.M}，女 W ${c.W}）; 檔案內共 ${c.total} 列`);
  L.push(`- 排除 / Ignored: synthetic ${c.synthetic}, conf < ${res.minConf} ${c.lowConf}, 無性別 / no gender ${c.noGender}`);
  if (res.allowSynthetic) L.push('- **測試用：允許 synthetic 列 / TEST: synthetic rows allowed**');
  L.push('');
  L.push('校正方式：`w = n / (n + minSamples)`，`calibrated = clamp(baseline + w·(stat − baseline))`，男女分開。');
  L.push('Shrinkage toward the measured statistic, per gender; with n = 0 every value is the current hard-coded value.');
  L.push('啟用條件：`motionOn(\'m6\')`（預設開）；`?motion=-m6` 立即回到現行值。');
  L.push('');
  if (c.used === 0) {
    L.push('> 目前沒有可用的量測列，所有參數 = 現行寫死值（w = 0）。');
    L.push('> No usable rows yet: every parameter equals the current hard-coded value (w = 0).');
    L.push('');
  }
  for (const g of ['M', 'W']) {
    const meta = res[g].meta;
    L.push(`## ${g === 'M' ? '男子 / Men (M)' : '女子 / Women (W)'} — stature ${GAME_STATURE[g]} m`);
    L.push('');
    L.push('| 參數 / param | 統計 / statistic | n | minSamples | w | baseline | measured | calibrated | clamp | 遊戲位置 / game |');
    L.push('|---|---|---|---|---|---|---|---|---|---|');
    for (const key of FIELD_KEYS) {
      const m = meta[key];
      const f = FIELDS[key];
      L.push(
        `| \`${key}\` | ${f.stat} | ${m.n} | ${m.minSamples} | ${m.weight} | ${m.baseline} | ${m.measured ?? '—'} | ${m.calibrated} | [${m.clamp[0]}, ${m.clamp[1]}] | ${f.game} |`
      );
    }
    L.push('');
  }
  L.push('## 未校正的欄位 / Not calibrated');
  L.push('');
  L.push('- `hip_yaw_deg`, `foot_yaw_deg`, `knee_deg`：只預留欄位，不接進參數。轉播鏡頭下 MediaPipe 世界座標角度誤差約 ≥15°，和要調的 15–30° 差異一樣大。');
  L.push('  Reserved only: broadcast MediaPipe world-landmark angle error (≳15°) is the same size as the 15–30° effect.');
  L.push('- `MOVE_PROFILE.arcade`：遊戲手感用，不校正 / gameplay profile, not calibrated.');
  L.push('');
  return L.join('\n');
}

function guardPath(p, allowSynthetic) {
  if (!p || !allowSynthetic) return;
  const rel = path.relative(ROOT, p);
  if (!rel.startsWith('..') && (rel.startsWith('src') || rel.startsWith('docs'))) {
    console.error(`refusing to write ${rel}: --allow-synthetic output may not go under src/ or docs/`);
    process.exit(2);
  }
}

function printSummary(res) {
  const c = res.counts;
  console.log(`footwork calibration: ${relCsv(res.csv)} — usable ${c.used} (M ${c.M}, W ${c.W}) of ${c.total}; ignored synthetic ${c.synthetic}, low conf ${c.lowConf}, no gender ${c.noGender}`);
  for (const g of ['M', 'W']) {
    const parts = FIELD_KEYS.map((k) => {
      const m = res[g].meta[k];
      return `${k}=${m.calibrated}${m.n ? ` (n ${m.n}, w ${m.weight}, stat ${m.measured})` : ''}`;
    });
    console.log(`  ${g}: ${parts.join(', ')}`);
  }
}

// ---------------------------------------------------------------- self-test
function selfTest() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fk-calib-'));
  let fails = 0;
  const ok = (name, cond, detail = '') => {
    console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
    if (!cond) fails++;
  };
  const header = EXPECTED_HEADERS.join(',');
  const row = (o) => EXPECTED_HEADERS.map((h) => (o[h] ?? '')).join(',');
  const write = (name, rows) => {
    const p = path.join(dir, name);
    fs.writeFileSync(p, [header, ...rows.map(row)].join('\n') + '\n');
    return p;
  };
  // deterministic PRNG
  let s = 12345;
  const rnd = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
  const jitter = (v, a) => v + (rnd() - 0.5) * 2 * a;
  let id = 0;
  const base = (g, extra) => ({ id: `T${++id}`, gender: g, conf: '0.9', source: 'cv', view: 'broadcast_rear', ...extra });
  /** many consistent rows for one gender */
  const consistent = (g, k = 1) => {
    const out = [];
    for (let i = 0; i < 40; i++) {
      // net approach: 2 steps below 1.6 m, 3 steps to 2.6 m, 4 above (switches at 1.6 / 2.6)
      const d = 0.8 + (i / 39) * 2.6;
      const steps = d < 1.6 ? 2 : d < 2.6 ? 3 : 4;
      out.push(base(g, { zone: i % 2 ? 'FH_NET' : 'BH_NET', phase: 'approach', dist_m: d.toFixed(3), step_count: steps, lunge_lead_m: jitter(0.58 * k, 0.03).toFixed(3), overlap_ratio: jitter(0.22, 0.02).toFixed(3), vmax_mps: jitter(3.9 * k, 0.4).toFixed(3), accel_mps2: jitter(9, 2).toFixed(3), decel_mps2: jitter(13, 2).toFixed(3), plant_reach_max_m: jitter(0.88, 0.05).toFixed(3) }));
      // rear: switch at 1.7 m
      const dr = 0.9 + (i / 39) * 1.8;
      out.push(base(g, { zone: i % 2 ? 'FH_REAR' : 'BH_REAR', phase: 'approach', dist_m: dr.toFixed(3), step_count: dr < 1.7 ? 3 : 5 }));
      // side
      const ds = 0.8 + (i / 39) * 1.4;
      out.push(base(g, { zone: 'FH_SIDE', phase: 'approach', dist_m: ds.toFixed(3), step_count: ds < 1.1 ? 1 : 2, side_step_m: jitter(0.46, 0.03).toFixed(3) }));
      out.push(base(g, { zone: 'BH_SIDE', phase: 'approach', dist_m: '1.2', step_count: 2, side_step_m: jitter(-0.34, 0.03).toFixed(3) }));
      // rear foot: hop < 0.65 s, drag < 1.2 s
      const ta = 0.4 + (i / 39) * 1.2;
      out.push(base(g, { zone: 'RECOVER_FROM_NET', phase: 'recovery', time_avail_s: ta.toFixed(3), rear_foot_mode: ta < 0.65 ? 'hop' : ta < 1.2 ? 'drag' : 'stepin', overlap_ratio: '0.2' }));
      out.push(base(g, { zone: 'SPLIT', phase: 'split', split_width_m: jitter(0.95, 0.05).toFixed(3), pelvis_drop_ratio: jitter(0.11, 0.01).toFixed(3) }));
    }
    return out;
  };

  // 1. header only -> defaults exactly
  const empty = run({ csv: write('empty.csv', []), minConf: 0.6, allowSynthetic: false });
  ok('n=0: M deep-equals defaults', JSON.stringify(empty.M.params) === JSON.stringify(DEFAULTS));
  ok('n=0: W deep-equals defaults', JSON.stringify(empty.W.params) === JSON.stringify(DEFAULTS));
  ok('n=0: every weight is 0', ['M', 'W'].every((g) => FIELD_KEYS.every((k) => empty[g].meta[k].weight === 0)));

  // 2. many consistent rows (men only) -> values move toward the data, stay inside the clamps
  const men = run({ csv: write('men.csv', consistent('M')), minConf: 0.6, allowSynthetic: false });
  const P = men.M.params;
  // the measured statistic must recover the generating value (+-0.06), and the calibrated value must lie
  // strictly between the baseline and that statistic (shrinkage), inside the clamps
  const toward = (key, target) => {
    const b = getField(DEFAULTS, key);
    const v = getField(P, key);
    const f = FIELDS[key];
    const m = men.M.meta[key].measured;
    const recovered = m !== null && Math.abs(m - target) <= 0.06;
    const moved = m > b ? v > b && v <= m + 1e-9 : v < b && v >= m - 1e-9;
    ok(`M ${key} moves toward ${r3(target)}`, recovered && moved && v >= f.lo && v <= f.hi, `${b} -> ${v} (stat ${m}, n ${men.M.meta[key].n}, w ${men.M.meta[key].weight})`);
  };
  toward('netTwoStepDist', 1.6);
  toward('netThreeStepDist', 2.6);
  toward('rearChasseDist', 1.7);
  toward('sideChasseDist', 1.1);
  toward('lungeLead', 0.58);
  toward('fhSideStep', 0.46);
  toward('bhSideCross', 0.34);
  toward('overlap', 0.21);
  toward('splitHalfWidth', 0.95 / (2 * 1.8));
  toward('splitPelvisDrop', 0.11 * 1.8);
  toward('rearFootHopBelow', 0.65);
  toward('rearFootDragBelow', 1.2);
  toward('move.vmax', 4.2);
  ok('M plantedReach inside [0.74, 0.92]', P.plantedReach >= 0.74 && P.plantedReach <= 0.92, String(P.plantedReach));
  ok('M rear-foot ordering hop < drag', P.rearFootHopBelow < P.rearFootDragBelow);
  ok('M net ordering two < three', P.netTwoStepDist < P.netThreeStepDist);

  const short = consistent('M').filter((r) => r.vmax_mps).map((r) => ({ ...r, dist_m: '0.7', vmax_mps: '2.5' }));
  const shortRes = run({ csv: write('short.csv', short), minConf: 0.6, allowSynthetic: false });
  ok('short moves do not lower vmax', shortRes.M.params.move.vmax === DEFAULTS.move.vmax, String(shortRes.M.params.move.vmax));

  // 3. clamps: extreme data stays inside the bounds
  const wild = consistent('M').map((r) => ({ ...r, vmax_mps: r.vmax_mps ? '9' : '', plant_reach_max_m: r.plant_reach_max_m ? '1.4' : '', overlap_ratio: r.overlap_ratio ? '0.9' : '' }));
  const wildRes = run({ csv: write('wild.csv', [...wild, ...wild, ...wild]), minConf: 0.6, allowSynthetic: false });
  ok('clamp: vmax <= 4.6', wildRes.M.params.move.vmax <= 4.6, String(wildRes.M.params.move.vmax));
  ok('clamp: plantedReach <= 0.92', wildRes.M.params.plantedReach <= 0.92, String(wildRes.M.params.plantedReach));
  ok('clamp: overlap <= 0.35', wildRes.M.params.overlap <= 0.35, String(wildRes.M.params.overlap));

  // 4. gender split: men-only data leaves women at the defaults; F is read as W
  ok('gender: W untouched by M rows', JSON.stringify(men.W.params) === JSON.stringify(DEFAULTS));
  const fem = run({ csv: write('fem.csv', consistent('F', 0.9)), minConf: 0.6, allowSynthetic: false });
  ok('gender: F rows calibrate W', fem.counts.W > 0 && fem.W.params.lungeLead !== DEFAULTS.lungeLead && JSON.stringify(fem.M.params) === JSON.stringify(DEFAULTS), `W lungeLead ${fem.W.params.lungeLead}`);
  ok('gender: W uses stature 1.66', Math.abs(fem.W.meta.splitHalfWidth.measured - r3(median(consistent('W').filter((r) => r.split_width_m).map((r) => Number(r.split_width_m) / 3.32)))) < 0.02);

  // 5. synthetic and low-conf rows are ignored
  const synth = consistent('M').map((r) => ({ ...r, source: 'synthetic' }));
  const low = consistent('M').map((r) => ({ ...r, conf: '0.4' }));
  const noConfCv = consistent('M').map((r) => ({ ...r, conf: '' }));
  const ign = run({ csv: write('ignored.csv', [...synth, ...low, ...noConfCv]), minConf: 0.6, allowSynthetic: false });
  ok('synthetic + conf<0.6 + empty-conf cv rows ignored -> defaults', JSON.stringify(ign.M.params) === JSON.stringify(DEFAULTS), `ignored synthetic ${ign.counts.synthetic}, low conf ${ign.counts.lowConf}`);
  const lowOk = run({ csv: write('low.csv', low), minConf: 0.3, allowSynthetic: false });
  ok('--min-conf 0.3 accepts conf 0.4 rows', lowOk.counts.used === low.length && lowOk.M.params.lungeLead !== DEFAULTS.lungeLead);
  const synthOk = run({ csv: write('synth.csv', synth), minConf: 0.6, allowSynthetic: true });
  ok('--allow-synthetic uses synthetic rows', synthOk.counts.used === synth.length);

  // 6. generated TS: compile M6FootworkParams.ts for the header-only CSV, sets deep-equal the defaults
  try {
    const out = path.join(dir, 'ts');
    fs.mkdirSync(path.join(out, 'src', 'characters'), { recursive: true });
    const tsFile = path.join(out, 'src', 'characters', 'M6FootworkParams.ts');
    fs.writeFileSync(tsFile, renderParams(empty));
    fs.copyFileSync(path.join(ROOT, 'src/characters/MotionConfig.ts'), path.join(out, 'src', 'characters', 'MotionConfig.ts'));
    const localTsc = path.join(ROOT, 'node_modules', '.bin', 'tsc');
    execFileSync(fs.existsSync(localTsc) ? localTsc : 'tsc', ['--outDir', path.join(out, 'js'), '--module', 'esnext', '--target', 'es2022', '--skipLibCheck', '--strict', tsFile], { stdio: 'pipe' });
    const js = path.join(out, 'js', 'M6FootworkParams.js');
    fs.writeFileSync(js, fs.readFileSync(js, 'utf8').replace("from './MotionConfig'", "from './MotionConfig.js'"));
    return import(pathToFileURL(js).href).then(async (mod) => {
      const MC = await import(pathToFileURL(path.join(out, 'js', 'MotionConfig.js')).href);
      const d = JSON.stringify(mod.M6_FOOTWORK_DEFAULTS);
      ok('generated TS (empty CSV) compiles; DEFAULTS = script defaults', d === JSON.stringify(DEFAULTS));
      ok('generated TS: M and W deep-equal DEFAULTS', JSON.stringify(mod.M6_FOOTWORK_PARAMS_BY_GENDER.M) === d && JSON.stringify(mod.M6_FOOTWORK_PARAMS_BY_GENDER.W) === d);
      ok('footworkParams(F) with m6 on = W set', mod.footworkParams('F') === mod.M6_FOOTWORK_PARAMS_BY_GENDER.W);
      MC.setMotionFlags('-m6', false);
      ok('footworkParams with ?motion=-m6 = DEFAULTS', mod.footworkParams('M') === mod.M6_FOOTWORK_DEFAULTS);
      // the committed file must be what the committed CSV generates
      const committed = path.join(ROOT, 'src/characters/M6FootworkParams.ts');
      const fromRepo = run({ csv: DEFAULT_CSV, minConf: 0.6, allowSynthetic: false });
      ok('committed M6FootworkParams.ts is up to date with the CSV', fs.existsSync(committed) && fs.readFileSync(committed, 'utf8') === renderParams(fromRepo));
      return fails;
    });
  } catch (e) {
    ok('generated TS compiles', false, String(e.stdout || e.message).slice(0, 400));
    return Promise.resolve(fails);
  }
}

async function main() {
  const args = parseArgs(process.argv);
  if (args.selfTest) {
    const fails = await selfTest();
    console.log(fails ? `\n${fails} FAIL` : '\nall PASS');
    process.exit(fails ? 1 : 0);
  }
  guardPath(args.writeParams, args.allowSynthetic);
  guardPath(args.writeReport, args.allowSynthetic);
  const res = run(args);
  if (res.counts.synthetic > 0 && path.resolve(args.csv) === DEFAULT_CSV)
    console.warn(`WARNING: ${REL_CSV} contains ${res.counts.synthetic} synthetic rows (ignored); synthetic rows must not be committed there`);
  if (!args.quiet) printSummary(res);
  if (args.writeParams) {
    fs.writeFileSync(args.writeParams, renderParams(res));
    console.log(`wrote ${path.relative(process.cwd(), args.writeParams)}`);
  }
  if (args.writeReport) {
    fs.writeFileSync(args.writeReport, renderReport(res));
    console.log(`wrote ${path.relative(process.cwd(), args.writeReport)}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
