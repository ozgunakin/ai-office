// Add-ons: source address check, addon.json validation, folder source, enable/disable, endpoints and page files
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aio-addons-'));
process.env.AI_OFFICE_HOME = path.join(root, 'home');
const express = (await import('express')).default;
const ao = await import('../server/addons.js');

// A source folder with two add-ons: hello (server + page), bad (invalid id)
const src = path.join(root, 'src');
const write = (rel, body) => { fs.mkdirSync(path.dirname(path.join(src, rel)), { recursive: true }); fs.writeFileSync(path.join(src, rel), body); };
write('hello/addon.json', JSON.stringify({ id: 'hello', name: 'Hello', version: '1.2.0', api: 1, description: 'Says hi', icon: '<path d="M1 1h2"/>', server: 'server.js', page: 'page.js', style: 'style.css' }));
write('hello/server.js', `
globalThis.aioffice.settings.set('hello_loaded', '1'); // tools are ready while the module loads, too
let started = 0, stopped = 0;
export default function setup(ai) {
  ai.router.get('/ping', ai.wrap(async (req, res) => res.json({ id: ai.id, started, stopped })));
  return { check: () => ({ ok: globalThis.aioffice.settings.all().hello_access !== 'no', detail: 'checked' }), start() { started++; }, stop() { stopped++; } };
}`);
write('hello/page.js', 'export default { view: () => "<div>hi</div>" };');
write('hello/style.css', '.hello { color: red; }');
write('bad/addon.json', JSON.stringify({ id: 'Bad Id', name: 'Bad' }));

test('git addresses: ssh, https, scp style and CodeCommit; never file:// or ext::', () => {
  for (const ok of ['ssh://git-codecommit.eu-central-1.amazonaws.com/v1/repos/ai-office-addons', 'https://github.com/a/b.git', 'git@bitbucket.org:team/addons.git', 'codecommit::eu-central-1://ai-office-addons']) assert.equal(ao.gitUrl(ok), ok);
  for (const bad of ['file:///tmp/x', 'ext::sh -c touch% /tmp/pwned', '/Users/me/addons', '~/addons', 'https://a b', '']) assert.equal(ao.gitUrl(bad), null);
});

test('addon.json is checked: id shape, reserved page names, newer API, files inside the folder', () => {
  const dir = path.join(root, 'm');
  const man = (m, files = []) => { fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'addon.json'), JSON.stringify(m)); for (const f of files) fs.writeFileSync(path.join(dir, f), ''); return ao.readManifest(dir); };
  assert.equal(man({ id: 'ok-one', page: 'page.js' }, ['page.js']).error, undefined);
  assert.match(man({ id: 'Bad Id' }).error, /lowercase/);
  assert.match(man({ id: 'memory' }).error, /page name/);
  assert.match(man({ id: 'future', api: 99 }).error, /newer AI Office/);
  assert.match(man({ id: 'missing', server: 'server.js' }).error, /server file not found/);
  fs.writeFileSync(path.join(root, 'outside.js'), '');
  assert.match(man({ id: 'escape', server: '../outside.js' }).error, /server file not found/);
  assert.equal(man({ id: 'svg', icon: '<path onload="x()"/>' }).icon, null);
  assert.equal(ao.readManifest(path.join(root, 'nothing')), null);
});

test('a folder source is read in place; its add-ons start off', async () => {
  await assert.rejects(ao.addSource(path.join(root, 'nope')), /Folder not found/);
  await assert.rejects(ao.addSource('relative/path'), /full folder path/);
  const empty = path.join(root, 'empty'); fs.mkdirSync(empty);
  await assert.rejects(ao.addSource(empty), /No add-ons found/);
  await ao.addSource(src);
  await assert.rejects(ao.addSource(src), /already added/);
  const { sources, addons } = ao.publicAddons();
  assert.equal(sources.length, 1);
  assert.equal(sources[0].kind, 'folder');
  const hello = addons.find((a) => a.id === 'hello');
  assert.deepEqual([hello.name, hello.version, hello.on, hello.page, hello.error], ['Hello', '1.2.0', false, true, null]);
  assert.match(addons.find((a) => a.name === 'Bad').error, /lowercase/);
});

test('turning on loads the server module, runs its check, mounts its routes; off stops it', async () => {
  const app = express();
  app.use(express.json());
  const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => res.status(e.status || 500).json({ error: e.message }));
  const fail = (status, message) => Object.assign(new Error(message), { status });
  ao.initAddons(app, { wrap, fail, broadcast: () => {}, startSession: async () => ({ id: 's' }), fileLink: () => '/files/x' });
  const srv = app.listen(0);
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    assert.equal((await fetch(`${base}/api/addon/hello/ping`)).status, 404); // disabled
    globalThis.aioffice.settings.set('hello_access', 'no');
    const denied = await ao.setAddon('hello', true);
    assert.equal(denied.access.ok, false);
    assert.equal(ao.addonOn('hello'), false); // not enabled without access
    assert.equal(globalThis.aioffice.settings.all().hello_loaded, '1');
    const forced = await ao.setAddon('hello', true, { force: true });
    assert.equal(forced.addons.hello, true);
    const r = await (await fetch(`${base}/api/addon/hello/ping`)).json();
    assert.equal(r.id, 'hello');
    const files = ao.clientFiles('hello');
    assert.match(files.page, /export default/);
    assert.match(files.style, /\.hello/);
    await assert.rejects(ao.setAddon('bad-id', true), /Unknown add-on/);
    await ao.setAddon('hello', false);
    assert.equal(ao.addonOn('hello'), false);
    assert.equal((await fetch(`${base}/api/addon/hello/ping`)).status, 404);
    assert.throws(() => ao.clientFiles('hello'), /turned off/);
  } finally { srv.close(); }
});

test('the same id from a second source is refused', async () => {
  const other = path.join(root, 'other');
  fs.mkdirSync(path.join(other, 'hello'), { recursive: true });
  fs.writeFileSync(path.join(other, 'hello', 'addon.json'), JSON.stringify({ id: 'hello', name: 'Hello again' }));
  await assert.rejects(ao.addSource(other), /already installed/);
});

test('removing a source turns its add-ons off and forgets it', async () => {
  await ao.setAddon('hello', true, { force: true });
  const id = ao.publicAddons().sources[0].id;
  await ao.removeSource(id);
  assert.equal(ao.addonOn('hello'), false);
  assert.equal(ao.publicAddons().sources.length, 0);
  assert.ok(fs.existsSync(src)); // a folder source is not deleted
});

test('git sign-in failures say what to do instead of the raw error', async () => {
  const ssh = 'ssh://git-codecommit.eu-central-1.amazonaws.com/v1/repos/ai-office-addons';
  const key = await ao.gitAccessHelp(ssh, 'git@x: Permission denied (publickey).\nfatal: Could not read from remote repository.');
  assert.match(key.message, /passphrase/);
  assert.match(key.cmd, /^ssh-add --apple-use-keychain /);
  const host = await ao.gitAccessHelp('git@bitbucket.org:team/addons.git', 'Host key verification failed.\nfatal: Could not read from remote repository.');
  assert.match(host.message, /bitbucket\.org/);
  assert.equal(host.cmd, 'git ls-remote git@bitbucket.org:team/addons.git');
  const https = await ao.gitAccessHelp('https://github.com/team/addons.git', "fatal: could not read Username for 'https://github.com': terminal prompts disabled");
  assert.match(https.message, /username and password/);
  assert.equal(await ao.gitAccessHelp(ssh, 'fatal: repository not found'), null);
});
