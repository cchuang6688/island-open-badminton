// Standalone signalling server (signal/server.mjs, for Render) and the game server's runtime config.
//   node --test tools/net/signal-standalone.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { startServer } from './helpers.mjs';

/** Raw WebSocket upgrade with a chosen Origin: resolves with the HTTP status line code */
function upgradeStatus(port, origin) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: '/ws',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'),
        ...(origin ? { Origin: origin } : {}),
      },
    });
    req.on('upgrade', (res, socket) => {
      socket.destroy();
      resolve(res.statusCode);
    });
    req.on('response', (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
    req.end();
  });
}

test('standalone: healthz with CORS for allowed origins, WebSocket origin check, rooms work', async () => {
  const srv = await startServer(
    { ALLOWED_ORIGINS: 'https://game.example.run.app,localhost', WS_QUIET: '1' },
    'signal/server.mjs'
  );
  try {
    const ok = await fetch(`${srv.url}/healthz`, { headers: { Origin: 'https://game.example.run.app' } });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('access-control-allow-origin'), 'https://game.example.run.app');
    const body = await ok.json();
    assert.equal(body.ok, true);
    const other = await fetch(`${srv.url}/healthz`, { headers: { Origin: 'https://evil.example' } });
    assert.equal(other.headers.get('access-control-allow-origin'), null);

    assert.equal(await upgradeStatus(srv.port, 'https://game.example.run.app'), 101);
    assert.equal(await upgradeStatus(srv.port, 'http://localhost:5173'), 101);
    assert.equal(await upgradeStatus(srv.port, 'http://127.0.0.1:8080'), 101);
    assert.equal(await upgradeStatus(srv.port, 'https://evil.example'), 403);
    assert.equal(await upgradeStatus(srv.port, null), 101); // non-browser client

    // create + join through the standalone server
    const a = new WebSocket(srv.wsUrl);
    const b = new WebSocket(srv.wsUrl);
    const next = (ws) => new Promise((r) => ws.addEventListener('message', (e) => r(JSON.parse(e.data)), { once: true }));
    await Promise.all([new Promise((r) => a.addEventListener('open', r)), new Promise((r) => b.addEventListener('open', r))]);
    a.send(JSON.stringify({ t: 'create', v: 1 }));
    const created = await next(a);
    assert.equal(created.t, 'created');
    const joinedP = next(b);
    const peerP = next(a);
    b.send(JSON.stringify({ t: 'join', v: 1, room: created.room }));
    assert.equal((await joinedP).t, 'joined');
    assert.equal((await peerP).t, 'peer-joined');
    a.close();
    b.close();
  } finally {
    await srv.stop();
  }
});

test('game server: /island-config.json reports SIGNAL_URL, SIGNAL=off removes /ws', async () => {
  const srv = await startServer({ SIGNAL_URL: 'https://island-open-signal.onrender.com', SIGNAL: 'off' });
  try {
    const r = await fetch(`${srv.url}/island-config.json`);
    assert.deepEqual(await r.json(), { signalUrl: 'https://island-open-signal.onrender.com' });
    const st = await upgradeStatus(srv.port, null).catch(() => 'error');
    assert.notEqual(st, 101);
  } finally {
    await srv.stop();
  }
  const srv2 = await startServer({});
  try {
    const r = await fetch(`${srv2.url}/island-config.json`);
    assert.deepEqual(await r.json(), { signalUrl: null });
    assert.equal(await upgradeStatus(srv2.port, 'https://anything.example'), 101); // no ALLOWED_ORIGINS = any
  } finally {
    await srv2.stop();
  }
});
