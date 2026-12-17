// Scheduled tasks: jobs the user sets up. When due, a normal session is opened (same path as POST /api/sessions),
// and the session shows in War Room with a ⏱ mark. The scheduler runs inside the AI Office service; no cron/launchd job is written.
// The only exception to "AI Office never calls a model on its own": only a task the user set up, with the account, model and permissions they chose.
import crypto from 'node:crypto';
import { readCodexLimits, PROVIDERS } from './accounts.js';
import { accountsRepo, db, json, now, projectsRepo, sessionsRepo } from './db.js';
import { broadcastBoard, live } from './live.js';
import { trackFeature } from './telemetry.js';

db.exec(`CREATE TABLE IF NOT EXISTS schedules (
  id               TEXT PRIMARY KEY,
  name             TEXT NOT NULL,
  prompt           TEXT NOT NULL,
  project_id       TEXT,
  cwd              TEXT,                    -- folder in Code mode; null in Chat
  account_id       TEXT NOT NULL,
  model            TEXT,                    -- null = the account's default
  mode             TEXT NOT NULL DEFAULT 'agent', -- agent | chat
  perm             TEXT NOT NULL DEFAULT 'readonly', -- readonly | ask | edit (mapped to the provider's own option)
  spec             TEXT NOT NULL,           -- { kind: daily|weekdays|weekly|hours|cron, time, days, every, cron }
  missed           TEXT NOT NULL DEFAULT 'run', -- run missed while the Mac was asleep: run (once on wake) | skip
  notify           TEXT NOT NULL DEFAULT 'needs', -- always (normal New reply) | needs (approval/error only)
  enabled          INTEGER NOT NULL DEFAULT 1,
  next_run_at      INTEGER,
  last_run_at      INTEGER,
  last_session_id  TEXT,
  last_status      TEXT,                    -- running | waiting | done | error | skipped
  last_note        TEXT,
  hold_until       INTEGER,                 -- postponed due to a limit: wait until this time
  hold_reason      TEXT,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL
)`);
// Which task opened the session (⏱ in War Room) and the "read" time of a run that finished successfully with "Only if it needs me"
const sessionCols = db.prepare('PRAGMA table_info(sessions)').all().map((c) => c.name);
if (!sessionCols.includes('schedule_id')) db.exec('ALTER TABLE sessions ADD COLUMN schedule_id TEXT');
if (!sessionCols.includes('seen_at')) db.exec('ALTER TABLE sessions ADD COLUMN seen_at INTEGER');

const TICK_MS = 30_000;
const LATE_MS = 5 * 60_000; // if noticed this late after its time, the Mac was asleep or the service was off: the "missed run" rule
const HOLD_RETRY_MS = 30 * 60_000; // retry interval when the limit reset time is unknown
export const LIMIT_SHARE = 0.9;

// ---------- Time: cron format (minute hour day month weekday, local time) ----------
const FIELDS = [
  { min: 0, max: 59, name: 'minute' },
  { min: 0, max: 23, name: 'hour' },
  { min: 1, max: 31, name: 'day of month' },
  { min: 1, max: 12, name: 'month', names: ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'] },
  { min: 0, max: 7, name: 'day of week', names: ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] },
];
const bad = (msg) => Object.assign(new Error(msg), { status: 400 });

function parseField(text, f) {
  const out = new Set();
  const num = (s) => {
    const i = f.names ? f.names.indexOf(s.toLowerCase()) : -1;
    const n = i >= 0 ? i + f.min : Number(s);
    if (!/^\d+$/.test(String(s)) && i < 0) throw bad(`Cron: “${s}” is not a valid ${f.name}`);
    if (n < f.min || n > f.max) throw bad(`Cron: ${f.name} must be ${f.min}–${f.max}`);
    return n;
  };
  for (const part of text.split(',')) {
    const [range, stepText] = part.split('/');
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step < 1) throw bad(`Cron: bad step in “${part}”`);
    let lo, hi;
    if (range === '*') { lo = f.min; hi = f.max; }
    else if (range.includes('-')) { [lo, hi] = range.split('-').map(num); if (lo > hi) throw bad(`Cron: range “${range}” goes backwards`); }
    else { lo = num(range); hi = stepText === undefined ? lo : f.max; }
    for (let n = lo; n <= hi; n += step) out.add(n);
  }
  return out;
}

