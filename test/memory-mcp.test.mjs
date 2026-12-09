// Hafıza araması (MCP): maskeleme, sorgu, kendi oturumunu dışarıda bırakma, proje filtresi, okuma sınırları, JSON-RPC, kural bloğu
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aio-memmcp-'));
process.env.HOME = path.join(root, 'home'); // eşitleme gerçek kayıtları okumasın
process.env.USERPROFILE = process.env.HOME; // Windows'ta os.homedir() buradan okur
fs.mkdirSync(process.env.HOME, { recursive: true });
process.env.AI_OFFICE_HOME = path.join(root, 'data');
const { projectsRepo } = await import('../server/db.js');
const { saveArchiveRecord } = await import('../server/archive.js');
const { identifyMessages } = await import('../server/archive-sources.js');
const { redact, ftsQuery, searchConversations, searchNotes, handleRpc, callTool, mcpStats, mcpGuard, clientOf } = await import('../server/memory-mcp.js');
const { withRule, hasMemoryRule, MEMORY_RULE, staleConnection } = await import('../server/memory-connect.js');

const proj = projectsRepo.insert({ id: 'p-data', name: 'Data Migration', color: '#000', folder: '/work/data' });
const rec = (sid, cwd, texts, ts = Date.now() - 3_600_000) => saveArchiveRecord(
  { sid, cwd, title: texts[0], created_at: ts, updated_at: ts, messages: identifyMessages(texts.map((text, i) => ({ role: i % 2 ? 'assistant' : 'user', text, ts: ts + i }))) },
  { key: 'test', label: 'Claude Code · subscription', provider: 'claude' });
const idA = rec('sid-a', '/work/data', ['ETL dedup sorunu', 'ReplacingMergeTree ve argMax ile duplicate kayıtları çözdük. password=hunter2secret']);
rec('sid-b', '/work/other', ['Lambda retry', 'Retry çift yazıyordu, idempotency key ekledik']);
rec('sid-self', '/work/data', ['duplicate nasıl çözmüştük?', 'bakıyorum']);

const noteFile = path.join(root, 'CLAUDE.md');
fs.writeFileSync(noteFile, '# Notes\n\n- 2026-10-15: dedup için version kolonu eklendi\n- başka bir şey\n');
const deps = { version: 't', noteFiles: () => [{ path: noteFile, project: 'Data Migration' }], projects: () => [{ id: proj.id, name: proj.name, folder: proj.folder }] };

test('redact masks common secrets and leaves plain text', () => {
  const s = redact('key AKIAABCDEFGHIJKLMNOP, token: sk-ant-abcdefghijklmnopqrstuvwxyz, password: "hunter2x", https://u:p4ss@db.example.com/x, auth: subscription');
  assert.ok(!s.includes('AKIAABCDEFGHIJKLMNOP') && !s.includes('sk-ant-') && !s.includes('hunter2x') && !s.includes('p4ss'));
  assert.ok(s.includes('auth: subscription'), 'short plain values stay');
  assert.ok(s.includes('https://[REDACTED]@db.example.com'));
});

test('ftsQuery: prefix terms, Turkish ı/i forms, OR mode', () => {
  assert.equal(ftsQuery('Lambda retry'), '"lambda"* "retry"*');
  assert.match(ftsQuery('kayıt'), /"kayıt"\* OR "kayit"\*/);
  assert.equal(ftsQuery('a b'), '');
  assert.equal(ftsQuery('foo bar', true), '"foo"* OR "bar"*');
});

test('searchConversations finds, masks, excludes the caller and filters by project', () => {
  const all = searchConversations({ query: 'duplicate' });
  assert.ok(all.some((c) => c.id === idA));
  assert.ok(all.every((c) => !c.snip.includes('hunter2secret')));
  const ex = searchConversations({ query: 'duplicate', exclude: 'sid-self' });
  assert.ok(ex.some((c) => c.id === idA) && ex.every((c) => c.title !== 'duplicate nasıl çözmüştük?'));
  const scoped = searchConversations({ query: 'retry', project: proj.id });
  assert.equal(scoped.length, 0, 'the retry session is in another folder');
  assert.equal(searchConversations({ query: 'idempotency' }).length, 1);
  assert.ok(searchConversations({ query: 'argmax replacingmergetree' })[0].project === 'Data Migration');
});

test('searchNotes ranks lines with the most terms', () => {
  const r = searchNotes({ query: 'dedup version', files: deps.noteFiles() });
  assert.equal(r[0].line, 3);
});

