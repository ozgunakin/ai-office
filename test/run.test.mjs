// Proje Run: komut listesi (ekle, düzenle, sırala, sil + geri koy), öneriler, çalıştırma (çıkış kodu, günlük) ve durdurma
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aio-run-'));
process.env.AI_OFFICE_HOME = root;
const { projectsRepo } = await import('../server/db.js');
const { runCommandsRepo, suggestions, startRun, stopRun, runLogs, publicRun, activeRuns, LOG_LINES } = await import('../server/run.js');

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'aio-run-work-'));
const p = projectsRepo.insert({ id: 'p1', name: 'App', color: '#000', folder: work });
const waitFor = async (fn, ms = 15000) => { const t0 = Date.now(); while (!fn()) { if (Date.now() - t0 > ms) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 50)); } };

test('commands: add, edit, reorder, remove and restore', () => {
  const a = runCommandsRepo.add(p.id, { name: '  Dev   server ', command: 'npm run dev' });
  const b = runCommandsRepo.add(p.id, { command: 'npm test', folder: '~/x' });
  assert.equal(a.name, 'Dev server');
  assert.equal(b.name, 'npm test', 'name falls back to the command');
  assert.equal(b.folder, path.join(os.homedir(), 'x'));
  assert.equal(runCommandsRepo.add(p.id, { command: '   ' }), null, 'empty command is not added');
  assert.throws(() => runCommandsRepo.add(p.id, { command: 'x', folder: 'rel/path' }), /full path/);
  assert.equal(runCommandsRepo.update(a.id, { command: '' }), null, 'cannot blank a command');
  assert.equal(runCommandsRepo.update(a.id, { folder: '' }).folder, null, 'empty folder = main folder');
  assert.deepEqual(runCommandsRepo.reorder(p.id, [b.id, a.id, 'nope']).map((r) => r.id), [b.id, a.id]);
  const gone = runCommandsRepo.remove(b.id);
  assert.deepEqual(runCommandsRepo.list(p.id).map((r) => r.id), [a.id]);
  assert.equal(runCommandsRepo.restore(gone).id, b.id);
  assert.equal(runCommandsRepo.restore(gone), null, 'cannot restore twice');
  runCommandsRepo.remove(a.id); runCommandsRepo.remove(b.id);
});

test('suggestions from package.json (by lockfile) and Makefile, without ones already added', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aio-run-sug-'));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { dev: 'vite', test: 'node --test', prebuild: 'x', build: 'vite build' } }));
  assert.deepEqual(suggestions(dir).map((s) => s.command), ['npm run dev', 'npm test', 'npm run build']);
  fs.writeFileSync(path.join(dir, 'yarn.lock'), '');
  fs.writeFileSync(path.join(dir, 'Makefile'), '.PHONY: all\nall: build\nbuild:\n\tgo build\nX := 1\ntest: build\n');
  const s = suggestions(dir, [{ command: 'yarn test' }]);
  assert.deepEqual(s.map((x) => x.command), ['yarn dev', 'yarn build', 'make all', 'make build', 'make test']);
  assert.equal(s[0].name, 'Dev server');
  assert.equal(s.find((x) => x.command === 'make all').source, 'Makefile');
  assert.deepEqual(suggestions(null), []);
});

test('run: output goes to the log, a non-zero exit is failed', async () => {
  const c = runCommandsRepo.add(p.id, { name: 'Fails', command: `node -e "console.log('hello'); console.error('bad thing'); process.exit(3)"` });
  const r = startRun(c, work);
  assert.equal(r.status, 'running');
  assert.ok(r.pid > 0);
  await waitFor(() => publicRun(c).status !== 'running');
  const done = publicRun(c);
  assert.equal(done.status, 'failed');
  assert.equal(done.code, 3);
  const { lines } = runLogs(c.id);
  assert.ok(lines.includes('hello') && lines.includes('bad thing'), lines.join('|'));
  assert.throws(() => startRun(c, path.join(work, 'missing')), /Folder not found/);
});

test('run: exit 0 is ok; logs keep the last lines only', async () => {
  const c = runCommandsRepo.add(p.id, { name: 'Many', command: `node -e "for (let i = 0; i < ${LOG_LINES + 40}; i++) console.log('line ' + i)"` });
  startRun(c, work);
  await waitFor(() => publicRun(c).status !== 'running');
  assert.equal(publicRun(c).status, 'ok');
  const { lines } = runLogs(c.id);
  assert.equal(lines.length, LOG_LINES);
  assert.equal(lines.at(-1), `line ${LOG_LINES + 39}`);
});

test('run: a running command cannot start twice; stop ends the whole group', async () => {
  const c = runCommandsRepo.add(p.id, { name: 'Server', command: `node -e "setInterval(() => {}, 1000)" & node -e "setInterval(() => {}, 1000)"; wait` });
  const r = startRun(c, work);
  await new Promise((res) => setTimeout(res, 600));
  assert.equal(publicRun(c).status, 'running');
  assert.equal(activeRuns().filter((x) => x.id === c.id).length, 1);
  assert.equal(activeRuns()[0].project, 'App');
  assert.throws(() => startRun(c, work), /already running/);
  assert.equal(await stopRun(c.id), true);
  assert.equal(publicRun(c).status, 'stopped');
  assert.throws(() => process.kill(-r.pid, 0), 'no process is left in the group');
  assert.equal(await stopRun(c.id), false, 'stopping a stopped command does nothing');
});
