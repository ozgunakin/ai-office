// AI Office server: accounts, sessions, live stream. Listens only on localhost and the Tailscale IP.
import { execFile, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import express from 'express';
import QRCode from 'qrcode';

import {
  CLAUDE_BIN, CODEX_BIN, KIMI_JS, keyEnvLine, checkStatus, codexModels, createAccount, ensureDefaults, envFor, loginCommand, loginState, PROVIDERS, readCodexLimits, removeAccount, startLogin,
} from './accounts.js';
import { accountsRepo, DATA_DIR, db, eventsRepo, projectsRepo, search, sessionsRepo, settingsRepo } from './db.js';
import { addBoardWatcher, broadcastBoard, live, liveWatchers } from './live.js';
import { isNoiseText, latestTurnHasLimit, previewText, titleFrom } from './text.js';
import { closePreview, listDevServers, openPreview, previewState } from './previews.js';
import { activeRuns, runRoutes } from './run.js';
import { fileLinks, VIEWABLE } from './files.js';
import { cleanupUploads, dropUpload, getUpload, MAX_UPLOAD, saveUpload, takeUploads } from './attachments.js';
import { chooseOnMac, isLocalRequest, listFolders, makeFolder } from './folders.js';
import { completePairing, deviceFor, devicesRepo, localSignInGuard, makeSigninCode, pairingState, sameLocalUser, samePeerUser, startPairing, useSigninCode } from './devices.js';
import { tokenUsage } from './tokens.js';
import { isSkillFile, registerSkillRoutes } from './skills.js';
import { discoverExternal, mergedEvents } from './external.js';
import { listServices, scanBackground, serviceControl, stopDevServer, stopTask } from './background.js';
import { libraryList, libraryDetail, librarySources, libraryJob, startLibraryRefresh, stopLibraryRefresh, addLibrarySource, removeLibrarySource } from './library.js';
import { archiveOverview, archiveDetail, archiveJob, startArchiveJob, importArchive, stopArchiveJob, assignArchiveProject, archiveHistory, quickSync } from './archive.js';
import { callTool, clientOf, findMemory, handleRpc, mcpGuard, mcpStats, memoryOn, projectOfRecord, redact, searchConversations, searchNotes, sourceLabel, startMemorySync } from './memory-mcp.js';
import { GRAPH_SYSTEM, cleanGraph, convParts, extractJson, graphInput } from './memory-graph.js';
import { collectChatArtifacts, collectClaudeArtifacts, htmlTitle, mergeArtifacts } from './artifacts.js';
import { memoryConnectionState, setMemoryConnection, setMemoryOptions, staleConnection } from './memory-connect.js';
import { applyProjects, folderGroups, suggestHomeFolder, suggestProjects, undoProjects } from './organize.js';
import { detectSetup, setupPrompt } from './setup.js';
import { ASK_PROVIDERS, KEYWORDS_SYSTEM, SHARED_SYSTEM, askMemory, askPrompt, notesText, parseSearches, sharedPrompt } from './ask-memory.js';
import { annotateRunning, assignProjects, canAutoPlace, dismissPlace, instructionHealth, placeOf, placesRepo, matchPath, ruleSuggestion, rulesContext, scanSessions, scanState, slug, unsortedPlaces, folderSuggestions } from './places.js';
import { hasWork, repoRoot, repoState } from './gitstate.js';
import { registerChanges } from './changes.js';
import { registerPageVersions } from './page-versions.js';
import { DONE_DAYS, todosRepo } from './todos.js';
import { queueInfo, queueRoutes, queueStopped } from './queue.js';
import { backgroundSchedules, scheduleRoutes } from './schedules.js';
import { mountCompare } from './compare.js';
import { IS_WIN, MACHINE, OPEN_IN_NAMES, TERMINAL_SCRIPT_EXT, isTempDir, openFolderIn, runInTerminal, tailscaleInstalled } from './platform.js';
import { addonRoutes, initAddons, loadEnabled, publicAddons } from './addons.js';
import { markWelcomed, resetInstallId, setTelemetry, startTelemetry, telemetryInfo, telemetryState, trackError, trackFeature, trackPage, trackSession } from './telemetry.js';
import { parseLater, addLater, removeLater, hasRule, ruleCurrent, addRule, removeRule, LATER_RULE } from './later.js';
import { allMemory, carryFor, folderMemory, collectPrompt, isMemoryFile, projectMemory, syncPrompt, unfiledMemory } from './project-memory.js';
import { CHAT_DIR, CLAUDE_MODES, ClaudeLive, claudeModels, importClaudeHistory, listClaudeCodeSessions } from './runners/claude.js';
import { CODEX_SANDBOXES, CodexLive } from './runners/codex.js';
import { GEMINI_MODES, GeminiLive, geminiModels } from './runners/gemini.js';
import { KIMI_MODES, KimiLive, kimiModels } from './runners/kimi.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Running from a git checkout (development): the shared memory link in Claude Code / Codex isn't touched automatically (so the installed AI Office's link isn't broken)
const FROM_GIT = fs.existsSync(path.join(__dirname, '..', '.git'));
const PORT = Number(process.env.PORT || 4320);
const execFileP = promisify(execFile);
/** Display name of this Mac's owner (macOS full name; else the user name) — shown at the bottom of the menu */
const OWNER = (() => { if (IS_WIN) return os.userInfo().username; try { return execFileSync('id', ['-F'], { encoding: 'utf8' }).trim() || os.userInfo().username; } catch { return os.userInfo().username; } })();
const TOKEN_FILE = path.join(DATA_DIR, 'token');
if (!fs.existsSync(TOKEN_FILE)) fs.writeFileSync(TOKEN_FILE, crypto.randomBytes(24).toString('base64url'), { mode: 0o600 });
let TOKEN = fs.readFileSync(TOKEN_FILE, 'utf8').trim(); // changed by Settings → Security → Change sign-in key

function tailscaleIp() {
  if (process.env.TAILSCALE_IP) return process.env.TAILSCALE_IP;
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs || []) {
      const m = a.family === 'IPv4' && a.address.match(/^100\.(\d+)\./);
      if (m && Number(m[1]) >= 64 && Number(m[1]) <= 127) return a.address;
    }
  }
  return null;
}
let TS_IP = tailscaleIp();

await ensureDefaults();

// If the server restarted, treat half-finished sessions as "closed"
for (const s of sessionsRepo.list(1000)) if (['running', 'waiting'].includes(s.status)) sessionsRepo.update(s.id, { status: 'closed' }, { touch: false });

const app = express();
app.disable('x-powered-by');
app.use((req, res, next) => req.path === '/api/archive/import' ? next() : express.json({ limit: '2mb' })(req, res, next));

// Host check against DNS rebinding: only this computer's own names, on the right port. Any other name (even one that
// resolves to 127.0.0.1) is refused, so a web page that rebinds its own name to this computer can't talk to AI Office.
// Names: localhost, the Tailscale IP, this computer's host names, and its Tailscale (MagicDNS) names, read from the
// Tailscale CLI when it is there and otherwise guessed the way Tailscale makes them from the computer name.
const hostNames = new Set();
const dnsLabel = (s, fold = false) => String(s || '').normalize(fold ? 'NFKD' : 'NFC').replace(/[^\x00-\x7f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
function localHostNames() {
  const names = [os.hostname(), os.hostname().split('.')[0]];
  if (!IS_WIN) for (const k of ['LocalHostName', 'ComputerName']) { try { names.push(execFileSync('scutil', ['--get', k], { encoding: 'utf8', timeout: 2000 }).trim()); } catch { /* not set */ } }
  for (const n of names) if (n) [n.toLowerCase(), dnsLabel(n), dnsLabel(n, true)].forEach((x) => hostNames.add(x)); // Tailscale drops non-ASCII letters ("Café" → "Caf")
  hostNames.delete('');
}
localHostNames();
const TS_CLI = IS_WIN ? [path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Tailscale', 'tailscale.exe')]
  : ['/Applications/Tailscale.app/Contents/MacOS/Tailscale', '/opt/homebrew/bin/tailscale', '/usr/local/bin/tailscale'];
function readTailscaleNames() {
  const bin = TS_CLI.find((p) => fs.existsSync(p));
  if (!bin) return;
  execFile(bin, ['status', '--json'], { timeout: 5000, maxBuffer: 8 << 20 }, (e, out) => {
    if (e) return;
    try {
      const self = JSON.parse(out).Self || {};
      const dns = String(self.DNSName || '').replace(/\.$/, '').toLowerCase();
      if (dns) { hostNames.add(dns); hostNames.add(dns.split('.')[0]); }
      if (self.HostName) hostNames.add(dnsLabel(self.HostName));
    } catch { /* older CLI */ }
  });
}
function hostAllowed(host, port) {
  const m = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(String(host || ''));
  if (!m || Number(m[2]) !== port) return false;
  const name = m[1].toLowerCase().replace(/\.$/, '');
  return name === 'localhost' || name === '127.0.0.1' || name === '[::1]' || (!!TS_IP && name === TS_IP) || hostNames.has(name);
}
const hostGuard = (port) => (req, res, next) => (hostAllowed(req.headers.host, port) ? next() : res.status(421).send('Unknown host'));
app.use(hostGuard(PORT));
// Mockups (public/_mockups, not in the repo) may hold personal data: only from this Mac (localhost or the Mac's own address, including Tailscale)
// or a signed-in browser (the cookie is set at /api sign-in). The cookie is per address: a browser signed in on localhost isn't recognised on the Tailscale name.
const viewCookie = () => crypto.createHmac('sha256', TOKEN).update('aio-view-v1').digest('base64url');
const hasViewCookie = (req) => (req.headers.cookie || '').split(/;\s*/).some((c) => c === `aio_view=${viewCookie()}`);
// No cookie: if a sign-in key is saved for this address, get the cookie and refresh (once); otherwise send to sign-in and return to the mockup afterwards.
const MOCKUP_GATE = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>AI Office</title>
<body style="font:15px system-ui,sans-serif;background:#040a30;color:#f6f8fc;display:grid;place-items:center;min-height:90vh;margin:0;padding:20px;text-align:center">
<div id="m">Opening…</div><script>
const back = location.pathname + location.search + location.hash, t = localStorage.getItem('aio-token'), tried = sessionStorage.getItem('aio-gate') === back;
const ask = () => { localStorage.setItem('aio-return', back); document.getElementById('m').innerHTML = 'Sign in to AI Office in this browser first.<br><br><a href="/" style="color:#f6f8fc;font-weight:700">Sign in</a> and this page opens again.'; };
if (t && !tried) { sessionStorage.setItem('aio-gate', back); fetch('/api/ping', { headers: { Authorization: 'Bearer ' + t } }).then((r) => (r.ok ? location.reload() : ask()), ask); } else ask();
</script>`;
const mockupGate = async (req, res, next) => (hasViewCookie(req) || (await sameLocalUser(req, isLocalRequest(req))) ? next() : res.status(403).type('html').send(MOCKUP_GATE));
// Mockups from the data folder first (~/.ai-office/mockups): a Homebrew update replaces the install folder, this one stays; otherwise public/_mockups
const mockupFiles = express.static(path.join(DATA_DIR, 'mockups'));
// Mockups are pages written by sessions, so they may carry content an agent picked up somewhere. They never run on the app's
// own origin (where the sign-in key is): after the gate, the main port sends them to the pages port (PAGES_PORT, below).
// If the pages port is down they are served sandboxed (no access to this origin), like /files.
const SANDBOX = "sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads";
const hostOnly = (req) => String(req.headers.host || '').replace(/:\d+$/, '');
app.use('/_mockups', mockupGate, (req, res, next) => {
  if (pagesUp) return res.redirect(302, `http://${hostOnly(req)}:${PAGES_PORT}/_mockups${req.url}`);
  res.setHeader('Content-Security-Policy', SANDBOX);
  next();
}, mockupFiles);
// A git checkout has public/_mockups as a link to the mockups folder: don't let encoded paths (/%5Fmockups/…) reach it around the gate
app.use((req, res, next) => {
  let p = req.path; try { p = decodeURIComponent(p); } catch { return res.status(400).send('Bad path'); }
  return /^\/_mockups(\/|$)/i.test(p) ? res.status(404).send('Not found') : next();
});
// The app itself: no framing by other sites (clickjacking the Allow buttons), no plugins, no <base> tricks
app.use((req, res, next) => { res.setHeader('Content-Security-Policy', "frame-ancestors 'self'; object-src 'none'; base-uri 'self'"); res.setHeader('X-Frame-Options', 'SAMEORIGIN'); next(); });
app.use(express.static(path.join(__dirname, '..', 'public')));

// Session files: via a signed, time-limited link (the sign-in key isn't in the link); see files.js
const files = fileLinks(() => crypto.createHmac('sha256', TOKEN).update('aio-files-v1').digest());
// 'addon': file link given by an add-on (not tied to a session; the root folder is inside the signed link, see addons.js fileLink)
const ADDON_FILES = { id: 'addon', mode: 'agent', cwd: null };
const serveFile = files.serve((id) => (id === 'addon' ? ADDON_FILES : sessionsRepo.get(id)));
app.get('/files/:token/*', serveFile);

// Pages for the Preview panel from a separate origin (the next port): a same-origin page had to open in a sandbox without allow-same-origin,
// where localStorage and fetch don't work, so mockups came up empty. On a separate port the panel opens the page unrestricted; the page still can't reach
// AI Office's data (the key in localStorage, /api). Only mockups and signed file links; if the port can't be taken, the panel works as before.
const PAGES_PORT = Number(process.env.PAGES_PORT || PORT + 1);
const pages = express();
pages.disable('x-powered-by');
pages.use(hostGuard(PAGES_PORT));
pages.use('/_mockups', mockupGate, mockupFiles);
pages.get('/files/:token/*', serveFile);
pages.use((req, res) => res.status(404).send('Not found'));
let pagesUp = false;

// A browser opened on this Mac signs in without asking for the key: it gets the main key here. Conditions are in localSignInGuard and samePeerUser (devices.js).
app.post('/api/local-key', async (req, res) => {
  const bad = localSignInGuard({ local: isLocalRequest(req), host: req.headers.host, origin: req.headers.origin, contentType: req.headers['content-type'], headers: req.headers });
  if (bad) return res.status(bad[0]).json({ error: bad[1] });
  // the single-use code from ai-office open (Windows), or on Mac the peer being the same user
  const code = typeof req.body?.code === 'string' ? req.body.code : '';
  if (code ? !useSigninCode(code) : !(await samePeerUser(req.socket?.remoteAddress, req.socket?.remotePort))) {
    return res.status(403).json({ error: code ? 'That sign-in link expired or was already used. Run ai-office open again.' : `Only for the ${MACHINE} user running AI Office` });
  }
  res.json({ token: TOKEN });
});

// Device pairing: a single-use code from the QR or typed by hand is exchanged for a device key (no sign-in needed; code valid 2 minutes, used once)
// Failed-attempt limit per address (a single counter would let anyone on the network lock everyone's pairing)
const pairFails = new Map();
app.post('/api/pair', (req, res) => {
  const ip = req.socket?.remoteAddress || '?';
  let f = pairFails.get(ip);
  if (!f || Date.now() - f.since > 60_000) { f = { n: 0, since: Date.now() }; pairFails.set(ip, f); }
  if (f.n >= 20) return res.status(429).json({ error: 'Too many tries. Wait a minute.' });
  const r = completePairing(req.body?.code, req.headers['user-agent'], { touch: req.body?.touch === true });
  if (!r) { f.n++; return res.status(400).json({ error: 'That code did not work. It may be mistyped, expired (2 minutes) or already used. Make a new one under Connect a device.' }); }
  trackFeature('phone_paired');
  res.json({ token: r.token });
});

app.use('/api', (req, res, next) => {
  const h = req.headers.authorization || '';
  const t = h.startsWith('Bearer ') ? h.slice(7) : '';
  const a = Buffer.from(t);
  const b = Buffer.from(TOKEN);
  const ok = a.length === b.length && crypto.timingSafeEqual(a, b);
  const d = ok ? null : deviceFor(t);
  if (!ok && !d) return res.status(401).json({ error: 'Unauthorized' });
  if (d) req.device = d;
  if (!hasViewCookie(req)) res.append('Set-Cookie', `aio_view=${viewCookie()}; Path=/_mockups; HttpOnly; SameSite=Lax; Max-Age=2592000`);
  next();
});
// ai-office open (Windows): single-use code to open the browser without the key. Main key only (the command reads the key from the file).
app.post('/api/local-key/code', (req, res) => {
  if (req.device) return res.status(403).json({ error: 'Only with the sign-in key' });
  res.json({ code: makeSigninCode() });
});
// Change the sign-in key: the old key, connected phones and file links stop working; this browser continues with the new key.
// Main key only (not a phone key).
// Show the main key (Settings → Security): only to a browser that came with the main key (this Mac). A connected device can't see it;
// if it could, removing the device wouldn't be enough, the key would have to be changed too.
app.get('/api/token', (req, res) => {
  if (req.device) return res.status(403).json({ error: 'The sign-in key is shown only on your Mac.' });
  res.json({ token: TOKEN });
});
app.post('/api/token/rotate', (req, res) => {
  if (req.device) return res.status(403).json({ error: 'Change the key from your Mac, not from a connected phone.' });
  const next = crypto.randomBytes(24).toString('base64url');
  fs.writeFileSync(TOKEN_FILE, next, { mode: 0o600 });
  TOKEN = next;
  for (const d of devicesRepo.list()) devicesRepo.remove(d.id);
  res.json({ token: next });
});

const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => {
  console.error(e);
  trackError(e);
  res.status(e.status || 500).json({ error: String(e?.message || e), ...(e?.hint ? { hint: e.hint } : {}), ...(e?.cmd ? { cmd: e.cmd } : {}) });
});
const fail = (status, message) => Object.assign(new Error(message), { status });

