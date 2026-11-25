import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Organize: sadece projesiz oturumlar taşınır, klasör istenmedikçe yazılmaz, Undo sadece Organize'ın yaptığını geri alır
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aio-organize-test-')));
process.env.HOME = path.join(root, 'home');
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

  // Kullanıcı sonradan s2'yi elle başka projeye taşıdı: Undo ona dokunmaz; yeni proje boş kaldığı için silinir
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
