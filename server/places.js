// Places: sessions, wherever they were opened (Terminal, VS Code, Claude desktop, Codex, AI Office), are found from the tools' own records
// and linked to their project. Records are only read; nothing is written to the tools' files, no model is called.
// Project = places (project folder + added folders/repos, optional branch) + root folder (Settings → Projects folder).
// The folder a session was opened in decides its project; for those opened in the home folder, the files it touched. A manually assigned project never changes.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { DatabaseSync } from 'node:sqlite';

import { db, DATA_DIR, accountsRepo, projectsRepo, sessionsRepo, settingsRepo, json } from './db.js';
import { isNoiseText, isProviderContext, previewText } from './text.js';
import { IS_WIN, fromGit, isTempDir } from './platform.js';

const HOME = os.homedir();
db.exec(`
  CREATE TABLE IF NOT EXISTS found_files (
    file        TEXT PRIMARY KEY,   -- provider's log file
    sig         TEXT NOT NULL,      -- size:mtime (unchanged files are not re-read)
    session_id  TEXT,               -- linked session (none: empty or another app's log)
    title       TEXT                -- title from the scan (not overwritten if the user renamed it)
  );
  CREATE TABLE IF NOT EXISTS project_places (
    project_id  TEXT NOT NULL,
    path        TEXT NOT NULL,      -- folder or repo root
    branch      TEXT NOT NULL DEFAULT '', -- '' = any branch; otherwise branches starting with this prefix
    created_at  INTEGER NOT NULL,
    PRIMARY KEY (project_id, path, branch)
  );
`);

if (!db.prepare('PRAGMA table_info(found_files)').all().some((c) => c.name === 'root_id')) db.exec('ALTER TABLE found_files ADD COLUMN root_id TEXT');
// Sessions from other apps are imported too: previously skipped files are read again once
if (!settingsRepo.all().scan_apps) { db.exec('DELETE FROM found_files WHERE session_id IS NULL'); settingsRepo.set('scan_apps', '1'); }

export const ORIGINS = { office: 'AI Office', imported: 'Imported', terminal: 'Terminal', vscode: 'VS Code', desktop: 'Desktop app', app: 'Other app' };
// The entrypoint Claude Code writes to the record → where it was opened. The SDK (sdk-ts / sdk-py) doesn't write the app name: it is found from the folder or from
// another AI Office's records on the same Mac (applyFound), otherwise "Other app". Empty entrypoints (old records) are skipped.
const CLAUDE_ENTRY = { cli: 'terminal', 'claude-vscode': 'vscode', 'claude-desktop': 'desktop' };
const CLAUDE_APPS = { 'local-agent': 'Cowork', 'claude-code-github-action': 'GitHub Action', 'sdk-cli': 'claude -p', 'sdk-ts': null, 'sdk-py': null, mcp: null };
const pretty = (s) => { const t = String(s).replace(/[_-]+/g, ' ').trim(); return t ? t[0].toUpperCase() + t.slice(1) : null; };
/** { origin, app } from a Claude record's entrypoint; origin null if empty (skipped) */
export function claudeSource(entry = '') {
  if (!entry) return { origin: null, app: null };
  if (CLAUDE_ENTRY[entry]) return { origin: CLAUDE_ENTRY[entry], app: null };
  return { origin: 'app', app: entry in CLAUDE_APPS ? CLAUDE_APPS[entry] : pretty(entry) };
}
/** { origin, app } from Codex's originator/source. SDK → unknown app; an unrecognised originator is the app's own name. */
export function codexSource(originator = '', source = '') {
  if (/sdk/.test(originator)) return { origin: 'app', app: null };
  if (originator === 'ai_office') return { origin: 'app', app: 'AI Office' };
  if (/desktop/.test(originator)) return { origin: 'desktop', app: null };
  if (/vscode/.test(originator) || source === 'vscode') return { origin: 'vscode', app: null };
  if (!originator || /cli|tui|exec/.test(originator)) return { origin: 'terminal', app: null };
  return { origin: 'app', app: pretty(originator) };
}
// Apps' working folders (used to recognise them when the record has no name)
const APP_FOLDERS = [['Conductor', path.join(HOME, 'conductor', 'workspaces')]];
export function appFromCwd(cwd) {
  return APP_FOLDERS.find(([, dir]) => cwd === dir || String(cwd || '').startsWith(dir + path.sep))?.[0] || null;
}
// Another AI Office on the same Mac (e.g. a second install): its sessions are in its records; read-only, ignored if it can't be opened
const otherOffices = new Map();
/** The other AI Office's database stays open during the scan and is closed after (Windows locks open files: that install couldn't delete or move it) */
export function closeOtherOffices() {
  for (const d of otherOffices.values()) { try { d.close(); } catch { /* off */ } }
  otherOffices.clear();
}
function otherOfficeHas(provider, sid) {
  const mine = (() => { try { return fs.realpathSync(DATA_DIR); } catch { return DATA_DIR; } })();
  for (const dir of [path.join(HOME, '.ai-office'), path.join(HOME, '.ai-office-dev')]) {
    let real; try { real = fs.realpathSync(dir); } catch { continue; }
    if (real === mine || !exists(path.join(real, 'office.db'))) continue;
    try {
      if (!otherOffices.has(real)) otherOffices.set(real, new DatabaseSync(path.join(real, 'office.db'), { readOnly: true }));
      if (otherOffices.get(real).prepare("SELECT 1 FROM sessions WHERE provider = ? AND provider_sid = ? AND origin = 'office'").get(provider, sid)) return true;
    } catch { /* another version's schema or a locked file */ }
  }
  return false;
}
const NOISE = /^\s*<(system-reminder|local-command-|command-|user-prompt-submit-hook|task-notification)/;
const FILE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const PATCH_FILE = /\*\*\* (?:Update|Add|Delete) File: (.+?)(?=\\n|\\r|\\"|"|$)/g;
const MAX_FILES = 100;

