import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aio-gemini-'));
process.env.AI_OFFICE_HOME = root;
const { db, accountsRepo, sessionsRepo, eventsRepo } = await import('../server/db.js');
const { GeminiLive, geminiModels } = await import('../server/runners/gemini.js');
const account = accountsRepo.insert({ id: 'gemini-test', provider: 'gemini', auth: 'api', label: 'Gemini' });
const MODELS = { availableModels: [{ modelId: 'auto', name: 'Auto' }, { modelId: 'gemini-3-flash-preview', name: 'gemini-3-flash-preview' }], currentModelId: 'auto' };
class FakeRpc {
  constructor(binary, env, opts) { this.opts = opts; this.env = env; this.calls = []; this.responses = []; this.notes = []; }
  async request(method, params, timeout) {
    this.calls.push({ method, params, timeout });
    if (method === 'session/new') return { sessionId: `sid-${crypto.randomUUID()}`, models: MODELS };
    if (method === 'session/load') {
      // resent history: outside a turn, must not be written to the chat
      this.update(params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'old reply' } });
      return { models: MODELS };
    }
    if (method === 'session/prompt') return new Promise((resolve) => { this.finish = resolve; });
    return {};
  }
  update(sessionId, update) { this.opts.onNotification('session/update', { sessionId, update }); }
  notify(method, params) { this.notes.push({ method, params }); if (method === 'session/cancel') this.finish?.({ stopReason: 'cancelled' }); }
  respond(id, result) { this.responses.push({ id, result }); }
  reject(id) { this.responses.push({ id, error: true }); }
  dispose() { this.disposed = true; }
}
const sessions = [];
async function make(options = {}) {
  const s = sessionsRepo.insert({ id: crypto.randomUUID(), account_id: account.id, provider: 'gemini', mode: 'agent', cwd: root, title: 'Test', permission: 'default', ...options });
  const l = new GeminiLive(s, account, { GEMINI_API_KEY: 'k' }, FakeRpc); sessions.push(l); await l.ready; return l;
}
const tick = () => new Promise((r) => setImmediate(r));
const kinds = (l) => eventsRepo.list(l.id).map((e) => e.kind);
const OPTIONS = [{ optionId: 'proceed_always', kind: 'allow_always' }, { optionId: 'proceed_once', kind: 'allow_once' }, { optionId: 'cancel', kind: 'reject_once' }];
const WRITE = { toolCallId: 'write_file__call_1', status: 'pending', title: 'Writing to hello.txt', kind: 'edit', locations: [{ path: `${root}/hello.txt` }], content: [{ type: 'diff', path: `${root}/hello.txt`, oldText: '', newText: 'hi\n' }] };
test.after(() => { for (const l of sessions) l.close(); db.close(); fs.rmSync(root, { recursive: true, force: true }); });

test('new session stores the Gemini session id, sets the permission mode and model; key only in the environment', async () => {
  const l = await make({ permission: 'autoEdit', model: 'gemini-3-flash-preview' });
  assert.deepEqual(l.rpc.calls.map((c) => c.method), ['initialize', 'session/new', 'session/set_mode', 'session/set_model']);
  assert.equal(l.rpc.calls[2].params.modeId, 'autoEdit');
  assert.match(sessionsRepo.get(l.id).provider_sid, /^sid-/);
  assert.equal(l.rpc.opts.jsonrpc, true);
  assert.equal(l.rpc.env.GEMINI_API_KEY, 'k');
  assert.deepEqual(l.rpc.opts.args.slice(1), ['--acp']);
});

test('resumed session ignores the replayed history', async () => {
  const l = await make({ provider_sid: 'saved' });
  assert.equal(l.rpc.calls[1].method, 'session/load');
  assert.equal(l.rpc.calls[1].params.sessionId, 'saved');
  assert(!kinds(l).includes('text'));
});

