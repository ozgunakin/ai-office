// Previews: open dev servers running only on localhost on the Mac (Vite, Next…) from the phone.
// For each preview a small relay opens on the Tailscale address, same port number (not exposed to the internet).
// On first open the relay turns the secret key in the link into a cookie; requests without the key are rejected.
// The relay closes when time runs out, when the dev server stops or when the office shuts down. Tailscale settings are not touched.
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { IS_WIN } from './platform.js';

const run = promisify(execFile);
const HOME = os.homedir();
export const PREVIEW_LIFETIME = 4 * 60 * 60 * 1000;
const active = new Map(); // port -> { port, server, sockets, secret, until, target, name, cwd }

const LOOPBACK = new Set(['127.0.0.1', '[::1]', 'localhost']);
const WILDCARD = new Set(['*', '0.0.0.0', '[::]']);

async function pidCwd(pid) {
  try {
    const { stdout } = await run('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], { timeout: 4000 });
    return (stdout.split('\n').find((l) => l.startsWith('n')) || '').slice(1) || null;
  } catch { return null; }
}

/** Does it answer an HTTP request? (filters out things like databases and debug ports) */
function isHttp(host, port) {
  return new Promise((resolve) => {
    const req = http.request({ host, port, method: 'GET', path: '/', timeout: 900, headers: { host: `localhost:${port}` } }, (res) => { res.destroy(); resolve(true); });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
    req.end();
  });
}

/** Dev servers listening on this Mac (from projects under the home folder, ones that answer HTTP). */
export async function listDevServers(tsIp) {
  if (IS_WIN) return []; // no lsof: dev servers are not auto-detected on Windows yet
  let stdout = '';
  try { ({ stdout } = await run('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-Fpcn'], { timeout: 6000 })); } catch (e) { stdout = e.stdout || ''; }
  const byPort = new Map();
  let pid = 0;
  let cmd = '';
  for (const line of stdout.split('\n')) {
    const v = line.slice(1);
    if (line[0] === 'p') pid = Number(v);
    else if (line[0] === 'c') cmd = v;
    else if (line[0] === 'n' && pid !== process.pid) {
      const m = v.match(/^(.*):(\d+)$/);
      if (!m || Number(m[2]) < 1024) continue;
      const port = Number(m[2]);
      const e = byPort.get(port) || { port, pid, cmd, hosts: new Set() };
      e.hosts.add(m[1]);
      byPort.set(port, e);
    }
  }
  // launchd services (com.ocsbase.*): restart on their own if stopped
  const services = new Set();
  try { const { stdout: l } = await run('launchctl', ['list'], { timeout: 4000 }); for (const x of l.split('\n')) { const p = x.split('\t'); if (/^com\.ocsbase\./.test(p[2] || '') && /^\d+$/.test(p[0])) services.add(+p[0]); } } catch { /* none */ }
  const out = [];
  await Promise.all([...byPort.values()].map(async (e) => {
    const hosts = [...e.hosts];
    const direct = hosts.some((h) => WILDCARD.has(h) || h === tsIp);
    if (!direct && !hosts.some((h) => LOOPBACK.has(h))) return;
    const cwd = await pidCwd(e.pid);
    // Projects, not system services or apps: in the home folder but not in ~/Library or hidden folders (.vscode etc.)
    if (!cwd || !cwd.startsWith(`${HOME}/`) || /^(Library|\.)/.test(cwd.slice(HOME.length + 1))) return;
    if (/Chrome|Helper|Electron/i.test(e.cmd)) return;
    const host = hosts.includes('[::1]') && !hosts.includes('127.0.0.1') && !hosts.some((h) => WILDCARD.has(h)) ? '::1' : '127.0.0.1';
    if (!(await isHttp(host, e.port))) return;
    out.push({ port: e.port, pid: e.pid, cmd: e.cmd, cwd, name: path.basename(cwd), host, direct, service: services.has(e.pid) });
  }));
  return out.sort((a, b) => a.port - b.port);
}

const cookieName = (port) => `aio_pv_${port}`;
function hasKey(req, a) {
  const c = (req.headers.cookie || '').split(/;\s*/).find((x) => x.startsWith(`${cookieName(a.port)}=`));
  const got = Buffer.from(c ? c.split('=')[1] : '');
  const want = Buffer.from(a.secret);
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}
/** Let the dev server think it is on localhost (Vite host check, CORS) and keep our cookie from it. */
function upstreamHeaders(req, a) {
  const h = { ...req.headers, host: `localhost:${a.target.port}` };
  if (h.origin) h.origin = `http://localhost:${a.target.port}`;
  if (h.cookie) {
    const rest = h.cookie.split(/;\s*/).filter((x) => !x.startsWith('aio_pv_')).join('; ');
    if (rest) h.cookie = rest; else delete h.cookie;
  }
  return h;
}

