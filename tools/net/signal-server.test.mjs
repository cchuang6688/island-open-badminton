// Signalling server tests: starts server.mjs in a child process and talks to it with Node's built-in
// WebSocket, with src/net/SignalClient.ts, and with a raw TCP client for hand-made frames.
//   node --test tools/net/signal-server.test.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, jsonClient, rawClient, sleep } from './helpers.mjs';
import { SignalClient, SignalError, NET_PROTOCOL_VERSION } from '../../src/net/SignalClient.ts';

const V = NET_PROTOCOL_VERSION;
const CODE_RE = /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$/;
let srv;

before(async () => {
  srv = await startServer({ WS_QUIET: '1', WS_PING_MS: '300', WS_ROOM_IDLE_MS: '600', WS_CREATE_LIMIT: '8' });
});
after(async () => {
  await srv.stop();
});

// each test that creates rooms uses its own X-Forwarded-For address so the per-IP limit does not interfere
let ipSeq = 1;
const rawFrom = (opts = {}) => rawClient(srv.port, { ...opts, headers: { 'X-Forwarded-For': `10.0.0.${ipSeq++}, 192.168.1.1` } });

test('plain HTTP still works: /healthz and non-/ws upgrades are rejected', async () => {
  const r = await fetch(`${srv.url}/healthz`);
  assert.equal(r.status, 200);
  assert.equal(await r.text(), 'ok');
  const bad = await rawClient(srv.port, { path: '/other' });
  assert.match(bad.handshake, /^HTTP\/1\.1 404/);
  await bad.ended();
});

test('handshake: Sec-WebSocket-Accept matches RFC 6455', async () => {
  const c = await rawFrom();
  assert.match(c.handshake, /^HTTP\/1\.1 101/);
  assert.match(c.handshake, /Sec-WebSocket-Accept: [A-Za-z0-9+/=]{28}/);
  c.destroy();
});

test('create / join / relay / leave with the built-in WebSocket', async () => {
  const host = await jsonClient(srv.wsUrl);
  const guest = await jsonClient(srv.wsUrl);
  host.send({ t: 'create', v: V });
  const created = await host.next();
  assert.equal(created.t, 'created');
  assert.match(created.room, CODE_RE);
  guest.send({ t: 'join', v: V, room: created.room.toLowerCase() });
  assert.deepEqual(await guest.next(), { t: 'joined', room: created.room });
  assert.deepEqual(await host.next(), { t: 'peer-joined' });
  // relay both ways, verbatim, including a >125-byte and a ~60 KB payload
  const offer = { kind: 'offer', sdp: 'v=0\r\n' + 'a=x'.repeat(100), nested: [1, { a: null }] };
  host.send({ t: 'signal', data: offer });
  assert.deepEqual(await guest.next(), { t: 'signal', data: offer });
  const big = 'é'.repeat(30000); // 60000 bytes of UTF-8
  guest.send({ t: 'signal', data: { big } });
  assert.deepEqual(await host.next(), { t: 'signal', data: { big } });
  // keepalive message
  guest.send({ t: 'ping' });
  assert.deepEqual(await guest.next(), { t: 'pong' });
  // guest leaves: host is told, room stays and can be joined again
  guest.send({ t: 'leave' });
  assert.deepEqual(await guest.next(), { t: 'left' });
  assert.deepEqual(await host.next(), { t: 'peer-left' });
  guest.send({ t: 'join', v: V, room: created.room });
  assert.equal((await guest.next()).t, 'joined');
  assert.equal((await host.next()).t, 'peer-joined');
  // socket close counts as leaving; host close closes the room
  host.close();
  assert.deepEqual(await guest.next(), { t: 'peer-left' });
  guest.send({ t: 'signal', data: 1 });
  assert.deepEqual(await guest.next(), { t: 'error', code: 'no_peer' });
  const late = await jsonClient(srv.wsUrl);
  late.send({ t: 'join', v: V, room: created.room });
  assert.deepEqual(await late.next(), { t: 'error', code: 'no_room' });
  guest.close();
  late.close();
});

