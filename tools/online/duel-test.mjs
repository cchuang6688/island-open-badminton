#!/usr/bin/env node
// Online play Phase 3/4 end-to-end test: two headless Chromium processes play a singles match over the real
// signalling server (server.mjs on localhost) and a real WebRTC connection. Both players are the scripted
// test bot (?bot) going through the human code path; the guest plays from what it sees (delayed world).
//
//   npm run build && node tools/online/duel-test.mjs [--seconds 60] [--netsim 0,0,0] [--mode MS] [--chrome /tmp/chromium]
//
// --netsim latencyMs,jitterMs,lossPct is applied on both sides' sends (RTT = 2 x latency).
// Prints JSON: score agreement, guest presses vs accepted shots, shuttle path error guest vs host, errors.
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { CDP, launchChrome, openPage, defaultChromeOpts } from './cdp.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const args = Object.fromEntries(
  process.argv.slice(2).reduce((a, v, i, arr) => (v.startsWith('--') ? [...a, [v.slice(2), arr[i + 1]]] : a), [])
);
const seconds = Number(args.seconds || 60);
const netsim = args.netsim || '';
const mode = args.mode || 'MS';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function freePort() {
  return new Promise((res) => {
    const s = createServer();
    s.listen(0, () => {
      const p = s.address().port;
      s.close(() => res(p));
    });
  });
}

