import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Ask memory: notes go to the model with path and date, empty files skipped, very long text truncated; unsupported provider rejected
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aio-ask-test-')));
process.env.HOME = path.join(root, 'home');
process.env.USERPROFILE = process.env.HOME; // on Windows os.homedir() reads from here
process.env.AI_OFFICE_HOME = path.join(root, 'data');
fs.mkdirSync(process.env.HOME, { recursive: true });
const { db } = await import('../server/db.js');
const { askMemory, askPrompt, notesText, parseSearches, sharedPrompt } = await import('../server/ask-memory.js');
test.after(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });

const write = (name, text) => { const f = path.join(process.env.HOME, name); fs.writeFileSync(f, text); return f; };

test('notesText: each file under its home-relative path and date, empty files skipped', () => {
  const a = write('a.md', 'Branch names: FEATURE-<topic>-<ddmmyy>-OA\n');
  const b = write('b.md', '   \n');
  const { text, count } = notesText([{ path: a, mtime: Date.UTC(2026, 9, 20) }, { path: b }, { path: path.join(root, 'missing.md') }]);
  assert.equal(count, 1);
  assert.match(text, /^### ~[\\/]a\.md \(modified 2026-10-20\)\n\nBranch names/);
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

test('shared memory: search words come one per line, cleaned; the question is used when the model gives nothing', () => {
  assert.deepEqual(parseSearches('1. login redirect\n- "token refresh"\n\nlogin redirect\n', 'q'), ['login redirect', 'token refresh']);
  assert.deepEqual(parseSearches('', 'what about login?'), ['what about login?']);
  assert.equal(parseSearches(Array.from({ length: 10 }, (_, i) => `word${i}`).join('\n'), 'q').length, 6);
});

test('shared memory: the prompt carries what was searched, note and conversation excerpts with their sources, then the question', () => {
  const p = sharedPrompt({ scopeName: 'the project "Shop"', notes: '', searches: ['login', 'giriş'], question: 'How did we fix login?',
    notesFiles: [{ path: `${process.env.HOME}/shop/CLAUDE.md`, line: 4, mtime: Date.UTC(2026, 10, 2), snip: 'Token refresh lives in the router guard' }],
    convs: [{ title: 'Fix login', tool: 'Claude Code', ts: Date.UTC(2026, 10, 12), cwd: `${process.env.HOME}/shop`, text: 'moved refresh into the guard' }] });
  assert.match(p, /Searched for: login · giriş/);
  assert.match(p, /### ~\/shop\/CLAUDE.md:4 \(modified 2026-11-02\)/);
  assert.match(p, /### "Fix login" · Claude Code · 2026-11-12 · ~\/shop/);
  assert.ok(p.trim().endsWith('Question: How did we fix login?'));
  assert.match(sharedPrompt({ scopeName: 'x', notes: '', notesFiles: [], convs: [], searches: ['a'], question: 'q' }), /\(nothing found\)/);
});
