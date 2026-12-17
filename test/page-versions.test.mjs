// Preview panel: versions of the HTML page a session writes (copy if the tool result succeeded; the same content is not stored twice)
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aio-pages-'));
process.env.AI_OFFICE_HOME = path.join(root, 'data');
const { accountsRepo, sessionsRepo, db } = await import('../server/db.js');
const { eventHooks } = await import('../server/live.js');
const pv = await import('../server/page-versions.js');

const dir = fs.realpathSync(fs.mkdtempSync(path.join(root, 'work-')));
accountsRepo.insert({ id: 'acc', provider: 'claude', auth: 'subscription', label: 'Test' });
const s = sessionsRepo.insert({ id: crypto.randomUUID(), provider: 'claude', account_id: 'acc', mode: 'agent', cwd: dir, title: 't' });
const fire = (e) => { for (const h of eventHooks) h({ id: s.id }, e); };
test.after(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); }); // Windows does not delete an open database
const versions = () => db.prepare('SELECT * FROM page_versions WHERE session_id = ? ORDER BY created_at, rowid').all(s.id);

test('only HTML pages written by write tools count', () => {
  assert.deepEqual(pv.pagePaths({ name: 'Write', summary: 'mock/a.html' }), ['mock/a.html']);
  assert.deepEqual(pv.pagePaths({ name: 'Edit files', summary: '/x/a.htm, /x/b.css, /x/c.html' }), ['/x/a.htm', '/x/c.html']);
  assert.deepEqual(pv.pagePaths({ name: 'Read', summary: 'a.html' }), []);
  assert.deepEqual(pv.pagePaths({ name: 'Write', summary: 'notes.md' }), []);
});

test('a copy is kept after a successful write; same content is not kept twice; failed writes are ignored', () => {
  const f = path.join(dir, 'page.html');
  fs.writeFileSync(f, '<h1>one</h1>');
  fire({ kind: 'tool', id: 't1', name: 'Write', summary: 'page.html' });
  fire({ kind: 'tool_result', toolUseId: 't1', isError: false });
  assert.equal(versions().length, 1);
  assert.equal(versions()[0].path, f);

  fire({ kind: 'tool', id: 't2', name: 'Edit', summary: f });
  fire({ kind: 'tool_result', toolUseId: 't2', isError: false });
  assert.equal(versions().length, 1, 'unchanged page');

  fs.writeFileSync(f, '<h1>two</h1>');
  fire({ kind: 'tool', id: 't3', name: 'Edit', summary: f });
  fire({ kind: 'tool_result', toolUseId: 't3', isError: true });
  assert.equal(versions().length, 1, 'failed edit');

  fire({ kind: 'tool', id: 't4', name: 'Edit files', summary: `${f}, ${path.join(dir, 'style.css')}` });
  fire({ kind: 'tool_result', toolUseId: 't4', isError: false });
  const v = versions();
  assert.equal(v.length, 2);
  assert.equal(v[1].content, '<h1>two</h1>');
});

test('chat sessions resolve only absolute paths; missing files are skipped', () => {
  const chat = sessionsRepo.insert({ id: crypto.randomUUID(), provider: 'claude', account_id: 'acc', mode: 'chat', title: 'c' });
  assert.equal(pv.resolvePage(chat, 'page.html'), null);
  assert.equal(pv.resolvePage(sessionsRepo.get(s.id), 'nope.html'), null);
  assert.equal(pv.capture(sessionsRepo.get(s.id), 'nope.html'), null);
});

test('API: versions list marks the one on disk; an old version comes with a base link to its folder', async () => {
  const routes = {};
  const app = { get: (p, h) => { routes[p] = h; } };
  const wrap = (fn) => fn;
  const fail = (status, message) => Object.assign(new Error(message), { status });
  const files = { link: (_s, p) => `/files/tok/${path.basename(p)}` };
  pv.registerPageVersions(app, { wrap, fail, files });
  const call = async (p, params, query = {}) => { let out; await routes[p]({ params, query }, { json: (x) => { out = x; } }); return out; };

  const list = await call('/api/sessions/:id/page-versions', { id: s.id }, { path: 'page.html' });
  assert.equal(list.url, '/files/tok/page.html');
  assert.deepEqual(list.versions.map((v) => v.current), [false, true]);

  const old = await call('/api/sessions/:id/page-versions/:vid', { id: s.id, vid: list.versions[0].id });
  assert.equal(old.html, '<h1>one</h1>');
  assert.equal(old.base, '/files/tok/');

  await assert.rejects(call('/api/sessions/:id/page-versions', { id: s.id }, { path: 'x.md' }), /Only HTML/);
  await assert.rejects(call('/api/sessions/:id/page-versions/:vid', { id: 'other', vid: list.versions[0].id }), /Session not found/);
});
