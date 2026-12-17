// Turn snapshots, Diff & review and turn rewind (Rewind).
// On every user message, the working tree of the session folder's repo (including untracked but not ignored files) is written via a temporary index
// to a git tree: the working tree, index, branch and refs are untouched; only blobs/trees are added to git's object store.
// Diff = between two trees (or tree ↔ current state). The only things that write files are Discard and Rewind pressed by the user; both back up first (Undo).
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { forkSession, getSessionMessages } from '@anthropic-ai/claude-agent-sdk';

import { accountsRepo, DATA_DIR, db, eventsRepo, json, now, sessionsRepo } from './db.js';
import { live, turnHooks } from './live.js';
import { CHAT_DIR, withConfigDir } from './runners/claude.js';
import { fromGit } from './platform.js';

db.exec(`CREATE TABLE IF NOT EXISTS turn_snapshots (
  session_id  TEXT NOT NULL,
  seq         INTEGER NOT NULL,           -- seq of the user message that started the turn
  root        TEXT,                       -- repo root (null if not a repo)
  tree        TEXT,                       -- git tree of the working tree
  head        TEXT,                       -- HEAD at that time (to warn on revert after a commit)
  skipped     TEXT,                       -- not-repo | timeout | error
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (session_id, seq)
)`);

const run = promisify(execFile);
const SNAP_TIMEOUT = 15_000;
const PATCH_MAX = 1_500_000; // max diff text in one response
export const UNDO_DIR = path.join(DATA_DIR, 'backups', 'changes');

async function git(cwd, args, { env, timeout = 10_000, buffer = false } = {}) {
  // Reads that run on their own: don't run the repo's fsmonitor/hook commands (like gitstate.js)
  const r = await run('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.quotepath=false', '-C', cwd, ...args],
    { env: env || process.env, timeout, maxBuffer: 64 * 1024 * 1024, encoding: buffer ? 'buffer' : 'utf8' });
  return r.stdout;
}
const tryGit = (cwd, args, opts) => git(cwd, args, opts).catch(() => null);

const roots = new Map(); // folder -> { root, at }
export async function rootOf(cwd) {
  if (!cwd) return null;
  const c = roots.get(cwd);
  if (c && Date.now() - c.at < 60_000) return c.root;
  const root = fromGit(await tryGit(cwd, ['rev-parse', '--show-toplevel'])) || null;
  roots.set(cwd, { root, at: Date.now() });
  return root;
}

/** The whole working tree as one git tree (temporary index; a copy of the real index, so only changed files are read) */
export async function worktreeTree(root, timeout = SNAP_TIMEOUT) {
  const tmp = path.join(os.tmpdir(), `aio-snap-${crypto.randomUUID()}`);
  try {
    const idx = (await tryGit(root, ['rev-parse', '--git-path', 'index']))?.trim();
    if (idx) { try { fs.copyFileSync(path.resolve(root, idx), tmp); } catch { /* no index yet: start empty */ } }
    const env = { ...process.env, GIT_INDEX_FILE: tmp };
    await git(root, ['add', '-A', '--', '.'], { env, timeout });
    return (await git(root, ['write-tree'], { env, timeout })).trim();
  } finally {
    for (const f of [tmp, `${tmp}.lock`]) fs.rm(f, { force: true }, () => {});
  }
}
const headOf = async (root) => (await tryGit(root, ['rev-parse', '--verify', '-q', 'HEAD']))?.trim() || null;