// ---------- Record readers (take a line stream; tests can pass an array) ----------
const blockText = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.filter((b) => b.type === 'text' || b.type === 'input_text' || b.type === 'output_text').map((b) => b.text || '').join('\n') : '');
const stamp = (m, ts) => { if (!ts) return; m.created = m.created ? Math.min(m.created, ts) : ts; m.updated = Math.max(m.updated, ts); };
const newMeta = () => ({ rootId: '', sid: '', cwd: '', branch: '', origin: null, app: null, title: '', aiTitle: '', summary: '', first: '', last: '', created: 0, updated: 0, users: 0, files: new Set() });

/** Claude Code session file (~/.claude/projects/<folder>/<id>.jsonl) */
export async function readClaude(lines) {
  const m = newMeta();
  let entry = '';
  for await (const line of lines) {
    if (!line) continue;
    let d; try { d = JSON.parse(line); } catch { continue; }
    stamp(m, Date.parse(d.timestamp) || 0);
    if (d.type === 'custom-title') { m.title = d.customTitle || m.title; continue; }
    if (d.type === 'ai-title') { m.aiTitle = d.aiTitle || m.aiTitle; continue; }
    if (d.type === 'summary') { m.summary ||= d.summary || ''; continue; }
    if ((d.type !== 'user' && d.type !== 'assistant') || d.isSidechain || d.isMeta || d.parent_tool_use_id) continue;
    m.sid ||= d.sessionId || '';
    m.cwd ||= d.cwd || '';
    entry ||= d.entrypoint || '';
    if (d.gitBranch && d.gitBranch !== 'HEAD') m.branch = d.gitBranch;
    const content = d.message?.content;
    if (d.type === 'user') {
      // Root of the conversation: when Claude forks/resumes a session it copies the history into a new file with the same message ids
      if (d.parentUuid === null && d.uuid) m.rootId ||= d.uuid;
      const text = blockText(content).trim();
      if (text && !NOISE.test(text)) { m.users++; m.first ||= text; }
    } else if (Array.isArray(content)) {
      for (const b of content) {
        if (b.type === 'text' && b.text?.trim() && !isNoiseText(b.text)) m.last = b.text;
        if (b.type === 'tool_use' && FILE_TOOLS.has(b.name) && m.files.size < MAX_FILES) { const p = b.input?.file_path || b.input?.notebook_path; if (p) m.files.add(p); }
      }
    }
  }
  Object.assign(m, claudeSource(entry));
  return m;
}

