import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aio-telemetry-'));
process.env.AI_OFFICE_HOME = root;
process.env.AI_OFFICE_TELEMETRY = '1'; // git kopyasında da say (testin kendisi)
process.env.AI_OFFICE_TELEMETRY_TOKEN = 'test-token';
delete process.env.DO_NOT_TRACK;
const { db, accountsRepo } = await import('../server/db.js');
const tm = await import('../server/telemetry.js');

const DAY = 86_400_000;
const yesterday = Date.now() - DAY;
const reset = () => { db.exec("DELETE FROM usage_counts; DELETE FROM settings WHERE key = 'telemetry_active_day'"); tm.setTelemetry(true); };
const okFetch = (calls) => async (url, opts) => { calls.push({ url, body: JSON.parse(opts.body) }); return { ok: true, status: 200 }; };

test('model adı: bilinen aileler adıyla, gerisi other', () => {
  assert.equal(tm.modelTag('claude-opus-5-5'), 'claude-opus-5-5');
  assert.equal(tm.modelTag('gpt-5.5-codex'), 'gpt-5.5-codex');
  assert.equal(tm.modelTag(''), 'default');
  assert.equal(tm.modelTag('acme-internal-finetune'), 'other');
  assert.equal(tm.modelTag('claude /Users/x/secret'), 'other');
});

test('birikenler gider ve sayaçtan düşülür; son gönderilen saklanır', async () => {
  reset();
  tm.trackPage('grid', { t: yesterday });
  tm.trackPage('grid', { minute: true, t: yesterday });
  tm.trackPage('grid', { minute: true, t: yesterday });
  tm.trackSession({ provider: 'claude', mode: 'agent', model: 'sonnet' }, yesterday);
  tm.trackFeature('compare', {}, yesterday);
  tm.trackPage('home'); // bugün de gider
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
  assert.equal(events[0].properties.internal, fs.existsSync(new URL('../.git', import.meta.url)) || undefined); // git kopyası: dahili
  assert.match(events[0].timestamp, /T\d\d:00:00\.000Z$/); // geçmiş gün: o günün öğlesi
  assert.equal(db.prepare('SELECT count(*) n FROM usage_counts').get().n, 0);
  const info = tm.telemetryInfo();
  assert.equal(info.last.events.length, 6);
  assert.deepEqual(info.pending, []);
  assert.ok(!JSON.stringify(info).includes('test-token'));
  // Sonraki saat: sadece yeni artış gider, bugünün daily_active'i tekrar gitmez
  tm.trackPage('home');
  tm.trackPage('home');
  const calls2 = [];
  assert.deepEqual(await tm.flush({ fetchImpl: okFetch(calls2) }), { sent: 1 });
  const e2 = calls2[0].body.batch[0];
  assert.equal(e2.event, 'page_used'); assert.equal(e2.properties.page, 'home'); assert.equal(e2.properties.count, 2);
  assert.deepEqual(await tm.flush({ fetchImpl: okFetch([]) }), { sent: 0 });
});

test('olay kimlikleri: aynı anda aynı, gönderimden gönderime farklı; daily_active hep aynı', () => {
  reset();
  tm.trackFeature('todo_created', {}, yesterday);
  const now = Date.now();
  const a = tm.pendingEvents({ now }), b = tm.pendingEvents({ now }), c = tm.pendingEvents({ now: now + 3_600_000 });
  assert.deepEqual(a.map((e) => e.uuid), b.map((e) => e.uuid));
  assert.equal(a.find((e) => e.event === 'daily_active').uuid, c.find((e) => e.event === 'daily_active').uuid);
  assert.notEqual(a.find((e) => e.event === 'feature_used').uuid, c.find((e) => e.event === 'feature_used').uuid);
  assert.ok(a.every((e) => /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(e.uuid)));
});

test('gönderilemezse sayaçlar kalır; 30 günden eskiler atılır', async () => {
  reset();
  tm.trackFeature('todo_created', {}, yesterday);
  tm.trackFeature('todo_created', {}, Date.now() - 32 * DAY);
  await assert.rejects(tm.flush({ fetchImpl: async () => ({ ok: false, status: 503 }) }));
  assert.equal(db.prepare('SELECT count(*) n FROM usage_counts').get().n, 1);
});

test('kapalıyken sayılmaz, kapatınca bekleyenler silinir, gönderilmez', async () => {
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

test('DO_NOT_TRACK ve AI_OFFICE_TELEMETRY=0 kapatır', () => {
  reset();
  process.env.DO_NOT_TRACK = '1';
  assert.equal(tm.telemetryState().reason, 'env');
  delete process.env.DO_NOT_TRACK;
  process.env.AI_OFFICE_TELEMETRY = '0';
  assert.equal(tm.telemetryState().reason, 'env');
  process.env.AI_OFFICE_TELEMETRY = '1';
  assert.equal(tm.telemetryState().active, true);
});

test('içerik sızmaz: listede olmayan değerler other, hata mesajı gitmez', () => {
  reset();
  accountsRepo.list(); // hesaplar varsayılanlarla boş olabilir
  tm.trackPage('/Users/me/acme'); // listede yok: hiç sayılmaz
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

test('kimlik sıfırlanınca değişir', () => {
  const a = tm.installId();
  const b = tm.resetInstallId();
  assert.notEqual(a, b);
  assert.match(b, /^[0-9a-f-]{36}$/);
});
