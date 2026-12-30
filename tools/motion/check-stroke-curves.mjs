#!/usr/bin/env node
/**
 * M1/M2 acceptance check for src/characters/StrokeCurves.ts (motion-model-plan section 8).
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
 * Part 2 (M2) simulates the per-frame pose pipeline (target -> PoseInertializer -> output) at
 * 60 fps and 240 Hz and compares output peak velocities with the curve design values, plus the
 * legacy exponential low-pass for reference.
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
  strokeCurveChannelSet,
  strokeCurveWindow,
  strokeChainTargets,
  strokeForwardOnset,
  isOverheadStroke,
  FEMALE_SWING_TIME_SCALE,
  PoseInertializer,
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

// ------------------------------------------------------------------------------------------------
// M2: per-frame pipeline simulation
// ------------------------------------------------------------------------------------------------
const NEUTRAL = {
  bodyY: 0.77, bodyPitch: 0.24, bodyRoll: 0, bodyYaw: 0, torsoPitch: 0.14, torsoYaw: -0.14, torsoRoll: 0,
  headPitch: -0.26, headYaw: 0.12, lShX: -0.54, lShY: 0, lShZ: 0.42, lElX: -0.96, rShX: -0.58, rShY: 0,
  rShZ: -0.28, rElX: -1.04, rElY: 0.18, rWristX: 0.14, rWristY: 0, rWristZ: 0.12, lHipX: -0.58, lHipZ: 0.24,
  lKneeX: 1.02, lAnkleX: -0.44, lAnkleZ: -0.14, rHipX: -0.44, rHipZ: -0.24, rKneeX: 0.9, rAnkleX: -0.42, rAnkleZ: 0.14,
};
const CONTACT = {
  swing_overhead: 0.46, swing_smash: 0.46, jump_smash: 0.44, swing_forehand: 0.25, swing_backhand: 0.25,
  swing_net_touch: 0.3, swing_underhand_lunge: 0.3, swing_serve: 0.3,
  swing_round_head: 0.46, swing_round_head_smash: 0.46,
};
const DURATION = {
  swing_overhead: 0.76, swing_smash: 0.76, jump_smash: 0.96, swing_forehand: 0.54, swing_backhand: 0.54,
  swing_net_touch: 0.62, swing_underhand_lunge: 0.66, swing_serve: 0.54,
  swing_round_head: 0.76, swing_round_head_smash: 0.76,
};
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
/** Same rule as ProceduralCharacter.chooseInertialBlend(): blend duration (s) of a transition */
function blendFor(kind, inStroke, ttc, scale) {
  if (!inStroke) return 0.16;
  if (ttc < 0) return 0.08;
  const lead = ttc + strokeForwardOnset(kind) * scale;
  return lead > 0.05 ? Math.min(0.25, lead) : clamp(ttc * 0.7, 0.03, 0.08);
}

/**
 * idle (0.3 s) -> stroke entered at animTimer = entry -> idle (0.4 s); optional timer snap.
 * Returns per-frame arrays of target and output for the given channels.
 */
