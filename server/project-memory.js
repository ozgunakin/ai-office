// Project memory: the tools' own files (Claude Code's folder memory, AGENTS.md / CLAUDE.md). AI Office only reads them;
// it writes no files and calls no model. Merging ("Sync project memory") is done by the model itself in a visible session the user opens.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { accountsRepo, db, DATA_DIR } from './db.js';
import { instructionHealth } from './places.js';
import { fromGit } from './platform.js';

const HOME = os.homedir();
const INSTR = ['AGENTS.md', 'CLAUDE.md', 'CLAUDE.local.md', path.join('.claude', 'CLAUDE.md')];
const MAX_CARRY = 30_000; // max text added to the handoff note

const statSafe = (f) => { try { return fs.statSync(f); } catch { return null; } };
const realSafe = (f) => { try { return fs.realpathSync(f); } catch { return null; } };
const readSafe = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
const inside = (p, dir) => p === dir || p.startsWith(dir + path.sep);
const isTemp = (p) => !inside(p, HOME) && /^\/(private\/)?(tmp|var\/folders)(\/|$)/.test(p);
/** AI Office's own folders and temp folders do not count as a project folder */
const skip = (p) => !p || isTemp(p) || inside(p, DATA_DIR) || inside(p, path.join(HOME, '.ai-office')) || inside(p, path.join(HOME, '.ocs-office'));

/** Claude Code's folder name: every non-alphanumeric character in the path becomes '-' (~/.claude/projects/<name>/memory) */
export const claudeSlug = (dir) => dir.replace(/[^a-zA-Z0-9]/g, '-');

/** The `projects` folders of Claude accounts (those resolving to the same place via symlink counted once) */
function claudeProjectRoots() {
  const roots = [path.join(HOME, '.claude'), path.join(HOME, '.claude-api'), ...accountsRepo.list().filter((a) => a.provider === 'claude' && a.config_dir).map((a) => a.config_dir)];
  const out = [];
  for (const r of roots) { const real = realSafe(path.join(r, 'projects')); if (real && !out.includes(real)) out.push(real); }
  return out;
}

/**
 * Claude Code keeps memory per git repo: the repo's subfolders and worktrees share the main repo's memory.
 * Outside a repo, memory belongs to the folder itself.
 */
const memRoots = new Map();
export function memoryRoot(dir) {
  if (memRoots.has(dir)) return memRoots.get(dir);
  let root = dir;
  if (statSafe(dir)) {
    try {
      const common = fromGit(execFileSync('git', ['-C', dir, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }));
      if (common) root = path.basename(common) === '.git' ? path.dirname(common) : fromGit(execFileSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 })) || dir;
    } catch { /* not a repo */ }
  }
  memRoots.set(dir, root);
  return root;
}

/** Claude's memory files for a folder (across all accounts; the repo's memory if the folder is in a repo) */
export function claudeMemoryFiles(dir) {
  const out = [];
  for (const root of claudeProjectRoots()) {
    const mem = path.join(root, claudeSlug(memoryRoot(dir)), 'memory');
    let names = [];
    try { names = fs.readdirSync(mem); } catch { continue; }
    for (const n of names.filter((x) => x.endsWith('.md')).sort((a, b) => (a === 'MEMORY.md' ? -1 : b === 'MEMORY.md' ? 1 : a.localeCompare(b)))) {
      const file = path.join(mem, n), st = statSafe(file);
      if (st?.isFile() && !out.some((f) => f.path === file)) out.push({ name: n, path: file, mtime: Math.round(st.mtimeMs), size: st.size });
    }
  }
  return out;
}

/** The folder's own instruction files (not parent folders': every session reads those anyway) */
function instructionFiles(dir) {
  if (dir === HOME) return [];
  return INSTR.map((n) => ({ name: n, path: path.join(dir, n) })).map((f) => ({ ...f, st: statSafe(f.path) }))
    .filter((f) => f.st?.isFile()).map(({ st, ...f }) => ({ ...f, mtime: Math.round(st.mtimeMs), size: st.size }));
}