test('errors: no_room, room_full, version_mismatch, bad_request', async () => {
  const a = await jsonClient(srv.wsUrl);
  const b = await jsonClient(srv.wsUrl);
  const c = await jsonClient(srv.wsUrl);
  c.send({ t: 'join', v: V, room: 'ZZZZZZ' });
  assert.deepEqual(await c.next(), { t: 'error', code: 'no_room' });
  a.send({ t: 'create', v: V + 1 });
  assert.deepEqual(await a.next(), { t: 'error', code: 'version_mismatch', v: V });
  a.send({ t: 'create', v: V });
  const { room } = await a.next();
  b.send({ t: 'join', v: V, room });
  await b.next();
  await a.next();
  c.send({ t: 'join', v: 0, room });
  assert.deepEqual(await c.next(), { t: 'error', code: 'version_mismatch', v: V });
  c.send({ t: 'join', v: V, room });
  assert.deepEqual(await c.next(), { t: 'error', code: 'room_full' });
  c.send('not json');
  assert.deepEqual(await c.next(), { t: 'error', code: 'bad_request' });
  c.send({ t: 'nope' });
  assert.deepEqual(await c.next(), { t: 'error', code: 'bad_request' });
  c.send({ t: 'join', v: V, room: 42 });
  assert.deepEqual(await c.next(), { t: 'error', code: 'bad_request' });
  for (const x of [a, b, c]) x.close();
});

test('SignalClient: createRoom / joinRoom / signal / peer-left / SignalError codes', async () => {
  const host = new SignalClient({ url: srv.wsUrl });
  const guest = new SignalClient({ url: srv.wsUrl });
  const room = await host.createRoom();
  assert.match(room, CODE_RE);
  assert.equal(host.role, 'host');
  const joined = host.waitFor('peer-joined', 2000);
  // signals sent before the guest subscribes are buffered and delivered to its first 'signal' listener
  assert.equal(await guest.joinRoom(` ${room.toLowerCase()} `), room);
  await joined;
  host.sendSignal({ n: 1 });
  host.sendSignal({ n: 2 });
  await sleep(100);
  const got = [];
  guest.on('signal', (m) => got.push(m.data.n));
  host.sendSignal({ n: 3 });
  await sleep(100);
  assert.deepEqual(got, [1, 2, 3]);
  const third = new SignalClient({ url: srv.wsUrl });
  await assert.rejects(third.joinRoom(room), (e) => e instanceof SignalError && e.code === 'room_full');
  await assert.rejects(third.joinRoom('AAAAAA'), (e) => e instanceof SignalError && e.code === 'no_room');
  const left = host.waitFor('peer-left', 2000);
  guest.close();
  await left;
  assert.equal(guest.state, 'closed');
  host.close();
  third.close();
  const dead = new SignalClient({ url: `ws://127.0.0.1:${srv.port}/nope`, requestTimeoutMs: 2000 });
  await assert.rejects(dead.createRoom(), (e) => e instanceof SignalError && e.code === 'closed');
});

test('fragmented text message with an interleaved ping is reassembled', async () => {
  const c = await rawFrom();
  const text = JSON.stringify({ t: 'create', v: V });
  c.sendFrame(0x1, text.slice(0, 5), { fin: false });
  c.sendFrame(0x9, 'hi'); // control frames may sit between fragments
  c.sendFrame(0x0, text.slice(5, 12), { fin: false });
  c.sendFrame(0x0, text.slice(12), { fin: true });
  let pong = await c.nextFrame();
  while (pong.opcode === 0x9) pong = await c.nextFrame(); // skip the server's own keepalive pings
  assert.equal(pong.opcode, 0xa);
  assert.equal(pong.payload.toString(), 'hi');
  const msg = await c.nextJson();
  assert.equal(msg.t, 'created');
  // a 200-byte message uses the 16-bit length form
  c.sendJson({ t: 'ping', pad: 'x'.repeat(200) });
  assert.deepEqual(await c.nextJson(), { t: 'pong' });
  c.destroy();
});

