// Standalone signalling server for ISLAND OPEN online play (deploy on its own, e.g. a Render web service).
//   PORT             port to listen on (Render sets it)
//   ALLOWED_ORIGINS  comma-separated page origins allowed to open the WebSocket, e.g.
//                    https://island-open-badminton-15336101658.asia-east1.run.app,localhost
//                    ('localhost' allows http://localhost:* and http://127.0.0.1:* for development; empty = any)
//   CF_TURN_KEY_ID, CF_TURN_KEY_API_TOKEN (or TURN_URLS, TURN_USERNAME, TURN_CREDENTIAL)  TURN relay, see ice.mjs
// Endpoints: GET /healthz (CORS-enabled, used by the page to wake a sleeping free instance),
//            GET /ice (ICE servers for the page: STUN, plus short-lived TURN credentials when configured),
//            WebSocket /ws.
import http from 'node:http';
import { attachSignalling, originAllowed, parseAllowedOrigins, signallingStats } from './signal-core.mjs';
import { handleIceRequest, iceOriginOk } from './ice.mjs';

const PORT = Number(process.env.PORT) || 8787;
const allowedOrigins = parseAllowedOrigins(process.env.ALLOWED_ORIGINS);

const server = http.createServer((req, res) => {
  const urlPath = (req.url || '/').split('?')[0];
  const origin = req.headers.origin;
  const cors = {};
  if (origin && originAllowed(origin, allowedOrigins)) {
    cors['Access-Control-Allow-Origin'] = origin;
    cors['Vary'] = 'Origin';
  }
  if (req.method === 'OPTIONS') {
    res.writeHead(204, { ...cors, 'Access-Control-Allow-Methods': 'GET', 'Access-Control-Max-Age': '600' });
    res.end();
    return;
  }
  if (urlPath === '/healthz') {
    res.writeHead(200, { ...cors, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ ok: true, ...signallingStats() }));
    return;
  }
  if (urlPath === '/ice' && req.method === 'GET') {
    void handleIceRequest(req, res, { cors, originOk: iceOriginOk(req, allowedOrigins) });
    return;
  }
  if (urlPath === '/') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('ISLAND OPEN signalling server. WebSocket endpoint: /ws\n');
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not Found');
});

attachSignalling(server, { allowedOrigins });

server.listen(PORT, '0.0.0.0', () => {
  console.log(
    `ISLAND OPEN signalling listening on http://0.0.0.0:${PORT} (allowed origins: ${allowedOrigins.length ? allowedOrigins.join(', ') : 'any'})`
  );
});