/**
 * The project's folders and the memory/note files in them. Folders: main folder, added places and folders where the project's sessions were opened.
 * shared: a folder whose sessions mostly belong to another project (the home folder always is). Only notes about this project are taken from it.
 * newSince: files in the project's own folders (except the main folder) changed since the last merge (all of them if never merged).
 */
export function projectMemory(p, { main, places = [] }) {
  const dirs = [];
  const add = (d) => { if (d && !skip(d) && !dirs.includes(d)) dirs.push(d); };
  add(main);
  places.forEach(add);
  const used = db.prepare("SELECT cwd, COUNT(*) n FROM sessions WHERE project_id = ? AND mode = 'agent' AND cwd IS NOT NULL GROUP BY cwd ORDER BY n DESC").all(p.id);
  used.forEach((r) => add(r.cwd));
  const synced = p.memory_synced_at || 0;
  // Folder owner: the project most sessions there belong to (no owner on a tie)
  const owner = db.prepare("SELECT project_id, COUNT(*) n FROM sessions WHERE cwd = ? AND mode = 'agent' AND project_id IS NOT NULL GROUP BY project_id ORDER BY n DESC");
  const owned = (dir) => { const [a, b] = owner.all(dir); return a?.project_id === p.id && (!b || b.n < a.n); };
  // Other projects' folders: a parent folder containing one of them (e.g. ~/code) is shared
  const others = [...db.prepare('SELECT folder f FROM projects WHERE id != ? AND folder IS NOT NULL').all(p.id), ...db.prepare('SELECT path f FROM project_places WHERE project_id != ?').all(p.id)].map((r) => r.f);
  const umbrella = (dir) => others.some((o) => o !== dir && inside(o, dir));
  const seenMem = new Set(); // folders in the same repo share one memory: files listed once (main folder first)
  const folders = dirs.map((dir) => {
    const mr = memoryRoot(dir);
    const claude = seenMem.has(mr) ? [] : claudeMemoryFiles(dir);
    seenMem.add(mr);
    return {
      dir, main: dir === main, home: dir === HOME, exists: !!statSafe(dir),
      shared: dir === HOME || (dir !== main && !places.includes(dir) && (umbrella(dir) || !owned(dir))),
      sessions: used.find((r) => r.cwd === dir)?.n || 0,
      claude, instr: instructionFiles(dir),
    };
  }).filter((f) => f.main || f.claude.length || f.instr.length);
  const own = folders.filter((f) => !f.main && !f.shared).flatMap((f) => [...f.claude, ...f.instr]);
  return { main: main || null, synced_at: synced || null, folders, new_since: own.filter((f) => f.mtime > synced).length };
}

/**
 * Folders not tied to any project but with memory or note files (from folders where sessions were opened).
 * The home folder (~) comes last, marked separately. inProject: whether the folder belongs to a project (places.js matchPath).
 */
export function unfiledMemory(inProject) {
  const out = [], seenMem = new Set();
  for (const { cwd, n } of db.prepare("SELECT cwd, COUNT(*) n FROM sessions WHERE mode = 'agent' AND cwd IS NOT NULL AND archived = 0 GROUP BY cwd ORDER BY MAX(updated_at) DESC").all()) {
    if (skip(cwd) || (cwd !== HOME && inProject(cwd))) continue;
    const mr = memoryRoot(cwd);
    const f = { dir: cwd, home: cwd === HOME, sessions: n, claude: seenMem.has(mr) ? [] : claudeMemoryFiles(cwd), instr: instructionFiles(cwd) };
    seenMem.add(mr);
    if (f.claude.length || f.instr.length) out.push(f);
  }
  return out.sort((a, b) => Number(a.home) - Number(b.home));
}

/**
 * All memory in one list (Memory → All): each folder once, in the group that owns it. A project's own folders (main folder, places, folders
 * where most sessions are in that project) under the project; ones belonging to no project in "Not in a project"; home folder separate (general).
 */
