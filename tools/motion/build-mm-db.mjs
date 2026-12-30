#!/usr/bin/env node
/**
 * Build the DEMO motion-matching database (motion-model-plan M8) from the game's own procedural
 * footwork, and self-check the matcher on it.
 *
 *   node tools/motion/build-mm-db.mjs [--out src/characters/mm/demo-footwork-db.json] [--fps 30]
 *                                     [--seed N] [--check-only] [--mocap clip.json ...]
 *
 * How: bundles tools/motion/mm-db-scenarios.ts (+ the real src/ modules: ProceduralCharacter,
 * FootworkPlanner, MovementModel, MotionMatching) with the esbuild that ships with Vite in
 * node_modules (nothing is installed or downloaded), runs it in Node with three.js (no renderer),
 * drives one character through M3 approach / recovery patterns and free running, records the run
 * frames and writes them in the packed "island-mm-v1" format (uint16-quantised, base64).
 *
 * THIS IS NOT MOTION CAPTURE. The demo database only reproduces the procedural run pose; real
 * badminton footwork must come from capture (docs/MOCAP_RECORDING.md, tools/mocap/convert.mjs
 * --kind footwork -> src/characters/mocap/footwork_*.json), which MotionMatchingDb.ts ingests at
 * runtime next to (or, with ?mmdb=mocap, instead of) this file.
 *
 * Checks printed afterwards: size, round-trip quantisation error, self-match accuracy, search cost
 * per query (brute force with AABB block culling), and matcher playback switch rate when fed each
 * clip's own trajectory (should be ~0 switches/s: no jitter on its own data).
 */
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : def;
};
const outPath = resolve(repo, opt('--out', 'src/characters/mm/demo-footwork-db.json'));
const fps = Number(opt('--fps', '30'));
const seed = Number(opt('--seed', '20261230'));
const checkOnly = args.includes('--check-only');
// island-mocap-v1 footwork clips to ingest next to the demo database (checks the mocap path)
const mocapFiles = args.flatMap((a, i) => (a === '--mocap' && i + 1 < args.length ? [resolve(args[i + 1])] : []));

const require = createRequire(join(repo, 'package.json'));
let esbuild;
try {
  esbuild = require('esbuild');
} catch {
  console.error('esbuild not found in node_modules (it ships with vite): run npm install first');
  process.exit(2);
}

const tmp = '/tmp/island-mm-db-build';
rmSync(tmp, { recursive: true, force: true });
mkdirSync(tmp, { recursive: true });
const entry = join(tmp, 'entry.ts');
writeFileSync(
  entry,
  `export * from ${JSON.stringify(join(repo, 'tools/motion/mm-db-scenarios.ts'))};\n` +
    `export * from ${JSON.stringify(join(repo, 'src/characters/MotionMatching.ts'))};\n` +
    `export * from ${JSON.stringify(join(repo, 'src/characters/MotionMatchingDb.ts'))};\n` +
    `export { registerMocapClip } from ${JSON.stringify(join(repo, 'src/characters/MocapLibrary.ts'))};\n`
);
await esbuild.build({
  entryPoints: [entry],
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  outfile: join(tmp, 'bundle.mjs'),
  nodePaths: [join(repo, 'node_modules')],
  logLevel: 'error',
});
// three.js warns about unset material params of the cel shader when no renderer exists; mute it
const warn = console.warn;
console.warn = (...a) => (String(a[0]).startsWith('THREE.') ? undefined : warn(...a));
const M = await import(pathToFileURL(join(tmp, 'bundle.mjs')).href);
console.warn = warn;

