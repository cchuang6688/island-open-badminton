import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';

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
//
// Matchmaking + WebRTC signalling for online play. RFC 6455 implemented by hand with Node built-ins (no
// dependencies). Rooms live in memory: one host + one guest. Messages are JSON text frames with a `t` field;
// see src/net/SignalClient.ts for the client side and tools/net/README.md for the tests.

const WS_PATH = '/ws';
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const NET_PROTOCOL_VERSION = 1;
const WS_MAX_PAYLOAD = 64 * 1024; // bytes per message (after reassembling fragments)
// Timings can be shortened through the environment so the tests run quickly; production uses the defaults.
const WS_PING_MS = Number(process.env.WS_PING_MS) || 25000; // server ping frame interval; no pong by the next one = dead
const ROOM_IDLE_MS = Number(process.env.WS_ROOM_IDLE_MS) || 10 * 60 * 1000;
const ROOM_SWEEP_MS = Math.min(30000, Math.max(50, Math.floor(ROOM_IDLE_MS / 4)));
const CREATE_LIMIT_PER_MIN = Number(process.env.WS_CREATE_LIMIT) || 20;
const MSG_LIMIT_PER_SEC = 100; // per socket; SDP + a burst of ICE candidates stays far below this
const MAX_ROOMS = 5000;
const ROOM_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I/L
const ROOM_CODE_LEN = 6;

/** @type {Map<string, {code: string, host: any, guest: any, lastActive: number}>} */
const rooms = new Map();
/** @type {Set<any>} */
const wsClients = new Set();
/** @type {Map<string, number[]>} */
const createLog = new Map();
let nextClientId = 1;

function clientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) return xff.split(',')[0].trim();
  return req.socket.remoteAddress || 'unknown';
}

function wsLog(...a) {
  if (process.env.WS_QUIET) return;
  console.log('[ws]', ...a);
}

function encodeFrame(opcode, payload) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = 0x80 | opcode; // FIN + opcode; server frames are never masked
  return Buffer.concat([header, payload]);
}

const utf8Strict = new TextDecoder('utf-8', { fatal: true });

class WsConn {
  constructor(socket, ip) {
    this.id = nextClientId++;
    this.socket = socket;
    this.ip = ip;
    this.buf = Buffer.alloc(0);
    this.fragOpcode = 0; // opcode of the message being reassembled (0 = none)
    this.fragParts = [];
    this.fragLen = 0;
    this.alive = true;
    this.closing = false;
    this.closed = false;
    this.room = null;
    this.role = null;
    this.msgWindowStart = Date.now();
    this.msgCount = 0;
    socket.setNoDelay(true);
    socket.on('data', (d) => this.onData(d));
    socket.on('close', () => this.onSocketClose());
    socket.on('error', () => {
      // 'close' follows
    });
  }

  onData(chunk) {
    if (this.closed) return;
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    for (;;) {
      if (this.closing && this.closed) return;
      const b = this.buf;
      if (b.length < 2) return;
      const fin = (b[0] & 0x80) !== 0;
      const rsv = b[0] & 0x70;
      const opcode = b[0] & 0x0f;
      const masked = (b[1] & 0x80) !== 0;
      let len = b[1] & 0x7f;
      let off = 2;
      if (rsv) return this.fail(1002, 'rsv bits set');
      if (!masked) return this.fail(1002, 'client frame not masked');
      if (len === 126) {
        if (b.length < 4) return;
        len = b.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (b.length < 10) return;
        const big = b.readBigUInt64BE(2);
        if (big > BigInt(WS_MAX_PAYLOAD)) return this.fail(1009, 'message too big');
        len = Number(big);
        off = 10;
      }
      const isControl = (opcode & 0x08) !== 0;
      if (isControl && (len > 125 || !fin)) return this.fail(1002, 'bad control frame');
      if (!isControl && this.fragLen + len > WS_MAX_PAYLOAD) return this.fail(1009, 'message too big');
      if (b.length < off + 4 + len) return; // wait for the rest of the frame
      const mask = b.subarray(off, off + 4);
      const payload = Buffer.from(b.subarray(off + 4, off + 4 + len));
      for (let i = 0; i < len; i++) payload[i] ^= mask[i & 3];
      this.buf = b.subarray(off + 4 + len);
      this.onFrame(fin, opcode, payload);
      if (this.closed) return;
    }
  }