const port = await freePort();
// --split 1: the game server without signalling + the standalone signal/server.mjs on another port (cross-origin),
// found by the page through /island-config.json (the Cloud Run + Render layout)
let signalProc = null;
let signalUrlEnv = {};
if (args.split) {
  const sport = await freePort();
  signalProc = spawn(process.execPath, [join(root, 'signal', 'server.mjs')], {
    env: { ...process.env, PORT: String(sport), WS_QUIET: '1', ALLOWED_ORIGINS: 'localhost' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise((res) => signalProc.stdout.on('data', (d) => /listening/.test(String(d)) && res()));
  signalUrlEnv = { SIGNAL: 'off', SIGNAL_URL: `http://127.0.0.1:${sport}` };
}
const server = spawn(process.execPath, [join(root, 'server.mjs')], {
  env: { ...process.env, PORT: String(port), WS_QUIET: '1', ...signalUrlEnv },
  stdio: ['ignore', 'pipe', 'pipe'],
});
await new Promise((res) => server.stdout.on('data', (d) => /listening/.test(String(d)) && res()));
const base = `http://127.0.0.1:${port}/`;
const common = `stun=none&botmiss=${args.botmiss ?? 0.12}&renderevery=${args.renderevery ?? 0}${netsim ? `&netsim=${netsim}` : ''}`;

const chromes = [];
const cleanup = () => {
  for (const c of chromes) c.kill();
  server.kill();
  signalProc?.kill();
};
process.on('exit', cleanup);

async function page(url) {
  const chrome = await launchChrome({ ...defaultChromeOpts(args.chrome), chromeArgs: ['--disable-features=WebRtcHideLocalIpsWithMdns', '--window-size=800,450'] });
  chromes.push(chrome);
  const cdp = new CDP(chrome.wsUrl);
  await cdp.connect();
  return openPage(cdp, url);
}

const out = { netsim: netsim || '0,0,0', seconds, mode, split: !!args.split };
try {
  const host = await page(`${base}?host&stats&bot=11&${common}`);
  let room = null;
  for (let i = 0; i < 100 && !room; i++) {
    room = await host.evaluate('window.__onlineRoom || null').catch(() => null);
    if (!room) await sleep(100);
  }
  if (!room) throw new Error('host did not get a room');
  await host.evaluate(`window.__online.game.setDisciplinePreview(${JSON.stringify(mode)})`);
  const t0 = Date.now();
  const guest = await page(`${base}?join=${room}&bot=12${args.botlead ? `&botlead=${args.botlead}` : ''}${args.nocontact ? '&nocontact' : ''}&${common}${args.guestrender ? '&renderevery=1' : ''}`);
  let started = false;
  for (let i = 0; i < 200 && !started; i++) {
    started = await guest.evaluate('!!(window.__online.lobby.guest && window.__online.lobby.guest.isStarted)').catch(() => false);
    if (!started) await sleep(100);
  }
  if (!started) throw new Error('guest never started');
  out.connectMs = Date.now() - t0;

  const scoreOf = `(() => { const s = window.__online.game.getScore(); return [s.nearSets, s.farSets, s.nearPoints, s.farPoints].join('-'); })()`;
  const guestScore = `(() => { const s = window.__online.lobby.guest.score(); return s ? [s.nearSets, s.farSets, s.nearPoints, s.farPoints].join('-') : null; })()`;
  const samples = [];
  const tEnd = Date.now() + seconds * 1000;
  while (Date.now() < tEnd) {
    await sleep(2000);
    const [hs, gs] = await Promise.all([host.evaluate(scoreOf), guest.evaluate(guestScore)]);
    samples.push([hs, gs]);
  }
  // give the guest its interpolation delay + latency to catch up, then compare final scores
  await sleep(1500);
  out.finalHost = await host.evaluate(scoreOf);
  out.finalGuest = await guest.evaluate(guestScore);
  out.scoreMatchesAtEnd = out.finalHost === out.finalGuest;
  out.scoreSamples = samples.length;

  const hostInfo = await host.evaluate(`(() => {
    const L = window.__online.lobby, h = L.host, st = window.__island.stats;
    const far = st ? st.shots.filter((s) => s.team === 'far').length : null;
    const near = st ? st.shots.filter((s) => s.team === 'near').length : null;
    return { counters: h.counters, status: h.status, farShots: far, nearShots: near,
      netHit: window.__online.game.netHitStats,
      rallies: st ? st.rallies.length : null, log: h.shuttleLog };
  })()`);
  const guestInfo = await guest.evaluate(`(() => { const g = window.__online.lobby.guest;
    return { counters: g.counters, clock: g.clockInfo(), status: g.status, log: g.shuttleLog,
      botAttempts: window.__bot ? window.__bot.attempts : null }; })()`);
  out.guestAcceptRate = guestInfo.botAttempts ? hostInfo.farShots / guestInfo.botAttempts : null;
  out.guestBotAttempts = guestInfo.botAttempts;
  out.netHit = hostInfo.netHit;
  out.host = { counters: hostInfo.counters, farShots: hostInfo.farShots, nearShots: hostInfo.nearShots, rallies: hostInfo.rallies, path: hostInfo.status.path };
  out.guest = { counters: guestInfo.counters, clock: guestInfo.clock, path: guestInfo.status.path };

  // Shuttle path error: guest position at render time h vs host position at host time h (interpolated)
  const H = hostInfo.log.filter((e) => e.a);
  const errs = [];
  let j = 0;
  for (const g of guestInfo.log) {
    if (!g.a) continue;
    while (j + 1 < H.length && H[j + 1].h < g.h) j++;
    const a = H[j], b = H[j + 1];
    if (!a || !b || a.h > g.h || b.h - a.h > 40) continue;
    const t = (g.h - a.h) / (b.h - a.h);
    const hx = a.x + (b.x - a.x) * t, hy = a.y + (b.y - a.y) * t, hz = a.z + (b.z - a.z) * t;
    errs.push(Math.hypot(g.x - hx, g.y - hy, g.z - hz));
  }
  errs.sort((x, y) => x - y);
  const q = (p) => (errs.length ? errs[Math.min(errs.length - 1, Math.floor(p * errs.length))] : null);
  out.shuttleErrM = { n: errs.length, median: q(0.5), p95: q(0.95), max: errs.length ? errs[errs.length - 1] : null };
  out.guestView = await guest.evaluate(`(() => { const g = window.__online.game; return { camPos: g.dynamicCam.camera.position.toArray().map((v) => +v.toFixed(2)), side: g.getLocalSide(), cam: g.dynamicCam.sideSign, frame: g.input.frameSign, phase: g.getPhase(), mode: g.onlineMode }; })()`);
  out.errors = { host: host.errors.slice(0, 5), guest: guest.errors.slice(0, 5) };
  if (args.shot) {
    const { data } = await guest.cdp.send('Page.captureScreenshot', { format: 'png' }, guest.sessionId);
    writeFileSync(args.shot, Buffer.from(data, 'base64'));
  }
  // Leaving: the guest goes back to the menu; both sides should end the session and return to the title menu
  await guest.evaluate('window.__online.game.returnToMenu()');
  await sleep(3000);
  out.afterLeave = {
    host: await host.evaluate(`(() => ({ mode: window.__online.game.onlineMode, phase: window.__online.game.getPhase(), session: !!window.__online.lobby.host }))()`),
    guest: await guest.evaluate(`(() => ({ mode: window.__online.game.onlineMode, phase: window.__online.game.getPhase(), session: !!window.__online.lobby.guest }))()`),
  };
  if (args.json) writeFileSync(args.json, JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out, null, 2));
} finally {
  cleanup();
}
process.exit(0);
