// Anonim kullanım istatistiği: ne yapıldığını sayar, ne yazıldığına bakmaz.
// Sadece sayaçlar tutulur (usage_counts); saatte bir, son gönderimden beri birikenler PostHog'a toplu gider ve sayaçtan düşülür.
// Asla gitmeyenler: mesajlar, cevaplar, dosya/klasör yolları, proje/repo adları, e-postalar, anahtarlar, cihaz adları.
// Kapatma: Settings → Security & privacy, AI_OFFICE_TELEMETRY=0, DO_NOT_TRACK=1. Git kopyasından çalışırken (geliştirme) kapalı;
// AI_OFFICE_TELEMETRY=1 ile açılırsa olaylar internal: true taşır (PostHog'da dahili kullanım olarak ayıklanır).
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { accountsRepo, db, settingsRepo } from './db.js';
import { devicesRepo } from './devices.js';

const APP_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
// PostHog proje anahtarı (phc_…): sadece veri göndermeye yarar, okuma yetkisi yok (gizli değil, istemcilere gömülmek için tasarlanmış)
const POSTHOG_KEY = 'phc_zMSnBUgQNMhSGaSdJ6JXEaXTUJQqyUx4SvTvb5R4x6hq';
const POSTHOG_URL = 'https://eu.i.posthog.com/batch/'; // AB bulutu
const KEEP_DAYS = 30; // uzun süre internetsiz kalan Mac: daha eski günler gönderilmeden silinir
const BATCH = 200;

/** Arayüzden sayılan sayfalar (My Sessions'ın listesi ve Plan'ın sütunları ayrı; eski War Room alt görünümleri eski sürümlerden gelebilir) */
export const PAGES = ['home', 'project', 'projects', 'plan:todo', 'plan:later', 'plan:sched', 'grid', 'warroom', 'warroom:list', 'warroom:board', 'warroom:later', 'warroom:scheduled', 'warroom:todo', 'todo', 'memory', 'artifacts', 'skills', 'addons', 'connections', 'guide', 'session', 'compare'];
/** Sunucuda sayılan özellikler */
// Eklenti sayfaları adıyla sayılır (addon:<id>; kullanıcı kararı 2026-12-03)
export const ADDON_PAGE = /^addon:[a-z][a-z0-9-]{1,39}$/;
export const FEATURES = ['ask_memory', 'memory_search', 'memory_tool', 'compare', 'schedule_created', 'schedule_run', 'todo_created', 'phone_paired', 'memory_graph'];
const PROVIDERS = ['claude', 'openai', 'gemini', 'kimi'];
const MCP_TOOLS = ['search_memory', 'read_session', 'read_note', 'list_projects'];

db.exec(`
  CREATE TABLE IF NOT EXISTS usage_counts (
    day      TEXT NOT NULL,              -- yerel gün, YYYY-MM-DD
    event    TEXT NOT NULL,
    props    TEXT NOT NULL DEFAULT '{}', -- sabit listelerden gelen değerler (serbest metin yok)
    count    INTEGER NOT NULL DEFAULT 0,
    minutes  INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, event, props)
  );
`);

// Sürüm: ADIN sürümü aynı PostHog projesine edition: 'adin' ile gönderir (orada varsayılan kapalı, hep internal)
const EDITION = 'product';
const DEFAULT_ON = true;
const IS_GIT = fs.existsSync(path.join(APP_DIR, '.git'));
const INTERNAL = IS_GIT;

const token = () => process.env.AI_OFFICE_TELEMETRY_TOKEN ?? POSTHOG_KEY;
const envOff = () => process.env.AI_OFFICE_TELEMETRY === '0' || (!!process.env.DO_NOT_TRACK && process.env.DO_NOT_TRACK !== '0');
const fromGit = () => process.env.AI_OFFICE_TELEMETRY !== '1' && IS_GIT;

/** Durum: active = sayılıyor ve gönderiliyor; reason kapalıysa neden (env | dev | off | no_token) */
export function telemetryState() {
  const st = settingsRepo.all();
  const on = DEFAULT_ON ? st.telemetry !== '0' : st.telemetry === '1';
  const reason = envOff() ? 'env' : fromGit() ? 'dev' : !on ? 'off' : !token() ? 'no_token' : null;
  return { active: !reason, on, reason, welcomed: st.telemetry_welcomed === '1' };
}
const active = () => telemetryState().active;

