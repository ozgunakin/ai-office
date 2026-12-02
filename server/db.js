// SQLite (node:sqlite) — hesaplar, oturumlar, oturum olayları ve arama indeksi.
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
    config_dir  TEXT,                       -- CLAUDE_CONFIG_DIR / CODEX_HOME; null = varsayılan
    is_default  INTEGER NOT NULL DEFAULT 0,
    enabled     INTEGER NOT NULL DEFAULT 1,
    meta        TEXT NOT NULL DEFAULT '{}', -- e-posta, plan, son limit bilgisi vb.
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
    permission    TEXT,                     -- Claude izin modu ya da Codex sandbox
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
    project_id      TEXT,                   -- null = genel hafıza
    kind            TEXT NOT NULL DEFAULT 'fact', -- decision | fact | preference
    text            TEXT NOT NULL,
    source_session  TEXT,                   -- hangi oturumdan çıkarıldı (elle eklendiyse null)
    created_at      INTEGER NOT NULL,
    updated_at      INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS memory_summaries (
    scope       TEXT PRIMARY KEY,           -- '' = genel, aksi halde proje id
    content     TEXT NOT NULL,              -- Markdown özet
    sources     TEXT NOT NULL DEFAULT '[]', -- okunan dosyalar
    model       TEXT,
    edited      INTEGER NOT NULL DEFAULT 0, -- kullanıcı elle düzenledi mi
    updated_at  INTEGER NOT NULL
  );

  -- Uygulama dışında (Terminal, VS Code, masaüstü) yazılıp sağlayıcının geçmiş dosyasında bulunan mesajlar
  CREATE TABLE IF NOT EXISTS external_events (
    session_id  TEXT NOT NULL,
    key         TEXT NOT NULL,              -- tool:<id> | res:<id> | text:<hash> | user:<hash>
    anchor      TEXT,                       -- hemen öncesindeki bilinen olayın anahtarı (null = sona)
    ord         INTEGER NOT NULL,           -- bulunma sırası
    data        TEXT NOT NULL,
    found_at    INTEGER NOT NULL,
    PRIMARY KEY (session_id, key)
  );

  CREATE TABLE IF NOT EXISTS settings (
    key    TEXT PRIMARY KEY,
    value  TEXT
  );
