// Minimal Chrome DevTools Protocol helpers for the online-play headless tests (no npm dependencies).
// CDP client and launcher copied from tools/motion/run-headless.mjs.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

class CDP {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = [];
  }

  async connect() {
    if (typeof WebSocket !== 'function') throw new Error('global WebSocket not available: use Node 22 or newer');
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve(), { once: true });
      this.ws.addEventListener('error', (e) => reject(new Error(`CDP websocket error: ${e.message || e.type}`)), { once: true });
    });
    this.ws.addEventListener('message', (ev) => {
      let msg;
      try {
        msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8'));
      } catch {
        return;
      }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject, method } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${method}: ${msg.error.message}`));
        else resolve(msg.result);
      } else if (msg.method) {
        for (const l of this.listeners) l(msg);
      }
    });
    this.ws.addEventListener('close', () => {
      for (const { reject, method } of this.pending.values()) reject(new Error(`${method}: CDP connection closed`));
      this.pending.clear();
    });
  }

  send(method, params = {}, sessionId) {
    const id = this.nextId++;
    const msg = { id, method, params };
    if (sessionId) msg.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.ws.send(JSON.stringify(msg));
    });
  }

  on(fn) {
    this.listeners.push(fn);
  }

  close() {
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
  }
}

async function launchChrome(opts) {
  const userDir = mkdtempSync(join(tmpdir(), 'island-motion-'));
  const args = [
    opts.headful ? null : '--headless=new',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--mute-audio',
    '--autoplay-policy=no-user-gesture-required',
    '--window-size=960,540',
    '--use-angle=swiftshader',
    '--enable-unsafe-swiftshader',
    '--ignore-gpu-blocklist',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--allow-file-access-from-files',
    opts.noSandbox ? '--no-sandbox' : null,
    ...opts.chromeArgs,
    'about:blank',
  ].filter(Boolean);
  const proc = spawn(opts.chrome, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  const removeProfile = () => {
    try {
      rmSync(userDir, { recursive: true, force: true });
    } catch {
      // ignore (Chrome may still hold files for a moment)
    }
  };
  proc.once('exit', removeProfile);
  const cleanup = () => {
    try {
      proc.kill('SIGKILL');
    } catch {
      // ignore
    }
    removeProfile();
  };
  const wsUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Chrome did not report a DevTools URL in 30 s.\n${stderr.slice(-2000)}`)), 30000);
    const onData = (d) => {
      stderr += d.toString();
      const m = stderr.match(/DevTools listening on (ws:\/\/\S+)/);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    };
    proc.stderr.on('data', onData);
    proc.stdout.on('data', onData);
    proc.on('error', (e) => {
      clearTimeout(timer);
      reject(new Error(`cannot start Chrome (${opts.chrome}): ${e.message}`));
    });
    proc.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited (code ${code}) before DevTools was ready.\n${stderr.slice(-2000)}`));
    });
  }).catch((e) => {
    cleanup();
    throw e;
  });
  return { proc, wsUrl, kill: cleanup };
}

function describeException(d) {
  if (!d) return 'unknown exception';
  const ex = d.exception;
  const text = (ex && (ex.description || ex.value)) || d.text || 'exception';
  const where = d.url ? ` @ ${d.url}:${d.lineNumber}:${d.columnNumber}` : '';
  return `${text}${where}`;
}

export { launchChrome, CDP, describeException };

/** Open a page in its own target and return helpers bound to it */
export async function openPage(cdp, url, { seed = 0, onConsole } = {}) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const errors = [];
  let loaded = false;
  cdp.on((msg) => {
    if (msg.sessionId !== sessionId) return;
    const p = msg.params || {};
    if (msg.method === 'Runtime.exceptionThrown') errors.push(describeException(p.exceptionDetails));
    else if (msg.method === 'Runtime.consoleAPICalled') {
      const text = (p.args || []).map((a) => a.value ?? a.description ?? a.type).join(' ');
      if (p.type === 'error' || p.type === 'assert') errors.push(text);
      onConsole?.(p.type, text);
    } else if (msg.method === 'Page.loadEventFired') loaded = true;
  });
  await cdp.send('Runtime.enable', {}, sessionId);
  await cdp.send('Page.enable', {}, sessionId);
  if (seed) {
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => { let a = ${Math.floor(seed) >>> 0} || 1; Math.random = function () {
        a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; })();`,
    }, sessionId);
  }
  const evaluate = async (expression) => {
    const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
    if (r.exceptionDetails) throw new Error(describeException(r.exceptionDetails));
    return r.result ? r.result.value : undefined;
  };
  const nav = await cdp.send('Page.navigate', { url }, sessionId);
  if (nav.errorText) throw new Error(`navigation failed: ${nav.errorText}`);
  for (let i = 0; i < 300 && !loaded; i++) await sleep(100);
  return { evaluate, errors, sessionId, targetId, cdp };
}

export function defaultChromeOpts(chrome) {
  return {
    chrome: chrome || process.env.CHROME_PATH || '/tmp/chromium',
    headful: false,
    noSandbox: typeof process.getuid === 'function' && process.getuid() === 0,
    chromeArgs: ['--disable-features=WebRtcHideLocalIpsWithMdns'],
  };
}
