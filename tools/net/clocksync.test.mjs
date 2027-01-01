// ClockSync over LoopbackTransport (manual clock, deterministic).   node --test tools/net/clocksync.test.mjs
//
// Acceptance (plan): simulated link at 100 ms with 5% loss -> clock error < 10 ms. Tested both as RTT 100 ms
// (50 ms one-way) and as 100 ms one-way, with ±20 ms jitter, 5% loss, host clock offset by +123456 ms.
// After 3 s the |estimated hostNow - true host time| must stay < 10 ms at every frame for the next 30 s.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLoopbackPair, createManualClock } from '../../src/net/LoopbackTransport.ts';
import { ClockSync, ClockSyncResponder } from '../../src/net/ClockSync.ts';
import { stats } from './helpers.mjs';

const HOST_OFFSET = 123456;
const FRAME = 1000 / 60;
const r2 = (x) => Math.round(x * 100) / 100;

/**
 * quantise: 0 = both sides handle messages as soon as they arrive (recommended);
 *           otherwise messages are only handled at the next frame boundary of that side (worst case).
 */
function simulate({ seed, latencyMs, jitterMs = 20, lossPct = 5, upMs = null, downMs = null, quantise = 0, warmupMs = 3000, measureMs = 30000, syncOpts = {}, guestRate = 1 }) {
  const clock = createManualClock(5000);
  // guest clock may run at a slightly different rate from the host clock (crystal drift)
  const guestNow = () => 5000 + (clock.now() - 5000) * guestRate;
  const [guestT, hostT] = createLoopbackPair({ latencyMs, jitterMs, lossPct, seed, scheduler: clock });
  if (upMs !== null) guestT.setConditions({ latencyMs: upMs }, 'send');
  if (downMs !== null) guestT.setConditions({ latencyMs: downMs }, 'recv');
  const hostNowTrue = () => clock.now() + HOST_OFFSET;
  const sync = new ClockSync((m) => guestT.send('unreliable', JSON.stringify(m)), guestNow, syncOpts);
  const responder = new ClockSyncResponder((m) => hostT.send('unreliable', JSON.stringify(m)), hostNowTrue);
  const inboxG = [];
  const inboxH = [];
  guestT.onMessage = (_ch, d) => (quantise ? inboxG.push(d) : sync.onMessage(JSON.parse(d)));
  hostT.onMessage = (_ch, d) => (quantise ? inboxH.push(d) : responder.onMessage(JSON.parse(d)));
  clock.advance(0);
  // host frames have a different phase from guest frames
  let nextHostFrame = clock.now() + FRAME * 0.37;
  const errs = [];
  let prevHostNow = -Infinity;
  let monotonic = true;
  const t0 = clock.now();
  let readyAt = null;
  while (clock.now() - t0 < warmupMs + measureMs) {
    // advance to the next guest frame, running host frames on the way
    const target = clock.now() + FRAME;
    while (nextHostFrame <= target) {
      clock.advance(nextHostFrame - clock.now());
      for (const d of inboxH.splice(0)) responder.onMessage(JSON.parse(d));
      nextHostFrame += FRAME;
    }
    clock.advance(target - clock.now());
    for (const d of inboxG.splice(0)) sync.onMessage(JSON.parse(d));
    sync.tick();
    if (sync.ready && readyAt === null) readyAt = clock.now() - t0;
    const est = sync.hostNow();
    if (sync.ready && est < prevHostNow) monotonic = false;
    prevHostNow = est;
    if (clock.now() - t0 >= warmupMs) errs.push(Math.abs(est - hostNowTrue()));
  }
  return { errs: stats(errs), readyAt, monotonic, sync };
}

function sweep(cond, seeds = 40) {
  const all = [];
  let worst = 0;
  let readyMax = 0;
  let pings = 0;
  let pongs = 0;
  let monotonic = true;
  for (let seed = 1; seed <= seeds; seed++) {
    const r = simulate({ ...cond, seed });
    all.push(r.errs.median);
    worst = Math.max(worst, r.errs.max);
    readyMax = Math.max(readyMax, r.readyAt);
    pings += r.sync.pingsSent;
    pongs += r.sync.pongsReceived;
    monotonic &&= r.monotonic;
    assert.ok(r.sync.ready);
  }
  return {
    seeds,
    maxErrMs: r2(worst),
    medianErrMs: r2(stats(all).median), // median over seeds of the per-run median error
    readyWithinMs: Math.round(readyMax),
    pongsPerPing: r2(pongs / pings),
    monotonic,
  };
}

test('RTT 100 ms (50 ms one-way), ±20 ms jitter, 5% loss: error < 10 ms', (t) => {
  const r = sweep({ latencyMs: 50 });
  t.diagnostic(JSON.stringify(r));
  assert.ok(r.maxErrMs < 10, `max error ${r.maxErrMs}`);
  assert.ok(r.monotonic);
});

test('100 ms one-way (RTT 200 ms), ±20 ms jitter, 5% loss: error < 10 ms', (t) => {
  const r = sweep({ latencyMs: 100 });
  t.diagnostic(JSON.stringify(r));
  assert.ok(r.maxErrMs < 10, `max error ${r.maxErrMs}`);
  assert.ok(r.monotonic);
});

