// Preview panel versions: whenever a session writes an HTML page (Write / Edit / Codex "Edit files") a copy of the content is kept.
// Turn-start git snapshots (changes.js) are not enough: drafts often live in ignored folders or outside the repo.
// Copies live in the AI Office database; nothing is written to the user's folder or added to the session.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { db, now, sessionsRepo } from './db.js';
import { eventHooks } from './live.js';

db.exec(`CREATE TABLE IF NOT EXISTS page_versions (
  id          TEXT PRIMARY KEY,
  session_id  TEXT NOT NULL,
  path        TEXT NOT NULL,              -- real absolute path
  hash        TEXT NOT NULL,
  size        INTEGER NOT NULL,
  content     TEXT NOT NULL,
  created_at  INTEGER NOT NULL
)`);
db.exec('CREATE INDEX IF NOT EXISTS page_versions_sp ON page_versions (session_id, path, created_at)');

export const PAGE = /\.html?$/i;
const MAX_SIZE = 2 * 1024 * 1024;
const KEEP = 40; // at most this many versions per page
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'Edit files']);

/** HTML pages written by a tool event */
export function pagePaths(ev) {
  if (!WRITE_TOOLS.has(ev.name)) return [];
  const list = ev.name === 'Edit files' ? String(ev.summary || '').split(', ') : [ev.summary];
  return [...new Set(list.filter((p) => p && PAGE.test(p)))].slice(0, 6);
}

/** Path given by the session (absolute, ~/… or relative to the session folder) → real absolute path; else null */
export function resolvePage(session, p, home = os.homedir()) {
  const raw = String(p || '').replace(/^~(?=\/)/, home);
  const cwd = session.mode === 'agent' ? session.cwd : null;
  if (!raw || (!path.isAbsolute(raw) && !cwd)) return null;
  try { return fs.realpathSync(path.resolve(cwd || '/', raw)); } catch { return null; }
}

/**
 * Is this an app's entry page (like AI Office's or a Vite project's index.html): loads module scripts from its own folder,
 * so it does not work in the preview without its server. Standalone drafts (inline scripts, CDN) do not count.
 */
export function isAppShell(html) {
  for (const m of String(html || '').matchAll(/<script\b([^>]*)>/gi)) {
    if (/\btype\s*=\s*["']?module\b/i.test(m[1]) && /\bsrc\s*=\s*["']?(?!https?:|\/\/|data:)[^\s"'>]/i.test(m[1])) return true;
  }
  return false;
}

const hashOf = (buf) => crypto.createHash('sha256').update(buf).digest('hex').slice(0, 24);
function read(file) {
  try {
    const st = fs.statSync(file);
    return st.isFile() && st.size <= MAX_SIZE ? fs.readFileSync(file) : null;
  } catch { return null; }
}

/** Save the page's current state as a version (not if identical to the last version). Version id or null. */
export function capture(session, p) {
  const file = resolvePage(session, p);
  if (!file || !PAGE.test(file)) return null;
  const buf = read(file);
  if (!buf) return null;
  const hash = hashOf(buf);
  const last = db.prepare('SELECT hash FROM page_versions WHERE session_id = ? AND path = ? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(session.id, file);
  if (last?.hash === hash) return null;
  const id = crypto.randomUUID();
  db.prepare('INSERT INTO page_versions (id, session_id, path, hash, size, content, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, session.id, file, hash, buf.length, buf.toString('utf8'), now());
  db.prepare(`DELETE FROM page_versions WHERE id IN (SELECT id FROM page_versions WHERE session_id = ? AND path = ?
    ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?)`).run(session.id, file, KEEP);
  return id;
}

// Which pages were written between a tool call and its result (tool id -> session, paths); copied if the result succeeded
const pending = new Map();
eventHooks.add((l, e) => {
  if (e.kind === 'tool' && e.id) {
    const paths = pagePaths(e);
    if (!paths.length) return;
    pending.set(e.id, { sid: l.id, paths });
    if (pending.size > 500) pending.delete(pending.keys().next().value);
  } else if (e.kind === 'tool_result' && pending.has(e.toolUseId)) {
    const { sid, paths } = pending.get(e.toolUseId);
    pending.delete(e.toolUseId);
    if (e.isError) return;
    const s = sessionsRepo.get(sid);
    if (s) for (const p of paths) capture(s, p);
  }
});

export function registerPageVersions(app, { wrap, fail, files }) {
  const sess = (req) => { const s = sessionsRepo.get(req.params.id); if (!s) throw fail(404, 'Session not found'); return s; };
  const baseOf = (s, file) => { try { return files.link(s, file).replace(/[^/]*$/, ''); } catch { return null; } };

  // The page's versions + link to the current state. files.link also does the permission check (session folder, home folder, temp folder).
  app.get('/api/sessions/:id/page-versions', wrap(async (req, res) => {
    const s = sess(req);
    const p = String(req.query.path || '');
    if (!PAGE.test(p)) throw fail(400, 'Only HTML pages have a preview');
    const url = files.link(s, p);
    const file = resolvePage(s, p);
    const buf = read(file);
    const cur = buf ? hashOf(buf) : null;
    const rows = db.prepare('SELECT id, hash, size, created_at FROM page_versions WHERE session_id = ? AND path = ? ORDER BY created_at, rowid').all(s.id, file);
    res.json({ path: file, url, app: isAppShell(buf), versions: rows.map((r) => ({ id: r.id, size: r.size, at: r.created_at, current: r.hash === cur })) });
  }));

  // Content of an old version; the browser opens it in a sandboxed frame with relative files coming from the current folder
  app.get('/api/sessions/:id/page-versions/:vid', wrap(async (req, res) => {
    const s = sess(req);
    const r = db.prepare('SELECT path, content FROM page_versions WHERE id = ? AND session_id = ?').get(req.params.vid, s.id);
    if (!r) throw fail(404, 'Version not found');
    res.json({ html: r.content, base: baseOf(s, r.path), name: path.basename(r.path) });
  }));
}
