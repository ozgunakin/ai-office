// Organize: sorts sessions without a project into projects. Two ways: By folder (no model; the folders sessions were opened in) and With Claude (one model call).
// Both are only suggestions; applied when the user approves. Only changes AI Office's own project labels; never touches folders, memory files or sessions.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { query } from '@anthropic-ai/claude-agent-sdk';

import { envFor } from './accounts.js';
import { accountsRepo, eventsRepo, projectsRepo, sessionsRepo } from './db.js';
import { CHAT_DIR } from './runners/claude.js';
import { IS_WIN, isTempDir } from './platform.js';

export const ORGANIZE_MODEL = 'sonnet';
const MAX_SESSIONS = 150;
const PROJECT_COLORS = ['#253955', '#2f7a86', '#c2456b', '#1d7a54', '#7a52c7', '#4b536c', '#a23f8c', '#3b4fb0'];
const home = (p) => (p || '').replace(os.homedir(), '~');
function pickAccount() {
  const list = accountsRepo.list().filter((a) => a.enabled && a.provider === 'claude');
  return list.find((a) => a.is_default) || list.find((a) => a.auth === 'subscription') || list[0] || null;
}
const clip = (t, n) => String(t || '').replace(/\s+/g, ' ').trim().slice(0, n);

/** Places that cannot be a project folder: home folder, root, temp folders, AI Office's chat folder */
/** Expands ~; an absolute path is converted to this system's form (on Windows ~/work → C:\\Users\\x\\work); a relative name stays as is (plainFolder rejects it) */
const expandFolder = (f) => { const x = f.trim().replace(/^~(?=[\\/]|$)/, os.homedir()); return path.isAbsolute(x) ? path.resolve(x) : x; };
function plainFolder(dir) {
  if (!dir || !path.isAbsolute(dir)) return false;
  const d = path.resolve(dir), h = os.homedir();
  if (d === h || d === path.dirname(h) || d === path.parse(d).root) return false;
  if (IS_WIN && isTempDir(d)) return false; // On Windows the temp folder is inside the home folder
  const chat = path.resolve(CHAT_DIR);
  if (d === chat || d.startsWith(`${chat}${path.sep}`)) return false;
  if (d.startsWith(`${h}${path.sep}`)) return true; // anything under the home folder is never a temp folder
  const tmp = [os.tmpdir(), '/tmp', '/private/tmp', '/var/folders', '/private/var/folders', CHAT_DIR].map((x) => path.resolve(x));
  return !tmp.some((t) => d === t || d.startsWith(`${t}${path.sep}`));
}
/**
 * Folder for a group of sessions (AI Office's own guess; the model's answer is only a fallback): the folder most sessions were opened in, if at least half are there.
 * Otherwise the sessions' common parent folder (if deeper than the home folder and root). Returns: { path, n, total } (n sessions in or under that folder) or null.
 */
export function guessFolder(cwds) {
  const all = cwds.filter(Boolean).map((c) => path.resolve(c));
  const ok = all.filter(plainFolder);
  if (!ok.length) return null;
  const count = new Map();
  for (const c of ok) count.set(c, (count.get(c) || 0) + 1);
  const [top, n] = [...count].sort((a, b) => b[1] - a[1])[0];
  if (n * 2 >= all.length) return { path: top, n, total: all.length };
  let common = ok[0];
  for (const c of ok) while (common !== c && !c.startsWith(`${common}${path.sep}`) && path.dirname(common) !== common) common = path.dirname(common);
  if (!plainFolder(common)) return null;
  const under = ok.filter((c) => c === common || c.startsWith(`${common}${path.sep}`)).length;
  return under * 2 >= all.length ? { path: common, n: under, total: all.length } : null;
}

/**
 * Welcome → Home folder suggestion (when not set). The old rule ("parent folder where most sessions were opened") suggested /Users for sessions opened in `~`,
 * and ~/Documents/Codex/<date> for the Codex app's daily folders. Now:
 * - not counted: the home folder itself and anything outside it, hidden folders, system folders, working folders apps create themselves;
 * - candidates: parent folders of session folders (a git repo counts as a project, not a candidate; roots like Desktop / Downloads are not);
 *   the winner has sessions in the most distinct subfolders (at least 2, or a well-known project folder name);
 * - otherwise a well-known folder found on disk (~/projects, ~/code, ~/source/repos…); otherwise no suggestion (the user picks).
 * Returns: { path, why: 'sessions' | 'known', count? } or null.
 */
const SYSTEM_DIRS = new Set(['Library', 'AppData', 'Applications', 'Application Data']);
const APP_WORK = [['Documents', 'Codex'], ['conductor'], ['Documents', 'Claude']]; // folders apps create per session
const NOT_HOME = new Set(['Desktop', 'Downloads', 'Pictures', 'Movies', 'Music', 'Videos', 'Public', 'OneDrive', 'Dropbox', 'iCloud Drive']);
const KNOWN = ['projects', 'Projects', 'code', 'Code', 'dev', 'Dev', 'Developer', 'src', 'repos', 'workspace', 'Workspace', 'git', 'GitHub', 'work', 'Work',
  path.join('Documents', 'GitHub'), path.join('Documents', 'projects'), path.join('Documents', 'Projects'), path.join('source', 'repos')];