/** "0 9 * * 1-5" → { minutes, hours, dom, months, dow, domAny, dowAny }; the error message is shown to the user */
export function parseCron(expr) {
  const parts = String(expr || '').trim().split(/\s+/);
  if (parts.length !== 5) throw bad('Cron needs 5 fields: minute hour day month weekday (e.g. 0 9 * * 1-5)');
  const [minutes, hours, dom, months, dowRaw] = parts.map((p, i) => parseField(p, FIELDS[i]));
  const dow = new Set([...dowRaw].map((d) => d % 7)); // 7 = Sunday
  return { minutes: [...minutes].sort((a, b) => a - b), hours: [...hours].sort((a, b) => a - b), dom, months, dow, domAny: parts[2] === '*', dowAny: parts[4] === '*' };
}

const hm = (time) => {
  const m = String(time || '').match(/^(\d{1,2}):(\d{2})$/);
  if (!m || +m[1] > 23 || +m[2] > 59) throw bad('Pick a time like 08:30');
  return [+m[1], +m[2]];
};

/** Validate and normalize the configured time */
export function cleanSpec(spec = {}) {
  const kind = spec.kind;
  if (kind === 'cron') { parseCron(spec.cron); return { kind, cron: String(spec.cron).trim().replace(/\s+/g, ' ') }; }
  const time = (() => { const [h, m] = hm(spec.time); return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`; })();
  if (kind === 'daily' || kind === 'weekdays') return { kind, time };
  if (kind === 'weekly') {
    const days = [...new Set((spec.days || []).map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort();
    if (!days.length) throw bad('Pick at least one day');
    return { kind, time, days };
  }
  if (kind === 'hours') {
    const every = Number(spec.every);
    if (!Number.isInteger(every) || every < 1 || every > 23) throw bad('Every 1–23 hours');
    return { kind, time, every };
  }
  throw bad('Pick when it runs');
}

/** Daily / weekdays / weekly are converted to cron too; a single calculator */
function asCron(spec) {
  if (spec.kind === 'cron') return parseCron(spec.cron);
  const [h, m] = hm(spec.time);
  const dow = spec.kind === 'weekdays' ? [1, 2, 3, 4, 5] : spec.kind === 'weekly' ? spec.days : [0, 1, 2, 3, 4, 5, 6];
  return { minutes: [m], hours: [h], dom: new Set(), months: new Set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]), dow: new Set(dow), domAny: true, dowAny: spec.kind === 'daily' };
}

/**
 * First run time after `from` (ms). In local time; at most once per day across DST changes
 * (on the spring-forward night the missing hour shifts an hour later, on the fall-back night the repeated hour counts once).
 */
export function nextRun(spec, from = now()) {
  if (spec.kind === 'hours') {
    // Every N hours: by real elapsed time since today's start hour
    const [h, m] = hm(spec.time);
    const d = new Date(from); d.setHours(h, m, 0, 0);
    let anchor = d.getTime();
    if (anchor > from) { const back = new Date(anchor); back.setDate(back.getDate() - 1); anchor = back.getTime(); }
    const step = spec.every * 3600_000;
    return anchor + (Math.floor((from - anchor) / step) + 1) * step;
  }
  const c = asCron(spec);
  const day = new Date(from); day.setHours(0, 0, 0, 0);
  for (let i = 0; i < 366 * 5; i++) {
    const y = day.getFullYear(), mo = day.getMonth(), dd = day.getDate();
    if (c.months.has(mo + 1)) {
      const domOk = c.dom.has(dd), dowOk = c.dow.has(day.getDay());
      // Cron rule: if both day of month and weekday are restricted either one matches; if one is '*' the other decides
      const ok = c.domAny && c.dowAny ? true : c.domAny ? dowOk : c.dowAny ? domOk : domOk || dowOk;
      if (ok) {
        for (const h of c.hours) for (const m of c.minutes) {
          const t = new Date(y, mo, dd, h, m, 0, 0).getTime();
          if (t > from) return t;
        }
      }
    }
    day.setDate(day.getDate() + 1);
  }
  return null;
}

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const PLURAL = ['Sundays', 'Mondays', 'Tuesdays', 'Wednesdays', 'Thursdays', 'Fridays', 'Saturdays'];
/** Short text shown in the list: "Weekdays 08:30", "Mondays 09:00", "Every 6 hours from 08:00" */
export function describeWhen(spec) {
  switch (spec.kind) {
    case 'daily': return `Every day ${spec.time}`;
    case 'weekdays': return `Weekdays ${spec.time}`;
    case 'weekly': return `${spec.days.length === 1 ? PLURAL[spec.days[0]] : spec.days.map((d) => DAY_NAMES[d]).join(', ')} ${spec.time}`;
    case 'hours': return `Every ${spec.every === 1 ? 'hour' : `${spec.every} hours`} from ${spec.time}`;
    case 'cron': return `Cron ${spec.cron}`;
    default: return '';
  }
}

// ---------- Permissions: the user's three options mapped to each provider's own modes ----------
// Read-only: Claude/Gemini/Kimi "Plan only", Codex read-only sandbox. Ask me: does nothing without asking (in Codex, asks approval for anything outside the read-only sandbox).
// Auto-edit: makes edits without asking.
const PERMS = {
  readonly: { claude: 'plan', openai: 'read-only', gemini: 'plan', kimi: 'plan' },
  ask: { claude: 'default', openai: 'read-only', gemini: 'default', kimi: 'default' },
  edit: { claude: 'acceptEdits', openai: 'workspace-write', gemini: 'autoEdit', kimi: 'auto' },
};
export const permissionFor = (provider, perm) => (PERMS[perm] || PERMS.readonly)[provider] || null;

// ---------- Limit: postpone if the account's usage limit is over 90% or full ----------
const msOf = (t) => (t ? (t < 1e12 ? t * 1000 : t) : 0);
const WINDOW = { five_hour: '5-hour', seven_day: 'weekly', seven_day_opus: 'weekly Opus', seven_day_sonnet: 'weekly Sonnet' };
/** { until, reason } if it must be postponed; API key accounts have no limit (pay as you go) */
export function limitHold(account, t = now(), readCodex = readCodexLimits) {
  if (!account || account.auth === 'api') return null;
  let limits = account.meta?.limits || {};
  if (account.provider === 'openai') limits = readCodex(account) || limits;
  for (const [k, x] of Object.entries(limits || {})) {
    if (!x) continue;
    const reset = msOf(x.resetsAt);
    if (reset && reset <= t) continue; // window has reset: old reading is stale
    if (!reset && x.at && t - x.at > 5 * 3600_000) continue; // reset time unknown and reading too old
    const pct = x.utilization != null ? Math.round(x.utilization * 100) : null;
    if (x.status === 'rejected' || (x.utilization != null && x.utilization >= LIMIT_SHARE)) {
      const name = PROVIDERS[account.provider]?.name || account.provider;
      return { until: reset ? reset + 60_000 : t + HOLD_RETRY_MS, reason: `${name} ${WINDOW[k] || k} limit ${x.status === 'rejected' ? 'reached' : `at ${pct}%`}` };
    }
  }
  return null;
}

// ---------- Records ----------
const NAME_MAX = 120, PROMPT_MAX = 20_000;
const row = (r) => (r ? { ...r, spec: json(r.spec, {}), enabled: !!r.enabled } : null);
export const schedulesRepo = {
  list: () => db.prepare('SELECT * FROM schedules ORDER BY enabled DESC, COALESCE(next_run_at, 9e15), created_at').all().map(row),
  get: (id) => row(db.prepare('SELECT * FROM schedules WHERE id = ?').get(String(id))),
  set(id, patch) {
    const keys = Object.keys(patch);
    if (!keys.length) return;
    db.prepare(`UPDATE schedules SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`)
      .run(...keys.map((k) => (k === 'spec' ? JSON.stringify(patch[k]) : typeof patch[k] === 'boolean' ? (patch[k] ? 1 : 0) : patch[k])), now(), id);
  },
  remove(id) {
    const cur = this.get(id);
    if (cur) db.prepare('DELETE FROM schedules WHERE id = ?').run(cur.id);
    return cur;
  },
};

/** Validate fields from the form; the error message is shown in the form */
export function cleanInput(body = {}, cur = null) {
  const pick = (k) => (body[k] !== undefined ? body[k] : cur?.[k]);
  const name = String(pick('name') ?? '').replace(/\s+/g, ' ').trim().slice(0, NAME_MAX);
  if (!name) throw bad('Give it a name');
  const prompt = String(pick('prompt') ?? '').trim().slice(0, PROMPT_MAX);
  if (!prompt) throw bad('Write what it should do');
  const a = accountsRepo.get(pick('account_id'));
  if (!a) throw bad('Pick an account');
  const mode = pick('mode') === 'chat' ? 'chat' : 'agent';
  const cwd = mode === 'agent' ? String(pick('cwd') || '').trim() : null;
  if (mode === 'agent' && !cwd) throw bad('Pick a folder for the agent');
  const pid = pick('project_id');
  return {
    name, prompt, mode, cwd, account_id: a.id,
    model: pick('model') ? String(pick('model')).slice(0, 80) : null,
    project_id: pid && projectsRepo.get(pid) ? pid : null,
    perm: PERMS[pick('perm')] ? pick('perm') : 'readonly',
    spec: cleanSpec(pick('spec')),
    missed: pick('missed') === 'skip' ? 'skip' : 'run',
    notify: pick('notify') === 'always' ? 'always' : 'needs',
    enabled: pick('enabled') === undefined ? true : !!pick('enabled'),
  };
}

export function createSchedule(body, t = now()) {
  const v = cleanInput(body);
  const id = crypto.randomBytes(6).toString('hex');
  db.prepare(`INSERT INTO schedules (id, name, prompt, project_id, cwd, account_id, model, mode, perm, spec, missed, notify, enabled, next_run_at, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, v.name, v.prompt, v.project_id, v.cwd, v.account_id, v.model, v.mode, v.perm, JSON.stringify(v.spec), v.missed, v.notify, v.enabled ? 1 : 0, v.enabled ? nextRun(v.spec, t) : null, t, t);
  return schedulesRepo.get(id);
}

export function updateSchedule(id, body, t = now()) {
  const cur = schedulesRepo.get(id);
  if (!cur) return null;
  const v = cleanInput(body, cur);
  const timing = JSON.stringify(v.spec) !== JSON.stringify(cur.spec) || v.enabled !== cur.enabled;
  schedulesRepo.set(id, { ...v, ...(timing ? { next_run_at: v.enabled ? nextRun(v.spec, t) : null, hold_until: null, hold_reason: null } : {}) });
  return schedulesRepo.get(id);
}

/** Put a deleted one back (Undo); id and history unchanged */
export function restoreSchedule(r, t = now()) {
  const id = String(r?.id || '');
  if (!/^[0-9a-f]{12}$/.test(id) || schedulesRepo.get(id)) return null;
  const v = cleanInput(r);
  db.prepare(`INSERT INTO schedules (id, name, prompt, project_id, cwd, account_id, model, mode, perm, spec, missed, notify, enabled, next_run_at, last_run_at, last_session_id, last_status, last_note, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, v.name, v.prompt, v.project_id, v.cwd, v.account_id, v.model, v.mode, v.perm, JSON.stringify(v.spec), v.missed, v.notify, v.enabled ? 1 : 0, v.enabled ? nextRun(v.spec, t) : null,
      r.last_run_at || null, r.last_session_id || null, r.last_status || null, r.last_note || null, Number(r.created_at) || t, t);
  return schedulesRepo.get(id);
}

/** For the UI: raw fields + readable time, the next three runs and, for Plan → Coming up, the runs from today through 7 days ahead (at most 60) */
export function publicSchedule(s, t = now()) {
  if (!s) return null;
  const upcoming = [], week = [];
  if (s.enabled) {
    let x = t; for (let i = 0; i < 3; i++) { x = nextRun(s.spec, x); if (!x) break; upcoming.push(x); }
    const end = new Date(t); end.setHours(0, 0, 0, 0); end.setDate(end.getDate() + 7);
    x = t; for (let i = 0; i < 60; i++) { x = nextRun(s.spec, x); if (!x || x >= end.getTime()) break; week.push(x); }
  }
  return { ...s, when_text: describeWhen(s.spec), upcoming, week };
}

// ---------- Running ----------
const changed = () => broadcastBoard({ type: 'schedules' });
const fmtDay = (t) => new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });

/** The task's last run status from the session's status; a successful "Only if it needs me" run counts as read */
export function settle(scheduleId, sessionId) {
  const sc = schedulesRepo.get(scheduleId);
  const s = sessionsRepo.get(sessionId);
  if (!sc || !s || sc.last_session_id !== sessionId) return;
  const l = live.get(sessionId);
  const st = l && !l.closed ? (l.pendingPermissions?.().length ? 'waiting' : l.status) : s.status;
  const status = st === 'running' ? 'running' : st === 'waiting' ? 'waiting' : ['error', 'limited'].includes(st) ? 'error' : 'done';
  if (status === sc.last_status) return;
  schedulesRepo.set(scheduleId, { last_status: status, ...(status === 'error' ? { last_note: st === 'limited' ? 'Stopped at a usage limit' : 'Stopped with an error' } : {}) });
  if (status === 'done' && sc.notify === 'needs' && !s.seen_at) sessionsRepo.update(sessionId, { seen_at: s.updated_at }, { touch: false });
  changed();
}

/** Listen to the live session's stream: the task row updates as soon as the status changes (connects like a browser client) */
function watch(scheduleId, sessionId) {
  const l = live.get(sessionId);
  if (!l) return settle(scheduleId, sessionId);
  l.clients.add({
    write(line) {
      if (!line.includes('"kind":"status"') && !line.includes('"kind":"permission"')) return;
      setTimeout(() => settle(scheduleId, sessionId), 0);
    },
    end() { setTimeout(() => settle(scheduleId, sessionId), 0); },
  });
}

/**
 * Run the task now: a normal session is opened (createSession = POST /api/sessions itself).
 * manual: Run now (does not change the next time, does not wait for the limit).
 */
export async function runSchedule(id, deps, { manual = false, t = now() } = {}) {
  const sc = schedulesRepo.get(id);
  if (!sc) throw bad('Scheduled task not found');
  const a = accountsRepo.get(sc.account_id);
  try {
    if (!a) throw new Error('Its account no longer exists');
    const r = await deps.createSession({
      account_id: a.id, mode: sc.mode, cwd: sc.cwd, permission: permissionFor(a.provider, sc.perm), text: sc.prompt,
      project_id: sc.project_id, model: sc.model, title: `${sc.name} · ${fmtDay(t)}`,
    }, { schedule_id: sc.id });
    trackFeature('schedule_run', { manual });
    schedulesRepo.set(id, { last_run_at: t, last_session_id: r.id, last_status: 'running', last_note: manual ? 'Run by hand' : null, hold_until: null, hold_reason: null });
    changed();
    watch(id, r.id);
    return r;
  } catch (e) {
    schedulesRepo.set(id, { last_run_at: t, last_status: 'error', last_note: String(e?.message || e).slice(0, 300), hold_until: null, hold_reason: null });
    changed();
    if (manual) throw e;
    return null;
  }
}

/**
 * One tick: run due tasks. A run noticed late (Mac asleep, service off) runs once or is skipped per the task's rule;
 * even if several times were missed, at most once. Postponed if the limit is full.
 */
export async function tick(deps, t = now()) {
  const out = [];
  for (const sc of schedulesRepo.list()) {
    if (!sc.enabled || !sc.next_run_at) continue;
    // Status of a pending run (if the listener missed it, e.g. the service restarted)
    if (['running', 'waiting'].includes(sc.last_status) && sc.last_session_id && !live.get(sc.last_session_id)) settle(sc.id, sc.last_session_id);
    if (sc.hold_until && t < sc.hold_until) continue;
    if (t < sc.next_run_at) continue;
    const late = !sc.hold_reason && t - sc.next_run_at > LATE_MS;
    const next = nextRun(sc.spec, t);
    if (late && sc.missed === 'skip') {
      schedulesRepo.set(sc.id, { next_run_at: next, last_status: 'skipped', last_note: `Missed ${fmtDay(sc.next_run_at)} ${new Date(sc.next_run_at).toTimeString().slice(0, 5)} (the Mac was asleep or AI Office was off)` });
      changed(); out.push({ id: sc.id, skipped: true });
      continue;
    }
    const hold = limitHold(deps.account ? deps.account(sc.account_id) : accountsRepo.get(sc.account_id), t, deps.readCodex);
    if (hold) {
      schedulesRepo.set(sc.id, { hold_until: Math.max(hold.until, t + 60_000), hold_reason: `${hold.reason}, waiting until it resets` });
      changed(); out.push({ id: sc.id, held: true });
      continue;
    }
    // The next time is written before running: even if opening the session fails, the same run is not repeated
    schedulesRepo.set(sc.id, { next_run_at: next });
    const r = await runSchedule(sc.id, deps, { t });
    if (r && late) { schedulesRepo.set(sc.id, { last_note: `Ran late: it was due ${fmtDay(sc.next_run_at)} ${new Date(sc.next_run_at).toTimeString().slice(0, 5)}` }); changed(); }
    out.push({ id: sc.id, ran: !!r, session: r?.id });
  }
  return out;
}

let timer = null;
export function startScheduler(deps) {
  if (timer) return;
  const go = () => tick(deps).catch((e) => console.error('schedules:', e));
  setTimeout(go, 5000); // missed at startup
  timer = setInterval(go, TICK_MS);
}

/** Background screen: AI Office's own scheduled tasks (enabled ones) */
export const backgroundSchedules = () => schedulesRepo.list().filter((s) => s.enabled).map((s) => ({ name: s.name, schedule: describeWhen(s.spec), by: 'AI Office' }));

// ---------- HTTP ----------
export function scheduleRoutes(app, { wrap, fail, createSession }) {
  const deps = { createSession };
  app.get('/api/schedules', (req, res) => res.json({ items: schedulesRepo.list().map((s) => publicSchedule(s)) }));
  app.post('/api/schedules', wrap(async (req, res) => {
    const s = req.body?.restore ? restoreSchedule(req.body.restore) : createSchedule(req.body || {});
    if (!s) throw fail(400, 'Could not restore it');
    if (!req.body?.restore) trackFeature('schedule_created');
    changed();
    res.json(publicSchedule(s));
  }));
  app.patch('/api/schedules/:id', wrap(async (req, res) => {
    const s = updateSchedule(req.params.id, req.body || {});
    if (!s) throw fail(404, 'Scheduled task not found');
    changed();
    res.json(publicSchedule(s));
  }));
  app.delete('/api/schedules/:id', wrap(async (req, res) => {
    const s = schedulesRepo.remove(req.params.id);
    if (!s) throw fail(404, 'Scheduled task not found');
    changed();
    res.json(s);
  }));
  app.post('/api/schedules/:id/run', wrap(async (req, res) => {
    const r = await runSchedule(req.params.id, deps, { manual: true });
    res.json({ id: r.id });
  }));
  // In the dialog: how the entered time reads and the upcoming runs (to show cron errors right away while typing)
  app.post('/api/schedules/preview', wrap(async (req, res) => {
    const spec = cleanSpec(req.body?.spec);
    const out = []; let x = now();
    for (let i = 0; i < 3; i++) { x = nextRun(spec, x); if (!x) break; out.push(x); }
    res.json({ text: describeWhen(spec), upcoming: out });
  }));
  startScheduler(deps);
}
