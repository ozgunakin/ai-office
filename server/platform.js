// İşletim sistemi farkları tek yerde: macOS (asıl platform) ve Windows. Mac'te her şey eskisi gibi çalışır;
// Windows'ta karşılığı olmayanlar (lsof ile süreç klasörü, osascript, launchd) çağıranlarda kapalı kalır.
import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
export const IS_WIN = process.platform === 'win32';
export const IS_MAC = process.platform === 'darwin';
/** Arayüzde makinenin adı: "this Mac" / "this PC" */
export const MACHINE = IS_WIN ? 'PC' : 'Mac';

/** İşletim sistemi sürümü (telemetri): macOS'ta sw_vers, Windows'ta çekirdek sürümü (10.0.22631 gibi) */
export function osVersion() {
  if (IS_MAC) try { return execFileSync('sw_vers', ['-productVersion'], { encoding: 'utf8' }).trim(); } catch { /* aşağıda */ }
  return os.release();
}

/** Geçici klasörler: uygulamaların kısa çağrıları burada açılır, hiçbir projenin yeri olmaz */
export const TEMP_DIRS = IS_WIN
  ? [os.tmpdir()]
  : [os.tmpdir(), '/tmp', '/private/tmp', '/var/folders', '/private/var/folders'];
export const isTempDir = (p) => {
  const d = path.resolve(String(p || ''));
  return TEMP_DIRS.some((t) => { const r = path.resolve(t); return d === r || d.startsWith(r + path.sep); });
};

/** git'in verdiği yol (Windows'ta C:/Users/… biçiminde) bu platformun biçimine */
export const fromGit = (p) => { const t = String(p ?? '').trim(); return t ? path.resolve(t) : ''; };

// ---------- Klasör bağlantıları ----------
/**
 * Klasöre bağlantı. Windows'ta sembolik bağlantı yönetici izni ister; klasörler için izinsiz çalışan junction kullanılır
 * (hedef tam yol olmalı). Mac'te eskisi gibi symlink.
 */
export function linkDir(target, link) {
  fs.symlinkSync(IS_WIN ? path.resolve(target) : target, link, IS_WIN ? 'junction' : 'dir');
}
/** Klasör bağlantısını sil (hedefe dokunmaz). Windows'ta junction bazen unlink'le değil rmdir'le gider. */
export function removeLink(link) {
  try { fs.unlinkSync(link); } catch (e) { if (!IS_WIN) throw e; fs.rmdirSync(link); }
}
/** Kapatılan skill'in gittiği yer: Mac'te Çöp, Windows'ta AI Office'in çöp klasörü (Geri Dönüşüm Kutusu'na Node'dan taşınamıyor) */
export const trashDir = (home = os.homedir()) => (IS_WIN ? path.join(home, '.ai-office', 'trash') : path.join(home, '.Trash'));
/** Dosyaya bağlantı. Windows'ta izin gerektirmeyen sabit bağlantı (aynı diskte), olmazsa kopya. */
export function linkFile(target, link) {
  if (!IS_WIN) return fs.symlinkSync(target, link);
  try { fs.linkSync(target, link); } catch { fs.copyFileSync(target, link); }
}

// ---------- Süreçler ----------
/**
 * Kabuk komutu (Run): Mac'te kullanıcının login + interaktif kabuğu (nvm, PATH Terminal'deki gibi), ayrı süreç grubunda.
 * Windows'ta cmd.exe (npm betikleri ve && orada çalışır), pencere açılmadan.
 */
export function shellSpawn(command, { cwd, env }) {
  if (IS_WIN) {
    return spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${command}"`],
      { cwd, env, windowsHide: true, windowsVerbatimArguments: true, stdio: ['ignore', 'pipe', 'pipe'] });
  }
  const shell = process.env.SHELL || (() => { try { return os.userInfo().shell; } catch { return null; } })() || '/bin/zsh';
  return spawn(shell, ['-l', '-i', '-c', command], { cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env });
}

/** PATH'e eklenecek yerler (Mac'te launchd'nin dar PATH'i için Homebrew klasörleri) ve ayırıcı */
export const EXTRA_PATH = IS_WIN ? [] : ['/opt/homebrew/bin', '/usr/local/bin'];
export const withPath = (dirs, current) => [...dirs, current || (IS_WIN ? '' : '/usr/bin:/bin')].filter(Boolean).join(path.delimiter);

