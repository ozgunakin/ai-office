// OS differences in one place: macOS (main platform) and Windows. On Mac everything works as before;
// things with no Windows equivalent (process folder via lsof, osascript, launchd) stay off in the callers.
import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
export const IS_WIN = process.platform === 'win32';
export const IS_MAC = process.platform === 'darwin';
/** Machine name in the UI: "this Mac" / "this PC" */
export const MACHINE = IS_WIN ? 'PC' : 'Mac';

/** OS version (telemetry): sw_vers on macOS, kernel version on Windows (like 10.0.22631) */
export function osVersion() {
  if (IS_MAC) try { return execFileSync('sw_vers', ['-productVersion'], { encoding: 'utf8' }).trim(); } catch { /* below */ }
  return os.release();
}

/** Temp folders: apps' short calls run here; never a project's place */
export const TEMP_DIRS = IS_WIN
  ? [os.tmpdir()]
  : [os.tmpdir(), '/tmp', '/private/tmp', '/var/folders', '/private/var/folders'];
export const isTempDir = (p) => {
  const d = path.resolve(String(p || ''));
  return TEMP_DIRS.some((t) => { const r = path.resolve(t); return d === r || d.startsWith(r + path.sep); });
};

/** Path from git (C:/Users/… form on Windows) to this platform's form */
export const fromGit = (p) => { const t = String(p ?? '').trim(); return t ? path.resolve(t) : ''; };

// ---------- Folder links ----------
/**
 * Link to a folder. On Windows symlinks need admin rights; for folders a junction is used, which works without them
 * (target must be an absolute path). On Mac a symlink as before.
 */
export function linkDir(target, link) {
  fs.symlinkSync(IS_WIN ? path.resolve(target) : target, link, IS_WIN ? 'junction' : 'dir');
}
/** Delete a folder link (does not touch the target). On Windows a junction sometimes goes with rmdir rather than unlink. */
export function removeLink(link) {
  try { fs.unlinkSync(link); } catch (e) { if (!IS_WIN) throw e; fs.rmdirSync(link); }
}
/** Where a disabled skill goes: the Trash on Mac, AI Office's trash folder on Windows (Node cannot move to the Recycle Bin) */
export const trashDir = (home = os.homedir()) => (IS_WIN ? path.join(home, '.ai-office', 'trash') : path.join(home, '.Trash'));
/** Link to a file. On Windows a hard link, which needs no permission (same disk); otherwise a copy. */
export function linkFile(target, link) {
  if (!IS_WIN) return fs.symlinkSync(target, link);
  try { fs.linkSync(target, link); } catch { fs.copyFileSync(target, link); }
}

// ---------- Processes ----------
/**
 * Shell command (Run): on Mac the user's login + interactive shell (nvm, PATH as in Terminal), in its own process group.
 * On Windows cmd.exe (npm scripts and && work there), without opening a window.
 */
export function shellSpawn(command, { cwd, env }) {
  if (IS_WIN) {
    return spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${command}"`],
      { cwd, env, windowsHide: true, windowsVerbatimArguments: true, stdio: ['ignore', 'pipe', 'pipe'] });
  }
  const shell = process.env.SHELL || (() => { try { return os.userInfo().shell; } catch { return null; } })() || '/bin/zsh';
  return spawn(shell, ['-l', '-i', '-c', command], { cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env });
}

/** Entries to add to PATH (Homebrew folders for launchd's narrow PATH on Mac) and the separator */
export const EXTRA_PATH = IS_WIN ? [] : ['/opt/homebrew/bin', '/usr/local/bin'];
export const withPath = (dirs, current) => [...dirs, current || (IS_WIN ? '' : '/usr/bin:/bin')].filter(Boolean).join(path.delimiter);

/** Are the command started with shellSpawn and its children still alive */
export function treeAlive(pid) {
  try { process.kill(IS_WIN ? pid : -pid, 0); return true; } catch { return false; }
}
/**
 * Stop the command with its children. On Mac, signal the process group; Windows has no groups: taskkill /T ends the tree
 * (if not forced, politely first, then /F).
 */
export function killTree(pid, signal = 'SIGTERM') {
  if (!pid) return;
  if (!IS_WIN) { try { process.kill(-pid, signal); } catch { /* finished */ } return; }
  const force = signal === 'SIGKILL';
  execFile('taskkill', ['/pid', String(pid), '/T', ...(force ? ['/F'] : [])], { windowsHide: true }, () => {});
}

