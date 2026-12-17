import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aio-kimi-'));
process.env.AI_OFFICE_HOME = root;
const { db, accountsRepo, sessionsRepo, eventsRepo } = await import('../server/db.js');
const { KimiLive, kimiModels } = await import('../server/runners/kimi.js');
const { KIMI_JS, kimiApiConfig } = await import('../server/accounts.js');
const account = accountsRepo.insert({ id: 'kimi-test', provider: 'kimi', auth: 'subscription', label: 'Kimi' });
// Kimi gives models not in `models` but in the model option of configOptions
const CONFIG = [
  { type: 'select', id: 'model', category: 'model', currentValue: 'kimi-code/kimi-for-coding', options: [{ value: 'kimi-code/kimi-for-coding', name: 'K2.8 Preview' }, { value: 'kimi-code/k3', name: 'K3' }] },
  { type: 'select', id: 'mode', category: 'mode', currentValue: 'default', options: [] },
];
class FakeRpc {
  constructor(binary, env, opts) { this.binary = binary; this.opts = opts; this.env = env; this.calls = []; this.responses = []; this.notes = []; }
  async request(method, params, timeout) {
    this.calls.push({ method, params, timeout });
    if (method === 'session/new') return { sessionId: `session_${crypto.randomUUID()}`, configOptions: CONFIG };
    if (method === 'session/load') return { configOptions: CONFIG };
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
  const s = sessionsRepo.insert({ id: crypto.randomUUID(), account_id: account.id, provider: 'kimi', mode: 'agent', cwd: root, title: 'Test', permission: 'default', ...options });
  const l = new KimiLive(s, account, { KIMI_CODE_HOME: '/x' }, FakeRpc); sessions.push(l); await l.ready; return l;
}
const tick = () => new Promise((r) => setImmediate(r));
const CANONICAL = [{ optionId: 'approve_once', name: 'Approve once', kind: 'allow_once' }, { optionId: 'approve_always', name: 'Approve for this session', kind: 'allow_always' }, { optionId: 'reject', name: 'Reject', kind: 'reject_once' }];
const perm = (l, id, params) => l.askPermission({ id, method: 'session/request_permission', params: { sessionId: l.sid, ...params } });
test.after(() => { for (const l of sessions) l.close(); db.close(); fs.rmSync(root, { recursive: true, force: true }); });

test('runs `kimi acp` with this server\'s node; sets mode and model; account default model comes from configOptions', async () => {
  const l = await make({ permission: 'auto', model: 'kimi-code/k3' });
  assert.equal(l.rpc.binary, process.execPath);
  assert.deepEqual(l.rpc.opts.args, [KIMI_JS, 'acp']);
  assert.equal(l.rpc.env.KIMI_CODE_HOME, '/x');
  assert.deepEqual(l.rpc.calls.map((c) => c.method), ['initialize', 'session/new', 'session/set_mode', 'session/set_model']);
  assert.equal(l.rpc.calls[2].params.modeId, 'auto');
  assert.equal(l.defaultModel, 'kimi-code/kimi-for-coding');
  await l.setModel(null);
  assert.equal(l.rpc.calls.at(-1).params.modelId, 'kimi-code/kimi-for-coding');
});

test('a tool that Kimi opens while streaming its arguments is written once, with its real name and full input', async () => {
  const l = await make();
  l.send('make a file'); await tick();
  const id = 't1:call_1';
  l.rpc.update(l.sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Writing it.' } });
  l.rpc.update(l.sid, { sessionUpdate: 'tool_call', toolCallId: id, title: 'Write', kind: 'edit', status: 'pending', content: [{ type: 'content', content: { type: 'text', text: '{"file_' } }] });
  l.rpc.update(l.sid, { sessionUpdate: 'tool_call_update', toolCallId: id, status: 'in_progress', content: [{ type: 'content', content: { type: 'text', text: '{"file_path":"/a' } }] });
  l.rpc.update(l.sid, { sessionUpdate: 'tool_call_update', toolCallId: id, title: 'Create hello.txt', kind: 'edit', status: 'in_progress', rawInput: { file_path: `${root}/hello.txt`, content: 'hi' }, locations: [{ path: `${root}/hello.txt` }], content: [{ type: 'content', content: { type: 'text', text: '{"file_path":"x","content":"hi"}' } }] });
  l.rpc.update(l.sid, { sessionUpdate: 'tool_call_update', toolCallId: id, status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'ok' } }] });
  // A tool started directly (without streaming): name from its kind and input
  l.rpc.update(l.sid, { sessionUpdate: 'tool_call', toolCallId: 't1:call_2', title: 'List files', kind: 'execute', status: 'in_progress', rawInput: { command: 'ls' }, content: [] });
  l.rpc.update(l.sid, { sessionUpdate: 'tool_call_update', toolCallId: 't1:call_2', status: 'failed', content: [{ type: 'content', content: { type: 'text', text: 'boom' } }] });
  l.rpc.finish({ stopReason: 'end_turn' });
  await tick(); await tick();
  const ev = eventsRepo.list(l.id);
  assert.deepEqual(ev.map((e) => e.kind), ['user', 'text', 'tool', 'tool_result', 'tool', 'tool_result', 'result']);
  assert.equal(ev[2].name, 'Write'); assert.equal(ev[2].summary, `${root}/hello.txt`); assert.match(ev[2].input, /"content":"hi"/);
  assert.equal(ev[3].isError, false);
  assert.equal(ev[4].name, 'Bash'); assert.equal(ev[4].summary, 'ls');
  assert.equal(ev[5].isError, true);
});