// The ChatGPT app can import other tools' sessions (e.g. Claude Code) into Codex; the ids of imported turns
// start with "external-import". Messages in those turns don't count as written here, or the same work would look like two sessions.
const isImportedTurn = (id) => /^external-import/.test(id);

/** Codex session file (~/.codex/sessions/YYYY/MM/DD/rollout-…-<thread>.jsonl) */
export async function readCodex(lines) {
  const m = newMeta();
  let turn = ''; // id of the current turn
  for await (const line of lines) {
    if (!line) continue;
    if (m.files.size < MAX_FILES && line.includes('*** ')) for (const x of line.matchAll(PATCH_FILE)) m.files.add(x[1].trim());
    let d; try { d = JSON.parse(line); } catch { continue; }
    const p = d.payload || {};
    stamp(m, Date.parse(d.timestamp) || 0);
    if (d.type === 'session_meta') {
      m.sid = p.id || m.sid; m.cwd = p.cwd || m.cwd; m.branch = p.git?.branch || m.branch;
      Object.assign(m, codexSource(p.originator, p.source));
      continue;
    }
    if (d.type === 'event_msg' && p.type === 'task_started') { turn = String(p.turn_id || ''); continue; }
    if (d.type !== 'response_item' || p.type !== 'message') continue;
    const text = blockText(p.content).trim();
    if (!text) continue;
    if (p.role === 'user' && !isProviderContext(text)) {
      m.first ||= text;
      if (!isImportedTurn(turn)) m.users++;
    }
    if (p.role === 'assistant' && !isNoiseText(text)) m.last = text;
  }
  return m;
}

const fileLines = (file) => readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
const oneLine = (t, n = 80) => { const s = String(t || '').replace(/\s+/g, ' ').trim(); return s.length > n ? `${s.slice(0, n - 1)}…` : s; };
export const titleOf = (m) => oneLine(m.title || m.aiTitle || m.summary || m.first) || 'Untitled session';