function simulate(kind, fps, { entry = 0, snapAt = null, snapBy = 0, mode = 'm2', scale = 1 } = {}) {
  const dt = 1 / fps;
  const c = CONTACT[kind];
  const dur = DURATION[kind];
  const curveSet = strokeCurveChannelSet(kind);
  const inz = new PoseInertializer();
  const cur = { ...NEUTRAL };
  inz.reset(cur);
  const out = { t: [], tgt: [], cur: [], off: [] };
  let state = 'idle';
  let timer = 0;
  let clock = 0;
  let lastState = 'idle';
  let lastTimer = 0;
  const total = 0.3 + (dur - entry) + 0.4;
  let snapped = false;
  for (let i = 0; clock < total; i++) {
    clock = i * dt;
    // state machine
    if (state === 'idle' && clock >= 0.3 && clock < 0.3 + (dur - entry)) {
      state = kind;
      timer = entry;
    } else if (state === kind) {
      timer += dt;
      if (snapAt !== null && !snapped && timer - c >= snapAt) {
        timer += snapBy;
        snapped = true;
      }
      if (timer >= dur) {
        state = 'idle';
        timer = 0;
      }
    } else timer += dt;
    const inStroke = state === kind;
    const target = { ...NEUTRAL };
    if (inStroke) Object.assign(target, sampleStroke(kind, timer - c, { timeScale: scale }));
    const nearContact = inStroke && Math.abs(timer - c) < 0.2;
    const rate = nearContact ? 50 : inStroke && timer < c + 0.12 ? 32 : 18;
    const alpha = 1 - Math.exp(-dt * rate);
    if (mode === 'legacy') {
      for (const k of Object.keys(cur)) cur[k] += (target[k] - cur[k]) * alpha;
    } else {
      if (i > 0 && (state !== lastState || Math.abs(timer - (lastTimer + dt)) > 1e-3)) {
        inz.requestTransition(blendFor(kind, inStroke, c - timer, scale));
      }
      inz.update(target, dt, alpha, inStroke ? curveSet : null, cur);
    }
    lastState = state;
    lastTimer = timer;
    out.t.push(inStroke ? timer - c : NaN);
    out.tgt.push({ ...target });
    out.cur.push({ ...cur });
    out.off.push(inz.maxOffset());
  }
  return out;
}

function peakVel(series, key, fps, sel) {
  let best = 0;
  let bestI = 0;
  for (let i = 1; i < series.length; i++) {
    if (sel && !sel(i)) continue;
    const v = Math.abs(series[i][key] - series[i - 1][key]) * fps;
    if (v > best) {
      best = v;
      bestI = i;
    }
  }
  return { v: best, i: bestI };
}

console.log('\n=== M2: per-frame pipeline (target -> inertializer -> output), stroke window only ===');
let m2fail = 0;
for (const kind of STROKE_KINDS) {
  const chain = strokeChainTargets(kind).map((c) => c.ch).concat(['rElX', 'rShX', 'rShZ']);
  const uniq = [...new Set(chain)].filter((ch) => strokeCurveChannelSet(kind).has(ch));
  const t0 = strokeForwardOnset(kind); // the stroke-entry blend ends exactly at the forward-swing onset
  for (const fps of [60, 240, 1000]) {
    const sim = simulate(kind, fps);
    const leg = simulate(kind, fps, { mode: 'legacy' });
    // forward swing + follow-through (the stroke-entry blend from idle is reported separately)
    const inSwing = (i) => sim.t[i] >= t0 && sim.t[i - 1] >= t0;
    let line = `${kind.padEnd(22)} ${String(fps).padStart(3)} fps:`;
    let ok = true;
    for (const ch of uniq) {
      const design = peakOf(kind, ch, {}, -0.25, 0.3).v;
      const tg = peakVel(sim.tgt, ch, fps, inSwing).v;
      const o = peakVel(sim.cur, ch, fps, inSwing).v;
      const lg = peakVel(leg.cur, ch, fps, inSwing).v;
      // vs. the target sampled at the same rate (what the pipeline preserves); at 1 kHz vs. design
      const refV = fps === 1000 ? design : tg;
      const ref = o / refV;
      if (Math.abs(o - refV) > Math.max(0.05 * refV, 1.0)) ok = false;
      line += ` ${ch} ${o.toFixed(1)}/${refV.toFixed(1)}=${(ref * 100).toFixed(0)}%(LP ${((lg / refV) * 100).toFixed(0)}%)`;
    }
    // residual inertialization offset at contact
    const iC = sim.t.findIndex((t) => Number.isFinite(t) && t >= 0);
    const iOn = sim.t.findIndex((t) => Number.isFinite(t) && t >= t0);
    line += ` | offset@onset ${sim.off[iOn].toExponential(1)} @contact ${sim.off[iC].toExponential(1)} -> ${ok ? 'PASS' : 'FAIL'}`;
    if (!ok) m2fail++;
    console.log(line);
  }
}
console.log(
  '  (output peak / target peak at the same rate for 60 & 240 fps, output / analytic design peak at 1 kHz;\n' +
    '   PASS = within 5% (or 1 rad/s for near-static channels); "LP" = legacy exponential low-pass, same ratio)'
);