// ---------- Helpers ----------
function publicAccount(a) {
  return {
    id: a.id, provider: a.provider, auth: a.auth, label: a.label, is_default: a.is_default, enabled: a.enabled,
    email: a.meta.email || null, plan: a.meta.plan || null, limits: a.meta.limits || null, custom_dir: !!a.config_dir,
  };
}
function publicSession(s) {
  const l = live.get(s.id);
  if (!l && s.status === 'error' && latestTurnHasLimit(eventsRepo.recent(s.id))) s = { ...s, status: 'limited' };
  const { touched, ...rest } = s; // touched files only for finding the project
  const pend = l ? l.pendingPermissions() : [];
  return { ...rest, live: l ? l.status : null, pending: pend.length, ask: firstAsk(pend), act: l?.act || null, title_full: fullTitle(s), ver: sessionsRepo.versionInfo(s), ...queueInfo(s.id) };
}
/** First approval that can be answered on the War Room card without opening a window; questions with options (AskUserQuestion) are answered in the window */
function firstAsk(pend) {
  const p = pend[0];
  return p ? { reqId: p.reqId, choice: p.toolName === 'AskUserQuestion' } : null;
}
/** Full message (at most 400 characters) if the name was generated from the first message (titleFrom; 80 characters + "…" in old sessions); the War Room window shows it in the header.
 *  null for a name the user gave or changed later. */
function fullTitle(s) {
  if (!s.title) return null;
  const raw = eventsRepo.firstUserText(s.id);
  const first = raw.replace(/\s+/g, ' ').trim();
  if (!first || first === s.title) return null;
  const auto = titleFrom(raw) === s.title || (s.title.endsWith('…') && first.startsWith(s.title.slice(0, -1)));
  if (!auto) return null;
  return first.length > 400 ? `${first.slice(0, 399)}…` : first;
}

/**
 * Scan the tools' logs (sessions opened outside) and assign projects by rules. One scan at a time;
 * unchanged files aren't read. Boards refresh if there's a new session or a project change.
 */
async function runScan() {
  if (scanState.running) return;
  scanState.running = true;
  try {
    const added = await scanSessions();
    const moved = assignProjects();
    Object.assign(scanState, { added: scanState.added + added, error: null });
    if (added || moved) broadcastBoard({ type: 'new' });
  } catch (e) { scanState.error = String(e?.message || e); console.error('scan:', e); }
  finally { Object.assign(scanState, { running: false, at: Date.now() }); }
}
const scanSoon = (maxAge = 60_000) => { if (Date.now() - scanState.at > maxAge) runScan(); };
/** Reassign projects when rules change (project folder, place, root folder) */
function reassign() { if (assignProjects()) broadcastBoard({ type: 'new' }); }

async function ensureLive(session) {
  const existing = live.get(session.id);
  if (existing && !existing.closed) return existing;
  const account = accountsRepo.get(session.account_id);
  if (!account) throw fail(400, 'This session\'s account no longer exists');
  if (!account.enabled) throw fail(400, `${account.label} is disabled`);
  const env = await envFor(account);
  const s = sessionsRepo.get(session.id);
  if (s.provider === 'claude') return new ClaudeLive(s, account, env);
  if (s.provider === 'gemini') return new GeminiLive(s, account, env);
  if (s.provider === 'kimi') return new KimiLive(s, account, env);
  return new CodexLive(s, account, env);
}
/** Permission setting for an agent session: permission mode for Claude, Gemini and Kimi, sandbox for Codex; provider default if invalid */
function agentPermission(provider, permission) {
  if (provider === 'claude') return CLAUDE_MODES.includes(permission) ? permission : 'default';
  if (provider === 'gemini') return GEMINI_MODES.includes(permission) ? permission : 'default';
  if (provider === 'kimi') return KIMI_MODES.includes(permission) ? permission : 'default';
  return CODEX_SANDBOXES.includes(permission) ? permission : 'workspace-write';
}

/** "~/x" → absolute path; null if empty. Relative paths aren't accepted. */
function expandPath(input, what = 'Folder') {
  const raw = String(input ?? '').trim();
  if (!raw) return null;
  const p = raw.replace(/^~(?=$|[\\/])/, os.homedir());
  if (!path.isAbsolute(p)) throw fail(400, `${what} must be a full path, like ~/work or ${IS_WIN ? 'C:\\Users\\you\\work' : '/Users/you/work'}`);
  return path.resolve(p).replace(/\/+$/, '') || '/';
}
/** Session folder. Created if it's inside the default work folder and missing (project folders are created on the first session). */
function resolveCwd(cwd) {
  const p = expandPath(cwd);
  if (!p) throw fail(400, 'Pick a folder for the agent');
  if (!fs.existsSync(p)) {
    const base = settingsRepo.all().work_dir;
    if (base && (p === base || p.startsWith(base + path.sep))) fs.mkdirSync(p, { recursive: true });
  }
  if (!fs.existsSync(p) || !fs.statSync(p).isDirectory()) throw fail(400, `Folder not found: ${cwd}`);
  return p;
}


