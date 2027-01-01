import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { attachSignalling, parseAllowedOrigins } from './signal/signal-core.mjs';
import { handleIceRequest, iceOriginOk } from './signal/ice.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = path.join(__dirname, 'dist');
const PORT = Number(process.env.PORT) || 8080;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
};

const server = http.createServer((req, res) => {
  const urlPath = (req.url || '/').split('?')[0];

  if (urlPath === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('ok');
    return;
  }

  // Runtime config for the page: where the online signalling server is (SIGNAL_URL, e.g. on Render);
  // null = same origin /ws
  if (urlPath === '/island-config.json') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(JSON.stringify({ signalUrl: process.env.SIGNAL_URL || null }));
    return;
  }

  // ICE servers for same-origin signalling (the page asks the signalling server it uses; see signal/ice.mjs)
  if (urlPath === '/ice' && req.method === 'GET' && process.env.SIGNAL !== 'off') {
    void handleIceRequest(req, res, { originOk: iceOriginOk(req, parseAllowedOrigins(process.env.ALLOWED_ORIGINS)) });
    return;
  }

  let filePath = path.join(DIST_DIR, urlPath === '/' ? 'index.html' : urlPath);
  // Prevent directory traversal
  if (!filePath.startsWith(DIST_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    filePath = path.join(DIST_DIR, 'index.html');
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';

  fs.readFile(filePath, (err, data) => {
    if (err) {
      console.error(`Failed to read ${filePath}:`, err.message);
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Internal Server Error');
      return;
    }
    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=31536000, immutable',
    });
    res.end(data);
  });
});

// ------------------------------------------------------------------ signalling WebSocket (/ws)
// Same-origin signalling for local play and tests (signal/signal-core.mjs). In production the signalling
// server can run on its own (signal/server.mjs, e.g. on Render): set SIGNAL_URL so the page uses it, and
// SIGNAL=off to switch this endpoint off.
if (process.env.SIGNAL !== 'off') {
  attachSignalling(server, { allowedOrigins: parseAllowedOrigins(process.env.ALLOWED_ORIGINS) });
}

server.listen(PORT, '0.0.0.0', () => {
  const indexExists = fs.existsSync(path.join(DIST_DIR, 'index.html'));
  console.log(`ISLAND OPEN 3D Badminton listening on http://0.0.0.0:${PORT} (dist/index.html=${indexExists})`);
});
