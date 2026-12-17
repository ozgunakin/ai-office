// Anonymous usage statistics: counts what is used, never looks at what is written.
// Only counters are kept (usage_counts); about once an hour what piled up since the last send goes to PostHog in one batch and is subtracted.
// Never sent: messages, replies, file/folder paths, project/repo names, emails, keys, device names.
// Off by default: the user is asked once (welcome guide, or Home for older installs) and can change it in Settings → Privacy & security.
// AI_OFFICE_TELEMETRY=0 or DO_NOT_TRACK=1 force it off. Off when running from a git checkout (development);
// turned on there with AI_OFFICE_TELEMETRY=1, events carry internal: true (filtered out in PostHog).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { accountsRepo, db, settingsRepo } from './db.js';
import { devicesRepo } from './devices.js';
import { IS_WIN, osVersion } from './platform.js';

const APP_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
// PostHog project key (phc_…): can only send data, no read access (not secret, designed to be embedded in clients)
const POSTHOG_KEY = 'phc_zMSnBUgQNMhSGaSdJ6JXEaXTUJQqyUx4SvTvb5R4x6hq';
const POSTHOG_URL = 'https://eu.i.posthog.com/batch/'; // EU cloud
const KEEP_DAYS = 30; // Mac offline for a long time: older days are deleted without being sent
const BATCH = 200;

/** Pages counted from the UI (My Sessions' list and Plan's columns separately; old War Room subviews may come from older versions) */
export const PAGES = ['home', 'project', 'projects', 'plan:todo', 'plan:later', 'plan:sched', 'grid', 'warroom', 'warroom:list', 'warroom:board', 'warroom:later', 'warroom:scheduled', 'warroom:todo', 'todo', 'memory', 'artifacts', 'skills', 'addons', 'connections', 'guide', 'session', 'compare'];
/** Features counted on the server */
// Add-on pages are counted by name (addon:<id>)
export const ADDON_PAGE = /^addon:[a-z][a-z0-9-]{1,39}$/;
export const FEATURES = ['ask_memory', 'memory_search', 'memory_tool', 'compare', 'schedule_created', 'schedule_run', 'todo_created', 'phone_paired', 'memory_graph'];
const PROVIDERS = ['claude', 'openai', 'gemini', 'kimi'];
const MCP_TOOLS = ['search_memory', 'read_session', 'read_note', 'list_projects'];

db.exec(`
  CREATE TABLE IF NOT EXISTS usage_counts (
    day      TEXT NOT NULL,              -- local day, YYYY-MM-DD
    event    TEXT NOT NULL,
    props    TEXT NOT NULL DEFAULT '{}', -- values from fixed lists (no free text)
    count    INTEGER NOT NULL DEFAULT 0,
    minutes  INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, event, props)
  );
`);

// Edition sent with events (other builds may report to the same PostHog project under a different edition)
const EDITION = 'product';
const IS_GIT = fs.existsSync(path.join(APP_DIR, '.git'));
const INTERNAL = IS_GIT;

const token = () => process.env.AI_OFFICE_TELEMETRY_TOKEN ?? POSTHOG_KEY;
const envOff = () => process.env.AI_OFFICE_TELEMETRY === '0' || (!!process.env.DO_NOT_TRACK && process.env.DO_NOT_TRACK !== '0');
const fromGit = () => process.env.AI_OFFICE_TELEMETRY !== '1' && IS_GIT;

/** active = counted and sent; reason = why it is off (env | dev | off | no_token); asked = the user has answered (on or off) */
export function telemetryState() {
  const st = settingsRepo.all();
  const on = st.telemetry === '1';
  const reason = envOff() ? 'env' : fromGit() ? 'dev' : !on ? 'off' : !token() ? 'no_token' : null;
  return { active: !reason, on, reason, asked: st.telemetry === '0' || st.telemetry === '1', welcomed: st.telemetry_welcomed === '1' };
}
const active = () => telemetryState().active;

