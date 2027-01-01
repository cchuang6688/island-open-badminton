// ICE server list for the page (GET /ice): STUN always, plus TURN relay credentials when configured.
// TURN lets two players connect when a direct (peer-to-peer) path is impossible, e.g. a phone on mobile data
// behind carrier NAT, or a Wi-Fi router that blocks it. Secrets stay in environment variables on the server;
// the page only ever receives short-lived credentials.
//
// Environment (first match wins):
//   CF_TURN_KEY_ID + CF_TURN_KEY_API_TOKEN   Cloudflare Realtime TURN: short-lived credentials are generated
//                                            with Cloudflare's API (ttl TURN_TTL_S, default 7200 s) and cached
//                                            for a third of their life, so most page loads cost no API call
//   TURN_URLS + TURN_USERNAME + TURN_CREDENTIAL   any other TURN service with fixed credentials
//                                            (comma-separated turn:/turns: URLs)
//   (none)                                   STUN only (direct connections only)
// TURN entries are only handed to pages from ALLOWED_ORIGINS (the same check as the WebSocket) and each IP
// may ask at most ICE_RATE_PER_MIN times a minute, so strangers can't easily use up the relay allowance.

import { originAllowed } from './signal-core.mjs';

export const DEFAULT_STUN = [
  { urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
];

const CF_ENDPOINT = (id) => `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(id)}/credentials/generate-ice-servers`;

let cache = null; // { iceServers, expiresAt }
const hits = new Map(); // ip -> { n, windowStart }

export function iceProvider(env = process.env) {
  if (env.CF_TURN_KEY_ID && env.CF_TURN_KEY_API_TOKEN) return 'cloudflare';
  if (env.TURN_URLS && env.TURN_USERNAME && env.TURN_CREDENTIAL) return 'static';
  return 'none';
}

/** Clears the Cloudflare credential cache (tests). */
export function resetIceCache() {
  cache = null;
  hits.clear();
}

async function cloudflareServers(env, fetchImpl) {
  const now = Date.now();
  if (cache && cache.expiresAt > now) return cache.iceServers;
  const ttl = Math.min(172800, Math.max(600, Number(env.TURN_TTL_S) || 7200));
  const r = await fetchImpl(CF_ENDPOINT(env.CF_TURN_KEY_ID), {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.CF_TURN_KEY_API_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ttl }),
    signal: AbortSignal.timeout(5000),
  });
  if (!r.ok) throw new Error(`cloudflare turn ${r.status}`);
  const body = await r.json();
  let list = Array.isArray(body.iceServers) ? body.iceServers : body.iceServers ? [body.iceServers] : [];
  // Port 53 TURN URLs are often blocked and slow ICE down in some browsers; drop them if present
  list = list
    .map((s) => ({ ...s, urls: (Array.isArray(s.urls) ? s.urls : [s.urls]).filter((u) => !/:53(\?|$)/.test(u)) }))
    .filter((s) => s.urls.length);
  if (!list.some((s) => s.urls.some((u) => /^turns?:/.test(u)))) throw new Error('cloudflare turn: no TURN urls');
  cache = { iceServers: list, expiresAt: now + (ttl * 1000) / 3 };
  return list;
}

/**
 * The ICE server list for one request: { iceServers, turn, provider }. Never throws: on any TURN problem it
 * falls back to STUN only (and says so with turn: false and an error field).
 */
export async function getIceServersFor({ originOk, env = process.env, fetchImpl = fetch } = {}) {
  const provider = iceProvider(env);
  if (provider === 'none') return { iceServers: DEFAULT_STUN, turn: false, provider };
  if (!originOk) return { iceServers: DEFAULT_STUN, turn: false, provider, error: 'origin_not_allowed' };
  try {
    if (provider === 'cloudflare') return { iceServers: await cloudflareServers(env, fetchImpl), turn: true, provider };
    const turn = {
      urls: env.TURN_URLS.split(',').map((u) => u.trim()).filter(Boolean),
      username: env.TURN_USERNAME,
      credential: env.TURN_CREDENTIAL,
    };
    return { iceServers: [...DEFAULT_STUN, turn], turn: true, provider };
  } catch (e) {
    console.warn('[ice]', e?.message || e);
    return { iceServers: DEFAULT_STUN, turn: false, provider, error: 'turn_unavailable' };
  }
}

/**
 * May this request get TURN credentials? With no ALLOWED_ORIGINS, yes. Otherwise the page's Origin must be
 * allowed; a same-origin fetch sends no Origin, so accept Sec-Fetch-Site: same-origin too. (A determined
 * non-browser client can fake both: this only keeps casual reuse off the relay allowance.)
 */
export function iceOriginOk(req, allowedOrigins, originAllowedFn = originAllowed) {
  if (!allowedOrigins || allowedOrigins.length === 0 || allowedOrigins.includes('*')) return true;
  const origin = req.headers.origin;
  if (origin) return originAllowedFn(origin, allowedOrigins);
  return req.headers['sec-fetch-site'] === 'same-origin';
}

function clientIp(req) {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || req.socket.remoteAddress || '?';
}

/**
 * Handles GET /ice. `cors` holds the CORS headers already worked out for this request's Origin (empty when
 * the origin is not allowed); `originOk` says whether TURN may be handed out.
 */
export async function handleIceRequest(req, res, { cors = {}, originOk, env = process.env, fetchImpl } = {}) {
  const limit = Number(env.ICE_RATE_PER_MIN) || 20;
  const ip = clientIp(req);
  const now = Date.now();
  const h = hits.get(ip);
  if (!h || now - h.windowStart > 60000) hits.set(ip, { n: 1, windowStart: now });
  else if (++h.n > limit) {
    res.writeHead(429, { ...cors, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ error: 'rate_limited' }));
    return;
  }
  if (hits.size > 5000) for (const [k, v] of hits) if (now - v.windowStart > 60000) hits.delete(k);
  const out = await getIceServersFor({ originOk, env, ...(fetchImpl ? { fetchImpl } : {}) });
  res.writeHead(200, { ...cors, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(out));
}