const KNOWN_NAMES = new Set(KNOWN.map((k) => path.basename(k).toLowerCase()));
export function suggestHomeFolder(cwds, exists = fs.existsSync) {
  const h = os.homedir();
  const cand = new Map(); // candidate -> { kids: Set, n }
  for (const c of cwds) {
    if (!c || !path.isAbsolute(c)) continue;
    const d = path.resolve(c);
    if (!d.startsWith(`${h}${path.sep}`)) continue;
    const parts = path.relative(h, d).split(path.sep);
    if (parts.some((p) => p.startsWith('.')) || SYSTEM_DIRS.has(parts[0])) continue;
    if (APP_WORK.some((pre) => pre.every((p, i) => parts[i] === p))) continue;
    for (let i = 1; i < parts.length; i++) {
      const k = path.join(h, ...parts.slice(0, i));
      const e = cand.get(k) || { kids: new Set(), n: 0, top: i === 1 && NOT_HOME.has(parts[0]) };
      e.kids.add(parts[i]); e.n++;
      cand.set(k, e);
    }
  }
  const ok = [...cand].filter(([k, e]) => !e.top && (e.kids.size >= 2 || KNOWN_NAMES.has(path.basename(k).toLowerCase())) && !exists(path.join(k, '.git')));
  ok.sort((a, b) => b[1].kids.size - a[1].kids.size || b[1].n - a[1].n || a[0].length - b[0].length);
  if (ok.length) return { path: ok[0][0], why: 'sessions', count: ok[0][1].kids.size };
  const known = KNOWN.map((k) => path.join(h, k)).find((p) => exists(p));
  return known ? { path: known, why: 'known' } : null;
}

/**
 * By folder (no model): sessions without a project, grouped by the folder they were opened in. Each folder is a project candidate; those with many sessions or a git repo are suggested (pre-checked).
 * Home folder and temp folders cannot be projects: their counts go on a separate row (With Claude groups them too).
 */
export function folderGroups() {
  const unfiled = sessionsRepo.list(5000).filter((s) => !s.archived && !s.project_id);
  const by = new Map();
  let loose = 0;
  for (const s of unfiled) {
    if (s.mode === 'chat' || !plainFolder(s.cwd)) { loose++; continue; }
    const d = path.resolve(s.cwd);
    const g = by.get(d) || { path: d, ids: [], last: 0 };
    g.ids.push(s.id); g.last = Math.max(g.last, s.updated_at || 0);
    by.set(d, g);
  }
  const taken = new Set(projectsRepo.list().map((p) => p.name.toLocaleLowerCase()));
  const folders = [...by.values()].map((g) => {
    const git = fs.existsSync(path.join(g.path, '.git'));
    return { path: g.path, name: path.basename(g.path), session_ids: g.ids, count: g.ids.length, last: g.last, git, exists: fs.existsSync(g.path),
      suggested: g.ids.length >= 3 || (git && g.ids.length >= 2), name_taken: taken.has(path.basename(g.path).toLocaleLowerCase()) };
  }).sort((a, b) => b.count - a.count || b.last - a.last);
  // A parent folder of other candidates (like a workspace) is not pre-checked: as a project it would also collect sessions opened in its subfolders
  for (const f of folders) if (folders.some((x) => x.path.startsWith(`${f.path}${path.sep}`))) { f.suggested = false; f.parent = true; }
  return { folders, loose, total: unfiled.length };
}

const PROMPT = `You organize a person's AI work sessions into projects.
You get the person's existing projects and a list of sessions that are not in any project yet (title, folder, first message, last reply).
Group the sessions by the real piece of work they belong to (a product, repo, client, topic), not by tool or by date.
- Put a session into an existing project when it clearly belongs there.
- Otherwise propose a new project. A project needs at least 2 sessions, unless one session is clearly its own large piece of work.
- New project names: 1 to 4 words, specific (a product, repo, client or topic name), in the language the session titles are mostly written in.
- For a new project, give "folder" only when its sessions share one specific work folder (not the home folder ~ or a temp folder); otherwise null.
- Leave out sessions that are one-off chats, tests or too vague to place.
Answer with JSON only, no prose, exactly in this shape:
{"projects":[{"existing":"<existing project id or null>","name":"<project name>","folder":"<folder or null>","sessions":["s1","s2"]}],"leave":["s9"]}`;

