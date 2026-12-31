#!/usr/bin/env node
/**
 * Zero-Human / Zero-LLM / Zero-yt-dlp Deterministic YouTube Frame Capturer (Chrome CDP).
 *
 * Opens a YouTube match URL online in local Chrome via Chrome DevTools Protocol (Node 22+ built-in
 * WebSocket, zero npm dependencies), seeks to a target rally window, steps frame-by-frame on the
 * live <video> element, captures the video frames to --out-dir, and writes `manifest.json`
 * for `tools/m6-auto/extract_timing.py --frames-manifest`.
 *
 * The <video> is pinned to a fixed 1280x720 box while capturing and its box is checked around every
 * screenshot, so a late page layout cannot cut off the picture. Frame rate and frame times come from
 * the presented frames' own timestamps; a frame shown twice is saved once. (Pictures repeated inside
 * the stream itself, e.g. 25 fps footage in a 30 fps file, are removed by extract_timing.py.)
 *
 * Never downloads video files and never bypasses CAPTCHAs/bot checks (exits with code 2 if gated).
 *
 * Usage:
 *   node tools/m6-auto/browser_capture.mjs \
 *     --url "https://www.youtube.com/watch?v=o34W2SvMj2s" \
 *     --out-dir /tmp/m6-frames \
 *     --start-sec 600 --duration-sec 10 \
 *     --title "Christo Popov vs Koki Watanabe" --gender M
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

function parseFlags(argv) {
  const f = {
    url: '',
    outDir: '',
    chrome: process.env.CHROME_PATH || '',
    title: '',
    channel: 'BWF TV',
    nearPlayer: 'Near Player',
    farPlayer: 'Far Player',
    gender: 'M',
    startSec: 600,
    durationSec: 10,
    stepFrames: 1,
    headful: false,
    timeoutSec: 90,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--url') f.url = next();
    else if (a === '--out-dir') f.outDir = next();
    else if (a === '--chrome') f.chrome = next();
    else if (a === '--title') f.title = next();
    else if (a === '--channel') f.channel = next();
    else if (a === '--near-player') f.nearPlayer = next();
    else if (a === '--far-player') f.farPlayer = next();
    else if (a === '--gender') f.gender = next();
    else if (a === '--start-sec') f.startSec = Number(next());
    else if (a === '--duration-sec') f.durationSec = Number(next());
    else if (a === '--step-frames') f.stepFrames = Math.max(1, Number(next()));
    else if (a === '--timeout') f.timeoutSec = Number(next());
    else if (a === '--headful') f.headful = true;
    else if (a === '-h' || a === '--help') f.help = true;
  }
  return f;
}

/** Size the <video> is pinned to while capturing (16:9, inside the 1280x800 page) */
const PIN_W = 1280;
const PIN_H = 720;
const STANDARD_FPS = [24000 / 1001, 24, 25, 30000 / 1001, 30, 50, 60000 / 1001, 60];

/** Frame rate from presented-frame timestamps sampled finer than the frame spacing. */
export function nativeFps(mediaTimes) {
  const u = [...new Set(mediaTimes.map((t) => Math.round(t * 1e5) / 1e5))].sort((a, b) => a - b);
  if (u.length < 3) return { fps: 30, measured: false };
  const raw = (u.length - 1) / (u[u.length - 1] - u[0]);
  const best = STANDARD_FPS.reduce((a, b) => (Math.abs(b - raw) < Math.abs(a - raw) ? b : a));
  if (Math.abs(best - raw) / raw > 0.04) return { fps: Number(raw.toFixed(3)), measured: true };
  // 23.976 / 29.97 / 59.94 cannot be told from 24 / 30 / 60 over a few frames; use the round number
  return { fps: Math.round(best), measured: true };
}

function findChrome(explicitPath) {
  if (explicitPath && fs.existsSync(explicitPath)) return explicitPath;
  const candidates = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error('Chrome/Chromium binary not found. Pass --chrome <path> or set CHROME_PATH.');
}