// ---------- Snapshots ----------
const pending = new Map(); // session -> last snapshot job (diff requests wait for it)
export const snapsRepo = {
  list: (sid) => db.prepare('SELECT * FROM turn_snapshots WHERE session_id = ? ORDER BY seq').all(sid),
  get: (sid, seq) => db.prepare('SELECT * FROM turn_snapshots WHERE session_id = ? AND seq = ?').get(sid, seq) || null,
  put: (sid, seq, r) => db.prepare('INSERT OR REPLACE INTO turn_snapshots (session_id, seq, root, tree, head, skipped, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(sid, seq, r.root ?? null, r.tree ?? null, r.head ?? null, r.skipped ?? null, now()),
};

/** When a user message arrives (before the provider replies): if the folder is in a repo, save the working tree. Errors don't affect the turn. */
export function snapshotTurn(session, seq) {
  if (!session || session.mode !== 'agent' || !session.cwd) return null;
  const prev = pending.get(session.id) || Promise.resolve();
  const p = prev.then(async () => {
    const root = await rootOf(session.cwd);
    if (!root) { snapsRepo.put(session.id, seq, { skipped: 'not-repo' }); return; }
    try {
      const [tree, head] = await Promise.all([worktreeTree(root), headOf(root)]);
      snapsRepo.put(session.id, seq, { root, tree, head });
    } catch (e) {
      snapsRepo.put(session.id, seq, { root, skipped: e.killed || e.signal === 'SIGTERM' ? 'timeout' : 'error' });
    }
  }).catch(() => {});
  pending.set(session.id, p);
  p.finally(() => { if (pending.get(session.id) === p) pending.delete(session.id); });
  return p;
}
turnHooks.add((l, seq) => snapshotTurn(sessionsRepo.get(l.id), seq));
const settled = (sid) => pending.get(sid) || Promise.resolve();

// ---------- Diff ----------
const cur = new Map(); // root -> running snapshot job: concurrent requests share one snapshot (the result isn't kept, always fresh)
function currentTree(root) {
  if (cur.has(root)) return cur.get(root);
  const p = worktreeTree(root).finally(() => cur.delete(root));
  cur.set(root, p);
  return p;
}
const statCache = new Map(); // "a..b" -> numstat (trees don't change)
export async function numstat(root, a, b) {
  const key = `${a}..${b}`;
  if (statCache.has(key)) return statCache.get(key);
  const out = await git(root, ['diff', '--numstat', '-z', '--no-renames', a, b]);
  const files = [];
  for (const rec of out.split('\0').filter(Boolean)) {
    const [add, del, ...p] = rec.split('\t');
    files.push({ path: p.join('\t'), add: add === '-' ? 0 : Number(add), del: del === '-' ? 0 : Number(del), binary: add === '-' });
  }
  if (statCache.size > 2000) statCache.clear();
  statCache.set(key, files);
  return files;
}
const totals = (files) => ({ files: files.length, add: files.reduce((n, f) => n + f.add, 0), del: files.reduce((n, f) => n + f.del, 0) });

/** Available snapshots (those with a tree) and why there are none */
function usable(sid) {
  const all = snapsRepo.list(sid);
  const ok = all.filter((x) => x.tree);
  const reason = ok.length ? null : all.at(-1)?.skipped || (all.length ? 'error' : 'none');
  return { all, ok, reason };
}

/** scope: turn (last turn or the `turn` index) | session (from the first snapshot); end: next turn's snapshot or the current state */
export async function resolveRange(sid, scope = 'turn', turn = null) {
  await settled(sid);
  const { ok, reason } = usable(sid);
  if (!ok.length) return { reason };
  const from = scope === 'session' ? ok[0] : (turn ? ok.find((x) => x.seq === Number(turn)) : ok.at(-1));
  if (!from) return { reason: 'none' };
  const next = scope === 'session' ? null : ok.find((x) => x.seq > from.seq && x.root === from.root);
  const toTree = next ? next.tree : await currentTree(from.root);
  return { root: from.root, from, next, toTree };
}

/** Response to a diff request: files (+/−), unified diff text, warnings */
export async function changes(session, { scope = 'turn', turn = null } = {}) {
  const r = await resolveRange(session.id, scope, turn);
  if (!r.root) return { available: false, reason: session.mode !== 'agent' ? 'chat' : r.reason };
  const files = await numstat(r.root, r.from.tree, r.toTree);
  let patch = ''; let truncated = false;
  if (files.length) {
    patch = await git(r.root, ['diff', '--no-color', '--no-ext-diff', '--no-renames', '-U3', r.from.tree, r.toTree]);
    if (patch.length > PATCH_MAX) { patch = patch.slice(0, PATCH_MAX); truncated = true; }
  }
  const head = r.next ? r.next.head : await headOf(r.root);
  return {
    available: true, root: r.root, scope, from: r.from.seq, to: r.next?.seq || null, ...totals(files), list: files, patch, truncated,
    headMoved: !!(r.from.head && head && r.from.head !== head),
    others: await othersInRepo(session, r.root),
  };
}

/** Other live sessions in the same repo: the diff may include their changes too */
async function othersInRepo(session, root) {
  const out = [];
  for (const l of live.values()) {
    if (l.id === session.id || l.closed || l.session.mode !== 'agent' || !l.session.cwd) continue;
    if (!['running', 'waiting', 'idle'].includes(l.status)) continue;
    if ((await rootOf(l.session.cwd)) === root) out.push({ id: l.id, title: sessionsRepo.get(l.id)?.title || '' });
  }
  return out;
}

/** Summary of each turn (the "Changed N files" cards in the chat): that turn ↔ next turn (current state for the last turn) */
export async function turnStats(session) {
  await settled(session.id);
  const { ok, reason } = usable(session.id);
  if (!ok.length) return { turns: [], session: null, reason: session.mode !== 'agent' ? 'chat' : reason };
  const out = [];
  let currentT = null;
  for (let i = 0; i < ok.length; i++) {
    const a = ok[i]; const b = ok[i + 1] && ok[i + 1].root === a.root ? ok[i + 1] : null;
    let to = b?.tree;
    if (!to) { if (i !== ok.length - 1) continue; to = currentT || (currentT = await currentTree(a.root).catch(() => null)); }
    if (!to) continue;
    try { const t = totals(await numstat(a.root, a.tree, to)); if (t.files) out.push({ seq: a.seq, ...t, last: !b }); } catch { /* tree is gone (gc) */ }
  }
  // Pill in the header: from the start of the session to now (first snapshot in the same repo ↔ current state)
  let whole = null;
  const first = ok[0];
  try { const to = first.root === ok.at(-1).root && currentT ? currentT : await currentTree(first.root); whole = totals(await numstat(first.root, first.tree, to)); } catch { /* missing */ }
  return { turns: out, session: whole, reason: null };
}

// ---------- File restore (Discard, Rewind) and Undo ----------
const sha1 = (buf) => crypto.createHash('sha1').update(buf).digest('hex');
function insideRoot(root, rel) {
  const abs = path.resolve(root, rel);
  if (abs !== root && !abs.startsWith(root + path.sep)) return null;
  // Don't write if any parent folder is a link pointing outside the repo
  let dir = path.dirname(abs);
  while (dir.length > root.length && !fs.existsSync(dir)) dir = path.dirname(dir);
  try { const real = fs.realpathSync(dir); const rr = fs.realpathSync(root); if (real !== rr && !real.startsWith(rr + path.sep)) return null; } catch { return null; }
  return abs;
}
/** Current state of the file (missing / file / link) */
function stateOf(abs) {
  let st; try { st = fs.lstatSync(abs); } catch { return { exists: false }; }
  if (st.isSymbolicLink()) { const t = fs.readlinkSync(abs); return { exists: true, link: t, hash: sha1(`link:${t}`) }; }
  if (!st.isFile()) return { exists: true, dir: true };
  const buf = fs.readFileSync(abs);
  return { exists: true, buf, mode: st.mode & 0o777, hash: sha1(buf) };
}
/** State in the tree: { mode, sha } or null (not in that tree) */
async function treeEntry(root, tree, rel) {
  const out = await git(root, ['ls-tree', '-z', tree, '--', rel]);
  const rec = out.split('\0').find(Boolean);
  if (!rec) return null;
  const [meta, p] = rec.split('\t');
  if (p !== rel) return null;
  const [mode, type, sha] = meta.split(' ');
  return type === 'blob' ? { mode, sha } : { mode, type, sha };
}
function removeEmptyDirs(root, abs) {
  let dir = path.dirname(abs);
  while (dir.length > root.length) {
    try { if (fs.readdirSync(dir).length) break; fs.rmdirSync(dir); } catch { break; }
    dir = path.dirname(dir);
  }
}

/**
 * Restores the given paths to their state in the tree (deletes them if not in the tree). Backs up each file's current state first; Undo restores from this backup.
 * Submodules and folders are skipped. Returns: { undo, changed, skipped }
 */
export async function restorePaths(root, tree, rels, label = '') {
  const id = crypto.randomUUID();
  const dir = path.join(UNDO_DIR, id);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const entries = []; const skipped = [];
  let n = 0;
  for (const rel of rels) {
    const abs = insideRoot(root, rel);
    if (!abs) { skipped.push(rel); continue; }
    const want = await treeEntry(root, tree, rel);
    if (want && !want.sha) { skipped.push(rel); continue; }
    if (want && want.mode === '160000') { skipped.push(rel); continue; } // submodule
    const was = stateOf(abs);
    if (was.dir) { skipped.push(rel); continue; }
    const e = { path: rel, existed: was.exists, link: was.link ?? null, mode: was.mode ?? null, backup: null, written: null };
    if (was.buf) { e.backup = `${n++}.bin`; fs.writeFileSync(path.join(dir, e.backup), was.buf, { mode: 0o600 }); }
    if (!want) {
      if (was.exists) { fs.rmSync(abs, { force: true }); removeEmptyDirs(root, abs); }
    } else {
      const buf = await git(root, ['cat-file', 'blob', want.sha], { buffer: true });
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      if (was.exists) fs.rmSync(abs, { force: true });
      if (want.mode === '120000') { fs.symlinkSync(buf.toString('utf8'), abs); e.written = sha1(`link:${buf.toString('utf8')}`); }
      else { fs.writeFileSync(abs, buf, { mode: want.mode === '100755' ? 0o755 : 0o644 }); e.written = sha1(buf); }
    }
    entries.push(e);
  }
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ root, label, at: now(), entries }), { mode: 0o600 });
  return { undo: entries.length ? id : null, changed: entries.length, skipped };
}