// ---------- Sources ----------
const exists = (p) => { try { fs.accessSync(p); return true; } catch { return false; } };
async function* listFiles(root, accept, depth) {
  let entries;
  try { entries = await fs.promises.readdir(root, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const p = path.join(root, e.name);
    if (e.isDirectory() && depth > 0 && e.name !== 'subagents') yield* listFiles(p, accept, depth - 1);
    else if (e.isFile() && accept(e.name)) yield p;
  }
}
/** Which record folder belongs to which account (folders with no account are not scanned) */
function sources() {
  const accs = accountsRepo.list();
  const def = (prov) => accs.find((a) => a.provider === prov && a.is_default) || accs.find((a) => a.provider === prov);
  const out = [];
  // The subfolder holding the records (projects / sessions) is scanned once by its real path (e.g. ~/.claude-api/projects → ~/.claude/projects)
  const real = (provider, root) => { try { return fs.realpathSync(path.join(root, provider === 'claude' ? 'projects' : 'sessions')); } catch { return null; } };
  const add = (provider, root, account) => {
    const r = account && exists(root) ? real(provider, root) : null;
    if (r && !out.some((x) => x.real === r)) out.push({ provider, root, account, real: r });
  };
  // Only Claude and Codex records are read (Kimi's account folder is in config_dir too, but its record layout differs)
  for (const a of accs) if (a.config_dir && (a.provider === 'claude' || a.provider === 'openai')) add(a.provider, a.config_dir, a);
  add('claude', path.join(HOME, '.claude'), accs.find((a) => a.provider === 'claude' && a.auth === 'subscription' && !a.config_dir) || def('claude'));
  add('claude', path.join(HOME, '.claude-api'), accs.find((a) => a.provider === 'claude' && a.auth === 'api') || def('claude'));
  add('openai', path.join(HOME, '.codex'), accs.find((a) => a.provider === 'openai' && !a.config_dir) || def('openai'));
  return out;
}
/** AI Office's own chat folders and the tools' temp folders are not listed */
function skipCwd(cwd) {
  if (!cwd) return true;
  const inside = (dir) => cwd === dir || cwd.startsWith(dir + path.sep);
  return inside(DATA_DIR) || inside(path.join(HOME, '.ai-office')) || inside(path.join(HOME, '.ai-office-dev')) || inside(path.join(HOME, '.ocs-office')) || /^\/(private\/)?tmp\/claude-/.test(cwd);
}
// Short calls apps make in a temp folder (title, summary, question) are not sessions
// (On Windows the temp folder is inside the home folder: AppData\Local\Temp)
const isTempCwd = (cwd) => (/^\/(private\/)?(tmp|var\/folders)\//.test(cwd) && !cwd.startsWith(HOME + path.sep)) || (IS_WIN && isTempDir(cwd));

// ---------- Scanning ----------
export const scanState = { running: false, at: 0, added: 0, error: null };
const sigOf = (st) => `${st.size}:${Math.round(st.mtimeMs)}`;
const relFiles = (files, cwd) => [...files].map((f) => (path.isAbsolute(f) ? f : path.resolve(cwd || HOME, f)));

/** Reads changed record files; adds sessions opened elsewhere, refreshes branch/file info of known ones. Returns the number added. */
export async function scanSessions() {
  let added = 0;
  const changed = [];
  const seen = db.prepare('SELECT sig, session_id, title FROM found_files WHERE file = ?');
  const byRoot = db.prepare('SELECT session_id FROM found_files WHERE root_id = ? AND session_id IS NOT NULL AND file != ? LIMIT 1');
  const save = db.prepare('INSERT INTO found_files (file, sig, session_id, title, root_id) VALUES (?, ?, ?, ?, ?) ON CONFLICT(file) DO UPDATE SET sig = excluded.sig, session_id = excluded.session_id, title = excluded.title, root_id = excluded.root_id');
  for (const src of sources()) {
    const files = src.provider === 'claude'
      ? listFiles(path.join(src.root, 'projects'), (n) => n.endsWith('.jsonl'), 1)
      : listFiles(path.join(src.root, 'sessions'), (n) => n.startsWith('rollout-') && n.endsWith('.jsonl'), 4);
    for await (const file of files) {
      try { const x = await readChanged(src, file, seen); if (x) changed.push(x); } catch (e) { console.error(`scan ${file}: ${e.message}`); }
    }
  }
  // Known sessions' files first, then oldest to newest: a fork/resume file finds its pair regardless of read order
  const isKnown = (x) => (x.m.sid && sessionsRepo.byProviderSid(x.src.provider, x.m.sid) ? 0 : 1);
  changed.sort((x, y) => isKnown(x) - isKnown(y) || x.m.created - y.m.created || x.m.updated - y.m.updated);
  for (const x of changed) {
    try { added += applyFound(x, byRoot, save); } catch (e) { console.error(`scan ${x.file}: ${e.message}`); }
  }
  closeOtherOffices();
  return added;
}

/** Summary of a changed record file (null if unchanged or unreadable) */
async function readChanged(src, file, seen) {
  let st; try { st = fs.statSync(file); } catch { return null; }
  const sig = sigOf(st);
  const prev = seen.get(file);
  if (prev?.sig === sig) return null;
  const m = await (src.provider === 'claude' ? readClaude(fileLines(file)) : readCodex(fileLines(file)));
  return { src, file, st, sig, prev, m };
}

/** Applies a record file to sessions: refreshes a known session or adds a new one (1 if added) */
function applyFound({ src, file, st, sig, prev, m }, byRoot, save) {
  const remember = (f, sg, sid, title) => save.run(f, sg, sid, title, m.rootId || null);
  const touched = JSON.stringify(relFiles(m.files, m.cwd).slice(0, MAX_FILES));
  let known = m.sid ? sessionsRepo.byProviderSid(src.provider, m.sid) : null;
  // Fork/continuation of the same conversation: no separate row; if newer, AI Office follows this file from now on (it contains the full history)
  if (!known && m.rootId) {
    const twinId = byRoot.get(m.rootId, file)?.session_id;
    const twin = twinId ? sessionsRepo.get(twinId) : null;
    if (twin && twin.provider === src.provider) {
      if (m.updated > twin.updated_at && !sessionsRepo.byProviderSid(src.provider, m.sid)) sessionsRepo.update(twin.id, { provider_sid: m.sid }, { touch: false });
      known = sessionsRepo.get(twin.id);
    }
  }
  if (known) {
    // Session opened in AI Office or found before: branch and files; for external ones also time and title
    // Touched files are merged (one conversation may have two files)
    const merged = JSON.stringify([...new Set([...json(known.touched, []), ...JSON.parse(touched)])].slice(0, MAX_FILES));
    const patch = { touched: merged, ...(m.branch ? { branch: m.branch } : {}) };
    if (known.origin !== 'office') {
      if (m.updated > known.updated_at) { patch.updated_at = m.updated; if (m.last) patch.last = previewText(m.last); }
      if (prev?.title && known.title === prev.title && titleOf(m) !== prev.title) patch.title = titleOf(m);
    }
    sessionsRepo.update(known.id, patch, { touch: false });
    remember(file, sig, known.id, prev?.title && known.title !== prev.title ? prev.title : titleOf(m));
    return 0;
  }
  // New: sessions that got a reply or touched a file (not ones exited by typing "exit"); other apps' sessions only if not in a temp folder
  if (!m.sid || !m.origin || !m.users || (!m.last && !m.files.size) || skipCwd(m.cwd) || (m.origin === 'app' && isTempCwd(m.cwd))) { remember(file, sig, null, null); return 0; }
  const app = m.origin === 'app' ? m.app || (otherOfficeHas(src.provider, m.sid) ? 'AI Office' : appFromCwd(m.cwd)) : null;
  const id = crypto.randomUUID();
  const t = m.updated || Math.round(st.mtimeMs);
  sessionsRepo.insert({
    id, provider: src.provider, account_id: src.account.id, mode: 'agent', provider_sid: m.sid, cwd: m.cwd, title: titleOf(m), status: 'closed',
    permission: src.provider === 'claude' ? 'default' : 'workspace-write', origin: m.origin, created_at: m.created || t, updated_at: t,
  });
  sessionsRepo.update(id, { touched, branch: m.branch || null, last: m.last ? previewText(m.last) : '', app }, { touch: false });
  remember(file, sig, id, titleOf(m));
  return 1;
}

// ---------- Git roots ----------
const gitRoots = new Map(); // folder -> repo root (or the folder itself if none)
export function placeOf(dir) {
  if (!dir) return null;
  if (gitRoots.has(dir)) return gitRoots.get(dir);
  let root = dir;
  if (exists(dir)) try { root = fromGit(execFileSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 })) || dir; } catch { /* not a repo */ }
  gitRoots.set(dir, root);
  return root;
}

