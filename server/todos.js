// To-do: kullanıcının kendi yapacağı basit işler. Sadece elle doldurulur (ajanlar yazmaz; Later'dan ayrı).
// AI Office'in veritabanında durur, kullanıcının klasörlerine ya da not dosyalarına bir şey yazılmaz.
import crypto from 'node:crypto';
import { db, now } from './db.js';

db.exec(`CREATE TABLE IF NOT EXISTS todos (
  id          TEXT PRIMARY KEY,
  text        TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  done_at     INTEGER              -- null = açık
)`);
// Önemli işaretli maddeler açıkların en üstünde
if (!db.prepare('PRAGMA table_info(todos)').all().some((c) => c.name === 'important')) db.exec('ALTER TABLE todos ADD COLUMN important INTEGER NOT NULL DEFAULT 0');
// İsteğe bağlı proje (Plan'da "↗ proje", proje sayfasının Plan sekmesinde listelenir); proje silinirse madde projesiz görünür
if (!db.prepare('PRAGMA table_info(todos)').all().some((c) => c.name === 'project_id')) db.exec('ALTER TABLE todos ADD COLUMN project_id TEXT');
const pid = (v) => (v && /^[\w-]{1,64}$/.test(String(v)) ? String(v) : null);

export const TODO_MAX = 300;
export const DONE_DAYS = 30; // yapılanlar bu kadar gün listelenir; daha eskiler silinmez, sadece gösterilmez
const clean = (t) => String(t ?? '').replace(/\s+/g, ' ').trim().slice(0, TODO_MAX);

export const todosRepo = {
  /** Açıklar: önemliler önde, sonra en yeni önde; yapılanlar son DONE_DAYS gün, en son yapılan önde */
  list() {
    return db.prepare(`SELECT * FROM todos WHERE done_at IS NULL OR done_at > ?
      ORDER BY done_at IS NOT NULL, CASE WHEN done_at IS NULL THEN important ELSE 0 END DESC, COALESCE(done_at, created_at) DESC`).all(now() - DONE_DAYS * 864e5);
  },
  get: (id) => db.prepare('SELECT * FROM todos WHERE id = ?').get(String(id)) || null,
  add(text, important = false, project = null) {
    const t = clean(text);
    if (!t) return null;
    const row = { id: crypto.randomBytes(6).toString('hex'), text: t, created_at: now(), done_at: null, important: important ? 1 : 0, project_id: pid(project) };
    db.prepare('INSERT INTO todos (id, text, created_at, done_at, important, project_id) VALUES (?, ?, ?, ?, ?, ?)').run(row.id, row.text, row.created_at, row.done_at, row.important, row.project_id);
    return row;
  },
  /** { text }, { done: true|false }, { important: true|false } ve/veya { project_id: id|null } */
  update(id, { text, done, important, project_id } = {}) {
    const cur = this.get(id);
    if (!cur) return null;
    if (text !== undefined) { const t = clean(text); if (!t) return null; cur.text = t; }
    if (done !== undefined) cur.done_at = done ? (cur.done_at || now()) : null;
    if (important !== undefined) cur.important = important ? 1 : 0;
    if (project_id !== undefined) cur.project_id = pid(project_id);
    db.prepare('UPDATE todos SET text = ?, done_at = ?, important = ?, project_id = ? WHERE id = ?').run(cur.text, cur.done_at, cur.important, cur.project_id ?? null, cur.id);
    return cur;
  },
  /** Silinen satırı döner (Undo onu restore ile geri koyar) */
  remove(id) {
    const cur = this.get(id);
    if (cur) db.prepare('DELETE FROM todos WHERE id = ?').run(cur.id);
    return cur;
  },
  restore(row) {
    const t = clean(row?.text), id = String(row?.id || '');
    if (!t || !/^[0-9a-f]{12}$/.test(id) || this.get(id)) return null;
    const created = Number(row.created_at) || now(), done = row.done_at ? Number(row.done_at) : null;
    db.prepare('INSERT INTO todos (id, text, created_at, done_at, important, project_id) VALUES (?, ?, ?, ?, ?, ?)').run(id, t, created, done, row.important ? 1 : 0, pid(row.project_id));
    return this.get(id);
  },
};