/** shellSpawn ile başlatılan komut ve alt süreçleri hâlâ yaşıyor mu */
export function treeAlive(pid) {
  try { process.kill(IS_WIN ? pid : -pid, 0); return true; } catch { return false; }
}
/**
 * Komutu alt süreçleriyle durdur. Mac'te süreç grubuna sinyal; Windows'ta grup yok: taskkill /T ağacı bitirir
 * (force değilse önce kibarca, sonra /F).
 */
export function killTree(pid, signal = 'SIGTERM') {
  if (!pid) return;
  if (!IS_WIN) { try { process.kill(-pid, signal); } catch { /* bitmiş */ } return; }
  const force = signal === 'SIGKILL';
  execFile('taskkill', ['/pid', String(pid), '/T', ...(force ? ['/F'] : [])], { windowsHide: true }, () => {});
}

// ---------- Uygulamada açma ----------
const startDetached = (file, args) => new Promise((resolve, reject) => {
  const p = spawn(file, args, { detached: true, stdio: 'ignore', windowsHide: true });
  p.once('error', reject);
  p.once('spawn', () => { p.unref(); resolve(); });
});

/** Klasörü VS Code'da, Terminal'de ya da dosya yöneticisinde aç (sadece klasör açar, komut çalıştırmaz) */
export async function openFolderIn(app, dir) {
  if (!IS_WIN) {
    const name = { vscode: 'Visual Studio Code', terminal: 'Terminal', finder: 'Finder' }[app];
    await run('open', ['-a', name, dir], { timeout: 10_000 });
    return;
  }
  if (app === 'finder') return startDetached('explorer.exe', [dir]);
  if (app === 'vscode') return startDetached(process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'code', dir]);
  // Windows Terminal varsa o, yoksa PowerShell penceresi
  try { await startDetached('wt.exe', ['-d', dir]); }
  catch { await startDetached(process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'start', '""', '/d', dir, 'powershell.exe', '-NoExit']); }
}

/** Uygulama adları (hata mesajları ve arayüz için) */
export const OPEN_IN_NAMES = IS_WIN
  ? { vscode: 'VS Code', terminal: 'Terminal', finder: 'File Explorer' }
  : { vscode: 'Visual Studio Code', terminal: 'Terminal', finder: 'Finder' };

/**
 * Hazır bir betik dosyasını yeni bir terminal penceresinde çalıştır (oturumu Terminal'de devam ettirmek için).
 * Mac'te .command dosyası Terminal ile açılır; Windows'ta .ps1 PowerShell'de.
 */
export async function runInTerminal(file) {
  if (!IS_WIN) { await run('open', ['-a', 'Terminal', file], { timeout: 10_000 }); return; }
  const ps = ['powershell.exe', '-NoExit', '-NoLogo', '-ExecutionPolicy', 'Bypass', '-File', file];
  try { await startDetached('wt.exe', ps); }
  catch { await startDetached(process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'start', '""', ...ps]); }
}
/** runInTerminal için betik uzantısı */
export const TERMINAL_SCRIPT_EXT = IS_WIN ? '.ps1' : '.command';

// ---------- Gizli anahtarlar (API anahtarları) ----------
// Mac'te Keychain (security). Windows'ta DPAPI: anahtar bu Windows kullanıcısına şifrelenip veri klasöründe saklanır;
// başka kullanıcı ya da başka makine çözemez. Anahtar hiçbir zaman komut satırına yazılmaz (stdin'den verilir).
const q = (s) => `"${String(s).replace(/(["\\])/g, '\\$1')}"`;
const PS_PROTECT = 'Add-Type -AssemblyName System.Security; $s=[Console]::In.ReadToEnd(); [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($s),$null,"CurrentUser"))';
const PS_UNPROTECT = 'Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); [Console]::Out.Write([Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect($b,$null,"CurrentUser")))';