// ---------- Finding the project ----------
export function slug(name) {
  const tr = { ç: 'c', ğ: 'g', ı: 'i', ö: 'o', ş: 's', ü: 'u' };
  return String(name || '').toLocaleLowerCase('tr').replace(/[çğıöşü]/g, (c) => tr[c]).normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'project';
}
const under = (p, dir) => p === dir || p.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);

/** Rules: project folders, added places and the root folder (each folder under the root is a project) */
export function rulesContext() {
  const projects = projectsRepo.list();
  const rules = db.prepare('SELECT * FROM project_places').all().map((r) => ({ project_id: r.project_id, path: r.path, branch: r.branch || '' }));
  for (const p of projects) if (p.folder) rules.push({ project_id: p.id, path: p.folder, branch: '' });
  const root = settingsRepo.all().work_dir || null;
  return { projects, rules: rules.filter((r) => r.path && r.path !== HOME && r.path !== '/'), root };
}

/** Project of a path: the most specific rule wins; two different projects at the same specificity is ambiguous (null) */
export function matchPath(p, branch, ctx) {
  if (!p) return null;
  const hits = [];
  for (const r of ctx.rules) {
    if (!under(p, r.path)) continue;
    if (r.branch && !(branch && branch.startsWith(r.branch))) continue;
    hits.push({ id: r.project_id, score: r.path.length * 2 + (r.branch ? 1 : 0) });
  }
  if (ctx.root && p !== ctx.root && under(p, ctx.root)) {
    const seg = p.slice(ctx.root.length).split(path.sep).filter(Boolean)[0];
    const dir = path.join(ctx.root, seg);
    for (const pr of ctx.projects) if (!pr.folder && slug(pr.name) === seg) hits.push({ id: pr.id, score: dir.length * 2 });
  }
  if (!hits.length) return null;
  hits.sort((a, b) => b.score - a.score);
  if (hits[1] && hits[1].score === hits[0].score && hits[1].id !== hits[0].id) return null;
  return hits[0].id;
}

