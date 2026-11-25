import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Ask memory: notlar yol ve tarihle modele gider, boş dosya atlanır, çok uzun metin kesilir; desteklenmeyen sağlayıcı reddedilir
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aio-ask-test-')));
process.env.HOME = path.join(root, 'home');
process.env.AI_OFFICE_HOME = path.join(root, 'data');
fs.mkdirSync(process.env.HOME, { recursive: true });
const { db } = await import('../server/db.js');
const { askMemory, askPrompt, notesText } = await import('../server/ask-memory.js');
test.after(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });

const write = (name, text) => { const f = path.join(process.env.HOME, name); fs.writeFileSync(f, text); return f; };

test('notesText: each file under its home-relative path and date, empty files skipped', () => {
  const a = write('a.md', 'Branch names: FEATURE-<topic>-<ddmmyy>-OA\n');
  const b = write('b.md', '   \n');
  const { text, count } = notesText([{ path: a, mtime: Date.UTC(2026, 9, 20) }, { path: b }, { path: path.join(root, 'missing.md') }]);
  assert.equal(count, 1);
  assert.match(text, /^### ~\/a\.md \(modified 2026-10-20\)\n\nBranch names/);
  assert.doesNotMatch(text, /b\.md/);
});

test('notesText: very long notes are cut and say so', () => {
  const big = write('big.md', 'x'.repeat(450_000));
  const { text } = notesText([{ path: big }]);
  assert.ok(text.length < 401_000);
  assert.match(text, /cut: \d+ more characters/);
});

test('askPrompt: scope, notes, then the question last', () => {
  const p = askPrompt('the project "Demo"', '### ~/a.md\n\nnote', 'What is the branch rule?');
  assert.match(p, /^Notes for: the project "Demo"/);
  assert.ok(p.trimEnd().endsWith('Question: What is the branch rule?'));
});

test('askMemory: other providers are refused before any call', async () => {
  await assert.rejects(askMemory({ account: { provider: 'gemini' }, prompt: 'x', onDelta: () => {} }), /Claude and ChatGPT/);
});
