// Browser self-test for RtcTransport (bundled by tools/net/run-rtc-selftest.mjs into tools/net/dist/).
// Modes (query string of rtc-selftest.html):
//   ?mode=local                      two RtcTransports in this page, signalling wired directly
//   ?mode=e2e&role=host&signal=URL   create a room on the signalling server, window.__room = code
//   ?mode=e2e&role=guest&signal=URL&room=CODE
// Plus getRtcConfig() parameters (stun=none, turn=..., relay=1). Result: window.__rtcResult (JSON-able).
import { RtcTransport, connectRtc, getRtcConfig } from '../../src/net/RtcTransport.ts';
import { SignalClient } from '../../src/net/SignalClient.ts';
import { ClockSync, ClockSyncResponder } from '../../src/net/ClockSync.ts';

const W = window as any;
const q = new URLSearchParams(location.search);
const config = getRtcConfig(q);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (...a: unknown[]) => console.log('[selftest]', ...a);

function stats(xs: number[]) {
  const s = [...xs].sort((a, b) => a - b);
  if (!s.length) return null;
  const at = (p: number) => s[Math.min(s.length - 1, Math.round(p * (s.length - 1)))];
  const r = (x: number) => Math.round(x * 100) / 100;
  return { n: s.length, min: r(s[0]), median: r(at(0.5)), p95: r(at(0.95)), max: r(s[s.length - 1]) };
}

function waitOpen(t: RtcTransport, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    if (t.state === 'open') return resolve();
    const timer = setTimeout(() => reject(new Error('open timeout')), timeoutMs);
    t.onStateChange = (s, r) => {
      if (s === 'open') {
        clearTimeout(timer);
        resolve();
      } else if (s === 'closed') {
        clearTimeout(timer);
        reject(new Error(`closed: ${r}`));
      }
    };
  });
}

/** Sender side of the 1000 + 1000 message test; `receiver` collects. Paced 20 + 20 per 5 ms. */
async function blast(sender: RtcTransport, n: number) {
  for (let i = 0; i < n; i += 20) {
    for (let k = i; k < Math.min(n, i + 20); k++) {
      const pad = k % 100 === 0 ? 'x'.repeat(1000) : '';
      sender.send('reliable', JSON.stringify({ i: k, s: performance.now(), pad }));
      sender.send('unreliable', JSON.stringify({ i: k, s: performance.now(), pad }));
    }
    await sleep(5);
  }
}

/** shift(): sender clock origin minus receiver clock origin (0 in the same page). */
function collector(shift: () => number = () => 0) {
  const got = { reliable: [] as number[], unreliable: [] as number[] };
  const delays = { reliable: [] as number[], unreliable: [] as number[] };
  const onMessage = (ch: 'reliable' | 'unreliable', d: string) => {
    const m = JSON.parse(d);
    if (typeof m.i !== 'number') return false;
    got[ch].push(m.i);
    if (typeof m.s === 'number') delays[ch].push(performance.now() - m.s - shift());
    return true;
  };
  const summary = (n: number) => {
    const inv = (a: number[]) => a.reduce((k, x, j) => k + (j && x < a[j - 1] ? 1 : 0), 0);
    return {
      reliableDelivered: got.reliable.length,
      reliableInOrder: got.reliable.every((x, j) => x === j) && got.reliable.length === n,
      unreliableDelivered: got.unreliable.length,
      unreliableUnique: new Set(got.unreliable).size,
      unreliableOutOfOrder: inv(got.unreliable),
      reliableDelayMs: stats(delays.reliable),
      unreliableDelayMs: stats(delays.unreliable),
    };
  };
  return { onMessage, summary };
}

async function runLocal() {
  const t0 = performance.now();
  let host: RtcTransport;
  let guest: RtcTransport;
  let signals = 0;
  host = new RtcTransport({ role: 'host', config, signal: (d) => (signals++, setTimeout(() => void guest.handleSignal(d), 0)) });
  guest = new RtcTransport({ role: 'guest', config, signal: (d) => (signals++, setTimeout(() => void host.handleSignal(d), 0)) });
  const opened = Promise.all([waitOpen(host, 15000), waitOpen(guest, 15000)]);
  await host.start();
  await opened;
  const openMs = Math.round(performance.now() - t0);
  const N = 1000;
  const c = collector();
  guest.onMessage = (ch, d) => void c.onMessage(ch, d);
  await blast(host, N);
  await sleep(1000);
  await host.refreshStats();
  const hs = host.getStats();
  const gs = guest.getStats();
  // close propagates to the other side
  const closed = new Promise<string>((r) => (guest.onStateChange = (s, why) => s === 'closed' && r(why ?? '')));
  host.close();
  const guestCloseReason = await Promise.race([closed, sleep(5000).then(() => 'no close within 5 s')]);
  return {
    mode: 'local',
    openMs,
    signalsExchanged: signals,
    sent: { reliable: N, unreliable: N },
    ...c.summary(N),
    droppedUnreliableAtSender: host.droppedUnreliable,
    hostStats: hs,
    guestStats: { msgsRecv: gs.msgsRecv, bytesRecv: gs.bytesRecv },
    guestCloseReason,
  };
}

