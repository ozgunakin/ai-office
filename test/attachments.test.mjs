import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aio-attach-'));
process.env.AI_OFFICE_HOME = root;
const { db, accountsRepo, sessionsRepo, eventsRepo } = await import('../server/db.js');
const { UPLOAD_DIR, cleanupUploads, dropUpload, getUpload, prepareAttachments, saveUpload, takeUploads } = await import('../server/attachments.js');
const { CodexLive } = await import('../server/runners/codex.js');
const { GeminiLive } = await import('../server/runners/gemini.js');
const { KimiLive } = await import('../server/runners/kimi.js');

// 1x1 PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
/** Small valid PDF: the given text on each page (a page without text if empty) */
function pdf(pages) {
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>', ''];
  const kids = [];
  for (const t of pages) {
    const stream = t ? `BT /F1 12 Tf 72 720 Td (${t}) Tj ET` : '';
    const content = objs.length + 2, page = objs.length + 1;
    kids.push(`${page} 0 R`);
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${pages.length * 2 + 3} 0 R >> >> /Contents ${content} 0 R >>`);
    objs.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  }
  objs[1] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${pages.length} >>`;
  objs.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  let out = '%PDF-1.4\n'; const offs = [];
  objs.forEach((o, i) => { offs.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const x = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${x}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

const tick = () => new Promise((r) => setTimeout(r, 20));
const sessions = [];
test.after(() => { for (const l of sessions) l.close(); db.close(); fs.rmSync(root, { recursive: true, force: true }); });

test('uploads: type from the bytes, clean name, size and type limits', () => {
  const u = saveUpload(PNG, '../../secret/shot');
  assert.equal(u.mime, 'image/png');
  assert.equal(u.name, 'shot.png');
  assert.equal(getUpload(u.id).path, path.join(UPLOAD_DIR, u.id, 'file.png'));
  assert.equal(saveUpload(pdf(['Hi']), 'report.PDF').name, 'report.PDF');
  assert.throws(() => saveUpload(Buffer.from('#!/bin/sh\necho hi'), 'x.png'), (e) => e.status === 415);
  assert.throws(() => saveUpload(Buffer.alloc(0), 'x.png'), (e) => e.status === 400);
  assert.equal(getUpload('../etc'), null);
});

test('sent uploads are kept; unsent ones can be removed and are cleaned up after a day', () => {
  const a = saveUpload(PNG, 'a.png'), b = saveUpload(PNG, 'b.png'), c = saveUpload(PNG, 'c.png');
  assert.deepEqual(takeUploads([a.id]), [a]);
  assert.equal(dropUpload(a.id), false); // sent: shows in the chat
  assert.equal(dropUpload(b.id), true);
  assert.equal(getUpload(b.id), null);
  assert.throws(() => takeUploads([b.id]), /missing/);
  assert.throws(() => takeUploads(Array(11).fill(a.id)), /Up to 10/);
  cleanupUploads(-1);
  assert.equal(getUpload(c.id), null);
  assert.ok(getUpload(a.id));
});

test('PDF: sent as a file where the model reads PDFs, otherwise its text; scanned PDF says so', { skip: process.platform === 'win32' && 'PDF text is read with macOS (osascript); not on Windows yet' }, async () => {
  const p = saveUpload(pdf(['Quarterly revenue grew', 'Page two']), 'q.pdf');
  const native = await prepareAttachments([p], { pdf: 'native' });
  assert.equal(native.parts[0].type, 'pdf');
  assert.equal(Buffer.from(native.parts[0].data, 'base64').subarray(0, 5).toString(), '%PDF-');
  const text = await prepareAttachments([p], { pdf: 'text' });
  assert.equal(text.parts[0].type, 'text');
  assert.match(text.parts[0].text, /^<attachment name="q.pdf" pages="2">\n[\s\S]*Quarterly revenue grew[\s\S]*<\/attachment>$/);
  // A PDF over Claude's page limit is sent as text
  const long = await prepareAttachments([p], { pdf: 'native', maxPdfPages: 1 });
  assert.equal(long.parts[0].type, 'text');
  assert.match(long.notes[0], /2 pages, more than 1/);
  const scanned = await prepareAttachments([saveUpload(pdf(['']), 'scan.pdf')], { pdf: 'text' });
  assert.match(scanned.notes[0], /scan\.pdf: no text could be read/);
  const img = await prepareAttachments([saveUpload(PNG, 'i.png')]);
  assert.equal(img.parts[0].type, 'image');
  assert.equal(img.parts[0].mime, 'image/png');
});

test('Codex: images go by path, PDF as text before the message; the event keeps only file info', { skip: process.platform === 'win32' && 'PDF text is read with macOS (osascript); not on Windows yet' }, async () => {
  const account = accountsRepo.insert({ id: 'codex', provider: 'openai', auth: 'subscription', label: 'Codex' });
  class FakeRpc {
    constructor(binary, env, callbacks) { this.callbacks = callbacks; this.calls = []; }
    async request(method, params) {
      this.calls.push({ method, params });
      if (method === 'thread/start') { this.threadId = 't1'; return { thread: { id: 't1' } }; }
      if (method === 'turn/start') { setImmediate(() => this.callbacks.onNotification('turn/completed', { threadId: 't1', turn: { id: 'turn', status: 'completed' } })); return { turn: { id: 'turn' } }; }
      return {};
    }
    write() {} respond() {} reject() {} dispose() {}
  }
  const s = sessionsRepo.insert({ id: crypto.randomUUID(), account_id: account.id, provider: 'openai', mode: 'chat', title: 'T', permission: null });
  const l = new CodexLive(s, account, {}, FakeRpc); sessions.push(l); await l.ready;
  const atts = takeUploads([saveUpload(PNG, 'shot.png').id, saveUpload(pdf(['Invoice total 42']), 'inv.pdf').id]);
  l.send('What is the total?', atts);
  for (let i = 0; i < 50 && !l.rpc.calls.some((c) => c.method === 'turn/start'); i++) await tick();
  const input = l.rpc.calls.find((c) => c.method === 'turn/start').params.input;
  assert.equal(input[0].type, 'localImage');
  assert.equal(input[0].path, getUpload(atts[0].id).path);
  assert.match(input[1].text, /Invoice total 42/);
  assert.deepEqual(input[2], { type: 'text', text: 'What is the total?', text_elements: [] });
  const ev = eventsRepo.list(l.id).find((e) => e.kind === 'user');
  assert.deepEqual(ev.attachments, atts);
  assert.ok(!JSON.stringify(ev).includes('Invoice total'));
});

async function acpPrompt(Live, provider, caps, atts, text = 'Look') {
  const account = accountsRepo.insert({ id: `${provider}-${crypto.randomUUID()}`, provider, auth: 'api', label: provider });
  class FakeRpc {
    constructor(binary, env, opts) { this.opts = opts; this.calls = []; }
    async request(method, params) {
      this.calls.push({ method, params });
      if (method === 'initialize') return { agentCapabilities: { promptCapabilities: caps } };
      if (method === 'session/new') return { sessionId: `sid-${crypto.randomUUID()}` };
      if (method === 'session/prompt') return { stopReason: 'end_turn' };
      return {};
    }
    notify() {} respond() {} reject() {} dispose() {}
  }
  const s = sessionsRepo.insert({ id: crypto.randomUUID(), account_id: account.id, provider, mode: 'chat', title: 'T', permission: null });
  const l = new Live(s, account, {}, FakeRpc); sessions.push(l); await l.ready;
  l.send(text, atts);
  for (let i = 0; i < 50 && !l.rpc.calls.some((c) => c.method === 'session/prompt'); i++) await tick();
  return { l, prompt: l.rpc.calls.find((c) => c.method === 'session/prompt').params.prompt };
}

test('Gemini: image block and the PDF as an embedded file', async () => {
  const atts = takeUploads([saveUpload(PNG, 'a.png').id, saveUpload(pdf(['Hello']), 'doc.pdf').id]);
  const { prompt } = await acpPrompt(GeminiLive, 'gemini', { image: true, embeddedContext: true }, atts);
  // With a PDF present, images are embedded resources too (Gemini CLI drops the image otherwise)
  assert.deepEqual(prompt.map((p) => p.type), ['resource', 'resource', 'text']);
  assert.equal(prompt[0].resource.mimeType, 'image/png');
  assert.deepEqual({ ...prompt[1].resource, blob: undefined }, { uri: 'doc.pdf', mimeType: 'application/pdf', blob: undefined });
  const only = await acpPrompt(GeminiLive, 'gemini', { image: true, embeddedContext: true }, takeUploads([saveUpload(PNG, 'b.png').id]));
  assert.deepEqual(only.prompt.map((p) => p.type), ['image', 'text']);
  assert.equal(only.prompt[0].mimeType, 'image/png');
});

test('Kimi: PDF as text; an agent without image support gets a note instead of the image; attachments alone are enough', { skip: process.platform === 'win32' && 'PDF text is read with macOS (osascript); not on Windows yet' }, async () => {
  const atts = takeUploads([saveUpload(PNG, 'a.png').id, saveUpload(pdf(['Hello Kimi']), 'doc.pdf').id]);
  const { l, prompt } = await acpPrompt(KimiLive, 'kimi', { image: false, embeddedContext: true }, atts, '');
  assert.deepEqual(prompt.map((p) => p.type), ['text']);
  assert.match(prompt[0].text, /Hello Kimi/);
  assert.ok(eventsRepo.list(l.id).some((e) => e.kind === 'info' && /a\.png: Kimi does not accept images/.test(e.text)));
});