`);

// Sonradan eklenen kolonlar (mevcut veritabanlarını bozmadan)
const columns = (t) => db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
const sessionCols = columns('sessions');
if (!sessionCols.includes('project_id')) db.exec('ALTER TABLE sessions ADD COLUMN project_id TEXT');
if (!sessionCols.includes('pinned')) db.exec('ALTER TABLE sessions ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0');
if (!sessionCols.includes('archived')) db.exec('ALTER TABLE sessions ADD COLUMN archived INTEGER NOT NULL DEFAULT 0');
if (!sessionCols.includes('model')) db.exec('ALTER TABLE sessions ADD COLUMN model TEXT'); // null = hesabın varsayılanı
if (!sessionCols.includes('mem_seq')) db.exec('ALTER TABLE sessions ADD COLUMN mem_seq INTEGER NOT NULL DEFAULT 0'); // hafızaya işlenen son olay
if (!sessionCols.includes('memory')) db.exec('ALTER TABLE sessions ADD COLUMN memory TEXT'); // oturuma verilen hafıza (başlangıçtaki hali)
if (!columns('memories').includes('source_file')) db.exec('ALTER TABLE memories ADD COLUMN source_file TEXT'); // içe aktarılan not dosyası
if (!sessionCols.includes('ctx_tokens')) db.exec('ALTER TABLE sessions ADD COLUMN ctx_tokens INTEGER'); // bağlamın dolu kısmı (son turdan)
if (!sessionCols.includes('ctx_max')) db.exec('ALTER TABLE sessions ADD COLUMN ctx_max INTEGER');
// Claude SDK'nın total_cost_usd'si hesap (config klasörü) başına oturumun birikmiş toplamı; yeni süreçte de devam eder.
// Son görülen toplam burada tutulur ({ hesapId: toplam }), turun maliyeti = yeni toplam - bu değer.
if (!sessionCols.includes('sdk_cost')) db.exec('ALTER TABLE sessions ADD COLUMN sdk_cost TEXT');
if (!columns('projects').includes('folder')) db.exec('ALTER TABLE projects ADD COLUMN folder TEXT'); // null = varsayılan klasör + proje adı
// Yerler (places.js): oturumun branch'i, dokunduğu dosyalar ve projenin kurallarla mı (1) yoksa elle mi (0) atandığı
if (!sessionCols.includes('branch')) db.exec('ALTER TABLE sessions ADD COLUMN branch TEXT');
if (!sessionCols.includes('touched')) db.exec("ALTER TABLE sessions ADD COLUMN touched TEXT NOT NULL DEFAULT '[]'");
// Proje arşivi: arşivlendiği an; o projede sonradan yeni oturum açılırsa proje kendiliğinden arşivden çıkar (projectsRepo.list)
if (!columns('projects').includes('archived_at')) db.exec('ALTER TABLE projects ADD COLUMN archived_at INTEGER');
if (!columns('projects').includes('sort_order')) db.exec('ALTER TABLE projects ADD COLUMN sort_order INTEGER'); // kullanıcının sırası (null = sona, ada göre)
// Projenin hafızası en son ne zaman ana klasörde birleştirildi ("Sync project memory"; sonrasında değişen notlar sayılır)
if (!columns('projects').includes('memory_synced_at')) db.exec('ALTER TABLE projects ADD COLUMN memory_synced_at INTEGER');
// origin 'app': başka bir uygulamada açılmış oturum; adı (Conductor, AI Office, Cowork…), bilinmiyorsa null ("Other app")
if (!sessionCols.includes('app')) db.exec('ALTER TABLE sessions ADD COLUMN app TEXT');
if (!sessionCols.includes('project_auto'))db.exec('ALTER TABLE sessions ADD COLUMN project_auto INTEGER NOT NULL DEFAULT 0');
// Bağlamı yeni oturuma aktarılan oturum: yeni oturumun id'si ("Moved" etiketi, War Room Latest'te görünmez)
if (!sessionCols.includes('moved_to')) {
  db.exec('ALTER TABLE sessions ADD COLUMN moved_to TEXT');
  // Önceki aktarımlar: yeni oturumun ilk olayı devir notu; kaynak `from` alanı, yoksa aynı başlıklı en yakın eski oturum
  const firsts = db.prepare(`SELECT s.id, s.title, s.created_at, json_extract(e.data, '$.from') f FROM sessions s
    JOIN events e ON e.session_id = s.id AND e.seq = (SELECT MIN(seq) FROM events WHERE session_id = s.id)
    WHERE e.kind = 'info' AND (json_extract(e.data, '$.text') LIKE 'Taken over from%' OR json_extract(e.data, '$.text') LIKE 'Continued from%')`).all();
  for (const r of firsts) {
    const src = r.f || db.prepare('SELECT id FROM sessions WHERE title = ? AND id != ? AND created_at < ? ORDER BY created_at DESC LIMIT 1').get(r.title, r.id, r.created_at)?.id;
    if (src) db.prepare('UPDATE sessions SET moved_to = ? WHERE id = ? AND moved_to IS NULL').run(r.id, src);
  }
}

export const now = () => Date.now();
export const json = (s, fallback = {}) => { try { return JSON.parse(s); } catch { return fallback; } };

// ---------- Hesaplar ----------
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

// ---------- Oturumlar ----------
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
  /** touch=false: updated_at'e dokunma (içe aktarma gibi işlerde sıralama bozulmasın). */
  update(id, patch, { touch = true } = {}) {
    const keys = Object.keys(patch);
    if (!keys.length) return;
    const sets = keys.map((k) => `${k} = ?`).join(', ');
    if (touch) db.prepare(`UPDATE sessions SET ${sets}, updated_at = ? WHERE id = ?`).run(...keys.map((k) => patch[k]), now(), id);
    else db.prepare(`UPDATE sessions SET ${sets} WHERE id = ?`).run(...keys.map((k) => patch[k]), id);
    if (patch.title) { search.removeKind(id, 'title'); search.add(id, 'title', patch.title); }
  },
  /** Sabitleme, arşiv, proje: sıralamayı bozmasın diye updated_at'e dokunmaz. */
  setFlags(id, patch) {
    const allowed = ['pinned', 'archived', 'project_id', 'project_auto', 'model', 'mem_seq', 'ctx_tokens', 'ctx_max', 'moved_to'];
    const keys = Object.keys(patch).filter((k) => allowed.includes(k));
    if (!keys.length) return;
    db.prepare(`UPDATE sessions SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => patch[k]), id);
  },
  touch(id) { db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(now(), id); },
  addUsage(id, cost = 0, tokens = 0) {
    db.prepare('UPDATE sessions SET cost_usd = cost_usd + ?, tokens = tokens + ? WHERE id = ?').run(cost || 0, tokens || 0, id);
  },
  sdkCost(id, accountId) {
    const row = db.prepare('SELECT sdk_cost FROM sessions WHERE id = ?').get(id);
    try { return JSON.parse(row?.sdk_cost || '{}')[accountId]; } catch { return undefined; }
  },
  setSdkCost(id, accountId, total) {
    const row = db.prepare('SELECT sdk_cost FROM sessions WHERE id = ?').get(id);
    let map = {}; try { map = JSON.parse(row?.sdk_cost || '{}'); } catch { /* bozuksa sıfırdan */ }
    map[accountId] = total;
    db.prepare('UPDATE sessions SET sdk_cost = ? WHERE id = ?').run(JSON.stringify(map), id);
  },
  /** Verilen andan beri her oturumun turlarına yazılan maliyet ({ oturumId: $ }); "bugün" hesapları için */
  /** Overview: son günlerde günlük hareketli oturum sayısı, hesap başına günlük ve aylık maliyet, bu hafta proje başına oturum */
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

