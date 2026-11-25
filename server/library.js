// Hafıza dosyaları listesi: araçların okuduğu Markdown dosyaları (CLAUDE.md, AGENTS.md, Claude Code hafızası, eklenen kaynaklar).
// Sadece okunur: tarama içeriği aramak için AI Office'in veritabanına kopyalar, dosyalara yazmaz, model çağırmaz.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { db, accountsRepo, projectsRepo, sessionsRepo, settingsRepo } from './db.js';
import { discoverMemoryFiles, hashText, foldText } from './library-sources.js';
import { matchPath, rulesContext } from './places.js';

db.exec(`CREATE TABLE IF NOT EXISTS library_files (
 id TEXT PRIMARY KEY,path TEXT NOT NULL,name TEXT NOT NULL,scope TEXT NOT NULL,manual_scope TEXT,
 sources TEXT NOT NULL,content TEXT NOT NULL,hash TEXT NOT NULL,extracted_hash TEXT,decisions TEXT NOT NULL DEFAULT '[]',
 mtime INTEGER NOT NULL,missing INTEGER NOT NULL DEFAULT 0,error TEXT,model TEXT);
`);
export const libraryJob = { running: false, phase: '', added: 0, changed: 0, errors: [], finishedAt: null };
let controller = null;
const rows = () => db.prepare('SELECT * FROM library_files ORDER BY mtime DESC').all();
const get = (id) => db.prepare('SELECT * FROM library_files WHERE id=?').get(id);
// Dosyanın projesi: bulunduğu yer (projelerin yerleri ve kök klasör; oturumlarla aynı kural, places.js) > taramadaki tahmin.
let rulesCache = { at: 0, ctx: null };
const rules = () => { if (Date.now() - rulesCache.at > 2000) rulesCache = { at: Date.now(), ctx: rulesContext() }; return rulesCache.ctx; };
const validScope = (s) => ['general', 'unassigned'].includes(s) || !!projectsRepo.get(s);
const scopeOf = (r) => {
  if (r.scope === 'general') return 'general';
  return matchPath(path.dirname(r.path), null, rules()) || (validScope(r.scope) ? r.scope : 'unassigned');
};
const scopeName = (s) => (s === 'general' ? 'General' : s === 'unassigned' ? 'Unassigned' : projectsRepo.get(s)?.name || 'Unassigned');
const customSources = () => JSON.parse(settingsRepo.all().library_sources || '[]');
export function librarySources() { return { custom: customSources(), roots: JSON.parse(settingsRepo.all().library_roots || '[]') }; }
export function addLibrarySource(input) {
  if (libraryJob.running) throw new Error('Wait for the scan to finish');
  const expanded = String(input || '').trim().replace(/^~(?=\/|$)/, os.homedir());
  if (!path.isAbsolute(expanded)) throw new Error('Enter an absolute folder or Markdown file path');
  const real = fs.realpathSync(expanded), st = fs.statSync(real);
  if (!st.isDirectory() && !(st.isFile() && /\.md$/i.test(real))) throw new Error('Choose a folder or a Markdown file');
  settingsRepo.set('library_sources', JSON.stringify([...new Set([...customSources(), real])])); return librarySources();
}
export function removeLibrarySource(input) {
  if (libraryJob.running) throw new Error('Wait for the scan to finish');
  settingsRepo.set('library_sources', JSON.stringify(customSources().filter((p) => p !== input))); return librarySources();
}

export async function scanLibrary(discover = discoverMemoryFiles) {
  const ctx = rulesContext();
  const result = await discover({ projects: projectsRepo.list(), sessions: sessionsRepo.list(-1), accounts: accountsRepo.list(), custom: customSources(), resolve: (cwd) => matchPath(cwd, null, ctx) });
  const seen = new Set();
  libraryJob.errors.push(...result.errors); settingsRepo.set('library_roots', JSON.stringify(result.roots));
  for (const f of result.files) {
    if (controller?.signal.aborted) throw new Error('Stopped');
    seen.add(f.id);
    try {
      if (f.size > 5 * 1024 * 1024) throw new Error('File exceeds 5 MB');
      const content = await fs.promises.readFile(f.file, 'utf8'), hash = hashText(content), prev = get(f.id);
      if (!prev) libraryJob.added++; else if (prev.hash !== hash) libraryJob.changed++;
      db.prepare(`INSERT INTO library_files(id,path,name,scope,sources,content,hash,mtime) VALUES(?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET path=excluded.path,name=excluded.name,scope=excluded.scope,sources=excluded.sources,
        content=excluded.content,hash=excluded.hash,mtime=excluded.mtime,missing=0,error=NULL`)
        .run(f.id, f.file, f.name, f.scope, JSON.stringify(f.sources), content, hash, f.mtime);
    } catch (e) { libraryJob.errors.push(`${f.path}: ${e.message}`); if (get(f.id)) db.prepare('UPDATE library_files SET missing=1,error=? WHERE id=?').run('Source could not be read; cached copy only', f.id); }
  }
  // Yarım kalan tarama ilgisiz dosyaları "kayıp" göstermesin
  if (!result.errors.length) for (const r of rows()) if (!seen.has(r.id)) db.prepare('UPDATE library_files SET missing=1 WHERE id=?').run(r.id);
  settingsRepo.set('library_refreshed', String(Date.now()));
}
/** Dosyaları tara (ücretsiz, model yok). quiet: arka plan taraması; başka tarama sürüyorsa sessizce vazgeçer. */
export function startLibraryRefresh({ quiet = false } = {}) {
  if (libraryJob.running) { if (quiet) return libraryJob; throw new Error('A scan is already running'); }
  controller = new AbortController();
  Object.assign(libraryJob, { running: true, quiet, phase: 'Finding Markdown files', added: 0, changed: 0, errors: [], finishedAt: null });
  (async () => {
    try { await scanLibrary(); } catch (e) { libraryJob.errors.push(e.message); }
    finally { libraryJob.running = false; libraryJob.phase = ''; libraryJob.finishedAt = Date.now(); controller = null; }
  })();
  return libraryJob;
}
export function stopLibraryRefresh() { controller?.abort(); return libraryJob; }
export function libraryDetail(id) { const r = get(id); if (!r) return null; return { ...r, scope: scopeOf(r), scope_name: scopeName(scopeOf(r)), sources: JSON.parse(r.sources) }; }
export function libraryList({ q = '', scope = 'all', offset = 0 } = {}) {
  const all = rows(), terms = foldText(q).split(/\s+/).filter(Boolean);
  const matches = (t) => terms.every((term) => foldText(t).includes(term));
  const items = all.filter((r) => scope === 'all' || scopeOf(r) === scope).filter((r) => matches(`${r.name} ${r.path} ${r.content}`)).map((r) => {
    const { content, decisions, extracted_hash, manual_scope, model, ...rest } = r;
    const lines = content.split('\n'), hit = terms.length ? lines.findIndex((line) => terms.some((t) => foldText(line).includes(t))) : -1;
    return { ...rest, scope: scopeOf(r), scope_name: scopeName(scopeOf(r)), sources: JSON.parse(r.sources), hit: hit >= 0 ? { line: hit + 1, text: lines[hit].slice(0, 400) } : null };
  });
  const counts = { all: all.length, general: all.filter((r) => scopeOf(r) === 'general').length, unassigned: all.filter((r) => scopeOf(r) === 'unassigned').length };
  const start = Math.max(0, Number(offset) || 0);
  return { items: items.slice(start, start + 50), total: items.length, counts, projects: projectsRepo.list(), refreshed_at: Number(settingsRepo.all().library_refreshed) || null, job: libraryJob };
}
