import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aio-approvals-'));
process.env.AI_OFFICE_HOME = root;
const { db, accountsRepo, sessionsRepo, eventsRepo } = await import('../server/db.js');
const { CodexLive } = await import('../server/runners/codex.js');
const account = accountsRepo.insert({ id: 'test', provider: 'openai', auth: 'subscription', label: 'Test' });
class FakeRpc {
  constructor(binary, env, callbacks) { this.callbacks = callbacks; this.calls = []; this.responses = []; }
  async request(method, params) {
    this.calls.push({ method, params });
    if (method === 'thread/start' || method === 'thread/resume') { this.threadId = params.threadId || crypto.randomUUID(); return { thread: { id: this.threadId } }; }
    if (method === 'turn/start') { this.callbacks.onNotification('turn/started', { threadId: this.threadId, turn: { id: 'turn' } }); return { turn: { id: 'turn' } }; }
    if (method === 'turn/interrupt') this.complete('interrupted');
    return {};
  }
  write() {}
  respond(id, result) { this.responses.push({ id, result }); }
  reject(id) { this.responses.push({ id, error: true }); }
  dispose() {}
  complete(status = 'completed') { this.callbacks.onNotification('turn/completed', { threadId: this.threadId, turn: { id: 'turn', status } }); }
}
const sessions = [];
async function make(options = {}) {
  const s = sessionsRepo.insert({ id: crypto.randomUUID(), account_id: account.id, provider: 'openai', mode: 'agent', cwd: root, title: 'Test', permission: 'workspace-write', ...options });
  const l = new CodexLive(s, account, {}, FakeRpc); sessions.push(l); await l.ready; return l;
}
function ask(l, method = 'item/commandExecution/requestApproval', extra = {}) {
  l.askPermission({ id: 9, method, params: { threadId: l.threadId, turnId: 'turn', itemId: 'item', command: 'git commit -m test', cwd: root, ...extra } });
  return l.lastPermissionEvents()[0]?.reqId;
}
const tick = () => new Promise((r) => setImmediate(r));
test.after(() => { for (const l of sessions) l.close(); db.close(); fs.rmSync(root, { recursive: true, force: true }); });
test('new and resumed code threads request user review and preserve selected sandbox', async () => {
  for (const provider_sid of [null, 'saved-thread']) {
    const l = await make({ provider_sid }); const call = l.rpc.calls[1];
    assert.equal(call.method, provider_sid ? 'thread/resume' : 'thread/start');
    assert.equal(call.params.approvalPolicy, 'on-request'); assert.equal(call.params.approvalsReviewer, 'user');
    assert.equal(call.params.sandbox, 'workspace-write');
    if (provider_sid) assert.equal(call.params.threadId, provider_sid);
  }
});
test('command waits for explicit approval, survives reconnect, and cannot be approved twice', async () => {
  const l = await make(); const reqId = ask(l);
  assert.equal(l.status, 'waiting'); assert.equal(l.rpc.responses.length, 0);
  assert.equal(l.pendingPermissions()[0].reqId, reqId);
  assert.equal(l.lastPermissionEvents()[0].allowAlways, false);
  assert.match(l.lastPermissionEvents()[0].input, /git commit/);
  assert(l.answer(reqId, { allow: true, always: true }));
  assert.deepEqual(l.rpc.responses[0], { id: 9, result: { decision: 'accept' } });
  assert(!l.answer(reqId, { allow: true })); assert.equal(l.status, 'running');
});
test('file denial and permission grant use bounded protocol responses', async () => {
  const l = await make(); let id = ask(l, 'item/fileChange/requestApproval'); l.answer(id, { allow: false });
  assert.deepEqual(l.rpc.responses.at(-1).result, { decision: 'decline' });
  const permissions = { fileSystem: { write: ['/tmp/example'] } };
  id = ask(l, 'item/permissions/requestApproval', { permissions }); l.answer(id, { allow: true });
  assert.deepEqual(l.rpc.responses.at(-1).result, { permissions, scope: 'turn' });
  id = ask(l, 'item/permissions/requestApproval', { permissions }); l.answer(id, { allow: false });
  assert.deepEqual(l.rpc.responses.at(-1).result, { permissions: {}, scope: 'turn' });
});
test('chat and unknown/cross-thread requests never gain permissions', async () => {
  const l = await make({ mode: 'chat' }); assert.equal(l.rpc.calls[1].params.approvalPolicy, 'never');
  assert.equal(l.rpc.calls[1].params.sandbox, 'read-only'); ask(l); assert(l.rpc.responses.at(-1).error);
  const code = await make(); ask(code, 'unknown/request'); assert(code.rpc.responses.at(-1).error);
  ask(code, 'item/commandExecution/requestApproval', { threadId: 'other' }); assert.equal(code.pending.size, 0);
});
test('questions map visible answers back to provider question ids', async () => {
  const l = await make(); const id = ask(l, 'item/tool/requestUserInput', { questions: [{ id: 'q1', question: 'Which?', options: null }] });
  l.answer(id, { allow: true, answers: { 'Which?': 'First' } });
  assert.deepEqual(l.rpc.responses.at(-1).result, { answers: { q1: { answers: ['First'] } } });
});
test('stop denies outstanding approval, interrupts turn and clears queue', async () => {
  const l = await make(); l.send('hello'); await tick(); const id = ask(l); l.queue.push('queued');
  await l.interrupt(); await tick(); assert.equal(l.queue.length, 0); assert.equal(l.pending.size, 0);
  assert.equal(l.busy, false); assert.equal(l.status, 'idle'); assert(!l.answer(id, { allow: true }));
  assert(l.rpc.calls.some((c) => c.method === 'turn/interrupt'));
});
test('completion persists messages and resumes the next queued turn', async () => {
  const l = await make(); l.send('first'); l.send('second'); await tick();
  l.notification('item/completed', { threadId: l.threadId, item: { type: 'agentMessage', id: 'a', text: 'done' } });
  l.rpc.complete(); await tick(); assert.equal(l.rpc.calls.filter(c => c.method === 'turn/start').length, 2);
  l.rpc.complete(); await tick(); assert.equal(l.status, 'idle');
  assert(eventsRepo.list(l.id).some(e => e.kind === 'text' && e.text === 'done'));
});
test('disconnect clears approvals and rejects stale clicks', async () => {
  const l = await make(); l.send('hello'); await tick(); const id = ask(l);
  l.rpc.callbacks.onClose(new Error('Disconnected')); await tick();
  assert.equal(l.status, 'error'); assert.equal(l.busy, false); assert(!l.answer(id, { allow: true }));
});
test('usage limit ends as limited, clears queued turns, and retries normally', async () => {
 const l=await make();l.send('hello');await tick();l.queue.push('queued');
 l.notification('turn/completed',{threadId:l.threadId,turn:{id:'turn',status:'failed',error:{message:"You've hit your usage limit. Try later."}}});
 await tick();assert.equal(l.status,'limited');assert.equal(l.queue.length,0);
 assert(!eventsRepo.list(l.id).some(e=>e.kind==='error'));
 l.send('retry');await tick();assert.equal(l.status,'running');l.rpc.complete();await tick();assert.equal(l.status,'idle');
});