async function runE2e() {
  const role = q.get('role') === 'guest' ? 'guest' : 'host';
  const sc = new SignalClient({ url: q.get('signal') || undefined });
  const t0 = performance.now();
  let room: string;
  if (role === 'host') {
    room = await sc.createRoom();
    W.__room = room;
    log('room', room);
    await sc.waitFor('peer-joined', 30000);
  } else {
    room = await sc.joinRoom(q.get('room') || '');
  }
  const tJoined = performance.now();
  const t = await connectRtc({ signal: sc, role, config, timeoutMs: Number(q.get('timeout')) || 15000 });
  const tOpen = performance.now();
  const N = 500;
  const HOST_OFFSET = 123456;
  const result: any = { mode: 'e2e', role, room, joinMs: Math.round(tJoined - t0), rtcOpenMs: Math.round(tOpen - tJoined) };
  if (role === 'host') {
    // host: answer clock pings, tell the guest its time origin, then send N + N messages
    const hostNow = () => performance.now() + HOST_OFFSET;
    const resp = new ClockSyncResponder((m) => t.send('unreliable', JSON.stringify(m)), hostNow);
    const done = new Promise<any>((resolve) => {
      t.onMessage = (_ch, d) => {
        const m = JSON.parse(d);
        if (resp.onMessage(m)) return;
        if (m.t === 'echo') t.send('reliable', d);
        if (m.t === 'report') resolve(m.report);
      };
    });
    t.send('reliable', JSON.stringify({ t: 'origin', origin: performance.timeOrigin, offset: HOST_OFFSET }));
    await sleep(200);
    await blast(t, N);
    t.send('reliable', JSON.stringify({ t: 'end' }));
    result.guestReport = await Promise.race([done, sleep(20000).then(() => null)]);
    await t.refreshStats();
    result.stats = t.getStats();
  } else {
    let hostOrigin: { origin: number; offset: number } | null = null;
    const c = collector(() => (hostOrigin ? hostOrigin.origin - performance.timeOrigin : 0));
    const sync = new ClockSync((m) => t.send('unreliable', JSON.stringify(m)), () => performance.now());
    const echoes: number[] = [];
    let ended = false;
    t.onMessage = (ch, d) => {
      const m = JSON.parse(d);
      if (sync.onMessage(m)) return;
      if (c.onMessage(ch, d)) return;
      if (m.t === 'origin') hostOrigin = m;
      else if (m.t === 'echo') echoes.push(performance.now() - m.s);
      else if (m.t === 'end') ended = true;
    };
    const iv = setInterval(() => sync.tick(), 16);
    while (!ended) await sleep(20);
    await sleep(500);
    for (let i = 0; i < 20; i++) {
      t.send('reliable', JSON.stringify({ t: 'echo', s: performance.now() }));
      await sleep(50);
    }
    // clock error: true host time = host timeOrigin + host performance.now() + offset (same system clock)
    while (!sync.ready || performance.now() - tOpen < 3000) await sleep(50);
    const errs: number[] = [];
    for (let i = 0; i < 40; i++) {
      const truth = performance.timeOrigin + performance.now() - hostOrigin!.origin + hostOrigin!.offset;
      errs.push(Math.abs(sync.hostNow() - truth));
      await sleep(50);
    }
    clearInterval(iv);
    await t.refreshStats();
    const report = {
      ...c.summary(N),
      sent: { reliable: N, unreliable: N },
      reliableEchoRttMs: stats(echoes),
      clock: { rttMs: sync.rttMs, pongs: sync.pongsReceived, errMs: stats(errs) },
      stats: t.getStats(),
    };
    t.send('reliable', JSON.stringify({ t: 'report', report }));
    Object.assign(result, report);
  }
  await sleep(300);
  t.close();
  sc.close();
  return result;
}

(async () => {
  try {
    W.__rtcResult = q.get('mode') === 'e2e' ? await runE2e() : await runLocal();
  } catch (e: any) {
    W.__rtcResult = { error: String(e?.message ?? e), reason: e?.reason ?? e?.code ?? null, afterMs: Math.round(performance.now()) };
  }
  document.title = 'done';
  log(JSON.stringify(W.__rtcResult));
})();
