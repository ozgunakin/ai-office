// Unpushed work warning: uncommitted files and commits not on any remote branch in the projects' repos. Read-only (git status / rev-list).
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { fromGit } from './platform.js';

const run = promisify(execFile);
async function git(dir, args) {
  // Runs on its own (no click): don't run fsmonitor/hook commands from the repo's config
  try { return (await run('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-C', dir, ...args], { timeout: 4000 })).stdout; } catch { return null; }
}

/** Root of the folder's repo (null if not a repo) */
export async function repoRoot(dir) {
  return fromGit(await git(dir, ['rev-parse', '--show-toplevel'])) || null;
}

/**
 * Repo state: dirty = number of uncommitted files, unpushed = number of commits not on any remote branch
 * (null in a repo with no remote: a local repo, no warning).
 */
export async function repoState(root) {
  const [status, branch, remotes, head] = await Promise.all([git(root, ['status', '--porcelain']), git(root, ['rev-parse', '--abbrev-ref', 'HEAD']), git(root, ['remote']), git(root, ['rev-parse', 'HEAD'])]);
  const dirty = status ? status.split('\n').filter(Boolean).length : 0;
  let unpushed = null;
  if (remotes?.trim()) unpushed = Number((await git(root, ['rev-list', '--count', 'HEAD', '--not', '--remotes']))?.trim()) || 0;
  // sig: list of changed files + last commit; if the user hides the warning it stays hidden until this changes
  const sig = crypto.createHash('sha1').update(`${head || ''}\n${status || ''}`).digest('hex').slice(0, 16);
  return { root, branch: branch?.trim() || null, dirty, unpushed, sig };
}

/** Repos with pending work (uncommitted files or unpushed commits) */
export const hasWork = (r) => r && (r.dirty > 0 || r.unpushed > 0);
