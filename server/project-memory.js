// Projenin hafızası: araçların kendi dosyaları (Claude Code'un klasör hafızası, AGENTS.md / CLAUDE.md). AI Office bunları sadece okur;
// hiçbir dosyaya yazmaz, model çağırmaz. Birleştirme ("Sync project memory") kullanıcının açtığı görünür bir oturumda modelin kendisine yaptırılır.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { accountsRepo, db, DATA_DIR } from './db.js';
import { instructionHealth } from './places.js';
import { fromGit } from './platform.js';

const HOME = os.homedir();
const INSTR = ['AGENTS.md', 'CLAUDE.md', 'CLAUDE.local.md', path.join('.claude', 'CLAUDE.md')];
const MAX_CARRY = 30_000; // devir notuna eklenecek en fazla metin

const statSafe = (f) => { try { return fs.statSync(f); } catch { return null; } };
const realSafe = (f) => { try { return fs.realpathSync(f); } catch { return null; } };
const readSafe = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
const inside = (p, dir) => p === dir || p.startsWith(dir + path.sep);
const isTemp = (p) => !inside(p, HOME) && /^\/(private\/)?(tmp|var\/folders)(\/|$)/.test(p);
/** AI Office'in kendi klasörleri ve geçici klasörler bir projenin klasörü sayılmaz */
const skip = (p) => !p || isTemp(p) || inside(p, DATA_DIR) || inside(p, path.join(HOME, '.ai-office')) || inside(p, path.join(HOME, '.ocs-office'));

/** Claude Code'un klasör adı: yoldaki harf/rakam dışı her karakter '-' olur (~/.claude/projects/<ad>/memory) */
export const claudeSlug = (dir) => dir.replace(/[^a-zA-Z0-9]/g, '-');

/** Claude hesaplarının `projects` klasörleri (sembolik linkle aynı yere çıkanlar bir kez) */
function claudeProjectRoots() {
  const roots = [path.join(HOME, '.claude'), path.join(HOME, '.claude-api'), ...accountsRepo.list().filter((a) => a.provider === 'claude' && a.config_dir).map((a) => a.config_dir)];
  const out = [];
  for (const r of roots) { const real = realSafe(path.join(r, 'projects')); if (real && !out.includes(real)) out.push(real); }
  return out;
}

/**
 * Claude Code hafızayı git reposu başına tutar: reponun alt klasörleri ve worktree'leri ana reponun hafızasını paylaşır.
 * Repo dışındaki klasörde hafıza klasörün kendisine bağlıdır.
 */
const memRoots = new Map();
export function memoryRoot(dir) {
  if (memRoots.has(dir)) return memRoots.get(dir);
  let root = dir;
  if (statSafe(dir)) {
    try {
      const common = fromGit(execFileSync('git', ['-C', dir, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }));
      if (common) root = path.basename(common) === '.git' ? path.dirname(common) : fromGit(execFileSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 })) || dir;
    } catch { /* repo değil */ }
  }
  memRoots.set(dir, root);
  return root;
}

/** Bir klasör için Claude'un hafıza dosyaları (bütün hesaplarda; klasör bir repodaysa reponun hafızası) */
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

/** Klasörün kendi talimat dosyaları (üst klasörlerdekiler değil: onları her oturum zaten okur) */
function instructionFiles(dir) {
  if (dir === HOME) return [];
  return INSTR.map((n) => ({ name: n, path: path.join(dir, n) })).map((f) => ({ ...f, st: statSafe(f.path) }))
    .filter((f) => f.st?.isFile()).map(({ st, ...f }) => ({ ...f, mtime: Math.round(st.mtimeMs), size: st.size }));
}

/**
 * Projenin klasörleri ve oradaki hafıza/not dosyaları. Klasörler: ana klasör, eklenen yerler ve projenin oturumlarının açıldığı klasörler.
 * shared: oturumlarının çoğu başka bir projeye ait klasör (ev klasörü hep öyle). Oradan sadece bu projeyle ilgili notlar alınır.
 * newSince: projenin kendi klasörlerinde (ana klasör hariç) son birleştirmeden sonra değişen dosyalar (hiç birleştirilmediyse hepsi).
 */