let packedDb;
if (checkOnly) {
  packedDb = JSON.parse(readFileSync(outPath, 'utf8'));
} else {
  const t0 = Date.now();
  const { clips, log } = M.generateDemoClips({ seed, fps });
  for (const l of log) console.error(`[gen] ${l}`);
  console.error(`[gen] ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  packedDb = M.packSourceClips(clips, {
    note:
      'DEMO motion-matching database generated from the game\'s own PROCEDURAL footwork (M3 patterns, recovery ' +
      'patterns, free running) by tools/motion/build-mm-db.mjs. NOT motion capture. Replace / extend with real ' +
      'footwork capture (docs/MOCAP_RECORDING.md, tools/mocap/convert.mjs --kind footwork).',
    generator: `tools/motion/build-mm-db.mjs seed=${seed} fps=${fps}`,
  });
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(packedDb) + '\n');
}

// ------------------------------------------------------------------ checks
const kb = statSync(outPath).size / 1024;
M.registerPackedMotionDb(packedDb, 'demo-footwork-db');
for (const f of mocapFiles) {
  const clip = M.registerMocapClip(JSON.parse(readFileSync(f, 'utf8')), f.replace(/^.*\//, '').replace(/\.json$/, ''));
  if (!clip) process.exit(1);
  const s = M.mocapFootworkToSource(clip);
  if (!s) {
    console.log(`mocap ${f}: not a footwork clip with a pelvis track (ignored by the matcher)`);
    continue;
  }
  let maxR = 0;
  for (let i = 0; i < s.px.length; i++)
    maxR = Math.max(maxR, Math.hypot(s.lfx[i] - s.px[i], s.lfz[i] - s.pz[i]), Math.hypot(s.rfx[i] - s.px[i], s.rfz[i] - s.pz[i]));
  console.log(`mocap ${s.name}: ${s.px.length} frames @ ${s.fps} fps, FK feet max ${maxR.toFixed(2)} m from the pelvis`);
}
const src = M.collectMotionSources('all');
const db = M.buildMotionDatabase(src);
const frames = db.n;
console.log(`database: ${outPath.replace(repo + '/', '')}  ${kb.toFixed(1)} KB, ${db.clips.length} clips, ${frames} frames (${(frames / db.fps).toFixed(1)} s @ ${db.fps} fps)`);
const tagCount = {};
for (const c of db.clips) for (const t of c.tags) tagCount[t] = (tagCount[t] ?? 0) + (c.end - c.start);
console.log(`frames per tag: ${Object.entries(tagCount).map(([k, v]) => `${k} ${v}`).join(', ')}`);

// self-match: query = a frame's own raw features -> that frame (or a near-identical one)
let exact = 0;
let near = 0;
let tested = 0;
const q = new Float32Array(M.MM_NF);
const res = { index: -1, cost: Infinity, blocks: 0, frames: 0 };
for (let i = 0; i < frames; i += 7) {
  if (!db.searchable[i]) continue;
  M.normalizeQuery(db, db.featRaw.subarray(i * M.MM_NF, (i + 1) * M.MM_NF), q);
  M.searchDatabase(db, q, Infinity, res);
  tested++;
  if (res.index === i) exact++;
  else if (db.clipOf[res.index] === db.clipOf[i] && Math.abs(res.index - i) <= 2) near++;
}
console.log(`self-match: ${exact}/${tested} exact, ${near} within 2 frames`);

// search cost with noisy queries
let rng = 12345;
const rand = () => ((rng = (rng * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) * 2 - 1;
const N = 3000;
let evals = 0;
const tq = process.hrtime.bigint();
for (let k = 0; k < N; k++) {
  const i = Math.floor(((rand() + 1) / 2) * (frames - 1));
  for (let d = 0; d < M.MM_NF; d++) q[d] = db.feat[i * M.MM_NF + d] + rand() * 0.4;
  M.searchDatabase(db, q, Infinity, res);
  evals += res.frames;
}
const msPer = Number(process.hrtime.bigint() - tq) / 1e6 / N;
console.log(`search: ${(msPer * 1000).toFixed(1)} us/query (Node), ${(evals / N).toFixed(0)} of ${frames} frames evaluated`);

// playback on its own data: feed each clip's own raw features as the query
M.resetMotionMatchingStats();
const mt = new M.MotionMatcher(db);
const dt = 1 / 240;
for (const c of db.clips) {
  mt.deactivate();
  const nT = Math.floor(((c.end - c.start - 1) / db.fps) / dt);
  for (let s = 0; s < nT; s++) {
    const f = c.start + Math.min(c.end - 1, Math.round(s * dt * db.fps));
    mt.update(dt, db.featRaw.subarray(f * M.MM_NF, (f + 1) * M.MM_NF));
  }
}
const st = M.getMotionMatchingStats();
console.log(
  `playback on own clips: ${st.activeTime.toFixed(1)} s, ${st.searchesPerSec.toFixed(1)} searches/s, ` +
    `${st.switchesPerSec.toFixed(2)} switches/s, avg ${(st.avgSearchMs * 1000).toFixed(1)} us, max ${(st.maxSearchMs * 1000).toFixed(0)} us`
);

// quantisation round trip error vs the unquantised build (generation runs only)
if (!checkOnly) {
  let maxErr = 0;
  const step = packedDb.step;
  for (const s of step) maxErr = Math.max(maxErr, s / 2);
  console.log(`quantisation: max error per track ${maxErr.toExponential(2)} (uint16)`);
}
if (kb > 300) {
  console.error(`FAIL: database is ${kb.toFixed(0)} KB (> 300 KB)`);
  process.exit(1);
}
