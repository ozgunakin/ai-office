// SQLite (node:sqlite) — accounts, sessions, session events and the search index.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const DATA_DIR = process.env.AI_OFFICE_HOME || path.join(os.homedir(), '.ai-office');
fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });

export const db = new DatabaseSync(path.join(DATA_DIR, 'office.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS accounts (
    id          TEXT PRIMARY KEY,
    provider    TEXT NOT NULL,              -- claude | openai | gemini
    auth        TEXT NOT NULL,              -- subscription | api
    label       TEXT NOT NULL,
    config_dir  TEXT,                       -- CLAUDE_CONFIG_DIR / CODEX_HOME; null = default
    is_default  INTEGER NOT NULL DEFAULT 0,
    enabled     INTEGER NOT NULL DEFAULT 1,
    meta        TEXT NOT NULL DEFAULT '{}', -- email, plan, latest limit info, etc.
    created_at  INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    id            TEXT PRIMARY KEY,
    provider      TEXT NOT NULL,
    account_id    TEXT NOT NULL REFERENCES accounts(id),
    mode          TEXT NOT NULL,            -- chat | agent
    provider_sid  TEXT,                     -- Claude session id / Codex thread id
    cwd           TEXT,
    title         TEXT NOT NULL,
    status        TEXT NOT NULL DEFAULT 'idle', -- idle | running | waiting | error | closed
    permission    TEXT,                     -- Claude permission mode or Codex sandbox
    last          TEXT NOT NULL DEFAULT '',
    cost_usd      REAL NOT NULL DEFAULT 0,
    tokens        INTEGER NOT NULL DEFAULT 0,
    origin        TEXT NOT NULL DEFAULT 'office', -- office | imported | terminal | vscode | desktop | app (places.js)
    created_at    INTEGER NOT NULL,
    updated_at    INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS sessions_updated ON sessions(updated_at DESC);
  CREATE UNIQUE INDEX IF NOT EXISTS sessions_provider_sid ON sessions(provider, provider_sid) WHERE provider_sid IS NOT NULL;

  CREATE TABLE IF NOT EXISTS events (
    session_id  TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    seq         INTEGER NOT NULL,
    ts          INTEGER NOT NULL,
    kind        TEXT NOT NULL,
    data        TEXT NOT NULL,
    PRIMARY KEY (session_id, seq)
  );

  CREATE VIRTUAL TABLE IF NOT EXISTS search USING fts5(session_id UNINDEXED, kind UNINDEXED, text, tokenize = 'unicode61 remove_diacritics 2');

  CREATE TABLE IF NOT EXISTS projects (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    color       TEXT NOT NULL,
    created_at  INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS memories (
    id              TEXT PRIMARY KEY,
    project_id      TEXT,                   -- null = general memory
    kind            TEXT NOT NULL DEFAULT 'fact', -- decision | fact | preference
    text            TEXT NOT NULL,
    source_session  TEXT,                   -- session it was extracted from (null if added by hand)
    created_at      INTEGER NOT NULL,
    updated_at      INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS memory_summaries (
    scope       TEXT PRIMARY KEY,           -- '' = general, otherwise project id
    content     TEXT NOT NULL,              -- Markdown summary
    sources     TEXT NOT NULL DEFAULT '[]', -- files read
    model       TEXT,
    edited      INTEGER NOT NULL DEFAULT 0, -- whether the user edited it by hand
    updated_at  INTEGER NOT NULL
  );

  -- Messages written outside the app (Terminal, VS Code, desktop) and found in the provider's history file
  CREATE TABLE IF NOT EXISTS external_events (
    session_id  TEXT NOT NULL,
    key         TEXT NOT NULL,              -- tool:<id> | res:<id> | text:<hash> | user:<hash>
    anchor      TEXT,                       -- key of the known event right before it (null = at the end)
    ord         INTEGER NOT NULL,           -- order in which it was found
    data        TEXT NOT NULL,
    found_at    INTEGER NOT NULL,
    PRIMARY KEY (session_id, key)
  );

  CREATE TABLE IF NOT EXISTS settings (
    key    TEXT PRIMARY KEY,
    value  TEXT
  );
`);

// Columns added later (without breaking existing databases)
const columns = (t) => db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
const sessionCols = columns('sessions');
if (!sessionCols.includes('project_id')) db.exec('ALTER TABLE sessions ADD COLUMN project_id TEXT');
if (!sessionCols.includes('pinned')) db.exec('ALTER TABLE sessions ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0');
if (!sessionCols.includes('archived')) db.exec('ALTER TABLE sessions ADD COLUMN archived INTEGER NOT NULL DEFAULT 0');
if (!sessionCols.includes('model')) db.exec('ALTER TABLE sessions ADD COLUMN model TEXT'); // null = the account's default
if (!sessionCols.includes('mem_seq')) db.exec('ALTER TABLE sessions ADD COLUMN mem_seq INTEGER NOT NULL DEFAULT 0'); // last event processed into memory
if (!sessionCols.includes('memory')) db.exec('ALTER TABLE sessions ADD COLUMN memory TEXT'); // memory given to the session (as it was at start)
if (!columns('memories').includes('source_file')) db.exec('ALTER TABLE memories ADD COLUMN source_file TEXT'); // imported note file
if (!sessionCols.includes('ctx_tokens')) db.exec('ALTER TABLE sessions ADD COLUMN ctx_tokens INTEGER'); // filled part of the context (from the last turn)
if (!sessionCols.includes('ctx_max')) db.exec('ALTER TABLE sessions ADD COLUMN ctx_max INTEGER');
// Claude SDK's total_cost_usd is the session's running total per account (config folder); it carries on in a new process too.
// The last seen total is kept here ({ accountId: total }); turn cost = new total - this value.
if (!sessionCols.includes('sdk_cost')) db.exec('ALTER TABLE sessions ADD COLUMN sdk_cost TEXT');
if (!columns('projects').includes('folder')) db.exec('ALTER TABLE projects ADD COLUMN folder TEXT'); // null = default folder + project name
// Places (places.js): the session's branch, files it touched, and whether the project was assigned by rules (1) or by hand (0)
if (!sessionCols.includes('branch')) db.exec('ALTER TABLE sessions ADD COLUMN branch TEXT');
if (!sessionCols.includes('touched')) db.exec("ALTER TABLE sessions ADD COLUMN touched TEXT NOT NULL DEFAULT '[]'");
// Project archive: when it was archived; if a new session is later opened in that project, it leaves the archive automatically (projectsRepo.list)
if (!columns('projects').includes('archived_at')) db.exec('ALTER TABLE projects ADD COLUMN archived_at INTEGER');
if (!columns('projects').includes('sort_order')) db.exec('ALTER TABLE projects ADD COLUMN sort_order INTEGER'); // user's order (null = at the end, by name)
// When the project's memory was last merged into the main folder ("Sync project memory"; notes changed after that are counted)
if (!columns('projects').includes('memory_synced_at')) db.exec('ALTER TABLE projects ADD COLUMN memory_synced_at INTEGER');
// origin 'app': session opened in another app; its name (Conductor, AI Office, Cowork…), null if unknown ("Other app")
if (!sessionCols.includes('app')) db.exec('ALTER TABLE sessions ADD COLUMN app TEXT');
if (!sessionCols.includes('project_auto'))db.exec('ALTER TABLE sessions ADD COLUMN project_auto INTEGER NOT NULL DEFAULT 0');
// Session whose context was moved to a new session: the new session's id ("Moved" label, not shown in War Room Latest)
if (!sessionCols.includes('moved_to')) {
  db.exec('ALTER TABLE sessions ADD COLUMN moved_to TEXT');
  // Earlier moves: the new session's first event is the handoff note; source is the `from` field, else the closest older session with the same title
  const firsts = db.prepare(`SELECT s.id, s.title, s.created_at, json_extract(e.data, '$.from') f FROM sessions s
    JOIN events e ON e.session_id = s.id AND e.seq = (SELECT MIN(seq) FROM events WHERE session_id = s.id)
    WHERE e.kind = 'info' AND (json_extract(e.data, '$.text') LIKE 'Taken over from%' OR json_extract(e.data, '$.text') LIKE 'Continued from%')`).all();
  for (const r of firsts) {
    const src = r.f || db.prepare('SELECT id FROM sessions WHERE title = ? AND id != ? AND created_at < ? ORDER BY created_at DESC LIMIT 1').get(r.title, r.id, r.created_at)?.id;
    if (src) db.prepare('UPDATE sessions SET moved_to = ? WHERE id = ? AND moved_to IS NULL').run(r.id, src);
  }
}
// Versions and copies: the session it came from (parent_id, 'version' | 'copy') and the family's first session (lineage_id).
// Linked by id, never by title, so renaming any of them keeps the chain. moved_to (old → new version) stays: the queue stops on it.
if (!sessionCols.includes('parent_id')) {
  db.exec('ALTER TABLE sessions ADD COLUMN parent_id TEXT');
  db.exec('ALTER TABLE sessions ADD COLUMN parent_kind TEXT');
  db.exec('ALTER TABLE sessions ADD COLUMN lineage_id TEXT');
  backfillLineage();
}
/** One-off fill from existing data: version chains from moved_to, copies from the `from` of their first (handoff) note. Only empty columns are filled. */
export function backfillLineage() {
  const setParent = db.prepare('UPDATE sessions SET parent_id = ?, parent_kind = ? WHERE id = ? AND parent_id IS NULL');
  for (const r of db.prepare('SELECT id, moved_to FROM sessions WHERE moved_to IS NOT NULL').all()) setParent.run(r.id, 'version', r.moved_to);
  const copies = db.prepare(`SELECT s.id, json_extract(e.data, '$.from') f FROM sessions s
    JOIN events e ON e.session_id = s.id AND e.seq = (SELECT MIN(seq) FROM events WHERE session_id = s.id)
    WHERE e.kind = 'info' AND json_extract(e.data, '$.copied') AND json_extract(e.data, '$.from') IS NOT NULL`).all();
  for (const r of copies) if (r.f !== r.id) setParent.run(r.f, 'copy', r.id);
  const parentOf = db.prepare('SELECT parent_id FROM sessions WHERE id = ?');
  const setLineage = db.prepare('UPDATE sessions SET lineage_id = ? WHERE id = ? AND lineage_id IS NULL');
  for (const r of db.prepare('SELECT id, parent_id FROM sessions WHERE parent_id IS NOT NULL').all()) {
    const seen = new Set([r.id]);
    let root = r.parent_id;
    for (let p = parentOf.get(root)?.parent_id; p && !seen.has(p); p = parentOf.get(root)?.parent_id) { seen.add(root); root = p; }
    setLineage.run(root, r.id);
  }
}

export const now = () => Date.now();
export const json = (s, fallback = {}) => { try { return JSON.parse(s); } catch { return fallback; } };

// ---------- Accounts ----------
export const accountsRepo = {
  list: () => db.prepare('SELECT * FROM accounts ORDER BY provider, is_default DESC, created_at').all().map(rowAccount),
  get: (id) => rowAccount(db.prepare('SELECT * FROM accounts WHERE id = ?').get(id)),
  insert(a) {
    db.prepare(`INSERT INTO accounts (id, provider, auth, label, config_dir, is_default, enabled, meta, created_at)
                VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`)
      .run(a.id, a.provider, a.auth, a.label, a.config_dir ?? null, a.is_default ? 1 : 0, JSON.stringify(a.meta || {}), now());
    return accountsRepo.get(a.id);
  },
  update(id, patch) {
    const cur = accountsRepo.get(id);
    if (!cur) return null;
    const next = { ...cur, ...patch, meta: { ...cur.meta, ...(patch.meta || {}) } };
    db.prepare('UPDATE accounts SET label = ?, enabled = ?, meta = ? WHERE id = ?')
      .run(next.label, next.enabled ? 1 : 0, JSON.stringify(next.meta), id);
    return accountsRepo.get(id);
  },
  remove: (id) => db.prepare('DELETE FROM accounts WHERE id = ?').run(id),
};
function rowAccount(r) {
  if (!r) return null;
  return { ...r, is_default: !!r.is_default, enabled: !!r.enabled, meta: json(r.meta) };
}

// ---------- Sessions ----------
const verRow = db.prepare('SELECT id, title, parent_id, parent_kind, moved_to FROM sessions WHERE id = ?');
export const sessionsRepo = {
  get: (id) => db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) || null,
  byProviderSid: (provider, sid) => db.prepare('SELECT * FROM sessions WHERE provider = ? AND provider_sid = ?').get(provider, sid) || null,
  list: (limit = 300) => db.prepare('SELECT * FROM sessions ORDER BY updated_at DESC LIMIT ?').all(limit),
  byProject: (pid) => db.prepare('SELECT * FROM sessions WHERE project_id = ? ORDER BY updated_at DESC').all(pid),
  insert(s) {
    const t = now();
    db.prepare(`INSERT INTO sessions (id, provider, account_id, mode, provider_sid, cwd, title, status, permission, origin, project_id, model, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(s.id, s.provider, s.account_id, s.mode, s.provider_sid ?? null, s.cwd ?? null, s.title, s.status || 'idle', s.permission ?? null, s.origin || 'office', s.project_id ?? null, s.model ?? null, s.created_at || t, s.updated_at || t);
    search.add(s.id, 'title', s.title);
    return sessionsRepo.get(s.id);
  },
  /** touch=false: don't touch updated_at (so jobs like import don't disturb the ordering). */
  update(id, patch, { touch = true } = {}) {
    const keys = Object.keys(patch);
    if (!keys.length) return;
    const sets = keys.map((k) => `${k} = ?`).join(', ');
    if (touch) db.prepare(`UPDATE sessions SET ${sets}, updated_at = ? WHERE id = ?`).run(...keys.map((k) => patch[k]), now(), id);
    else db.prepare(`UPDATE sessions SET ${sets} WHERE id = ?`).run(...keys.map((k) => patch[k]), id);
    if (patch.title) { search.removeKind(id, 'title'); search.add(id, 'title', patch.title); }
  },
  /** Pin, archive, project: don't touch updated_at so the ordering isn't disturbed. */
  setFlags(id, patch) {
    const allowed = ['pinned', 'archived', 'project_id', 'project_auto', 'model', 'mem_seq', 'ctx_tokens', 'ctx_max', 'moved_to', 'parent_id', 'parent_kind', 'lineage_id'];
    const keys = Object.keys(patch).filter((k) => allowed.includes(k));
    if (!keys.length) return;
    db.prepare(`UPDATE sessions SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => patch[k]), id);
  },
  touch(id) { db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(now(), id); },
  /** Link a new version or copy to the session it came from; the family is the first session's id */
  link(id, parent, kind) {
    sessionsRepo.setFlags(id, { parent_id: parent.id, parent_kind: kind, lineage_id: parent.lineage_id || parent.id });
  },
  /** The whole family of a session (any member can be given): the first session and every version and copy, oldest first */
  family(id) {
    const s = sessionsRepo.get(id);
    if (!s) return [];
    const root = s.lineage_id || s.id;
    return db.prepare('SELECT * FROM sessions WHERE id = ? OR lineage_id = ? ORDER BY created_at').all(root, root);
  },
  /**
   * Where a session sits among its versions (null if it has none): n = its number in its version chain; head = where that chain starts
   * (the family's first session, or the copy it was continued from); for a copy, the session it was copied from; next = the version it continued in.
   * Titles are read now, so a renamed session shows its new name everywhere.
   */
  versionInfo(s, seen = new Set()) {
    if (!s || (!s.parent_id && !s.moved_to) || seen.has(s.id)) return null;
    seen.add(s.id);
    let n = 1, head = s;
    const chain = new Set([s.id]);
    while (head.parent_kind === 'version' && head.parent_id && !chain.has(head.parent_id)) {
      const p = verRow.get(head.parent_id);
      if (!p) break;
      chain.add(p.id); head = p; n++;
    }
    const parent = s.parent_id ? verRow.get(s.parent_id) : null;
    const next = s.moved_to ? verRow.get(s.moved_to) : null;
    return {
      n, kind: parent ? s.parent_kind : null, head_id: head.id, head_title: head.title,
      parent_id: parent?.id || null, parent_title: parent?.title || null,
      parent_n: parent && s.parent_kind === 'copy' ? sessionsRepo.versionInfo(parent, seen)?.n || null : parent ? n - 1 : null,
      next_id: next?.id || null, next_title: next?.title || null,
    };
  },
  addUsage(id, cost = 0, tokens = 0) {
    db.prepare('UPDATE sessions SET cost_usd = cost_usd + ?, tokens = tokens + ? WHERE id = ?').run(cost || 0, tokens || 0, id);
  },
  sdkCost(id, accountId) {
    const row = db.prepare('SELECT sdk_cost FROM sessions WHERE id = ?').get(id);
    try { return JSON.parse(row?.sdk_cost || '{}')[accountId]; } catch { return undefined; }
  },
  setSdkCost(id, accountId, total) {
    const row = db.prepare('SELECT sdk_cost FROM sessions WHERE id = ?').get(id);
    let map = {}; try { map = JSON.parse(row?.sdk_cost || '{}'); } catch { /* start from scratch if broken */ }
    map[accountId] = total;
    db.prepare('UPDATE sessions SET sdk_cost = ? WHERE id = ?').run(JSON.stringify(map), id);
  },
  /** Cost written to each session's turns since the given time ({ sessionId: $ }); for "today" totals */
  /** Overview: daily active session count over recent days, daily and monthly cost per account, sessions per project this week */
  usage(daysSince, weekSince, monthSince) {
    const day = "date(e.ts / 1000, 'unixepoch', 'localtime')";
    return {
      days: db.prepare(`SELECT ${day} d, COUNT(DISTINCT e.session_id) n FROM events e WHERE e.ts >= ? AND e.kind IN ('user', 'text', 'tool', 'result') GROUP BY d ORDER BY d`).all(daysSince),
      costByDay: db.prepare(`SELECT ${day} d, s.account_id a, SUM(json_extract(e.data, '$.cost')) c FROM events e JOIN sessions s ON s.id = e.session_id WHERE e.kind = 'result' AND e.ts >= ? GROUP BY d, a`).all(daysSince),
      monthByAccount: Object.fromEntries(db.prepare("SELECT s.account_id a, SUM(json_extract(e.data, '$.cost')) c FROM events e JOIN sessions s ON s.id = e.session_id WHERE e.kind = 'result' AND e.ts >= ? GROUP BY a").all(monthSince).map((r) => [r.a, r.c || 0])),
      weekByProject: db.prepare("SELECT s.project_id p, COUNT(DISTINCT e.session_id) n FROM events e JOIN sessions s ON s.id = e.session_id WHERE e.ts >= ? AND s.archived = 0 GROUP BY p ORDER BY n DESC").all(weekSince),
    };
  },
  costSince(ts) {
    const out = {};
    for (const r of db.prepare("SELECT session_id, SUM(json_extract(data, '$.cost')) c FROM events WHERE kind = 'result' AND ts >= ? GROUP BY session_id").all(ts)) out[r.session_id] = r.c || 0;
    return out;
  },
};

// ---------- Projects ----------
export const projectsRepo = {
  list: () => {
    // A new session opened after archiving brings the project back (from Terminal or AI Office, either way)
    db.exec(`UPDATE projects SET archived_at = NULL WHERE archived_at IS NOT NULL
             AND EXISTS (SELECT 1 FROM sessions s WHERE s.project_id = projects.id AND s.created_at > projects.archived_at)`);
    return projectsRepo.rows();
  },
  rows: () => db.prepare(`SELECT p.*, (SELECT COUNT(*) FROM sessions s WHERE s.project_id = p.id AND s.archived = 0) AS count
                          FROM projects p ORDER BY p.sort_order IS NULL, p.sort_order, p.name COLLATE NOCASE`).all(),
  /** The order the user set (those not in the list go last, by name) */
  reorder(ids) {
    const set = db.prepare('UPDATE projects SET sort_order = ? WHERE id = ?');
    db.exec('BEGIN');
    try { db.prepare('UPDATE projects SET sort_order = NULL').run(); ids.forEach((id, i) => set.run(i, id)); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; }
  },
  get: (id) => db.prepare('SELECT * FROM projects WHERE id = ?').get(id) || null,
  insert(p) {
    db.prepare('INSERT INTO projects (id, name, color, folder, created_at) VALUES (?, ?, ?, ?, ?)').run(p.id, p.name, p.color, p.folder ?? null, now());
    return projectsRepo.get(p.id);
  },
  /** folder: undefined = leave as is, null = back to default */
  update(id, { name, color, folder }) {
    const cur = projectsRepo.get(id);
    if (!cur) return null;
    db.prepare('UPDATE projects SET name = ?, color = ?, folder = ? WHERE id = ?').run(name ?? cur.name, color ?? cur.color, folder === undefined ? cur.folder : folder, id);
    return projectsRepo.get(id);
  },
  setArchived: (id, on) => db.prepare('UPDATE projects SET archived_at = ? WHERE id = ?').run(on ? now() : null, id).changes > 0,
  setSynced: (id, t) => db.prepare('UPDATE projects SET memory_synced_at = ? WHERE id = ?').run(t, id),
  remove(id) {
    db.prepare('UPDATE sessions SET project_id = NULL WHERE project_id = ?').run(id);
    db.prepare('DELETE FROM projects WHERE id = ?').run(id);
  },
};

// The old "Main memory" tables (memories, memory_summaries) are kept so no data is lost; AI Office no longer keeps its own memory.

export const externalRepo = {
  list: (sid) => db.prepare('SELECT * FROM external_events WHERE session_id = ? ORDER BY ord').all(sid).map((r) => ({ ...r, data: json(r.data) })),
  add(sid, { key, anchor, ord, data }) {
    db.prepare('INSERT OR IGNORE INTO external_events (session_id, key, anchor, ord, data, found_at) VALUES (?, ?, ?, ?, ?, ?)').run(sid, key, anchor ?? null, ord, JSON.stringify(data), now());
    const text = data.kind === 'user' || data.kind === 'text' ? data.text : data.kind === 'tool' ? `${data.name} ${data.input}` : null;
    if (text) search.add(sid, data.kind, String(text).slice(0, 20000));
  },
};

// ---------- Settings ----------
export const settingsRepo = {
  all: () => Object.fromEntries(db.prepare('SELECT key, value FROM settings').all().map((r) => [r.key, r.value])),
  set(key, value) {
    if (value == null || value === '') db.prepare('DELETE FROM settings WHERE key = ?').run(key);
    else db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value));
  },
};

// ---------- Events ----------
export const eventsRepo = {
  /** The session's first user message (for light jobs like project suggestions; without loading all events) */
  firstUserText(sid) {
    const r = db.prepare("SELECT json_extract(data, '$.text') t FROM events WHERE session_id = ? AND kind = 'user' ORDER BY seq LIMIT 1").get(sid);
    return r?.t || '';
  },
  nextSeq: (sid) => (db.prepare('SELECT MAX(seq) AS m FROM events WHERE session_id = ?').get(sid)?.m || 0) + 1,
  add(sid, ev) {
    db.prepare('INSERT INTO events (session_id, seq, ts, kind, data) VALUES (?, ?, ?, ?, ?)')
      .run(sid, ev.seq, ev.ts, ev.kind, JSON.stringify(ev));
    const text = ev.kind === 'user' || ev.kind === 'text' ? ev.text : ev.kind === 'tool' ? `${ev.name} ${ev.input}` : null;
    if (text) search.add(sid, ev.kind, text.slice(0, 20000));
  },
  list: (sid, after = 0) => db.prepare('SELECT data FROM events WHERE session_id = ? AND seq > ? ORDER BY seq').all(sid, after).map((r) => json(r.data)),
  recent: (sid) => db.prepare('SELECT data FROM events WHERE session_id = ? ORDER BY seq DESC LIMIT 30').all(sid).reverse().map(r => json(r.data)),
  count: (sid) => db.prepare('SELECT COUNT(*) AS c FROM events WHERE session_id = ?').get(sid).c,
};

// ---------- Search ----------
export const search = {
  add: (sid, kind, text) => db.prepare('INSERT INTO search (session_id, kind, text) VALUES (?, ?, ?)').run(sid, kind, text),
  removeKind: (sid, kind) => db.prepare('DELETE FROM search WHERE session_id = ? AND kind = ?').run(sid, kind),
  query(q, limit = 60) {
    const terms = q.trim().split(/\s+/).filter(Boolean).map((t) => `"${t.replace(/"/g, '""')}"*`);
    if (!terms.length) return [];
    return db.prepare(`SELECT session_id, kind, snippet(search, 2, '[[', ']]', '…', 14) AS snip, bm25(search) AS score
                       FROM search WHERE search MATCH ? ORDER BY score LIMIT ?`).all(terms.join(' AND '), limit * 4);
  },
};