// ---------- Opening in apps ----------
const startDetached = (file, args) => new Promise((resolve, reject) => {
  const p = spawn(file, args, { detached: true, stdio: 'ignore', windowsHide: true });
  p.once('error', reject);
  p.once('spawn', () => { p.unref(); resolve(); });
});

/** Open the folder in VS Code, Terminal or the file manager (only opens the folder, runs no command) */
export async function openFolderIn(app, dir) {
  if (!IS_WIN) {
    const name = { vscode: 'Visual Studio Code', terminal: 'Terminal', finder: 'Finder' }[app];
    await run('open', ['-a', name, dir], { timeout: 10_000 });
    return;
  }
  if (app === 'finder') return startDetached('explorer.exe', [dir]);
  if (app === 'vscode') return startDetached(process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'code', dir]);
  // Windows Terminal if present, otherwise a PowerShell window
  try { await startDetached('wt.exe', ['-d', dir]); }
  catch { await startDetached(process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'start', '""', '/d', dir, 'powershell.exe', '-NoExit']); }
}

/** App names (for error messages and the UI) */
export const OPEN_IN_NAMES = IS_WIN
  ? { vscode: 'VS Code', terminal: 'Terminal', finder: 'File Explorer' }
  : { vscode: 'Visual Studio Code', terminal: 'Terminal', finder: 'Finder' };

/**
 * Run a prepared script file in a new terminal window (to continue the session in Terminal).
 * On Mac a .command file is opened with Terminal; on Windows a .ps1 in PowerShell.
 */
export async function runInTerminal(file) {
  if (!IS_WIN) { await run('open', ['-a', 'Terminal', file], { timeout: 10_000 }); return; }
  const ps = ['powershell.exe', '-NoExit', '-NoLogo', '-ExecutionPolicy', 'Bypass', '-File', file];
  try { await startDetached('wt.exe', ps); }
  catch { await startDetached(process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'start', '""', ...ps]); }
}
/** Script extension for runInTerminal */
export const TERMINAL_SCRIPT_EXT = IS_WIN ? '.ps1' : '.command';

// ---------- Secrets (API keys) ----------
// Keychain on Mac (security). DPAPI on Windows: the key is encrypted for this Windows user and stored in the data folder;
// another user or machine cannot decrypt it. The key is never put on the command line (passed via stdin).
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
  if (!IS_WIN) { try { await run('security', ['delete-generic-password', '-s', service, '-a', account]); } catch { /* fine if missing */ } return; }
  fs.rmSync(secretFile(dir, service, account), { force: true });
}
/** Line in the terminal script that reads the key into an environment variable (the key is not written into the script) */
export function secretEnvLine(name, { service, account, dir }) {
  if (!IS_WIN) return `export ${name}="$(security find-generic-password -s ${service} -a '${String(account).replace(/'/g, "'\\''")}' -w)"`;
  const f = secretFile(dir, service, account).replace(/'/g, "''");
  return `Add-Type -AssemblyName System.Security; $env:${name} = [Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String((Get-Content -Raw -LiteralPath '${f}').Trim()),$null,'CurrentUser'))`;
}
/** Where the key is stored, as shown in the UI */
export const SECRET_STORE = IS_WIN ? 'Windows (encrypted for your user)' : 'Keychain';

// ---------- Installed programs ----------
/** The Claude Code the user installed (for sign-in and continuing in Terminal) */
export function findClaude(home = os.homedir()) {
  const c = IS_WIN
    ? [path.join(home, '.local', 'bin', 'claude.exe')]
    : [path.join(home, '.local/bin/claude'), '/usr/local/bin/claude', '/opt/homebrew/bin/claude'];
  return c.find((p) => fs.existsSync(p)) || 'claude';
}
/** Is Tailscale installed */
export function tailscaleInstalled() {
  const c = IS_WIN
    ? [path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Tailscale', 'tailscale.exe'), path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Tailscale', 'tailscale-ipn.exe')]
    : ['/Applications/Tailscale.app', '/opt/homebrew/bin/tailscale', '/usr/local/bin/tailscale'];
  return c.some((p) => fs.existsSync(p));
}

/**
 * The program bundled with Codex (for sign-in commands). npm installs the package matching the machine; otherwise codex on PATH.
 * Targets match the table in @openai/codex/bin/codex.js.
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
  } catch { /* no package */ }
  return 'codex';
}
