// Compare: same question to 2–4 models; group, shared message, "Continue with this" (+ Undo), Archive all (+ Undo)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

process.env.AI_OFFICE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'aio-compare-'));
const { accountsRepo, eventsRepo, sessionsRepo } = await import('../server/db.js');
const { cleanPicks, compareRepo, lastTurnMs, mountCompare, READ_ONLY } = await import('../server/compare.js');

// A small router instead of Express: endpoints are called directly
const routes = new Map();
const app = { get: (p, h) => routes.set(`GET ${p}`, h), post: (p, h) => routes.set(`POST ${p}`, h) };
const fail = (status, message) => Object.assign(new Error(message), { status });
const sent = [], interrupted = [], created = [];
const live = new Map();
const deps = {
  wrap: (fn) => fn, fail, live, accountsRepo, titleFrom: (t) => t.slice(0, 40),
  publicSession: (s) => ({ ...s }),
  takeUploads: () => [],
  broadcastBoard: () => {},
  ensureLive: async (s) => ({ send: (msg) => { sent.push([s.id, msg]); return 1; } }),
  // Simplified version of createSession in index.js: save, after(s), send
  createSession: async (b, { after } = {}) => {
    if (b.account_id === 'broken') throw fail(400, 'Pick an enabled account');
    const s = sessionsRepo.insert({ id: crypto.randomUUID(), provider: accountsRepo.get(b.account_id).provider, account_id: b.account_id, mode: b.mode, title: b.title, permission: b.permission, model: b.model });
    created.push(s.id);
    after?.(s);
    sent.push([s.id, b.text]);
    return { id: s.id, seq: 1 };
  },
};
mountCompare(app, deps);
async function call(method, p, body = {}, params = {}) {
  let out = null;
  await routes.get(`${method} ${p}`)({ body, params, query: {} }, { json: (x) => { out = x; } });
  return out;
}

accountsRepo.insert({ id: 'c1', provider: 'claude', auth: 'subscription', label: 'Claude' });
accountsRepo.insert({ id: 'o1', provider: 'openai', auth: 'subscription', label: 'ChatGPT' });
accountsRepo.insert({ id: 'g1', provider: 'gemini', auth: 'api', label: 'Gemini' });

test('picks: same account+model only once, models kept', () => {
  assert.deepEqual(cleanPicks([{ account_id: 'c1' }, { account_id: 'c1', model: '' }, { account_id: 'c1', model: 'opus' }, { account_id: '' }]),
    [{ account_id: 'c1', model: null }, { account_id: 'c1', model: 'opus' }]);
});

test('needs 2–4 models and a message', async () => {
  await assert.rejects(call('POST', '/api/compare', { picks: [{ account_id: 'c1' }], text: 'hi' }), /at least 2/);
  await assert.rejects(call('POST', '/api/compare', { picks: ['a', 'b', 'c', 'd', 'e'].map((m) => ({ account_id: 'c1', model: m })), text: 'hi' }), /Up to 4/);
  await assert.rejects(call('POST', '/api/compare', { picks: [{ account_id: 'c1' }, { account_id: 'o1' }], text: '  ' }), /first message/);
});

test('creates one normal session per model, linked to a group; Code compare is read-only', async () => {
  const r = await call('POST', '/api/compare', { picks: [{ account_id: 'c1' }, { account_id: 'o1' }, { account_id: 'g1', model: 'flash' }], mode: 'agent', text: 'Which index?' });
  assert.equal(r.sessions.length, 3);
  const g = compareRepo.get(r.id);
  assert.equal(g.title, 'Which index?');
  const ms = compareRepo.members(r.id);
  assert.deepEqual(ms.map((s) => s.id), r.sessions);
  assert.deepEqual(ms.map((s) => s.permission), [READ_ONLY.claude, READ_ONLY.openai, READ_ONLY.gemini]);
  assert.equal(ms[2].model, 'flash');
  assert.ok(ms.every((s) => s.compare_id === r.id && s.title === 'Which index?'));
  const chat = await call('POST', '/api/compare', { picks: [{ account_id: 'c1' }, { account_id: 'o1' }], text: 'Hello' });
  assert.ok(compareRepo.members(chat.id).every((s) => s.mode === 'chat' && s.permission === null));
});

