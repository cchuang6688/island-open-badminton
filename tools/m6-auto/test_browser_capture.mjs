#!/usr/bin/env node
/**
 * End-to-end check of browser_capture.mjs on a local page (no network): a <video> whose box moves and
 * grows after load, as the YouTube watch page does, playing a clip with the frame number coded in the picture.
 *
 *   node tools/m6-auto/test_browser_capture.mjs [--tool <path to another browser_capture.mjs>]
 *
 * Needs Chrome and ffmpeg; prints SKIP and exits 0 without them.
 */
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { nativeFps } from './browser_capture.mjs';

const run = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ti = process.argv.indexOf('--tool');
const TOOL = ti > 0 ? path.resolve(process.argv[ti + 1]) : path.join(HERE, 'browser_capture.mjs');

// ---- pure part
const sampled = (fps) => Array.from({ length: 16 }, (_, i) => Math.floor((600 + i / 100) * fps + 1e-6) / fps);
for (const f of [24, 25, 30, 50, 60]) assert.deepEqual(nativeFps(sampled(f)), { fps: f, measured: true }, `nativeFps ${f}`);
assert.equal(nativeFps([1, 1, 1]).measured, false);

const chrome = [process.env.CHROME_PATH, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium'].find((p) => p && fs.existsSync(p));
let haveFfmpeg = true;
try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); } catch { haveFfmpeg = false; }
if (!chrome || !haveFfmpeg) {
  console.log('SKIP browser part: Chrome or ffmpeg not found (nativeFps checks passed)');
  process.exit(0);
}

// ---- clip: 640x360, corner marks in 4 colours, frame number as 11 bits (black / white blocks)
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm6-cap-test-'));
const W = 640, H = 360, BITS = 11;
const box = (x, y, w, h, c, en = '') => `drawbox=x=${x}:y=${y}:w=${w}:h=${h}:color=${c}:t=fill${en}`;
const filters = [
  box(0, 0, 20, 20, 'red'), box(W - 20, 0, 20, 20, 'lime'), box(0, H - 20, 20, 20, 'blue'), box(W - 20, H - 20, 20, 20, 'yellow'),
  ...Array.from({ length: BITS }, (_, b) => box(60 + b * 48, 160, 40, 40, 'white', `:enable='gt(bitand(n\\,${2 ** b})\\,0)'`)),
].join(',');
const make = (name, fps) => execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=c=0x303030:s=${W}x${H}:r=${fps}:d=33`,
  '-vf', filters, '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '12', '-pix_fmt', 'yuv420p', '-g', String(fps), '-movflags', '+faststart', path.join(tmp, name)]);
make('v25.mp4', 25);
make('v50.mp4', 50);

const page = (v) => `<!doctype html><title>Layout shift - YouTube</title><body style="margin:0;background:#fff">
<header style="position:fixed;z-index:9;left:0;top:0;width:100%;height:56px;background:#fff">page header</header>
<div style="position:absolute;z-index:5;left:900px;top:80px;width:300px;height:900px;background:#fa0">thumbnails</div>
<div id="player" style="position:absolute;z-index:0;left:12px;top:54px;width:830px;height:467px;overflow:hidden;border-radius:12px">
<video class="html5-main-video" src="/${v}" preload="auto" muted style="position:absolute;left:0;top:0;width:100%;height:100%"></video></div>
<script>const p=document.getElementById('player');let k=0;
const t0=Date.now();const id=setInterval(()=>{const s=Date.now()-t0;if(s>1500){p.style.left='4px';p.style.top='42px';p.style.width='873px';p.style.height='491px'}
if(s>2600){p.style.top='66px'} if(s>6000)clearInterval(id)},50)</script>`;
const server = http.createServer((q, r) => {
  const u = new URL(q.url, 'http://x');
  if (!u.pathname.endsWith('.mp4')) { r.setHeader('content-type', 'text/html'); r.end(page(u.pathname.slice(1) + '.mp4')); return; }
  const f = path.join(tmp, path.basename(u.pathname));
  if (!fs.existsSync(f)) { r.statusCode = 404; r.end(); return; }
  const size = fs.statSync(f).size;
  const m = /bytes=(\d+)-(\d*)/.exec(q.headers.range || '');
  const a = m ? Number(m[1]) : 0, b = m && m[2] ? Number(m[2]) : size - 1;
  r.writeHead(m ? 206 : 200, { 'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'content-length': b - a + 1, ...(m ? { 'content-range': `bytes ${a}-${b}/${size}` } : {}) });
  fs.createReadStream(f, { start: a, end: b }).on('error', () => r.destroy()).pipe(r);
});
await new Promise((res) => server.listen(0, '127.0.0.1', res));
const port = server.address().port;

/** Decode one captured JPEG: frame number and the four corner colours, at the clip's own scale. */
async function decode(file) {
  const { stdout } = await run('ffmpeg', ['-v', 'error', '-i', file, '-vf', `scale=${W}:${H}`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { encoding: 'buffer', maxBuffer: 1 << 24 });
  const px = (x, y) => [0, 1, 2].map((c) => stdout[(y * W + x) * 3 + c]);
  let n = 0;
  for (let b = 0; b < BITS; b++) if (px(60 + b * 48 + 20, 180)[0] > 140) n |= 1 << b;
  const near = (p, q) => p.every((v, i) => Math.abs(v - q[i]) < 70);
  const corners = near(px(8, 8), [255, 0, 0]) && near(px(W - 9, 8), [0, 255, 0]) && near(px(8, H - 9), [0, 0, 255]) && near(px(W - 9, H - 9), [255, 255, 0]);
  return { n, corners };
}

async function check(video, fps, seconds) {
  const out = path.join(tmp, `out-${video}`);
  await run('node', [TOOL, '--url', `http://127.0.0.1:${port}/${video}`, '--out-dir', out, '--start-sec', '3', '--duration-sec', String(seconds), '--chrome', chrome]);
  const m = JSON.parse(fs.readFileSync(path.join(out, 'manifest.json'), 'utf8'));
  const got = await Promise.all(m.frames.map((f) => decode(path.join(out, f.file))));
  const problems = [];
  if (m.fps !== fps) problems.push(`fps ${m.fps}, expected ${fps}`);
  const cut = got.filter((g) => !g.corners).length;
  if (cut) problems.push(`${cut}/${got.length} frames with a corner of the picture cut off`);
  const rep = got.filter((g, i) => i && g.n === got[i - 1].n).length;
  if (rep) problems.push(`${rep} repeated frame(s)`);
  const skip = got.filter((g, i) => i && g.n > got[i - 1].n + 1).length;
  if (skip) problems.push(`${skip} skipped frame(s)`);
  const off = got.filter((g, i) => Math.abs(g.n / fps - m.frames[i].time_s) > 0.6 / fps).length;
  if (off) problems.push(`${off} frame(s) with a wrong time`);
  if (Math.abs(got.length - seconds * fps) > 1) problems.push(`${got.length} frames, expected ${seconds * fps}`);
  console.log(`${problems.length ? 'FAIL' : 'ok  '} ${video}: ${got.length} frames @ ${m.fps} fps${problems.length ? ' - ' + problems.join('; ') : ''}`);
  return problems.length === 0;
}

let ok = false;
try {
  ok = (await Promise.all([check('v25', 25, 2), check('v50', 50, 1)])).every(Boolean);
} finally {
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
process.exit(ok ? 0 : 1);
