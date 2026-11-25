// "New reply": durum değişikliği (boşta kapanma, yeniden başlatma) updated_at'i ileri almamalı; cevap almalı
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aio-unread-'));
process.env.AI_OFFICE_HOME = root;
const { accountsRepo, sessionsRepo } = await import('../server/db.js');
const { LiveSession } = await import('../server/live.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('closing an idle session keeps updated_at; a reply moves it', async () => {
  accountsRepo.insert({ id: 'x', provider: 'claude', auth: 'subscription', label: 'Test' });
  const s = sessionsRepo.insert({ id: crypto.randomUUID(), provider: 'claude', account_id: 'x', mode: 'chat', title: 't', created_at: 1000, updated_at: 1000 });
  const l = new LiveSession(s, { id: 'x' });
  l.setStatus('running');
  l.setStatus('idle');
  l.close('Closed after 30 minutes idle');
  assert.equal(sessionsRepo.get(s.id).status, 'closed');
  assert.equal(sessionsRepo.get(s.id).updated_at, 1000);

  const l2 = new LiveSession(sessionsRepo.get(s.id), { id: 'x' });
  await sleep(5);
  l2.emit({ kind: 'text', text: 'Here is the answer' });
  assert.ok(sessionsRepo.get(s.id).updated_at > 1000);
  l2.close();
});