// Copy the Claude session file to another account's config folder (to continue the same session with another account)
function claudeProjectDir(configDir, cwd) {
  return path.join(configDir || path.join(os.homedir(), '.claude'), 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
}
function copyClaudeTranscript(fromAcc, toAcc, session) {
  const cwd = session.mode === 'chat' ? CHAT_DIR : session.cwd;
  const src = path.join(claudeProjectDir(fromAcc.config_dir, cwd), `${session.provider_sid}.jsonl`);
  if (!fs.existsSync(src)) return false;
  const dstDir = claudeProjectDir(toAcc.config_dir, cwd);
  fs.mkdirSync(dstDir, { recursive: true });
  fs.copyFileSync(src, path.join(dstDir, `${session.provider_sid}.jsonl`));
  return true;
}

/** Handoff note from a session: sent as the first message when moving to another model/account. */
function handoffBrief(session, { history = true, busy = false, carry = null, copy = false, before = null } = {}) {
  // before: the conversation before that message, for rewind (Rewind, Gemini/Kimi)
  const evs = mergedEvents(session.id, eventsRepo.list(session.id)).filter((e) => ['user', 'text', 'tool'].includes(e.kind) && (!before || !e.seq || e.seq < before));
  const lines = [`I'm handing over a task from another assistant. Continue from where it left off.`, '', `# Task: ${session.title}`];
  if (session.cwd && session.mode === 'agent') lines.push(`Working directory: ${session.cwd}`);
  if (history) {
    lines.push('', '# Conversation so far (most recent last)');
    let budget = 12000;
    const parts = [];
    for (const e of evs.slice().reverse()) {
      const t = e.kind === 'user' ? `User: ${e.text}` : e.kind === 'text' ? `Assistant: ${e.text}` : `Ran: ${e.summary || e.name}`;
      const cut = t.length > 1500 ? `${t.slice(0, 1500)}…` : t;
      if (budget - cut.length < 0) break;
      budget -= cut.length;
      parts.unshift(cut);
    }
    lines.push(...parts);
  }
  // What the previous model knew about this folder (if the user chose it when moving): Claude's memory or AGENTS.md. Not written to a file, only sent in this message.
  if (carry) lines.push('', `# ${carry.title}`, carry.text);
  // If the last question went unanswered (the move happened while waiting for an answer), the new session should answer it; otherwise the question seemed lost
  const last = evs.filter((e) => e.kind === 'user' || e.kind === 'text').at(-1);
  // Copy: the original session also continues; the two sessions must not both run the unfinished request
  if (copy) lines.push('', 'This is a copy: the original session goes on separately. Do not continue its last request on your own. Briefly confirm the current state and wait for the user\'s next message.');
  else if (busy) lines.push('', "The previous assistant was still working on the user's last message when the handover happened. Pick up that request and finish it.");
  else if (last?.kind === 'user') lines.push('', "The user's last message above has not been answered yet. Answer it now.");
  else lines.push('', 'Start by briefly confirming the current state and the next step.');
  return lines.join('\n');
}

// ---------- API ----------
app.get('/api/ping', (req, res) => res.json({ ok: true, host: os.hostname() }));
// The sign-in screen also knows the machine name ("this Mac" / "this PC"); needs no key, reveals nothing else
app.get('/hello.json', (req, res) => res.json({ machine: MACHINE }));

// ---------- Devices (Settings → Devices) ----------
// Whether Tailscale is on right now (it may have been turned off after start); if not installed the UI shows a download link
const tailscaleApp = tailscaleInstalled;
app.get('/api/devices', (req, res) => res.json({ devices: devicesRepo.list(), current: req.device || null, tailscale: !!ensureTsListen(), tailscale_app: tailscaleApp() }));
app.post('/api/devices/pair', wrap(async (req, res) => {
  if (!ensureTsListen()) throw fail(409, 'Tailscale is off on this Mac, so other devices cannot reach it. Turn Tailscale on and try again.');
  // Who added it (shown in Settings → Devices): a connected device, this Mac or a browser signed in with the main key
  const by = req.device ? devicesRepo.get(req.device)?.name || 'device' : isLocalRequest(req) ? 'mac' : 'key';
  const { code, expires } = startPairing({ by });
  const url = `http://${TS_IP}:${PORT}/#pair=${code}`;
  const svg = await QRCode.toString(url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M', color: { dark: '#0f172a', light: '#ffffff' } });
  res.json({ code, url, address: `http://${TS_IP}:${PORT}`, expires, svg });
}));
app.get('/api/devices/pair/:code', (req, res) => res.json(pairingState(req.params.code)));
app.delete('/api/devices/:id', (req, res) => {
  if (!devicesRepo.remove(req.params.id)) return res.status(404).json({ error: 'Device not found' });
  res.json({ ok: true });
});

app.get('/api/overview', wrap(async (req, res) => {
  // Codex limits are read from the local log; refresh on every overview request (a few small files)
  for (const a of accountsRepo.list()) {
    if (a.provider !== 'openai') continue;
    const limits = readCodexLimits(a);
    if (limits) accountsRepo.update(a.id, { meta: { limits } });
  }
  scanSoon();
  const sessions = sessionsRepo.list(500).map(publicSession);
  const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
  const today = sessions.filter((s) => s.updated_at >= dayStart.getTime());
  // Spent today: not the sessions' total cost but the cost of today's turns (account = the session's current account)
  const spent = sessionsRepo.costSince(dayStart.getTime());
  const costTodayByAccount = {};
  for (const s of sessions) if (spent[s.id]) costTodayByAccount[s.account_id] = (costTodayByAccount[s.account_id] || 0) + spent[s.id];
  res.json({
    accounts: accountsRepo.list().map(publicAccount),
    projects: projectsRepo.list().map((p) => ({ ...p, places: placesRepo.list(p.id).map((x) => ({ path: x.path, branch: x.branch })), home: projectHome(p) })),
    settings: publicSettings(),
    addons: publicAddons(),
    sessions,
    owner: OWNER,
    home: os.homedir(), // welcome → Home folder suggestion (the user's home directory itself is never suggested)
    machine: MACHINE, // "this Mac" / "this PC" in the UI
    hosts: [{ id: 'local', name: os.hostname().replace(/\.local$/, ''), via: TS_IP ? `Tailscale · ${TS_IP}` : 'local only', status: 'online', agents: ['Claude Code', 'Codex', 'Gemini CLI', 'Kimi Code'] }],
    stats: {
      apiCostToday: Object.entries(costTodayByAccount).filter(([id]) => accountsRepo.get(id)?.auth === 'api').reduce((n, [, c]) => n + c, 0),
      costTodayByAccount,
      doneToday: today.filter((s) => s.status === 'idle' || s.status === 'closed').length,
    },
    modes: { claude: CLAUDE_MODES, openai: CODEX_SANDBOXES, gemini: GEMINI_MODES, kimi: KIMI_MODES },
    unsorted: unsortedPlaces(),
    scan: { running: scanState.running, at: scanState.at },
  });
}));

// Overview page: last 14 days (local days), this week (7 days), this month
app.get('/api/usage', wrap(async (req, res) => {
  const start = (d) => { d.setHours(0, 0, 0, 0); return d.getTime(); };
  const days = new Date(); days.setDate(days.getDate() - 13);
  const week = new Date(); week.setDate(week.getDate() - 6);
  const month = new Date(); month.setDate(1);
  res.json(sessionsRepo.usage(start(days), start(week), start(month)));
}));

// Tokens spent: from Claude Code's and Codex's own logs (no model call); result cached for 60 s, unchanged files aren't re-read
let tokensCache = { at: 0, data: null };
app.get('/api/tokens', wrap(async (req, res) => {
  if (!tokensCache.data || Date.now() - tokensCache.at > 60_000) {
    const accts = accountsRepo.list();
    const dirsOf = (prov, def) => [...new Set([def, ...accts.filter((a) => a.provider === prov && a.config_dir).map((a) => a.config_dir)])];
    const ctx = rulesContext();
    tokensCache = { at: Date.now(), data: await tokenUsage({ dirs: { claude: dirsOf('claude', path.join(os.homedir(), '.claude')), codex: dirsOf('openai', path.join(os.homedir(), '.codex')) }, resolve: (cwd) => matchPath(cwd, null, ctx) }) };
  }
  res.json(tokensCache.data);
}));

app.get('/api/board/stream', (req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write(': ok\n\n');
  const off = addBoardWatcher(res);
  const ka = setInterval(() => res.write(': ka\n\n'), 20_000);
  req.on('close', () => { clearInterval(ka); off(); });
});

// Accounts
const statusCache = new Map();
app.get('/api/accounts', wrap(async (req, res) => res.json(accountsRepo.list().map(publicAccount))));
app.get('/api/accounts/:id/status', wrap(async (req, res) => {
  const a = accountsRepo.get(req.params.id);
  if (!a) throw fail(404, 'Account not found');
  const c = statusCache.get(a.id);
  if (c && Date.now() - c.at < 60_000 && !req.query.fresh) return res.json(c.value);
  const value = await checkStatus(a);
  if (value.ok && a.provider === 'claude' && a.auth === 'subscription') accountsRepo.update(a.id, { meta: { email: value.email, plan: value.plan } });
  statusCache.set(a.id, { at: Date.now(), value });
  res.json(value);
}));
app.get('/api/accounts/:id/models', wrap(async (req, res) => {
  const a = accountsRepo.get(req.params.id);
  if (!a) throw fail(404, 'Account not found');
  if (a.provider === 'claude') {
    try { return res.json({ list: await claudeModels(a, await envFor(a)), default: null }); }
    catch { return res.json({ list: [{ value: 'opus', label: 'Opus' }, { value: 'sonnet', label: 'Sonnet' }, { value: 'haiku', label: 'Haiku' }], default: null }); }
  }
  if (a.provider === 'openai') return res.json(codexModels(a));
  if (a.provider === 'gemini' || a.provider === 'kimi') {
    try { return res.json(await (a.provider === 'gemini' ? geminiModels : kimiModels)(a, await envFor(a))); }
    catch { return res.json({ list: [], default: null }); }
  }
  res.json({ list: [], default: null });
}));

app.post('/api/accounts', wrap(async (req, res) => {
  const { provider, auth, label, key } = req.body || {};
  if (!PROVIDERS[provider] || !['subscription', 'api'].includes(auth)) throw fail(400, 'Unknown provider or sign-in type');
  if (provider === 'gemini' && auth !== 'api') throw fail(400, 'Google sign-in for Gemini is not connected yet; add an API key');
  const a = await createAccount({ provider, auth, label, key }).catch((e) => { throw fail(400, e.message); });
  res.json({ account: publicAccount(a), loginCommand: a.auth === 'subscription' ? loginCommand(a) : null });
}));
app.patch('/api/accounts/:id', wrap(async (req, res) => {
  const a = accountsRepo.update(req.params.id, { ...(req.body.label ? { label: String(req.body.label).slice(0, 60) } : {}), ...('enabled' in req.body ? { enabled: !!req.body.enabled } : {}) });
  if (!a) throw fail(404, 'Account not found');
  res.json(publicAccount(a));
}));
app.delete('/api/accounts/:id', wrap(async (req, res) => {
  const a = accountsRepo.get(req.params.id);
  if (!a) throw fail(404, 'Account not found');
  if (sessionsRepo.list(5000).some((s) => s.account_id === a.id)) throw fail(400, 'This account has sessions; disable it instead of removing it');
  await removeAccount(a);
  res.json({ ok: true });
}));
app.post('/api/accounts/:id/login', wrap(async (req, res) => {
  const a = accountsRepo.get(req.params.id);
  if (!a) throw fail(404, 'Account not found');
  await startLogin(a);
  statusCache.delete(a.id);
  res.json({ ok: true, command: loginCommand(a) });
}));
app.get('/api/accounts/:id/login', wrap(async (req, res) => {
  const a = accountsRepo.get(req.params.id);
  if (!a) throw fail(404, 'Account not found');
  res.json({ state: loginState(a), command: a.config_dir ? loginCommand(a) : null });
}));

// Settings
// Home folder suggestion (welcome wizard; when unset): from session folders or well-known folders, see organize.js. Cached for 60 s
let homeGuess = { at: 0, value: null };
function workDirSuggest() {
  if (Date.now() - homeGuess.at > 60_000) homeGuess = { at: Date.now(), value: suggestHomeFolder(sessionsRepo.list(5000).filter((s) => s.mode !== 'chat').map((s) => s.cwd)) };
  return homeGuess.value;
}
function publicSettings() {
  const st = settingsRepo.all();
  return {
    work_dir: st.work_dir || null, work_dir_exists: st.work_dir ? fs.existsSync(st.work_dir) : null, telemetry: telemetryState(),
    work_dir_suggest: st.work_dir ? null : workDirSuggest(),
    // Welcome window once (those who saw the old window with the telemetry note count as having seen it)
    // If sessions were already opened in AI Office (an older install), the window doesn't show; sessions found from outside don't count
    welcomed: st.welcomed === '1' || st.telemetry_welcomed === '1' || !!db.prepare("SELECT 1 FROM sessions WHERE origin = 'office' LIMIT 1").get(),
    from_git: FROM_GIT,
    pages_port: pagesUp ? PAGES_PORT : null, // Port the Preview panel opens pages from (above, PAGES_PORT)
    mockups_dir: path.join(DATA_DIR, 'mockups'), // pages written here are opened by the panel from /_mockups (hidden folder, no file link is given)
  };
}
app.get('/api/settings', wrap(async (req, res) => res.json(publicSettings())));
app.patch('/api/settings', wrap(async (req, res) => {
  if ('work_dir' in (req.body || {})) { settingsRepo.set('work_dir', expandPath(req.body.work_dir, 'Home folder')); reassign(); }
  if ('telemetry' in (req.body || {})) setTelemetry(!!req.body.telemetry);
  if (req.body?.telemetry_welcomed || req.body?.welcomed) { settingsRepo.set('welcomed', '1'); markWelcomed(); }
  res.json(publicSettings());
}));
// Anonymous usage statistics (see telemetry.js): Settings → Security & privacy and the UI's page counter
app.get('/api/telemetry', (req, res) => res.json(telemetryInfo()));
app.post('/api/telemetry/reset-id', (req, res) => { resetInstallId(); res.json(telemetryInfo()); });
app.post('/api/usage', (req, res) => { trackPage(String(req.body?.page || ''), { minute: !!req.body?.minute, phone: !!req.device }); res.status(204).end(); });

// Files attached to a message (images, PDFs): uploaded first, their ids come with the message; see attachments.js
app.post('/api/uploads', express.raw({ type: () => true, limit: MAX_UPLOAD }), wrap(async (req, res) => {
  let name = '';
  try { name = decodeURIComponent(String(req.headers['x-file-name'] || '')); } catch { /* broken name */ }
  res.json(saveUpload(Buffer.isBuffer(req.body) ? req.body : null, name));
}));
app.get('/api/uploads/:id', wrap(async (req, res) => {
  const u = getUpload(req.params.id);
  if (!u) throw fail(404, 'File not found');
  // Sniffing already confirms image/PDF; still, keep the browser from guessing the type or running code inside
  res.set({ 'Content-Type': u.mime, 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': 'sandbox',
    'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(u.name)}` });
  res.sendFile(u.path, { dotfiles: 'allow' }); // data folder is hidden (~/.ai-office)
}));
app.delete('/api/uploads/:id', wrap(async (req, res) => res.json({ ok: dropUpload(req.params.id) })));
cleanupUploads();
setInterval(() => cleanupUploads(), 6 * 3600 * 1000).unref();

// Open links for files the session wrote (only those inside the session folder)
app.post('/api/sessions/:id/file-links', wrap(async (req, res) => {
  const s = sessionsRepo.get(req.params.id);
  if (!s) throw fail(404, 'Session not found');
  const links = {};
  for (const p of [].concat(req.body?.paths || []).slice(0, 50)) {
    if (typeof p !== 'string' || !VIEWABLE.test(p)) continue;
    try { links[p] = { url: files.link(s, p) }; } catch (e) { links[p] = { error: e.message }; }
  }
  res.json({ links });
}));

// Diff & review, turn rewind (changes.js)
registerChanges(app, { wrap, fail, ensureLive });
// HTML versions in the preview panel (page-versions.js)
registerPageVersions(app, { wrap, fail, files });

// Open the folder on this Mac (this PC on Windows) in VS Code, Terminal or the file manager (only opens the folder; runs no command)
app.post('/api/open-in', wrap(async (req, res) => {
  const appName = OPEN_IN_NAMES[req.body?.app];
  if (!appName) throw fail(400, 'Unknown app');
  const dir = resolveCwd(req.body?.path);
  try { await openFolderIn(req.body.app, dir); } catch { throw fail(400, `${appName} could not be opened on this ${MACHINE}`); }
  res.json({ ok: true, path: dir });
}));

// Folder picker: list subfolders, create a folder, pick with the system dialog on Mac (server/folders.js)
app.get('/api/browse', wrap(async (req, res) => {
  const dir = expandPath(req.query.path) || os.homedir();
  // The system folder dialog (Choose on Mac…) is Mac only; on Windows the list is enough
  res.json({ ...listFolders(dir, { hidden: req.query.hidden === '1' }), home: os.homedir(), local: !IS_WIN && isLocalRequest(req) });
}));
app.post('/api/browse/folder', wrap(async (req, res) => {
  res.json({ path: makeFolder(expandPath(req.body?.parent) || os.homedir(), req.body?.name) });
}));
app.post('/api/browse/choose', wrap(async (req, res) => {
  if (!isLocalRequest(req)) throw fail(403, 'The Mac folder window opens only when you use AI Office on this Mac');
  res.json({ path: await chooseOnMac(expandPath(req.body?.path)) });
}));

// Memory file list (read-only, no model): scanned every 10 minutes and when Memory opens (if the last scan is older than 2 minutes).
const quietRescan = (maxAge) => { const last = Number(settingsRepo.all().library_refreshed || 0); if (Date.now() - last > maxAge) { try { startLibraryRefresh({ quiet: true }); } catch { /* another scan is running */ } } };
setInterval(() => quietRescan(9 * 60_000), 10 * 60_000).unref();
setTimeout(() => quietRescan(10 * 60_000), 60_000).unref();
app.get('/api/library', wrap(async (req,res)=>{ quietRescan(2 * 60_000); res.json(libraryList(req.query)); }));
app.get('/api/library/job', wrap(async (req,res)=>res.json(libraryJob)));
app.get('/api/library/sources', wrap(async (req,res)=>res.json(librarySources())));
app.post('/api/library/refresh', wrap(async (req,res)=>{try{res.json(startLibraryRefresh());}catch(e){throw fail(409,e.message);}}));
app.post('/api/library/stop', wrap(async (req,res)=>res.json(stopLibraryRefresh())));
app.post('/api/library/sources', wrap(async (req,res)=>{try{res.json(addLibrarySource(req.body?.path));}catch(e){throw fail(400,e.message);}}));
app.delete('/api/library/sources', wrap(async (req,res)=>{try{res.json(removeLibrarySource(req.body?.path));}catch(e){throw fail(400,e.message);}}));
app.get('/api/library/:id', wrap(async (req,res)=>{const r=libraryDetail(req.params.id);if(!r)throw fail(404,'File not found');res.json(r);}));

// Conversation archive: separate from the context given to assistants.
app.get('/api/archive', wrap(async (req, res) => res.json(archiveOverview(req.query))));
app.get('/api/archive/job', wrap(async (req, res) => res.json(archiveJob)));
app.post('/api/archive/sync', wrap(async (req, res) => { try { res.json(startArchiveJob(false)); } catch (e) { throw fail(409, e.message); } }));
app.post('/api/archive/analyze', wrap(async (req, res) => { try { res.json(startArchiveJob(true)); } catch (e) { throw fail(409, e.message); } }));
app.post('/api/archive/import', express.json({ limit: '100mb' }), wrap(async (req, res) => { try { res.json(importArchive(req.body)); artCache.at = 0; } catch (e) { throw fail(400, e.message); } }));
app.post('/api/archive/stop', wrap(async (req, res) => res.json(stopArchiveJob())));
app.patch('/api/archive/:id/project', wrap(async (req, res) => { try { assignArchiveProject(req.params.id,req.body?.project_id); res.json({ok:true}); } catch(e) { throw fail(400,e.message); } }));
app.get('/api/archive/:id/history/:fingerprint', wrap(async (req,res) => { const r=archiveHistory(req.params.id,req.params.fingerprint); if(!r) throw fail(404,'Summary not found'); res.json(r); }));
app.get('/api/archive/:id', wrap(async (req, res) => {
  const r = archiveDetail(req.params.id); if (!r) throw fail(404, 'Conversation not found'); res.json(r);
}));

// Background: what is running on this Mac (jobs started by Claude Code, open Claude Code / Codex instances, AI Office sessions, services)
app.get('/api/background', wrap(async (req, res) => {
  const scan = await scanBackground();
  const sessions = [...live.values()].map((l) => ({ id: l.id, title: sessionsRepo.get(l.id)?.title || '', status: l.status, provider: l.session.provider, lastActivity: l.lastActivity }));
  // Running agents: which project, repo and branch; flagged when several agents share a repo
  res.json({ ...scan, running: annotateRunning(scan.running), sessions, runs: activeRuns(), scheduled: [...backgroundSchedules(), ...(scan.scheduled || [])] });
}));
app.post('/api/services/:label/:action(stop|start)', wrap(async (req, res) => {
  try { res.json(await serviceControl(req.params.label, req.params.action)); } catch (e) { throw fail(400, e.message); }
}));
app.post('/api/background/:pid/stop', wrap(async (req, res) => {
  try { res.json(await stopTask(Number(req.params.pid))); } catch (e) { throw fail(400, e.message); }
}));

// Previews: expose localhost dev servers to the phone over Tailscale
app.get('/api/previews', wrap(async (req, res) => {
  const items = (await listDevServers(TS_IP)).map((d) => ({ ...d, ...previewState(d.port, TS_IP), ...(d.direct && TS_IP ? { url: `http://${TS_IP}:${d.port}/` } : {}) }));
  res.json({ tailscale: TS_IP, items });
}));
app.post('/api/previews/:port/open', wrap(async (req, res) => {
  const port = Number(req.params.port);
  const dev = (await listDevServers(TS_IP)).find((d) => d.port === port);
  if (!dev) throw fail(404, 'No dev server is running on that port');
  try { res.json(await openPreview(dev, TS_IP)); } catch (e) { throw fail(400, e.message); }
}));
app.post('/api/previews/:port/close', wrap(async (req, res) => res.json({ ok: closePreview(Number(req.params.port)) })));
/** Stop a dev server (sharing stops too). launchd services are not stopped: they would restart on their own. */
app.post('/api/previews/:port/stop', wrap(async (req, res) => {
  const port = Number(req.params.port);
  const dev = (await listDevServers(TS_IP)).find((d) => d.port === port);
  if (!dev) throw fail(404, 'No dev server is running on that port');
  closePreview(port);
  try {
    // A launchd service is stopped as a service; otherwise the process
    if (dev.service) { const svc = (await listServices()).find((x) => x.pid === dev.pid); if (!svc) throw new Error('Service not found'); return res.json(await serviceControl(svc.label, 'stop')); }
    res.json(await stopDevServer(dev.pid));
  } catch (e) { throw fail(400, e.message); }
}));

// Organize: project suggestions for sessions without a project via Claude (one call, on request), applying the approved ones and undo
let organizing = false;
app.post('/api/organize/suggest', wrap(async (req, res) => {
  if (organizing) throw fail(409, 'A suggestion is already being prepared');
  organizing = true;
  try { res.json(await suggestProjects()); } catch (e) { throw fail(400, e.message); } finally { organizing = false; }
}));
app.get('/api/organize/folders', wrap(async (req, res) => res.json(folderGroups())));
app.post('/api/organize/apply', wrap(async (req, res) => { const r = applyProjects(req.body?.groups); broadcastBoard({ type: 'new' }); res.json(r); }));
app.post('/api/organize/undo', wrap(async (req, res) => { const r = undoProjects(req.body?.undo); broadcastBoard({ type: 'new' }); res.json(r); }));

// Projects
const PROJECT_COLORS = ['#253955', '#2f7a86', '#c2456b', '#1d7a54', '#7a52c7', '#4b536c', '#a23f8c', '#3b4fb0'];
app.post('/api/projects', wrap(async (req, res) => {
  const name = String(req.body?.name || '').trim().slice(0, 60);
  if (!name) throw fail(400, 'Give the project a name');
  const color = PROJECT_COLORS.includes(req.body?.color) ? req.body.color : PROJECT_COLORS[projectsRepo.list().length % PROJECT_COLORS.length];
  const folder = expandPath(req.body?.folder, 'Project folder');
  const taken = folderTaken(folder, null);
  if (taken) throw fail(409, `That folder is already ${taken.name}'s main folder. Each project needs its own, or their notes would mix.`);
  const p = projectsRepo.insert({ id: crypto.randomUUID(), name, color, folder });
  reassign();
  res.json(p);
}));
// Project archive: only the view in AI Office changes (folders, files and the sessions' own archive state stay the same)
app.post('/api/projects/:id/archive', wrap(async (req, res) => {
  if (!projectsRepo.setArchived(req.params.id, !!req.body?.on)) throw fail(404, 'Project not found');
  broadcastBoard({ type: 'new' });
  res.json({ ok: true, project: projectsRepo.get(req.params.id) });
}));
app.patch('/api/projects/:id', wrap(async (req, res) => {
  const name = req.body?.name != null ? String(req.body.name).trim().slice(0, 60) : undefined;
  if (name === '') throw fail(400, 'Give the project a name');
  const color = PROJECT_COLORS.includes(req.body?.color) ? req.body.color : undefined;
  const folder = 'folder' in (req.body || {}) ? expandPath(req.body.folder, 'Project folder') : undefined;
  const taken = folder ? folderTaken(folder, req.params.id) : null;
  if (taken) throw fail(409, `That folder is already ${taken.name}'s main folder. Each project needs its own, or their notes would mix.`);
  const p = projectsRepo.update(req.params.id, { name, color, folder });
  if (!p) throw fail(404, 'Project not found');
  if (folder !== undefined || name !== undefined) reassign(); // the name may match a folder name under the root folder
  res.json(p);
}));
// Project order (drag and drop / ↑↓): the same on every device and in every list
app.put('/api/projects/order', wrap(async (req, res) => {
  const ids = [].concat(req.body?.ids || []).map(String).filter((id) => projectsRepo.get(id));
  projectsRepo.reorder([...new Set(ids)]);
  res.json(projectsRepo.list());
}));
app.delete('/api/projects/:id', wrap(async (req, res) => {
  projectsRepo.remove(req.params.id);
  placesRepo.removeProject(req.params.id);
  reassign();
  res.json({ ok: true });
}));

// Project places: its folder + added folders/repos (optional branch). Sessions opened anywhere in these places land in the project.
const placeView = (pid) => {
  const p = projectsRepo.get(pid);
  const added = placesRepo.list(pid);
  // Project home: its own folder; if missing and it has no places, root folder + project name. If none, no home is chosen and candidate folders are suggested.
  const { path: homeDir, src } = projectHome(p);
  const home = src === 'place' ? null : homeDir;
  const list = [
    ...(home ? [{ path: home, branch: '', kind: src, exists: fs.existsSync(home) }] : []),
    ...added.map((x) => ({ ...x, kind: 'place', exists: fs.existsSync(x.path) })),
  ];
  // Which instruction files exist in each place and which tool sees AGENTS.md (read-only)
  return { places: list.map((x) => ({ ...x, health: x.exists ? instructionHealth(x.path) : null })), suggest: homeDir ? [] : folderSuggestions(pid) };
};
/** Project home = main folder (new sessions and memory merges happen here): own folder → first place → root folder + project name; else none (user picks) */
function projectHome(p) {
  const root = settingsRepo.all().work_dir || null;
  if (p.folder) return { path: p.folder, src: 'folder' };
  const first = placesRepo.list(p.id)[0]?.path;
  if (first) return { path: first, src: 'place' };
  if (root) return { path: path.join(root, slug(p.name)), src: 'root' };
  return { path: null, src: null };
}
/** Project memory: Claude memory and note files in its folders, last merge (read-only) */
/** If a folder is another project's main folder, return that project (so two projects' memory is not written to the same place and mixed) */
const folderTaken = (dir, pid) => (dir ? projectsRepo.list().find((x) => x.id !== pid && (x.folder || projectHome(x).path) === dir) : null);
const memView = (p) => projectMemory(p, { main: projectHome(p).path, places: placesRepo.list(p.id).map((x) => x.path) });
app.get('/api/projects/:id/places', wrap(async (req, res) => {
  if (!projectsRepo.get(req.params.id)) throw fail(404, 'Project not found');
  res.json(placeView(req.params.id));
}));
app.post('/api/projects/:id/places', wrap(async (req, res) => {
  if (!projectsRepo.get(req.params.id)) throw fail(404, 'Project not found');
  const p = expandPath(req.body?.path, 'Folder');
  if (!p || p === os.homedir() || p === '/') throw fail(400, 'Pick a project or repository folder, not your home folder');
  if (p === settingsRepo.all().work_dir) throw fail(400, 'That is your home folder; pick the folder of this project inside it');
  const branch = String(req.body?.branch || '').trim().slice(0, 120);
  placesRepo.add(req.params.id, req.body?.repo ? placeOf(p) : p, branch);
  reassign();
  res.json(placeView(req.params.id));
}));
app.delete('/api/projects/:id/places', wrap(async (req, res) => {
  placesRepo.remove(req.params.id, String(req.body?.path || ''), String(req.body?.branch || ''));
  reassign();
  res.json(placeView(req.params.id));
}));
app.get('/api/projects/:id/memory', wrap(async (req, res) => {
  const p = projectsRepo.get(req.params.id);
  if (!p) throw fail(404, 'Project not found');
  const m = memView(p), h = projectHome(p);
  // main_src: folder = the project's own folder, root = Projects folder + project name (may not exist yet), place = first place
  res.json({ ...m, main_src: h.src, main_exists: !!m.main && fs.existsSync(m.main), work_dir: settingsRepo.all().work_dir || null,
    suggest: m.main ? [] : folderSuggestions(p.id), places: placesRepo.list(p.id).map((x) => x.path) });
}));
/**
 * Create the project folder: only on user request, under Settings → Projects folder, empty (no files are written into it).
 * If the folder already exists nothing is done to it: with use_existing it is just linked to the project.
 */
app.post('/api/projects/:id/folder', wrap(async (req, res) => {
  const p = projectsRepo.get(req.params.id);
  if (!p) throw fail(404, 'Project not found');
  const root = settingsRepo.all().work_dir;
  if (!root) throw fail(400, 'Set your home folder in Settings first');
  const name = String(req.body?.name || '').trim();
  if (!name || name.startsWith('.') || /[/\\]|\.\./.test(name)) throw fail(400, 'Give the folder a simple name, without slashes');
  const dir = path.join(root, name);
  const taken = folderTaken(dir, p.id);
  if (taken) throw fail(409, `That folder is already ${taken.name}'s main folder. Pick another name.`);
  const exists = fs.existsSync(dir);
  if (exists && !req.body?.use_existing) return res.status(409).json({ error: `${dir.replace(os.homedir(), '~')} already exists`, exists: true, path: dir });
  if (!exists) fs.mkdirSync(dir, { recursive: true });
  projectsRepo.update(p.id, { folder: dir });
  reassign();
  res.json({ path: dir, created: !exists });
}));
/** Model chosen for memory tasks (UI default is a light model: Sonnet / a small Codex model); empty means the account default */
const pickedModel = (m) => (m ? String(m).slice(0, 80) : null);
/**
 * "Sync project memory": opens a visible session in the main folder whose first message is the merge request. The model writes the files (the user watches);
 * AI Office only opens the session and records the merge time.
 */
app.post('/api/projects/:id/sync', wrap(async (req, res) => {
  const p = projectsRepo.get(req.params.id);
  if (!p) throw fail(404, 'Project not found');
  const claude = !!req.body?.claude, codex = !!req.body?.codex;
  if (!claude && !codex) throw fail(400, 'Pick Claude, ChatGPT or both');
  const a = accountsRepo.get(req.body?.account_id);
  if (!a || !a.enabled) throw fail(400, 'Pick an enabled account');
  if (claude && a.provider !== 'claude') throw fail(400, "Only Claude can write Claude's memory. Pick a Claude account, or untick Claude.");
  const mem = memView(p);
  if (!mem.main) throw fail(400, 'Give this project a folder first (Edit → Project folder)');
  const cwd = resolveCwd(mem.main);
  const s = sessionsRepo.insert({ id: crypto.randomUUID(), provider: a.provider, account_id: a.id, mode: 'agent', cwd, title: `Sync project memory · ${p.name}`, permission: agentPermission(a.provider), project_id: p.id, model: pickedModel(req.body?.model) });
  projectsRepo.setSynced(p.id, Date.now());
  const l = await ensureLive(s);
  l.send(syncPrompt(p, mem, { claude, codex }));
  broadcastBoard({ type: 'new', id: s.id });
  res.json({ id: s.id });
}));
// General notes sent to every session: each tool's own user file
const GENERAL_NOTES = () => [
  { tool: 'Claude', path: path.join(os.homedir(), '.claude', 'CLAUDE.md') },
  { tool: 'Codex', path: path.join(os.homedir(), '.codex', 'AGENTS.md') },
  { tool: 'Gemini', path: path.join(os.homedir(), '.gemini', 'GEMINI.md') },
];
// Memory summary: general notes and each project's memory (main folder, how many folders have notes, last merge). Read-only.
app.get('/api/memory/overview', wrap(async (req, res) => {
  const general = GENERAL_NOTES().map((g) => { let st = null; try { st = fs.statSync(g.path); } catch { /* none */ } return { ...g, exists: !!st, mtime: st ? Math.round(st.mtimeMs) : null, size: st?.size || 0 }; });
  const projects = projectsRepo.list().map((p) => {
    const m = memView(p);
    return { id: p.id, name: p.name, color: p.color, home: m.main, suggest: m.main ? null : folderSuggestions(p.id).find((x) => x.owned) || null, home_exists: !!m.main && fs.existsSync(m.main),
      folders: m.folders.filter((f) => f.claude.length || f.instr.length).length, files: m.folders.reduce((n, f) => n + f.claude.length + f.instr.length, 0), synced_at: m.synced_at, new_since: m.new_since };
  });
  res.json({ general, projects });
}));
// Memory Graph (see memory-graph.js): one model call when the user presses Build / Refresh; runs as a background task (not cut off when leaving the page).
// The result is stored in settings (memory_graph); Clear deletes it. Input: note files always, conversations only when Shared memory is on.
const graphJob = { running: false, status: '', started: null, error: null };
function graphSources() {
  const home = os.homedir(), projects = projectsRepo.list().filter((p) => !p.archived_at), seen = new Set(), notes = [];
  const read = (f, project, label) => {
    if (!f?.path || seen.has(f.path)) return; seen.add(f.path);
    let text = ''; try { text = fs.readFileSync(f.path, 'utf8').slice(0, 20_000); } catch { return; }
    if (text.trim()) notes.push({ path: f.path, label: label || f.path.replace(home, '~'), text, mtime: f.mtime || null, project });
  };
  for (const g of GENERAL_NOTES()) { let st = null; try { st = fs.statSync(g.path); } catch { /* none */ } if (st) read({ path: g.path, mtime: Math.round(st.mtimeMs) }, null, `${g.path.replace(home, '~')} (shared rules)`); }
  for (const p of projects) for (const f of memView(p).folders) for (const x of [...f.instr, ...f.claude]) read(x, p.name);
  for (const f of unfiled()) for (const x of [...f.instr, ...f.claude]) read(x, null);
  notes.sort((a, b) => (b.mtime || 0) - (a.mtime || 0));
  let convs = [];
  if (memoryOn()) {
    const ctx = rulesContext();
    convs = db.prepare('SELECT id, provider, title, cwd, project_id, office_id, sources, messages, updated_at FROM archive_sessions ORDER BY updated_at DESC LIMIT 200').all()
      .map((r) => ({ id: r.id, office_id: r.office_id, title: r.title, tool: sourceLabel(r).split(', ')[0], cwd: r.cwd, updated_at: r.updated_at, project: projectsRepo.get(projectOfRecord(r, ctx))?.name || null, ...convParts(r.messages) }));
  }
  return graphInput({ notes, convs, projects: projects.map((p) => p.name), redact, home });
}
const storedGraph = () => { try { return JSON.parse(settingsRepo.all().memory_graph || 'null'); } catch { return null; } };
app.get('/api/memory/graph', wrap(async (req, res) => {
  const g = storedGraph();
  const archive = db.prepare('SELECT count(*) n FROM archive_sessions WHERE updated_at > ?').get(g?.built_at || 0).n;
  res.json({ graph: g, shared: memoryOn(), new_since: g && memoryOn() ? archive : 0, job: graphJob });
}));
// Before building: what will be read and the approximate size (no model call)
app.get('/api/memory/graph/estimate', wrap(async (req, res) => { const { counts } = graphSources(); res.json({ ...counts, tokens: Math.round(counts.chars / 3.5) + 2500 }); }));
app.post('/api/memory/graph/build', wrap(async (req, res) => {
  if (graphJob.running) throw fail(409, 'The map is already being built');
  const a = accountsRepo.get(req.body?.account_id);
  if (!a || !a.enabled) throw fail(400, 'Pick an enabled account');
  if (!ASK_PROVIDERS.includes(a.provider)) throw fail(400, 'Memory Graph works with Claude and ChatGPT accounts for now');
  const model = pickedModel(req.body?.model);
  Object.assign(graphJob, { running: true, status: 'Reading your notes and conversations…', started: Date.now(), error: null });
  res.json(graphJob);
  (async () => {
    try {
      const input = graphSources();
      if (!input.counts.notes && !input.counts.conversations) throw new Error('There is nothing to map yet: no notes, and shared memory is off');
      // Model name, not account name (an account named after a company reads as if the company were being asked)
      const who = `${{ claude: 'Claude', openai: 'ChatGPT' }[a.provider] || a.provider}${model ? ` ${model.replace(/^claude-/, '').replace(/^\w/, (c) => c.toUpperCase())}` : ''}`;
      graphJob.status = `Asking ${who} to map ${input.counts.notes} notes${input.counts.conversations ? ` and ${input.counts.conversations} conversations` : ''}…`;
      const r = await askMemory({ account: a, model, prompt: input.prompt, system: GRAPH_SYSTEM });
      graphJob.status = 'Checking the map…';
      const graph = cleanGraph(extractJson(r.text), input.sources, projectsRepo.list().map((p) => p.name));
      settingsRepo.set('memory_graph', JSON.stringify({ ...graph, built_at: Date.now(), account: a.label, provider: a.provider, model: model || null, counts: input.counts, cost: r.cost || 0 }));
      trackFeature('memory_graph', { provider: a.provider });
    } catch (e) { console.error('memory graph:', e.message); graphJob.error = String(e?.message || e); }
    graphJob.running = false; graphJob.status = '';
  })();
}));
app.delete('/api/memory/graph', wrap(async (req, res) => { settingsRepo.set('memory_graph', ''); res.json({ ok: true }); }));
// Artifacts (see artifacts.js): published on claude.ai, local pages saved by Preview, and those in imported claude.ai chats;
// no model. 60 s cache (also for chat artifact content; the preview reads from it).
let artCache = { at: 0, data: null, chat: new Map() };
const AGENT_NAME = { claude: 'Claude Code', openai: 'Codex', gemini: 'Gemini CLI', kimi: 'Kimi Code' };
function artifactsAll() {
  if (artCache.data && Date.now() - artCache.at < 60_000) return artCache.data;
  const ctx = rulesContext(), streams = [];
  // AI Office sessions: from events (tool call + result, matched by id)
  const sids = db.prepare(`SELECT DISTINCT session_id FROM events WHERE kind = 'tool' AND data LIKE '%"name":"Artifact"%'`).all().map((r) => r.session_id);
  for (const sid of sids) {
    const s = sessionsRepo.get(sid); if (!s) continue;
    const steps = db.prepare("SELECT data FROM events WHERE session_id = ? AND kind IN ('tool', 'tool_result') ORDER BY seq").all(sid).map((r) => {
      let d = {}; try { d = JSON.parse(r.data); } catch { /* broken */ }
      return d.kind === 'tool' ? { name: d.name, input: d.input, id: d.id, ts: d.ts } : { text: d.text, toolUseId: d.toolUseId, ts: d.ts };
    });
    streams.push({ session: { kind: 'office', id: s.id, office_id: s.id, title: s.title, tool: s.mode === 'agent' ? AGENT_NAME[s.provider] || s.provider : 'Chat', project: s.project_id || null, updated_at: s.updated_at }, steps });
  }
  // Sessions opened elsewhere: Shared memory's conversation copy (AI Office sessions are counted above)
  for (const r of db.prepare(`SELECT id, provider, title, cwd, project_id, office_id, sources, messages, updated_at FROM archive_sessions WHERE office_id IS NULL AND messages LIKE '%claude.ai/artifact/%' AND messages LIKE '%Artifact\\n%'`).all()) {
    let msgs = []; try { msgs = JSON.parse(r.messages); } catch { continue; }
    const steps = msgs.filter((m) => m.role === 'tool' || m.role === 'result').map((m) => {
      if (m.role === 'result') return { text: m.text, ts: m.ts };
      const i = String(m.text || '').indexOf('\n'); return { name: i > 0 ? m.text.slice(0, i) : m.text, input: i > 0 ? m.text.slice(i + 1) : '', ts: m.ts };
    });
    streams.push({ session: { kind: 'archive', id: r.id, office_id: null, title: r.title, tool: sourceLabel(r).split(', ')[0], project: projectOfRecord(r, ctx), updated_at: r.updated_at }, steps });
  }
  const claude = collectClaudeArtifacts(streams);
  // Local pages: latest version per session + file
  const pages = db.prepare(`SELECT v.id vid, v.session_id sid, v.path, v.content, v.created_at at, x.n, x.first FROM page_versions v
    JOIN (SELECT session_id, path, MAX(created_at) last, MIN(created_at) first, COUNT(*) n FROM page_versions GROUP BY session_id, path) x
    ON x.session_id = v.session_id AND x.path = v.path AND x.last = v.created_at`).all().map((r) => {
    const s = sessionsRepo.get(r.sid);
    return { vid: r.vid, sid: r.sid, path: r.path, at: r.at, first_at: r.first, versions: r.n, title: htmlTitle(r.content),
      session: s ? { kind: 'office', id: s.id, office_id: s.id, title: s.title, tool: s.mode === 'agent' ? AGENT_NAME[s.provider] || s.provider : 'Chat', project: s.project_id || null, updated_at: s.updated_at } : { kind: 'office', id: r.sid, office_id: r.sid, title: 'Session', project: null } };
  });
  // claude.ai chats: the export imported via Memory → Conversations → Add claude.ai chats
  const chatRows = db.prepare(`SELECT id, provider, provider_sid, title, cwd, project_id, office_id, sources, messages, updated_at FROM archive_sessions WHERE sources LIKE '%"key":"claude-export"%' AND (messages LIKE '%"text":"artifacts\\n%' OR messages LIKE '%<antArtifact%')`).all();
  const chats = collectChatArtifacts(chatRows.map((r) => {
    let msgs = []; try { msgs = JSON.parse(r.messages); } catch { /* broken */ }
    const steps = msgs.filter((m) => m.role === 'tool' || m.role === 'assistant').map((m) => {
      if (m.role === 'assistant') return { text: m.text, ts: m.ts };
      const i = String(m.text || '').indexOf('\n'); return { name: i > 0 ? m.text.slice(0, i) : m.text, input: i > 0 ? m.text.slice(i + 1) : '', ts: m.ts };
    });
    return { session: { kind: 'archive', id: r.id, office_id: null, chat: r.provider_sid, title: r.title, tool: 'claude.ai', project: projectOfRecord(r, ctx), updated_at: r.updated_at }, steps };
  }));
  const items = mergeArtifacts(claude, pages, chats).map((a) => ({ ...a, file: a.file ? a.file.replace(os.homedir(), '~') : null }));
  const imported = db.prepare(`SELECT count(*) n FROM archive_sessions WHERE sources LIKE '%"key":"claude-export"%'`).get().n;
  artCache = { at: Date.now(), data: items, imported, chat: new Map(chats.map((c) => [c.key, c])) };
  return items;
}
app.get('/api/artifacts', wrap(async (req, res) => {
  if (req.query.fresh) artCache.at = 0; // the Refresh button bypasses the cache
  const all = artifactsAll(), pid = String(req.query.project || '');
  res.json({ items: pid ? all.filter((a) => a.session?.project === pid) : all, total: all.length, shared: memoryOn(), chats_imported: artCache.imported || 0 });
}));
// latest content of an artifact in a claude.ai chat (for the preview; from the export)
app.get('/api/artifacts/chat', wrap(async (req, res) => {
  const key = String(req.query.key || '');
  let a = artCache.chat.get(key);
  if (!a) { artCache.at = 0; artifactsAll(); a = artCache.chat.get(key); }
  if (!a) throw fail(404, 'This artifact is no longer in your imported chats');
  res.json({ title: a.title, type: a.type, language: a.language, content: a.content, url: a.url });
}));
// Folders with memory that belong to no project (Memory → Not in a project). Read-only.
const unfiled = () => { const ctx = rulesContext(); return unfiledMemory((dir) => !!matchPath(dir, null, ctx)); };
app.get('/api/memory/unfiled', wrap(async (req, res) => res.json(unfiled())));
const generalNotes = () => GENERAL_NOTES().map((g) => { let st = null; try { st = fs.statSync(g.path); } catch { /* none */ } return { ...g, exists: !!st, mtime: st ? Math.round(st.mtimeMs) : null }; });
// Memory → All: every folder grouped by project; General: general rule files + the home folder's memory. Read-only.
app.get('/api/memory/all', wrap(async (req, res) => res.json(allMemory(projectsRepo.list().map((p) => ({ p, mem: memView(p) })), unfiled()))));
app.get('/api/memory/folders', wrap(async (req, res) => res.json(folderMemory(projectsRepo.list().map((p) => ({ p, mem: memView(p) })), unfiled()))));
app.get('/api/memory/general', wrap(async (req, res) => {
  res.json({ general: generalNotes(), home: unfiled().find((f) => f.home) || null, collected_at: Number(settingsRepo.all().general_collected_at) || null });
}));
/**
 * "Collect general rules": opens a visible session in the home folder; the model takes the non-project-specific rules from all folders' memory
 * and writes them to the chosen general files (~/.claude/CLAUDE.md and/or ~/.codex/AGENTS.md). AI Office writes no files.
 */
app.post('/api/memory/collect', wrap(async (req, res) => {
  const claude = !!req.body?.claude, codex = !!req.body?.codex;
  if (!claude && !codex) throw fail(400, 'Pick Claude, ChatGPT or both');
  const a = accountsRepo.get(req.body?.account_id);
  if (!a || !a.enabled) throw fail(400, 'Pick an enabled account');
  const folders = new Map();
  for (const p of projectsRepo.list()) for (const f of memView(p).folders) if (f.claude.length || f.instr.length) folders.set(f.dir, f);
  for (const f of unfiled()) folders.set(f.dir, f);
  const s = sessionsRepo.insert({ id: crypto.randomUUID(), provider: a.provider, account_id: a.id, mode: 'agent', cwd: os.homedir(), title: 'Collect general rules', permission: agentPermission(a.provider), project_id: null, model: pickedModel(req.body?.model) });
  settingsRepo.set('general_collected_at', String(Date.now()));
  const l = await ensureLive(s);
  l.send(collectPrompt([...folders.values()], generalNotes(), { claude, codex }));
  broadcastBoard({ type: 'new', id: s.id });
  res.json({ id: s.id });
}));
// Setup helper (Models & hosts → Set up): ways to connect and what is on this Mac. Read-only.
app.get('/api/setup', wrap(async (req, res) => res.json(detectSetup())));
/**
 * "Set up with Claude / ChatGPT": opens a visible session in the home folder whose first message is the setup request. The model runs the commands
 * (normal approval at each step); AI Office installs nothing.
 */
app.post('/api/setup/:provider/session', wrap(async (req, res) => {
  const info = detectSetup();
  if (!info.providers[req.params.provider]) throw fail(404, 'Unknown model');
  const a = accountsRepo.get(req.body?.account_id);
  if (!a || !a.enabled || !['claude', 'openai'].includes(a.provider)) throw fail(400, 'Pick an enabled Claude or ChatGPT account');
  const s = sessionsRepo.insert({ id: crypto.randomUUID(), provider: a.provider, account_id: a.id, mode: 'agent', cwd: os.homedir(), title: `Set up ${info.providers[req.params.provider].name}`, permission: agentPermission(a.provider), project_id: null, model: pickedModel(req.body?.model) });
  const l = await ensureLive(s);
  l.send(setupPrompt(req.params.provider, info));
  broadcastBoard({ type: 'new', id: s.id });
  res.json({ id: s.id });
}));
/** Files Ask memory will read: one project, General (general rule files + the home folder's memory) or All (everything, each file once) */
function askScope(scope) {
  const fromFolder = (f) => [...f.claude, ...f.instr];
  const general = () => { const h = unfiled().find((f) => f.home); return [...generalNotes().filter((g) => g.exists), ...(h ? fromFolder(h) : [])]; };
  let name, files;
  if (scope === 'general') { name = 'General (rules for all work)'; files = general(); }
  else if (scope === 'all') {
    name = 'All memory';
    files = [...general(), ...projectsRepo.list().flatMap((p) => memView(p).folders.flatMap(fromFolder)), ...unfiled().flatMap(fromFolder)];
  } else {
    const p = projectsRepo.get(scope);
    if (!p) throw fail(404, 'Project not found');
    name = `the project "${p.name}"`; files = memView(p).folders.flatMap(fromFolder);
  }
  const seen = new Set();
  return { name, files: files.filter((f) => f?.path && !seen.has(f.path) && seen.add(f.path)) };
}
/**
 * "Ask memory": a question to memory; no session is opened, no file is written. The answer streams as one JSON per line:
 * {t:'start', mode, files} · {t:'status', text} · {t:'sources', items} · {t:'delta', text} · {t:'done', cost} · {t:'error', error}.
 * mode 'notes': Shared memory off, all notes in scope go to the model. mode 'shared': on (conversations are copied), search first (see askShared).
 * If the client closes the connection the model call is aborted.
 */
app.post('/api/memory/ask', wrap(async (req, res) => {
  const question = String(req.body?.question || '').trim().slice(0, 4000);
  if (!question) throw fail(400, 'Write a question');
  const a = accountsRepo.get(req.body?.account_id);
  if (!a || !a.enabled) throw fail(400, 'Pick an enabled account');
  if (!ASK_PROVIDERS.includes(a.provider)) throw fail(400, 'Ask memory works with Claude and ChatGPT accounts for now');
  const scope = String(req.body?.scope || 'all');
  const { name, files } = askScope(scope);
  const notes = notesText(files);
  const shared = memoryOn();
  if (!shared && !notes.count) throw fail(400, 'No notes here yet');
  res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  const out = (o) => { if (!res.writableEnded) res.write(`${JSON.stringify(o)}\n`); };
  const ac = new AbortController();
  res.on('close', () => { if (!res.writableFinished) ac.abort(); });
  out({ t: 'start', mode: shared ? 'shared' : 'notes', files: notes.count });
  try {
    const model = pickedModel(req.body?.model);
    const asked = shared ? await askShared({ a, model, scope, name, notes, question, out, signal: ac.signal }) : { prompt: askPrompt(name, notes.text, question), cost: 0 };
    const r = await askMemory({ account: a, model, prompt: asked.prompt, system: shared ? SHARED_SYSTEM : undefined, onDelta: (text) => out({ t: 'delta', text }), signal: ac.signal });
    out({ t: 'done', cost: r.cost + asked.cost });
    trackFeature('ask_memory', { provider: a.provider });
  } catch (e) {
    if (!ac.signal.aborted) { console.error(e); out({ t: 'error', error: String(e?.message || e) }); }
  }
  res.end();
}));
/**
 * Shared memory path: search terms from the question (small call), then the same search as the MCP search_memory (notes + conversations),
 * reading around the hits in conversations. If the scope is small (one project / General) its notes are included in full. Sources go to the client separately.
 */
const ASK_FULL_NOTES = 60_000, ASK_CONV_CHARS = 4000;
async function askShared({ a, model, scope, name, notes, question, out, signal }) {
  out({ t: 'status', text: 'Picking search words…' });
  const kw = await askMemory({ account: a, model, prompt: question, system: KEYWORDS_SYSTEM, signal });
  const searches = parseSearches(kw.text, question);
  out({ t: 'status', text: `Searching notes and past conversations: ${searches.join(' · ')}` });
  await Promise.race([quickSync(), new Promise((r) => setTimeout(r, 1500))]); // include new conversations too (waits at most 1.5 s)
  const pid = projectsRepo.get(scope) ? scope : null;
  const noteHits = new Map(), convHits = new Map();
  for (const q of searches) {
    for (const n of searchNotes({ query: q, files: memDeps.noteFiles(pid) })) { const k = `${n.path}:${n.line}`; if (!noteHits.has(k)) noteHits.set(k, n); }
    for (const c of searchConversations({ query: q, project: pid })) if (!convHits.has(c.id)) convHits.set(c.id, c);
  }
  const noteList = [...noteHits.values()].slice(0, 8);
  const convList = [...convHits.values()].slice(0, 6).map((c) => ({ ...c, text: '' }));
  for (const c of convList) { // context around the hit (same as read_session; secrets masked)
    const t = await callTool('read_session', { id: c.id, ...(c.msg ? { around: c.msg } : {}), count: 6 }, memDeps, { client: 'Ask memory' });
    c.text = t.length > ASK_CONV_CHARS ? `${t.slice(0, ASK_CONV_CHARS)}…` : t;
  }
  out({ t: 'sources', items: [
    ...noteList.map((n) => ({ kind: 'note', path: n.path, line: n.line, project: n.project || null, mtime: n.mtime })),
    ...convList.map((c) => ({ kind: 'conv', id: c.id, msg: c.msg, office_id: c.office_id, title: c.title, tool: c.tool, project: c.project, updated_at: c.updated_at })),
  ] });
  const full = scope !== 'all' && notes.text.length <= ASK_FULL_NOTES ? notes.text : '';
  const prompt = sharedPrompt({ scopeName: name, notes: full, notesFiles: noteList, convs: convList, searches, question });
  return { prompt, cost: kw.cost || 0 };
}
// Read a memory/note file: general notes, instruction files in project places or project memory files (arbitrary paths cannot be read)
/** Is the file readable/editable: general rule files, instruction files in project places, memory files of projects or of folders without a project */
function knownFile(file) {
  if (!file) return false;
  if (GENERAL_NOTES().some((g) => g.path === file)) return true;
  for (const p of projectsRepo.list()) {
    if (placeView(p.id).places.some((x) => x.health?.files.some((f) => f.path === file))) return true;
    if (isMemoryFile(file, memView(p).folders)) return true;
  }
  return isMemoryFile(file, unfiled()) || isSkillFile(file); // skill files too (Edit on the Skills page)
}
const mtimeOf = (f) => { try { return Math.round(fs.statSync(f).mtimeMs); } catch { return null; } };
app.get('/api/places/file', wrap(async (req, res) => {
  const file = String(req.query.path || '');
  if (!knownFile(file) || !fs.existsSync(file)) throw fail(404, 'File not found');
  res.json({ path: file, name: path.basename(file), content: fs.readFileSync(file, 'utf8').slice(0, 300_000), mtime: mtimeOf(file) });
}));
/**
 * Save a memory/note file: only when the user presses Save, only listed files (a missing general rule file is created).
 * If it changed on disk since it was opened, nothing is written (409). The previous version is backed up to AI Office's own folder; Undo restores it.
 */
const FILE_BACKUPS = path.join(DATA_DIR, 'backups', 'files');
app.put('/api/places/file', wrap(async (req, res) => {
  const file = String(req.body?.path || '');
  if (!knownFile(file)) throw fail(404, 'This file cannot be edited here');
  const content = String(req.body?.content ?? '');
  if (content.length > 300_000) throw fail(400, 'The file is too long (300,000 characters at most)');
  const cur = mtimeOf(file);
  if (cur !== null && cur !== (req.body?.mtime ?? null)) throw fail(409, 'This file changed since you opened it (maybe a session updated it). Open it again, then edit.');
  res.json(writeBacked(file, content));
}));
// ---------- Memory search (MCP): Claude Code / Codex sessions search past conversations and notes from any folder ----------
// Read-only, no model calls. Tools connect to POST /mcp; only from this Mac (requests via Tailscale are rejected).
const PKG_VERSION = (() => { try { return JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')).version; } catch { return '0'; } })();
let noteFilesCache = { at: 0, all: null };
/** Note files to search (labelled by project; each file once): project folders, general rules, folders without a project */
function memoryNoteFiles(pid) {
  if (pid) { const p = projectsRepo.get(pid); return p ? askScope(pid).files.map((f) => ({ path: f.path, project: p.name })) : []; }
  if (noteFilesCache.all && Date.now() - noteFilesCache.at < 60_000) return noteFilesCache.all;
  const seen = new Set(), out = [];
  const add = (files, project) => { for (const f of files) if (f?.path && !seen.has(f.path)) { seen.add(f.path); out.push({ path: f.path, project }); } };
  for (const p of projectsRepo.list()) add(memView(p).folders.flatMap((f) => [...f.claude, ...f.instr]), p.name);
  add(askScope('general').files, 'General');
  add(askScope('all').files, null);
  noteFilesCache = { at: Date.now(), all: out };
  return out;
}
const memDeps = {
  version: PKG_VERSION,
  noteFiles: memoryNoteFiles,
  projects: () => projectsRepo.list().map((p) => ({ id: p.id, name: p.name, folder: memView(p).main })),
};
app.get('/api/memory/find', wrap(async (req, res) => { trackFeature('memory_search'); res.json(await findMemory(req.query.q, memDeps)); }));
// Shared memory → Search conversations: the same conversation search sessions use (no model). If Shared memory is on, new conversations are copied first (at most 1 s).
app.get('/api/memory/conversations', wrap(async (req, res) => {
  const total = db.prepare('SELECT count(*) n FROM archive_sessions').get().n;
  const q = String(req.query.q || '').trim().slice(0, 300);
  if (!q) return res.json({ items: [], total });
  if (memoryOn()) await Promise.race([quickSync(), new Promise((r) => setTimeout(r, 1000))]);
  trackFeature('memory_search');
  res.json({ items: searchConversations({ query: q, limit: 30 }), total });
}));
// Claude Code and Codex connect here directly (HTTP MCP, no process spawned). No key: the conditions are in mcpGuard (this Mac only, correct Host, no Origin, JSON).
// Single JSON response (no streaming); 405 for the GET stream the client tries to open and for DELETE.
app.post('/mcp', async (req, res) => {
  const bad = mcpGuard({ remote: req.socket?.remoteAddress, host: req.headers.host, origin: req.headers.origin, contentType: req.headers['content-type'] }, PORT);
  if (bad) return res.status(bad[0]).json({ error: bad[1] });
  if (!(await sameLocalUser(req, true))) return res.status(403).json({ error: 'Memory search answers only to programs of the user running AI Office' });
  const ctx = { client: clientOf(req.headers['user-agent']) };
  for (const m of [].concat(req.body || [])) if (m?.method === 'tools/call') trackFeature('memory_tool', { tool: m.params?.name });
  try {
    const body = req.body;
    if (Array.isArray(body)) {
      const out = (await Promise.all(body.map((m) => handleRpc(m, memDeps, ctx)))).filter(Boolean);
      return out.length ? res.json(out) : res.status(202).end();
    }
    const r = await handleRpc(body, memDeps, ctx);
    if (!r) return res.status(202).end();
    res.json(r);
  } catch (e) { console.error('mcp:', e); res.status(500).json({ error: String(e?.message || e) }); }
});
app.all('/mcp', (req, res) => res.set('Allow', 'POST').status(405).end());
const memConn = () => ({ port: PORT });
app.get('/api/memory/search-state', wrap(async (req, res) => {
  const a = db.prepare('SELECT count(*) n, max(indexed_at) at FROM archive_sessions').get();
  res.json({ ...memoryConnectionState(memConn()), stats: mcpStats(7), archive: { sessions: a.n, synced_at: Number(settingsRepo.all().archive_synced) || a.at || null } });
}));
// Connect / disconnect: only when the user presses it; via Claude Code's and Codex's own `mcp add/remove` commands, settings files backed up
app.post('/api/memory/search-connect', wrap(async (req, res) => {
  const on = !!req.body?.on;
  const results = await setMemoryConnection(on, { ...memConn(), write: writeBacked, allow: !!req.body?.allow, remind: !!req.body?.remind });
  if (on) quickSync().catch(() => {});
  res.json({ results, ...memoryConnectionState(memConn()) });
}));
// Two optional settings (can change while connected): Claude searches without asking (settings.json) · reminder for sessions (general rule files)
app.post('/api/memory/search-options', wrap(async (req, res) => {
  const b = req.body || {};
  setMemoryOptions({ allow: 'allow' in b ? !!b.allow : undefined, remind: 'remind' in b ? !!b.remind : undefined }, writeBacked);
  res.json(memoryConnectionState(memConn()));
}));
// Test from the UI: the same answer a session would see (logged as "AI Office")
app.post('/api/memory/search-try', wrap(async (req, res) => {
  const query = String(req.body?.query || '').trim();
  if (!query) throw fail(400, 'Write a few keywords');
  res.json({ text: await callTool('search_memory', { query }, memDeps, { client: 'AI Office (try)' }) });
}));

/** Write the file and back up its previous version to AI Office's folder (Undo: /api/places/file/undo). A missing file is created. */
function writeBacked(file, content) {
  const cur = mtimeOf(file);
  let backup = null;
  if (cur !== null) {
    fs.mkdirSync(FILE_BACKUPS, { recursive: true, mode: 0o700 });
    backup = `${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}.md`;
    fs.writeFileSync(path.join(FILE_BACKUPS, backup), fs.readFileSync(file), { mode: 0o600 });
  } else fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content.endsWith('\n') || !content ? content : `${content}\n`);
  return { path: file, mtime: mtimeOf(file), backup, created: cur === null };
}
const readSafe = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };

// Later: "## Later" sections in project note files (only the project's own folders; not the home folder or shared parent folders).
// The real list lives in the file; adding/removing only on user request, backed up (Undo).
const laterFiles = (p) => memView(p).folders.filter((f) => !f.shared).flatMap((f) => f.instr.map((x) => x.path));
app.get('/api/later', wrap(async (req, res) => {
  const items = [], seen = new Set();
  for (const p of projectsRepo.list()) {
    for (const file of laterFiles(p)) {
      if (seen.has(file)) continue;
      seen.add(file);
      parseLater(readSafe(file)).forEach((text) => items.push({ project_id: p.id, file, text }));
    }
  }
  res.json({ items, rule_text: LATER_RULE, rule: GENERAL_NOTES().map((g) => { const t = readSafe(g.path); return { tool: g.tool, path: g.path, on: hasRule(t), current: ruleCurrent(t) }; }) });
}));
// Manual add: to CLAUDE.md in the project's main folder (else AGENTS.md; if neither exists CLAUDE.md is created)
app.post('/api/later', wrap(async (req, res) => {
  const p = projectsRepo.get(req.body?.project_id);
  if (!p) throw fail(404, 'Project not found');
  const text = String(req.body?.text || '').replace(/\s+/g, ' ').trim().slice(0, 300);
  if (!text) throw fail(400, 'Write what is left for later');
  const main = projectHome(p).path;
  if (!main || !fs.existsSync(main)) throw fail(400, 'Give this project a folder first');
  const file = ['CLAUDE.md', 'AGENTS.md'].map((n) => path.join(main, n)).find((f) => fs.existsSync(f)) || path.join(main, 'CLAUDE.md');
  res.json(writeBacked(file, addLater(readSafe(file), text)));
}));
app.post('/api/later/remove', wrap(async (req, res) => {
  const p = projectsRepo.get(req.body?.project_id);
  const file = String(req.body?.file || '');
  if (!p || !laterFiles(p).includes(file)) throw fail(404, 'File not found');
  const next = removeLater(readSafe(file), String(req.body?.text || ''));
  if (next === null) throw fail(409, 'This item is not in the file anymore');
  res.json(writeBacked(file, next));
}));
// To-do: the user's own simple tasks (manual only; stored in the database, never written to files)
// Scheduled tasks (War Room → Scheduled; see schedules.js)
scheduleRoutes(app, { wrap, fail, createSession: (...a) => createSession(...a) });

app.get('/api/todos', (req, res) => res.json({ items: todosRepo.list(), done_days: DONE_DAYS }));
app.post('/api/todos', wrap(async (req, res) => {
  const row = req.body?.restore ? todosRepo.restore(req.body.restore) : todosRepo.add(req.body?.text, req.body?.important, req.body?.project_id);
  if (!row) throw fail(400, req.body?.restore ? 'Could not bring it back' : 'Write something to do');
  if (!req.body?.restore) trackFeature('todo_created');
  res.json(row);
}));
app.patch('/api/todos/:id', wrap(async (req, res) => {
  if (!todosRepo.get(req.params.id)) throw fail(404, 'Not found');
  const row = todosRepo.update(req.params.id, { text: req.body?.text, done: req.body?.done, important: req.body?.important, project_id: req.body?.project_id });
  if (!row) throw fail(400, 'Write something to do');
  res.json(row);
}));
app.delete('/api/todos/:id', wrap(async (req, res) => {
  const row = todosRepo.remove(req.params.id);
  if (!row) throw fail(404, 'Not found');
  res.json(row);
}));
// Unpushed work: repos of project main folders and of folders with sessions in the last 14 days; uncommitted files / commits not on the remote.
// Read-only; the result is kept for a minute (War Room redraws often). Home folder and temp folders are skipped.
let gitCache = { at: 0, data: null, busy: null };
async function scanGit() {
  const home = os.homedir();
  const skipDir = (d) => !d || d === home || isTempDir(d) || !fs.existsSync(d);
  const since = Date.now() - 14 * 864e5, rootOf = new Map(), byProject = {};
  for (const p of projectsRepo.list()) {
    const dirs = [projectHome(p).path, ...db.prepare("SELECT DISTINCT cwd FROM sessions WHERE project_id = ? AND mode = 'agent' AND cwd IS NOT NULL AND updated_at > ?").all(p.id, since).map((r) => r.cwd)];
    for (const d of new Set(dirs.filter((x) => !skipDir(x)))) {
      if (!rootOf.has(d)) rootOf.set(d, await repoRoot(d));
      const r = rootOf.get(d);
      if (r && r !== home) (byProject[p.id] ||= new Set()).add(r);
    }
  }
  const states = new Map();
  await Promise.all([...new Set(Object.values(byProject).flatMap((x) => [...x]))].map(async (r) => states.set(r, await repoState(r))));
  return Object.fromEntries(Object.entries(byProject).map(([pid, roots]) => [pid, [...roots].map((r) => states.get(r)).filter(hasWork)]).filter(([, l]) => l.length));
}
app.get('/api/git-state', wrap(async (req, res) => {
  if (!gitCache.data || Date.now() - gitCache.at > 60_000) {
    gitCache.busy ||= scanGit().then((d) => { gitCache = { at: Date.now(), data: d, busy: null }; return d; }).finally(() => { gitCache.busy = null; });
    await gitCache.busy;
  }
  // Warnings the user dismissed: hidden while the repo is in the same state (sig); shown again when files or commits change
  const hidden = gitDismissed();
  res.json(Object.fromEntries(Object.entries(gitCache.data).map(([pid, l]) => [pid, l.filter((r) => hidden[r.root] !== r.sig)]).filter(([, l]) => l.length)));
}));
const gitDismissed = () => { try { return JSON.parse(settingsRepo.all().git_dismissed || '{}'); } catch { return {}; } };
app.post('/api/git-state/dismiss', wrap(async (req, res) => {
  const root = String(req.body?.root || ''), sig = req.body?.sig ? String(req.body.sig).slice(0, 40) : null;
  if (!path.isAbsolute(root)) throw fail(400, 'Pick a repository');
  const d = gitDismissed();
  if (sig) d[root] = sig; else delete d[root];
  settingsRepo.set('git_dismissed', Object.keys(d).length ? JSON.stringify(d) : null);
  res.json({ ok: true });
}));
// "Turn on/off": adds the single block to the general rule files or removes only that block (for the selected tools)
app.post('/api/later/rule', wrap(async (req, res) => {
  const tools = Array.isArray(req.body?.tools) ? req.body.tools : [];
  const changed = [];
  for (const g of GENERAL_NOTES().filter((x) => tools.includes(x.tool))) {
    const cur = readSafe(g.path), next = req.body?.on ? addRule(cur) : removeRule(cur);
    if (next !== cur) changed.push(writeBacked(g.path, next));
  }
  res.json({ changed });
}));
/** Undo the last save: restore the backup (delete it if the file was newly created). If the file changed again after the save, leave it. */
app.post('/api/places/file/undo', wrap(async (req, res) => {
  const file = String(req.body?.path || '');
  if (!knownFile(file)) throw fail(404, 'File not found');
  if (mtimeOf(file) !== (req.body?.mtime ?? null)) throw fail(409, 'The file changed again after your save; nothing was undone.');
  const backup = req.body?.backup ? String(req.body.backup) : null;
  if (backup) {
    if (!/^[\w-]+\.md$/.test(backup) || !fs.existsSync(path.join(FILE_BACKUPS, backup))) throw fail(404, 'Backup not found');
    fs.writeFileSync(file, fs.readFileSync(path.join(FILE_BACKUPS, backup)));
  } else fs.rmSync(file, { force: true });
  res.json({ path: file, mtime: mtimeOf(file) });
}));
// "Place without a project" suggestion: don't ask again
app.post('/api/places/dismiss', wrap(async (req, res) => { dismissPlace(expandPath(req.body?.path, 'Folder')); res.json({ ok: true }); }));

// Skills: the tools' own skill folders (Claude Code, Codex, Gemini CLI, Kimi Code) (server/skills.js; read-only, writes only when the user presses)
registerSkillRoutes(app, { wrap, fail,
  dirs: () => { const accts = accountsRepo.list(), of = (prov, defs) => [...new Set([...defs, ...accts.filter((a) => a.provider === prov && a.config_dir).map((a) => a.config_dir)])].filter((d) => fs.existsSync(d));
    return { claude: of('claude', [path.join(os.homedir(), '.claude'), path.join(os.homedir(), '.claude-api')]), codex: of('openai', [process.env.CODEX_HOME || path.join(os.homedir(), '.codex')]),
      gemini: of('gemini', [path.join(os.homedir(), '.gemini')]), kimi: of('kimi', [process.env.KIMI_CODE_HOME || path.join(os.homedir(), '.kimi-code')]) }; },
  projects: () => projectsRepo.list().filter((p) => !p.archived_at).map((p) => ({ id: p.id, name: p.name, folders: [...new Set([projectHome(p).path, ...placesRepo.list(p.id).map((x) => x.path)].filter(Boolean))] })) });

// Sessions
app.patch('/api/sessions/:id', wrap(async (req, res) => {
  const s = sessionsRepo.get(req.params.id);
  if (!s) throw fail(404, 'Session not found');
  const patch = {};
  if ('pinned' in req.body) patch.pinned = req.body.pinned ? 1 : 0;
  if ('archived' in req.body) { patch.archived = req.body.archived ? 1 : 0; if (patch.archived) patch.pinned = 0; }
  let suggest = null;
  if ('project_id' in req.body) {
    const pid = req.body.project_id || null;
    if (pid && !projectsRepo.get(pid)) throw fail(400, 'Unknown project');
    // Manual assignment: rules never change this session's project again. If the session's place is not linked to the project, a rule is suggested.
    patch.project_id = pid;
    patch.project_auto = pid ? 0 : -1; // -1: deliberately left without a project

    suggest = ruleSuggestion(s, pid);
  }
  sessionsRepo.setFlags(s.id, patch);
  // If the session's folder belongs to no project, it is added to the project: later sessions opened in that folder (from any app) land here too
  let placed = null;
  if (suggest && canAutoPlace(suggest.path, patch.project_id)) { placesRepo.add(patch.project_id, suggest.path); reassign(); placed = suggest.path; suggest = null; }
  broadcastBoard({ type: 'session', id: s.id, status: s.status });
  res.json({ ...publicSession(sessionsRepo.get(s.id)), ...(suggest ? { suggest } : {}), ...(placed ? { placed } : {}) });
}));

app.get('/api/sessions', wrap(async (req, res) => {
  if (req.query.project) return res.json(sessionsRepo.byProject(String(req.query.project)).map(publicSession));
  const q = String(req.query.q || '').trim();
  if (!q) return res.json(sessionsRepo.list(500).map(publicSession));
  const hits = search.query(q);
  const seen = new Map();
  for (const h of hits) if (!seen.has(h.session_id)) seen.set(h.session_id, h);
  const out = [];
  for (const [id, h] of seen) {
    const s = sessionsRepo.get(id);
    if (s) out.push({ ...publicSession(s), match: { kind: h.kind, snippet: h.snip } });
    if (out.length >= 60) break;
  }
  res.json(out);
}));

app.get('/api/claude-code-sessions', wrap(async (req, res) => {
  const accs = accountsRepo.list().filter((a) => a.provider === 'claude' && a.auth === 'subscription');
  const out = [];
  for (const a of accs) {
    for (const s of await listClaudeCodeSessions(a, 150)) {
      if (!sessionsRepo.byProviderSid('claude', s.provider_sid)) out.push({ ...s, account_id: a.id });
    }
  }
  out.sort((x, y) => y.updated_at - x.updated_at);
  res.json(out.slice(0, 200));
}));

app.post('/api/sessions/import', wrap(async (req, res) => {
  const { account_id, provider_sid, title, cwd, updated_at } = req.body || {};
  const a = accountsRepo.get(account_id);
  if (!a || a.provider !== 'claude') throw fail(400, 'Unknown Claude account');
  const existing = sessionsRepo.byProviderSid('claude', provider_sid);
  if (existing) return res.json({ id: existing.id });
  const id = crypto.randomUUID();
  sessionsRepo.insert({ id, provider: 'claude', account_id: a.id, mode: 'agent', provider_sid, cwd: cwd || os.homedir(), title: title || 'Imported session', status: 'closed', permission: 'default', origin: 'imported', created_at: updated_at, updated_at });
  let seq = 0;
  for (const ev of await importClaudeHistory(a, provider_sid)) eventsRepo.add(id, { seq: ++seq, ts: updated_at || Date.now(), ...ev });
  const lastText = eventsRepo.list(id).reverse().find((e) => e.kind === 'text' && !isNoiseText(e.text));
  if (lastText) sessionsRepo.update(id, { last: previewText(lastText.text) }, { touch: false });
  res.json({ id });
}));

app.get('/api/sessions/:id', wrap(async (req, res) => {
  let s = sessionsRepo.get(req.params.id);
  if (!s) throw fail(404, 'Session not found');
  // Find what was written outside the app (Terminal, VS Code, desktop) in the provider's history file
  if (!live.get(s.id) && s.provider_sid) { if (await discoverExternal(s).catch(() => 0)) s = sessionsRepo.get(s.id); }
  const l = live.get(s.id);
  const events = mergedEvents(s.id, eventsRepo.list(s.id));
  res.json({ session: publicSession(s), events: events.length > 2000 ? events.slice(-2000) : events, truncated: Math.max(0, events.length - 2000), seq: l ? l.seq : (events.at(-1)?.seq || 0) });
}));

app.post('/api/sessions', wrap(async (req, res) => res.json(await createSession(req.body || {}))));
/**
 * Opens a new session and sends the first message: the UI, scheduled tasks and Compare use the same path.
 * after(s): after the session is saved, before the message (Compare links it to the group); quiet: the caller refreshes the board;
 * schedule_id: opened from a task (⏱ in War Room).
 */
async function createSession(body, { after = null, quiet = false, schedule_id = null } = {}) {
  const { account_id, mode = 'chat', cwd, permission, text, project_id, model, title } = body;
  const msg = String(text || '').trim();
  const atts = takeUploads(body.attachments);
  if (!msg && !atts.length) throw fail(400, 'Write a first message');
  const a = accountsRepo.get(account_id);
  if (!a || !a.enabled) throw fail(400, 'Pick an enabled account');
  if (!['chat', 'agent'].includes(mode)) throw fail(400, 'Unknown mode');
  const perm = mode === 'agent' ? agentPermission(a.provider, permission) : null;
  const pid = project_id && projectsRepo.get(project_id) ? project_id : null;
  const s = sessionsRepo.insert({ id: crypto.randomUUID(), provider: a.provider, account_id: a.id, mode, cwd: mode === 'agent' ? resolveCwd(cwd) : null, title: String(title || '').replace(/\s+/g, ' ').trim().slice(0, 120) || titleFrom(msg || atts.map((x) => x.name).join(', ')), permission: perm, project_id: pid, model: model ? String(model).slice(0, 80) : null });
  if (schedule_id) sessionsRepo.update(s.id, { schedule_id }, { touch: false });
  if (after) after(s);
  const l = await ensureLive(s);
  const seq = l.send(msg, atts);
  if (!quiet) broadcastBoard({ type: 'new', id: s.id });
  trackSession({ provider: a.provider, mode, model, via: schedule_id ? 'schedule' : after ? 'compare' : 'manual' });
  return { id: s.id, seq };
}
mountCompare(app, { wrap, fail, createSession, publicSession, ensureLive, takeUploads, live, broadcastBoard, accountsRepo, titleFrom });

app.post('/api/sessions/:id/messages', wrap(async (req, res) => {
  const s = sessionsRepo.get(req.params.id);
  if (!s) throw fail(404, 'Session not found');
  const msg = String(req.body?.text || '').trim();
  const atts = takeUploads(req.body?.attachments);
  if (!msg && !atts.length) throw fail(400, 'Empty message');
  res.json({ seq: await sendToSession(s, msg, atts) });
}));
/** Normal message path (the message box and the queue send from the same place) */
async function sendToSession(s, msg, atts = []) {
  // The app takes over: also record the latest messages written outside (the context is already with the provider)
  if (!live.get(s.id) && s.provider_sid) await discoverExternal(s).catch(() => 0);
  const l = await ensureLive(s);
  return l.send(msg, atts);
}
// Message queue (server/queue.js): messages written while the agent runs are sent in order when the turn ends
queueRoutes(app, { wrap, fail, takeUploads, send: (id, msg, atts) => sendToSession(sessionsRepo.get(id), msg, atts) });

// Continue the same session with another account (within the same provider)
app.post('/api/sessions/:id/account', wrap(async (req, res) => {
  const s = sessionsRepo.get(req.params.id);
  const to = accountsRepo.get(req.body?.account_id);
  if (!s || !to) throw fail(404, 'Session or account not found');
  if (to.provider !== s.provider) throw fail(400, 'Use “Move context” to continue with a different model');
  const from = accountsRepo.get(s.account_id);
  live.get(s.id)?.close();
  if (s.provider === 'claude' && s.provider_sid && (from.config_dir || null) !== (to.config_dir || null)) copyClaudeTranscript(from, to, s);
  const ownDir = s.provider === 'openai' || s.provider === 'kimi';
  if (ownDir && (from.config_dir || null) !== (to.config_dir || null)) {
    // Codex threads and Kimi sessions live in the account folder: new thread on the new account, carry context over with a handoff note
    sessionsRepo.update(s.id, { provider_sid: null });
  }
  sessionsRepo.update(s.id, { account_id: to.id, status: 'closed' });
  const seq = eventsRepo.nextSeq(s.id);
  eventsRepo.add(s.id, { seq, ts: Date.now(), kind: 'info', text: `Switched to ${to.label}. Next messages use this account.` });
  if (ownDir && (from.config_dir || null) !== (to.config_dir || null)) {
    const l = await ensureLive(sessionsRepo.get(s.id));
    l.send(handoffBrief(s));
  }
  res.json({ ok: true });
}));

// Move the context to another model/account: new session whose first message is the handoff note.
// New version (default): the old session is linked to the new version (moved_to); lists show the latest version.
// Copy (`copy: true`): the old session stays as is and keeps working; the new session is separate and not part of the version chain.
app.post('/api/sessions/:id/handoff', wrap(async (req, res) => {
  const s = sessionsRepo.get(req.params.id);
  const to = accountsRepo.get(req.body?.account_id);
  if (!s || !to) throw fail(404, 'Session or account not found');
  const mode = req.body.mode || s.mode;
  const copy = !!req.body.copy;
  // An old version already continued in a newer one; going on from here would make two next versions (copy it to branch off)
  if (!copy && s.moved_to && sessionsRepo.get(s.moved_to)) throw fail(400, 'This session already continued in a newer version. Open that one, or copy this one to branch off.');
  // If the old session is running, stop it: two sessions should not do the same work; the unfinished request moves to the new session in the handoff note
  const old = live.get(s.id), busy = !copy && ['running', 'waiting'].includes(old?.status);
  if (!copy) queueStopped(s.id, 'moved');
  if (busy) await old.interrupt().catch(() => {});
  // Same model (moving to a new session when it grows large): keep the model and permission mode
  const same = to.provider === s.provider && mode === s.mode;
  const perm = same ? s.permission : mode === 'agent' ? agentPermission(to.provider) : null;
  const ns = sessionsRepo.insert({ id: crypto.randomUUID(), provider: to.provider, account_id: to.id, mode, cwd: mode === 'agent' ? (s.cwd || resolveCwd(req.body.cwd)) : null, title: String(req.body.title || '').trim().slice(0, 200) || (copy ? `${s.title} (copy)` : s.title), permission: perm, project_id: s.project_id, model: same ? s.model : null });
  sessionsRepo.link(ns.id, s, copy ? 'copy' : 'version');
  const seq0 = eventsRepo.nextSeq(ns.id);
  const from = `${accountsRepo.get(s.account_id)?.label || 'another account'} (${PROVIDERS[s.provider].name})`;
  const intro = copy ? (same ? 'Copied from another session: it starts with a handover note; the original goes on separately.' : `Copied from a session on ${from}; the original goes on separately.`)
    : same ? 'Continued from a longer session: this one starts with a handover note instead of the full history.' : `Taken over from ${from}.`;
  eventsRepo.add(ns.id, { seq: seq0, ts: Date.now(), kind: 'info', text: intro, from: s.id, ...(copy ? { copied: true } : {}) });
  if (!copy) {
    // "Continued in" note on the old session; if live, from its own stream so sequence numbers don't clash
    const moved = { kind: 'info', text: 'Continued in a new session.', next: ns.id };
    sessionsRepo.setFlags(s.id, { moved_to: ns.id });
    if (live.get(s.id)) live.get(s.id).emit(moved); else eventsRepo.add(s.id, { seq: eventsRepo.nextSeq(s.id), ts: Date.now(), ...moved });
  }
  const l = await ensureLive(ns);
  // Optional: folder notes the new model cannot see (Claude → other: Claude's memory; other → Claude: AGENTS.md)
  let carry = null;
  if (req.body.carry && mode === 'agent') {
    const c = carryFor(s);
    if (s.provider === 'claude' && to.provider !== 'claude' && c.claude) carry = { title: `What Claude learned in this folder (its memory, ${c.claude.files.length} ${c.claude.files.length === 1 ? 'file' : 'files'})`, text: c.claude.text };
    if (s.provider !== 'claude' && to.provider === 'claude' && c.agents) carry = { title: "This folder's AGENTS.md (notes Codex reads; Claude does not read them on its own here)", text: c.agents.text };
  }
  l.send(handoffBrief(s, { history: req.body.history !== false, busy, carry, copy, before: Number(req.body.before) || null }));
  broadcastBoard({ type: 'new', id: ns.id });
  res.json({ id: ns.id });
}));

// Versions and copies of a session (the whole family, oldest first) for the version tree on the session page
app.get('/api/sessions/:id/family', wrap(async (req, res) => {
  if (!sessionsRepo.get(req.params.id)) throw fail(404, 'Session not found');
  res.json(sessionsRepo.family(req.params.id).map((x) => {
    const l = live.get(x.id);
    return { id: x.id, title: x.title, provider: x.provider, account_id: x.account_id, project_id: x.project_id, status: x.status, live: l ? l.status : null,
      archived: x.archived, created_at: x.created_at, updated_at: x.updated_at, parent_id: x.parent_id, parent_kind: x.parent_kind, moved_to: x.moved_to, ver: sessionsRepo.versionInfo(x) };
  }));
}));

// When moving: what is known in this folder that the new model cannot see (Claude's folder memory / AGENTS.md, which Claude does not read). Read-only.
app.get('/api/sessions/:id/carry', wrap(async (req, res) => {
  const s = sessionsRepo.get(req.params.id);
  if (!s) throw fail(404, 'Session not found');
  res.json(carryFor(s));
}));

/**
 * Shared stream for the 4-pane view: events from several sessions over one connection ({sid, ev}). Browsers allow only ~6 persistent connections
 * per host, so a separate stream per pane would exceed the limit with two tabs. A session that comes alive later (message sent from a pane) is added automatically.
 * ?s=<session>:<last seen seq>,…
 */
app.get('/api/streams', (req, res) => {
  const want = new Map(String(req.query.s || '').split(',').filter(Boolean).slice(0, 8).map((x) => { const [id, after] = x.split(':'); return [id, Number(after) || 0]; }));
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  const tag = (id, line) => (line.startsWith('data: ') ? `data: {"sid":${JSON.stringify(id)},"ev":${line.slice(6).trimEnd()}}\n\n` : line);
  const send = (id, ev) => res.write(`data: ${JSON.stringify({ sid: id, ev })}\n\n`);
  const attached = new Map(); // session -> proxy added to the live session's client list
  const attach = (l, after) => {
    if (attached.has(l.id)) return;
    for (const e of eventsRepo.list(l.id, after)) send(l.id, e);
    if (l.lastPermissionEvents) for (const e of l.lastPermissionEvents()) send(l.id, e);
    send(l.id, { kind: 'status', status: l.status });
    // Proxy: the session's broadcast goes to this connection tagged; when the session closes only the proxy drops, the shared connection stays open
    const proxy = { write: (line) => res.write(tag(l.id, line)), end: () => { attached.delete(l.id); send(l.id, { kind: 'status', status: 'closed' }); } };
    l.clients.add(proxy);
    attached.set(l.id, { l, proxy });
  };
  for (const [id, after] of want) { const l = live.get(id); if (l && !l.closed) attach(l, after); else send(id, { kind: 'status', status: 'closed' }); }
  const watcher = (l) => { if (want.has(l.id)) attach(l, l.startSeq); };
  liveWatchers.add(watcher);
  const ka = setInterval(() => res.write(': ka\n\n'), 20_000);
  req.on('close', () => { clearInterval(ka); liveWatchers.delete(watcher); for (const { l, proxy } of attached.values()) l.clients.delete(proxy); attached.clear(); });
});

app.get('/api/sessions/:id/stream', (req, res) => {
  const l = live.get(req.params.id);
  if (!l) return res.status(404).json({ error: 'Not live' });
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  const after = Number(req.query.after) || 0;
  for (const e of eventsRepo.list(l.id, after)) res.write(`data: ${JSON.stringify(e)}\n\n`);
  // Pending approvals are not persisted; resend them on reconnect
  if (l.lastPermissionEvents) for (const e of l.lastPermissionEvents()) res.write(`data: ${JSON.stringify(e)}\n\n`);
  res.write(`data: ${JSON.stringify({ kind: 'status', status: l.status })}\n\n`);
  l.clients.add(res);
  const ka = setInterval(() => res.write(': ka\n\n'), 20_000);
  req.on('close', () => { clearInterval(ka); l.clients.delete(res); });
});

app.post('/api/sessions/:id/permission', wrap(async (req, res) => {
  const l = live.get(req.params.id);
  if (!l) throw fail(404, 'Session is not live');
  const ok = l.answer(String(req.body?.reqId), { allow: !!req.body?.allow, always: !!req.body?.always, answers: req.body?.answers, message: req.body?.message });
  res.status(ok ? 200 : 404).json({ ok });
}));
app.post('/api/sessions/:id/interrupt', wrap(async (req, res) => {
  const l = live.get(req.params.id);
  if (!l) throw fail(404, 'Session is not live');
  queueStopped(l.id); // After Stop, the next queued message should not go out on its own
  await l.interrupt();
  res.json({ ok: true });
}));
app.post('/api/sessions/:id/mode', wrap(async (req, res) => {
  const s = sessionsRepo.get(req.params.id);
  if (!s) throw fail(404, 'Session not found');
  const mode = req.body?.mode;
  if (!{ claude: CLAUDE_MODES, gemini: GEMINI_MODES, kimi: KIMI_MODES }[s.provider]?.includes(mode)) throw fail(400, 'Unsupported mode');
  const l = live.get(s.id);
  if (l) await l.setPermission(mode).catch((e) => { throw fail(400, e.message); }); else sessionsRepo.update(s.id, { permission: mode });
  res.json({ ok: true });
}));
app.post('/api/sessions/:id/model', wrap(async (req, res) => {
  const s = sessionsRepo.get(req.params.id);
  if (!s) throw fail(404, 'Session not found');
  const model = req.body?.model ? String(req.body.model).slice(0, 80) : null;
  const l = live.get(s.id);
  if (l && !l.closed) await l.setModel(model);
  else {
    sessionsRepo.setFlags(s.id, { model });
    eventsRepo.add(s.id, { seq: eventsRepo.nextSeq(s.id), ts: Date.now(), kind: 'info', text: `Model: ${model || 'account default'}` });
  }
  res.json({ ok: true, model });
}));

app.post('/api/sessions/:id/rename', wrap(async (req, res) => {
  const title = String(req.body?.title || '').trim().slice(0, 120);
  if (!title) throw fail(400, 'Empty title');
  sessionsRepo.update(req.params.id, { title });
  res.json({ ok: true });
}));
/** Continue-in-Terminal script (zsh, .command): the API key is not written into the script, it is read from the Keychain */
function terminalScriptMac(s, a) {
  const q = (v) => `'${String(v).replace(/'/g, "'\\''")}'`;
  const lines = ['#!/bin/zsh', `cd ${q(s.cwd)} || exit 1`];
  if (s.provider === 'claude') {
    if (a?.auth === 'api') lines.push(keyEnvLine('ANTHROPIC_API_KEY', a.id), 'unset CLAUDE_CODE_OAUTH_TOKEN');
    else { lines.push('unset ANTHROPIC_API_KEY'); if (a?.config_dir) lines.push(`export CLAUDE_CONFIG_DIR=${q(a.config_dir)}`); }
    lines.push(`exec ${q(CLAUDE_BIN)} --resume ${q(s.provider_sid)}`);
  } else if (s.provider === 'openai') {
    if (a?.config_dir) lines.push(`export CODEX_HOME=${q(a.config_dir)}`);
    lines.push(`exec ${q(CODEX_BIN)} resume ${q(s.provider_sid)}`);
  } else if (s.provider === 'kimi') {
    lines.push(a?.config_dir ? `export KIMI_CODE_HOME=${q(a.config_dir)}` : 'unset KIMI_CODE_HOME');
    if (a?.auth === 'api') lines.push(keyEnvLine('KIMI_API_KEY', a.id));
    lines.push(`exec ${q(process.execPath)} ${q(KIMI_JS)} --session ${q(s.provider_sid)}`);
  } else throw fail(400, 'Not supported for this model yet');
  return lines;
}
/** PowerShell version of the same script (.ps1): the key is not written into the script, it is read from a file encrypted for the user */
function terminalScriptWin(s, a) {
  const q = (v) => `'${String(v).replace(/'/g, "''")}'`;
  const lines = [`Set-Location -LiteralPath ${q(s.cwd)}`];
  if (s.provider === 'claude') {
    if (a?.auth === 'api') lines.push(keyEnvLine('ANTHROPIC_API_KEY', a.id), 'Remove-Item Env:CLAUDE_CODE_OAUTH_TOKEN -ErrorAction SilentlyContinue');
    else { lines.push('Remove-Item Env:ANTHROPIC_API_KEY -ErrorAction SilentlyContinue'); if (a?.config_dir) lines.push(`$env:CLAUDE_CONFIG_DIR = ${q(a.config_dir)}`); }
    lines.push(`& ${q(CLAUDE_BIN)} --resume ${q(s.provider_sid)}`);
  } else if (s.provider === 'openai') {
    if (a?.config_dir) lines.push(`$env:CODEX_HOME = ${q(a.config_dir)}`);
    lines.push(`& ${q(CODEX_BIN)} resume ${q(s.provider_sid)}`);
  } else if (s.provider === 'kimi') {
    lines.push(a?.config_dir ? `$env:KIMI_CODE_HOME = ${q(a.config_dir)}` : 'Remove-Item Env:KIMI_CODE_HOME -ErrorAction SilentlyContinue');
    if (a?.auth === 'api') lines.push(keyEnvLine('KIMI_API_KEY', a.id));
    lines.push(`& ${q(process.execPath)} ${q(KIMI_JS)} --session ${q(s.provider_sid)}`);
  } else throw fail(400, 'Not supported for this model yet');
  return lines;
}
/**
 * Continue the session in Terminal on this Mac: `claude --resume <id>` / `codex resume <id>` in the session folder with the same account.
 * The app's live connection is closed so the same session isn't written from two places. The API key is not put in the command; Terminal reads it from the Keychain.
 * Opened through a short-lived .command file so no AppleScript permission is needed.
 */
app.post('/api/sessions/:id/terminal', wrap(async (req, res) => {
  const s = sessionsRepo.get(req.params.id);
  if (!s) throw fail(404, 'Session not found');
  if (s.mode !== 'agent' || !s.cwd) throw fail(400, 'Only agent sessions can continue in Terminal');
  if (!s.provider_sid) throw fail(400, 'This session has not started yet');
  if (!fs.existsSync(s.cwd)) throw fail(400, `Folder not found: ${s.cwd}`);
  const a = accountsRepo.get(s.account_id);
  const lines = IS_WIN ? terminalScriptWin(s, a) : terminalScriptMac(s, a);
  live.get(s.id)?.close(`Continued in Terminal on the ${MACHINE}`);
  const dir = path.join(DATA_DIR, 'tmp');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `resume-${s.id.slice(0, 8)}${TERMINAL_SCRIPT_EXT}`);
  fs.writeFileSync(file, `${lines.join(IS_WIN ? '\r\n' : '\n')}${IS_WIN ? '\r\n' : '\n'}`, { mode: 0o700 });
  try { await runInTerminal(file); } catch { throw fail(400, `Terminal could not be opened on this ${MACHINE}`); }
  setTimeout(() => fs.rm(file, { force: true }, () => {}), 60_000);
  res.json({ ok: true });
}));

/** Compact the conversation (Claude Code /compact): later messages use fewer tokens */
app.post('/api/sessions/:id/compact', wrap(async (req, res) => {
  const s = sessionsRepo.get(req.params.id);
  if (!s) throw fail(404, 'Session not found');
  if (s.provider !== 'claude') throw fail(400, 'Codex compacts long conversations by itself');
  if (!s.provider_sid) throw fail(400, 'Nothing to compact yet');
  const l = await ensureLive(s);
  if (l.status === 'running' || l.status === 'waiting') throw fail(400, 'Wait for the current reply to finish, then compact');
  l.compact();
  res.json({ ok: true });
}));

app.post('/api/sessions/:id/close', wrap(async (req, res) => {
  live.get(req.params.id)?.close('Closed');
  res.json({ ok: true });
}));

app.get('/api/folders', wrap(async (req, res) => {
  const set = new Set(sessionsRepo.list(500).map((s) => s.cwd).filter(Boolean));
  try { for (const s of await listClaudeCodeSessions(accountsRepo.get('claude-main'), 100)) if (s.cwd) set.add(s.cwd); } catch { /* none */ }
  res.json([...set].slice(0, 60));
}));

// ---------- Add-ons (a person's or company's own pages; code in a git repo or folder, see addons.js) ----------
/** Session opened by an add-on: a visible agent session with a first message (e.g. Pipelines → Fix) */
async function addonSession({ account_id, model, permission, cwd, title, text, project_id = null }) {
  const a = accountsRepo.get(account_id);
  if (!a || !a.enabled) throw fail(400, 'Pick an enabled account');
  const s = sessionsRepo.insert({ id: crypto.randomUUID(), provider: a.provider, account_id: a.id, mode: 'agent', cwd: cwd ? resolveCwd(cwd) : null,
    title: String(title || 'Add-on session').slice(0, 120), permission: agentPermission(a.provider, permission), project_id, model: pickedModel(model) });
  const l = await ensureLive(s);
  if (text) l.send(String(text));
  broadcastBoard({ type: 'new', id: s.id });
  setTimeout(reassign, 2000); // let it land in a project by folder
  return { id: s.id };
}
initAddons(app, { wrap, fail, broadcast: broadcastBoard, startSession: addonSession, fileLink: (root, file) => files.link({ ...ADDON_FILES, cwd: root }, file) });
addonRoutes(app, { wrap });

// ---------- Start ----------
function listenOn(h) {
  app.listen(PORT, h, () => console.log(`ai-office: http://${h}:${PORT}`)).on('error', (e) => console.error(`${h}:${PORT} → ${e.message}`));
  pages.listen(PAGES_PORT, h, () => { if (h === '127.0.0.1') pagesUp = true; }).on('error', (e) => console.error(`preview pages ${h}:${PAGES_PORT} → ${e.message}`));
}
listenOn('127.0.0.1');
// Conversation scanning is opt-in from the separate Conversations screen.
// The Tailscale address is watched live: if it comes up later we listen there too; if turned off TS_IP is cleared (device pairing says "turn on Tailscale")
let tsListening = null;
let tsNamesFor = null;
function ensureTsListen() {
  TS_IP = tailscaleIp();
  // The CLI is read once per address: on macOS it is the Tailscale app itself, which flashes its menu bar icon each run
  if (TS_IP && TS_IP !== tsNamesFor) { tsNamesFor = TS_IP; readTailscaleNames(); }
  if (TS_IP && TS_IP !== tsListening) { tsListening = TS_IP; listenOn(TS_IP); }
  return TS_IP;
}
ensureTsListen();
setInterval(ensureTsListen, 30_000).unref();
console.log(`Sign-in key: ${TOKEN_FILE}`);
setTimeout(runScan, 3000); // sessions opened elsewhere (unchanged records are not read)
startMemorySync(); // if memory search is connected: copy conversations at startup and hourly (no model)
// If the port changed while Shared memory is connected, update the address in Claude Code / Codex (previously required pressing Update in Memory)
if (!FROM_GIT) {
  const opts = staleConnection(memoryConnectionState(memConn()));
  if (opts) setMemoryConnection(true, { ...memConn(), write: writeBacked, ...opts })
    .then((r) => console.log(`shared memory: address updated to port ${PORT}${r.some((x) => !x.ok) ? ` (failed: ${r.filter((x) => !x.ok).map((x) => x.label).join(', ')})` : ''}`))
    .catch((e) => console.error('shared memory update:', e.message));
}
loadEnabled().catch((e) => console.error('add-ons:', e.message)); // server side of enabled add-ons
startTelemetry(); // anonymous usage counts: finished days are sent at the hourly check (can be turned off)

const shutdown = () => { for (const l of live.values()) l.close(); process.exit(0); };
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
