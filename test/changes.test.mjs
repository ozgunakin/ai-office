// Turn snapshots, Diff & review and Rewind: snapshot without touching the working tree/index/branch, turn diff, file revert + Undo
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aio-changes-'));
process.env.AI_OFFICE_HOME = home;
const { accountsRepo, db, eventsRepo, sessionsRepo } = await import('../server/db.js');
const { LiveSession } = await import('../server/live.js');
const ch = await import('../server/changes.js');

const repo = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'aio-changes-repo-')));
const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const g = (...a) => execFileSync('git', ['-C', repo, ...a], { env, encoding: 'utf8' });
const w = (f, t) => { fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }); fs.writeFileSync(path.join(repo, f), t); };
const r = (f) => fs.readFileSync(path.join(repo, f), 'utf8');

g('init', '-q', '-b', 'main');
w('a.txt', 'one\ntwo\nthree\n'); w('.gitignore', 'ignored.log\n');
g('add', '-A'); g('commit', '-q', '-m', 'init');
w('untracked.txt', 'u1\n'); // untracked file is in the snapshot too
w('ignored.log', 'secret\n');

accountsRepo.insert({ id: 'acc', provider: 'claude', auth: 'subscription', label: 'Test' });
const s = sessionsRepo.insert({ id: crypto.randomUUID(), provider: 'claude', account_id: 'acc', mode: 'agent', cwd: repo, title: 't' });
const l = new LiveSession(s, { id: 'acc' });
const turn = async (text) => { const seq = l.userMessage(text); await ch.resolveRange(s.id); l.setStatus('idle'); return seq; };

test('a snapshot leaves the index, HEAD and status untouched', async () => {
  const before = { status: g('status', '--porcelain'), head: g('rev-parse', 'HEAD'), idx: fs.readFileSync(path.join(repo, '.git', 'index')) };
  const seq = l.userMessage('first');
  await new Promise((res) => setTimeout(res, 50));
  await ch.resolveRange(s.id); // waits for the pending snapshot
  l.setStatus('idle');
  const snap = ch.snapsRepo.get(s.id, seq);
  assert.ok(snap.tree, 'tree recorded');
  assert.equal(snap.root, repo);
  assert.equal(g('status', '--porcelain'), before.status);
  assert.equal(g('rev-parse', 'HEAD'), before.head);
  assert.deepEqual(fs.readFileSync(path.join(repo, '.git', 'index')), before.idx);
  assert.match(g('ls-tree', '-r', '--name-only', snap.tree), /untracked\.txt/);
  assert.doesNotMatch(g('ls-tree', '-r', '--name-only', snap.tree), /ignored\.log/);
});

test('turn diff, whole-session diff and per-turn stats', async () => {
  w('a.txt', 'one\nTWO\nthree\n'); w('new/b.txt', 'b\n');
  const t2 = await turn('second');
  w('a.txt', 'one\nTWO\nthree\nfour\n'); fs.rmSync(path.join(repo, 'untracked.txt'));
  const last = await ch.changes(sessionsRepo.get(s.id), { scope: 'turn' });
  assert.equal(last.available, true);
  assert.equal(last.from, t2);
  assert.deepEqual(last.list.map((f) => f.path).sort(), ['a.txt', 'untracked.txt']);
  assert.match(last.patch, /\+four/);
  const all = await ch.changes(sessionsRepo.get(s.id), { scope: 'session' });
  assert.deepEqual(all.list.map((f) => f.path).sort(), ['a.txt', 'new/b.txt', 'untracked.txt']);
  const { turns: stats, session: tot } = await ch.turnStats(sessionsRepo.get(s.id));
  assert.equal(stats.length, 2);
  assert.equal(stats[0].files, 2); // a.txt, new/b.txt
  assert.equal(stats[1].last, true);
  assert.equal(tot.files, 3);
});

