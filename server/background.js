// Arka plan: bu Mac'te ne çalışıyor? Claude Code'un başlattığı uzun süren işler (Bash "run in background"), açık Claude Code / Codex
// süreçleri (masaüstü uygulaması, VS Code, terminal), AI Office oturumları ve servisler. Sadece okuma; durdurma yalnızca
// Claude Code'un başlattığı işler için (Claude uygulamalarına ve sistem süreçlerine dokunulmaz).
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { IS_WIN } from './platform.js';

const run = promisify(execFile);
const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOME = os.homedir();
const MIN_TASK_AGE = 30; // saniye: bundan kısa süren komutlar "arka plan işi" sayılmaz

/** ps'in etime biçimi ([[dd-]hh:]mm:ss) → saniye */
function etimeSec(t) {
  const m = String(t).trim().match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/);
  return m ? (+(m[1] || 0)) * 86400 + (+(m[2] || 0)) * 3600 + (+m[3]) * 60 + (+m[4]) : 0;
}

async function processes() {
  // Windows'ta ps ve lsof yok: arka plan listesi şimdilik boş (süreçlerin klasörü Windows'ta kolay okunmuyor)
  if (IS_WIN) return { rows: new Map(), kids: new Map() };
  const { stdout } = await run('ps', ['-axo', 'pid=,ppid=,etime=,%cpu=,rss=,command='], { maxBuffer: 16 * 1024 * 1024 });
  const rows = new Map();
  for (const line of stdout.split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)\s+([\d.]+)\s+(\d+)\s+(.*)$/);
    if (m) rows.set(+m[1], { pid: +m[1], ppid: +m[2], age: etimeSec(m[3]), cpu: +m[4], mem: Math.round(+m[5] / 1024), cmd: m[6] });
  }
  const kids = new Map();
  for (const r of rows.values()) { if (!kids.has(r.ppid)) kids.set(r.ppid, []); kids.get(r.ppid).push(r.pid); }
  return { rows, kids };
}

async function cwds(pids) {
  const out = new Map();
  if (!pids.length) return out;
  try {
    const { stdout } = await run('lsof', ['-a', '-d', 'cwd', '-p', pids.join(','), '-Fpn'], { timeout: 6000 });
    let pid = 0;
    for (const l of stdout.split('\n')) { if (l[0] === 'p') pid = +l.slice(1); else if (l[0] === 'n') out.set(pid, l.slice(1)); }
  } catch (e) { for (const l of String(e.stdout || '').split('\n')) if (l[0] === 'n') { /* kısmi sonuç */ } }
  return out;
}

const descendants = (kids, pid) => { const out = []; const st = [...(kids.get(pid) || [])]; while (st.length) { const p = st.pop(); out.push(p); st.push(...(kids.get(p) || [])); } return out; };
const ancestors = (rows, pid) => { const out = []; let r = rows.get(pid); while (r && r.ppid > 1 && out.length < 40) { out.push(r.ppid); r = rows.get(r.ppid); } return out; };

/** Claude Code / Codex sürecinin nereden açıldığı */
function whereFrom(cmd) {
  if (cmd.includes(`${APP_DIR}/node_modules/@anthropic-ai/claude-agent-sdk`) || cmd.includes(`${APP_DIR}/node_modules/@openai/codex`)) return 'AI Office';
  if (cmd.includes('/Application Support/Claude/claude-code/')) return 'Claude desktop app';
  if (cmd.includes('/.vscode/extensions/') || cmd.includes('/.cursor/extensions/')) return 'VS Code';
  if (cmd.includes('/ChatGPT.app/') || cmd.includes('/.codex/')) return 'ChatGPT desktop';
  if (/\/\.local\/(share\/claude|bin\/claude)|ClaudeCode\.app/.test(cmd)) return 'Terminal';
  return 'Other';
}

