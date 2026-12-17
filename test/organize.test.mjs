import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Organize: only sessions without a project are moved, folders are not written unless asked, Undo reverts only what Organize did
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'aio-organize-test-')));
process.env.HOME = path.join(root, 'home');
process.env.USERPROFILE = process.env.HOME; // on Windows os.homedir() reads from here
process.env.AI_OFFICE_HOME = path.join(root, 'data');
const { db, projectsRepo, sessionsRepo } = await import('../server/db.js');
const { applyProjects, undoProjects } = await import('../server/organize.js');
test.after(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });

const { accountsRepo } = await import('../server/db.js');
accountsRepo.insert({ id: 'a', provider: 'claude', auth: 'subscription', label: 'A' });
const mk = (id, project_id = null) => sessionsRepo.insert({ id, provider: 'claude', account_id: 'a', mode: 'agent', cwd: '/tmp', title: id, project_id });
projectsRepo.insert({ id: 'p-old', name: 'Old', color: '#253955' });
for (const id of ['s1', 's2', 's3']) mk(id);
mk('filed', 'p-old');

test('apply files only unfiled sessions and keeps the folder empty unless asked', () => {
  const r = applyProjects([{ name: 'New one', folder: null, session_ids: ['s1', 's2', 'filed'] }, { existing: 'p-old', session_ids: ['s3'] }]);
  assert.equal(r.created, 1);
  assert.equal(r.moved, 3);
  assert.equal(sessionsRepo.get('filed').project_id, 'p-old');
  const p = projectsRepo.list().find((x) => x.name === 'New one');
  assert.equal(p.folder, null);
  assert.equal(sessionsRepo.get('s1').project_id, p.id);
  assert.equal(sessionsRepo.get('s3').project_id, 'p-old');

  // The user later moved s2 to another project by hand: Undo does not touch it; the new project is deleted since it is left empty
  sessionsRepo.setFlags('s2', { project_id: 'p-old' });
  const u = undoProjects(r.undo);
  assert.deepEqual(u, { restored: 2, removed: 1 });
  assert.equal(sessionsRepo.get('s1').project_id, null);
  assert.equal(sessionsRepo.get('s2').project_id, 'p-old');
  assert.equal(sessionsRepo.get('s3').project_id, null);
  assert.equal(projectsRepo.get(p.id), null);
  assert.ok(projectsRepo.get('p-old'));
});

test('undo keeps a new project that the user has since put other sessions into', () => {
  const r = applyProjects([{ name: 'Kept', folder: null, session_ids: ['s1'] }]);
  const p = projectsRepo.list().find((x) => x.name === 'Kept');
  sessionsRepo.setFlags('s3', { project_id: p.id });
  assert.deepEqual(undoProjects(r.undo), { restored: 1, removed: 0 });
  assert.ok(projectsRepo.get(p.id));
  sessionsRepo.setFlags('s3', { project_id: null });
});

test('undo removes a project it created when it is empty again', () => {
  const r = applyProjects([{ name: 'Temp', folder: '~/work', session_ids: ['s1'] }]);
  const p = projectsRepo.list().find((x) => x.name === 'Temp');
  assert.equal(p.folder, path.join(os.homedir(), 'work'));
  assert.deepEqual(undoProjects(r.undo), { restored: 1, removed: 1 });
  assert.equal(projectsRepo.get(p.id), null);
});

