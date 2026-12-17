import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Fake home folder: the real ~/.claude is not read
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'aio-projmem-test-')));
const home = path.join(root, 'home');
fs.mkdirSync(home, { recursive: true });
process.env.HOME = home;
process.env.USERPROFILE = process.env.HOME; // on Windows os.homedir() reads from here
process.env.AI_OFFICE_HOME = path.join(root, 'data');
const { db, accountsRepo, projectsRepo, sessionsRepo } = await import('../server/db.js');
const places = await import('../server/places.js');
const pm = await import('../server/project-memory.js');
test.after(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });

const write = (file, text, mtime) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); if (mtime) fs.utimesSync(file, mtime / 1000, mtime / 1000); };
const memDir = (dir) => path.join(home, '.claude', 'projects', pm.claudeSlug(dir), 'memory');
const main = path.join(home, 'code', 'shop');
const other = path.join(home, 'code', 'shop-analysis');
fs.mkdirSync(main, { recursive: true });
fs.mkdirSync(other, { recursive: true });
accountsRepo.insert({ id: 'a', provider: 'claude', auth: 'subscription', label: 'Claude', is_default: true });
let n = 0;
const session = (cwd, extra = {}) => sessionsRepo.insert({ id: `s${++n}`, provider: 'claude', account_id: 'a', mode: 'agent', cwd, title: 't', status: 'closed', permission: 'default', ...extra });

test('project memory: folders from the main folder, places and sessions; home is marked; new notes are counted after a sync', () => {
  projectsRepo.insert({ id: 'p', name: 'Shop', color: '#000', folder: main });
  session(main, { project_id: 'p' });
  session(other, { project_id: 'p' });
  session(home, { project_id: 'p' });
  const old = Date.now() - 3600_000;
  write(path.join(memDir(main), 'MEMORY.md'), '- [a](a.md)', old);
  write(path.join(memDir(other), 'MEMORY.md'), '- [b](b.md)', old);
  write(path.join(memDir(other), 'proxy.md'), 'Never stop the proxy first.', old);
  write(path.join(memDir(home), 'misc.md'), 'Mixed topics.', old);
  write(path.join(other, 'AGENTS.md'), '# Analysis rules', old);
  const m = pm.projectMemory(projectsRepo.get('p'), { main });
  assert.deepEqual(m.folders.map((f) => [f.dir, f.main, f.home]), [[main, true, false], [other, false, false], [home, false, true]]);
  assert.deepEqual(m.folders[1].claude.map((f) => f.name), ['MEMORY.md', 'proxy.md'], 'MEMORY.md first');
  assert.equal(m.new_since, 3, 'never synced: every note outside the main folder and home counts');
  projectsRepo.setSynced('p', Date.now());
  assert.equal(pm.projectMemory(projectsRepo.get('p'), { main }).new_since, 0);
  write(path.join(memDir(other), 'new.md'), 'A new note.', Date.now() + 5000);
  write(path.join(memDir(home), 'misc.md'), 'Changed, but home does not count.', Date.now() + 5000);
  write(path.join(memDir(main), 'MEMORY.md'), 'Changed by the sync itself.', Date.now() + 5000);
  const after = pm.projectMemory(projectsRepo.get('p'), { main });
  assert.equal(after.new_since, 1);
  assert.ok(pm.isMemoryFile(path.join(memDir(other), 'new.md'), after.folders));
  assert.ok(!pm.isMemoryFile(path.join(home, '.ssh', 'id_rsa'), after.folders), 'random paths are not readable');
});

test("a folder that mostly belongs to another project is read but does not make this one look out of date", () => {
  const theirs = path.join(home, 'code', 'billing');
  fs.mkdirSync(theirs, { recursive: true });
  projectsRepo.insert({ id: 'q', name: 'Billing', color: '#000', folder: theirs });
  session(theirs, { project_id: 'q' }); session(theirs, { project_id: 'q' }); session(theirs, { project_id: 'p' });
  const before = pm.projectMemory(projectsRepo.get('p'), { main }).new_since;
  write(path.join(memDir(theirs), 'invoices.md'), 'Billing only.', Date.now() + 9000);
  const m = pm.projectMemory(projectsRepo.get('p'), { main });
  assert.equal(m.folders.find((f) => f.dir === theirs).shared, true);
  assert.equal(m.new_since, before);
  assert.match(pm.syncPrompt(projectsRepo.get('p'), m, { claude: true, codex: false }), /billing \(mostly other work\)/);
});

test('sync prompt lists sources as read only and only the chosen targets', () => {
  const p = projectsRepo.get('p');
  const m = pm.projectMemory(p, { main });
  const both = pm.syncPrompt(p, m, { claude: true, codex: true });
  assert.match(both, /Read only: do not edit/);
  assert.ok(both.includes(memDir(other)));
  assert.ok(both.includes(path.join(other, 'AGENTS.md')));
  assert.match(both, /home folder: notes from every topic/);
  assert.match(both, /Take only what concerns Shop/);
  assert.match(both, /Your own memory for this folder/);
  assert.ok(both.includes(path.join(main, 'AGENTS.md')));
  const codexOnly = pm.syncPrompt(p, m, { claude: false, codex: true });
  assert.doesNotMatch(codexOnly, /Your own memory/);
  assert.match(codexOnly, /do not commit/);
});

