// LoopbackTransport tests (deterministic, manual clock).   node --test tools/net/loopback.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLoopbackPair, createManualClock, realScheduler } from '../../src/net/LoopbackTransport.ts';
import { stats } from './helpers.mjs';

const r1 = (x) => Math.round(x * 10) / 10;

/** Sends n messages per channel from a to b, one every `everyMs`, and records arrival delays. */
function run({ n = 5000, everyMs = 5, seed = 7, ...cond }) {
  const clock = createManualClock(1000);
  const [a, b] = createLoopbackPair({ ...cond, seed, scheduler: clock });
  const log = [];
  const recv = { reliable: [], unreliable: [] };
  b.onMessage = (ch, data) => {
    const m = JSON.parse(data);
    recv[ch].push({ i: m.i, delay: clock.now() - m.s });
    log.push(`${clock.now().toFixed(3)} ${ch} ${m.i}`);
  };
  clock.advance(0);
  assert.equal(a.state, 'open');
  for (let i = 0; i < n; i++) {
    a.send('reliable', JSON.stringify({ i, s: clock.now() }));
    a.send('unreliable', JSON.stringify({ i, s: clock.now() }));
    clock.advance(everyMs);
  }
  clock.advance(10000);
  return { a, b, recv, log, clock };
}

const inversions = (arr) => {
  let k = 0;
  for (let j = 1; j < arr.length; j++) if (arr[j].i < arr[j - 1].i) k++;
  return k;
};

test('5% loss: unreliable loses about 5%, reliable is complete and in order', (t) => {
  const n = 20000;
  const { a, recv } = run({ n, latencyMs: 50, jitterMs: 20, lossPct: 5 });
  const lostU = n - recv.unreliable.length;
  assert.equal(recv.reliable.length, n, 'reliable must deliver everything');
  assert.deepEqual(
    recv.reliable.map((m) => m.i),
    [...Array(n).keys()],
    'reliable must stay in order'
  );
  assert.equal(lostU, a.counters.unreliableDropped);
  assert.ok(lostU / n > 0.045 && lostU / n < 0.055, `unreliable loss ${lostU / n}`);
  const retx = a.counters.reliableRetransmits / n;
  assert.ok(retx > 0.045 && retx < 0.056, `retransmits ${retx}`);
  const dr = stats(recv.reliable.map((m) => m.delay));
  const du = stats(recv.unreliable.map((m) => m.delay));
  // head-of-line blocking: reliable messages behind a retransmission wait, unreliable ones never do
  assert.ok(dr.p95 >= 100, `reliable p95 ${dr.p95}`);
  assert.ok(du.max <= 70 + 1e-9, `unreliable max ${du.max}`);
  t.diagnostic(
    JSON.stringify({
      n,
      unreliableLossPct: r1((lostU / n) * 100),
      reliableRetransmitPct: r1(retx * 100),
      unreliableDelayMs: { median: r1(du.median), p95: r1(du.p95), max: r1(du.max) },
      reliableDelayMs: { median: r1(dr.median), p95: r1(dr.p95), max: r1(dr.max) },
      unreliableOutOfOrder: inversions(recv.unreliable),
    })
  );
});

test('latency / jitter distribution matches the settings (uniform ±jitter)', (t) => {
  const n = 20000;
  const { recv } = run({ n, latencyMs: 50, jitterMs: 20, lossPct: 0 });
  const du = stats(recv.unreliable.map((m) => m.delay));
  assert.equal(recv.unreliable.length, n);
  assert.ok(du.min >= 30 && du.max <= 70, `range ${du.min}..${du.max}`);
  assert.ok(Math.abs(du.mean - 50) < 0.5, `mean ${du.mean}`);
  const sdExpected = 20 / Math.sqrt(3); // uniform on [-20, 20]
  assert.ok(Math.abs(du.sd - sdExpected) < 0.5, `sd ${du.sd} vs ${sdExpected}`);
  // 5 ms spacing with ±20 ms jitter must reorder some unreliable messages
  const inv = inversions(recv.unreliable);
  assert.ok(inv > 0);
  // reliable: no loss, so delay = max(own delay, previous delivery): never earlier than sent order allows
  assert.equal(inversions(recv.reliable), 0);
  const { recv: fifo } = run({ n: 2000, latencyMs: 50, jitterMs: 20, lossPct: 0, reorder: false });
  assert.equal(inversions(fifo.unreliable), 0, 'reorder:false keeps order');
  t.diagnostic(
    JSON.stringify({
      unreliableDelayMs: { min: r1(du.min), mean: r1(du.mean), sd: r1(du.sd), sdExpected: r1(sdExpected), max: r1(du.max) },
      outOfOrder: inv,
    })
  );
});