export function projectMemory(p, { main, places = [] }) {
  const dirs = [];
  const add = (d) => { if (d && !skip(d) && !dirs.includes(d)) dirs.push(d); };
  add(main);
  places.forEach(add);
  const used = db.prepare("SELECT cwd, COUNT(*) n FROM sessions WHERE project_id = ? AND mode = 'agent' AND cwd IS NOT NULL GROUP BY cwd ORDER BY n DESC").all(p.id);
  used.forEach((r) => add(r.cwd));
  const synced = p.memory_synced_at || 0;
  // Klasörün sahibi: oradaki oturumların çoğu hangi projede (eşitlikte sahibi yok)
  const owner = db.prepare("SELECT project_id, COUNT(*) n FROM sessions WHERE cwd = ? AND mode = 'agent' AND project_id IS NOT NULL GROUP BY project_id ORDER BY n DESC");
  const owned = (dir) => { const [a, b] = owner.all(dir); return a?.project_id === p.id && (!b || b.n < a.n); };
  // Başka projelerin klasörleri: içinde bunlardan biri olan üst klasör (ör. ~/code) ortaktır
  const others = [...db.prepare('SELECT folder f FROM projects WHERE id != ? AND folder IS NOT NULL').all(p.id), ...db.prepare('SELECT path f FROM project_places WHERE project_id != ?').all(p.id)].map((r) => r.f);
  const umbrella = (dir) => others.some((o) => o !== dir && inside(o, dir));
  const seenMem = new Set(); // aynı repodaki klasörler tek hafızayı paylaşır: dosyalar bir kez (önce ana klasörde)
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
 * Hiçbir projeye bağlı olmayan ama hafızası ya da not dosyası olan klasörler (oturumların açıldığı klasörlerden).
 * Ev klasörü (~) en sonda, ayrı işaretli. inProject: klasörün bir projeye ait olup olmadığı (places.js matchPath).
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
 * Bütün hafıza tek listede (Memory → All): her klasör bir kez, sahibi olan grupta. Projenin kendi klasörleri (ana klasör, yerler, oturumlarının
 * çoğu o projede olanlar) projesinin altında; başka hiçbir projeye ait olmayanlar "Not in a project"te; ev klasörü ayrı (genel).
 */
export function allMemory(projects, unfiled) {
  const seen = new Set(), seenFiles = new Set();
  // Aynı dosya (aynı repo hafızası) bir kez: ilk göründüğü grupta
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
 * Memory → All → By folder: notu olan her klasör bir kez, yola göre sıralı (ev klasörü en sonda), yanında onu kullanan projeler
 * (ana klasörü olan önde). Aynı repo hafızası ilk göründüğü klasörde listelenir.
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

/** Genel kuralları toplama oturumunun ilk mesajı: bütün klasörlerin hafızası sadece okunur, sadece seçilen genel dosyalara yazılır */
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

/** Okunabilecek dosya mı: bir projenin klasörlerindeki hafıza/not dosyası (rastgele yol okunamaz) */
export function isMemoryFile(file, folders) {
  return folders.some((f) => f.claude.some((x) => x.path === file) || f.instr.some((x) => x.path === file));
}

/** Birleştirme oturumunun ilk mesajı: kaynaklar (sadece okunur) ve hedefler (seçilenler) */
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
 * Taşırken yeni modelin göremediği, o klasörde bilinenler: Claude'dan başkasına geçerken Claude'un klasör hafızası,
 * Claude'a geçerken `@AGENTS.md` ile içe aktarılmamış AGENTS.md dosyaları (Claude'un gördüğü kesin değil). Sadece okunur.
 */
export function carryFor(session) {
  const dir = session.mode === 'agent' ? session.cwd : null;
  if (!dir || !statSafe(dir)) return { claude: null, agents: null };
  const mem = claudeMemoryFiles(dir);
  // Aynı klasördeki bir CLAUDE.md `@AGENTS.md` satırıyla içe aktarmıyorsa Claude'un onu gördüğünden emin olunamaz: taşımaya aday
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
