#!/usr/bin/env node
/**
 * Zero-Human / Zero-LLM / Zero-yt-dlp Deterministic YouTube Frame Capturer (Chrome CDP).
 *
 * Opens a YouTube match URL online in local Chrome via Chrome DevTools Protocol (Node 22+ built-in
 * WebSocket, zero npm dependencies), seeks to a target rally window, steps frame-by-frame on the
 * live <video> element, captures cropped video frames to --out-dir, and writes `manifest.json`
 * for `tools/m6-auto/extract_timing.py --frames-manifest`.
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

  const proc = spawn(chromeBin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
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

    // Pause, hide YouTube overlays cleanly, seek to startSec, and determine FPS
    const info = await evalJs(cdp, sid, `(() => {
      const v = document.querySelector('video.html5-main-video');
      v.pause();
      v.muted = true;
      const targetT = Math.min(${opts.startSec}, Math.max(0, v.duration - ${opts.durationSec} - 2));
      v.currentTime = targetT;
      const r = v.getBoundingClientRect();
      // Hide chrome overlays during capture
      const style = document.createElement('style');
      style.textContent = '.ytp-chrome-bottom, .ytp-chrome-top, .ytp-gradient-bottom, .ytp-gradient-top, .ytp-ce-element { opacity: 0 !important; pointer-events: none !important; }';
      document.head.appendChild(style);
      const qLabel = document.querySelector('.ytp-settings-button sup')?.textContent || '';
      const fpsGuess = /60/.test(qLabel) ? 60 : /50/.test(qLabel) ? 50 : 30;
      return {
        targetT,
        fps: fpsGuess,
        rect: { x: Math.max(0, Math.round(r.x)), y: Math.max(0, Math.round(r.y)), width: Math.round(r.width), height: Math.round(r.height) },
        title: document.title.replace(/\\s*-\\s*YouTube$/, '').trim(),
      };
    })()`);

    const fps = info.fps || 30;
    const stepSec = opts.stepFrames / fps;
    const totalShots = Math.max(2, Math.floor(opts.durationSec / stepSec));
    const manifestFrames = [];

    console.error(`[browser_capture] Capturing ${totalShots} frames @ ${fps} fps (step=${opts.stepFrames}) from t=${info.targetT.toFixed(2)}s`);

    for (let i = 0; i < totalShots; i++) {
      const t = info.targetT + i * stepSec;
      const actualT = await evalJs(cdp, sid, `(async () => {
        const v = document.querySelector('video.html5-main-video');
        v.pause();
        await new Promise((resolve) => {
          let done = false;
          const finish = () => { if (!done) { done = true; resolve(); } };
          v.addEventListener('seeked', finish, { once: true });
          v.currentTime = ${t};
          setTimeout(finish, 600);
        });
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        return v.currentTime;
      })()`);

      const shot = await cdp.send('Page.captureScreenshot', {
        format: 'jpeg',
        quality: 85,
        clip: {
          x: info.rect.x,
          y: info.rect.y,
          width: Math.max(320, info.rect.width),
          height: Math.max(180, info.rect.height),
          scale: 1,
        },
      }, sid);

      const fileName = `frame_${String(i).padStart(5, '0')}.jpg`;
      fs.writeFileSync(path.join(outDir, fileName), Buffer.from(shot.data, 'base64'));
      manifestFrames.push({
        frame_idx: Math.round(actualT * fps),
        time_s: Number(actualT.toFixed(4)),
        file: fileName,
      });
    }

    const manifest = {
      url: opts.url,
      title: opts.title || info.title,
      channel: opts.channel,
      near_player: opts.nearPlayer,
      far_player: opts.farPlayer,
      gender: opts.gender,
      fps,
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
    await sleep(300);
    try { fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  }
}

main().catch((err) => {
  console.error(`[browser_capture] ERROR: ${err.message || err}`);
  process.exit(1);
});