// Transition behaviour: late reflex entry and a contact-sync timer snap (informational)
{
  const kind = 'swing_overhead';
  const c = CONTACT[kind];
  const reflex = simulate(kind, 60, { entry: c - 0.18 * 0.35 });
  const iC = reflex.t.findIndex((t) => Number.isFinite(t) && t >= 0);
  const maxDV = (sim) => {
    let m = 0;
    for (let i = 2; i < sim.cur.length; i++) {
      if (!(sim.t[i] >= -0.1 && sim.t[i] <= 0.05)) continue;
      for (const ch of strokeCurveChannels(kind)) {
        const d1 = sim.cur[i][ch] - sim.cur[i - 1][ch];
        const d0 = sim.cur[i - 1][ch] - sim.cur[i - 2][ch];
        m = Math.max(m, Math.abs(d1 - d0) * 60);
      }
    }
    return m;
  };
  const snap = simulate(kind, 60, { snapAt: -0.08, snapBy: 0.02 });
  const base = simulate(kind, 60);
  console.log(
    `\nreflex entry (-63 ms) overhead: residual offset at contact ${reflex.off[iC].toFixed(3)} rad; ` +
      `20 ms contact-sync snap at -80 ms: max frame-to-frame velocity change ${maxDV(snap).toFixed(1)} rad/s ` +
      `(no snap: ${maxDV(base).toFixed(1)} rad/s)`
  );
  // stroke entry from idle: peak output velocity during the entry blend (before the forward swing)
  let entryLine = 'stroke entry blend from idle (peak |v| before forward-swing onset, rad/s, m2 vs legacy LP):';
  for (const k of STROKE_KINDS) {
    const s2 = simulate(k, 60);
    const l2 = simulate(k, 60, { mode: 'legacy' });
    const on = strokeForwardOnset(k);
    const pre = (i) => s2.t[i] < on && s2.t[i - 1] < on && Number.isFinite(s2.t[i - 1]);
    let a = 0;
    let b = 0;
    for (const ch of strokeCurveChannels(k)) {
      a = Math.max(a, peakVel(s2.cur, ch, 60, pre).v);
      b = Math.max(b, peakVel(l2.cur, ch, 60, pre).v);
    }
    entryLine += ` ${k} ${a.toFixed(1)}/${b.toFixed(1)}`;
  }
  console.log(entryLine);
}

// Idle -> stroke -> idle: output never jumps (C0) at the transitions (1 kHz steps)
{
  let worst = 0;
  for (const kind of STROKE_KINDS) {
    const sim = simulate(kind, 1000);
    for (let i = 1; i < sim.cur.length; i++) {
      for (const ch of Object.keys(NEUTRAL)) worst = Math.max(worst, Math.abs(sim.cur[i][ch] - sim.cur[i - 1][ch]));
    }
  }
  const ok = worst <= 0.15;
  if (!ok) m2fail++;
  console.log(`transitions idle->stroke->idle (all kinds, 1 kHz): max change per 1 ms step ${worst.toFixed(3)} rad -> ${ok ? 'PASS' : 'FAIL'}`);
}

console.log(
  `\nSUMMARY: M1 ${results.length - failures}/${results.length} stroke variants PASS; M2 ${m2fail === 0 ? 'PASS' : m2fail + ' FAIL'}`
);
process.exit(failures + m2fail > 0 ? 1 : 0);