test('carry: Claude memory going out, AGENTS.md going to Claude only when Claude does not already read it', () => {
  const c = pm.carryFor({ mode: 'agent', cwd: other });
  assert.equal(c.claude.files.length, 3);
  assert.match(c.claude.text, /Never stop the proxy first/);
  assert.match(c.agents.text, /# Analysis rules/, 'not imported by a CLAUDE.md: offered');
  write(path.join(other, 'CLAUDE.md'), '# Claude notes');
  assert.match(pm.carryFor({ mode: 'agent', cwd: other }).agents.text, /# Analysis rules/, 'a CLAUDE.md without @AGENTS.md hides it from Claude');
  write(path.join(other, 'CLAUDE.md'), '@AGENTS.md');
  assert.equal(pm.carryFor({ mode: 'agent', cwd: other }).agents, null, 'Claude already reads it');
  assert.deepEqual(pm.carryFor({ mode: 'chat', cwd: null }), { claude: null, agents: null });
});

test('a folder is added to a project on its own only when that is safe', () => {
  const free = path.join(home, 'code', 'free');
  const broad = path.join(home, 'code');
  session(free);
  assert.equal(places.canAutoPlace(free, 'p'), true);
  assert.equal(places.canAutoPlace(main, 'p2'), false, 'already a project folder');
  assert.equal(places.canAutoPlace(broad, 'p'), false, 'holds other folders and sessions');
  assert.equal(places.canAutoPlace(home, 'p'), false, 'never the home folder');
});

test('All lists every folder once, under the project that owns it; shared folders go to Not in a project, home goes last', () => {
  const projects = [{ p: projectsRepo.get('p'), mem: pm.projectMemory(projectsRepo.get('p'), { main }) }, { p: projectsRepo.get('q'), mem: pm.projectMemory(projectsRepo.get('q'), { main: path.join(home, 'code', 'billing') }) }];
  const unfiled = pm.unfiledMemory(() => false);
  const groups = pm.allMemory(projects, unfiled);
  const dirs = groups.flatMap((g) => g.folders.map((f) => f.dir));
  assert.equal(new Set(dirs).size, dirs.length, 'no folder twice');
  assert.deepEqual(groups.find((g) => g.id === 'p').folders.map((f) => f.dir), [main, other]);
  assert.ok(groups.find((g) => g.id === 'q').folders.some((f) => f.dir.endsWith('billing')), 'billing belongs to its own project, not to Shop');
  assert.equal(groups.at(-1).id, '__general');
  assert.equal(groups.at(-1).folders[0].dir, home);
});

test('collecting general rules reads every folder and writes only the chosen general files', () => {
  const general = [{ tool: 'Claude', path: path.join(home, '.claude', 'CLAUDE.md'), exists: false }, { tool: 'Codex', path: path.join(home, '.codex', 'AGENTS.md'), exists: true }];
  const folders = pm.projectMemory(projectsRepo.get('p'), { main }).folders;
  const both = pm.collectPrompt(folders, general, { claude: true, codex: true });
  assert.match(both, /Read only: do not edit/);
  assert.ok(both.includes(memDir(other)));
  assert.match(both, /CLAUDE\.md \(does not exist yet: create it\)/);
  assert.match(both, /AGENTS\.md \(exists: update it in place/);
  assert.match(both, /Leave out anything about one project/);
  const claudeOnly = pm.collectPrompt(folders, general, { claude: true, codex: false });
  assert.doesNotMatch(claudeOnly, /which Codex reads/);
});

test('Claude keeps one memory per git repository: a subfolder reads the repo root memory, listed once', async () => {
  const { execFileSync } = await import('node:child_process');
  const repo = path.join(home, 'code', 'webapp');
  fs.mkdirSync(path.join(repo, 'src', 'ui'), { recursive: true });
  execFileSync('git', ['init', '-q', repo]);
  write(path.join(memDir(repo), 'MEMORY.md'), '- repo notes');
  assert.equal(pm.memoryRoot(path.join(repo, 'src', 'ui')), repo);
  assert.deepEqual(pm.claudeMemoryFiles(path.join(repo, 'src', 'ui')).map((f) => f.path), [path.join(memDir(repo), 'MEMORY.md')]);
  projectsRepo.insert({ id: 'w', name: 'Webapp', color: '#000', folder: repo });
  session(path.join(repo, 'src', 'ui'), { project_id: 'w' });
  const m = pm.projectMemory(projectsRepo.get('w'), { main: repo });
  assert.equal(m.folders.filter((f) => f.claude.length).length, 1, 'the shared repo memory is listed once, under the main folder');
  assert.equal(m.folders[0].claude.length, 1);
});

test('a parent folder that holds other projects is shared: read, but it does not make the project look out of date', () => {
  const parent = path.join(home, 'code');
  write(path.join(parent, 'CLAUDE.md'), '# Rules for all work under code/', Date.now() + 9000);
  projectsRepo.insert({ id: 'u', name: 'Umbrella user', color: '#000', folder: path.join(home, 'code', 'solo') });
  fs.mkdirSync(path.join(home, 'code', 'solo'), { recursive: true });
  session(parent, { project_id: 'u' }); session(parent, { project_id: 'u' });
  const m = pm.projectMemory(projectsRepo.get('u'), { main: path.join(home, 'code', 'solo') });
  const f = m.folders.find((x) => x.dir === parent);
  assert.equal(f.shared, true, 'only this project worked there, but it contains other projects');
  assert.equal(m.new_since, 0);
});

test('By folder lists each folder once with the projects that use it, main first, home last', () => {
  const projects = ['p', 'q'].map((id) => projectsRepo.get(id)).map((p) => ({ p, mem: pm.projectMemory(p, { main: p.folder }) }));
  const list = pm.folderMemory(projects, pm.unfiledMemory(() => false));
  const dirs = list.map((f) => f.dir);
  assert.equal(new Set(dirs).size, dirs.length, 'no folder twice');
  assert.equal(list.at(-1).dir, home, 'home folder last');
  const billing = list.find((f) => f.dir.endsWith('billing'));
  assert.deepEqual(billing.projects.map((x) => [x.name, x.main]), [['Billing', true], ['Shop', false]]);
});