class CDP {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
  }
  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', (e) => reject(new Error(`CDP WS error: ${e.message || e.type}`)), { once: true });
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8'));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject, method } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${method}: ${msg.error.message}`));
        else resolve(msg.result);
      }
    });
  }
  send(method, params = {}, sessionId) {
    const id = this.nextId++;
    const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.ws.send(JSON.stringify(payload));
    });
  }
  close() {
    try { this.ws?.close(); } catch {}
  }
}

async function evalJs(cdp, sid, expression) {
  const res = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sid);
  if (res.exceptionDetails) {
    throw new Error(res.exceptionDetails.text || 'JS eval error');
  }
  return res.result?.value;
}

async function main() {
  const opts = parseFlags(process.argv.slice(2));
  if (opts.help || !opts.url || !opts.outDir) {
    console.error('Usage: node tools/m6-auto/browser_capture.mjs --url <youtube_url> --out-dir <dir> [--start-sec 600] [--duration-sec 10] [--headful]');
    process.exit(opts.help ? 0 : 1);
  }

  const chromeBin = findChrome(opts.chrome);
  const outDir = path.resolve(opts.outDir);
  fs.mkdirSync(outDir, { recursive: true });
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'island-m6-cdp-'));

  const args = [
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--mute-audio',
    '--autoplay-policy=no-user-gesture-required',
    '--window-size=1280,800',
  ];
  if (!opts.headful) args.push('--headless=new');
  if (typeof process.getuid === 'function' && process.getuid() === 0) args.push('--no-sandbox');
  args.push('about:blank');

  const proc = spawn(chromeBin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  let wsUrl = '';
  let stderrBuf = '';
  proc.stderr.on('data', (chunk) => {
    stderrBuf += chunk.toString('utf8');
    const m = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
    if (m) wsUrl = m[1];
  });

  const deadline = Date.now() + opts.timeoutSec * 1000;
  while (!wsUrl && Date.now() < deadline) {
    await sleep(100);
  }
  if (!wsUrl) {
    proc.kill('SIGKILL');
    fs.rmSync(profileDir, { recursive: true, force: true });
    throw new Error('Timed out waiting for Chrome DevTools WebSocket.');
  }

  const cdp = new CDP(wsUrl);
  try {
    await cdp.connect();
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId: sid } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    await cdp.send('Page.enable', {}, sid);
    await cdp.send('Runtime.enable', {}, sid);
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false,
    }, sid);

    const watchUrl = new URL(opts.url);
    if (opts.startSec > 0) watchUrl.searchParams.set('t', `${Math.floor(opts.startSec)}s`);
    console.error(`[browser_capture] Opening ${watchUrl.toString()}`);
    await cdp.send('Page.navigate', { url: watchUrl.toString() }, sid);

    // Wait for main YouTube video to become ready (handle pre-roll skip, abort cleanly on CAPTCHA/bot gate)
    let readyState = null;
    while (Date.now() < deadline) {
      await sleep(800);
      const st = await evalJs(cdp, sid, `(() => {
        const txt = (document.body?.innerText || '').toLowerCase();
        if (txt.includes("confirm you're not a bot") || txt.includes("sign in to confirm") || document.querySelector('iframe[src*="recaptcha"]')) {
          return { blocked: true, reason: 'YouTube bot-verification / sign-in gate' };
        }
        const skipBtn = document.querySelector('.ytp-skip-ad-button, .ytp-ad-skip-button, .ytp-ad-skip-button-modern');
        if (skipBtn && skipBtn.offsetParent !== null) skipBtn.click();
        const isAd = Boolean(document.querySelector('.ad-showing'));
        const v = document.querySelector('video.html5-main-video');
        if (!v) return { ready: false, isAd };
        return {
          ready: !isAd && v.readyState >= 2 && Number.isFinite(v.duration) && v.duration > 30 && v.videoWidth > 0,
          isAd,
          currentTime: v.currentTime,
          duration: v.duration,
          width: v.videoWidth,
          height: v.videoHeight,
          title: document.title.replace(/\\s*-\\s*YouTube$/, '').trim(),
        };
      })()`);
      if (st?.blocked) {
        console.error(`[browser_capture] BLOCKED: ${st.reason}`);
        process.exit(2);
      }
      if (st?.ready) {
        readyState = st;
        break;
      }
    }
    if (!readyState) {
      throw new Error('Timed out waiting for YouTube video to load (possible ad/network/region block).');
    }

    // Pause and pin the <video> to a fixed 16:9 box at the top-left of the page. The watch page keeps
    // re-laying out for a while after load, and a clip rectangle measured once then cuts off part of the
    // picture, so the picture must not depend on the page layout. Everything else is made invisible: a
    // z-index is not enough, the player sits in a layer below the page's header, title and thumbnails.
    await evalJs(cdp, sid, `(() => {
      const v = document.querySelector('video.html5-main-video');
      v.pause();
      v.muted = true;
      const style = document.createElement('style');
      style.textContent = \`
        html { overflow: hidden !important; }
        body, body * { visibility: hidden !important; }
        video.html5-main-video { visibility: visible !important; position: fixed !important; left: 0 !important; top: 0 !important;
          width: ${PIN_W}px !important; height: ${PIN_H}px !important; max-width: none !important; max-height: none !important;
          margin: 0 !important; transform: none !important; border-radius: 0 !important; object-fit: contain !important;
          background: #000 !important; z-index: 2147483647 !important; }\`;
      document.head.appendChild(style);
      window.__m6Rect = () => {
        const r = v.getBoundingClientRect();
        return { x: r.x, y: r.y, width: r.width, height: r.height };
      };
      // true when nothing else is painted over the video (sampled on a grid)
      window.__m6Clear = () => {
        const r = v.getBoundingClientRect();
        for (const fx of [0.05, 0.5, 0.95]) for (const fy of [0.05, 0.5, 0.95]) {
          if (document.elementFromPoint(r.x + fx * r.width, r.y + fy * r.height) !== v) return false;
        }
        return true;
      };
      // Seek, wait until that frame is really presented, and return its own media timestamp
      window.__m6Seek = (t) => new Promise((resolve) => {
        let media = null, seeked = false, done = false;
        const finish = (ok) => { if (!done) { done = true; resolve({ ok, media, currentTime: v.currentTime }); } };
        const check = () => { if (seeked && !v.seeking && v.readyState >= 2 && (media !== null || !v.requestVideoFrameCallback)) requestAnimationFrame(() => requestAnimationFrame(() => finish(true))); };
        if (v.requestVideoFrameCallback) v.requestVideoFrameCallback((now, m) => { media = m.mediaTime; check(); });
        v.addEventListener('seeked', () => {
          seeked = true;
          check();
          // same frame as before: some builds present nothing new, so no frame callback comes
          setTimeout(() => { if (!v.seeking && v.readyState >= 2) finish(true); }, 250);
        }, { once: true });
        v.currentTime = t;
        setTimeout(() => finish(false), 8000);
      });
    })()`);

    // Layout must be settled: the same rectangle five times in a row
    const sameRect = (a, b) => a && b && ['x', 'y', 'width', 'height'].every((k) => Math.abs(a[k] - b[k]) < 0.5);
    const getRect = () => evalJs(cdp, sid, 'window.__m6Rect()');
    let rect = null;
    for (let same = 0; same < 5; ) {
      if (Date.now() > deadline) throw new Error('Video layout did not settle before the timeout.');
      const r = await getRect();
      same = sameRect(r, rect) ? same + 1 : 0;
      rect = r;
      await sleep(120);
    }
    const pinned = Math.abs(rect.width - PIN_W) < 1 && Math.abs(rect.height - PIN_H) < 1 && Math.abs(rect.x) < 1 && Math.abs(rect.y) < 1;
    if (!pinned) console.error(`[browser_capture] Could not pin the player; using its own box ${JSON.stringify(rect)}`);
    if (!(await evalJs(cdp, sid, 'window.__m6Clear()'))) throw new Error('Something on the page covers the video; no frames saved.');

    const targetT = Math.min(opts.startSec, Math.max(0, readyState.duration - opts.durationSec - 2));
    // Native frame spacing from the presented frames' own timestamps (the quality badge only says 50 / 60)
    const probe = [];
    for (let i = 0; i < 16; i++) {
      const r = await evalJs(cdp, sid, `window.__m6Seek(${targetT + i / 100 + 1e-3})`);
      if (r?.media != null) probe.push(r.media);
    }
    const { fps, measured } = nativeFps(probe);
    if (!measured) console.error(`[browser_capture] Native frame rate not measurable here; stepping at ${fps} fps`);
    const stepSec = opts.stepFrames / fps;
    const totalShots = Math.max(2, Math.floor(opts.durationSec / stepSec));
    const manifestFrames = [];
    let lastMedia = null;
    let repeated = 0;
    let retaken = 0;
    // Aim at the middle of each frame: a seek to its exact start may show the frame before it
    const t0 = probe.length ? probe[0] : targetT;

    console.error(`[browser_capture] Capturing ${totalShots} frames @ ${fps} fps (step=${opts.stepFrames}) from t=${t0.toFixed(2)}s`);

    for (let i = 0; i < totalShots; i++) {
      const t = t0 + (i * opts.stepFrames + 0.5) / fps;
      let shot = null;
      let seek = null;
      for (let attempt = 0; attempt < 4 && !shot; attempt++) {
        seek = await evalJs(cdp, sid, `window.__m6Seek(${t})`);
        if (!seek?.ok) { retaken++; continue; } // still buffering: never save a stale picture
        const before = await getRect();
        const s = await cdp.send('Page.captureScreenshot', {
          format: 'jpeg',
          quality: 90,
          clip: { x: before.x, y: before.y, width: before.width, height: before.height, scale: 1 },
        }, sid);
        const after = await getRect();
        // all frames must show the same box: retake when the page moved around the screenshot
        if (sameRect(before, after) && sameRect(before, rect)) shot = s;
        else { retaken++; await sleep(200); }
      }
      if (!shot) throw new Error(`Frame at t=${t.toFixed(3)}s could not be captured cleanly (player moved or video did not load).`);
      if (seek.media != null && lastMedia != null && Math.abs(seek.media - lastMedia) < 1e-3) { repeated++; continue; }
      lastMedia = seek.media;
      const timeS = seek.media != null ? seek.media : t - 0.5 / fps;

      const fileName = `frame_${String(manifestFrames.length).padStart(5, '0')}.jpg`;
      fs.writeFileSync(path.join(outDir, fileName), Buffer.from(shot.data, 'base64'));
      manifestFrames.push({
        frame_idx: Math.round(timeS * fps),
        time_s: Number(timeS.toFixed(4)),
        file: fileName,
      });
    }
    if (repeated || retaken) console.error(`[browser_capture] skipped ${repeated} repeated frame(s), retook ${retaken} shot(s)`);

    const manifest = {
      url: opts.url,
      title: opts.title || readyState.title,
      channel: opts.channel,
      near_player: opts.nearPlayer,
      far_player: opts.farPlayer,
      gender: opts.gender,
      fps,
      capture_version: 2, // 2 = pinned full picture, one entry per presented video frame
      width: Math.round(rect.width),
      height: Math.round(rect.height),
      view: 'broadcast_rear',
      captured_at: new Date().toISOString(),
      frames: manifestFrames,
    };
    const manifestPath = path.join(outDir, 'manifest.json');
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    console.log(JSON.stringify({ ok: true, manifest: manifestPath, frames: manifestFrames.length, fps }));
  } finally {
    cdp.close();
    try { proc.kill('SIGTERM'); } catch {}
    // a Chrome helper process can outlive it and hold this pipe open, and node would wait for it for ever
    proc.stderr.destroy();
    proc.unref();
    await sleep(300);
    try { fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  }
}

const isCli = process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) main().catch((err) => {
  console.error(`[browser_capture] ERROR: ${err.message || err}`);
  process.exit(1);
});