test('protocol errors close the socket: oversize, unmasked, stray continuation, binary, bad UTF-8', async () => {
  const cases = [
    ['oversize 70000 bytes', (c) => c.sendJson({ t: 'signal', data: 'x'.repeat(70000) }), 1009],
    ['oversize via fragments', (c) => {
      c.sendFrame(0x1, 'x'.repeat(40000), { fin: false });
      c.sendFrame(0x0, 'x'.repeat(40000), { fin: true });
    }, 1009],
    ['unmasked', (c) => c.sendFrame(0x1, '{"t":"ping"}', { mask: false }), 1002],
    ['stray continuation', (c) => c.sendFrame(0x0, 'abc'), 1002],
    ['binary', (c) => c.sendFrame(0x2, Buffer.from([1, 2, 3])), 1003],
    ['bad utf-8', (c) => c.sendFrame(0x1, Buffer.from([0x7b, 0xff, 0xfe, 0x7d])), 1007],
  ];
  for (const [name, fn, code] of cases) {
    const c = await rawFrom();
    fn(c);
    const f = await c.nextFrame();
    assert.equal(f.opcode, 0x8, name);
    assert.equal(f.payload.readUInt16BE(0), code, name);
    await c.ended(3000);
  }
});

test('close handshake: the server echoes a client close frame', async () => {
  const c = await rawFrom();
  const body = Buffer.alloc(2);
  body.writeUInt16BE(1000, 0);
  c.sendFrame(0x8, body);
  const f = await c.nextFrame();
  assert.equal(f.opcode, 0x8);
  assert.equal(f.payload.readUInt16BE(0), 1000);
  await c.ended();
});

test('keepalive: sockets that answer ping frames stay, silent ones are dropped', async () => {
  const good = await jsonClient(srv.wsUrl); // Node's WebSocket answers pings by itself
  const silent = await rawFrom({ autoPong: false });
  await sleep(1200); // WS_PING_MS = 300
  assert.equal(silent.isEnded(), true, 'silent socket should be dropped');
  good.send({ t: 'ping' });
  assert.deepEqual(await good.next(), { t: 'pong' });
  good.close();
});

test('per-IP create limit uses the first X-Forwarded-For hop', async () => {
  const headers = { 'X-Forwarded-For': '203.0.113.7, 10.1.1.1' };
  const c = await rawClient(srv.port, { headers });
  const results = [];
  for (let i = 0; i < 10; i++) {
    c.sendJson({ t: 'create', v: V });
    const m = await c.nextJson();
    results.push(m.t === 'created' ? 'ok' : m.code);
  }
  assert.deepEqual(results, [...Array(8).fill('ok'), 'rate_limited', 'rate_limited']); // WS_CREATE_LIMIT = 8
  // same proxy, different client address: not limited
  const d = await rawClient(srv.port, { headers: { 'X-Forwarded-For': '203.0.113.8, 10.1.1.1' } });
  d.sendJson({ t: 'create', v: V });
  assert.equal((await d.nextJson()).t, 'created');
  c.destroy();
  d.destroy();
});

test('a room without a guest expires after the idle time', async () => {
  const host = await rawFrom();
  host.sendJson({ t: 'create', v: V });
  const { room } = await host.nextJson();
  const msg = await host.nextJson(3000); // WS_ROOM_IDLE_MS = 600
  assert.deepEqual(msg, { t: 'room-closed', reason: 'expired' });
  const g = await rawFrom();
  g.sendJson({ t: 'join', v: V, room });
  assert.deepEqual(await g.nextJson(), { t: 'error', code: 'no_room' });
  host.destroy();
  g.destroy();
});

test('a full room does not expire while both sockets are alive', async () => {
  const host = await rawFrom();
  const guest = await rawFrom();
  host.sendJson({ t: 'create', v: V });
  const { room } = await host.nextJson();
  guest.sendJson({ t: 'join', v: V, room });
  await guest.nextJson();
  await host.nextJson();
  await sleep(1500);
  host.sendJson({ t: 'signal', data: 'still here' });
  assert.deepEqual(await guest.nextJson(), { t: 'signal', data: 'still here' });
  host.destroy();
  assert.deepEqual(await guest.nextJson(), { t: 'peer-left' });
  guest.destroy();
});
