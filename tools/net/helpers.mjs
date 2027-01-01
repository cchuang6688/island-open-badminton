// Shared helpers for the tools/net tests (Node 22, no dependencies).
import { spawn } from 'node:child_process';
import net from 'node:net';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });
}

/** Starts server.mjs in a child process; resolves with { port, url, wsUrl, stop(), output() }. */
export async function startServer(env = {}, script = 'server.mjs') {
  const port = await freePort();
  const proc = spawn(process.execPath, [path.join(ROOT, script)], {
    env: { ...process.env, PORT: String(port), ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`server did not start:\n${out}`)), 10000);
    const onData = (d) => {
      out += d.toString();
      if (out.includes('listening on')) {
        clearTimeout(timer);
        resolve();
      }
    };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    proc.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`server exited early (${code}):\n${out}`));
    });
  });
  proc.removeAllListeners('exit');
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    wsUrl: `ws://127.0.0.1:${port}/ws`,
    output: () => out,
    stop: () =>
      new Promise((resolve) => {
        if (proc.exitCode !== null) return resolve();
        proc.once('exit', () => resolve());
        proc.kill('SIGTERM');
      }),
  };
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Node built-in WebSocket with a message queue: await next() for the next parsed JSON message. */
export async function jsonClient(url) {
  const ws = new WebSocket(url);
  const queue = [];
  const waiters = [];
  let closeInfo = null;
  const closeWaiters = [];
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    const w = waiters.shift();
    if (w) w.resolve(msg);
    else queue.push(msg);
  });
  ws.addEventListener('close', (ev) => {
    closeInfo = { code: ev.code, reason: ev.reason };
    for (const w of closeWaiters.splice(0)) w(closeInfo);
    for (const w of waiters.splice(0)) w.reject(new Error(`closed ${ev.code}`));
  });
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', () => reject(new Error('ws error')), { once: true });
  });
  return {
    ws,
    send: (obj) => ws.send(typeof obj === 'string' ? obj : JSON.stringify(obj)),
    next: (timeoutMs = 2000) =>
      new Promise((resolve, reject) => {
        if (queue.length) return resolve(queue.shift());
        const timer = setTimeout(() => reject(new Error('timeout waiting for message')), timeoutMs);
        waiters.push({
          resolve: (m) => {
            clearTimeout(timer);
            resolve(m);
          },
          reject: (e) => {
            clearTimeout(timer);
            reject(e);
          },
        });
      }),
    pending: () => queue.length,
    closed: (timeoutMs = 3000) =>
      new Promise((resolve, reject) => {
        if (closeInfo) return resolve(closeInfo);
        const timer = setTimeout(() => reject(new Error('timeout waiting for close')), timeoutMs);
        closeWaiters.push((c) => {
          clearTimeout(timer);
          resolve(c);
        });
      }),
    close: () => ws.close(),
  };
}

/**
 * Raw TCP WebSocket client: lets a test send hand-made frames (fragments, unmasked, oversize) and choose
 * whether to answer ping frames.
 */
export async function rawClient(port, { headers = {}, path: p = '/ws', autoPong = true } = {}) {
  const sock = net.connect(port, '127.0.0.1');
  await new Promise((r, j) => {
    sock.once('connect', r);
    sock.once('error', j);
  });
  const key = crypto.randomBytes(16).toString('base64');
  const extra = Object.entries(headers)
    .map(([k, v]) => `${k}: ${v}\r\n`)
    .join('');
  sock.write(
    `GET ${p} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
      `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n${extra}\r\n`
  );
  let buf = Buffer.alloc(0);
  let handshake = null;
  const frames = [];
  const waiters = [];
  let ended = false;
  const endWaiters = [];
  const push = (f) => {
    if (f.opcode === 0x9 && autoPong) sendFrame(0xa, f.payload);
    const w = waiters.shift();
    if (w) w(f);
    else frames.push(f);
  };
  const parse = () => {
    for (;;) {
      if (buf.length < 2) return;
      const opcode = buf[0] & 0x0f;
      const fin = (buf[0] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        off = 10;
      }
      if (buf.length < off + len) return;
      const payload = buf.subarray(off, off + len);
      buf = buf.subarray(off + len);
      push({ fin, opcode, payload: Buffer.from(payload) });
    }
  };
  const handshakeDone = new Promise((resolve) => {
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      if (!handshake) {
        const i = buf.indexOf('\r\n\r\n');
        if (i < 0) return;
        handshake = buf.subarray(0, i).toString();
        buf = buf.subarray(i + 4);
        resolve(handshake);
      }
      parse();
    });
  });
  sock.on('close', () => {
    ended = true;
    for (const w of endWaiters.splice(0)) w();
  });
  sock.on('error', () => {});
  function sendFrame(opcode, payload, { fin = true, mask = true } = {}) {
    payload = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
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
    header[0] = (fin ? 0x80 : 0) | opcode;
    if (mask) {
      header[1] |= 0x80;
      const m = crypto.randomBytes(4);
      const body = Buffer.from(payload);
      for (let i = 0; i < body.length; i++) body[i] ^= m[i & 3];
      sock.write(Buffer.concat([header, m, body]));
    } else {
      sock.write(Buffer.concat([header, payload]));
    }
  }
  const hs = await Promise.race([handshakeDone, new Promise((r) => sock.once('close', () => r(null)))]);
  return {
    handshake: hs || handshake || '',
    sendFrame,
    sendJson: (o) => sendFrame(0x1, JSON.stringify(o)),
    nextFrame: (timeoutMs = 2000) =>
      new Promise((resolve, reject) => {
        if (frames.length) return resolve(frames.shift());
        const timer = setTimeout(() => reject(new Error('timeout waiting for frame')), timeoutMs);
        waiters.push((f) => {
          clearTimeout(timer);
          resolve(f);
        });
      }),
    /** next data frame parsed as JSON (skips ping/pong) */
    async nextJson(timeoutMs = 2000) {
      for (;;) {
        const f = await this.nextFrame(timeoutMs);
        if (f.opcode === 0x1) return JSON.parse(f.payload.toString());
        if (f.opcode === 0x8) throw new Error(`closed ${f.payload.length >= 2 ? f.payload.readUInt16BE(0) : ''}`);
      }
    },
    ended: (timeoutMs = 3000) =>
      new Promise((resolve, reject) => {
        if (ended) return resolve();
        const timer = setTimeout(() => reject(new Error('socket still open')), timeoutMs);
        endWaiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      }),
    isEnded: () => ended,
    destroy: () => sock.destroy(),
  };
}

/** Descriptive statistics of a numeric array. */
export function stats(xs) {
  const s = [...xs].sort((a, b) => a - b);
  const n = s.length;
  const q = (p) => s[Math.min(n - 1, Math.max(0, Math.round(p * (n - 1))))];
  const mean = s.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(s.reduce((a, b) => a + (b - mean) ** 2, 0) / n);
  return { n, min: s[0], p05: q(0.05), median: q(0.5), p95: q(0.95), max: s[n - 1], mean, sd };
}