/** Session's project: first the folder it was opened in, else the majority of the files it touched (at least 60%) */
export function resolveProject({ cwd, branch, touched = [] }, ctx) {
  if (cwd && cwd !== HOME) { const id = matchPath(cwd, branch, ctx); if (id) return { id, why: 'folder' }; }
  const votes = new Map();
  let n = 0;
  for (const f of touched) { const id = matchPath(f, null, ctx); if (!id) continue; n++; votes.set(id, (votes.get(id) || 0) + 1); }
  if (!n) return null;
  const [id, c] = [...votes.entries()].sort((a, b) => b[1] - a[1])[0];
  return c / n >= 0.6 ? { id, why: 'files' } : null;
}

/** Recompute the project of sessions not assigned manually from the rules. Returns the number changed. */
export function assignProjects() {
  const ctx = rulesContext();
  let changed = 0;
  // project_auto: 1 = assigned by rules (recomputed), 0 = assigned manually, -1 = manually left without a project (neither is touched)
  for (const s of db.prepare('SELECT id, cwd, branch, touched, project_id, project_auto FROM sessions WHERE (project_id IS NULL AND project_auto = 0) OR project_auto = 1').all()) {
    const r = resolveProject({ cwd: s.cwd, branch: s.branch, touched: json(s.touched, []) }, ctx);
    const next = r?.id || null;
    if (next === s.project_id) continue;
    sessionsRepo.setFlags(s.id, { project_id: next, project_auto: next ? 1 : 0 });
    changed++;
  }
  return changed;
}

// ---------- Places (project rules) ----------
export const placesRepo = {
  list: (pid) => db.prepare('SELECT path, branch, created_at FROM project_places WHERE project_id = ? ORDER BY created_at').all(pid),
  add(pid, p, branch = '') { db.prepare('INSERT OR IGNORE INTO project_places (project_id, path, branch, created_at) VALUES (?, ?, ?, ?)').run(pid, p, branch || '', Date.now()); },
  remove(pid, p, branch = '') { db.prepare('DELETE FROM project_places WHERE project_id = ? AND path = ? AND branch = ?').run(pid, p, branch || ''); },
  removeProject(pid) { db.prepare('DELETE FROM project_places WHERE project_id = ?').run(pid); },
};

/** Temp folders (/tmp, /var/folders) are never a project's place */
const isTemp = (p) => !!p && !under(p, HOME) && /^\/(private\/)?(tmp|var\/folders)(\/|$)/.test(p);
/** The session's "place": repo root; if opened in the home folder, the most common repo root of the files it touched */
export function sessionPlace(s) {
  if (s.cwd && s.cwd !== HOME) return isTemp(s.cwd) ? null : placeOf(s.cwd);
  const counts = new Map();
  for (const f of json(s.touched, [])) { if (isTemp(f)) continue; const r = placeOf(path.dirname(f)); if (r && r !== HOME) counts.set(r, (counts.get(r) || 0) + 1); }
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || null;
}

