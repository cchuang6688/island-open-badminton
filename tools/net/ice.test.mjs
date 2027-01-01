// GET /ice: STUN always, TURN credentials only when configured and only for allowed pages.
//   node --test tools/net/ice.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { DEFAULT_STUN, getIceServersFor, handleIceRequest, iceOriginOk, resetIceCache } from '../../signal/ice.mjs';
import { startServer } from './helpers.mjs';

const hasTurn = (list) => list.some((s) => [].concat(s.urls).some((u) => /^turns?:/.test(u)));

test('no TURN configured: STUN only', async () => {
  resetIceCache();
  const r = await getIceServersFor({ originOk: true, env: {} });
  assert.equal(r.turn, false);
  assert.equal(r.provider, 'none');
  assert.deepEqual(r.iceServers, DEFAULT_STUN);
});

test('fixed TURN credentials are added for allowed pages only', async () => {
  resetIceCache();
  const env = { TURN_URLS: 'turn:t.example:3478,turns:t.example:5349', TURN_USERNAME: 'u', TURN_CREDENTIAL: 'c' };
  const ok = await getIceServersFor({ originOk: true, env });
  assert.equal(ok.turn, true);
  assert.ok(hasTurn(ok.iceServers));
  const turn = ok.iceServers.find((s) => s.username);
  assert.deepEqual(turn, { urls: ['turn:t.example:3478', 'turns:t.example:5349'], username: 'u', credential: 'c' });
  const no = await getIceServersFor({ originOk: false, env });
  assert.equal(no.turn, false);
  assert.equal(hasTurn(no.iceServers), false);
  assert.equal(no.error, 'origin_not_allowed');
});

test('Cloudflare: short-lived credentials, cached, port 53 dropped, secret only in the request header', async () => {
  resetIceCache();
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return {
      ok: true,
      status: 201,
      json: async () => ({
        iceServers: [
          { urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.cloudflare.com:53'] },
          { urls: ['turn:turn.cloudflare.com:3478?transport=udp', 'turn:turn.cloudflare.com:53?transport=udp', 'turns:turn.cloudflare.com:443?transport=tcp'], username: 'tmpuser', credential: 'tmppass' },
        ],
      }),
    };
  };
  const env = { CF_TURN_KEY_ID: 'key123', CF_TURN_KEY_API_TOKEN: 'k1secret', TURN_TTL_S: '3600' };
  const a = await getIceServersFor({ originOk: true, env, fetchImpl });
  const b = await getIceServersFor({ originOk: true, env, fetchImpl });
  assert.equal(calls.length, 1, 'second request served from cache');
  assert.equal(a.turn, true);
  assert.equal(a.provider, 'cloudflare');
  assert.deepEqual(a, b);
  assert.match(calls[0].url, /rtc\.live\.cloudflare\.com\/v1\/turn\/keys\/key123\/credentials\/generate-ice-servers$/);
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer k1secret');
  assert.deepEqual(JSON.parse(calls[0].init.body), { ttl: 3600 });
  const urls = a.iceServers.flatMap((s) => s.urls);
  assert.ok(!urls.some((u) => /:53(\?|$)/.test(u)), 'port 53 removed');
  assert.ok(!JSON.stringify(a).includes('k1secret'), 'API token never reaches the page');
});

test('Cloudflare failure falls back to STUN', async () => {
  resetIceCache();
  const env = { CF_TURN_KEY_ID: 'k', CF_TURN_KEY_API_TOKEN: 't' };
  const r = await getIceServersFor({ originOk: true, env, fetchImpl: async () => ({ ok: false, status: 401, json: async () => ({}) }) });
  assert.equal(r.turn, false);
  assert.equal(r.error, 'turn_unavailable');
  assert.deepEqual(r.iceServers, DEFAULT_STUN);
});

test('origin rule: allowed origin, same-origin fetch, others refused', () => {
  const allowed = ['https://game.example.run.app', 'localhost'];
  assert.equal(iceOriginOk({ headers: { origin: 'https://game.example.run.app' } }, allowed), true);
  assert.equal(iceOriginOk({ headers: { origin: 'http://localhost:5173' } }, allowed), true);
  assert.equal(iceOriginOk({ headers: { origin: 'https://evil.example' } }, allowed), false);
  assert.equal(iceOriginOk({ headers: { 'sec-fetch-site': 'same-origin' } }, allowed), true);
  assert.equal(iceOriginOk({ headers: {} }, allowed), false);
  assert.equal(iceOriginOk({ headers: {} }, []), true);
});

test('handleIceRequest rate-limits per IP', async () => {
  resetIceCache();
  const srv = http.createServer((req, res) => void handleIceRequest(req, res, { originOk: true, env: { ICE_RATE_PER_MIN: '3' } }));
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const codes = [];
  for (let i = 0; i < 5; i++) codes.push((await fetch(`http://127.0.0.1:${port}/ice`)).status);
  srv.close();
  assert.deepEqual(codes, [200, 200, 200, 429, 429]);
});

test('standalone server and game server serve /ice with CORS for allowed pages', async () => {
  const env = { ALLOWED_ORIGINS: 'https://game.example.run.app', WS_QUIET: '1', TURN_URLS: 'turn:t.example:3478', TURN_USERNAME: 'u', TURN_CREDENTIAL: 'c' };
  for (const script of ['signal/server.mjs', 'server.mjs']) {
    const srv = await startServer(env, script);
    try {
      const good = await fetch(`http://127.0.0.1:${srv.port}/ice`, { headers: { Origin: 'https://game.example.run.app' } });
      const gj = await good.json();
      assert.equal(good.status, 200, script);
      assert.equal(gj.turn, true, script);
      if (script === 'signal/server.mjs') assert.equal(good.headers.get('access-control-allow-origin'), 'https://game.example.run.app');
      const bad = await (await fetch(`http://127.0.0.1:${srv.port}/ice`, { headers: { Origin: 'https://evil.example' } })).json();
      assert.equal(bad.turn, false, script);
    } finally {
      await srv.stop();
    }
  }
});