test('a turn: text chunks become one message, tools and results are recorded, the prompt has no timeout', async () => {
  const l = await make();
  l.send('make a file');
  await tick();
  const prompt = l.rpc.calls.find((c) => c.method === 'session/prompt');
  assert.equal(prompt.timeout, 0);
  l.rpc.update(l.sid, { sessionUpdate: 'tool_call', toolCallId: 'update_topic__1', kind: 'think', status: 'in_progress' });
  l.rpc.update(l.sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Creat' } });
  l.rpc.update(l.sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ing it.' } });
  l.rpc.update(l.sid, { sessionUpdate: 'tool_call', ...WRITE, status: 'in_progress' });
  l.rpc.update(l.sid, { sessionUpdate: 'tool_call_update', toolCallId: WRITE.toolCallId, status: 'completed', kind: 'edit' });
  l.rpc.update(l.sid, { sessionUpdate: 'tool_call_update', toolCallId: 'update_topic__1', status: 'completed', kind: 'think' });
  l.rpc.update(l.sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' } });
  l.rpc.update(l.sid, { sessionUpdate: 'usage_update', used: 100, size: 1000 });
  l.rpc.finish({ stopReason: 'end_turn', usage: { totalTokens: 1234 } });
  await tick(); await tick();
  const ev = eventsRepo.list(l.id);
  assert.deepEqual(ev.map((e) => e.kind), ['user', 'text', 'tool', 'tool_result', 'text', 'result']);
  assert.equal(ev[1].text, 'Creating it.');
  assert.equal(ev[2].name, 'Write'); assert.equal(ev[2].summary, `${root}/hello.txt`);
  assert.equal(ev[5].tokens, 1234);
  assert.equal(sessionsRepo.get(l.id).ctx_max, 1000);
  assert.equal(l.status, 'idle');
});

test('permission waits for the user; Allow, Always and Deny map to Gemini options', async () => {
  const l = await make();
  l.send('go'); await tick();
  for (const [answer, optionId] of [[{ allow: true }, 'proceed_once'], [{ allow: true, always: true }, 'proceed_always'], [{ allow: false }, 'cancel']]) {
    l.askPermission({ id: 7, method: 'session/request_permission', params: { sessionId: l.sid, options: OPTIONS, toolCall: WRITE } });
    assert.equal(l.status, 'waiting'); assert.equal(l.rpc.responses.length, 0);
    const ev = l.lastPermissionEvents()[0];
    assert.equal(ev.toolName, 'Write'); assert.equal(ev.allowAlways, true); assert.match(ev.input, /hi/);
    assert(l.answer(ev.reqId, answer));
    assert.deepEqual(l.rpc.responses.pop(), { id: 7, result: { outcome: { outcome: 'selected', optionId } } });
    assert(!l.answer(ev.reqId, answer));
  }
  l.rpc.finish({ stopReason: 'end_turn' });
});

test('chat sessions refuse tool permissions without asking; other requests are rejected', async () => {
  const l = await make({ mode: 'chat', cwd: null, permission: null });
  l.askPermission({ id: 3, method: 'session/request_permission', params: { sessionId: l.sid, options: OPTIONS, toolCall: WRITE } });
  assert.deepEqual(l.rpc.responses.pop(), { id: 3, result: { outcome: { outcome: 'selected', optionId: 'cancel' } } });
  assert.equal(l.lastPermissionEvents().length, 0);
  l.askPermission({ id: 4, method: 'fs/read_text_file', params: { sessionId: l.sid } });
  assert.deepEqual(l.rpc.responses.pop(), { id: 4, error: true });
});

test('Stop cancels a waiting permission and the turn', async () => {
  const l = await make();
  l.send('go'); await tick();
  l.askPermission({ id: 8, method: 'session/request_permission', params: { sessionId: l.sid, options: OPTIONS, toolCall: WRITE } });
  await l.interrupt(); await tick(); await tick();
  assert.deepEqual(l.rpc.responses.pop(), { id: 8, result: { outcome: { outcome: 'cancelled' } } });
  assert.equal(l.rpc.notes[0].method, 'session/cancel');
  assert.equal(eventsRepo.list(l.id).at(-1).text, 'Stopped');
  assert.equal(l.status, 'idle');
});

test('mode and model changes go to Gemini; "default" model resets to the account default', async () => {
  const l = await make();
  await l.setPermission('yolo');
  assert.equal(sessionsRepo.get(l.id).permission, 'yolo');
  await l.setModel(null);
  assert.deepEqual(l.rpc.calls.at(-1), { method: 'session/set_model', params: { sessionId: l.sid, modelId: 'auto' }, timeout: undefined });
});

test('model list comes from a new Gemini session and is cached', async () => {
  const a = accountsRepo.insert({ id: 'gemini-models', provider: 'gemini', auth: 'api', label: 'G' });
  const m = await geminiModels(a, {}, FakeRpc);
  assert.deepEqual(m, { list: [{ value: 'default', label: 'Auto', description: 'Auto' }, { value: 'gemini-3-flash-preview', label: 'gemini-3-flash-preview', description: '' }], default: null });
  assert.equal(await geminiModels(a, {}, class { constructor() { throw new Error('should be cached'); } }), m);
});

test('untrusted folder: auto-approve modes fall back to asking instead of failing the session', async () => {
  class Untrusted extends FakeRpc {
    async request(method, params, timeout) {
      if (method === 'session/set_mode' && params.modeId !== 'default') { this.calls.push({ method, params }); throw new Error('Cannot enable privileged approval modes in an untrusted folder.'); }
      return super.request(method, params, timeout);
    }
  }
  const s = sessionsRepo.insert({ id: crypto.randomUUID(), account_id: account.id, provider: 'gemini', mode: 'agent', cwd: root, title: 'T', permission: 'yolo' });
  const l = new GeminiLive(s, account, {}, Untrusted); sessions.push(l); await l.ready;
  assert.equal(sessionsRepo.get(l.id).permission, 'default');
  assert.match(eventsRepo.list(l.id).at(-1).text, /does not trust this folder/);
  await assert.rejects(l.setPermission('autoEdit'), /Trust folder/);
});

test('a silent turn (Gemini CLI retrying a busy model) gets one explanation, and Stop still ends it', async () => {
  const prev = GeminiLive.silenceMs; GeminiLive.silenceMs = 60;
  try {
    const l = await make({ mode: 'chat', cwd: null, permission: null, model: 'gemini-3.8-flash' });
    l.send('hi');
    await new Promise((r) => setTimeout(r, 250));
    const infos = eventsRepo.list(l.id).filter((e) => e.kind === 'info');
    assert.equal(infos.length, 1); assert.match(infos[0].text, /No reply from Gemini .*gemini-3\.8-flash.*Press Stop/);
    await l.interrupt(); await tick(); await tick();
    assert.equal(l.status, 'idle');
  } finally { GeminiLive.silenceMs = prev; }
});

test('a Gemini session that was never saved (first turn did not finish) continues in a new Gemini session instead of failing every message', async () => {
  class Unsaved extends FakeRpc {
    async request(method, params, timeout) {
      if (method === 'session/load') { this.calls.push({ method, params }); throw new Error(`Invalid session identifier "${params.sessionId}". Searched for sessions in /x/chats.`); }
      return super.request(method, params, timeout);
    }
  }
  const s = sessionsRepo.insert({ id: crypto.randomUUID(), account_id: account.id, provider: 'gemini', mode: 'chat', title: 'T', provider_sid: 'never-saved' });
  const l = new GeminiLive(s, account, {}, Unsaved); sessions.push(l); await l.ready;
  assert.deepEqual(l.rpc.calls.slice(1, 3).map((c) => c.method), ['session/load', 'session/new']);
  assert.match(sessionsRepo.get(l.id).provider_sid, /^sid-/);
  assert.equal(l.sid, sessionsRepo.get(l.id).provider_sid);
  assert.match(eventsRepo.list(l.id).at(-1).text, /no saved copy/);
});