  onFrame(fin, opcode, payload) {
    switch (opcode) {
      case 0x0: // continuation
        if (!this.fragOpcode) return this.fail(1002, 'unexpected continuation');
        this.fragParts.push(payload);
        this.fragLen += payload.length;
        if (fin) {
          const op = this.fragOpcode;
          const all = Buffer.concat(this.fragParts);
          this.fragOpcode = 0;
          this.fragParts = [];
          this.fragLen = 0;
          this.onDataMessage(op, all);
        }
        return;
      case 0x1: // text
      case 0x2: // binary
        if (this.fragOpcode) return this.fail(1002, 'new message inside a fragmented one');
        if (!fin) {
          this.fragOpcode = opcode;
          this.fragParts = [payload];
          this.fragLen = payload.length;
          return;
        }
        this.onDataMessage(opcode, payload);
        return;
      case 0x8: { // close
        let code = 1000;
        if (payload.length >= 2) code = payload.readUInt16BE(0);
        if (!this.closing) {
          this.closing = true;
          const echo = Buffer.alloc(2);
          echo.writeUInt16BE(code === 1005 || code === 1006 || code === 1015 ? 1000 : code, 0);
          this.writeRaw(encodeFrame(0x8, echo));
        }
        this.socket.end();
        this.closed = true;
        return;
      }
      case 0x9: // ping
        this.writeRaw(encodeFrame(0xa, payload));
        return;
      case 0xa: // pong
        this.alive = true;
        return;
      default:
        return this.fail(1002, 'unknown opcode');
    }
  }

  onDataMessage(opcode, payload) {
    if (this.closing) return;
    if (opcode !== 0x1) return this.fail(1003, 'text frames only');
    let text;
    try {
      text = utf8Strict.decode(payload);
    } catch {
      return this.fail(1007, 'invalid utf-8');
    }
    const now = Date.now();
    if (now - this.msgWindowStart >= 1000) {
      this.msgWindowStart = now;
      this.msgCount = 0;
    }
    if (++this.msgCount > MSG_LIMIT_PER_SEC) {
      this.sendJson({ t: 'error', code: 'rate_limited' });
      return this.fail(1008, 'too many messages');
    }
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      msg = null;
    }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg) || typeof msg.t !== 'string') {
      this.sendJson({ t: 'error', code: 'bad_request' });
      return;
    }
    handleSignalMessage(this, msg);
  }

  writeRaw(buf) {
    if (this.closed || this.socket.destroyed) return;
    this.socket.write(buf);
  }

  sendJson(obj) {
    if (this.closing) return;
    this.writeRaw(encodeFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8')));
  }

  ping() {
    if (!this.alive) {
      wsLog(`client ${this.id} did not answer ping, dropping`);
      this.socket.destroy();
      return;
    }
    this.alive = false;
    this.writeRaw(encodeFrame(0x9, Buffer.alloc(0)));
  }

  /** Close with a status code (server-initiated); the socket is destroyed if the client does not answer. */
  fail(code, reason) {
    if (this.closing) return;
    this.closing = true;
    const body = Buffer.alloc(2 + Buffer.byteLength(reason));
    body.writeUInt16BE(code, 0);
    body.write(reason, 2);
    this.writeRaw(encodeFrame(0x8, body.subarray(0, Math.min(body.length, 125))));
    this.buf = Buffer.alloc(0);
    // failing the connection (RFC 6455 section 7.1.7): no need to wait for the client's close frame
    this.socket.end();
    setTimeout(() => this.socket.destroy(), 1000).unref();
  }

  onSocketClose() {
    this.closed = true;
    wsClients.delete(this);
    leaveRoom(this, 'closed');
  }
}

function otherPeer(room, conn) {
  return room.host === conn ? room.guest : room.host;
}

function leaveRoom(conn, why) {
  const room = conn.room;
  if (!room) return;
  conn.room = null;
  const role = conn.role;
  conn.role = null;
  const other = otherPeer(room, conn);
  if (role === 'host') room.host = null;
  else room.guest = null;
  if (other) other.sendJson({ t: 'peer-left' });
  if (role === 'host') {
    // the host owns the room: without it the room is gone; the guest is detached and may create or join another
    if (other) {
      other.room = null;
      other.role = null;
    }
    rooms.delete(room.code);
    wsLog(`room ${room.code} closed (host ${why})`);
  } else {
    room.lastActive = Date.now();
    if (!room.host) rooms.delete(room.code);
    wsLog(`room ${room.code}: guest ${why}`);
  }
}

function newRoomCode() {
  for (let attempt = 0; attempt < 50; attempt++) {
    let code = '';
    for (let i = 0; i < ROOM_CODE_LEN; i++) code += ROOM_ALPHABET[crypto.randomInt(ROOM_ALPHABET.length)];
    if (!rooms.has(code)) return code;
  }
  return null;
}

function allowCreate(ip) {
  const now = Date.now();
  const log = (createLog.get(ip) || []).filter((t) => now - t < 60000);
  if (log.length >= CREATE_LIMIT_PER_MIN) {
    createLog.set(ip, log);
    return false;
  }
  log.push(now);
  createLog.set(ip, log);
  return true;
}

