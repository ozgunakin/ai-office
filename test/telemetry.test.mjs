import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aio-telemetry-'));
process.env.AI_OFFICE_HOME = root;
process.env.AI_OFFICE_TELEMETRY = '1'; // count in a git checkout too (the test itself)
process.env.AI_OFFICE_TELEMETRY_TOKEN = 'test-token';
delete process.env.DO_NOT_TRACK;
const { db, accountsRepo } = await import('../server/db.js');
const tm = await import('../server/telemetry.js');

const DAY = 86_400_000;
const yesterday = Date.now() - DAY;
const reset = () => { db.exec("DELETE FROM usage_counts; DELETE FROM settings WHERE key = 'telemetry_active_day'"); tm.setTelemetry(true); };
const okFetch = (calls) => async (url, opts) => { calls.push({ url, body: JSON.parse(opts.body) }); return { ok: true, status: 200 }; };

test('model name: known families by name, the rest other', () => {
  assert.equal(tm.modelTag('claude-opus-5-5'), 'claude-opus-5-5');
  assert.equal(tm.modelTag('gpt-5.5-codex'), 'gpt-5.5-codex');
  assert.equal(tm.modelTag(''), 'default');
  assert.equal(tm.modelTag('acme-internal-finetune'), 'other');
  assert.equal(tm.modelTag('claude /Users/x/secret'), 'other');
});

test('accumulated counts are sent and subtracted from counters; last sent is kept', async () => {
  reset();
  tm.trackPage('grid', { t: yesterday });
  tm.trackPage('grid', { minute: true, t: yesterday });
  tm.trackPage('grid', { minute: true, t: yesterday });
  tm.trackSession({ provider: 'claude', mode: 'agent', model: 'sonnet' }, yesterday);
  tm.trackFeature('compare', {}, yesterday);
  tm.trackPage('home'); // today goes too
  const calls = [];
  const r = await tm.flush({ fetchImpl: okFetch(calls) });
  const events = calls.flatMap((c) => c.body.batch);
  assert.equal(r.sent, 6);
  assert.match(calls[0].url, /posthog\.com\/batch/);
  assert.equal(calls[0].body.api_key, 'test-token');
  assert.deepEqual(events.map((e) => e.event).sort(), ['daily_active', 'daily_active', 'feature_used', 'page_used', 'page_used', 'session_started']);
  const page = events.find((e) => e.event === 'page_used' && e.properties.page === 'grid').properties;
  assert.equal(page.count, 1); assert.equal(page.minutes, 2); assert.equal(page.device, 'mac');
  assert.equal(events[0].distinct_id, tm.installId());
  assert.equal(events[0].properties.$geoip_disable, true);
  assert.ok(events.every((e) => e.properties.edition === 'product'));
  assert.equal(events[0].properties.internal, fs.existsSync(new URL('../.git', import.meta.url)) || undefined); // git checkout: internal
  assert.match(events[0].timestamp, /T\d\d:00:00\.000Z$/); // past day: noon of that day
  assert.equal(db.prepare('SELECT count(*) n FROM usage_counts').get().n, 0);
  const info = tm.telemetryInfo();
  assert.equal(info.last.events.length, 6);
  assert.deepEqual(info.pending, []);
  assert.ok(!JSON.stringify(info).includes('test-token'));
  // Next hour: only the new increase goes, today's daily_active is not sent again
  tm.trackPage('home');
  tm.trackPage('home');
  const calls2 = [];
  assert.deepEqual(await tm.flush({ fetchImpl: okFetch(calls2) }), { sent: 1 });
  const e2 = calls2[0].body.batch[0];
  assert.equal(e2.event, 'page_used'); assert.equal(e2.properties.page, 'home'); assert.equal(e2.properties.count, 2);
  assert.deepEqual(await tm.flush({ fetchImpl: okFetch([]) }), { sent: 0 });
});

test('event ids: same at the same moment, different between sends; daily_active always the same', () => {
  reset();
  tm.trackFeature('todo_created', {}, yesterday);
  const now = Date.now();
  const a = tm.pendingEvents({ now }), b = tm.pendingEvents({ now }), c = tm.pendingEvents({ now: now + 3_600_000 });
  assert.deepEqual(a.map((e) => e.uuid), b.map((e) => e.uuid));
  assert.equal(a.find((e) => e.event === 'daily_active').uuid, c.find((e) => e.event === 'daily_active').uuid);
  assert.notEqual(a.find((e) => e.event === 'feature_used').uuid, c.find((e) => e.event === 'feature_used').uuid);
  assert.ok(a.every((e) => /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(e.uuid)));
});

