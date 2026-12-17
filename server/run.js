// Project Run: the project's commands (dev server, tests…) run with one click, with status and log visible.
// Commands live only in AI Office's database; no file is written to the repo. Nothing runs until the user presses Run.
// The command opens in the user's shell (login + interactive, like Terminal: nvm, PATH) in its own process group;
// it is stopped when AI Office exits (process 'exit'). The last 500 log lines are kept in memory; results are lost on restart.
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { db, now, projectsRepo } from './db.js';
import { listDevServers } from './previews.js';
import { EXTRA_PATH, IS_WIN, killTree, shellSpawn, treeAlive, withPath } from './platform.js';

const execRun = promisify(execFile);
const HOME = os.homedir();
export const LOG_LINES = 500;
const LINE_MAX = 2000;
const STOP_GRACE = 4000; // Wait this long after SIGTERM, then SIGKILL

db.exec(`CREATE TABLE IF NOT EXISTS run_commands (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL,
  name        TEXT NOT NULL,
  command     TEXT NOT NULL,
  folder      TEXT,                 -- null = the project's main folder (resolved at run time)
  sort        INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL
)`);

const clean = (t, max) => String(t ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const cleanCmd = (t) => String(t ?? '').replace(/\r/g, '').trim().slice(0, 2000);
/** Folder: empty = main folder; ~ is expanded; must be an absolute path */
function cleanFolder(f) {
  const raw = String(f ?? '').trim();
  if (!raw) return null;
  const p = raw.replace(/^~(?=$|[\\/])/, HOME);
  if (!path.isAbsolute(p)) throw Object.assign(new Error('Folder must be a full path, like ~/work/app'), { status: 400 });
  return path.resolve(p).replace(/\/+$/, '') || '/';
}

export const runCommandsRepo = {
  list: (pid) => db.prepare('SELECT * FROM run_commands WHERE project_id = ? ORDER BY sort, created_at').all(String(pid)),
  get: (id) => db.prepare('SELECT * FROM run_commands WHERE id = ?').get(String(id)) || null,
  add(pid, { name, command, folder } = {}) {
    const n = clean(name, 60), c = cleanCmd(command);
    if (!c) return null;
    const row = { id: crypto.randomBytes(6).toString('hex'), project_id: String(pid), name: n || clean(c, 60), command: c, folder: cleanFolder(folder),
      sort: (db.prepare('SELECT MAX(sort) AS m FROM run_commands WHERE project_id = ?').get(String(pid))?.m ?? -1) + 1, created_at: now() };
    db.prepare('INSERT INTO run_commands (id, project_id, name, command, folder, sort, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(row.id, row.project_id, row.name, row.command, row.folder, row.sort, row.created_at);
    return row;
  },
  update(id, { name, command, folder } = {}) {
    const cur = this.get(id);
    if (!cur) return null;
    if (name !== undefined) { const n = clean(name, 60); if (n) cur.name = n; }
    if (command !== undefined) { const c = cleanCmd(command); if (!c) return null; cur.command = c; }
    if (folder !== undefined) cur.folder = cleanFolder(folder);
    db.prepare('UPDATE run_commands SET name = ?, command = ?, folder = ? WHERE id = ?').run(cur.name, cur.command, cur.folder, cur.id);
    return cur;
  },
  /** Returns the deleted row (Undo puts it back with restore) */
  remove(id) {
    const cur = this.get(id);
    if (cur) db.prepare('DELETE FROM run_commands WHERE id = ?').run(cur.id);
    return cur;
  },
  restore(row) {
    const id = String(row?.id || ''), c = cleanCmd(row?.command);
    if (!/^[0-9a-f]{12}$/.test(id) || !c || this.get(id) || !projectsRepo.get(row.project_id)) return null;
    db.prepare('INSERT INTO run_commands (id, project_id, name, command, folder, sort, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, String(row.project_id), clean(row.name, 60) || clean(c, 60), c, cleanFolder(row.folder), Number(row.sort) || 0, Number(row.created_at) || now());
    return this.get(id);
  },
  /** The user's order (only that project's commands) */
  reorder(pid, ids) {
    const own = new Set(this.list(pid).map((r) => r.id));
    const set = db.prepare('UPDATE run_commands SET sort = ? WHERE id = ?');
    [].concat(ids || []).filter((id) => own.has(id)).forEach((id, i) => set.run(i, id));
    return this.list(pid);
  },
};

// ---------- Suggestions: package.json scripts and Makefile targets in the main folder ----------
function pkgManager(dir) {
  const has = (f) => fs.existsSync(path.join(dir, f));
  if (has('pnpm-lock.yaml')) return 'pnpm';
  if (has('yarn.lock')) return 'yarn';
  if (has('bun.lockb') || has('bun.lock')) return 'bun';
  return 'npm';
}
const scriptCmd = (pm, s) => (pm === 'yarn' ? `yarn ${s}` : pm === 'npm' && (s === 'test' || s === 'start') ? `npm ${s}` : `${pm} run ${s}`);
const PRETTY = { dev: 'Dev server', start: 'Start', test: 'Tests', build: 'Build', preview: 'Preview', lint: 'Lint', serve: 'Serve' };
export function suggestions(dir, existing = []) {
  if (!dir) return [];
  const have = new Set(existing.map((c) => c.command.trim()));
  const out = [];
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    const pm = pkgManager(dir);
    for (const s of Object.keys(pkg.scripts || {})) {
      if (/^(pre|post)[a-z]/.test(s) && pkg.scripts[s.replace(/^(pre|post)/, '')]) continue; // pre/post steps npm runs itself
      out.push({ source: 'package.json', name: PRETTY[s] || s, command: scriptCmd(pm, s) });
    }
  } catch { /* no package.json */ }
  try {
    const mk = fs.readFileSync(path.join(dir, 'Makefile'), 'utf8');
    const seen = new Set();
    for (const m of mk.matchAll(/^([A-Za-z0-9][\w.-]*)\s*:(?!=)/gm)) {
      if (seen.has(m[1]) || m[1].startsWith('.')) continue;
      seen.add(m[1]);
      out.push({ source: 'Makefile', name: m[1], command: `make ${m[1]}` });
    }
  } catch { /* no Makefile */ }
  return out.filter((s) => !have.has(s.command)).slice(0, 20);
}

// ---------- Running ----------
const procs = new Map(); // command id -> run (running or last finished)
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07|\x1b[()][A-Z0-9]/g;

function runEnv() {
  // PATH is narrow under launchd: the shell sets up its own PATH; AI Office's node and known locations are still added as a fallback
  // (shell: the user's login + interactive shell on Mac, cmd.exe on Windows; see platform.js shellSpawn)
  const key = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
  return { ...process.env, [key]: withPath([path.dirname(process.execPath), ...EXTRA_PATH], process.env[key]), AI_OFFICE_RUN: '1' };
}

function pushLog(r, chunk) {
  const text = (r.partial + chunk.toString('utf8')).replace(ANSI, '');
  const parts = text.split(/\r?\n/);
  r.partial = parts.pop();
  if (r.partial.length > LINE_MAX) { parts.push(r.partial); r.partial = ''; }
  for (const raw of parts) {
    // lines updated in place with \r (progress bars): last state
    const line = raw.split('\r').pop().slice(0, LINE_MAX);
    r.lines.push(line);
    r.seq++;
  }
  if (r.lines.length > LOG_LINES) r.lines.splice(0, r.lines.length - LOG_LINES);
}

const alive = treeAlive;
const killGroup = killTree;

export function startRun(cmd, cwd) {
  const cur = procs.get(cmd.id);
  if (cur?.status === 'running') throw Object.assign(new Error(`${cmd.name} is already running`), { status: 409 });
  if (!cwd || !fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) throw Object.assign(new Error(`Folder not found: ${cwd ? cwd.replace(HOME, '~') : 'none'}`), { status: 400 });
  const r = { id: cmd.id, project_id: cmd.project_id, name: cmd.name, command: cmd.command, cwd, pid: null, status: 'running', code: null, signal: null,
    started_at: now(), ended_at: null, lines: [], partial: '', seq: 0, stopping: false, port: null, mem: 0, error: null };
  let child;
  try {
    child = shellSpawn(cmd.command, { cwd, env: runEnv() });
  } catch (e) { throw Object.assign(new Error(`Could not start: ${e.message}`), { status: 400 }); }
  r.pid = child.pid;
  r.child = child;
  procs.set(cmd.id, r);
  child.stdout.on('data', (b) => pushLog(r, b));
  child.stderr.on('data', (b) => pushLog(r, b));
  child.on('error', (e) => { r.error = e.message; pushLog(r, Buffer.from(`\n${e.message}\n`)); });
  child.on('close', (code, signal) => {
    if (r.partial) { r.lines.push(r.partial); r.partial = ''; r.seq++; }
    r.code = code; r.signal = signal; r.ended_at = now(); r.port = null; r.mem = 0;
    r.status = r.stopping ? 'stopped' : code === 0 ? 'ok' : 'failed';
    delete r.child;
    // Shell exited: child processes left behind go too (nothing AI Office started should linger)
    if (alive(r.pid)) killGroup(r.pid, 'SIGTERM');
  });
  return publicRun(cmd, r);
}

/**
 * SIGTERM; if still alive after 1 s, SIGHUP (an interactive shell ignores SIGTERM while starting), SIGKILL a few seconds later. Returns when done.
 */
export function stopRun(id) {
  const r = procs.get(id);
  if (!r || r.status !== 'running') return Promise.resolve(false);
  r.stopping = true;
  killGroup(r.pid, 'SIGTERM');
  return new Promise((resolve) => {
    const t0 = Date.now();
    let hup = false;
    const tick = setInterval(() => {
      if (r.status !== 'running') { clearInterval(tick); resolve(true); return; }
      if (!hup && Date.now() - t0 > 1000) { hup = true; killGroup(r.pid, 'SIGHUP'); }
      if (Date.now() - t0 > STOP_GRACE) killGroup(r.pid, 'SIGKILL');
      if (Date.now() - t0 > STOP_GRACE + 3000) { clearInterval(tick); resolve(true); }
    }, 150);
  });
}

/** When a command is deleted or leaves the project, forget its last result too */
export function forgetRun(id) { procs.delete(id); }

// When AI Office exits (SIGTERM → process.exit, crash) the commands it started stop too
process.on('exit', () => { for (const r of procs.values()) if (r.status === 'running') killGroup(r.pid, 'SIGTERM'); });

// ---------- Memory and port: every process in the process group (ps), listening HTTP server (same detection as previews) ----------
let metricsAt = 0, metricsJob = null;
export function refreshMetrics(tsIp) {
  const running = [...procs.values()].filter((r) => r.status === 'running');
  if (!running.length) return Promise.resolve();
  if (metricsJob) return metricsJob;
  if (Date.now() - metricsAt < 4000) return Promise.resolve();
  if (IS_WIN) return Promise.resolve(); // No process groups or lsof on Windows: memory and port are not shown
  metricsJob = (async () => {
    try {
      const { stdout } = await execRun('ps', ['-axo', 'pid=,pgid=,rss='], { maxBuffer: 8 * 1024 * 1024 });
      const pgidOf = new Map(), mem = new Map();
      for (const l of stdout.split('\n')) {
        const m = l.trim().match(/^(\d+)\s+(\d+)\s+(\d+)$/);
        if (!m) continue;
        pgidOf.set(+m[1], +m[2]);
        mem.set(+m[2], (mem.get(+m[2]) || 0) + +m[3]);
      }
      let devs = [];
      try { devs = await listDevServers(tsIp); } catch { /* no lsof */ }
      for (const r of running) {
        r.mem = Math.round((mem.get(r.pid) || 0) / 1024);
        r.port = devs.find((d) => pgidOf.get(d.pid) === r.pid)?.port || null;
      }
    } catch { /* no ps */ }
    metricsAt = Date.now();
    metricsJob = null;
  })();
  return metricsJob;
}

export function publicRun(cmd, r = procs.get(cmd.id)) {
  const base = { id: cmd.id, project_id: cmd.project_id, name: cmd.name, command: cmd.command, folder: cmd.folder, sort: cmd.sort };
  if (!r) return { ...base, status: 'idle' };
  return { ...base, status: r.status, cwd: r.cwd, pid: r.pid, code: r.code, signal: r.signal, started_at: r.started_at, ended_at: r.ended_at,
    port: r.port, mem: r.mem, lines: r.seq, last: r.lines[r.lines.length - 1] || '', error: r.error };
}
export function runLogs(id) {
  const r = procs.get(id);
  return r ? { lines: r.lines, seq: r.seq } : { lines: [], seq: 0 };
}
/** Running commands (for Background and the session header), with their project */
export function activeRuns() {
  return [...procs.values()].filter((r) => r.status === 'running').map((r) => {
    const cmd = runCommandsRepo.get(r.id) || { id: r.id, project_id: r.project_id, name: r.name, command: r.command, folder: null, sort: 0 };
    return { ...publicRun(cmd, r), project: projectsRepo.get(r.project_id)?.name || '' };
  });
}

// ---------- HTTP ----------
/** Routes: index.js wires them up in one line. projectHome: the project's main folder; tsIp(): Tailscale address (for preview detection) */
export function runRoutes(app, { wrap, fail, projectHome, tsIp }) {
  const proj = (pid) => { const p = projectsRepo.get(pid); if (!p) throw fail(404, 'Project not found'); return p; };
  const cmdOf = (id) => { const c = runCommandsRepo.get(id); if (!c) throw fail(404, 'Command not found'); return c; };
  const cwdOf = (c) => c.folder || projectHome(proj(c.project_id)).path;

  app.get('/api/run', wrap(async (req, res) => {
    await refreshMetrics(tsIp());
    if (!req.query.project) return res.json({ active: activeRuns() });
    const p = proj(String(req.query.project));
    const main = projectHome(p).path;
    const list = runCommandsRepo.list(p.id);
    res.json({ folder: main, commands: list.map((c) => publicRun(c)), suggestions: main && fs.existsSync(main) ? suggestions(main, list) : [] });
  }));
  app.post('/api/run/commands', wrap(async (req, res) => {
    if (req.body?.restore) { const row = runCommandsRepo.restore(req.body.restore); if (!row) throw fail(400, 'Could not restore'); return res.json(publicRun(row)); }
    const p = proj(String(req.body?.project_id || ''));
    const row = runCommandsRepo.add(p.id, req.body || {});
    if (!row) throw fail(400, 'Write a command');
    res.json(publicRun(row));
  }));
  app.post('/api/run/order', wrap(async (req, res) => {
    const p = proj(String(req.body?.project_id || ''));
    res.json({ commands: runCommandsRepo.reorder(p.id, req.body?.ids).map((c) => publicRun(c)) });
  }));
  app.patch('/api/run/commands/:id', wrap(async (req, res) => {
    cmdOf(req.params.id);
    const row = runCommandsRepo.update(req.params.id, { name: req.body?.name, command: req.body?.command, folder: req.body?.folder });
    if (!row) throw fail(400, 'Write a command');
    res.json(publicRun(row));
  }));
  // Stopped first if running; returns the row (Undo)
  app.delete('/api/run/commands/:id', wrap(async (req, res) => {
    cmdOf(req.params.id);
    await stopRun(req.params.id);
    forgetRun(req.params.id);
    res.json({ removed: runCommandsRepo.remove(req.params.id) });
  }));
  // Run. 409 if already running; with restart: true it is stopped first
  app.post('/api/run/:id/start', wrap(async (req, res) => {
    const c = cmdOf(req.params.id);
    if (procs.get(c.id)?.status === 'running') {
      if (!req.body?.restart) throw fail(409, `${c.name} is already running`);
      await stopRun(c.id);
    }
    try { res.json(startRun(c, cwdOf(c))); } catch (e) { throw fail(e.status || 400, e.message); }
  }));
  app.post('/api/run/:id/stop', wrap(async (req, res) => {
    const c = cmdOf(req.params.id);
    await stopRun(c.id);
    res.json(publicRun(c));
  }));
  app.get('/api/run/:id/logs', wrap(async (req, res) => {
    const c = cmdOf(req.params.id);
    await refreshMetrics(tsIp());
    res.json({ ...publicRun(c), ...runLogs(c.id) });
  }));
}
