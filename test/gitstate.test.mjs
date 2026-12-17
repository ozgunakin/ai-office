import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hasWork, repoRoot, repoState } from '../server/gitstate.js';

// Unpushed work: uncommitted files and commits that reached no remote are counted; no commit warning in a repo without a remote
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'aio-git-test-')));
const g = (dir, ...a) => execFileSync('git', ['-C', dir, ...a], { stdio: 'ignore', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

test('counts uncommitted files and commits that are on no remote', async () => {
  const repo = path.join(root, 'repo'), remote = path.join(root, 'remote.git');
  fs.mkdirSync(path.join(repo, 'sub'), { recursive: true });
  g(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a');
  assert.equal(await repoRoot(path.join(repo, 'sub')), repo);
  let s = await repoState(repo);
  assert.equal(s.dirty, 1);
  assert.equal(s.unpushed, null); // no remote: local repo
  g(repo, 'add', '.'); g(repo, 'commit', '-q', '-m', 'one');
  assert.equal(hasWork(await repoState(repo)), false);
  execFileSync('git', ['init', '-q', '--bare', remote]);
  g(repo, 'remote', 'add', 'origin', remote); g(repo, 'push', '-q', 'origin', 'main');
  fs.writeFileSync(path.join(repo, 'b.txt'), 'b'); g(repo, 'add', '.'); g(repo, 'commit', '-q', '-m', 'two');
  s = await repoState(repo);
  assert.deepEqual([s.dirty, s.unpushed, s.branch], [0, 1, 'main']);
  // sig: same for the same state, different on a new change (a dismissed warning comes back)
  assert.equal((await repoState(repo)).sig, s.sig);
  fs.writeFileSync(path.join(repo, 'c.txt'), 'c');
  assert.notEqual((await repoState(repo)).sig, s.sig);
  assert.ok(hasWork(s));
  assert.equal(await repoRoot(root), null);
});
