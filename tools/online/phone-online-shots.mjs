#!/usr/bin/env node
// Two phone-size touch pages play online through the menu's own panel: the host taps 建立房間, the guest types the
// room code and taps 加入 (real touch events), then both take a screenshot a few seconds into the match.
//   node tools/online/phone-online-shots.mjs --out /tmp/shots [--size 412x915]
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CDP, launchChrome, openPage, defaultChromeOpts } from './cdp.mjs';

const args = Object.fromEntries(
  process.argv.slice(2).reduce((a, v, i, arr) => (v.startsWith('--') ? [...a, [v.slice(2), arr[i + 1]]] : a), [])
);
const out = args.out || '/tmp/phone-online-shots';
const [W, H] = String(args.size || '412x915').split('x').map(Number);
mkdirSync(out, { recursive: true });
const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const port = await new Promise((res) => { const s = createServer().listen(0, () => { const p = s.address().port; s.close(() => res(p)); }); });
const server = spawn(process.execPath, [join(root, 'server.mjs')], { env: { ...process.env, PORT: String(port), WS_QUIET: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
await new Promise((res) => server.stdout.on('data', (d) => /listening/.test(String(d)) && res()));
const base = `http://127.0.0.1:${port}/?stun=none&renderevery=1`;
const chromes = [];
process.on('exit', () => { for (const c of chromes) c.kill(); server.kill(); });

async function phone() {
  const chrome = await launchChrome({ ...defaultChromeOpts(args.chrome), chromeArgs: ['--disable-features=WebRtcHideLocalIpsWithMdns'] });
  chromes.push(chrome);
  const cdp = new CDP(chrome.wsUrl);
  await cdp.connect();
  const p = await openPage(cdp, 'about:blank');
  const s = p.sessionId;
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 2, mobile: true }, s);
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 }, s);
  await cdp.send('Page.navigate', { url: base }, s);
  for (let i = 0; i < 100; i++) { if (await p.evaluate('!!document.querySelector(".online-lobby [data-act=create]")').catch(() => false)) break; await sleep(100); }
  await sleep(500);
  p.tap = async (sel) => {
    const r = await p.evaluate(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); e.scrollIntoView({ block: 'center' }); const b = e.getBoundingClientRect();
      const x = b.left + b.width / 2, y = b.top + b.height / 2; const t = document.elementFromPoint(x, y); return { x, y, onTop: t === e || e.contains(t) }; })()`);
    await sleep(200);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: r.x, y: r.y }] }, s);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }, s);
    return r.onTop;
  };
  p.shot = async (name) => { const r = await cdp.send('Page.captureScreenshot', { format: 'png' }, s); const f = join(out, `${name}-${W}x${H}.png`); writeFileSync(f, Buffer.from(r.data, 'base64')); return f; };
  p.type = async (text) => { await cdp.send('Input.insertText', { text }, s); };
  return p;
}

const res = {};
try {
  const host = await phone();
  const guest = await phone();
  res.createOnTop = await host.tap('.online-lobby [data-act=create]');
  let room = null;
  for (let i = 0; i < 100 && !room; i++) { room = await host.evaluate('window.__onlineRoom || null'); if (!room) await sleep(100); }
  res.room = room;
  res.hostWaitingShot = await host.shot('host-waiting');
  res.inputOnTop = await guest.tap('.online-lobby [data-field=code]');
  await guest.type(room);
  res.joinOnTop = await guest.tap('.online-lobby [data-act=join]');
  let started = false;
  for (let i = 0; i < 200 && !started; i++) { started = await guest.evaluate('!!(window.__online.lobby.guest && window.__online.lobby.guest.isStarted)'); if (!started) await sleep(100); }
  res.started = started;
  await sleep(4000);
  res.hostShot = await host.shot('online-host');
  res.guestShot = await guest.shot('online-guest');
  res.errors = { host: host.errors.slice(0, 5), guest: guest.errors.slice(0, 5) };
} finally {
  console.log(JSON.stringify(res, null, 2));
  process.exit(0);
}
