// Cihazlar: telefonu, tableti ya da başka bir bilgisayarı bağlamak.
// Giriş yapmış bir cihaz (Mac ya da önceden bağlanmış bir telefon) tek kullanımlık, kısa ömürlü bir eşleştirme kodu ister; kod QR'daki adresle
// ya da elle yazılarak yeni cihaza geçer, cihaz onu kendine ait bir anahtarla değiştirir. Anahtarın kendisi saklanmaz, sadece özeti (sha256).
// Ana giriş anahtarı (~/.ai-office/token) her yerde çalışmaya devam eder; cihaz anahtarı tek tek kaldırılabilir. Bu Mac anahtar istemez (localSignIn).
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
// Cihazı kim ekledi: 'mac' (bu Mac), 'key' (ana anahtarla giriş yapmış bir tarayıcı) ya da ekleyen cihazın adı
if (!db.prepare('PRAGMA table_info(devices)').all().some((c) => c.name === 'added_by')) db.exec('ALTER TABLE devices ADD COLUMN added_by TEXT');

export const PAIR_TTL = 2 * 60 * 1000;
export const DEVICE_IDLE = 30 * 24 * 3600 * 1000;
const SEEN_EVERY = 60 * 1000; // son görülme en çok dakikada bir yazılır
const hash = (t) => crypto.createHash('sha256').update(t).digest('hex');
const codes = new Map(); // kod -> { expires, device, by }
// Elle yazılabilir kod: karışan harfler yok (0/O, 1/I). 8 karakter ≈ 40 bit; 2 dakika ve adres başına dakikada 20 denemeyle tahmin edilemez.
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_LEN = 8;
/** Yazılan kodu karşılaştırılabilir hale getirir: küçük harf, boşluk, tire önemli değil */
export const normalizeCode = (c) => (typeof c === 'string' ? c.toUpperCase().replace(/[^A-Z0-9]/g, '') : '');

/** Cihazın görünen adı: tarayıcının kimliğinden (iPhone · Safari gibi). iPad'in Safari'si kendini Mac diye tanıtır; dokunmatikse iPad. */
export function deviceName(ua = '', { touch = false } = {}) {
  const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? (/Mobile/.test(ua) ? 'Android' : 'Android tablet')
    : /Macintosh|Mac OS X/.test(ua) ? (touch ? 'iPad' : 'Mac') : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : 'Device';
  const br = /Edg\//.test(ua) ? 'Edge' : /(CriOS|Chrome)\//.test(ua) ? 'Chrome' : /(FxiOS|Firefox)\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : '';
  return br ? `${os} · ${br}` : os;
}

/** Yeni eşleştirme kodu. by: kodu isteyen ('mac', 'key' ya da cihazın adı); yeni cihazın satırına yazılır. */
export function startPairing({ by = null } = {}) {
  for (const [c, v] of codes) if (v.expires < now() && !v.device) codes.delete(c);
  let code;
  do code = Array.from({ length: CODE_LEN }, () => ALPHABET[crypto.randomInt(ALPHABET.length)]).join(''); while (codes.has(code));
  const expires = now() + PAIR_TTL;
  codes.set(code, { expires, device: null, by });
  return { code, expires };
}

/** Kodun durumu (kodu gösteren pencere bekler): waiting | paired | expired */
export function pairingState(code) {
  const c = codes.get(normalizeCode(code));
  if (c?.device) return { status: 'paired', device: publicDevice(devicesRepo.get(c.device)) };
  if (!c || c.expires < now()) return { status: 'expired' };
  return { status: 'waiting', expires: c.expires };
}

/** Yeni cihaz kodu verir, karşılığında kendi anahtarını alır. Kod bir kez kullanılır. */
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

const publicDevice = (d) => d && { id: d.id, name: d.name, created_at: d.created_at, last_seen: d.last_seen, added_by: d.added_by || null };

// Anahtarsız girişin olmadığı yerde (Windows: karşı ucun kullanıcısı lsof ile okunamıyor) `ai-office open` tek kullanımlık bir kod alır
// (ana anahtarla, yani sadece anahtar dosyasını okuyabilen kullanıcı) ve tarayıcıyı #signin=<kod> ile açar; kod localSignInGuard'dan
// geçen istekte bir kez, 2 dakika içinde ana anahtarla değişir.
const SIGNIN_TTL = 2 * 60 * 1000;
const signinCodes = new Map(); // kod -> son geçerlilik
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

// ---------- Bu Mac'te anahtarsız giriş ----------
// Mac'teki tarayıcı ana anahtarı kendisi alır (POST /api/local-key). Anahtar zaten bu Mac'teki kullanıcının okuyabildiği bir dosyada;
// burada korunan şey başka cihazlar, başka siteler ve aynı Mac'teki başka macOS kullanıcıları.
const PROXY_HEADERS = ['x-forwarded-for', 'x-forwarded-host', 'forwarded', 'x-real-ip', 'via', 'tailscale-user-login', 'cf-connecting-ip'];
/**
 * İstek bu Mac'teki bir tarayıcıdan mı? local: isLocalRequest (localhost ya da Mac'in kendi adresi). Uygunsa null, değilse [durum kodu, mesaj].
 * Vekil başlığı varsa reddedilir: yerel bir tünel ya da Tailscale Serve uzaktaki birini "yerel" gösterebilir.
 * Origin aynı adres olmalı: başka bir sitenin sayfası bu isteği gönderemez (gönderse de tarayıcı cevabı ona göstermez).
 */
export function localSignInGuard({ local, host, origin, contentType, headers = {} }) {
  if (!local) return [403, 'Only on this Mac'];
  if (PROXY_HEADERS.some((h) => headers[h] != null)) return [403, 'Only on this Mac'];
  if (!origin || origin !== `http://${host}`) return [403, 'Only from AI Office itself'];
  if (!/^application\/json\b/i.test(String(contentType || ''))) return [415, 'Send JSON'];
  return null;
}

/**
 * Bağlantının öbür ucundaki program bu macOS kullanıcısına mı ait? (lsof, ~50 ms; sadece girişte)
 * Başka bir kullanıcının programı listede görünmez (lsof başkasının soketlerini göstermez), o zaman da false.
 */
export function samePeerUser(remoteAddress, remotePort) {
  const ip = String(remoteAddress || '').replace(/^::ffff:/, '');
  if (!ip || !remotePort || typeof process.getuid !== 'function') return Promise.resolve(false);
  const spec = ip.includes(':') ? `TCP@[${ip}]:${remotePort}` : `TCP@${ip}:${remotePort}`;
  return new Promise((resolve) => {
    execFile('/usr/sbin/lsof', ['-nP', '-a', `-i${spec}`, '-sTCP:ESTABLISHED', '-Fpu'], { timeout: 3000 }, (_e, out = '') => {
      // Satırlar: p<pid> ardından u<uid>. Sunucunun kendi soketi de eşleşir (öbür uç aynı port), onu sayma.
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

export const devicesRepo = {
  list: () => db.prepare('SELECT * FROM devices ORDER BY COALESCE(last_seen, created_at) DESC').all().map(publicDevice),
  get: (id) => db.prepare('SELECT * FROM devices WHERE id = ?').get(id),
  remove: (id) => db.prepare('DELETE FROM devices WHERE id = ?').run(id).changes > 0,
};