test('one model failing does not stop the others', async () => {
  accountsRepo.insert({ id: 'broken', provider: 'claude', auth: 'subscription', label: 'X' });
  const r = await call('POST', '/api/compare', { picks: [{ account_id: 'c1' }, { account_id: 'broken' }], text: 'Q' });
  assert.equal(r.sessions.length, 1);
  assert.equal(r.failed, 1);
});

test('follow-up goes to all, or to one model', async () => {
  const r = await call('POST', '/api/compare', { picks: [{ account_id: 'c1' }, { account_id: 'o1' }], text: 'First' });
  sent.length = 0;
  const all = await call('POST', '/api/compare/:id/messages', { text: 'More detail' }, { id: r.id });
  assert.equal(all.sent.length, 2);
  assert.deepEqual(sent.map((x) => x[1]), ['More detail', 'More detail']);
  sent.length = 0;
  await call('POST', '/api/compare/:id/messages', { text: 'Only you', to: r.sessions[1] }, { id: r.id });
  assert.deepEqual(sent, [[r.sessions[1], 'Only you']]);
  await assert.rejects(call('POST', '/api/compare/:id/messages', { text: 'x' }, { id: 'nope' }), /not found/);
});

test('Continue with this: others stop and are archived, chosen leaves the group; Undo brings it back', async () => {
  const r = await call('POST', '/api/compare', { picks: [{ account_id: 'c1' }, { account_id: 'o1' }, { account_id: 'g1' }], text: 'Pick one' });
  const [a, b, c] = r.sessions;
  live.set(c, { status: 'running', interrupt: async () => { interrupted.push(c); } });
  const ch = await call('POST', '/api/compare/:id/choose', { id: b }, { id: r.id });
  assert.deepEqual(ch.archived.sort(), [a, c].sort());
  assert.deepEqual(interrupted, [c]);
  assert.equal(sessionsRepo.get(b).compare_id, null);
  assert.equal(sessionsRepo.get(b).archived, 0);
  assert.equal(sessionsRepo.get(a).archived, 1);
  assert.equal(compareRepo.get(r.id).chosen, b);
  // The next message goes only to unarchived members: none left
  await assert.rejects(call('POST', '/api/compare/:id/messages', { text: 'x' }, { id: r.id }), /No model/);
  await call('POST', '/api/compare/:id/unchoose', { archived: ch.archived }, { id: r.id });
  assert.equal(compareRepo.get(r.id).chosen, null);
  assert.ok([a, b, c].every((id) => sessionsRepo.get(id).compare_id === r.id && sessionsRepo.get(id).archived === 0));
  await assert.rejects(call('POST', '/api/compare/:id/choose', { id: 'other' }, { id: r.id }), /not in this comparison/);
});

test('Archive all and Undo', async () => {
  const r = await call('POST', '/api/compare', { picks: [{ account_id: 'c1' }, { account_id: 'o1' }], text: 'Archive me' });
  const out = await call('POST', '/api/compare/:id/archive', { on: true }, { id: r.id });
  assert.equal(out.ids.length, 2);
  assert.ok(r.sessions.every((id) => sessionsRepo.get(id).archived === 1));
  await call('POST', '/api/compare/:id/archive', { on: false, ids: out.ids }, { id: r.id });
  assert.ok(r.sessions.every((id) => sessionsRepo.get(id).archived === 0));
});

test('turn time: last user message to the result after it', async () => {
  const r = await call('POST', '/api/compare', { picks: [{ account_id: 'c1' }, { account_id: 'o1' }], text: 'Timing' });
  const sid = r.sessions[0];
  eventsRepo.add(sid, { seq: 1, ts: 1000, kind: 'user', text: 'q' });
  assert.equal(lastTurnMs(sid), null, 'no answer yet');
  eventsRepo.add(sid, { seq: 2, ts: 22000, kind: 'result', cost: 0 });
  assert.equal(lastTurnMs(sid), 21000);
  const detail = await call('GET', '/api/compare/:id', {}, { id: r.id });
  assert.equal(detail.sessions.length, 2);
  assert.equal(detail.sessions[0].turn_ms, 21000);
});