function handleSignalMessage(conn, msg) {
  switch (msg.t) {
    case 'ping':
      conn.sendJson({ t: 'pong' });
      return;
    case 'create': {
      if (msg.v !== NET_PROTOCOL_VERSION) return conn.sendJson({ t: 'error', code: 'version_mismatch', v: NET_PROTOCOL_VERSION });
      if (!allowCreate(conn.ip)) return conn.sendJson({ t: 'error', code: 'rate_limited' });
      if (rooms.size >= MAX_ROOMS) return conn.sendJson({ t: 'error', code: 'server_full' });
      leaveRoom(conn, 'left');
      const code = newRoomCode();
      if (!code) return conn.sendJson({ t: 'error', code: 'server_full' });
      const room = { code, host: conn, guest: null, lastActive: Date.now() };
      rooms.set(code, room);
      conn.room = room;
      conn.role = 'host';
      wsLog(`room ${code} created (${rooms.size} rooms)`);
      conn.sendJson({ t: 'created', room: code });
      return;
    }
    case 'join': {
      if (msg.v !== NET_PROTOCOL_VERSION) return conn.sendJson({ t: 'error', code: 'version_mismatch', v: NET_PROTOCOL_VERSION });
      if (typeof msg.room !== 'string' || msg.room.length > 16) return conn.sendJson({ t: 'error', code: 'bad_request' });
      const code = msg.room.trim().toUpperCase();
      const room = rooms.get(code);
      if (!room || !room.host) return conn.sendJson({ t: 'error', code: 'no_room' });
      if (room.host === conn || room.guest === conn) return conn.sendJson({ t: 'error', code: 'bad_request' });
      if (room.guest) return conn.sendJson({ t: 'error', code: 'room_full' });
      leaveRoom(conn, 'left');
      room.guest = conn;
      room.lastActive = Date.now();
      conn.room = room;
      conn.role = 'guest';
      wsLog(`room ${code} joined`);
      conn.sendJson({ t: 'joined', room: code });
      room.host.sendJson({ t: 'peer-joined' });
      return;
    }
    case 'signal': {
      const room = conn.room;
      const other = room && otherPeer(room, conn);
      if (!other) return conn.sendJson({ t: 'error', code: 'no_peer' });
      if (!('data' in msg)) return conn.sendJson({ t: 'error', code: 'bad_request' });
      room.lastActive = Date.now();
      other.sendJson({ t: 'signal', data: msg.data });
      return;
    }
    case 'leave':
      leaveRoom(conn, 'left');
      conn.sendJson({ t: 'left' });
      return;
    default:
      conn.sendJson({ t: 'error', code: 'bad_request' });
  }
}

server.on('upgrade', (req, socket, head) => {
  const urlPath = (req.url || '/').split('?')[0];
  const reject = (status, text) => {
    socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  };
  if (urlPath !== WS_PATH) return reject(404, 'Not Found');
  const key = req.headers['sec-websocket-key'];
  if (
    req.method !== 'GET' ||
    String(req.headers.upgrade || '').toLowerCase() !== 'websocket' ||
    typeof key !== 'string' ||
    Buffer.from(key, 'base64').length !== 16
  ) {
    return reject(400, 'Bad Request');
  }
  if (req.headers['sec-websocket-version'] !== '13') {
    socket.end('HTTP/1.1 426 Upgrade Required\r\nSec-WebSocket-Version: 13\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    return;
  }
  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );
  const conn = new WsConn(socket, clientIp(req));
  wsClients.add(conn);
  if (head && head.length) conn.onData(head);
});

// keepalive: ping every client; one that did not answer the previous ping is dropped
setInterval(() => {
  for (const c of wsClients) c.ping();
}, WS_PING_MS).unref();

// idle rooms: a room still waiting for (or without) a guest expires after ROOM_IDLE_MS without signalling; a full
// room is kept while both sockets are alive (the pair may need it again for an ICE restart)
setInterval(() => {
  const now = Date.now();
  for (const room of rooms.values()) {
    if (room.host && room.guest) continue;
    if (now - room.lastActive < ROOM_IDLE_MS) continue;
    rooms.delete(room.code);
    for (const c of [room.host, room.guest]) {
      if (!c) continue;
      c.room = null;
      c.role = null;
      c.sendJson({ t: 'room-closed', reason: 'expired' });
    }
    wsLog(`room ${room.code} expired`);
  }
  for (const [ip, log] of createLog) {
    if (!log.length || now - log[log.length - 1] >= 60000) createLog.delete(ip);
  }
}, ROOM_SWEEP_MS).unref();

server.listen(PORT, '0.0.0.0', () => {
  const indexExists = fs.existsSync(path.join(DIST_DIR, 'index.html'));
  console.log(`ISLAND OPEN 3D Badminton listening on http://0.0.0.0:${PORT} (dist/index.html=${indexExists})`);
});