function handle(a, req, res) {
  const url = new URL(req.url, 'http://preview');
  if (url.searchParams.get('__aio_preview') === a.secret) {
    url.searchParams.delete('__aio_preview');
    res.writeHead(302, { 'Set-Cookie': `${cookieName(a.port)}=${a.secret}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${PREVIEW_LIFETIME / 1000}`, Location: url.pathname + url.search, 'Cache-Control': 'no-store' });
    res.end();
    return;
  }
  if (!hasKey(req, a)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Open this preview from AI Office (Office → Previews).');
    return;
  }
  const up = http.request({ host: a.target.host, port: a.target.port, method: req.method, path: req.url, headers: upstreamHeaders(req, a) }, (r) => {
    const headers = { ...r.headers };
    // redirects to localhost do not work on a phone: make them relative
    if (headers.location) headers.location = headers.location.replace(new RegExp(`^https?://(localhost|127\\.0\\.0\\.1|\\[::1\\]):${a.target.port}`), '') || '/';
    res.writeHead(r.statusCode, headers);
    r.pipe(res);
  });
  up.on('error', () => { if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('The dev server is not answering.'); });
  req.pipe(up);
}

/** WebSocket (Vite/Next live reload) is passed through as is. */
function handleUpgrade(a, req, socket, head) {
  if (!hasKey(req, a)) { socket.destroy(); return; }
  const up = net.connect(a.target.port, a.target.host, () => {
    const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
    for (const [k, v] of Object.entries(upstreamHeaders(req, a))) for (const x of [].concat(v)) lines.push(`${k}: ${x}`);
    up.write(`${lines.join('\r\n')}\r\n\r\n`);
    if (head?.length) up.write(head);
    up.pipe(socket);
    socket.pipe(up);
  });
  a.sockets.add(socket);
  socket.on('close', () => a.sockets.delete(socket));
  up.on('error', () => socket.destroy());
  socket.on('error', () => up.destroy());
}

export async function openPreview(dev, tsIp) {
  if (!tsIp) throw new Error('Tailscale is not connected on this Mac');
  if (dev.direct) return { url: `http://${tsIp}:${dev.port}/`, until: null };
  let a = active.get(dev.port);
  if (!a) {
    a = { port: dev.port, secret: crypto.randomBytes(18).toString('base64url'), target: { host: dev.host, port: dev.port }, name: dev.name, cwd: dev.cwd, sockets: new Set() };
    a.server = http.createServer((req, res) => handle(a, req, res));
    a.server.on('upgrade', (req, socket, head) => handleUpgrade(a, req, socket, head));
    await new Promise((resolve, reject) => {
      a.server.once('error', (e) => reject(new Error(e.code === 'EADDRINUSE' ? `Port ${dev.port} is already taken on the Tailscale address` : e.message)));
      a.server.listen(dev.port, tsIp, resolve); // Tailscale address only: not exposed to the internet or the local network
    });
    active.set(dev.port, a);
  }
  a.until = Date.now() + PREVIEW_LIFETIME;
  return { url: `http://${tsIp}:${dev.port}/?__aio_preview=${a.secret}`, until: a.until };
}

export function closePreview(port) {
  const a = active.get(port);
  if (!a) return false;
  active.delete(port);
  for (const s of a.sockets) s.destroy();
  a.server.closeAllConnections?.();
  a.server.close();
  return true;
}

export function previewState(port, tsIp) {
  const a = active.get(port);
  return a ? { open: true, until: a.until, url: `http://${tsIp}:${port}/?__aio_preview=${a.secret}` } : { open: false };
}

// Close previews that expired or whose dev server stopped
const portAlive = (host, port) => new Promise((resolve) => {
  const s = net.connect(port, host);
  s.setTimeout(1500);
  s.once('connect', () => { s.destroy(); resolve(true); });
  s.once('timeout', () => { s.destroy(); resolve(false); });
  s.once('error', () => resolve(false));
});
setInterval(async () => {
  for (const a of [...active.values()]) {
    if (Date.now() > a.until || !(await portAlive(a.target.host, a.target.port))) closePreview(a.port);
  }
}, 30_000).unref();
