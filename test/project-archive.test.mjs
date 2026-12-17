// Project archive: once archived it is marked in the list; a new session opened later brings the project back automatically; old sessions do not
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

process.env.AI_OFFICE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'aio-parch-'));
const { accountsRepo, projectsRepo, sessionsRepo } = await import('../server/db.js');

test('archive, stays archived for old sessions, comes back on a new one', async () => {
  accountsRepo.insert({ id: 'a', provider: 'claude', auth: 'subscription', label: 'A' });
  const p = projectsRepo.insert({ id: 'p1', name: 'Old work', color: '#3987e5' });
  const old = Date.now() - 864e5;
  sessionsRepo.insert({ id: crypto.randomUUID(), provider: 'claude', account_id: 'a', mode: 'agent', title: 'old', project_id: p.id, created_at: old, updated_at: old });
  assert.ok(projectsRepo.setArchived(p.id, true));
  const archived = projectsRepo.list().find((x) => x.id === p.id);
  assert.ok(archived.archived_at);
  // A session started before archiving (e.g. imported later) does not bring it back
  sessionsRepo.insert({ id: crypto.randomUUID(), provider: 'claude', account_id: 'a', mode: 'agent', title: 'imported', project_id: p.id, created_at: old + 1000, updated_at: Date.now() });
  assert.ok(projectsRepo.list().find((x) => x.id === p.id).archived_at);
  // A new session brings it back
  await new Promise((r) => setTimeout(r, 5));
  sessionsRepo.insert({ id: crypto.randomUUID(), provider: 'claude', account_id: 'a', mode: 'agent', title: 'new', project_id: p.id });
  assert.equal(projectsRepo.list().find((x) => x.id === p.id).archived_at, null);
  assert.equal(projectsRepo.setArchived('nope', true), false);
});
