// Memory Graph: input prepared with short ids and secrets masked; the model's answer is validated (unknown sources, kinds, links dropped)
import test from 'node:test';
import assert from 'node:assert/strict';

const { cleanGraph, convParts, extractJson, graphInput } = await import('../server/memory-graph.js');

test('input gives notes and conversations short ids, masks secrets and keeps a source table', () => {
  const { prompt, sources, counts } = graphInput({
    home: '/Users/x', projects: ['Shop'], redact: (s) => String(s).replace(/sk-\w+/g, '[secret]'),
    notes: [{ path: '/Users/x/shop/CLAUDE.md', text: 'Use ClickHouse. key sk-abc123', mtime: Date.UTC(2026, 10, 2), project: 'Shop' }, { path: '/Users/x/empty.md', text: '   ' }],
    convs: [{ id: 'arch1', office_id: 's1', title: 'Fix login', tool: 'Claude Code', cwd: '/Users/x/shop', updated_at: Date.UTC(2026, 10, 12), first: 'login loops', last: 'moved refresh into the guard', project: 'Shop' }],
  });
  assert.deepEqual(counts, { notes: 1, conversations: 1, chars: counts.chars });
  assert.match(prompt, /Projects in AI Office: Shop/);
  assert.match(prompt, /\[n1\] ~\/shop\/CLAUDE.md · edited 2026-11-02 · project Shop\nUse ClickHouse\. key \[secret\]/);
  assert.match(prompt, /\[c1\] "Fix login" · Claude Code · 2026-11-12 · ~\/shop · project Shop\nlogin loops\n→ moved refresh into the guard/);
  assert.ok(!prompt.includes('sk-abc123'));
  assert.equal(sources.n1.path, '/Users/x/shop/CLAUDE.md'); assert.equal(sources.c1.office_id, 's1'); assert.equal(sources.n2, undefined);
});

test('the answer is read even with fences or text around it, and cleaned', () => {
  const sources = { n1: { kind: 'note', path: '/a.md' }, c1: { kind: 'conv', id: 'x' } };
  const raw = extractJson('Here you go:\n```json\n' + JSON.stringify({
    areas: [
      { id: 'a1', name: 'Data pipeline', summary: 'ETL into ClickHouse.', status: 'active', project: 'Shop', items: [
        { id: 'i1', name: 'ClickHouse', kind: 'system', detail: 'Main store.', date: '2026-11-03', sources: ['n1', 'c9', 'n1'] },
        { id: 'i1', name: 'Move off MySQL', kind: 'decision', detail: 'Decided.', date: 'last week', sources: ['c1'] },
        { id: 'i3', name: '', kind: 'open' }] },
      { id: 'a2', name: 'Website', summary: 'Site.', status: 'weird', project: 'Unknown', items: [{ id: 'i4', name: 'Signup', kind: 'feature', sources: [] }] },
      { id: 'a3', name: 'Empty', items: [] }],
    links: [{ from: 'i1', to: 'i4', reason: 'Signup writes to it' }, { from: 'i4', to: 'i1', reason: 'duplicate' }, { from: 'a1', to: 'zz', reason: 'unknown' }, { from: 'a2', to: 'a2', reason: 'self' }],
  }) + '\n```\nDone.');
  const g = cleanGraph(raw, sources, ['Shop']);
  assert.deepEqual(g.areas.map((a) => a.name), ['Data pipeline', 'Website'], 'an area without items is dropped');
  const [a1, a2] = g.areas;
  assert.equal(a1.project, 'Shop'); assert.equal(a2.project, null, 'unknown project names are dropped'); assert.equal(a2.status, 'active');
  assert.deepEqual(a1.items.map((i) => i.id), ['i1', 'i1_'], 'ids are made unique; nameless items dropped');
  assert.deepEqual(a1.items[0].sources, [{ kind: 'note', path: '/a.md' }], 'unknown and repeated sources dropped');
  assert.equal(a1.items[1].date, null); assert.equal(a2.items[0].kind, 'built', 'unknown kinds become built');
  assert.deepEqual(g.links, [{ from: 'i1', to: 'i4', reason: 'Signup writes to it' }]);
  assert.throws(() => extractJson('no json here'), /did not return a map/);
  assert.throws(() => cleanGraph({ areas: [] }, sources), /empty map/);
});

test('a conversation gives its first request and last answer', () => {
  assert.deepEqual(convParts(JSON.stringify([{ role: 'user', text: 'q1' }, { role: 'assistant', text: 'a1' }, { role: 'user', text: 'q2' }, { role: 'assistant', text: 'a2' }])), { first: 'q1', last: 'a2' });
  assert.deepEqual(convParts('bad'), { first: '', last: '' });
});