test('tool approvals map Approve / Always / Deny to Kimi options', async () => {
  const l = await make();
  l.send('go'); await tick();
  const toolCall = { toolCallId: 't1:c', title: 'Bash', content: [{ type: 'content', content: { type: 'text', text: 'Requesting approval to run `rm x`' } }] };
  for (const [answer, optionId] of [[{ allow: true }, 'approve_once'], [{ allow: true, always: true }, 'approve_always'], [{ allow: false }, 'reject']]) {
    perm(l, 7, { options: CANONICAL, toolCall });
    const ev = l.lastPermissionEvents()[0];
    assert.equal(ev.toolName, 'Bash'); assert.equal(ev.summary, 'run `rm x`'); assert.equal(l.status, 'waiting');
    assert(l.answer(ev.reqId, answer));
    assert.deepEqual(l.rpc.responses.pop(), { id: 7, result: { outcome: { outcome: 'selected', optionId } } });
  }
  l.rpc.finish({ stopReason: 'end_turn' });
});

test('a question becomes the question card; the picked label is sent back, Skip and unknown answers skip', async () => {
  const l = await make();
  l.send('go'); await tick();
  const options = [{ optionId: 'q0_opt_0', name: 'Red', kind: 'allow_once' }, { optionId: 'q0_opt_1', name: 'Blue', kind: 'allow_once' }, { optionId: 'q0_skip', name: 'Skip', kind: 'reject_once' }];
  const toolCall = { toolCallId: 't1:ask', title: 'AskUserQuestion', content: [{ type: 'content', content: { type: 'text', text: 'Which color?' } }] };
  perm(l, 9, { options, toolCall });
  let ev = l.lastPermissionEvents()[0];
  assert.equal(ev.toolName, 'AskUserQuestion'); assert.equal(ev.noOther, true);
  assert.deepEqual(ev.questions, [{ question: 'Which color?', options: [{ label: 'Red' }, { label: 'Blue' }] }]);
  assert(l.answer(ev.reqId, { allow: true, answers: { 'Which color?': 'Blue' } }));
  assert.deepEqual(l.rpc.responses.pop(), { id: 9, result: { outcome: { outcome: 'selected', optionId: 'q0_opt_1' } } });
  assert.match(eventsRepo.list(l.id).at(-1).decision, /answered: Blue/);
  for (const answer of [{ allow: false }, { allow: true, answers: { 'Which color?': 'Green' } }]) {
    perm(l, 10, { options, toolCall }); ev = l.lastPermissionEvents()[0];
    l.answer(ev.reqId, answer);
    assert.deepEqual(l.rpc.responses.pop(), { id: 10, result: { outcome: { outcome: 'selected', optionId: 'q0_skip' } } });
  }
  l.rpc.finish({ stopReason: 'end_turn' });
});