test('same seed + manual clock = identical run; another seed differs', () => {
  const opts = { n: 3000, latencyMs: 40, jitterMs: 15, lossPct: 5 };
  const x = run({ ...opts, seed: 42 }).log;
  const y = run({ ...opts, seed: 42 }).log;
  const z = run({ ...opts, seed: 43 }).log;
  assert.deepEqual(x, y);
  assert.notDeepEqual(x, z);
});

test('both directions, setConditions at runtime, stats', () => {
  const clock = createManualClock();
  const [a, b] = createLoopbackPair({ latencyMs: 30, scheduler: clock });
  const gotA = [];
  const gotB = [];
  a.onMessage = (ch, d) => gotA.push([clock.now(), ch, d]);
  b.onMessage = (ch, d) => gotB.push([clock.now(), ch, d]);
  clock.advance(0);
  a.send('reliable', 'x');
  b.send('unreliable', 'y');
  clock.advance(30);
  assert.deepEqual(gotB, [[30, 'reliable', 'x']]);
  assert.deepEqual(gotA, [[30, 'unreliable', 'y']]);
  a.setConditions({ latencyMs: 100 }, 'send');
  assert.equal(a.getStats().rttMs, 130);
  assert.equal(b.getStats().rttMs, 130);
  a.send('unreliable', 'z');
  clock.advance(99);
  assert.equal(gotB.length, 1);
  clock.advance(1);
  assert.equal(gotB.length, 2);
  a.setConditions({ lossPct: 100 });
  b.send('unreliable', 'lost');
  clock.advance(1000);
  assert.equal(gotA.length, 1);
  const s = a.getStats();
  assert.equal(s.path, 'loopback');
  assert.equal(s.msgsSent, 2);
  assert.equal(s.msgsRecv, 1);
  assert.equal(s.bytesSent, 2);
  assert.equal(b.getStats().msgsSent, 2);
});

test('close: both ends closed, peer reason, in-flight messages dropped', () => {
  const clock = createManualClock();
  const [a, b] = createLoopbackPair({ latencyMs: 30, scheduler: clock });
  const states = [];
  a.onStateChange = (s, r) => states.push(['a', s, r]);
  b.onStateChange = (s, r) => states.push(['b', s, r]);
  let got = 0;
  b.onMessage = () => got++;
  clock.advance(0);
  a.send('reliable', 'x');
  a.send('unreliable', 'x');
  a.close('bye');
  clock.advance(100);
  assert.equal(got, 0);
  assert.deepEqual(states, [
    ['a', 'open', undefined],
    ['b', 'open', undefined],
    ['a', 'closed', 'bye'],
    ['b', 'closed', 'peer_closed'],
  ]);
  a.send('reliable', 'ignored'); // no throw
});

test('real timers: 20 ms one-way latency is observed', async (t) => {
  const [a, b] = createLoopbackPair({ latencyMs: 20, scheduler: realScheduler });
  await new Promise((r) => (a.onStateChange = (s) => s === 'open' && r()));
  const delays = [];
  const done = new Promise((r) => {
    b.onMessage = (_ch, d) => {
      delays.push(performance.now() - Number(d));
      if (delays.length === 20) r();
    };
  });
  for (let i = 0; i < 10; i++) {
    a.send('reliable', String(performance.now()));
    a.send('unreliable', String(performance.now()));
    await new Promise((r) => setTimeout(r, 3));
  }
  await done;
  const s = stats(delays);
  assert.ok(s.min >= 19 && s.median < 30, JSON.stringify(s));
  t.diagnostic(`real-timer delay ms: min ${r1(s.min)} median ${r1(s.median)} max ${r1(s.max)}`);
  a.close();
});
