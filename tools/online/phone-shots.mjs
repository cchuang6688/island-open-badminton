#!/usr/bin/env node
// Phone-size screenshots of the title menu and a running match (portrait and landscape), with touch emulation,
// and a check that the 開始比賽 button is the element actually hit at its centre (nothing drawn over it).
//   node tools/online/phone-shots.mjs --url file:///abs/dist/index.html --out /tmp/shots [--sizes 360x780,412x915]
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CDP, launchChrome, openPage, defaultChromeOpts } from './cdp.mjs';

const args = Object.fromEntries(
  process.argv.slice(2).reduce((a, v, i, arr) => (v.startsWith('--') ? [...a, [v.slice(2), arr[i + 1]]] : a), [])
);
const url = args.url;
const out = args.out || '/tmp/phone-shots';
const sizes = String(args.sizes || '360x780,412x915,780x360,915x412').split(',').map((s) => s.split('x').map(Number));
const extra = args.query || '';
if (!url) throw new Error('--url required');
mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const chrome = await launchChrome(defaultChromeOpts(args.chrome));
const cdp = new CDP(chrome.wsUrl);
const report = [];
try {
  await cdp.connect();
  for (const [w, h] of sizes) {
    const page = await openPage(cdp, 'about:blank');
    const s = page.sessionId;
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 2, mobile: true }, s);
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 }, s);
    await cdp.send('Emulation.setEmitTouchEventsForMouse', { enabled: true, configuration: 'mobile' }, s);
    await cdp.send('Page.navigate', { url: url + (extra ? `?${extra}` : '') }, s);
    for (let i = 0; i < 100; i++) {
      if (await page.evaluate('Boolean(window.__island && window.__island.game && document.querySelector("#btn-start-match"))').catch(() => false)) break;
      await sleep(100);
    }
    await sleep(800);
    const shot = async (name) => {
      const r = await cdp.send('Page.captureScreenshot', { format: 'png' }, s);
      const f = join(out, `${name}-${w}x${h}.png`);
      writeFileSync(f, Buffer.from(r.data, 'base64'));
      return f;
    };
    // Scroll the menu so the start button is on screen, then ask what sits on top of its centre
    const hit = await page.evaluate(`(() => {
      const b = document.querySelector('#btn-start-match'); if (!b) return { found: false };
      b.scrollIntoView({ block: 'center' });
      const r = b.getBoundingClientRect(); const x = r.left + r.width / 2, y = r.top + r.height / 2;
      const top = document.elementFromPoint(x, y);
      const lobby = document.querySelector('.online-lobby'); const lr = lobby && lobby.getBoundingClientRect();
      return { found: true, startOnTop: top === b || b.contains(top), topIs: top ? (top.id || top.className || top.tagName) : null,
        lobbyVisible: !!(lobby && lobby.getClientRects().length), lobbyOverlapsStart: !!(lr && lobby.getClientRects().length && !(lr.bottom <= r.top || lr.top >= r.bottom || lr.right <= r.left || lr.left >= r.right) && !lobby.contains(b)) };
    })()`);
    await sleep(300);
    const menuShot = await shot('menu');
    // Scroll to the bottom of the menu as well (where the online panel sits)
    await page.evaluate(`(() => { const sc = [...document.querySelectorAll('*')].filter(e => e.scrollHeight > e.clientHeight + 4 && getComputedStyle(e).overflowY !== 'visible'); sc.forEach(e => e.scrollTop = e.scrollHeight); window.scrollTo(0, 1e6); })()`);
    await sleep(300);
    const menuBottomShot = await shot('menu-bottom');
    // Tap the start button with a real touch event at its centre
    const rect = await page.evaluate(`(() => { const b = document.querySelector('#btn-start-match'); b.scrollIntoView({ block: 'center' }); const r = b.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    await sleep(200);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: rect.x, y: rect.y }] }, s);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }, s);
    await sleep(2500);
    const phase = await page.evaluate('window.__island.game.getPhase ? window.__island.game.getPhase() : null').catch(() => null);
    const matchShot = await shot('match');
    const hud = await page.evaluate(`(() => {
      const vh = innerHeight, vw = innerWidth; const ids = ['hud-scorebug','hud-toolbar','hud-bottom','hud-legend'];
      const o = {}; let covered = 0;
      for (const id of ids) { const e = document.getElementById(id); if (!e || !e.offsetParent) continue; const r = e.getBoundingClientRect();
        const op = getComputedStyle(e).opacity; o[id] = { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height), op };
        if (r.top < vh * 0.5) covered += Math.max(0, Math.min(r.bottom, vh * 0.5) - Math.max(r.top, 0)) * r.width; }
      o.topHalfCoveredPct = Math.round((100 * covered) / (vw * vh * 0.5));
      return o; })()`);
    report.push({ size: `${w}x${h}`, hit, startedPhase: phase, hud, shots: [menuShot, menuBottomShot, matchShot], errors: page.errors.slice(0, 5) });
    await cdp.send('Target.closeTarget', { targetId: page.targetId });
  }
} finally {
  cdp.close();
  chrome.kill?.();
}
console.log(JSON.stringify(report, null, 2));
