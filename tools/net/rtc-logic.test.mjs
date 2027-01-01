// RtcTransport / connectRtc logic with a fake RTCPeerConnection (Node has no WebRTC; the real thing is
// covered by run-rtc-selftest.mjs in headless Chromium).   node --test tools/net/rtc-logic.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RtcTransport, getIceServers, getRtcConfig, connectRtc, DEFAULT_ICE_SERVERS, RtcConnectError } from '../../src/net/RtcTransport.ts';

class FakeChannel {
  constructor(label, opts) {
    this.label = label;
    this.opts = opts;
    this.readyState = 'connecting';
    this.bufferedAmount = 0;
    this.sent = [];
  }
  send(d) {
    this.sent.push(d);
  }
  close() {
    this.readyState = 'closed';
  }
  _open() {
    this.readyState = 'open';
    this.onopen?.();
  }
}

class FakePC {
  constructor(config) {
    this.config = config;
    this.channels = [];
    this.added = [];
    this.remote = null;
    this.connectionState = 'new';
    FakePC.last = this;
  }
  createDataChannel(label, opts) {
    const c = new FakeChannel(label, opts);
    this.channels.push(c);
    return c;
  }
  async createOffer() {
    return { type: 'offer', sdp: 'OFFER' };
  }
  async createAnswer() {
    return { type: 'answer', sdp: 'ANSWER' };
  }
  async setLocalDescription(d) {
    this.localDescription = d;
  }
  async setRemoteDescription(d) {
    this.remote = d;
  }
  async addIceCandidate(c) {
    if (!this.remote) throw new Error('no remote description');
    this.added.push(c ?? null);
  }
  async getStats() {
    return new Map([
      ['T', { type: 'transport', selectedCandidatePairId: 'P' }],
      ['P', { type: 'candidate-pair', localCandidateId: 'L', remoteCandidateId: 'R', currentRoundTripTime: 0.042 }],
      ['L', { type: 'local-candidate', candidateType: 'srflx' }],
      ['R', { type: 'remote-candidate', candidateType: 'relay' }],
    ]);
  }
  close() {
    this.connectionState = 'closed';
  }
  _state(s) {
    this.connectionState = s;
    this.onconnectionstatechange?.();
  }
}

const tick = () => new Promise((r) => setTimeout(r, 0));

test('ICE config from URL parameters', () => {
  assert.deepEqual(getIceServers(new URLSearchParams('')), DEFAULT_ICE_SERVERS);
  assert.ok(DEFAULT_ICE_SERVERS[0].urls.includes('stun:stun.l.google.com:19302'));
  assert.deepEqual(getIceServers(new URLSearchParams('stun=none')), []);
  assert.deepEqual(getIceServers(new URLSearchParams('stun=none&turn=turn:t.example:3478&turnuser=u&turncred=p')), [
    { urls: ['turn:t.example:3478'], username: 'u', credential: 'p' },
  ]);
  assert.equal(getRtcConfig(new URLSearchParams('relay=1')).iceTransportPolicy, 'relay');
  assert.equal(getRtcConfig(new URLSearchParams('')).iceTransportPolicy, 'all');
});

test('host: channels, offer, early candidates queued until the answer, open, stats, drop when buffered', async () => {
  const sig = [];
  const t = new RtcTransport({ role: 'host', signal: (d) => sig.push(d), PeerConnection: FakePC, maxUnreliableBuffered: 100 });
  const pc = FakePC.last;
  await t.start();
  assert.deepEqual(
    pc.channels.map((c) => [c.label, c.opts]),
    [
      ['rel', { ordered: true }],
      ['unrel', { ordered: false, maxRetransmits: 0 }],
    ]
  );
  assert.deepEqual(sig, [{ kind: 'offer', sdp: 'OFFER' }]);
  await t.handleSignal({ kind: 'candidate', candidate: { candidate: 'c1' } }); // before the answer: queued
  assert.equal(pc.added.length, 0);
  await t.handleSignal({ kind: 'answer', sdp: 'ANSWER' });
  assert.deepEqual(pc.added, [{ candidate: 'c1' }]);
  await t.handleSignal({ kind: 'candidate', candidate: null });
  assert.deepEqual(pc.added.at(-1), null);
  const states = [];
  t.onStateChange = (s, r) => states.push([s, r]);
  pc.channels[0]._open();
  assert.equal(t.state, 'connecting', 'needs both channels');
  pc.channels[1]._open();
  assert.equal(t.state, 'open');
  await t.refreshStats();
  assert.deepEqual([t.getStats().path, t.getStats().rttMs], ['relay', 42]);
  t.send('reliable', 'héllo');
  t.send('unreliable', 'x');
  pc.channels[1].bufferedAmount = 1000;
  t.send('unreliable', 'dropped');
  assert.equal(t.droppedUnreliable, 1);
  assert.deepEqual(pc.channels[0].sent, ['héllo']);
  assert.deepEqual(pc.channels[1].sent, ['x']);
  assert.equal(t.getStats().bytesSent, 7);
  const got = [];
  t.onMessage = (ch, d) => got.push([ch, d]);
  pc.channels[1].onmessage({ data: 'u' });
  pc.channels[0].onmessage({ data: 'r' });
  assert.deepEqual(got, [['unreliable', 'u'], ['reliable', 'r']]);
  pc._state('failed');
  await new Promise((r) => setTimeout(r, 0)); // the pair states are read (getStats) before the close
  assert.deepEqual(states, [['open', undefined], ['closed', 'ice_failed']]);
  assert.equal(t.closeReason, 'ice_failed');
});

