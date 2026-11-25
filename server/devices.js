// Cihazlar: telefonu (ya da başka bir tarayıcıyı) QR ile bağlamak.
// Mac'te giriş yapmış biri tek kullanımlık, kısa ömürlü bir eşleştirme kodu ister; kod QR'daki adresle telefona geçer,
// telefon onu kendine ait bir anahtarla değiştirir. Anahtarın kendisi saklanmaz, sadece özeti (sha256).
// Ana giriş anahtarı (~/.ai-office/token) her yerde çalışmaya devam eder; cihaz anahtarı tek tek kaldırılabilir.
import crypto from 'node:crypto';
import { db, now } from './db.js';

db.exec(`CREATE TABLE IF NOT EXISTS devices (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  token_hash  TEXT NOT NULL UNIQUE,
  created_at  INTEGER NOT NULL,
  last_seen   INTEGER
)`);

export const PAIR_TTL = 2 * 60 * 1000;
export const DEVICE_IDLE = 30 * 24 * 3600 * 1000;
const SEEN_EVERY = 60 * 1000; // son görülme en çok dakikada bir yazılır
const hash = (t) => crypto.createHash('sha256').update(t).digest('hex');
const codes = new Map(); // kod -> { expires, device }

/** Cihazın görünen adı: tarayıcının kimliğinden (iPhone · Safari gibi) */
export function deviceName(ua = '') {
  const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android'
    : /Macintosh|Mac OS X/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : 'Device';
  const br = /Edg\//.test(ua) ? 'Edge' : /(CriOS|Chrome)\//.test(ua) ? 'Chrome' : /(FxiOS|Firefox)\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : '';
  return br ? `${os} · ${br}` : os;
}

export function startPairing() {
  for (const [c, v] of codes) if (v.expires < now() && !v.device) codes.delete(c);
  const code = crypto.randomBytes(16).toString('base64url');
  const expires = now() + PAIR_TTL;
  codes.set(code, { expires, device: null });
  return { code, expires };
}

/** Kodun durumu (Mac'teki pencere bekler): waiting | paired | expired */
export function pairingState(code) {
  const c = codes.get(code);
  if (c?.device) return { status: 'paired', device: publicDevice(devicesRepo.get(c.device)) };
  if (!c || c.expires < now()) return { status: 'expired' };
  return { status: 'waiting', expires: c.expires };
}

/** Telefon kodu verir, karşılığında kendi anahtarını alır. Kod bir kez kullanılır. */
export function completePairing(code, ua) {
  const c = typeof code === 'string' && codes.get(code);
  if (!c || c.device || c.expires < now()) return null;
  const token = crypto.randomBytes(32).toString('base64url');
  const id = crypto.randomBytes(6).toString('hex');
  db.prepare('INSERT INTO devices (id, name, token_hash, created_at, last_seen) VALUES (?, ?, ?, ?, ?)')
    .run(id, deviceName(ua), hash(token), now(), now());
  c.device = id;
  return { id, token };
}

/** Cihaz anahtarı geçerliyse cihazın id'si */
export function deviceFor(token) {
  if (!token) return null;
  const d = db.prepare('SELECT id, last_seen FROM devices WHERE token_hash = ?').get(hash(token));
  if (!d) return null;
  // 30 gündür kullanılmayan cihaz anahtarı geçersiz (kaybolan telefon sonsuza kadar giremesin); yeniden QR ile bağlanır
  if (d.last_seen && now() - d.last_seen > DEVICE_IDLE) { db.prepare('DELETE FROM devices WHERE id = ?').run(d.id); return null; }
  if (!d.last_seen || now() - d.last_seen > SEEN_EVERY) db.prepare('UPDATE devices SET last_seen = ? WHERE id = ?').run(now(), d.id);
  return d.id;
}

const publicDevice = (d) => d && { id: d.id, name: d.name, created_at: d.created_at, last_seen: d.last_seen };

export const devicesRepo = {
  list: () => db.prepare('SELECT * FROM devices ORDER BY COALESCE(last_seen, created_at) DESC').all().map(publicDevice),
  get: (id) => db.prepare('SELECT * FROM devices WHERE id = ?').get(id),
  remove: (id) => db.prepare('DELETE FROM devices WHERE id = ?').run(id).changes > 0,
};
