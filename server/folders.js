// Klasör seçici ("Browse…"): tarayıcının kendi klasör penceresi tam yolu vermiyor, o yüzden klasörleri sunucu listeler.
// Sadece klasör adları okunur (dosya içeriği yok). Yeni klasör sadece ev klasörünün içinde açılır.
// "Choose on Mac": macOS'un kendi klasör penceresi (osascript choose folder); sadece Mac'in kendisinden gelen istekte.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const err = (status, message) => Object.assign(new Error(message), { status });
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
// Ev klasöründe gizlenenler (gizli klasörler gibi "Show hidden" ile görünür)
const HOME_NOISE = new Set(['Library']);
const NOISE = new Set(['node_modules']);
const LIMIT = 1000;

/** Klasörün alt klasörleri, ada göre (Türkçe sıralama, büyük/küçük harf duyarsız) */
export function listFolders(dir, { hidden = false, home = os.homedir() } = {}) {
  let st; try { st = fs.statSync(dir); } catch { throw err(404, `Folder not found: ${dir}`); }
  if (!st.isDirectory()) throw err(400, `Not a folder: ${dir}`);
  let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { throw err(403, 'This folder cannot be read'); }
  const dirs = ents
    .filter((e) => hidden || (!e.name.startsWith('.') && !NOISE.has(e.name) && !(dir === home && HOME_NOISE.has(e.name))))
    .filter((e) => e.isDirectory() || (e.isSymbolicLink() && isDir(path.join(dir, e.name))))
    .map((e) => ({ name: e.name, path: path.join(dir, e.name) }))
    .sort((a, b) => a.name.localeCompare(b.name, 'tr', { sensitivity: 'base', numeric: true }));
  return { path: dir, parent: dir === path.dirname(dir) ? null : path.dirname(dir), crumbs: crumbs(dir, home), dirs: dirs.slice(0, LIMIT), more: Math.max(0, dirs.length - LIMIT) };
}

/** Yolun tıklanabilir parçaları: ev klasörünün içindeyse ~'dan, değilse kökten (/ ya da C:\). Ayırıcı arayüzde gösterilir. */
export function crumbs(dir, home = os.homedir(), P = path) {
  const inHome = dir === home || dir.startsWith(home + P.sep);
  const root = inHome ? home : P.parse(dir).root;
  const out = [{ name: inHome ? '~' : root.replace(/[\\/]+$/, '') || '/', path: root }];
  let cur = root;
  for (const seg of P.relative(root, dir).split(P.sep).filter(Boolean)) { cur = P.join(cur, seg); out.push({ name: seg, path: cur }); }
  return out;
}

/** Yeni klasör (tek seviye, ev klasörünün içinde) */
export function makeFolder(parent, name, { home = os.homedir() } = {}) {
  const n = String(name ?? '').trim();
  if (!n || n === '.' || n === '..' || /[\\/:*?"<>|]/.test(n) || n.startsWith('.') || n.length > 120) throw err(400, 'Use a plain folder name, without / or \\ and not starting with a dot');
  if (!isDir(parent)) throw err(404, `Folder not found: ${parent}`);
  const target = path.join(parent, n);
  if (target !== home && !target.startsWith(home + path.sep)) throw err(403, 'New folders can only be created inside your home folder');
  try { fs.mkdirSync(target); } catch (e) { throw e.code === 'EEXIST' ? err(409, `${n} already exists here`) : err(400, `Could not create ${n}: ${e.code || e.message}`); }
  return target;
}

/** İstek bu Mac'ten mi (localhost ya da Mac'in kendi adresi, Tailscale dahil)? Mac'in penceresi sadece o zaman açılır. */
export function isLocalRequest(req) {
  const a = String(req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
  if (a === '127.0.0.1' || a === '::1') return true;
  return Object.values(os.networkInterfaces()).flat().some((i) => i?.address === a);
}

const CHOOSE_SCRIPT = [
  'on run argv',
  'activate',
  'if (count of argv) > 0 then',
  'set f to choose folder with prompt "Choose a folder for AI Office" default location (POSIX file (item 1 of argv))',
  'else',
  'set f to choose folder with prompt "Choose a folder for AI Office"',
  'end if',
  'return POSIX path of f',
  'end run',
];

/** macOS klasör penceresi; seçilen yol, vazgeçilirse null. Yol argüman olarak geçer (betiğin içine yazılmaz). */
export function chooseOnMac(start) {
  const args = CHOOSE_SCRIPT.flatMap((l) => ['-e', l]);
  if (start && isDir(start)) args.push(start);
  return new Promise((resolve, reject) => {
    execFile('osascript', args, { timeout: 10 * 60_000 }, (e, out, errOut) => {
      if (e) return /-128/.test(String(errOut)) ? resolve(null) : reject(err(400, 'The folder window could not be opened on this Mac'));
      const p = String(out).trim().replace(/\/+$/, '');
      resolve(p || '/');
    });
  });
}
