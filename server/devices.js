// Devices: connecting a phone, tablet or another computer.
// A signed-in device (the Mac or a phone connected earlier) requests a single-use, short-lived pairing code; the code reaches the new device
// via the URL in the QR or typed by hand, and the device trades it for a key of its own. The key itself isn't stored, only its hash (sha256).
// The main sign-in key (~/.ai-office/token) keeps working everywhere; device keys can be removed one by one. This Mac needs no key (localSignIn).
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { db, now } from './db.js';

db.exec(`CREATE TABLE IF NOT EXISTS devices (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  token_hash  TEXT NOT NULL UNIQUE,
  created_at  INTEGER NOT NULL,
  last_seen   INTEGER
)`);
// Who added the device: 'mac' (this Mac), 'key' (a browser signed in with the main key) or the name of the device that added it
if (!db.prepare('PRAGMA table_info(devices)').all().some((c) => c.name === 'added_by')) db.exec('ALTER TABLE devices ADD COLUMN added_by TEXT');

export const PAIR_TTL = 2 * 60 * 1000;
export const DEVICE_IDLE = 30 * 24 * 3600 * 1000;
const SEEN_EVERY = 60 * 1000; // last seen is written at most once a minute
const hash = (t) => crypto.createHash('sha256').update(t).digest('hex');
const codes = new Map(); // kod -> { expires, device, by }
// Typeable code: no confusable characters (0/O, 1/I). 8 characters ≈ 40 bits; can't be guessed in 2 minutes with 20 tries per minute per address.
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_LEN = 8;
/** Makes a typed code comparable: case, spaces and dashes don't matter */
export const normalizeCode = (c) => (typeof c === 'string' ? c.toUpperCase().replace(/[^A-Z0-9]/g, '') : '');

/** Device display name: from the browser's user agent (like iPhone · Safari). iPad Safari identifies as a Mac; if it's touch, it's an iPad. */
export function deviceName(ua = '', { touch = false } = {}) {
  const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? (/Mobile/.test(ua) ? 'Android' : 'Android tablet')
    : /Macintosh|Mac OS X/.test(ua) ? (touch ? 'iPad' : 'Mac') : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : 'Device';
  const br = /Edg\//.test(ua) ? 'Edge' : /(CriOS|Chrome)\//.test(ua) ? 'Chrome' : /(FxiOS|Firefox)\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : '';
  return br ? `${os} · ${br}` : os;
}

/** New pairing code. by: who asked for it ('mac', 'key' or the device name); written to the new device's row. */
export function startPairing({ by = null } = {}) {
  for (const [c, v] of codes) if (v.expires < now() && !v.device) codes.delete(c);
  let code;
  do code = Array.from({ length: CODE_LEN }, () => ALPHABET[crypto.randomInt(ALPHABET.length)]).join(''); while (codes.has(code));
  const expires = now() + PAIR_TTL;
  codes.set(code, { expires, device: null, by });
  return { code, expires };
}

/** Code status (the window showing the code waits): waiting | paired | expired */
export function pairingState(code) {
  const c = codes.get(normalizeCode(code));
  if (c?.device) return { status: 'paired', device: publicDevice(devicesRepo.get(c.device)) };
  if (!c || c.expires < now()) return { status: 'expired' };
  return { status: 'waiting', expires: c.expires };
}