function withStdin(file, args, input) {
  return new Promise((resolve, reject) => {
    const p = spawn(file, args, { windowsHide: true });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', reject);
    p.on('close', (code) => (code === 0 && !/error/i.test(err) ? resolve(out) : reject(new Error(err.trim() || `${path.basename(file)} exited with code ${code}`))));
    p.stdin.end(input);
  });
}
const powershell = (script, input) => withStdin('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], input);
const secretFile = (dir, service, account) => path.join(dir, 'secrets', `${service}-${String(account).replace(/[^\w.-]/g, '_')}.dpapi`);

export async function saveSecret({ service, account, value, dir }) {
  if (!IS_WIN) { await withStdin('security', ['-i'], `add-generic-password -U -s ${q(service)} -a ${q(account)} -w ${q(value)}\n`); return; }
  const enc = (await powershell(PS_PROTECT, value)).trim();
  const f = secretFile(dir, service, account);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, enc);
}
export async function readSecret({ service, account, dir }) {
  if (!IS_WIN) return (await run('security', ['find-generic-password', '-s', service, '-a', account, '-w'])).stdout.trim();
  return (await powershell(PS_UNPROTECT, fs.readFileSync(secretFile(dir, service, account), 'utf8'))).trim();
}
export async function deleteSecret({ service, account, dir }) {
  if (!IS_WIN) { try { await run('security', ['delete-generic-password', '-s', service, '-a', account]); } catch { /* yoksa sorun değil */ } return; }
  fs.rmSync(secretFile(dir, service, account), { force: true });
}
/** Terminal betiğinde anahtarı ortam değişkenine okuyan satır (anahtar betiğe yazılmaz) */
export function secretEnvLine(name, { service, account, dir }) {
  if (!IS_WIN) return `export ${name}="$(security find-generic-password -s ${service} -a '${String(account).replace(/'/g, "'\\''")}' -w)"`;
  const f = secretFile(dir, service, account).replace(/'/g, "''");
  return `Add-Type -AssemblyName System.Security; $env:${name} = [Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String((Get-Content -Raw -LiteralPath '${f}').Trim()),$null,'CurrentUser'))`;
}
/** Arayüzde anahtarın saklandığı yer */
export const SECRET_STORE = IS_WIN ? 'Windows (encrypted for your user)' : 'Keychain';

// ---------- Kurulu programlar ----------
/** Kullanıcının kurduğu Claude Code (giriş ve Terminal'de devam için) */
export function findClaude(home = os.homedir()) {
  const c = IS_WIN
    ? [path.join(home, '.local', 'bin', 'claude.exe')]
    : [path.join(home, '.local/bin/claude'), '/usr/local/bin/claude', '/opt/homebrew/bin/claude'];
  return c.find((p) => fs.existsSync(p)) || 'claude';
}
/** Tailscale kurulu mu */
export function tailscaleInstalled() {
  const c = IS_WIN
    ? [path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Tailscale', 'tailscale.exe'), path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Tailscale', 'tailscale-ipn.exe')]
    : ['/Applications/Tailscale.app', '/opt/homebrew/bin/tailscale', '/usr/local/bin/tailscale'];
  return c.some((p) => fs.existsSync(p));
}

/**
 * Codex'in getirdiği program (giriş komutları için). npm makineye uygun paketi kurar; bulunamazsa PATH'teki codex.
 * Hedefler @openai/codex/bin/codex.js'teki tabloyla aynı.
 */
export function findCodex(resolve) {
  const arm = process.arch === 'arm64';
  const t = IS_WIN ? (arm ? ['win32-arm64', 'aarch64-pc-windows-msvc'] : ['win32-x64', 'x86_64-pc-windows-msvc'])
    : IS_MAC ? (arm ? ['darwin-arm64', 'aarch64-apple-darwin'] : ['darwin-x64', 'x86_64-apple-darwin'])
      : (arm ? ['linux-arm64', 'aarch64-unknown-linux-musl'] : ['linux-x64', 'x86_64-unknown-linux-musl']);
  try {
    const pkg = path.dirname(resolve(`@openai/codex-${t[0]}/package.json`));
    const p = path.join(pkg, 'vendor', t[1], 'bin', IS_WIN ? 'codex.exe' : 'codex');
    if (fs.existsSync(p)) return p;
  } catch { /* paket yok */ }
  return 'codex';
}