test('plan review: the plan is shown, every option (Revise too) is a choice, Skip cancels', async () => {
  const l = await make();
  l.send('go'); await tick();
  const options = [{ optionId: 'plan_approve', name: 'Approve', kind: 'allow_once' }, { optionId: 'plan_revise', name: 'Revise', kind: 'reject_once' }, { optionId: 'plan_reject_and_exit', name: 'Reject and Exit', kind: 'reject_once' }];
  perm(l, 11, { options, toolCall: { toolCallId: 't1:p', title: 'ExitPlanMode', content: [{ type: 'content', content: { type: 'text', text: '1. do a\n2. do b' } }, { type: 'content', content: { type: 'text', text: 'Requesting approval to exit plan mode' } }] } });
  const ev = l.lastPermissionEvents()[0];
  assert.equal(ev.detail, '1. do a\n2. do b');
  assert.deepEqual(ev.questions[0].options.map((o) => o.label), ['Approve', 'Revise', 'Reject and Exit']);
  l.answer(ev.reqId, { allow: false });
  assert.deepEqual(l.rpc.responses.pop(), { id: 11, result: { outcome: { outcome: 'cancelled' } } });
  l.rpc.finish({ stopReason: 'end_turn' });
});

test('chat: tool approvals are refused without asking, questions are still asked', async () => {
  const l = await make({ mode: 'chat', cwd: null, permission: null });
  perm(l, 3, { options: CANONICAL, toolCall: { toolCallId: 'x', title: 'Write' } });
  assert.deepEqual(l.rpc.responses.pop(), { id: 3, result: { outcome: { outcome: 'selected', optionId: 'reject' } } });
  perm(l, 4, { options: [{ optionId: 'q0_opt_0', name: 'Yes', kind: 'allow_once' }, { optionId: 'q0_skip', name: 'Skip', kind: 'reject_once' }], toolCall: { toolCallId: 'q', title: 'AskUserQuestion', content: [{ type: 'content', content: { type: 'text', text: 'Sure?' } }] } });
  assert.equal(l.lastPermissionEvents().length, 1);
});

test('a Kimi session that no longer exists continues in a new one', async () => {
  class Gone extends FakeRpc {
    async request(method, params, timeout) {
      if (method === 'session/load') { this.calls.push({ method, params }); throw new Error(`session not found: ${params.sessionId}`); }
      return super.request(method, params, timeout);
    }
  }
  const s = sessionsRepo.insert({ id: crypto.randomUUID(), account_id: account.id, provider: 'kimi', mode: 'chat', title: 'T', provider_sid: 'gone' });
  const l = new KimiLive(s, account, {}, Gone); sessions.push(l); await l.ready;
  assert.match(sessionsRepo.get(l.id).provider_sid, /^session_/);
  assert.match(eventsRepo.list(l.id).at(-1).text, /Kimi had no saved copy/);
});

test('model list comes from configOptions and is cached', async () => {
  const a = accountsRepo.insert({ id: 'kimi-models', provider: 'kimi', auth: 'subscription', label: 'K' });
  const m = await kimiModels(a, {}, FakeRpc);
  assert.deepEqual(m.list, [{ value: 'default', label: 'K2.8 Preview', description: 'K2.8 Preview' }, { value: 'kimi-code/k3', label: 'K3', description: '' }]);
  assert.equal(await kimiModels(a, {}, class { constructor() { throw new Error('should be cached'); } }), m);
});

test('API key account config names the key\'s environment variable and never holds the key', () => {
  const toml = kimiApiConfig({ platform: { id: 'moonshot-ai', baseUrl: 'https://api.moonshot.ai/v1' }, models: [{ id: 'kimi-k2.5', context_length: 262144, supports_reasoning: true, display_name: 'Kimi K2.5' }] });
  assert.match(toml, /^default_model = "moonshot-ai\/kimi-k2\.5"$/m);
  assert.match(toml, /^\[providers\."moonshot-ai"\]\ntype = "kimi"\nbase_url = "https:\/\/api\.moonshot\.ai\/v1"\napi_key_env = "KIMI_API_KEY"$/m);
  assert.match(toml, /^capabilities = \[ "tool_use", "thinking" \]$/m);
  assert.doesNotMatch(toml, /^api_key\s*=/m);
});
