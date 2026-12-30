#!/usr/bin/env node
/**
 * M1 acceptance check for src/characters/StrokeCurves.ts (motion-model-plan section 8).
 *
 *   node tools/motion/check-stroke-curves.mjs            (Node >= 22.18: strips TS types natively)
 *   # older Node: tsc --outDir /tmp/sc --module esnext --target es2022 src/characters/StrokeCurves.ts
 *   #             STROKE_CURVES=/tmp/sc/StrokeCurves.js node tools/motion/check-stroke-curves.mjs
 *
 * Part 1 (M1) samples every stroke kind at 240 Hz (peaks refined to 0.1 ms) for men's and
 * women's timing and checks:
 *   chain   : each kinetic-chain channel peaks inside its designed window; proximal -> distal
 *             (pelvis < torso < forearm < wrist, shoulder IR / wrist in the last 6 ms)
 *   IR      : overhead strokes: shoulder internal-rotation peak 25-35 rad/s within +-10 ms of contact
 *   C0      : no jump: max change in any 1 ms <= 0.15 rad (the literal "0.15 rad per 60 fps frame"
 *             is incompatible with a 25-35 rad/s whip = 0.42-0.58 rad/frame, so the per-frame
 *             maximum is only reported)
 *   elbow   : rElX never re-bends (velocity >= 0) during the forward swing up to contact
 *   follow  : every channel's peak |velocity| after +40 ms is below its forward-swing peak
 *             (channels whose follow-through / recovery never exceeds 2 rad/s are exempt: a slow
 *             drift back to the ready pose is not a "faster follow-through")
 */
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const here = path.dirname(new URL(import.meta.url).pathname);
const modPath = process.env.STROKE_CURVES || path.resolve(here, '../../src/characters/StrokeCurves.ts');
const SC = await import(pathToFileURL(modPath).href);
const {
  STROKE_KINDS,
  sampleStroke,
  sampleStrokeVelocity,
  strokeCurveChannels,
  strokeCurveWindow,
  strokeChainTargets,
  strokeForwardOnset,
  isOverheadStroke,
  FEMALE_SWING_TIME_SCALE,
} = SC;

const HZ = 240;
const ms = (s) => (s * 1000).toFixed(1).padStart(6);
const f2 = (x) => x.toFixed(2).padStart(6);
let failures = 0;
const results = [];

function peakOf(kind, ch, opts, t0, t1) {
  // coarse 240 Hz scan of |v| then 0.1 ms refinement
  let best = -1;
  let bestT = t0;
  for (let t = t0; t <= t1 + 1e-9; t += 1 / HZ) {
    const v = Math.abs(sampleStrokeVelocity(kind, t, opts)[ch]);
    if (v > best) {
      best = v;
      bestT = t;
    }
  }
  const lo = Math.max(t0, bestT - 1 / HZ);
  const hi = Math.min(t1, bestT + 1 / HZ);
  for (let t = lo; t <= hi + 1e-9; t += 1e-4) {
    const v = Math.abs(sampleStrokeVelocity(kind, t, opts)[ch]);
    if (v > best) {
      best = v;
      bestT = t;
    }
  }
  return { t: bestT, v: best };
}

const OPTS = {
  neutral: { aimYaw: 0, facePitch: 0, stretch: 0, side: 1 },
  aimed: { aimYaw: 0.35, facePitch: 0.4, stretch: 0.5, side: 1 },
  aimedL: { aimYaw: -0.35, facePitch: -0.2, stretch: 0.8, side: -1 },
};