/** The new device hands over the code and gets its own key in return. A code is used once. */
export function completePairing(code, ua, { touch = false } = {}) {
  const c = codes.get(normalizeCode(code));
  if (!c || c.device || c.expires < now()) return null;
  const token = crypto.randomBytes(32).toString('base64url');
  const id = crypto.randomBytes(6).toString('hex');
  db.prepare('INSERT INTO devices (id, name, token_hash, created_at, last_seen, added_by) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, deviceName(ua, { touch }), hash(token), now(), now(), c.by);
  c.device = id;
  return { id, token };
}

/** The device's id if the device key is valid */
export function deviceFor(token) {
  if (!token) return null;
  const d = db.prepare('SELECT id, last_seen FROM devices WHERE token_hash = ?').get(hash(token));
  if (!d) return null;
  // A device key unused for 30 days is invalid (so a lost phone can't get in forever); it reconnects via QR
  if (d.last_seen && now() - d.last_seen > DEVICE_IDLE) { db.prepare('DELETE FROM devices WHERE id = ?').run(d.id); return null; }
  if (!d.last_seen || now() - d.last_seen > SEEN_EVERY) db.prepare('UPDATE devices SET last_seen = ? WHERE id = ?').run(now(), d.id);
  return d.id;
}

const publicDevice = (d) => d && { id: d.id, name: d.name, created_at: d.created_at, last_seen: d.last_seen, added_by: d.added_by || null };

// Where keyless sign-in isn't available (Windows: the peer's user can't be read with lsof) `ai-office open` gets a single-use code
// (with the main key, i.e. only a user who can read the key file) and opens the browser with #signin=<code>; the code is exchanged for the main key
// once, within 2 minutes, on a request that passes localSignInGuard.
const SIGNIN_TTL = 2 * 60 * 1000;
const signinCodes = new Map(); // code -> expiry
export function makeSigninCode() {
  for (const [c, until] of signinCodes) if (until < Date.now()) signinCodes.delete(c);
  const code = crypto.randomBytes(18).toString('base64url');
  signinCodes.set(code, Date.now() + SIGNIN_TTL);
  return code;
}
export function useSigninCode(code) {
  const until = signinCodes.get(String(code || ''));
  if (!until) return false;
  signinCodes.delete(String(code));
  return until >= Date.now();
}

// ---------- Keyless sign-in on this Mac ----------
// A browser on this Mac fetches the main key itself (POST /api/local-key). The key is already in a file this Mac's user can read;
// what's protected here is other devices, other sites and other macOS users on the same Mac.
const PROXY_HEADERS = ['x-forwarded-for', 'x-forwarded-host', 'forwarded', 'x-real-ip', 'via', 'tailscale-user-login', 'cf-connecting-ip'];
/**
 * Is the request from a browser on this Mac? local: isLocalRequest (localhost or the Mac's own address). null if OK, otherwise [status code, message].
 * Rejected if there's a proxy header: a local tunnel or Tailscale Serve could make a remote user look "local".
 * Origin must be the same address: another site's page can't send this request (and even if it did, the browser wouldn't show it the response).
 */
export function localSignInGuard({ local, host, origin, contentType, headers = {} }) {
  if (!local) return [403, 'Only on this Mac'];
  if (PROXY_HEADERS.some((h) => headers[h] != null)) return [403, 'Only on this Mac'];
  if (!origin || origin !== `http://${host}`) return [403, 'Only from AI Office itself'];
  if (!/^application\/json\b/i.test(String(contentType || ''))) return [415, 'Send JSON'];
  return null;
}

/**
 * Does the program on the other end of the connection belong to this macOS user? (lsof, ~50 ms; only at sign-in)
 * Another user's program doesn't show up (lsof doesn't show other users' sockets), so that's false too.
 */
export function samePeerUser(remoteAddress, remotePort) {
  const ip = String(remoteAddress || '').replace(/^::ffff:/, '');
  if (!ip || !remotePort || typeof process.getuid !== 'function') return Promise.resolve(false);
  const spec = ip.includes(':') ? `TCP@[${ip}]:${remotePort}` : `TCP@${ip}:${remotePort}`;
  return new Promise((resolve) => {
    execFile('/usr/sbin/lsof', ['-nP', '-a', `-i${spec}`, '-sTCP:ESTABLISHED', '-Fpu'], { timeout: 3000 }, (_e, out = '') => {
      // Lines: p<pid> followed by u<uid>. The server's own socket also matches (the other end is the same port), don't count it.
      const uids = [];
      let pid = null;
      for (const l of String(out).split('\n')) {
        if (l[0] === 'p') pid = Number(l.slice(1));
        else if (l[0] === 'u' && pid !== process.pid) uids.push(Number(l.slice(1)));
      }
      resolve(uids.length > 0 && uids.every((u) => u === process.getuid()));
    });
  });
}

/**
 * For the doors that need no key (/mcp, mockups): the request comes from this computer, not through a proxy or tunnel,
 * and (on macOS) the program on the other end belongs to the user running AI Office, not another account on the same Mac.
 * The answer is cached per connection, so keep-alive requests don't run lsof again. Windows has no lsof: local is enough there.
 */
const peerCache = new WeakMap();
export function sameLocalUser(req, local) {
  if (!local || PROXY_HEADERS.some((h) => req.headers[h] != null)) return Promise.resolve(false);
  if (typeof process.getuid !== 'function') return Promise.resolve(true);
  const sock = req.socket;
  if (!sock) return Promise.resolve(false);
  if (!peerCache.has(sock)) peerCache.set(sock, samePeerUser(sock.remoteAddress, sock.remotePort));
  return peerCache.get(sock);
}

export const devicesRepo = {
  list: () => db.prepare('SELECT * FROM devices ORDER BY COALESCE(last_seen, created_at) DESC').all().map(publicDevice),
  get: (id) => db.prepare('SELECT * FROM devices WHERE id = ?').get(id),
  remove: (id) => db.prepare('DELETE FROM devices WHERE id = ?').run(id).changes > 0,
};