test('discard restores a file from the turn start, undo brings it back', async () => {
  const res = await ch.discardFile(sessionsRepo.get(s.id), { path: 'a.txt', scope: 'turn' });
  assert.equal(r('a.txt'), 'one\nTWO\nthree\n');
  ch.undoRestore(res.undo);
  assert.equal(r('a.txt'), 'one\nTWO\nthree\nfour\n');
  // If the file changes again after Undo, a second Undo is rejected
  const res2 = await ch.discardFile(sessionsRepo.get(s.id), { path: 'a.txt', scope: 'turn' });
  w('a.txt', 'edited later\n');
  assert.throws(() => ch.undoRestore(res2.undo), /Changed again/);
  w('a.txt', 'one\nTWO\nthree\nfour\n');
});

test('rewind (code only) restores the tree of that turn, keeps ignored files, undo reverses it', async () => {
  const first = eventsRepo.list(s.id).find((e) => e.kind === 'user' && e.text === 'first');
  const pv = await ch.rewindPreview(sessionsRepo.get(s.id), first.seq);
  assert.equal(pv.code, true);
  assert.ok(pv.files.some((f) => f.path === 'new/b.txt' && f.status === 'A'));
  const out = await ch.rewind(sessionsRepo.get(s.id), { seq: first.seq, code: true, conv: false });
  assert.equal(r('a.txt'), 'one\ntwo\nthree\n');
  assert.equal(r('untracked.txt'), 'u1\n');
  assert.equal(fs.existsSync(path.join(repo, 'new')), false, 'new file and its empty folder removed');
  assert.equal(r('ignored.log'), 'secret\n');
  assert.equal(out.event.kind, 'rewind');
  assert.equal(out.event.fade, false);
  ch.undoRewind(sessionsRepo.get(s.id), out.event.seq);
  assert.equal(r('a.txt'), 'one\nTWO\nthree\nfour\n');
  assert.equal(r('new/b.txt'), 'b\n');
  assert.equal(fs.existsSync(path.join(repo, 'untracked.txt')), false);
  assert.throws(() => ch.undoRewind(sessionsRepo.get(s.id), out.event.seq), /Already undone/);
});

test('a running session cannot be rewound', async () => {
  l.setStatus('running');
  const first = eventsRepo.list(s.id).find((e) => e.kind === 'user');
  await assert.rejects(ch.rewind(sessionsRepo.get(s.id), { seq: first.seq, code: true, conv: false }), /Stop the agent/);
  l.setStatus('idle');
});

test('rewound ranges and prompt matching', () => {
  const evs = [{ seq: 1, kind: 'user', text: 'a' }, { seq: 2, kind: 'text' }, { seq: 3, kind: 'user', text: 'b' }, { seq: 5, kind: 'rewind', fromSeq: 3, fade: true }, { seq: 6, kind: 'user', text: 'b' }];
  assert.deepEqual(ch.rewoundRanges(evs), [[3, 5]]);
  assert.deepEqual(ch.rewoundRanges([...evs, { seq: 7, kind: 'rewind_undo', of: 5 }]), []);
  const prompts = [{ text: 'a' }, { text: 'b' }, { text: '<attachment name="x.pdf">…</attachment>\n\nc' }];
  assert.equal(ch.matchPrompt(prompts, { text: 'b' }, { index: 0, ordinal: 1 }), 1);
  assert.equal(ch.matchPrompt(prompts, { text: 'c' }, { index: 0, ordinal: 2 }), 2);
  assert.equal(ch.matchPrompt(prompts, { text: '' }, { index: 0, ordinal: 0 }), 0);
});

test('folders outside a repository are skipped without error', async () => {
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'aio-plain-'));
  const s2 = sessionsRepo.insert({ id: crypto.randomUUID(), provider: 'claude', account_id: 'acc', mode: 'agent', cwd: plain, title: 'p' });
  const l2 = new LiveSession(s2, { id: 'acc' });
  const seq = l2.userMessage('hi');
  await ch.snapshotTurn(sessionsRepo.get(s2.id), seq);
  const out = await ch.changes(sessionsRepo.get(s2.id));
  assert.equal(out.available, false);
  assert.equal(out.reason, 'not-repo');
  l2.close(); fs.rmSync(plain, { recursive: true, force: true });
});

// Windows does not delete an open database, so close the session first, then the database, then remove the folders
test.after(() => { l.close(); db.close(); fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(repo, { recursive: true, force: true }); });