// Folder guess: where the sessions were opened; the home folder and temp folders never become a project folder
const { guessFolder, folderGroups } = await import('../server/organize.js');
const H = os.homedir();
const J = (...p) => path.join(H, ...p); // with this system's separator (\ on Windows)
test('guessFolder picks the folder most sessions ran in', () => {
  assert.deepEqual(guessFolder([J('w', 'app'), J('w', 'app'), J('w', 'app'), J('w', 'other')]), { path: J('w', 'app'), n: 3, total: 4 });
});
test('guessFolder falls back to the shared parent, never the home folder or a temp folder', () => {
  assert.deepEqual(guessFolder([J('w', 'app', 'a'), J('w', 'app', 'b'), J('w', 'app', 'c')]), { path: J('w', 'app'), n: 3, total: 3 });
  assert.equal(guessFolder([J('a'), J('b'), J('c')]), null);
  assert.equal(guessFolder([H, H, J('x')]), null);
  assert.equal(guessFolder([path.join(os.tmpdir(), 'x'), path.join(os.tmpdir(), 'x')]), null);
  assert.equal(guessFolder(['/a/b', '/c/d', '/e/f']), null);
  assert.equal(guessFolder([]), null);
});
test('folderGroups lists unfiled sessions by folder; home and chat sessions are counted apart', () => {
  const mk2 = (id, cwd, mode = 'agent') => sessionsRepo.insert({ id, provider: 'claude', account_id: 'a', mode, cwd, title: id });
  for (const i of [1, 2, 3]) mk2(`fa${i}`, J('code', 'alpha'));
  mk2('fb1', J('code', 'beta'));
  mk2('fh1', H);
  mk2('fc1', '', 'chat');
  const r = folderGroups();
  const alpha = r.folders.find((f) => f.name === 'alpha');
  assert.equal(alpha.count, 3); assert.equal(alpha.suggested, true); assert.deepEqual(alpha.session_ids.sort(), ['fa1', 'fa2', 'fa3']);
  assert.equal(r.folders.find((f) => f.name === 'beta').suggested, false);
  assert.ok(!r.folders.some((f) => f.path === H));
  assert.ok(r.loose >= 2);
});
test('a folder that holds other candidate folders is not ticked by default', () => {
  for (const i of [1, 2, 3]) sessionsRepo.insert({ id: `fw${i}`, provider: 'claude', account_id: 'a', mode: 'agent', cwd: J('code'), title: `fw${i}` });
  const r = folderGroups();
  const ws = r.folders.find((f) => f.path === J('code'));
  assert.equal(ws.suggested, false); assert.equal(ws.parent, true);
  assert.equal(r.folders.find((f) => f.name === 'alpha').suggested, true);
});

// Welcome → Home folder suggestion: /Users, app folders and a single project are not suggested
const { suggestHomeFolder } = await import('../server/organize.js');
const none = () => false;
test('suggestHomeFolder picks the folder holding the most project folders', () => {
  const cwds = [J('work', 'alpha'), J('work', 'alpha'), J('work', 'beta', 'src'), J('work', 'gamma'), J('other', 'x')];
  assert.deepEqual(suggestHomeFolder(cwds, none), { path: J('work'), why: 'sessions', count: 3 });
});
test('suggestHomeFolder never suggests the parent of the home folder, app or hidden folders', () => {
  // Sessions directly in ~: /Users used to be suggested
  assert.equal(suggestHomeFolder([H, H, H, path.dirname(H)], none), null);
  // Codex app's daily folders, Conductor, hidden and system folders
  assert.equal(suggestHomeFolder([J('Documents', 'Codex', '2026-12-01', 'a'), J('Documents', 'Codex', '2026-12-02', 'b'), J('conductor', 'workspaces', 'r', 'x'), J('conductor', 'workspaces', 'r', 'y'),
    J('.claude', 'a', 'b'), J('.claude', 'c', 'd'), J('Library', 'App', 'a'), J('Library', 'App', 'b')], none), null);
  // The Desktop root cannot be the home folder; a folder under it can
  assert.equal(suggestHomeFolder([J('Desktop', 'a'), J('Desktop', 'b')], none), null);
  assert.equal(suggestHomeFolder([J('Desktop', 'projects', 'a'), J('Desktop', 'projects', 'b')], none).path, J('Desktop', 'projects'));
});
test('suggestHomeFolder skips a git repo (it is a project) and a lone folder with a plain name', () => {
  const git = (p) => p === J('app', '.git');
  assert.equal(suggestHomeFolder([J('app', 'src'), J('app', 'test')], git), null);
  assert.equal(suggestHomeFolder([J('stuff', 'one'), J('stuff', 'one')], none), null);
  assert.equal(suggestHomeFolder([J('code', 'one')], none).path, J('code')); // known name: works with a single project too
});
test('suggestHomeFolder falls back to a known folder that exists', () => {
  const has = (p) => p === J('Developer');
  assert.deepEqual(suggestHomeFolder([H], has), { path: J('Developer'), why: 'known' });
  assert.equal(suggestHomeFolder([], none), null);
});
