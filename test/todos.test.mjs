// To-do: kullanıcının kendi basit işleri; ekleme, düzenleme, yapıldı, silme + geri koyma
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aio-todos-'));
process.env.AI_OFFICE_HOME = root;
const { db } = await import('../server/db.js');
const { todosRepo, DONE_DAYS, TODO_MAX } = await import('../server/todos.js');

test('add, edit, done and undone', () => {
  const a = todosRepo.add('  Faturayı   öde  ');
  assert.equal(a.text, 'Faturayı öde');
  assert.equal(todosRepo.add('   '), null, 'empty text is not added');
  assert.equal(todosRepo.add('x'.repeat(TODO_MAX + 50)).text.length, TODO_MAX);

  assert.equal(todosRepo.update(a.id, { text: 'Kirayı öde' }).text, 'Kirayı öde');
  assert.equal(todosRepo.update(a.id, { text: '  ' }), null, 'cannot blank a to-do');
  assert.equal(todosRepo.get(a.id).text, 'Kirayı öde');

  const d = todosRepo.update(a.id, { done: true });
  assert.ok(d.done_at);
  assert.equal(todosRepo.update(a.id, { done: true }).done_at, d.done_at, 'marking again keeps the first time');
  assert.equal(todosRepo.update(a.id, { done: false }).done_at, null);
  assert.equal(todosRepo.update('nope', { done: true }), null);
});

test('open ones first (newest on top), then done ones; old done ones are hidden but kept', () => {
  db.exec('DELETE FROM todos');
  const a = todosRepo.add('a'), b = todosRepo.add('b'), c = todosRepo.add('c');
  db.prepare('UPDATE todos SET created_at = ? WHERE id = ?').run(1000, a.id);
  db.prepare('UPDATE todos SET created_at = ? WHERE id = ?').run(2000, b.id);
  todosRepo.update(c.id, { done: true });
  assert.deepEqual(todosRepo.list().map((x) => x.text), ['b', 'a', 'c']);

  db.prepare('UPDATE todos SET done_at = ? WHERE id = ?').run(Date.now() - (DONE_DAYS + 1) * 864e5, c.id);
  assert.deepEqual(todosRepo.list().map((x) => x.text), ['b', 'a']);
  assert.ok(todosRepo.get(c.id), 'still in the database');
});

test('delete returns the row and restore brings it back once', () => {
  const a = todosRepo.add('Geri gelsin');
  const gone = todosRepo.remove(a.id);
  assert.equal(gone.text, 'Geri gelsin');
  assert.equal(todosRepo.get(a.id), null);
  assert.equal(todosRepo.remove(a.id), null);

  const back = todosRepo.restore(gone);
  assert.equal(back.id, a.id);
  assert.equal(back.created_at, a.created_at);
  assert.equal(todosRepo.restore(gone), null, 'not twice');
  assert.equal(todosRepo.restore({ id: '../x', text: 'y' }), null);
  assert.equal(todosRepo.restore({ id: 'abcdefabcdef', text: ' ' }), null);
});

test('important ones go to the top of the open list, and keep it after undo', () => {
  db.exec('DELETE FROM todos');
  const a = todosRepo.add('a'), b = todosRepo.add('b', true), c = todosRepo.add('c');
  db.prepare('UPDATE todos SET created_at = ? WHERE id = ?').run(1000, a.id);
  db.prepare('UPDATE todos SET created_at = ? WHERE id = ?').run(2000, b.id);
  db.prepare('UPDATE todos SET created_at = ? WHERE id = ?').run(3000, c.id);
  assert.equal(b.important, 1);
  assert.deepEqual(todosRepo.list().map((x) => x.text), ['b', 'c', 'a']);

  todosRepo.update(a.id, { important: true });
  assert.deepEqual(todosRepo.list().map((x) => x.text), ['b', 'a', 'c'], 'newest first among the important ones');
  todosRepo.update(b.id, { important: false });
  assert.deepEqual(todosRepo.list().map((x) => x.text), ['a', 'c', 'b']);

  // Yapılan önemli madde Done'da tarihine göre durur; tarih (done_at) eklenme tarihini (created_at) değiştirmez
  const d = todosRepo.update(a.id, { done: true });
  assert.equal(d.created_at, 1000);
  assert.deepEqual(todosRepo.list().map((x) => x.text), ['c', 'b', 'a']);

  const gone = todosRepo.remove(a.id);
  const back = todosRepo.restore(gone);
  assert.equal(back.important, 1);
  assert.equal(back.done_at, d.done_at);
});

test('a to-do can belong to a project (optional), kept through update and restore', () => {
  const t = todosRepo.add('Projeli iş', false, 'p-123');
  assert.equal(t.project_id, 'p-123');
  assert.equal(todosRepo.add('Projesiz', false, 'bad id!').project_id, null, 'odd ids are not stored');
  assert.equal(todosRepo.update(t.id, { text: 'Projeli iş 2' }).project_id, 'p-123', 'other changes keep the project');
  assert.equal(todosRepo.update(t.id, { project_id: null }).project_id, null);
  todosRepo.update(t.id, { project_id: 'p-456' });
  const back = todosRepo.restore(todosRepo.remove(t.id));
  assert.equal(back.project_id, 'p-456');
});
