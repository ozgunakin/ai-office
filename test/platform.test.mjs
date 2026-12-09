// Platform katmanı: Windows'a özgü olanlar sadece Windows'ta çalışır (GitHub Actions → Windows), gerisi her yerde
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aio-platform-'));
process.env.AI_OFFICE_HOME = root;
const P = await import('../server/platform.js');
const { crumbs } = await import('../server/folders.js');
const { taskXml } = await import('../bin/ai-office.mjs');
const WIN = process.platform === 'win32';

test('folder crumbs start at ~ inside home, at the drive or / outside it', () => {
  assert.deepEqual(crumbs('C:\\Users\\oz\\work\\app', 'C:\\Users\\oz', path.win32).map((c) => c.name), ['~', 'work', 'app']);
  assert.deepEqual(crumbs('D:\\data\\x', 'C:\\Users\\oz', path.win32), [
    { name: 'D:', path: 'D:\\' }, { name: 'data', path: 'D:\\data' }, { name: 'x', path: 'D:\\data\\x' }]);
  assert.deepEqual(crumbs('/opt/homebrew', '/Users/oz', path.posix).map((c) => c.path), ['/', '/opt', '/opt/homebrew']);
  assert.deepEqual(crumbs('/Users/oz', '/Users/oz', path.posix), [{ name: '~', path: '/Users/oz' }]);
});

test('temporary folders are recognised; home is not one', () => {
  assert.ok(P.isTempDir(os.tmpdir()));
  assert.ok(P.isTempDir(path.join(os.tmpdir(), 'x', 'y')));
  assert.ok(!P.isTempDir(os.homedir()));
  assert.ok(!P.isTempDir(path.join(os.homedir(), 'work')) || os.tmpdir().startsWith(path.join(os.homedir(), 'work')));
});

test('paths git prints (C:/… on Windows) become this system\'s paths', () => {
  assert.equal(P.fromGit(''), '');
  assert.equal(P.fromGit('  \n'), '');
  assert.equal(P.fromGit(`${root}\n`), path.resolve(root));
});

test('the startup task runs the service hidden, for this user only, without admin rights', () => {
  const x = taskXml({ user: 'PC\\Ayşe & Co', node: 'C:\\Users\\a b\\node.exe', app: 'C:\\Users\\a b\\app\\current', workDir: 'C:\\w' });
  assert.match(x, /<LogonType>InteractiveToken<\/LogonType>/);
  assert.match(x, /<RunLevel>LeastPrivilege<\/RunLevel>/);
  assert.match(x, /<UserId>PC\\Ayşe &amp; Co<\/UserId>/);
  assert.match(x, /conhost\.exe<\/Command>/);
  assert.match(x, /<Arguments>--headless &quot;C:\\Users\\a b\\node\.exe&quot; &quot;C:\\Users\\a b\\app\\current[\\/]bin[\\/]ai-office\.mjs&quot; service<\/Arguments>/);
  assert.match(x, /<ExecutionTimeLimit>PT0S<\/ExecutionTimeLimit>/);
});

test('a folder link points at the original and goes away without touching it', () => {
  const src = fs.mkdtempSync(path.join(root, 'src-'));
  fs.writeFileSync(path.join(src, 'SKILL.md'), 'x');
  const link = path.join(root, 'link');
  P.linkDir(src, link);
  assert.equal(fs.readFileSync(path.join(link, 'SKILL.md'), 'utf8'), 'x');
  assert.ok(fs.lstatSync(link).isSymbolicLink(), 'seen as a link (junctions too on Windows)');
  P.removeLink(link);
  assert.ok(!fs.existsSync(link));
  assert.ok(fs.existsSync(path.join(src, 'SKILL.md')));
});

test('a shell command runs, with && between steps, and its tree can be stopped', { skip: !WIN && 'Windows only (cmd.exe)' }, async () => {
  const c = P.shellSpawn('echo one && echo two', { cwd: root, env: process.env });
  let out = '';
  c.stdout.on('data', (d) => { out += d; });
  assert.equal(await new Promise((r) => c.on('close', r)), 0);
  assert.match(out, /one\s+two/);
  const long = P.shellSpawn('ping -n 30 127.0.0.1 >nul', { cwd: root, env: process.env });
  await new Promise((r) => long.on('spawn', r));
  assert.ok(P.treeAlive(long.pid));
  P.killTree(long.pid, 'SIGKILL');
  await new Promise((r) => long.on('close', r));
});

test('an API key is stored encrypted for this Windows user and read back', { skip: !WIN && 'Windows only (DPAPI)' }, async () => {
  const key = { service: 'ai-office-test', account: 'acc 1', dir: root };
  await P.saveSecret({ ...key, value: 'sk-ant-secret "quoted" $x' });
  const file = fs.readdirSync(path.join(root, 'secrets'))[0];
  assert.ok(!fs.readFileSync(path.join(root, 'secrets', file), 'utf8').includes('sk-ant'), 'not stored in plain text');
  assert.equal(await P.readSecret(key), 'sk-ant-secret "quoted" $x');
  await P.deleteSecret(key);
  await assert.rejects(P.readSecret(key));
});

test('Codex\'s own program is found for this system', { skip: !WIN && 'Windows only; the Mac path is the same code' }, () => {
  const bin = P.findCodex(createRequire(import.meta.url).resolve);
  assert.match(bin, /codex\.exe$/);
  assert.ok(fs.existsSync(bin));
});

test.after(() => fs.rmSync(root, { recursive: true, force: true }));