/** Claude Code'un Bash aracı komutları `eval '<komut>'` ile çalıştırır; gerçek komutu oradan oku */
/** Komuttan kolay okunur ad: "Vite dev server", "npm run dev" … */
export function friendlyName(command) {
  const c = command.toLowerCase();
  if (/\bvite\b/.test(c)) return 'Vite dev server';
  if (/next\s+dev|\bnext\b/.test(c)) return 'Next.js dev server';
  if (/webpack|react-scripts\s+start/.test(c)) return 'Web dev server';
  if (/http\.server|simplehttpserver/.test(c)) return 'Python web server';
  if (/uvicorn|fastapi|flask|gunicorn/.test(c)) return 'Python API server';
  const pm = command.match(/\b(npm|yarn|pnpm|bun)\s+(run\s+)?[\w:-]+/i);
  if (pm) return pm[0];
  if (/\btail\s+-f\b/.test(c)) return 'Log watcher';
  if (/\bsleep\b|while\s+true/.test(c)) return 'Waiting loop';
  return command.split(/\s+/).slice(0, 3).join(' ');
}
function taskCommand(cmd) {
  const m = cmd.match(/eval '((?:[^']|'\\'')*)'/);
  return m ? m[1].replace(/'\\''/g, "'") : cmd;
}