/** Restore from backup. If the file changed again since, it's left alone (409). */
export function undoRestore(id) {
  if (!/^[0-9a-f-]{36}$/.test(String(id))) throw Object.assign(new Error('Unknown undo'), { status: 404 });
  const dir = path.join(UNDO_DIR, id);
  const m = json(fs.existsSync(path.join(dir, 'manifest.json')) ? fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8') : '', null);
  if (!m) throw Object.assign(new Error('Nothing to undo'), { status: 404 });
  const changedSince = m.entries.filter((e) => { const abs = path.resolve(m.root, e.path); const s = stateOf(abs); return e.written ? s.hash !== e.written : s.exists; });
  if (changedSince.length) throw Object.assign(new Error(`Changed again since: ${changedSince.slice(0, 3).map((e) => e.path).join(', ')}${changedSince.length > 3 ? '…' : ''}`), { status: 409 });
  for (const e of m.entries) {
    const abs = path.resolve(m.root, e.path);
    fs.rmSync(abs, { force: true });
    if (!e.existed) { removeEmptyDirs(m.root, abs); continue; }
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    if (e.link != null) fs.symlinkSync(e.link, abs);
    else fs.writeFileSync(abs, fs.readFileSync(path.join(dir, e.backup)), { mode: e.mode ?? 0o644 });
  }
  fs.rmSync(dir, { recursive: true, force: true });
  return { restored: m.entries.length };
}

/** "Discard this file…" in the diff panel: the file goes back to its state at the start of the range */
export async function discardFile(session, { path: rel, scope, turn }) {
  const r = await resolveRange(session.id, scope, turn);
  if (!r.root) throw Object.assign(new Error('No snapshot for this session'), { status: 400 });
  const res = await restorePaths(r.root, r.from.tree, [String(rel)], `Discard ${rel}`);
  if (!res.changed) throw Object.assign(new Error('This file cannot be restored'), { status: 400 });
  return res;
}

// ---------- Turn rewind ----------
/** Ranges rewound (and not undone) in the event log: [fromSeq, rewindSeq) */
export function rewoundRanges(events) {
  const undone = new Set(events.filter((e) => e.kind === 'rewind_undo').map((e) => e.of));
  return events.filter((e) => e.kind === 'rewind' && e.fade && !undone.has(e.seq)).map((e) => [e.fromSeq, e.seq]);
}
const inRanges = (seq, ranges) => ranges.some(([a, b]) => seq >= a && seq < b);
/** User messages still in the provider's history (excluding rewound ones) */
function activeUsers(events) {
  const ranges = rewoundRanges(events);
  return events.filter((e) => e.kind === 'user' && !inRanges(e.seq, ranges));
}
/** Which occurrence among messages with the same text (to find the same position in the provider's history) */
function occurrence(events, target) {
  const norm = (t) => String(t || '').trim();
  const same = activeUsers(events).filter((e) => norm(e.text) === norm(target.text));
  return { index: Math.max(0, same.findIndex((e) => e.seq === target.seq)), ordinal: activeUsers(events).findIndex((e) => e.seq === target.seq) };
}
const NOISE = /^\s*<(system-reminder|local-command-|command-|user-prompt-submit-hook|task-notification)/;
/** Find the target among the provider's user messages: the same occurrence of the same text, otherwise the index */
export function matchPrompt(prompts, target, occ) {
  const t = String(target.text || '').trim();
  if (t) {
    const hits = prompts.map((p, i) => ({ p, i })).filter(({ p }) => p.text.trim() === t || p.text.trim().endsWith(`\n${t}`) || p.text.trim().endsWith(t));
    if (hits.length) return (hits[occ.index] || hits.at(-1)).i;
  }
  return occ.ordinal >= 0 && occ.ordinal < prompts.length ? occ.ordinal : -1;
}

/** Claude: the session is forked up to the entry just before that message (SDK forkSession); returns the new session id, null if it's the first message (new chat) */
async function claudeRewind(session, target, occ) {
  const acc = accountsRepo.get(session.account_id);
  const dir = session.mode === 'chat' ? CHAT_DIR : session.cwd;
  return withConfigDir(acc?.config_dir, async () => {
    const msgs = await getSessionMessages(session.provider_sid, { dir, includeSystemMessages: true });
    const chain = msgs.filter((m) => !m.parent_tool_use_id);
    const prompts = [];
    chain.forEach((m, i) => {
      if (m.type !== 'user') return;
      const c = m.message?.content;
      const blocks = typeof c === 'string' ? [{ type: 'text', text: c }] : Array.isArray(c) ? c : [];
      if (blocks.some((b) => b.type === 'tool_result')) return;
      const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
      if (!blocks.length || (text && NOISE.test(text))) return;
      prompts.push({ text, i });
    });
    const k = matchPrompt(prompts, target, occ);
    if (k < 0) throw Object.assign(new Error('Could not find this message in Claude\'s history'), { status: 409 });
    const idx = prompts[k].i;
    if (idx === 0) return null;
    const { sessionId } = await forkSession(session.provider_sid, { dir, upToMessageId: chain[idx - 1].uuid, title: session.title });
    return sessionId;
  });
}

/** Codex: the thread is forked up to the turn before that one (app-server thread/fork, lastTurnId); the original thread stays as is (Undo returns to it) */
async function codexRewind(l, target, occ) {
  await l.ready;
  const turns = [];
  let cursor = null;
  for (let page = 0; page < 20; page++) {
    const r = await l.rpc.request('thread/turns/list', { threadId: l.threadId, cursor, limit: 100, sortDirection: 'asc', itemsView: 'summary' });
    turns.push(...(r.data || r.turns || []));
    cursor = r.nextCursor || null;
    if (!cursor) break;
  }
  const prompts = turns.map((t) => ({
    id: t.id,
    text: (t.items || []).filter((x) => x.type === 'userMessage').flatMap((x) => (x.content || []).filter((c) => c.type === 'text').map((c) => c.text)).join('\n'),
  }));
  const k = matchPrompt(prompts, target, occ);
  if (k < 0) throw Object.assign(new Error('Could not find this message in Codex\'s history'), { status: 409 });
  if (k === 0) return null;
  const s = l.session;
  const r = await l.rpc.request('thread/fork', {
    threadId: l.threadId, lastTurnId: prompts[k - 1].id, excludeTurns: true,
    cwd: s.cwd || undefined, sandbox: s.permission || 'workspace-write', approvalPolicy: 'on-request', approvalsReviewer: 'user',
  });
  return r.thread.id;
}

/** For the Rewind window: which files change, whether a commit was made, how the chat is rewound */
export async function rewindPreview(session, seq) {
  const events = eventsRepo.list(session.id);
  const target = events.find((e) => e.seq === Number(seq) && e.kind === 'user');
  if (!target) throw Object.assign(new Error('Message not found'), { status: 404 });
  await settled(session.id);
  const snap = snapsRepo.get(session.id, target.seq);
  const out = {
    seq: target.seq, text: target.text || '',
    turnsAfter: activeUsers(events).filter((e) => e.seq >= target.seq).length - 1,
    conv: convMethod(session), running: ['running', 'waiting'].includes(live.get(session.id)?.status),
    code: !!snap?.tree, reason: snap?.tree ? null : snap?.skipped || (session.mode === 'agent' ? 'none' : 'chat'), files: [], headMoved: false,
  };
  if (snap?.tree) {
    const nowTree = await currentTree(snap.root);
    out.files = await nameStatus(snap.root, snap.tree, nowTree);
    const head = await headOf(snap.root);
    out.headMoved = !!(snap.head && head && snap.head !== head);
  }
  return out;
}
const convMethod = (s) => (!s.provider_sid ? 'none' : s.provider === 'claude' ? 'fork' : s.provider === 'openai' ? 'fork' : 'handoff');
async function nameStatus(root, a, b) {
  const out = await git(root, ['diff', '--name-status', '-z', '--no-renames', a, b]);
  const parts = out.split('\0').filter(Boolean); const files = [];
  // a → b: A = added later (deleted on rewind), D = deleted later (comes back), M = modified
  for (let i = 0; i + 1 < parts.length; i += 2) files.push({ status: parts[i][0], path: parts[i + 1] });
  return files;
}

/**
 * Rewind: code → files back to the snapshot at the start of that turn; conv → provider history to before that message (Claude/Codex fork, on Gemini/Kimi
 * the client opens a New version). A "rewind" event is written to the event log (rewound turns aren't deleted, they show faded).
 */
export async function rewind(session, { seq, code = true, conv = true }, ensureLive) {
  const l0 = live.get(session.id);
  if (['running', 'waiting'].includes(l0?.status)) throw Object.assign(new Error('Stop the agent first, then rewind'), { status: 409 });
  const events = eventsRepo.list(session.id);
  const target = events.find((e) => e.seq === Number(seq) && e.kind === 'user');
  if (!target) throw Object.assign(new Error('Message not found'), { status: 404 });
  const method = conv ? convMethod(session) : 'none';
  // Chat first (if it fails, files are untouched)
  let newSid; let prevSid = null;
  if (method === 'fork') {
    const occ = occurrence(events, target);
    if (session.provider === 'claude') newSid = await claudeRewind(session, target, occ);
    else {
      const l = live.get(session.id) && !live.get(session.id).closed ? live.get(session.id) : await ensureLive(session);
      newSid = await codexRewind(l, target, occ);
    }
    prevSid = session.provider_sid;
  }
  let files = { undo: null, changed: 0, skipped: [] };
  if (code) {
    await settled(session.id);
    const snap = snapsRepo.get(session.id, target.seq);
    if (snap?.tree) {
      const list = await nameStatus(snap.root, snap.tree, await currentTree(snap.root));
      if (list.length) files = await restorePaths(snap.root, snap.tree, list.map((f) => f.path), `Rewind to message ${target.seq}`);
    }
  }
  if (method === 'fork') {
    // Open the next message with the forked history: the live process closes, the id changes (new chat if it's the first message)
    live.get(session.id)?.close();
    sessionsRepo.update(session.id, { provider_sid: newSid ?? null, ctx_tokens: null }, { touch: false });
  }
  const fade = method === 'fork';
  const turns = activeUsers(events).filter((e) => e.seq >= target.seq).length;
  const ev = {
    kind: 'rewind', fromSeq: target.seq, fade, count: fade ? turns : 0, files: files.changed, skipped: files.skipped.length,
    undo: files.undo, prevSid, code: !!code, conv: method, text: rewindText({ fade, turns, files: files.changed, code }),
  };
  const saved = addEvent(session.id, ev);
  return { event: saved, handoff: conv && method === 'handoff', files: files.changed, skipped: files.skipped };
}
function rewindText({ fade, turns, files, code }) {
  const t = `${turns} ${turns === 1 ? 'turn' : 'turns'} rewound`;
  const f = code ? `${files} ${files === 1 ? 'file' : 'files'} restored` : '';
  return fade ? [t, f].filter(Boolean).join(' · ') : f || 'Rewound';
}
function addEvent(sid, ev) {
  const l = live.get(sid);
  if (l && !l.closed) return l.emit(ev);
  const e = { seq: eventsRepo.nextSeq(sid), ts: Date.now(), ...ev };
  eventsRepo.add(sid, e);
  return e;
}

/** Rewind's Undo: files from the backup, chat back to the old id (if no new message was written after the rewind) */
export function undoRewind(session, rseq) {
  const events = eventsRepo.list(session.id);
  const ev = events.find((e) => e.seq === Number(rseq) && e.kind === 'rewind');
  if (!ev) throw Object.assign(new Error('Rewind not found'), { status: 404 });
  if (events.some((e) => e.kind === 'rewind_undo' && e.of === ev.seq)) throw Object.assign(new Error('Already undone'), { status: 409 });
  if (['running', 'waiting'].includes(live.get(session.id)?.status)) throw Object.assign(new Error('Stop the agent first'), { status: 409 });
  if (ev.fade && events.some((e) => e.kind === 'user' && e.seq > ev.seq)) throw Object.assign(new Error('New messages were sent after the rewind; undo is no longer possible'), { status: 409 });
  if (ev.undo) undoRestore(ev.undo);
  if (ev.fade) {
    live.get(session.id)?.close();
    sessionsRepo.update(session.id, { provider_sid: ev.prevSid ?? null }, { touch: false });
  }
  return addEvent(session.id, { kind: 'rewind_undo', of: ev.seq, text: 'Rewind undone' });
}

// ---------- Endpoints ----------
export function registerChanges(app, { wrap, fail, ensureLive }) {
  const sess = (req) => { const s = sessionsRepo.get(req.params.id); if (!s) throw fail(404, 'Session not found'); return s; };
  app.get('/api/sessions/:id/changes', wrap(async (req, res) => res.json(await changes(sess(req), { scope: req.query.scope === 'session' ? 'session' : 'turn', turn: req.query.turn || null }))));
  app.get('/api/sessions/:id/changes/turns', wrap(async (req, res) => res.json(await turnStats(sess(req)))));
  app.post('/api/sessions/:id/changes/discard', wrap(async (req, res) => res.json(await discardFile(sess(req), req.body || {}))));
  app.post('/api/changes/undo', wrap(async (req, res) => res.json(undoRestore(req.body?.id))));
  app.get('/api/sessions/:id/rewind', wrap(async (req, res) => res.json(await rewindPreview(sess(req), req.query.seq))));
  app.post('/api/sessions/:id/rewind', wrap(async (req, res) => res.json(await rewind(sess(req), { seq: req.body?.seq, code: req.body?.code !== false, conv: req.body?.conv !== false }, ensureLive))));
  app.post('/api/sessions/:id/rewind/undo', wrap(async (req, res) => res.json({ event: undoRewind(sess(req), req.body?.seq) })));
}