export function allMemory(projects, unfiled) {
  const seen = new Set(), seenFiles = new Set();
  // Same file (same repo memory) once: in the group where it first appears
  const once = (f) => { const claude = f.claude.filter((x) => !seenFiles.has(x.path)); claude.forEach((x) => seenFiles.add(x.path)); return { ...f, claude }; };
  const groups = [];
  for (const { p, mem } of projects) {
    const folders = mem.folders.filter((f) => !f.home && !f.shared && !seen.has(f.dir)).map(once).filter((f) => f.claude.length || f.instr.length);
    folders.forEach((f) => seen.add(f.dir));
    if (folders.length) groups.push({ id: p.id, name: p.name, color: p.color, main: mem.main, new_since: mem.new_since, folders });
  }
  const rest = unfiled.filter((f) => !f.home && !seen.has(f.dir)).map(once).filter((f) => f.claude.length || f.instr.length);
  if (rest.length) groups.push({ id: '__unfiled', name: 'Not in a project', folders: rest });
  const home = unfiled.find((f) => f.home);
  if (home) groups.push({ id: '__general', name: 'Home folder (every topic)', folders: [home] });
  return groups;
}

/**
 * Memory → All → By folder: each folder with notes once, sorted by path (home folder last), with the projects using it
 * (the one whose main folder it is first). Same repo memory is listed under the folder where it first appears.
 */
export function folderMemory(projects, unfiled) {
  const byDir = new Map();
  const take = (f, proj) => {
    const cur = byDir.get(f.dir) || { dir: f.dir, home: !!f.home, claude: f.claude, instr: f.instr, projects: [] };
    if (!cur.claude.length && f.claude.length) cur.claude = f.claude;
    if (proj && !cur.projects.some((x) => x.id === proj.id)) cur.projects.push(proj);
    byDir.set(f.dir, cur);
  };
  for (const { p, mem } of projects) for (const f of mem.folders) take(f, { id: p.id, name: p.name, color: p.color, main: !!f.main, shared: !!f.shared });
  for (const f of unfiled) take(f, null);
  const seenFiles = new Set();
  return [...byDir.values()]
    .sort((a, b) => Number(a.home) - Number(b.home) || a.dir.localeCompare(b.dir))
    .map((f) => { const claude = f.claude.filter((x) => !seenFiles.has(x.path)); claude.forEach((x) => seenFiles.add(x.path)); return { ...f, claude, projects: f.projects.sort((x, y) => Number(y.main) - Number(x.main)) }; })
    .filter((f) => f.claude.length || f.instr.length);
}

/** First message of the shared-rules session: all folders' memory is read only, only the chosen general files are written */
export function collectPrompt(folders, general, { claude, codex }) {
  const src = [];
  for (const f of folders) {
    if (f.claude.length) src.push(`- Claude's memory for ${f.home ? `${f.dir} (the home folder)` : f.dir}: ${path.dirname(f.claude[0].path)} (${f.claude.length} ${f.claude.length === 1 ? 'file' : 'files'})`);
    for (const x of f.instr) src.push(`- ${x.path}`);
  }
  const target = (g) => `- ${g.path}${g.exists ? ' (exists: update it in place and keep what is still true)' : ' (does not exist yet: create it)'}`;
  const claudeFile = general.find((g) => g.tool === 'Claude'), codexFile = general.find((g) => g.tool === 'Codex');
  return [
    "Collect the user's general rules: what applies to all of their work, whatever the project.",
    '',
    'Read these sources. Read only: do not edit, move or delete any of them.',
    ...(src.length ? src : ['- (no notes found yet)']),
    ...general.filter((g) => g.exists).map((g) => `- ${g.path} (current general rules for ${g.tool})`),
    '',
    'Keep only rules that hold everywhere: how to talk to the user, how to work with them (asking before acting, commits, background jobs), their accounts and tools, things to never do.',
    'Leave out anything about one project, repository, system or task; that stays in its own folder.',
    '',
    'Write to:',
    ...(claude ? [`${target(claudeFile)}, which Claude reads in every session.`] : []),
    ...(codex ? [`${target(codexFile)}, which Codex reads in every session.`] : []),
    'Short bullets under a few headings. If both files are written, give them the same rules.',
    '',
    'Never copy secrets (passwords, tokens, keys). Do not change any other file and do not commit.',
    'When you are done, reply with a short list: which rules you wrote, which you left out as project-specific, and where you found each.',
  ].join('\n');
}