/**
 * Folders that could be the project's home (the user is asked, never chosen automatically): folders where the project's sessions ran, most used first.
 * owned = most sessions there belong to this project; those shared with another project come last. Home folder, temp folders, root folder and missing ones are dropped.
 */
export function folderSuggestions(pid, max = 4) {
  const root = settingsRepo.all().work_dir || null;
  const counts = new Map();
  for (const s of db.prepare("SELECT cwd, updated_at FROM sessions WHERE project_id = ? AND mode = 'agent' AND cwd IS NOT NULL AND archived = 0").all(pid)) {
    if (s.cwd === HOME || s.cwd === root || isTemp(s.cwd) || skipCwd(s.cwd)) continue;
    const c = counts.get(s.cwd) || { n: 0, at: 0 };
    c.n++; c.at = Math.max(c.at, s.updated_at);
    counts.set(s.cwd, c);
  }
  const owner = db.prepare("SELECT project_id, COUNT(*) n FROM sessions WHERE cwd = ? AND mode = 'agent' AND archived = 0 AND project_id IS NOT NULL GROUP BY project_id ORDER BY n DESC");
  const ownsIt = (dir) => { const [a, b] = owner.all(dir); return a?.project_id === pid && (!b || b.n < a.n); };
  return [...counts.entries()].filter(([d]) => exists(d)).map(([path, c]) => ({ path, count: c.n, at: c.at, owned: ownsIt(path) }))
    .sort((a, b) => Number(b.owned) - Number(a.owned) || b.count - a.count || b.at - a.at).slice(0, max);
}

/** Rule to suggest after a manual assignment: if the session's place is not yet linked to this project */
export function ruleSuggestion(s, pid) {
  const place = sessionPlace(s);
  const ctx = rulesContext();
  if (!place || place === HOME || place === ctx.root || !pid) return null;
  if (matchPath(place, s.branch, ctx) === pid) return null;
  return { path: place };
}

/**
 * Can the place be added to the project automatically after a manual assignment: not linked to another project, contains no other project's place or session,
 * no project-less sessions in its subfolders (so a broad folder like ~/code doesn't pull every session into this project). Otherwise the user is asked.
 */
export function canAutoPlace(place, pid) {
  const ctx = rulesContext();
  if (!place || place === HOME || place === ctx.root || matchPath(place, null, ctx)) return false;
  if (ctx.rules.some((r) => r.path !== place && under(r.path, place))) return false;
  for (const s of db.prepare("SELECT cwd, project_id FROM sessions WHERE mode = 'agent' AND cwd IS NOT NULL AND archived = 0").all()) {
    if (!under(s.cwd, place)) continue;
    if (s.project_id && s.project_id !== pid) return false;
    if (!s.project_id && s.cwd !== place) return false;
  }
  return true;
}

/** Places with no project that are worked in repeatedly (at least 3 sessions, not marked "don't ask again") */
export function unsortedPlaces(min = 3) {
  const dismissed = new Set(json(settingsRepo.all().places_dismissed, []));
  const root = settingsRepo.all().work_dir || null; // the root folder itself is not a project
  const counts = new Map();
  for (const s of db.prepare("SELECT cwd, touched FROM sessions WHERE project_id IS NULL AND archived = 0 AND mode = 'agent'").all()) {
    const p = sessionPlace(s);
    if (!p || p === HOME || p === root || dismissed.has(p)) continue;
    counts.set(p, (counts.get(p) || 0) + 1);
  }
  return [...counts.entries()].filter(([, n]) => n >= min).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([p, count]) => ({ path: p, count }));
}
export function dismissPlace(p) {
  const list = new Set(json(settingsRepo.all().places_dismissed, []));
  list.add(p);
  settingsRepo.set('places_dismissed', JSON.stringify([...list].slice(-200)));
}