/** The installation's random id (no email or machine name); can be reset from Settings */
export function installId() {
  let id = settingsRepo.all().telemetry_id;
  if (!id) { id = crypto.randomUUID(); settingsRepo.set('telemetry_id', id); }
  return id;
}
export function resetInstallId() {
  settingsRepo.set('telemetry_id', crypto.randomUUID());
  return installId();
}

/** On/off. Turning off also deletes pending counters. */
export function setTelemetry(on) {
  settingsRepo.set('telemetry', on ? '1' : '0');
  if (!on) db.exec('DELETE FROM usage_counts');
}
export function markWelcomed() { settingsRepo.set('telemetry_welcomed', '1'); }

const pad = (n) => String(n).padStart(2, '0');
export const dayOf = (t = Date.now()) => { const d = new Date(t); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const pick = (v, list) => (list.includes(v) ? v : 'other');

/** Model name: known families by name, the rest "other" (local/custom model names may contain company or project names) */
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
  } catch { /* counters must never break anything */ }
}

/** Page: opened (view) or one minute spent with it open (minute). device: Mac or a connected phone. */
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
/** Error: only the HTTP status code and Node error code (like ENOENT); never the message or stack trace */
export function trackError(e, t) {
  const status = Number(e?.status) || 500;
  bump('error', { status, code: /^E[A-Z0-9_]{2,30}$/.test(String(e?.code || '')) ? e.code : 'none' }, { t });
}

const systemVersion = osVersion();
const appVersion = (() => { try { return JSON.parse(fs.readFileSync(path.join(APP_DIR, 'package.json'), 'utf8')).version; } catch { return '0'; } })();

/** Environment at send time: version, OS, types and counts of connected providers, whether a phone is connected */
function environment() {
  const providers = {};
  for (const a of accountsRepo.list()) if (a.enabled) { const k = `${pick(a.provider, PROVIDERS)}_${a.auth === 'api' ? 'api' : 'subscription'}`; providers[k] = (providers[k] || 0) + 1; }
  let phone = false;
  try { phone = devicesRepo.list().length > 0; } catch { /* none */ }
  return { app_version: appVersion, os: IS_WIN ? 'windows' : 'macos', os_version: systemVersion, arch: process.arch, node: process.versions.node, providers: Object.keys(providers).sort(), ...Object.fromEntries(Object.entries(providers).map(([k, n]) => [`accounts_${k}`, n])), phone_connected: phone };
}

/** Event id in UUID format (derived from the key) */
function eventUuid(key) {
  const h = crypto.createHash('sha256').update(key).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${'89ab'[parseInt(h[16], 16) % 4]}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** Rows waiting to be sent and their events. One "daily_active" per day (if not already sent that day), one event per counter. */
function pending(now = Date.now()) {
  const rows = db.prepare('SELECT * FROM usage_counts WHERE count > 0 OR minutes > 0 ORDER BY day, event, props').all();
  const id = installId();
  const env = environment();
  const today = dayOf(now);
  const activeSent = settingsRepo.all().telemetry_active_day || '';
  // Today's counts with the current time, past offline days' with noon of that day; no location from IP ($geoip_disable; "Discard client IP data" is also on in PostHog)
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

/** Send what accumulated since the last send (hourly). Sent amounts are subtracted from counters (increments meanwhile stay); without network they wait, ones older than KEEP_DAYS are dropped. */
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
  // for "Show the last data sent"
  settingsRepo.set('telemetry_last', JSON.stringify({ at: now, events }));
  return { sent: events.length };
}

/** Settings → Security & privacy: status, id, last sent and pending */
export function telemetryInfo() {
  let last = null;
  try { last = JSON.parse(settingsRepo.all().telemetry_last || 'null'); } catch { /* broken */ }
  return { ...telemetryState(), id: installId(), last, pending: active() ? pendingEvents() : [] };
}

/** Send what accumulated every hour (first one a minute after startup); errors do not affect the app */
export function startTelemetry() {
  const tick = () => flush().catch(() => { /* no internet or the service did not respond: retry next hour */ });
  setTimeout(tick, 60_000).unref();
  setInterval(tick, 3_600_000).unref();
}
