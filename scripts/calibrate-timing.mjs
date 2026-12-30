#!/usr/bin/env node
/**
 * Video Timing Measurement Validator & Game Parameter Calibration Tool
 *
 * Usage:
 *   node scripts/calibrate-timing.mjs
 *   node scripts/calibrate-timing.mjs --csv docs/timing/video-timing-data.csv --write-report docs/timing/calibration-report.md
 *   node scripts/calibrate-timing.mjs --recalc   # auto-fill ms & default uncertainty_ms in CSV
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
  b1: { cat: 'b_lunge', label: '啟動到網前弓步著地 (第一步離地 → 腳跟著地)', minSamples: 10 },
  b2: { cat: 'b_lunge', label: '弓步擊球時刻 (腳跟著地 → 擊球)', minSamples: 10 },
  b3: { cat: 'b_lunge', label: '弓步支撐時間 (腳跟著地 → 蹬離推回)', minSamples: 10 },
  b4: { cat: 'b_lunge', label: '網前回位時間 (前腳蹬離 → 回中/下次分腿跳)', minSamples: 5 },
  c1: { cat: 'c_rear', label: '後場啟動到起跳 (第一步啟動 → 起跳/剪刀腳離地)', minSamples: 5 },
  c2: { cat: 'c_rear', label: '跳殺落地緩衝 (落地 → 第一步回位離地)', minSamples: 5 },
  d1: { cat: 'd_overhead', label: '頭頂前揮全程 (拍頭下墜開始 → 擊球)', minSamples: 10 },
  d2: { cat: 'd_overhead', label: '頭頂後仰結束前揮 (lay-back結束 → 擊球)', minSamples: 10 },
  d3: { cat: 'd_overhead', label: '頭頂隨揮時間 (擊球 → 隨揮結束)', minSamples: 5 },
  e1: { cat: 'e_drive_bh_net', label: '平抽/反手/網前前揮 (引拍最遠點 → 擊球)', minSamples: 5 },
};

function parseArgs(argv) {
  const args = {
    csv: path.join(ROOT, 'docs/timing/video-timing-data.csv'),
    writeReport: null,
    recalc: false,
  };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === '--csv' && argv[i + 1]) args.csv = path.resolve(argv[++i]);
    else if (argv[i] === '--write-report' && argv[i + 1]) args.writeReport = path.resolve(argv[++i]);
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

  for (const [ev, meta] of Object.entries(VALID_EVENTS)) {
    const rowsEv = usable.filter((r) => r.event === ev);
    const mCount = rowsEv.filter((r) => r.gender === 'M').length;
    const wCount = rowsEv.filter((r) => r.gender === 'W').length;
    const st = summarize(rowsEv.map((r) => r._ms));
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
}

main();
