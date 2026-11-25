import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isLocalRequest, listFolders, makeFolder } from '../server/folders.js';

// Sahte ev klasörü: klasör seçicinin listesi ve yeni klasör kuralları
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aio-folders-test-')));
const home = path.join(root, 'home');
for (const d of ['work/b-proje', 'work/A-proje', 'work/çiçek', 'work/node_modules', 'work/.git', 'Library/Caches', 'Documents']) fs.mkdirSync(path.join(home, d), { recursive: true });
fs.writeFileSync(path.join(home, 'work', 'notes.md'), 'x');
fs.symlinkSync(path.join(home, 'Documents'), path.join(home, 'work', 'docs-link'));
fs.mkdirSync(path.join(root, 'outside'));

test('lists only folders, sorted, without hidden ones and noise', () => {
  const r = listFolders(path.join(home, 'work'), { home });
  assert.deepEqual(r.dirs.map((d) => d.name), ['A-proje', 'b-proje', 'çiçek', 'docs-link']);
  assert.equal(r.parent, home);
  assert.equal(r.dirs[0].path, path.join(home, 'work', 'A-proje'));
});

test('Show hidden brings back dot folders and node_modules', () => {
  const names = listFolders(path.join(home, 'work'), { home, hidden: true }).dirs.map((d) => d.name);
  assert.ok(names.includes('.git') && names.includes('node_modules'));
});

test('home hides Library unless hidden is on', () => {
  assert.deepEqual(listFolders(home, { home }).dirs.map((d) => d.name), ['Documents', 'work']);
  assert.ok(listFolders(home, { home, hidden: true }).dirs.some((d) => d.name === 'Library'));
});

test('root has no parent; missing folder and files are errors', () => {
  assert.equal(listFolders('/', { home }).parent, null);
  assert.throws(() => listFolders(path.join(home, 'nope'), { home }), (e) => e.status === 404);
  assert.throws(() => listFolders(path.join(home, 'work', 'notes.md'), { home }), (e) => e.status === 400);
});

test('new folder: plain names only, inside home, no overwrite', () => {
  const p = makeFolder(path.join(home, 'work'), 'yeni-proje', { home });
  assert.ok(fs.statSync(p).isDirectory());
  assert.throws(() => makeFolder(path.join(home, 'work'), 'yeni-proje', { home }), (e) => e.status === 409);
  for (const bad of ['', '..', 'a/b', '.hidden']) assert.throws(() => makeFolder(path.join(home, 'work'), bad, { home }), (e) => e.status === 400);
  assert.throws(() => makeFolder(path.join(root, 'outside'), 'x', { home }), (e) => e.status === 403);
});

test('local request: loopback yes, other machines no', () => {
  assert.equal(isLocalRequest({ socket: { remoteAddress: '::ffff:127.0.0.1' } }), true);
  assert.equal(isLocalRequest({ socket: { remoteAddress: '::1' } }), true);
  assert.equal(isLocalRequest({ socket: { remoteAddress: '203.0.113.9' } }), false);
});
