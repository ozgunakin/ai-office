// Artifacts: Artifact aracının yayınları kayıtlardan çıkarılır (model yok); quickstart/read/list sayılmaz; yerel sayfalarla birleşir
import test from 'node:test';
import assert from 'node:assert/strict';

const { antArtifacts, artifactInput, collectChatArtifacts, collectClaudeArtifacts, htmlTitle, mergeArtifacts, publishedFrom } = await import('../server/artifacts.js');
const U = 'https://claude.ai/artifact/3CyRVE3PtTotzNJ77VbVRZ', V = 'https://claude.ai/artifact/9g6Jp4XJJGP7Sb3o5AK2hX';

test('only creating or publishing counts; reading, listing and quickstart do not', () => {
  assert.deepEqual(artifactInput('Artifact', { file_path: '/a/page.html', description: 'Prototype' }), { url: null, file: '/a/page.html', title: null, description: 'Prototype' });
  assert.equal(artifactInput('Artifact', '{"action":"publish","url":"' + U + '","file_paths":["/a/x.html"]}').url, U);
  for (const action of ['quickstart', 'read', 'list', 'status']) assert.equal(artifactInput('Artifact', { action, url: U }), null);
  assert.equal(artifactInput('Write', { file_path: '/a.html' }), null);
  assert.equal(artifactInput('Artifact', 'not json'), null);
  assert.deepEqual(publishedFrom('Published /a/page.html at ' + U + ' (Version 1)'), { file: '/a/page.html', url: U });
  assert.equal(publishedFrom('Quickstart… start from https://claude.ai/artifact/S4skLPbN9WeoFmuiTfaEFy'), null, 'template links in instructions are not artifacts');
  assert.equal(htmlTitle('<html><head><title> My  page </title>'), 'My page');
});

test('a result pairs with its call, by id or in order, even when other tools run in between', () => {
  const session = { kind: 'archive', id: 's1', title: 'Design', project: 'p1', updated_at: 10 };
  const steps = [
    { name: 'Artifact', input: { action: 'quickstart' }, ts: 1 }, { text: 'Quickstart… https://claude.ai/artifact/S4skLPbN9WeoFmuiTfaEFy', ts: 2 },
    { name: 'Artifact', input: { file_path: '/a/page.html', title: 'Office prototype' }, ts: 3 }, { name: 'Read', input: {}, ts: 3 },
    { text: `Published /a/page.html at ${U} (Version 1)`, ts: 4 }, { text: 'file contents', ts: 4 },
    { name: 'Artifact', input: { action: 'publish', url: U }, ts: 6 }, { text: 'Published a new version', ts: 7 },
  ];
  const byId = [{ name: 'Artifact', input: '{"file_path":"/b/x.html"}', id: 't1', ts: 5 }, { name: 'Bash', input: '{}', id: 't2', ts: 5 },
    { text: 'ok', toolUseId: 't2', ts: 5 }, { text: `Published /b/x.html at ${V}`, toolUseId: 't1', ts: 8 }];
  const m = collectClaudeArtifacts([{ session, steps }, { session: { ...session, id: 's2', kind: 'office' }, steps: byId }]);
  assert.deepEqual([...m.keys()].sort(), [U, V].sort());
  const a = m.get(U);
  assert.equal(a.title, 'Office prototype'); assert.equal(a.file, '/a/page.html'); assert.equal(a.versions, 2); assert.equal(a.at, 7); assert.equal(a.first_at, 4);
  assert.equal(m.get(V).file, '/b/x.html'); assert.equal(m.get(V).session.id, 's2');
});

test('a local page that was published becomes one card; other pages stand alone, newest first', () => {
  const claude = collectClaudeArtifacts([{ session: { id: 's1' }, steps: [{ name: 'Artifact', input: { file_path: '/a/page.html' }, ts: 1 }, { text: `Published /a/page.html at ${U}`, ts: 2 }] }]);
  const pages = [{ path: '/a/page.html', sid: 's1', vid: 'v1', at: 5, versions: 3, title: 'The page', session: { id: 's1' } }, { path: '/b/draft.html', sid: 's2', vid: 'v2', at: 9, versions: 1, title: null, session: { id: 's2' } }];
  const out = mergeArtifacts(claude, pages);
  assert.equal(out.length, 2);
  assert.equal(out[0].kind, 'page'); assert.equal(out[0].title, 'draft.html');
  assert.equal(out[1].kind, 'claude'); assert.equal(out[1].title, 'The page'); assert.deepEqual(out[1].local, { sid: 's1', vid: 'v1', path: '/a/page.html' });
});

test('claude.ai chat artifacts: updates apply in order, the card links to its chat and carries no content', () => {
  const session = { kind: 'archive', id: 'a1', chat: 'c0ffee-uuid', title: 'Landing page', project: null, updated_at: 50 };
  const steps = [
    { name: 'artifacts', input: JSON.stringify({ id: 'page', type: 'text/html', title: 'Landing', command: 'create', content: '<h1>Hello</h1><p>v1</p>' }), ts: 10 },
    { text: 'Here it is', ts: 11 },
    { name: 'artifacts', input: { id: 'page', command: 'update', old_str: 'v1', new_str: 'v$&2' }, ts: 20 },
    { name: 'artifacts', input: { id: 'page', command: 'update', old_str: 'missing' , new_str: 'x' }, ts: 21 },
    { name: 'artifacts', input: { id: 'orphan', command: 'update', old_str: 'a', new_str: 'b' }, ts: 22 },
    { name: 'artifacts', input: 'not json', ts: 23 },
    { name: 'artifacts', input: { id: 'chart', type: 'application/vnd.ant.react', title: 'Chart', command: 'create', content: 'export default () => null' }, ts: 30 },
    { name: 'artifacts', input: { id: 'chart', type: 'application/vnd.ant.react', command: 'rewrite', content: 'export default () => 1' }, ts: 40 },
  ];
  const out = collectChatArtifacts([{ session, steps }]);
  assert.equal(out.length, 2);
  const page = out.find((a) => a.key === 'a1:page'), chart = out.find((a) => a.key === 'a1:chart');
  assert.equal(page.content, '<h1>Hello</h1><p>v$&2</p>', 'new_str is literal');
  assert.equal(page.url, 'https://claude.ai/chat/c0ffee-uuid'); assert.equal(page.title, 'Landing');
  assert.equal(page.versions, 3); assert.equal(page.first_at, 10); assert.equal(page.at, 21);
  assert.equal(chart.title, 'Chart', 'rewrite keeps the earlier title'); assert.equal(chart.content, 'export default () => 1'); assert.equal(chart.versions, 2);
  const merged = mergeArtifacts(new Map(), [], out);
  assert.equal(merged[0].key, 'a1:chart'); assert.equal(merged[0].type_label, 'React');
  assert.ok(merged.every((a) => !('content' in a) && a.size > 0));
});

test('older exports keep artifacts in the reply text as <antArtifact> tags', () => {
  const text = 'Sure.\n<antArtifact identifier="notes" type="text/markdown" title="Notes">\n# Plan\n- one</antArtifact>\nDone. <antArtifact title="no id">x</antArtifact>';
  assert.deepEqual(antArtifacts(text), [{ id: 'notes', type: 'text/markdown', title: 'Notes', language: null, command: 'create', content: '# Plan\n- one' }]);
  const out = collectChatArtifacts([{ session: { id: 'a2', chat: 'u2' }, steps: [{ text, ts: 5 }] }]);
  assert.equal(out.length, 1); assert.equal(out[0].key, 'a2:notes'); assert.equal(out[0].at, 5);
});
