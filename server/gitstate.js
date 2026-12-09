// Push'lanmamış iş uyarısı: projelerin depolarında commit'lenmemiş dosya ve hiçbir uzak dala gitmemiş commit sayısı. Sadece okur (git status / rev-list).
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { fromGit } from './platform.js';

const run = promisify(execFile);
async function git(dir, args) {
  // Kendiliğinden çalışır (tıklama yok): deponun ayarındaki fsmonitor/hook komutları çalışmasın
  try { return (await run('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-C', dir, ...args], { timeout: 4000 })).stdout; } catch { return null; }
}

/** Klasörün deposunun kökü (depo değilse null) */
export async function repoRoot(dir) {
  return fromGit(await git(dir, ['rev-parse', '--show-toplevel'])) || null;
}

/**
 * Deponun durumu: dirty = commit'lenmemiş dosya sayısı, unpushed = hiçbir uzak dalda olmayan commit sayısı
 * (uzağı hiç olmayan depoda null: yerel depo, uyarı yok).
 */
export async function repoState(root) {
  const [status, branch, remotes, head] = await Promise.all([git(root, ['status', '--porcelain']), git(root, ['rev-parse', '--abbrev-ref', 'HEAD']), git(root, ['remote']), git(root, ['rev-parse', 'HEAD'])]);
  const dirty = status ? status.split('\n').filter(Boolean).length : 0;
  let unpushed = null;
  if (remotes?.trim()) unpushed = Number((await git(root, ['rev-list', '--count', 'HEAD', '--not', '--remotes']))?.trim()) || 0;
  // sig: değişen dosyaların listesi + son commit; kullanıcı uyarıyı gizlerse bu değişene kadar gizli kalır
  const sig = crypto.createHash('sha1').update(`${head || ''}\n${status || ''}`).digest('hex').slice(0, 16);
  return { root, branch: branch?.trim() || null, dirty, unpushed, sig };
}

/** Bekleyen işi olan depolar (commit'lenmemiş dosya ya da push'lanmamış commit) */
export const hasWork = (r) => r && (r.dirty > 0 || r.unpushed > 0);