// ---------- Currently running (from background.js's process list) ----------
const branches = new Map(); // folder -> { at, branch }
function branchOf(dir) {
  const c = branches.get(dir);
  if (c && Date.now() - c.at < 30_000) return c.branch;
  let branch = null;
  try { branch = execFileSync('git', ['-C', dir, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).trim() || null; } catch { /* not a repo */ }
  branches.set(dir, { at: Date.now(), branch });
  return branch;
}
/** Adds project, repo and branch to running Claude Code / Codex processes; flags when several agents share a repo */
export function annotateRunning(running) {
  const ctx = rulesContext();
  const out = running.map((r) => {
    const dir = r.cwd ? r.cwd.replace(/^~(?=$|\/)/, HOME) : '';
    if (!dir || dir === HOME) return { ...r, project_id: null, repo: null, branch: null };
    const branch = branchOf(dir);
    return { ...r, project_id: matchPath(dir, branch, ctx), repo: placeOf(dir), branch };
  });
  const perRepo = new Map();
  for (const r of out) if (r.repo) perRepo.set(r.repo, (perRepo.get(r.repo) || 0) + 1);
  return out.map((r) => ({ ...r, shared: r.repo ? perRepo.get(r.repo) : 0 }));
}

// ---------- Note files and which tool sees them ----------
const INSTR = ['AGENTS.md', 'CLAUDE.md', 'CLAUDE.local.md', path.join('.claude', 'CLAUDE.md'), 'GEMINI.md'];
const readSafe = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } };
const importsAgents = (text) => /^\s*@(\.\/)?AGENTS\.md\s*$/m.test(text || '');
/** Which file names Gemini reads (~/.gemini/settings.json → context.fileName) */
function geminiNames() {
  const s = json(readSafe(path.join(HOME, '.gemini', 'settings.json')), {});
  const n = s?.context?.fileName;
  return n ? [].concat(n) : ['GEMINI.md'];
}

/**
 * A folder's instruction files and which tool reads what (tools also read parent folders; we walk up to the home folder).
 * Claude: if CLAUDE.md (or .claude/CLAUDE.md, CLAUDE.local.md) exists it reads AGENTS.md only via an `@AGENTS.md` line; if none exist it reads AGENTS.md.
 */
export function instructionHealth(dir) {
  if (!dir || !exists(dir)) return null;
  const files = [];
  for (let d = dir; ; d = path.dirname(d)) {
    for (const name of INSTR) { const f = path.join(d, name); if (exists(f)) files.push({ dir: d, name, file: f }); }
    if (d === HOME || d === path.dirname(d) || !under(d, HOME)) break;
  }
  const at = (name) => files.filter((f) => f.name === name);
  // The user's global ~/.claude/CLAUDE.md does not suppress AGENTS.md; other CLAUDE.md files in the chain do
  const userLevel = path.join(HOME, '.claude', 'CLAUDE.md');
  const claudeFiles = files.filter((f) => f.name !== 'AGENTS.md' && f.name !== 'GEMINI.md' && f.file !== userLevel);
  const agents = at('AGENTS.md');
  const gNames = geminiNames();
  // An `@AGENTS.md` line points to the AGENTS.md in its own folder: for each AGENTS.md we look for an importing file in the same folder
  const importedFrom = (list, a) => list.some((f) => f.dir === a.dir && importsAgents(readSafe(f.file)));
  const claudeSeesAgents = !agents.length ? null : agents.every((a) => !claudeFiles.length || importedFrom(claudeFiles, a));
  const geminiSeesAgents = !agents.length ? null : gNames.includes('AGENTS.md') || agents.every((a) => importedFrom(at('GEMINI.md'), a));
  return {
    files: files.map((f) => ({ path: f.file, name: f.name, here: f.dir === dir })),
    sees: { claude: claudeSeesAgents, codex: agents.length ? true : null, gemini: geminiSeesAgents },
  };
}