/** Is the file readable: a memory/note file in a project's folders (arbitrary paths cannot be read) */
export function isMemoryFile(file, folders) {
  return folders.some((f) => f.claude.some((x) => x.path === file) || f.instr.some((x) => x.path === file));
}

/** First message of the merge session: sources (read only) and targets (the chosen ones) */
export function syncPrompt(p, mem, { claude, codex }) {
  const src = [];
  for (const f of mem.folders) {
    const where = f.main ? `${f.dir} (this folder)` : f.home ? `${f.dir} (the home folder: notes from every topic)` : f.shared ? `${f.dir} (mostly other work)` : f.dir;
    if (f.claude.length) src.push(`- Claude's memory for ${where}: ${path.dirname(f.claude[0].path)} (${f.claude.length} ${f.claude.length === 1 ? 'file' : 'files'})`);
    for (const x of f.instr) src.push(`- ${x.path}`);
  }
  const lines = [
    `Sync the memory of the project "${p.name}" into this folder (${mem.main}).`,
    '',
    'Read these sources. Read only: do not edit, move or delete any of them.',
    ...(src.length ? src : ['- (no notes found yet)']),
    `Some of these folders also hold notes about other work. Take only what concerns ${p.name}.`,
    '',
    'Write to:',
  ];
  if (claude) lines.push('- Your own memory for this folder (the memory directory named in your instructions). Merge into it: keep what is still true, drop duplicates and outdated notes. Keep MEMORY.md a short index under 200 lines (only its first 200 lines load at the start of a session); put details in topic files.');
  if (codex) lines.push(`- ${path.join(mem.main, 'AGENTS.md')}, which Codex reads. Shared project knowledge only: what the project is, decisions, conventions, systems and names, what to never do. If it exists, update it in place and keep what is still true.`);
  lines.push(
    '',
    'Never copy secrets (passwords, tokens, keys). Do not change any other file and do not commit.',
    'When you are done, reply with a short list: what you added, what you changed, what you dropped and why.',
  );
  return lines.join('\n');
}

/**
 * When moving, what is known in that folder but the new model cannot see: Claude's folder memory when moving away from Claude,
 * AGENTS.md files not imported with `@AGENTS.md` when moving to Claude (not certain what Claude sees). Read only.
 */
export function carryFor(session) {
  const dir = session.mode === 'agent' ? session.cwd : null;
  if (!dir || !statSafe(dir)) return { claude: null, agents: null };
  const mem = claudeMemoryFiles(dir);
  // If a CLAUDE.md in the same folder does not import it with an `@AGENTS.md` line, we cannot be sure Claude sees it: candidate to carry over
  const imported = (d) => ['CLAUDE.md', 'CLAUDE.local.md', path.join('.claude', 'CLAUDE.md')].some((n) => /^\s*@(\.\/)?AGENTS\.md\s*$/m.test(readSafe(path.join(d, n))));
  const agents = (instructionHealth(dir)?.files || []).filter((f) => f.name === 'AGENTS.md' && !imported(path.dirname(f.path)));
  return {
    claude: mem.length ? { files: mem.map(({ name, path: p }) => ({ name, path: p })), text: joinFiles(mem.map((f) => f.path)) } : null,
    agents: agents.length ? { files: agents.map((f) => ({ name: f.name, path: f.path })), text: joinFiles(agents.map((f) => f.path)) } : null,
  };
}
function joinFiles(files) {
  let text = files.map((f) => `### ${f.replace(HOME, '~')}\n\n${readSafe(f).trim()}`).join('\n\n');
  if (text.length > MAX_CARRY) text = `${text.slice(0, MAX_CARRY)}\n\n… (cut: ${text.length - MAX_CARRY} more characters in these files)`;
  return text;
}