/** Suggestion: groups for sessions without a project. Changes nothing. */
export async function suggestProjects() {
  const unfiled = sessionsRepo.list(1000).filter((s) => !s.archived && !s.project_id).slice(0, MAX_SESSIONS);
  if (!unfiled.length) throw new Error('Every session is already in a project');
  const account = pickAccount();
  if (!account) throw new Error('Add a Claude account first: Organize uses Claude to read the session titles');
  const keys = new Map(unfiled.map((s, i) => [`s${i + 1}`, s]));
  const projects = projectsRepo.list();
  const lines = ['Existing projects:', ...(projects.length ? projects.map((p) => `- id=${p.id} | ${p.name}${p.folder ? ` | folder ${home(p.folder)}` : ''}`) : ['(none)']), '', 'Sessions without a project:'];
  for (const [k, s] of keys) {
    lines.push(`${k} | ${clip(s.title, 80)} | folder ${s.cwd ? home(s.cwd) : '-'} | first: ${clip(eventsRepo.firstUserText(s.id), 160)} | last: ${clip(s.last, 120)}`);
  }
  const q = query({
    prompt: lines.join('\n'),
    options: { cwd: CHAT_DIR, env: await envFor(account), model: ORGANIZE_MODEL, tools: [], settingSources: [], maxTurns: 1, persistSession: false, systemPrompt: PROMPT },
  });
  let out = '';
  let cost = 0;
  for await (const msg of q) {
    if (msg.type === 'result') { out = msg.result || out; cost = msg.total_cost_usd || 0; }
    else if (msg.type === 'assistant') out = (msg.message?.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('') || out;
  }
  const json = out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1);
  let data;
  try { data = JSON.parse(json); } catch { throw new Error('Claude did not return a usable suggestion; try again'); }
  // Validate: drop unknown keys, each session in at most one group, existing project ids must be real
  const used = new Set();
  const groups = [];
  for (const g of Array.isArray(data.projects) ? data.projects : []) {
    const existing = g.existing && projectsRepo.get(String(g.existing)) ? String(g.existing) : null;
    const sessions = (Array.isArray(g.sessions) ? g.sessions : []).map(String).filter((k) => keys.has(k) && !used.has(k));
    sessions.forEach((k) => used.add(k));
    if (!sessions.length) continue;
    const name = existing ? projectsRepo.get(existing).name : clip(g.name, 60) || 'New project';
    // Folder: first where the sessions were actually opened; if not found, what the model said (unless it is the home folder)
    const guess = existing ? null : guessFolder(sessions.map((k) => keys.get(k).cwd));
    const said = !existing && typeof g.folder === 'string' && g.folder.trim() ? expandFolder(g.folder) : null;
    const folder = guess?.path || (said && plainFolder(said) ? said : null);
    groups.push({ existing, name, folder: folder ? home(folder) : null, folder_why: guess ? { n: guess.n, total: guess.total } : null,
      sessions: sessions.map((k) => ({ id: keys.get(k).id, title: keys.get(k).title, provider: keys.get(k).provider })) });
  }
  const leave = [...keys].filter(([k]) => !used.has(k)).map(([, s]) => ({ id: s.id, title: s.title, provider: s.provider }));
  return { groups, leave, total: unfiled.length, account: account.label, auth: account.auth, cost };
}

/**
 * Applies the groups the user approved: creates new projects, puts sessions into projects.
 * Only sessions still without a project are moved (a session manually placed in a project never shifts). The folder is saved only if the user checked it.
 * The returned `undo` is for reverting: which session went to which project, which projects were created in this run.
 */
export function applyProjects(groups) {
  let created = 0;
  const undo = { sessions: [], projects: [] };
  for (const g of Array.isArray(groups) ? groups : []) {
    const ids = (Array.isArray(g.session_ids) ? g.session_ids : []).map(String).filter((id) => { const s = sessionsRepo.get(id); return s && !s.project_id; });
    if (!ids.length) continue;
    let pid = g.existing && projectsRepo.get(String(g.existing)) ? String(g.existing) : null;
    if (!pid) {
      const name = clip(g.name, 60);
      if (!name) continue;
      const same = projectsRepo.list().find((p) => p.name.toLocaleLowerCase() === name.toLocaleLowerCase());
      if (same) pid = same.id;
      else {
        pid = crypto.randomUUID();
        const folder = typeof g.folder === 'string' && g.folder.trim() ? expandFolder(g.folder) : null;
        projectsRepo.insert({ id: pid, name, color: PROJECT_COLORS[projectsRepo.list().length % PROJECT_COLORS.length], folder });
        undo.projects.push(pid);
        created++;
      }
    }
    // project_auto 0 = as if assigned manually: folder rules won't recompute it
    for (const id of ids) { sessionsRepo.setFlags(id, { project_id: pid, project_auto: 0 }); undo.sessions.push([id, pid]); }
  }
  return { created, moved: undo.sessions.length, undo };
}

/** Undo: a session still in the project Organize put it in becomes project-less; a project created in this run is deleted if left empty. */
export function undoProjects(undo) {
  let restored = 0;
  for (const [id, pid] of Array.isArray(undo?.sessions) ? undo.sessions : []) {
    const s = sessionsRepo.get(String(id));
    if (!s || s.project_id !== pid) continue;
    sessionsRepo.setFlags(s.id, { project_id: null, project_auto: 0 });
    restored++;
  }
  let removed = 0;
  for (const pid of Array.isArray(undo?.projects) ? undo.projects : []) {
    if (!projectsRepo.get(String(pid))) continue;
    if (sessionsRepo.byProject(String(pid)).length) continue;
    projectsRepo.remove(String(pid)); removed++;
  }
  return { restored, removed };
}
