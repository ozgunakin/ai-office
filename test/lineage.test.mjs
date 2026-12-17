// Versions and copies are linked by session id: numbers, the chain's first title and the family survive renames; old data is filled from moved_to and copy notes
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aio-lineage-'));
process.env.AI_OFFICE_HOME = root;
const { db, accountsRepo, sessionsRepo, eventsRepo, backfillLineage } = await import('../server/db.js');

accountsRepo.insert({ id: 'a', provider: 'claude', auth: 'subscription', label: 'Test' });
const mk = (id, title, t) => sessionsRepo.insert({ id, provider: 'claude', account_id: 'a', mode: 'agent', title, created_at: t, updated_at: t });
/** v1 → v2 → v3, and a copy of v1 that was itself continued in a new version */
function family(p) {
  const v1 = mk(`${p}1`, 'Login bug on Safari', 1), v2 = mk(`${p}2`, 'Login bug on Safari', 2), v3 = mk(`${p}3`, 'Login bug on Safari', 3);
  const c = mk(`${p}c`, 'Login bug on Safari (copy)', 4), c2 = mk(`${p}c2`, 'Login bug on Safari (copy)', 5);
  sessionsRepo.link(v2.id, v1, 'version'); sessionsRepo.setFlags(v1.id, { moved_to: v2.id });
  sessionsRepo.link(v3.id, sessionsRepo.get(v2.id), 'version'); sessionsRepo.setFlags(v2.id, { moved_to: v3.id });
  sessionsRepo.link(c.id, sessionsRepo.get(v1.id), 'copy');
  sessionsRepo.link(c2.id, sessionsRepo.get(c.id), 'version'); sessionsRepo.setFlags(c.id, { moved_to: c2.id });
  return [v1, v2, v3, c, c2].map((x) => x.id);
}
const info = (id) => sessionsRepo.versionInfo(sessionsRepo.get(id));

test('version numbers, chain head and next version', () => {
  const [v1, v2, v3, c, c2] = family('n');
  assert.equal(info(v1).n, 1); assert.equal(info(v1).next_id, v2); assert.equal(info(v1).kind, null);
  assert.equal(info(v2).n, 2); assert.equal(info(v2).parent_n, 1);
  assert.equal(info(v3).n, 3); assert.equal(info(v3).head_id, v1); assert.equal(info(v3).next_id, null);
  // A copy starts its own chain; it remembers which version it was copied from
  assert.equal(info(c).kind, 'copy'); assert.equal(info(c).n, 1); assert.equal(info(c).parent_id, v1); assert.equal(info(c).parent_n, 1);
  assert.equal(info(c2).n, 2); assert.equal(info(c2).head_id, c);
  // No versions: nothing to show
  assert.equal(sessionsRepo.versionInfo(mk('lonely', 'Alone', 9)), null);
});

test('renaming any version keeps the chain and shows the new name', () => {
  const [v1, v2, v3] = family('r');
  sessionsRepo.update(v2, { title: 'Session cookie fix' });
  sessionsRepo.update(v1, { title: 'AUTH-142 · Safari login' });
  assert.equal(info(v3).head_title, 'AUTH-142 · Safari login');
  assert.equal(info(v3).parent_title, 'Session cookie fix');
  assert.equal(info(v1).next_title, 'Session cookie fix');
});

test('the family is the same from any member, oldest first', () => {
  const ids = family('f');
  for (const id of ids) assert.deepEqual(sessionsRepo.family(id).map((x) => x.id), ids);
});

test('old data is filled from moved_to and the copy note', () => {
  const v1 = mk('o1', 'Old', 10), v2 = mk('o2', 'Old', 11), v3 = mk('o3', 'Old', 12), c = mk('oc', 'Old (copy)', 13);
  db.prepare('UPDATE sessions SET moved_to = ? WHERE id = ?').run(v2.id, v1.id);
  db.prepare('UPDATE sessions SET moved_to = ? WHERE id = ?').run(v3.id, v2.id);
  eventsRepo.add(c.id, { seq: 1, ts: 13, kind: 'info', text: 'Copied from another session', from: v2.id, copied: true });
  backfillLineage();
  const row = (id) => sessionsRepo.get(id);
  assert.deepEqual([row('o2').parent_id, row('o2').parent_kind, row('o2').lineage_id], ['o1', 'version', 'o1']);
  assert.deepEqual([row('o3').parent_id, row('o3').lineage_id], ['o2', 'o1']);
  assert.deepEqual([row('oc').parent_id, row('oc').parent_kind, row('oc').lineage_id], ['o2', 'copy', 'o1']);
  assert.equal(row('o1').parent_id, null);
  assert.equal(info('o3').n, 3);
  // Running it again changes nothing
  backfillLineage();
  assert.equal(row('oc').parent_kind, 'copy');
});