test('MCP: initialize, notification, tools/list, unknown method', async () => {
  const init = await handleRpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } }, deps, {});
  assert.equal(init.result.protocolVersion, '2025-11-25');
  assert.equal(await handleRpc({ jsonrpc: '2.0', method: 'notifications/initialized' }, deps, {}), null);
  const list = await handleRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, deps, {});
  assert.deepEqual(list.result.tools.map((t) => t.name), ['search_memory', 'read_session', 'read_note', 'list_projects']);
  const bad = await handleRpc({ jsonrpc: '2.0', id: 3, method: 'server/discover' }, deps, {});
  assert.equal(bad.error.code, -32601);
});

test('tools: search, read_session around a hit, read_note only for known files, stats', async () => {
  const text = await callTool('search_memory', { query: 'dedup' }, deps, { session: 'sid-self', client: 'test' });
  assert.match(text, /Notes \(1\)/);
  assert.match(text, /Conversations \(1\)/);
  const msg = text.match(/msg: (\S+)/)[1];
  const read = await callTool('read_session', { id: idA, around: msg }, deps, { session: 'sid-self' });
  assert.match(read, /HIT/);
  assert.ok(!read.includes('hunter2secret'));
  assert.match(await callTool('read_note', { path: noteFile, line: 3 }, deps), /3: - 2026-10-15/);
  assert.match(await callTool('read_note', { path: '/etc/hosts' }, deps), /Only note files/);
  assert.match(await callTool('search_memory', { query: 'x', project: 'nope' }, deps), /No project called/);
  const st = mcpStats(7);
  assert.ok(st.calls >= 4 && st.tokens > 0);
});

test('rule block is added once and removed back to the original text', () => {
  const orig = '# Rules\n\n- be nice\n';
  const on = withRule(orig, true);
  assert.ok(hasMemoryRule(on) && on.includes(MEMORY_RULE));
  assert.equal(withRule(on, true), on, 'idempotent');
  assert.equal(withRule(on, false), orig);
  assert.equal(withRule('', true), `${MEMORY_RULE}\n`);
  assert.equal(withRule(`${MEMORY_RULE}\n`, false), '');
});

test('HTTP guard: only this Mac, the right Host, no browser Origin, JSON body', () => {
  const ok = { remote: '127.0.0.1', host: '127.0.0.1:4320', origin: undefined, contentType: 'application/json' };
  assert.equal(mcpGuard(ok, 4320), null);
  assert.equal(mcpGuard({ ...ok, remote: '::ffff:127.0.0.1', host: 'localhost:4320' }, 4320), null);
  assert.equal(mcpGuard({ ...ok, remote: '100.70.1.2' }, 4320)[0], 403, 'Tailscale address');
  assert.equal(mcpGuard({ ...ok, host: 'evil.example:4320' }, 4320)[0], 403, 'DNS rebinding');
  assert.equal(mcpGuard({ ...ok, host: 'my-mac:4320' }, 4320)[0], 403, 'MagicDNS name is for the app, not /mcp');
  assert.equal(mcpGuard({ ...ok, origin: 'https://evil.example' }, 4320)[0], 403, 'browser');
  assert.equal(mcpGuard({ ...ok, contentType: 'text/plain' }, 4320)[0], 415);
});

test('client name from the User-Agent', () => {
  assert.equal(clientOf('claude-code/2.1.302 (sdk-ts)'), 'Claude Code');
  assert.equal(clientOf('codex_cli_rs/0.163.0'), 'Codex');
  assert.equal(clientOf(''), null);
});

test('a connection pointing at an old port is updated with the options already in the files', () => {
  const t = (tool, on, current, allowed = null) => ({ tool, on, current, allowed });
  const st = (on, targets, rules = [{ on: false }]) => ({ on, targets, rules });
  assert.equal(staleConnection(st(false, [t('claude', true, false)])), null, 'not connected: leave it alone');
  assert.equal(staleConnection(st(true, [t('claude', true, true), t('codex', true, true)])), null, 'up to date');
  assert.equal(staleConnection(st(true, [t('claude', false, false)])), null, 'removed by hand: not added back');
  assert.deepEqual(staleConnection(st(true, [t('claude', true, false, true), t('codex', true, true)], [{ on: true, current: false }])), { allow: true, remind: true },
    'old reminder text still counts as on');
  assert.deepEqual(staleConnection(st(true, [t('codex', true, false)])), { allow: false, remind: false });
});