/** Kurulumun rastgele kimliği (e-posta, makine adı yok); Settings'ten sıfırlanabilir */
export function installId() {
  let id = settingsRepo.all().telemetry_id;
  if (!id) { id = crypto.randomUUID(); settingsRepo.set('telemetry_id', id); }
  return id;
}
export function resetInstallId() {
  settingsRepo.set('telemetry_id', crypto.randomUUID());
  return installId();
}

/** Açık/kapalı. Kapatınca bekleyen sayaçlar da silinir. */
export function setTelemetry(on) {
  settingsRepo.set('telemetry', on ? '1' : '0');
  if (!on) db.exec('DELETE FROM usage_counts');
}
export function markWelcomed() { settingsRepo.set('telemetry_welcomed', '1'); }

const pad = (n) => String(n).padStart(2, '0');
export const dayOf = (t = Date.now()) => { const d = new Date(t); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const pick = (v, list) => (list.includes(v) ? v : 'other');

/** Model adı: bilinen aileler adıyla, gerisi "other" (yerel/özel modellerin adında şirket ya da proje adı olabilir) */
export function modelTag(model) {
  const m = String(model || '').trim().toLowerCase();
  if (!m) return 'default';
  return m.length <= 40 && /^(claude|opus|sonnet|haiku|gpt|o[1-9]|codex|gemini|kimi)[a-z0-9.\-]*$/.test(m) ? m : 'other';
}

function bump(event, props = {}, { count = 1, minutes = 0, t = Date.now() } = {}) {
  if (!active()) return;
  try {
    db.prepare(`INSERT INTO usage_counts (day, event, props, count, minutes) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(day, event, props) DO UPDATE SET count = count + excluded.count, minutes = minutes + excluded.minutes`)
      .run(dayOf(t), event, JSON.stringify(props), count, minutes);
  } catch { /* sayaç hiçbir işi bozmasın */ }
}

/** Sayfa: açıldı (view) ya da açıkken geçen bir dakika (minute). device: Mac ya da bağlı telefon. */
export function trackPage(page, { minute = false, phone = false, t } = {}) {
  if (!PAGES.includes(page) && !ADDON_PAGE.test(page)) return;
  bump('page_used', { page, device: phone ? 'phone' : 'mac' }, minute ? { count: 0, minutes: 1, t } : { t });
}
export function trackSession({ provider, mode, model, via = 'manual' }, t) {
  bump('session_started', { provider: pick(provider, PROVIDERS), mode: mode === 'agent' ? 'agent' : 'chat', model: modelTag(model), via: pick(via, ['manual', 'schedule', 'compare']) }, { t });
}
export function trackFeature(feature, extra = {}, t) {
  if (!FEATURES.includes(feature)) return;
  const props = { feature };
  if (extra.provider) props.provider = pick(extra.provider, PROVIDERS);
  if (extra.tool) props.tool = pick(extra.tool, MCP_TOOLS);
  if ('manual' in extra) props.manual = !!extra.manual;
  bump('feature_used', props, { t });
}
/** Hata: sadece HTTP durum kodu ve Node hata kodu (ENOENT gibi); mesaj ve yığın izi asla */
export function trackError(e, t) {
  const status = Number(e?.status) || 500;
  bump('error', { status, code: /^E[A-Z0-9_]{2,30}$/.test(String(e?.code || '')) ? e.code : 'none' }, { t });
}

const macVersion = (() => { try { return execFileSync('sw_vers', ['-productVersion'], { encoding: 'utf8' }).trim(); } catch { return os.release(); } })();
const appVersion = (() => { try { return JSON.parse(fs.readFileSync(path.join(APP_DIR, 'package.json'), 'utf8')).version; } catch { return '0'; } })();

/** Gönderim anındaki ortam: sürüm, sistem, bağlı sağlayıcıların türleri ve sayıları, telefon bağlı mı */
function environment() {
  const providers = {};
  for (const a of accountsRepo.list()) if (a.enabled) { const k = `${pick(a.provider, PROVIDERS)}_${a.auth === 'api' ? 'api' : 'subscription'}`; providers[k] = (providers[k] || 0) + 1; }
  let phone = false;
  try { phone = devicesRepo.list().length > 0; } catch { /* yok */ }
  return { app_version: appVersion, os: 'macos', os_version: macVersion, arch: process.arch, node: process.versions.node, providers: Object.keys(providers).sort(), ...Object.fromEntries(Object.entries(providers).map(([k, n]) => [`accounts_${k}`, n])), phone_connected: phone };
}

/** UUID biçiminde olay kimliği (anahtardan türer) */
function eventUuid(key) {
  const h = crypto.createHash('sha256').update(key).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${'89ab'[parseInt(h[16], 16) % 4]}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** Gönderilmeyi bekleyen satırlar ve olayları. Her gün için bir kez "daily_active" (o gün daha önce gönderilmediyse), sayaç başına bir olay. */
function pending(now = Date.now()) {
  const rows = db.prepare('SELECT * FROM usage_counts WHERE count > 0 OR minutes > 0 ORDER BY day, event, props').all();
  const id = installId();
  const env = environment();
  const today = dayOf(now);
  const activeSent = settingsRepo.all().telemetry_active_day || '';
  // Bugünün sayıları şimdiki saatle, internetsiz geçmiş günlerinki o günün öğlesiyle; IP'den konum çıkarılmasın ($geoip_disable; PostHog'da "Discard client IP data" da açık)
  const ev = (day, event, key, properties) => ({ event, distinct_id: id, timestamp: new Date(day === today ? now : new Date(`${day}T12:00:00`).getTime()).toISOString(),
    uuid: eventUuid(`${id}|${day}|${event}|${key}|${event === 'daily_active' ? '' : now}`), properties: { ...properties, edition: EDITION, ...(INTERNAL && { internal: true }), $geoip_disable: true } });
  const events = [];
  for (const day of [...new Set(rows.map((r) => r.day))]) {
    if (day > activeSent) events.push(ev(day, 'daily_active', '', env));
    for (const r of rows.filter((x) => x.day === day)) {
      const props = { ...JSON.parse(r.props), app_version: env.app_version };
      if (r.count) props.count = r.count;
      if (r.minutes) props.minutes = r.minutes;
      events.push(ev(day, r.event, r.props, props));
    }
  }
  return { rows, events };
}
export const pendingEvents = (opts = {}) => pending(opts.now).events;

/** Son gönderimden beri birikenleri gönder (saatte bir). Gidenler sayaçtan düşülür (bu arada artanlar kalır); ağ yoksa beklerler, KEEP_DAYS'ten eskiler atılır. */
export async function flush({ now = Date.now(), fetchImpl = globalThis.fetch } = {}) {
  db.prepare('DELETE FROM usage_counts WHERE day < ?').run(dayOf(now - KEEP_DAYS * 86_400_000));
  if (!active()) return { sent: 0 };
  const { rows, events } = pending(now);
  if (!events.length) return { sent: 0 };
  for (let i = 0; i < events.length; i += BATCH) {
    const r = await fetchImpl(POSTHOG_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ api_key: token(), batch: events.slice(i, i + BATCH) }), signal: AbortSignal.timeout(10_000) });
    if (!r.ok) throw new Error(`telemetry: ${r.status}`);
  }
  const sub = db.prepare('UPDATE usage_counts SET count = count - ?, minutes = minutes - ? WHERE day = ? AND event = ? AND props = ?');
  db.exec('BEGIN');
  try {
    for (const r of rows) sub.run(r.count, r.minutes, r.day, r.event, r.props);
    db.exec('DELETE FROM usage_counts WHERE count <= 0 AND minutes <= 0');
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  const days = rows.map((r) => r.day).sort();
  if (days.length && days.at(-1) > (settingsRepo.all().telemetry_active_day || '')) settingsRepo.set('telemetry_active_day', days.at(-1));
  // "Gönderilen son veriyi göster" için
  settingsRepo.set('telemetry_last', JSON.stringify({ at: now, events }));
  return { sent: events.length };
}

/** Settings → Security & privacy: durum, kimlik, son gönderilen ve gönderilmeyi bekleyen */
export function telemetryInfo() {
  let last = null;
  try { last = JSON.parse(settingsRepo.all().telemetry_last || 'null'); } catch { /* bozuk */ }
  return { ...telemetryState(), id: installId(), last, pending: active() ? pendingEvents() : [] };
}

/** Saatte bir (ilki açılıştan bir dakika sonra) birikenleri gönder; hata uygulamayı etkilemez */
export function startTelemetry() {
  const tick = () => flush().catch(() => { /* internet yok ya da servis cevap vermedi: sonraki saatte tekrar */ });
  setTimeout(tick, 60_000).unref();
  setInterval(tick, 3_600_000).unref();
}