export async function scanBackground({ serverPid = process.pid } = {}) {
  const { rows, kids } = await processes();
  const officeTree = new Set(descendants(kids, serverPid));

  // 1) Claude Code'un başlattığı uzun süren işler (shell-snapshot kabukları)
  const shells = [...rows.values()].filter((r) => /\/\.claude[^/]*\/shell-snapshots\//.test(r.cmd) && r.age >= MIN_TASK_AGE && r.pid !== process.pid);
  // İç içe kabuklarda en dıştakini al
  const shellSet = new Set(shells.map((r) => r.pid));
  const topShells = shells.filter((r) => !ancestors(rows, r.pid).some((a) => shellSet.has(a)));

  // 2) Açık Claude Code / Codex süreçleri (yardımcı/boşta havuz süreçleri hariç)
  const isAgent = (c) => {
    if (/\bbg-spare\b|--bg-pty-host|daemon run|Helper|Sparkle|Updater|SkyComputerUse|code-mode-host/.test(c)) return false;
    return /\/(claude\.app\/Contents\/MacOS|native-binary|claude-agent-sdk-[\w-]+)\/claude\s/.test(c) // masaüstü, VS Code, AI Office
      || /\/\.local\/share\/claude\/versions\/[\d.]+(\s|$)/.test(c) || /^claude(\s|$)/.test(c) || /\/\.local\/bin\/claude(\s|$)/.test(c) // terminal
      || /CodexCLI\.app\/Contents\/MacOS\/codex .*app-server/.test(c) || /\/codex\s+(exec|proto|resume)/.test(c); // Codex
  };
  const agents = [...rows.values()].filter((r) => isAgent(r.cmd) && r.pid !== process.pid);
  const daemons = [...rows.values()].filter((r) => /claude daemon run/.test(r.cmd)).length;

  const cwdMap = await cwds([...topShells.map((r) => r.pid), ...agents.map((r) => r.pid)]);
  const home = (p) => (p ? p.replace(HOME, '~') : '');

  const tasks = topShells.map((r) => {
    const tree = descendants(kids, r.pid).map((p) => rows.get(p)).filter(Boolean);
    const anc = ancestors(rows, r.pid);
    const owner = anc.map((a) => rows.get(a)).find((x) => x && whereFrom(x.cmd) !== 'Other');
    return {
      pid: r.pid,
      command: taskCommand(r.cmd).slice(0, 300),
      name: friendlyName(taskCommand(r.cmd)),
      cwd: home(cwdMap.get(r.pid)),
      age: r.age,
      cpu: Math.round((r.cpu + tree.reduce((n, x) => n + x.cpu, 0)) * 10) / 10,
      mem: r.mem + tree.reduce((n, x) => n + x.mem, 0),
      from: officeTree.has(r.pid) ? 'AI Office' : owner ? whereFrom(owner.cmd) : 'a session that has ended',
      account: /\/\.claude-api\//.test(r.cmd) ? 'API key' : 'subscription',
    };
  }).sort((a, b) => b.age - a.age);

  const running = agents.map((r) => ({ pid: r.pid, where: officeTree.has(r.pid) ? 'AI Office' : whereFrom(r.cmd), kind: /CodexCLI\.app|\/codex\s/.test(r.cmd) ? 'Codex' : 'Claude Code', cwd: cwdMap.get(r.pid) === '/' ? '' : home(cwdMap.get(r.pid)), age: r.age, cpu: r.cpu, mem: r.mem }))
    .sort((a, b) => a.where.localeCompare(b.where) || a.age - b.age);

  // 3) Servisler (launchd, com.ocsbase.*): durmuş olanlar da listelenir ki yeniden açılabilsin
  const services = (await listServices()).map((x) => ({ ...x, age: x.pid ? rows.get(x.pid)?.age || 0 : 0, cwd: x.cwd ? home(x.cwd) : '' }));

  return { tasks, running, daemons, services, scheduled: await scheduledJobs(), at: Date.now() };
}

// ---------- Zamanlanmış işler: crontab, kullanıcı launchd ajanları (aralıklı/takvimli), Claude masaüstü zamanlanmış görevleri ----------
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
function every(sec) { return sec % 86400 === 0 ? `every ${sec / 86400} d` : sec % 3600 === 0 ? `every ${sec / 3600} h` : sec % 60 === 0 ? `every ${sec / 60} min` : `every ${sec} s`; }
function calendar(c) {
  const one = (x) => {
    const t = x.Hour != null ? `${String(x.Hour).padStart(2, '0')}:${String(x.Minute ?? 0).padStart(2, '0')}` : x.Minute != null ? `minute ${x.Minute} of every hour` : '';
    const d = x.Weekday != null ? DAYS[x.Weekday % 7] : x.Day != null ? `day ${x.Day}${x.Month ? ` of month ${x.Month}` : ''}` : 'daily';
    return `${d}${t ? ` ${t}` : ''}`;
  };
  return [].concat(c).map(one).join(', ');
}
async function plistJson(file) {
  try { const { stdout } = await run('plutil', ['-convert', 'json', '-o', '-', file], { timeout: 4000 }); return JSON.parse(stdout); } catch { return null; }
}
export async function scheduledJobs() {
  const out = [];
  if (IS_WIN) return out; // crontab ve launchd sadece Mac'te
  // crontab
  try {
    const { stdout } = await run('crontab', ['-l'], { timeout: 4000 });
    for (const l of stdout.split('\n')) {
      const t = l.trim();
      if (!t || t.startsWith('#') || /^\w+=/.test(t)) continue;
      const m = t.match(/^(@\w+|(?:\S+\s+){4}\S+)\s+(.*)$/);
      out.push({ source: 'crontab', name: (m ? m[2] : t).slice(0, 200), schedule: m ? m[1] : '', enabled: true });
    }
  } catch { /* crontab yok */ }
  // Kullanıcı launchd ajanları (sadece zamanlı olanlar; sürekli açık servisler "Services"te)
  const dir = path.join(HOME, 'Library', 'LaunchAgents');
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.plist')); } catch { /* yok */ }
  for (const f of files) {
    const d = await plistJson(path.join(dir, f));
    if (!d || (!d.StartInterval && !d.StartCalendarInterval)) continue;
    const prog = d.Program || (d.ProgramArguments || [])[0] || '';
    out.push({ source: 'launchd', name: d.Label || f, schedule: d.StartInterval ? every(d.StartInterval) : calendar(d.StartCalendarInterval), detail: path.basename(prog), enabled: !d.Disabled });
  }
  // Claude masaüstü uygulamasının zamanlanmış görevleri
  const base = path.join(HOME, 'Library', 'Application Support', 'Claude');
  for (const kind of ['claude-code-sessions', 'local-agent-mode-sessions']) {
    let a = [];
    try { a = fs.readdirSync(path.join(base, kind)); } catch { continue; }
    for (const x of a) {
      let b = [];
      try { b = fs.readdirSync(path.join(base, kind, x)); } catch { continue; }
      for (const y of b) {
        let j;
        try { j = JSON.parse(fs.readFileSync(path.join(base, kind, x, y, 'scheduled-tasks.json'), 'utf8')); } catch { continue; }
        for (const t of j.scheduledTasks || []) {
          out.push({
            source: 'Claude desktop app',
            name: String(t.name || t.title || t.prompt || t.description || 'Scheduled task').slice(0, 200),
            schedule: String(t.cron || t.schedule || t.rrule || t.frequency || t.interval || ''),
            detail: t.cwd || t.folder || t.workingDirectory ? String(t.cwd || t.folder || t.workingDirectory).replace(HOME, '~') : '',
            enabled: t.enabled !== false && t.paused !== true,
          });
        }
      }
    }
  }
  return out;
}

/** Önizleme listesindeki bir geliştirme sunucusunu durdurur. Claude Code başlattıysa onun kabuğuyla birlikte; servisleri (launchd) durdurmaz. */
export async function stopDevServer(pid) {
  const { rows, kids } = await processes();
  const r = rows.get(pid);
  if (!r) throw new Error('That server is no longer running');
  const shell = ancestors(rows, pid).map((a) => rows.get(a)).find((x) => x && /\/\.claude[^/]*\/shell-snapshots\//.test(x.cmd));
  if (shell) return stopTask(shell.pid);
  // Kendi başlattığın (ör. terminalde npm run dev): sunucu ve alt süreçleri; üstteki npm/yarn kendisi kapanır
  const tree = [...descendants(kids, pid)].reverse();
  for (const p of [...tree, pid]) { try { process.kill(p, 'SIGTERM'); } catch { /* bitmiş */ } }
  return { stopped: tree.length + 1 };
}

// ---------- Servisler (launchd) ----------
const AGENTS_DIR = path.join(HOME, 'Library', 'LaunchAgents');
export const SELF_LABEL = 'com.ocsbase.ai-office'; // bu uygulama: durdurulamaz
const NAMES = { 'com.ocsbase.ai-office': 'AI Office' };
export async function listServices() {
  if (IS_WIN) return [];
  const loaded = new Map();
  try {
    const { stdout } = await run('launchctl', ['list'], { timeout: 5000 });
    for (const l of stdout.split('\n')) { const p = l.split('\t'); if (/^com\.ocsbase\./.test(p[2] || '')) loaded.set(p[2], { pid: /^\d+$/.test(p[0]) ? +p[0] : null, lastExit: +p[1] || 0 }); }
  } catch { /* launchctl yok */ }
  let files = [];
  try { files = fs.readdirSync(AGENTS_DIR).filter((f) => /^com\.ocsbase\..*\.plist$/.test(f)); } catch { /* yok */ }
  const out = [];
  for (const f of files) {
    const label = f.replace(/\.plist$/, '');
    const d = await plistJson(path.join(AGENTS_DIR, f)) || {};
    const l = loaded.get(label);
    out.push({ label, name: NAMES[label] || label.replace('com.ocsbase.', ''), pid: l?.pid || null, running: !!l?.pid, loaded: !!l, lastExit: l?.lastExit || 0,
      self: label === SELF_LABEL, cwd: d.WorkingDirectory || '' });
  }
  return out.sort((a, b) => (a.self ? 1 : 0) - (b.self ? 1 : 0) || a.name.localeCompare(b.name));
}
/** Servisi durdur (bir sonraki girişe ya da Start'a kadar açılmaz) / yeniden başlat. Bu uygulamanın kendisi hariç. */
export async function serviceControl(label, action) {
  if (!/^com\.ocsbase\.[\w.-]+$/.test(label)) throw new Error('Unknown service');
  if (label === SELF_LABEL) throw new Error('This is AI Office itself; stopping it would close the app');
  const plist = path.join(AGENTS_DIR, `${label}.plist`);
  if (!fs.existsSync(plist)) throw new Error('Unknown service');
  const uid = process.getuid();
  if (action === 'stop') await run('launchctl', ['bootout', `gui/${uid}/${label}`], { timeout: 10000 }).catch((e) => { if (!/No such process|Could not find/i.test(String(e.stderr))) throw e; });
  else if (action === 'start') await run('launchctl', ['bootstrap', `gui/${uid}`, plist], { timeout: 10000 }).catch((e) => { if (!/already|in progress/i.test(String(e.stderr))) throw e; });
  else throw new Error('Unknown action');
  return { ok: true };
}

/** Sadece Claude Code'un başlattığı bir işi (shell-snapshot kabuğu) ve alt süreçlerini durdurur. */
export async function stopTask(pid) {
  const { rows, kids } = await processes();
  const r = rows.get(pid);
  if (!r || !/\/\.claude[^/]*\/shell-snapshots\//.test(r.cmd)) throw new Error('Only background tasks started by Claude Code can be stopped here');
  const tree = [...descendants(kids, pid)].reverse();
  for (const p of [...tree, pid]) { try { process.kill(p, 'SIGTERM'); } catch { /* bitmiş */ } }
  return { stopped: tree.length + 1 };
}