// ---------- Projeler ----------
export const projectsRepo = {
  list: () => {
    // Arşivden sonra açılan yeni oturum projeyi geri getirir (Terminal'den ya da AI Office'ten, fark etmez)
    db.exec(`UPDATE projects SET archived_at = NULL WHERE archived_at IS NOT NULL
             AND EXISTS (SELECT 1 FROM sessions s WHERE s.project_id = projects.id AND s.created_at > projects.archived_at)`);
    return projectsRepo.rows();
  },
  rows: () => db.prepare(`SELECT p.*, (SELECT COUNT(*) FROM sessions s WHERE s.project_id = p.id AND s.archived = 0) AS count
                          FROM projects p ORDER BY p.sort_order IS NULL, p.sort_order, p.name COLLATE NOCASE`).all(),
  /** Kullanıcının verdiği sıra (listede olmayanlar sona, ada göre) */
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
  /** folder: undefined = dokunma, null = varsayılana dön */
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

// Eski "Main memory" tabloları (memories, memory_summaries) veri kaybolmasın diye duruyor; AI Office artık kendi hafızasını tutmuyor.

export const externalRepo = {
  list: (sid) => db.prepare('SELECT * FROM external_events WHERE session_id = ? ORDER BY ord').all(sid).map((r) => ({ ...r, data: json(r.data) })),
  add(sid, { key, anchor, ord, data }) {
    db.prepare('INSERT OR IGNORE INTO external_events (session_id, key, anchor, ord, data, found_at) VALUES (?, ?, ?, ?, ?, ?)').run(sid, key, anchor ?? null, ord, JSON.stringify(data), now());
    const text = data.kind === 'user' || data.kind === 'text' ? data.text : data.kind === 'tool' ? `${data.name} ${data.input}` : null;
    if (text) search.add(sid, data.kind, String(text).slice(0, 20000));
  },
};

// ---------- Ayarlar ----------
export const settingsRepo = {
  all: () => Object.fromEntries(db.prepare('SELECT key, value FROM settings').all().map((r) => [r.key, r.value])),
  set(key, value) {
    if (value == null || value === '') db.prepare('DELETE FROM settings WHERE key = ?').run(key);
    else db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value));
  },
};

// ---------- Olaylar ----------
export const eventsRepo = {
  /** Oturumun ilk kullanıcı mesajı (proje önerisi gibi hafif işler için; tüm olayları yüklemeden) */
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

// ---------- Arama ----------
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
