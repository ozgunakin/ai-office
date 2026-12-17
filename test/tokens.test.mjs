// Tokens spent: from Claude Code / Codex logs, duplicates once, cache separate, model family and project
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { family, parseClaude, parseCodex, tokenUsage } from '../server/tokens.js';

const now = Date.now();
const iso = (ms) => new Date(ms).toISOString();
const claudeLine = (id, ts, u, model = 'claude-opus-5-5', cwd = '/w/app') => JSON.stringify({ type: 'assistant', timestamp: iso(ts), requestId: `r${id}`, cwd, message: { id: `m${id}`, model, usage: u } });

test('Claude: a reply written twice counts once; new input includes cache writes', () => {
  const u = { input_tokens: 2, cache_creation_input_tokens: 100, cache_read_input_tokens: 5000, output_tokens: 30 };
  const rows = parseClaude([claudeLine(1, now, u), claudeLine(1, now, u), JSON.stringify({ type: 'user', message: {} })].join('\n'));
  assert.equal(rows.length, 2); // deduplication when summing (same k)
  assert.deepEqual({ fresh: rows[0].fresh, cache: rows[0].cache, out: rows[0].out }, { fresh: 102, cache: 5000, out: 30 });
});

test('Codex: last turn usage, cached input apart, repeated totals skipped', () => {
  const tc = (total, input, cached, output) => JSON.stringify({ timestamp: iso(now), type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { total_tokens: total }, last_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output } } } });
  const text = [
    JSON.stringify({ timestamp: iso(now), type: 'session_meta', payload: { cwd: '/w/api' } }),
    JSON.stringify({ timestamp: iso(now), type: 'turn_context', payload: { model: 'gpt-6-astra', cwd: '/w/api' } }),
    tc(1000, 900, 600, 100), tc(1000, 900, 600, 100), tc(1500, 450, 400, 50),
  ].join('\n');
  const rows = parseCodex(text, 'f');
  assert.equal(rows.length, 2);
  assert.deepEqual([rows[0].fresh, rows[0].cache, rows[0].out, rows[0].model, rows[0].cwd], [300, 600, 100, 'gpt-6-astra', '/w/api']);
});

test('families', () => {
  assert.equal(family('claude-opus-5-5'), 'opus');
  assert.equal(family('claude-sonnet-5-5'), 'sonnet');
  assert.equal(family('gpt-6-astra'), 'gpt');
  assert.equal(family(undefined), 'other');
});

test('tokenUsage: days, today, week by project, duplicates across files once, old days left out', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aio-tokens-'));
  const proj = path.join(root, '.claude', 'projects', 'x');
  fs.mkdirSync(proj, { recursive: true });
  const u = { input_tokens: 1, cache_creation_input_tokens: 9, cache_read_input_tokens: 1000, output_tokens: 10 };
  fs.writeFileSync(path.join(proj, 'a.jsonl'), [claudeLine(1, now, u), claudeLine(2, now - 20 * 864e5, u)].join('\n'));
  fs.writeFileSync(path.join(proj, 'b.jsonl'), [claudeLine(1, now, u), claudeLine(3, now, u, 'claude-sonnet-5-5', '/w/other')].join('\n')); // m1 repeated in the resumed session
  const r = await tokenUsage({ dirs: { claude: [path.join(root, '.claude')], codex: [] }, resolve: (cwd) => (cwd === '/w/app' ? 'p1' : null), now });
  assert.equal(r.days.length, 1);
  assert.deepEqual({ fresh: r.today.fresh, cache: r.today.cache, out: r.today.out }, { fresh: 20, cache: 2000, out: 20 });
  assert.deepEqual(r.days[0].by, { opus: 20, sonnet: 20 });
  assert.deepEqual(r.weekByProject.find((x) => x.p === 'p1'), { p: 'p1', n: 20 });
  // Unchanged files are not re-read but the result stays the same
  assert.deepEqual((await tokenUsage({ dirs: { claude: [path.join(root, '.claude')], codex: [] }, now })).today, r.today);
});
