#!/usr/bin/env node
// Checks the ICE plumbing end to end in two browsers: the page takes its ICE servers from the signalling server's
// /ice, and after a failed connection the lobby shows the right message and a diagnosis line.
//   A: no TURN configured, normal ICE            -> connects (host candidates on this machine)
//   B: no TURN configured, ?relay=1              -> fails, "需要中繼伺服器", diagnosis says 中繼 未設定
//   C: TURN configured (unreachable), ?relay=1   -> fails, "直連和中繼都失敗", diagnosis says 中繼 有
//   node tools/online/ice-diag-test.mjs
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CDP, launchChrome, openPage, defaultChromeOpts } from './cdp.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((res) => { const s = createServer().listen(0, () => { const p = s.address().port; s.close(() => res(p)); }); });

async function scenario(name, env, query) {
  const port = await freePort();
  const server = spawn(process.execPath, [join(root, 'server.mjs')], { env: { ...process.env, PORT: String(port), WS_QUIET: '1', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise((res) => server.stdout.on('data', (d) => /listening/.test(String(d)) && res()));
  const chromes = [];
  const page = async (url) => {
    const chrome = await launchChrome({ ...defaultChromeOpts(), chromeArgs: ['--disable-features=WebRtcHideLocalIpsWithMdns'] });
    chromes.push(chrome);
    const cdp = new CDP(chrome.wsUrl);
    await cdp.connect();
    return openPage(cdp, url);
  };
  const base = `http://127.0.0.1:${port}/?renderevery=0${query}`;
  const out = { name };
  try {
    const host = await page(`${base}&host`);
    let room = null;
    for (let i = 0; i < 100 && !room; i++) { room = await host.evaluate('window.__onlineRoom || null').catch(() => null); if (!room) await sleep(100); }
    const guest = await page(`${base}&join=${room}`);
    const t0 = Date.now();
    for (let i = 0; i < 300; i++) {
      const st = await guest.evaluate(`(() => { const l = window.__online.lobby; return { started: !!(l.guest && l.guest.isStarted), status: l.el.querySelector('[data-field=status]').textContent } })()`);
      if (st.started || /連不上|失敗/.test(st.status)) break;
      await sleep(100);
    }
    await sleep(500);
    for (const [who, p] of [['host', host], ['guest', guest]]) {
      out[who] = await p.evaluate(`(() => { const l = window.__online.lobby; return {
        started: !!(l.guest ? l.guest.isStarted : l.host),
        status: l.el.querySelector('[data-field=status]').textContent,
        diag: l.el.querySelector('[data-field=diag]').textContent,
        turnConfigured: window.__onlineDiag ? window.__onlineDiag.turnConfigured : null } })()`);
    }
    out.seconds = Math.round((Date.now() - t0) / 100) / 10;
  } finally {
    for (const c of chromes) c.kill();
    server.kill();
  }
  return out;
}

const deadPort = await freePort();
const results = [
  await scenario('A no TURN, normal', {}, ''),
  await scenario('B no TURN, relay only', {}, '&relay=1'),
  await scenario('C TURN (unreachable), relay only', { TURN_URLS: `turn:127.0.0.1:${deadPort}?transport=udp`, TURN_USERNAME: 'u', TURN_CREDENTIAL: 'c' }, '&relay=1'),
];
console.log(JSON.stringify(results, null, 2));
process.exit(0);