test('guest: answers the offer; disconnected too long -> ice_disconnected; recovery cancels it', async () => {
  const sig = [];
  const t = new RtcTransport({ role: 'guest', signal: (d) => sig.push(d), PeerConnection: FakePC, disconnectTimeoutMs: 50 });
  const pc = FakePC.last;
  await t.handleSignal({ kind: 'offer', sdp: 'OFFER' });
  assert.deepEqual(sig, [{ kind: 'answer', sdp: 'ANSWER' }]);
  const rel = new FakeChannel('rel');
  const unrel = new FakeChannel('unrel');
  pc.ondatachannel({ channel: rel });
  pc.ondatachannel({ channel: unrel });
  rel._open();
  unrel._open();
  assert.equal(t.state, 'open');
  pc._state('disconnected');
  await new Promise((r) => setTimeout(r, 20));
  pc._state('connected');
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(t.state, 'open');
  pc._state('disconnected');
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(t.closeReason, 'ice_disconnected');
});

/** Minimal stand-in for SignalClient (only what connectRtc uses). */
function fakeSignal() {
  const listeners = { signal: new Set(), 'peer-left': new Set() };
  return {
    sent: [],
    onClose: null,
    sendSignal(d) {
      this.sent.push(d);
    },
    on(type, fn) {
      listeners[type].add(fn);
      return () => listeners[type].delete(fn);
    },
    emit(type, msg) {
      for (const fn of [...listeners[type]]) fn(msg);
    },
    count: (type) => listeners[type].size,
  };
}

test('connectRtc resolves on open, keeps relaying late candidates, releases listeners on close', async () => {
  const s = fakeSignal();
  const p = connectRtc({ signal: s, role: 'host', transportOptions: { PeerConnection: FakePC } });
  await tick();
  const pc = FakePC.last;
  assert.deepEqual(s.sent[0], { kind: 'offer', sdp: 'OFFER' });
  s.emit('signal', { t: 'signal', data: { kind: 'answer', sdp: 'ANSWER' } });
  await tick();
  pc.channels.forEach((c) => c._open());
  const t = await p;
  assert.equal(t.state, 'open');
  assert.equal(s.count('peer-left'), 0, 'peer-left listener released after open');
  s.emit('signal', { t: 'signal', data: { kind: 'candidate', candidate: { candidate: 'late' } } });
  await tick();
  assert.deepEqual(pc.added.at(-1), { candidate: 'late' });
  t.close();
  assert.equal(s.count('signal'), 0, 'signal listener released after close');
});

test('connectRtc rejects with a reason: timeout, peer_left, signal_closed', async () => {
  for (const [reason, act] of [
    ['timeout', () => {}],
    ['peer_left', (s) => s.emit('peer-left', { t: 'peer-left' })],
    ['signal_closed', (s) => s.onClose('code_1006')],
  ]) {
    const s = fakeSignal();
    const p = connectRtc({ signal: s, role: 'guest', timeoutMs: 50, transportOptions: { PeerConnection: FakePC } });
    act(s);
    await assert.rejects(p, (e) => e instanceof RtcConnectError && e.reason === reason);
    assert.equal(FakePC.last.connectionState, 'closed');
    assert.equal(s.count('signal'), 0);
  }
});