test('messages handled only at 60 Hz frame boundaries on both sides (worst case): still < 10 ms', (t) => {
  const r = sweep({ latencyMs: 50, quantise: 1 });
  t.diagnostic(JSON.stringify(r));
  assert.ok(r.maxErrMs < 10, `max error ${r.maxErrMs}`);
});

test('info: default estimator vs median offset of the lowest-RTT third (RTT 100 ms, ±20 ms, 5%)', (t) => {
  const r = sweep({ latencyMs: 50, syncOpts: { method: 'lowestRtt', windowSize: 16, fastIntervalMs: 250 } });
  t.diagnostic(JSON.stringify({ lowestRttThird_window16_250ms: r }));
});

test('clock drift of 100 ppm (guest clock fast): still < 10 ms', (t) => {
  const r = sweep({ latencyMs: 50, guestRate: 1.0001 }, 20);
  t.diagnostic(JSON.stringify(r));
  assert.ok(r.maxErrMs < 10, `max error ${r.maxErrMs}`);
});

test('info: asymmetric path 40 ms up / 60 ms down gives the expected (down-up)/2 = 10 ms bias', (t) => {
  // No round-trip method can see path asymmetry; this documents the size of that blind spot.
  const r = sweep({ latencyMs: 50, upMs: 40, downMs: 60 }, 5);
  t.diagnostic(JSON.stringify(r));
  assert.ok(r.maxErrMs > 5 && r.maxErrMs < 20);
});

function jumpRun(jumpMs, afterMs) {
  const clock = createManualClock(0);
  const [g, h] = createLoopbackPair({ latencyMs: 50, jitterMs: 20, lossPct: 5, seed: 3, scheduler: clock });
  let hostOff = 1000;
  const sync = new ClockSync((m) => g.send('unreliable', JSON.stringify(m)), () => clock.now());
  const resp = new ClockSyncResponder((m) => h.send('unreliable', JSON.stringify(m)), () => clock.now() + hostOff);
  g.onMessage = (_c, d) => sync.onMessage(JSON.parse(d));
  h.onMessage = (_c, d) => resp.onMessage(JSON.parse(d));
  clock.advance(0);
  const step = () => {
    clock.advance(FRAME);
    sync.tick();
  };
  for (let i = 0; i < 300; i++) step();
  const before = Math.abs(sync.hostNow() - (clock.now() + hostOff));
  hostOff += jumpMs;
  let prev = sync.hostNow();
  let maxJump = 0;
  let convergedAt = null;
  const t0 = clock.now();
  while (clock.now() - t0 < afterMs) {
    step();
    const now = sync.hostNow();
    maxJump = Math.max(maxJump, Math.abs(now - prev - FRAME));
    prev = now;
    const err = Math.abs(now - (clock.now() + hostOff));
    if (err < 10 && convergedAt === null) convergedAt = clock.now() - t0;
    if (err >= 10) convergedAt = null;
  }
  return { before, maxJump, convergedAt, after: Math.abs(sync.hostNow() - (clock.now() + hostOff)) };
}

// A jump smaller than the delay bounds does not contradict the old samples, so it is only fully followed once
// they leave the window (24 samples, ~48 s). The host clock is meant to be continuous; call reset() otherwise.
test('host clock jump of +40 ms is slewed (no jump > 5% of a frame) and converges', (t) => {
  const r = jumpRun(40, 60000);
  t.diagnostic(JSON.stringify(r));
  assert.ok(r.before < 10);
  assert.ok(r.maxJump <= FRAME * 0.05 + 1e-9, `jump ${r.maxJump}`);
  assert.ok(r.convergedAt !== null && r.after < 10);
});

test('host clock jump of -2000 ms re-syncs (snap) within one slow ping interval + ~1.5 s', (t) => {
  const r = jumpRun(-2000, 10000);
  t.diagnostic(JSON.stringify(r));
  assert.ok(r.convergedAt !== null && r.convergedAt < 4000 && r.after < 10);
});

test('ignores foreign, malformed, duplicate and stale messages', () => {
  let now = 0;
  const sent = [];
  const sync = new ClockSync((m) => sent.push(m), () => now);
  sync.tick();
  assert.equal(sync.onMessage({ t: 'state', x: 1 }), false);
  assert.equal(sync.onMessage(null), false);
  assert.equal(sync.onMessage({ t: 'pong', id: 'x' }), true);
  now = 40;
  const p = sent[0];
  assert.equal(sync.onMessage({ t: 'pong', id: p.id, c: p.c, h: 1020 }), true);
  assert.equal(sync.pongsReceived, 1);
  assert.equal(sync.onMessage({ t: 'pong', id: p.id, c: p.c, h: 1020 }), true); // duplicate
  assert.equal(sync.onMessage({ t: 'pong', id: 999, c: 3, h: 5 }), true); // unknown id
  assert.equal(sync.pongsReceived, 1);
  assert.equal(sync.rttMs, 40);
  const resp = new ClockSyncResponder((m) => sent.push(m), () => 77);
  assert.equal(resp.onMessage({ t: 'pong' }), false);
  assert.equal(resp.onMessage({ t: 'ping', id: 5, c: 1 }), true);
  assert.deepEqual(sent.at(-1), { t: 'pong', id: 5, c: 1, h: 77 });
});
