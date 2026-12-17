import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileLinks, openableOutside } from '../server/files.js';

const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'aio-files-home-')));
const tmp = fs.realpathSync(os.tmpdir());
const put = (p, body = 'x') => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, body); return p; };
const cwd = path.join(home, 'proj');
put(path.join(cwd, 'out', 'chart.png')); put(path.join(cwd, 'out', 'page.html'), '<img src="chart.png">');
put(path.join(home, 'Desktop', 'report.pdf')); put(path.join(home, '.ssh', 'id.png')); put(path.join(home, 'Library', 'x.png'));
const shot = put(path.join(tmp, `aio-shot-${crypto.randomUUID()}.png`));
const L = fileLinks(crypto.randomBytes(32));
const session = { id: 's1', mode: 'agent', cwd };
test.after(() => { fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(shot, { force: true }); });

/** Open the link with the server's serve() function: { status, file } */
function open(url) {
  const [, token, rest] = url.match(/^\/files\/([^/]+)\/(.*)$/);
  return new Promise((resolve) => {
    const res = { set() { return res; }, status(s) { res.code = s; return res; }, send(m) { resolve({ status: res.code, msg: m }); }, sendFile(f) { resolve({ status: 200, file: f }); }, headersSent: false };
    L.serve(() => session)({ params: { token, 0: decodeURIComponent(rest) } }, res);
  });
}

test('outside the session folder: home (no hidden folders, no ~/Library) and temp folders', () => {
  assert.equal(openableOutside(path.join(home, 'Desktop', 'report.pdf'), home), true);
  assert.equal(openableOutside(path.join(home, '.ssh', 'id.png'), home), false);
  assert.equal(openableOutside(path.join(home, 'Library', 'x.png'), home), false);
  assert.equal(openableOutside(shot, home), true);
  assert.equal(openableOutside('/etc/hosts', home), false);
});

test('links: session folder (relative works), home, ~/ and temp; hidden and other places refused', async () => {
  assert.equal((await open(L.link(session, 'out/chart.png', home))).file, path.join(cwd, 'out', 'chart.png'));
  assert.equal((await open(L.link(session, '~/Desktop/report.pdf', home))).file, path.join(home, 'Desktop', 'report.pdf'));
  assert.equal((await open(L.link(session, shot, home))).file, shot);
  assert.throws(() => L.link(session, '~/.ssh/id.png', home), (e) => e.status === 403);
  assert.throws(() => L.link(session, process.execPath, home), (e) => e.status === 403); // a file that exists but is outside the allowed places
  assert.throws(() => L.link(session, 'missing.png', home), (e) => e.status === 404);
  // Chat session: no folder, absolute path only
  assert.throws(() => L.link({ id: 's2', mode: 'chat' }, 'a.png', home), (e) => e.status === 400);
  assert.ok(L.link({ id: 's2', mode: 'chat' }, shot, home));
});

test('a link outside the session folder only reaches its own folder; a tampered root fails the signature', async () => {
  const url = L.link(session, '~/Desktop/report.pdf', home);
  const up = url.replace(/report\.pdf$/, '..%2Fproj%2Fout%2Fchart.png');
  assert.equal((await open(up)).status, 403);
  const other = Buffer.from(home).toString('base64url');
  const forged = url.replace(/\.([\w-]+)\.([\w-]+)\//, `.${other}.$2/`);
  assert.equal((await open(forged)).status, 403);
  // A relative image in HTML opens with the same link in the session folder
  const page = L.link(session, 'out/page.html', home);
  assert.equal((await open(page.replace(/page\.html$/, 'chart.png'))).file, path.join(cwd, 'out', 'chart.png'));
});

test('every non-image file is served in a sandbox, PDFs and images are not', async () => {
  const headersOf = (url) => {
    const [, token, rest] = url.match(/^\/files\/([^/]+)\/(.*)$/);
    return new Promise((resolve) => {
      let h = {};
      const res = { set(x) { h = { ...h, ...x }; return res; }, status() { return res; }, send() { resolve(null); }, sendFile() { resolve(h); }, headersSent: false };
      L.serve(() => session)({ params: { token, 0: decodeURIComponent(rest) } }, res);
    });
  };
  put(path.join(cwd, 'out', 'evil.shtml'), '<script>1</script>');
  assert.match((await headersOf(L.link(session, 'out/evil.shtml')))['Content-Security-Policy'], /^sandbox/);
  assert.equal((await headersOf(L.link(session, 'out/chart.png')))['Content-Security-Policy'], undefined);
});

test('a file directly in the home folder opens alone, not the whole home folder', async () => {
  const top = put(path.join(home, 'top.png'));
  const url = L.link(session, '~/top.png', home);
  assert.equal((await open(url)).file, top);
  const sibling = url.replace(/\/[^/]*$/, '/Desktop/report.pdf');
  assert.notEqual((await open(sibling)).status, 200);
});
