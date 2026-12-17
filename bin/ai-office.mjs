#!/usr/bin/env node
// ai-office (Windows): starts, stops and updates AI Office on this PC. On Mac, bin/ai-office (bash, launchd) is used.
// Install layout (packaging/windows/install.ps1), under %LOCALAPPDATA%\ai-office:
//   node\node.exe          AI Office's own Node (not added to PATH; the user's Node is untouched)
//   app\<version>\         package + node_modules; app\current is a junction to that version
//   bin\ai-office.cmd      this command (on PATH); sets AI_OFFICE_NODE and AI_OFFICE_APP
// Service: a Task Scheduler task that runs at logon. A console program started from a task opens a window;
// conhost --headless does not. The task runs this file with `service`: it starts the server, writes its output to server.log
// and restarts it if it crashes (like launchd's KeepAlive).
import { execFile, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOME = os.homedir();
const DATA_DIR = process.env.AI_OFFICE_HOME || path.join(HOME, '.ai-office');
const ROOT = process.env.AI_OFFICE_ROOT || path.join(process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local'), 'ai-office');
// Node reports the real path even when called via the junction; use app\current so the service keeps the same path after updates
const APP_DIR = process.env.AI_OFFICE_APP || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NODE = process.env.AI_OFFICE_NODE || process.execPath;
const TASK = process.env.AI_OFFICE_TASK || 'AI Office';
const SERVICE_FILE = path.join(DATA_DIR, 'service.json'); // port and the paths the service uses
const PID_FILE = path.join(DATA_DIR, 'service.pid'); // pid of the process holding the service (killed with its process tree on stop)
const STOP_FILE = path.join(DATA_DIR, 'service.stop'); // if present, the service does not restart the server
const LOG = path.join(DATA_DIR, 'server.log');
const RELEASES = 'https://github.com/ozgunakin/ai-office/releases';
const SYS32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');

const die = (msg) => { console.error(msg); process.exit(1); };
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const port = () => Number(process.env.PORT || readJson(SERVICE_FILE)?.port || 4320);
const token = () => { try { return fs.readFileSync(path.join(DATA_DIR, 'token'), 'utf8').trim(); } catch { return null; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const version = () => readJson(path.join(APP_DIR, 'package.json'))?.version || '?';
const sys = (exe, args, opts = {}) => spawnSync(path.join(SYS32, exe), args, { encoding: 'utf8', windowsHide: true, ...opts });

async function answering(p = port()) {
  try { await fetch(`http://127.0.0.1:${p}/hello.json`, { signal: AbortSignal.timeout(2000) }); return true; } catch { return false; }
}
async function waitUp(p, sec = 25) {
  for (let i = 0; i < sec; i++) { if (await answering(p)) return true; await sleep(1000); }
  return false;
}
function whyDown() {
  try {
    const lines = fs.readFileSync(LOG, 'utf8').trimEnd().split(/\r?\n/).slice(-12);
    console.log(`Last lines of the log (${LOG}):`);
    for (const l of lines) console.log(`  ${l}`);
  } catch { /* no log */ }
}
async function api(method, p, body) {
  const t = token();
  if (!t) die('No sign-in key yet. Start AI Office once: ai-office start');
  const r = await fetch(`http://127.0.0.1:${port()}${p}`, {
    method, headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
  });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`);
  return r.json();
}

// ---------- Task Scheduler ----------
const taskExists = () => sys('schtasks.exe', ['/Query', '/TN', TASK]).status === 0;
const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const winArg = (s) => (/[\s"]/.test(s) ? `"${String(s).replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"` : s);

/** At logon, as this user, without admin rights; no window (conhost --headless) */
export function taskXml({ user, node, app, workDir }) {
  const args = ['--headless', node, path.join(app, 'bin', 'ai-office.mjs'), 'service'].map(winArg).join(' ');
  return [
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    '  <RegistrationInfo><Description>AI Office: runs your AI sessions and serves the app on this PC</Description></RegistrationInfo>',
    `  <Triggers><LogonTrigger><UserId>${xml(user)}</UserId></LogonTrigger></Triggers>`,
    `  <Principals><Principal id="Author"><UserId>${xml(user)}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>`,
    '  <Settings>',
    '    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>',
    '    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>',
    '    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>',
    '    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>',
    '    <Priority>5</Priority>',
    '  </Settings>',
    '  <Actions Context="Author">',
    `    <Exec><Command>${xml(path.join(SYS32, 'conhost.exe'))}</Command><Arguments>${xml(args)}</Arguments><WorkingDirectory>${xml(workDir)}</WorkingDirectory></Exec>`,
    '  </Actions>',
    '</Task>',
    '',
  ].join('\r\n');
}

function killService() {
  const pid = Number(readJson(PID_FILE)?.pid || 0);
  if (pid) sys('taskkill.exe', ['/pid', String(pid), '/T', '/F']);
  sys('schtasks.exe', ['/End', '/TN', TASK]);
  fs.rmSync(PID_FILE, { force: true });
}

// ---------- Commands ----------
async function cmdStart(args) {
  const dry = args.includes('--dry-run');
  if (process.platform !== 'win32') die('This command is for Windows. On a Mac use bin/ai-office.');
  const [maj, min] = process.versions.node.split('.').map(Number);
  if (maj < 22 || (maj === 22 && min < 13)) die(`AI Office needs Node.js 22.13 or newer (this is ${process.versions.node}). Run the installer again.`);
  if (!fs.existsSync(path.join(APP_DIR, 'node_modules'))) die('The installation is incomplete. Run the installer again (see ai-office help).');
  const p = port();
  const user = process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${os.userInfo().username}` : os.userInfo().username;
  const body = taskXml({ user, node: NODE, app: APP_DIR, workDir: APP_DIR });
  if (dry) { console.log(`Would register the task "${TASK}":\n${body}`); return; }
  fs.mkdirSync(path.join(DATA_DIR, 'tmp'), { recursive: true });
  // Pass the opt-out setting (AI_OFFICE_TELEMETRY=0 ai-office start) on to the service: the task starts with the user's environment, not this command's
  const keep = Object.fromEntries(['AI_OFFICE_TELEMETRY', 'DO_NOT_TRACK'].filter((k) => process.env[k] != null).map((k) => [k, process.env[k]]));
  fs.writeFileSync(SERVICE_FILE, JSON.stringify({ port: p, node: NODE, app: APP_DIR, env: keep }, null, 2));
  const file = path.join(DATA_DIR, 'tmp', 'task.xml');
  // Task Scheduler reads the XML as UTF-16 (with BOM)
  fs.writeFileSync(file, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(body, 'utf16le')]));
  if (await answering(p)) killService();
  fs.rmSync(STOP_FILE, { force: true });
  const made = sys('schtasks.exe', ['/Create', '/XML', file, '/TN', TASK, '/F']);
  fs.rmSync(file, { force: true });
  if (made.status !== 0) die(`Could not register the startup task: ${(made.stderr || made.stdout).trim()}`);
  const ran = sys('schtasks.exe', ['/Run', '/TN', TASK]);
  if (ran.status !== 0) die(`Could not start the task: ${(ran.stderr || ran.stdout).trim()}`);
  if (!(await waitUp(p))) { whyDown(); die('AI Office did not answer yet. Check again with: ai-office status'); }
  console.log(`AI Office is running at http://localhost:${p}`);
  console.log('Open it signed in: ai-office open');
  console.log('Phone, tablet or another computer: Settings → Devices → Connect a device');
  console.log(`The sign-in key (recovery, scripts) is in ${path.join(DATA_DIR, 'token')}; print it with: ai-office token`);
}

async function cmdStop() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(STOP_FILE, '');
  const was = await answering();
  killService();
  console.log(was ? 'AI Office stopped. It starts again when you sign in to Windows, or with: ai-office start' : 'AI Office is not running.');
}

async function cmdRestart() {
  if (!taskExists()) die('AI Office is not installed as a service yet. Run: ai-office start');
  killService();
  fs.rmSync(STOP_FILE, { force: true });
  sys('schtasks.exe', ['/Run', '/TN', TASK]);
  if (!(await waitUp(port()))) { whyDown(); die('AI Office did not answer yet. Check again with: ai-office status'); }
  console.log(`AI Office restarted: http://localhost:${port()} (sessions that were running can be continued)`);
}

async function cmdStatus() {
  const p = port();
  if (await answering(p)) console.log(`Running at http://localhost:${p}`);
  else if (taskExists()) { console.log('Stopped. Start it with: ai-office start'); whyDown(); }
  else console.log('Not installed as a service. Start it with: ai-office start');
  console.log(`App:  ${APP_DIR}`);
  console.log(`Data: ${DATA_DIR}`);
}

/** In the browser, without the key: opens with a one-time code (#signin=…) */
async function cmdOpen() {
  const p = port();
  if (!(await answering(p))) die('AI Office is not running. Start it with: ai-office start');
  let url = `http://localhost:${p}/`;
  try { url += `#signin=${(await api('POST', '/api/local-key/code')).code}`; } catch { /* older version: the sign-in screen opens */ }
  if (process.env.AI_OFFICE_NO_OPEN) { console.log(url.replace(/#signin=.*/, '')); return; }
  spawn(path.join(SYS32, 'cmd.exe'), ['/d', '/c', 'start', '""', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
}

function cmdToken() {
  const t = token();
  if (!t) die('No sign-in key yet. Start AI Office once: ai-office start');
  console.log(t);
}

function cmdLogs(n = 80) {
  try { console.log(fs.readFileSync(LOG, 'utf8').trimEnd().split(/\r?\n/).slice(-Number(n || 80)).join('\n')); } catch { die('No log yet.'); }
}

/** Update: the latest install script does the whole job (download, verify, install packages, back up the database, restart) */
function cmdUpdate() {
  const url = process.env.AI_OFFICE_INSTALLER || `${RELEASES}/latest/download/install.ps1`;
  console.log(`Running the latest installer (${url})…`);
  const r = spawnSync(path.join(SYS32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', `irm '${url}' | iex`],
    { stdio: 'inherit', env: { ...process.env, AI_OFFICE_UPDATE: '1' } });
  process.exit(r.status ?? 1);
}

async function cmdDoctor() {
  let ok = true;
  const check = async (label, test, fix, optional = false) => {
    let good = false;
    try { good = !!(await test()); } catch { good = false; }
    if (good) console.log(`✓ ${label}`);
    else if (optional) console.log(`– ${label} (optional) — ${fix}`);
    else { console.log(`✗ ${label} — ${fix}`); ok = false; }
  };
  const [maj, min] = process.versions.node.split('.').map(Number);
  const pf = process.env.ProgramFiles || 'C:\\Program Files';
  await check('Windows', () => process.platform === 'win32', 'This command is for Windows.');
  await check(`Node.js 22.13 or newer (${process.versions.node})`, () => maj > 22 || (maj === 22 && min >= 13), 'Run the installer again.');
  await check('Packages installed', () => fs.existsSync(path.join(APP_DIR, 'node_modules')), 'Run the installer again.');
  await check('Startup task installed', taskExists, 'ai-office start');
  await check(`Answering on port ${port()}`, () => answering(), 'ai-office logs');
  await check('Tailscale (for the phone)', () => fs.existsSync(path.join(pf, 'Tailscale', 'tailscale.exe')), 'Install Tailscale and sign in, for phone access: https://tailscale.com/download', true);
  await check('Claude Code (for Claude subscriptions)', () => fs.existsSync(path.join(HOME, '.local', 'bin', 'claude.exe')),
    'Install Claude Code to sign in with a Claude subscription: https://claude.com/product/claude-code', true);
  await check('Git for Windows (Claude Code needs it)', () => fs.existsSync(path.join(pf, 'Git', 'bin', 'bash.exe')) || sys('where.exe', ['git']).status === 0,
    'Install it from https://git-scm.com/download/win', true);
  if (ok) console.log('All good.'); else process.exitCode = 1;
}

async function cmdUninstall() {
  // Shared memory: the ai-office entry in Claude Code and Codex (otherwise they warn on every start that they can't connect); before the service stops
  if (await answering() && token()) {
    try { await api('POST', '/api/memory/search-connect', { on: false }); console.log('Shared memory removed from Claude Code and Codex.'); } catch { /* not connected */ }
  }
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(STOP_FILE, '');
  killService();
  sys('schtasks.exe', ['/Delete', '/TN', TASK, '/F']);
  fs.rmSync(STOP_FILE, { force: true });
  fs.rmSync(SERVICE_FILE, { force: true });
  // bin folder from PATH
  const bin = path.join(ROOT, 'bin');
  const ps = `$p=[Environment]::GetEnvironmentVariable('Path','User'); if ($p) { [Environment]::SetEnvironmentVariable('Path', (($p -split ';') | Where-Object { $_ -and $_ -ne '${bin.replace(/'/g, "''")}' }) -join ';', 'User') }`;
  sys(path.join('WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-Command', ps]);
  console.log('AI Office service removed.');
  if (process.argv.includes('--keep-app') || !fs.existsSync(path.join(ROOT, 'app'))) { console.log(`Your data is still in ${DATA_DIR}.`); return; }
  // App and Node: not deleted here since this command runs on that Node; removed in a separate process after the command exits
  spawn(path.join(SYS32, 'cmd.exe'), ['/d', '/c', `ping -n 3 127.0.0.1 >nul & rmdir /s /q "${ROOT}"`], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  console.log(`The app is being removed from ${ROOT}. Your data is still in ${DATA_DIR}.`);
}

async function cmdTelemetry(arg = 'status') {
  if (!(await answering())) die('AI Office is not running. Start it with: ai-office start');
  if (arg === 'on' || arg === 'off') {
    await api('PATCH', '/api/settings', { telemetry: arg === 'on' }).catch(() => die('Could not change it'));
    console.log(arg === 'on' ? 'Anonymous usage stats are on. Thanks!' : 'Anonymous usage stats are off. Nothing more is sent.');
    return;
  }
  if (arg !== 'status' && arg !== 'show') die('Usage: ai-office telemetry [on|off|status|show]');
  const t = await api('GET', '/api/telemetry').catch(() => die(`Could not read it (is this the AI Office on port ${port()}?)`));
  const why = { env: 'off (AI_OFFICE_TELEMETRY=0 or DO_NOT_TRACK on this PC)', dev: 'off (running from a git checkout)', no_token: 'off (not set up in this build)', off: 'off' };
  console.log(`Anonymous usage stats: ${t.active ? 'on' : why[t.reason] || 'off'}`);
  console.log(`Install ID: ${t.id}`);
  console.log(`Last sent: ${t.last ? new Date(t.last.at).toLocaleString() : 'never'}`);
  if (arg === 'show') console.log(JSON.stringify({ last_sent: t.last?.events || [], waiting_to_be_sent: t.pending }, null, 2));
  else console.log(t.active ? 'See exactly what is sent: ai-office telemetry show · Turn off: ai-office telemetry off' : 'Turn on: ai-office telemetry on · What would be sent: README → Usage statistics');
}

/**
 * Process run by the task: starts the server, writes its output to server.log, restarts it 10 s after a crash.
 * Does not restart if service.stop exists (ai-office stop).
 */
async function cmdService() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  try { if (fs.statSync(LOG).size > 5 * 1024 * 1024) fs.renameSync(LOG, `${LOG}.1`); } catch { /* none */ }
  fs.writeFileSync(PID_FILE, JSON.stringify({ pid: process.pid, at: Date.now() }));
  const cfg = readJson(SERVICE_FILE) || {};
  // The task's PATH is the user's; AI Office's Node and Claude Code's location go first
  const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') || 'Path';
  const extra = [path.dirname(NODE), path.join(HOME, '.local', 'bin')];
  const env = { ...process.env, ...(cfg.env || {}), [pathKey]: [...extra, process.env[pathKey] || ''].join(';'), AI_OFFICE_HOME: DATA_DIR, PORT: String(cfg.port || port()) };
  for (;;) {
    if (fs.existsSync(STOP_FILE)) break;
    const out = fs.openSync(LOG, 'a');
    fs.writeSync(out, `\n[${new Date().toISOString()}] starting AI Office ${version()}\n`);
    const child = spawn(NODE, ['--no-warnings', path.join(APP_DIR, 'server', 'index.js')], { cwd: APP_DIR, env, stdio: ['ignore', out, out], windowsHide: true });
    const code = await new Promise((r) => { child.on('exit', (c) => r(c)); child.on('error', () => r(-1)); });
    fs.closeSync(out);
    if (fs.existsSync(STOP_FILE)) break;
    fs.appendFileSync(LOG, `[${new Date().toISOString()}] AI Office exited (${code}); starting again in 10 s\n`);
    await sleep(10_000);
  }
  fs.rmSync(PID_FILE, { force: true });
}

function cmdHelp() {
  console.log(`ai-office: AI Office on this PC

  ai-office start       install the startup task and start it (safe to run again)
  ai-office stop        stop it until you next sign in to Windows
  ai-office restart     restart it (running sessions can be continued afterwards)
  ai-office status      is it running, where it lives
  ai-office open        open it in the browser, signed in
  ai-office token       print the sign-in key
  ai-office logs [n]    last n lines of the log (80)
  ai-office update      install the latest version, back up the database, restart
  ai-office doctor      check what AI Office needs
  ai-office uninstall   remove the startup task and the app (your data is kept; --keep-app keeps the app)
  ai-office telemetry [on|off|status|show]   anonymous usage stats (also in Settings → Privacy & security)
  ai-office version`);
}

const [cmd = 'help', ...rest] = process.argv.slice(2);
const COMMANDS = {
  start: () => cmdStart(rest), stop: cmdStop, restart: cmdRestart, status: cmdStatus, open: cmdOpen, token: cmdToken,
  logs: () => cmdLogs(rest[0]), update: cmdUpdate, upgrade: cmdUpdate, doctor: cmdDoctor, uninstall: cmdUninstall,
  telemetry: () => cmdTelemetry(rest[0]), service: cmdService, version: () => console.log(version()), '--version': () => console.log(version()),
  '-v': () => console.log(version()), help: cmdHelp, '--help': cmdHelp, '-h': cmdHelp,
};
// Tests import taskXml; the command runs only when executed directly
const real = (f) => { try { return fs.realpathSync(f); } catch { return path.resolve(f); } };
if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) {
  if (!COMMANDS[cmd]) { console.error(`Unknown command: ${cmd}`); cmdHelp(); process.exit(1); }
  await COMMANDS[cmd]();
}