test('if sending fails counters stay; ones older than 30 days are dropped', async () => {
  reset();
  tm.trackFeature('todo_created', {}, yesterday);
  tm.trackFeature('todo_created', {}, Date.now() - 32 * DAY);
  await assert.rejects(tm.flush({ fetchImpl: async () => ({ ok: false, status: 503 }) }));
  assert.equal(db.prepare('SELECT count(*) n FROM usage_counts').get().n, 1);
});

test('off by default until the user answers; asked once they do', () => {
  reset();
  db.exec("DELETE FROM settings WHERE key = 'telemetry'");
  const prev = process.env.AI_OFFICE_TELEMETRY; process.env.AI_OFFICE_TELEMETRY = '1'; // count as an install, not a git checkout
  try {
    assert.deepEqual([tm.telemetryState().on, tm.telemetryState().asked, tm.telemetryState().reason], [false, false, 'off']);
    tm.setTelemetry(false);
    assert.deepEqual([tm.telemetryState().on, tm.telemetryState().asked], [false, true]);
    tm.setTelemetry(true);
    assert.deepEqual([tm.telemetryState().active, tm.telemetryState().asked], [true, true]);
  } finally { if (prev === undefined) delete process.env.AI_OFFICE_TELEMETRY; else process.env.AI_OFFICE_TELEMETRY = prev; }
});

test('not counted while off, pending ones deleted when turned off, nothing sent', async () => {
  reset();
  tm.trackFeature('compare', {}, yesterday);
  tm.setTelemetry(false);
  assert.equal(db.prepare('SELECT count(*) n FROM usage_counts').get().n, 0);
  tm.trackFeature('compare', {}, yesterday);
  assert.equal(db.prepare('SELECT count(*) n FROM usage_counts').get().n, 0);
  const calls = [];
  assert.deepEqual(await tm.flush({ fetchImpl: okFetch(calls) }), { sent: 0 });
  assert.equal(calls.length, 0);
  assert.equal(tm.telemetryState().reason, 'off');
});

test('DO_NOT_TRACK and AI_OFFICE_TELEMETRY=0 turn it off', () => {
  reset();
  process.env.DO_NOT_TRACK = '1';
  assert.equal(tm.telemetryState().reason, 'env');
  delete process.env.DO_NOT_TRACK;
  process.env.AI_OFFICE_TELEMETRY = '0';
  assert.equal(tm.telemetryState().reason, 'env');
  process.env.AI_OFFICE_TELEMETRY = '1';
  assert.equal(tm.telemetryState().active, true);
});

test('no content leaks: values not in the list become other, no error message is sent', () => {
  reset();
  accountsRepo.list(); // accounts may be empty with defaults
  tm.trackPage('/Users/me/acme'); // not in the list: never counted
  tm.trackFeature('memory_tool', { tool: 'drop_tables' }, yesterday);
  tm.trackSession({ provider: 'acme-llm', mode: 'x', model: 'acme-secret-model', via: 'hack' }, yesterday);
  tm.trackError(Object.assign(new Error('ENOENT: /Users/me/secret/file.txt'), { code: 'ENOENT', status: 404 }), yesterday);
  tm.trackError(new Error('boom /Users/me/repo'), yesterday);
  const text = JSON.stringify(tm.pendingEvents());
  assert.ok(!text.includes('/Users/me'));
  assert.ok(!text.includes('acme'));
  assert.ok(!text.includes('drop_tables'));
  const ev = tm.pendingEvents().filter((e) => e.event === 'error').map((e) => [e.properties.status, e.properties.code]);
  assert.deepEqual(ev.sort(), [[404, 'ENOENT'], [500, 'none']]);
});

test('id changes when reset', () => {
  const a = tm.installId();
  const b = tm.resetInstallId();
  assert.notEqual(a, b);
  assert.match(b, /^[0-9a-f-]{36}$/);
});
