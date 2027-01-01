#!/usr/bin/env node
// Builds tools/net/rtc-selftest-entry.ts with esbuild (from the project's node_modules) and runs it in headless
// Chromium through the Chrome DevTools Protocol (Node 22 built-in WebSocket, no other dependencies):
//   1. local: two RtcTransports in one page, signalling wired directly, no STUN
//   2. e2e:   server.mjs on localhost; host and guest in two tabs connect through SignalClient + connectRtc
//
//   node tools/net/run-rtc-selftest.mjs --chrome /path/to/chromium [--only local|e2e|fail] [--json out.json]
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT, startServer, sleep } from './helpers.mjs';

const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : def;
};
const CHROME = opt('--chrome', process.env.CHROME_PATH || '/tmp/chromium');
const ONLY = opt('--only', '');
const JSON_OUT = opt('--json', '');
const HERE = path.join(ROOT, 'tools', 'net');

async function bundle() {
  let esbuild;
  try {
    esbuild = await import('esbuild');
  } catch {
    throw new Error('esbuild not found: link or install the project node_modules (esbuild comes with vite)');
  }
  await esbuild.build({
    entryPoints: [path.join(HERE, 'rtc-selftest-entry.ts')],
    bundle: true,
    format: 'iife',
    target: 'es2022',
    outfile: path.join(HERE, 'dist', 'rtc-selftest.js'),
    logLevel: 'warning',
  });
}

class CDP {
  constructor(url) {
    this.url = url;
    this.id = 1;
    this.pending = new Map();
    this.listeners = [];
  }
  async connect() {
    this.ws = new WebSocket(this.url);
    await new Promise((r, j) => {
      this.ws.addEventListener('open', r, { once: true });
      this.ws.addEventListener('error', () => j(new Error('CDP connect failed')), { once: true });
    });
    this.ws.addEventListener('message', (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) {
        const p = this.pending.get(m.id);
        this.pending.delete(m.id);
        m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result);
      } else if (m.method) for (const l of this.listeners) l(m);
    });
  }
  send(method, params = {}, sessionId) {
    const id = this.id++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }
  close() {
    this.ws?.close();
  }
}

async function launch() {
  const profile = mkdtempSync(path.join(tmpdir(), 'rtc-selftest-'));
  const proc = spawn(
    CHROME,
    [
      '--headless=new',
      '--no-sandbox',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--allow-file-access-from-files',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      // host candidates as plain IPs (mDNS .local names may not resolve inside a container)
      '--disable-features=WebRtcHideLocalIpsWithMdns',
      'about:blank',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );
  let err = '';
  const wsUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no DevTools URL:\n${err.slice(-2000)}`)), 30000);
    const on = (d) => {
      err += d;
      const m = err.match(/DevTools listening on (ws:\/\/\S+)/);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    };
    proc.stderr.on('data', on);
    proc.stdout.on('data', on);
    proc.on('exit', (c) => reject(new Error(`chromium exited ${c}:\n${err.slice(-2000)}`)));
  });
  const kill = () => {
    try {
      proc.kill('SIGKILL');
    } catch {}
    try {
      rmSync(profile, { recursive: true, force: true });
    } catch {}
  };
  return { wsUrl, kill };
}

async function openPage(cdp, url, consoleTag) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  cdp.listeners.push((m) => {
    if (m.sessionId !== sessionId) return;
    if (m.method === 'Runtime.consoleAPICalled' && process.env.RTC_VERBOSE) {
      console.error(`[${consoleTag}]`, (m.params.args || []).map((a) => a.value ?? a.description).join(' '));
    }
    if (m.method === 'Runtime.exceptionThrown') console.error(`[${consoleTag}] exception`, m.params.exceptionDetails?.exception?.description);
  });
  await cdp.send('Runtime.enable', {}, sessionId);
  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Page.navigate', { url }, sessionId);
  const evaluate = async (expr) => (await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true }, sessionId)).result.value;
  return { evaluate, close: () => cdp.send('Target.closeTarget', { targetId }) };
}

async function poll(page, expr, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const v = await page.evaluate(expr);
    if (v !== undefined && v !== null) return v;
    await sleep(100);
  }
  throw new Error(`timeout waiting for ${expr}`);
}

const pageUrl = (params) => `${pathToFileURL(path.join(HERE, 'rtc-selftest.html')).href}?${new URLSearchParams(params)}`;

async function main() {
  await bundle();
  const chrome = await launch();
  const cdp = new CDP(chrome.wsUrl);
  const out = {};
  let ok = true;
  let srv = null;
  try {
    await cdp.connect();
    if (ONLY === '' || ONLY === 'local') {
      const page = await openPage(cdp, pageUrl({ mode: 'local', stun: 'none' }), 'local');
      out.local = await poll(page, 'window.__rtcResult', 60000);
      await page.close();
      const r = out.local;
      ok &&= !r.error && r.reliableInOrder && r.reliableDelivered === 1000 && r.unreliableDelivered > 900;
    }
    if (ONLY === '' || ONLY === 'e2e') {
      srv = await startServer({ WS_QUIET: '1' });
      const host = await openPage(cdp, pageUrl({ mode: 'e2e', role: 'host', stun: 'none', signal: srv.wsUrl }), 'host');
      const room = await poll(host, 'window.__room || (window.__rtcResult && "ERR")', 20000);
      if (room === 'ERR') throw new Error(`host failed: ${JSON.stringify(await host.evaluate('window.__rtcResult'))}`);
      const guest = await openPage(cdp, pageUrl({ mode: 'e2e', role: 'guest', stun: 'none', signal: srv.wsUrl, room }), 'guest');
      const [h, g] = await Promise.all([poll(host, 'window.__rtcResult', 60000), poll(guest, 'window.__rtcResult', 60000)]);
      out.e2e = { host: h, guest: g };
      await host.close();
      await guest.close();
      ok &&= !h.error && !g.error && g.reliableInOrder && g.reliableDelivered === 500;
    }
    if (ONLY === '' || ONLY === 'fail') {
      // relay-only policy without a TURN server: no candidates, so connectRtc must fail with a clear reason
      srv ??= await startServer({ WS_QUIET: '1' });
      const p = { mode: 'e2e', stun: 'none', relay: '1', timeout: '8000', signal: srv.wsUrl };
      const host = await openPage(cdp, pageUrl({ ...p, role: 'host' }), 'fail-host');
      const room = await poll(host, 'window.__room || (window.__rtcResult && "ERR")', 20000);
      const guest = await openPage(cdp, pageUrl({ ...p, role: 'guest', room }), 'fail-guest');
      const [h, g] = await Promise.all([poll(host, 'window.__rtcResult', 30000), poll(guest, 'window.__rtcResult', 30000)]);
      out.relayWithoutTurn = { host: h, guest: g };
      await host.close();
      await guest.close();
      ok &&= Boolean(h.error && g.error && h.reason && g.reason);
    }
  } finally {
    cdp.close();
    chrome.kill();
    if (srv) await srv.stop();
  }
  const text = JSON.stringify(out, null, 2);
  console.log(text);
  if (JSON_OUT) writeFileSync(JSON_OUT, text);
  console.error(ok ? 'RTC SELFTEST PASS' : 'RTC SELFTEST FAIL');
  process.exit(ok ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