console.log('=== M1: per-joint stroke curves (240 Hz, peaks refined to 0.1 ms) ===');
for (const kind of STROKE_KINDS) {
  for (const [gender, scale] of [
    ['M', 1],
    ['F', FEMALE_SWING_TIME_SCALE],
  ]) {
    for (const [optName, base] of Object.entries(OPTS)) {
      if (gender === 'F' && optName !== 'neutral') continue;
      const opts = { ...base, timeScale: scale };
      const { start, end } = strokeCurveWindow(kind);
      const chans = strokeCurveChannels(kind);
      const chain = strokeChainTargets(kind);
      const checks = [];
      const rows = [];
      // --- chain timing
      const peaks = {};
      for (const tg of chain) {
        const p = peakOf(kind, tg.ch, opts, -0.25 * scale, 0.02 * scale);
        peaks[tg.label] = p;
        const tol = 0.0005;
        const okT = p.t >= tg.tMin * scale - tol && p.t <= tg.tMax * scale + tol;
        let okV = true;
        if (tg.vMin !== undefined && isOverheadStroke(kind)) okV = p.v >= 25 && p.v <= 35;
        const val0 = sampleStroke(kind, 0, opts)[tg.ch];
        rows.push(
          `    ${tg.label.padEnd(11)} ${tg.ch.padEnd(8)} peak ${ms(p.t)} ms  [${ms(tg.tMin * scale)},${ms(tg.tMax * scale)}]  ` +
            `|v| ${f2(p.v)} rad/s  value@contact ${f2(val0)}  ${okT && okV ? 'ok' : 'MISS'}`
        );
        checks.push([`window ${tg.label}`, okT && okV]);
      }
      const order = chain.map((c) => c.label);
      const tOf = (l) => peaks[l]?.t;
      let chainOk = true;
      const proximal = ['pelvis', 'torso'].filter((l) => order.includes(l));
      const distal = ['forearm', 'wrist', 'shoulderIR'];
      for (let i = 1; i < proximal.length; i++) chainOk &&= tOf(proximal[i - 1]) < tOf(proximal[i]);
      const lastProx = proximal.length ? tOf(proximal[proximal.length - 1]) : -1;
      for (const d of distal) chainOk &&= tOf(d) > lastProx && tOf(d) >= -0.02 * scale - 1e-4 && tOf(d) <= 0;
      chainOk &&= tOf('forearm') < tOf('wrist');
      checks.push(['proximal->distal', chainOk]);
      if (isOverheadStroke(kind)) {
        const ir = peaks.shoulderIR;
        checks.push(['IR 25-35 rad/s @ +-10 ms', ir.v >= 25 && ir.v <= 35 && Math.abs(ir.t) <= 0.01]);
      }
      // --- C0 / per-frame / elbow / follow-through
      let maxJump1ms = 0;
      let maxFrame60 = 0;
      let maxFrameCh = '';
      const prev1 = sampleStroke(kind, start, opts);
      for (let t = start + 0.001; t <= end + 1e-9; t += 0.001) {
        const cur = sampleStroke(kind, t, opts);
        for (const ch of chans) maxJump1ms = Math.max(maxJump1ms, Math.abs(cur[ch] - prev1[ch]));
        Object.assign(prev1, cur);
      }
      const prev60 = sampleStroke(kind, start, opts);
      for (let t = start + 1 / 60; t <= end + 1e-9; t += 1 / 60) {
        const cur = sampleStroke(kind, t, opts);
        for (const ch of chans) {
          const d = Math.abs(cur[ch] - prev60[ch]);
          if (d > maxFrame60) {
            maxFrame60 = d;
            maxFrameCh = ch;
          }
        }
        Object.assign(prev60, cur);
      }
      checks.push(['C0 (<=0.15 rad / 1 ms)', maxJump1ms <= 0.15]);
      let rebend = 0;
      for (let t = strokeForwardOnset(kind) * scale; t <= 0; t += 0.0005) {
        rebend = Math.min(rebend, sampleStrokeVelocity(kind, t, opts).rElX);
      }
      checks.push(['elbow no re-bend', rebend >= -1e-6]);
      let followOk = true;
      const followBad = [];
      for (const ch of chans) {
        let lo = Infinity;
        let hi = -Infinity;
        for (let t = start; t <= end; t += 0.005) {
          const v = sampleStroke(kind, t, opts)[ch];
          lo = Math.min(lo, v);
          hi = Math.max(hi, v);
        }
        if (hi - lo < 0.1) continue;
        const fwdPk = peakOf(kind, ch, opts, -0.2 * scale, 0.04 * scale).v;
        const folPk = peakOf(kind, ch, opts, 0.04 * scale, end).v;
        if (!(folPk < fwdPk) && folPk >= 2) {
          followOk = false;
          followBad.push(`${ch} ${folPk.toFixed(1)}>=${fwdPk.toFixed(1)}`);
        }
      }
      checks.push([`follow-through < swing${followBad.length ? ' (' + followBad.join(', ') + ')' : ''}`, followOk]);
      // forward-swing duration: onset of the first proximal chain channel (|v| > 0.3 rad/s)
      let onset = 0;
      const first = chain[0].ch;
      for (let t = 0; t >= -0.3 * scale; t -= 0.0005) {
        if (Math.abs(sampleStrokeVelocity(kind, t, opts)[first]) < 0.3) {
          onset = t;
          break;
        }
      }
      const pass = checks.every((c) => c[1]);
      if (!pass) failures++;
      results.push({ kind, gender, optName, pass });
      console.log(
        `\n${kind} [${gender}${optName === 'neutral' ? '' : ', ' + optName}]  forward swing ${(-onset * 1000).toFixed(0)} ms` +
          `  max 1-ms step ${maxJump1ms.toFixed(3)} rad, max 60-fps step ${maxFrame60.toFixed(2)} rad (${maxFrameCh})  -> ${pass ? 'PASS' : 'FAIL'}`
      );
      rows.forEach((r) => console.log(r));
      console.log('    ' + checks.map(([n, ok]) => `${ok ? 'PASS' : 'FAIL'} ${n}`).join(' | '));
    }
  }
}

console.log(`\nSUMMARY: M1 ${results.length - failures}/${results.length} stroke variants PASS`);
process.exit(failures > 0 ? 1 : 0);
