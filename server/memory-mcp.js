// Memory search (MCP): Claude Code / Codex sessions, opened in any folder, search past conversations and note files.
// Read-only; no model calls (the searching session does the thinking). Sources: conversation archive (archive.js, FTS5) and note files
// (CLAUDE.md, AGENTS.md, Claude's memory; the list comes from index.js). Secrets are masked before results go back to the session.
// Tools connect directly over HTTP (POST /mcp, no process spawned; see mcpGuard).
// Secret patterns adapted from agentmemory's list (Apache-2.0, src/functions/privacy.ts).
import fs from 'node:fs';
import os from 'node:os';

import { db, projectsRepo, sessionsRepo, settingsRepo } from './db.js';
import { quickSync } from './archive.js';
import { foldText } from './library-sources.js';
import { matchPath, rulesContext } from './places.js';

const HOME = os.homedir();
const short = (p) => (p ? String(p).replace(HOME, '~') : '');
const day = (ms) => (ms ? new Date(ms).toISOString().slice(0, 10) : '?');
const when = (ms) => (ms ? new Date(ms).toISOString().slice(0, 16).replace('T', ' ') : '?');

// Upper limit of one response (~2k tokens for search, ~4k tokens for read). Turkish text is ~3.5 characters per token.
const SEARCH_CHARS = 7000, READ_CHARS = 14000;
export const tokensOf = (chars) => Math.round(chars / 3.5);

db.exec(`CREATE TABLE IF NOT EXISTS mcp_calls (
  id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, tool TEXT NOT NULL, client TEXT, session TEXT, query TEXT, chars INTEGER NOT NULL, ms INTEGER NOT NULL)`);

// ---------- Secret masking ----------
const SECRET_RES = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g,
  // Values with key-like names: password 6+, others (token, secret…) 20+ characters (short values may be plain text like "auth: subscription")
  /(?:password|passwd|pwd|parola|sifre|şifre)["']?\s*[=:]\s*["']?[^\s"',;]{6,}["']?/gi,
  /(?:api[_-]?key|secret|token|credential|auth)["']?\s*[=:]\s*["']?[A-Za-z0-9_\-/.+=]{20,}["']?/gi,
  /aws_secret_access_key\s*[=:]\s*\S+/gi,
  /identified\s+by\s+'[^']+'/gi,
  /Bearer\s+[A-Za-z0-9._\-+/=]{20,}/gi,
  /(?<![\p{L}\p{N}_])sk-(?:ant-|proj-)?[A-Za-z0-9\-_]{20,}/gu,
  /(?<![\p{L}\p{N}_])(?:pk|rk|ak)-[A-Za-z0-9][A-Za-z0-9\-_]{19,}/gu,
  /gh[pousr]_[A-Za-z0-9]{36,}/g,
  /github_pat_[A-Za-z0-9_]{22,}/g,
  /xox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /AIza[A-Za-z0-9\-_]{35}/g,
  /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  /npm_[A-Za-z0-9]{36}/g,
  /glpat-[A-Za-z0-9\-_]{20,}/g,
  /ATATT[A-Za-z0-9_\-=]{20,}/g, // Atlassian API token
];
const URL_CREDS = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#@:"'<>]*:[^\s/?#@"'<>]+@/gi;
export function redact(text) {
  let out = String(text ?? '').replace(URL_CREDS, '$1[REDACTED]@');
  for (const re of SECRET_RES) out = out.replace(re, '[REDACTED]');
  return out;
}

// ---------- Search query ----------
/** Free text → FTS5 query. Each word is a prefix search; two forms for Turkish ı/i. `any`: one of the words is enough. */
export function ftsQuery(q, any = false) {
  const words = String(q || '').toLocaleLowerCase('tr').split(/\s+/)
    .map((w) => (w.match(/[\p{L}\p{N}_]+/gu) || []).join(' ')).filter((w) => w.length >= 2).slice(0, 8);
  const quote = (w) => `"${w.replace(/"/g, '""')}"*`;
  const parts = words.map((w) => {
    const forms = [...new Set([w, w.replace(/ı/g, 'i'), w.replace(/i/g, 'ı')])];
    return forms.length > 1 ? `(${forms.map(quote).join(' OR ')})` : quote(w);
  });
  return parts.join(any ? ' OR ' : ' ');
}
const terms = (q) => foldText(q).split(/[^\p{L}\p{N}_]+/u).filter((t) => t.length >= 2).slice(0, 8);

// ---------- Projects ----------
function projectByName(v) {
  if (!v) return null;
  const all = projectsRepo.list();
  const f = foldText(v);
  return all.find((p) => p.id === v) || all.find((p) => foldText(p.name) === f) || all.find((p) => foldText(p.name).includes(f)) || null;
}
/** Project of an archive record: the AI Office session's project if it is one, otherwise from folder rules (same rule as sessions) */
export function projectOfRecord(r, ctx) {
  if (r.office_id) { const s = sessionsRepo.get(r.office_id); if (s) return s.project_id || null; }
  return matchPath(r.cwd, null, ctx) || r.project_id || null;
}
const projName = (id) => (id ? projectsRepo.get(id)?.name || null : null);
export const sourceLabel = (r) => { try { return JSON.parse(r.sources).map((s) => s.label.split(' · ')[0]).filter((x, i, a) => a.indexOf(x) === i).join(', '); } catch { return r.provider; } };

// ---------- Conversations ----------
/** Message: by id from the archive record's message list (opens a single record) */
function messageOf(archiveId, messageId) {
  if (!messageId) return null;
  const row = db.prepare(`SELECT json_extract(value, '$.role') role, json_extract(value, '$.ts') ts FROM archive_sessions, json_each(archive_sessions.messages)
    WHERE archive_sessions.id = ? AND json_extract(value, '$.id') = ?`).get(archiveId, messageId);
  return row || null;
}
export function searchConversations({ query, project = null, days = null, exclude = null, limit = 5 }) {
  const ctx = rulesContext();
  const since = days ? Date.now() - days * 86_400_000 : 0;
  const run = (match) => {
    if (!match) return [];
    try {
      return db.prepare(`SELECT archive_id, message_id, bm25(archive_search) score, snippet(archive_search, 2, '«', '»', '…', 24) snip
        FROM archive_search WHERE archive_search MATCH ? ORDER BY score LIMIT 400`).all(match);
    } catch { return []; }
  };
  const meta = db.prepare('SELECT id, provider, provider_sid, title, cwd, project_id, office_id, updated_at, sources FROM archive_sessions WHERE id = ?');
  const recent = Date.now() - 3 * 60_000;
  const out = [], seen = new Set();
  for (const match of [ftsQuery(query), ftsQuery(query, true)]) {
    // Best message match per session (title row only if no message matches; "read around" needs msg)
    const hits = run(match), best = new Map();
    for (const h of hits) { const b = best.get(h.archive_id); if (!b || (!b.message_id && h.message_id)) best.set(h.archive_id, h); }
    for (const h of best.values()) {
      if (out.length >= limit) break;
      if (seen.has(h.archive_id)) continue;
      const r = meta.get(h.archive_id);
      if (!r) continue;
      // The searching session itself: the whole record if its id is known, otherwise messages from the last few minutes
      if (exclude && (r.provider_sid === exclude || r.office_id === exclude)) { seen.add(h.archive_id); continue; }
      if (since && r.updated_at < since) continue;
      const pid = projectOfRecord(r, ctx);
      if (project && pid !== project) continue;
      const m = messageOf(r.id, h.message_id);
      if (!exclude && m?.ts && m.ts > recent) continue;
      seen.add(h.archive_id);
      out.push({ id: r.id, msg: h.message_id || null, office_id: r.office_id || null, title: r.title, cwd: r.cwd, project: projName(pid), tool: sourceLabel(r),
        updated_at: r.updated_at, role: m?.role || (h.message_id ? null : 'title'), ts: m?.ts || null, snip: redact(h.snip.replace(/\s+/g, ' ')) });
    }
    if (out.length >= limit) break;
  }
  return out;
}

// ---------- Notes ----------
const noteCache = new Map(); // path → { mtime, text }
function noteText(file) {
  let st; try { st = fs.statSync(file); } catch { return null; }
  const c = noteCache.get(file);
  if (c && c.mtime === st.mtimeMs) return c;
  let text = ''; try { text = fs.readFileSync(file, 'utf8').slice(0, 400_000); } catch { return null; }
  const v = { mtime: st.mtimeMs, text, folded: text.split('\n').map(foldText) };
  noteCache.set(file, v);
  return v;
}
export function searchNotes({ query, files, limit = 3 }) {
  const ts = terms(query);
  if (!ts.length) return [];
  const out = [];
  for (const f of files) {
    const n = noteText(f.path);
    if (!n) continue;
    const found = new Set(); let best = -1, bestHits = 0;
    n.folded.forEach((line, i) => {
      const hits = ts.filter((t) => line.includes(t));
      hits.forEach((t) => found.add(t));
      if (hits.length > bestHits) { bestHits = hits.length; best = i; }
    });
    if (!found.size || best < 0) continue;
    const lines = n.text.split('\n');
    const snip = lines.slice(Math.max(0, best - 1), best + 2).join('\n').slice(0, 500);
    out.push({ path: f.path, line: best + 1, score: found.size * 10 + bestHits, mtime: n.mtime, project: f.project || null, snip: redact(snip) });
  }
  return out.sort((a, b) => b.score - a.score || b.mtime - a.mtime).slice(0, limit);
}

// ---------- Tools ----------
export const TOOLS = [
  {
    name: 'search_memory',
    title: 'Search past work',
    description: "Search the user's past work across all projects and tools: their notes (CLAUDE.md, AGENTS.md, Claude's memory files) and past conversations (Claude Code, Codex, Claude Desktop, AI Office), including sessions opened in other folders. Use it when the user refers to earlier work, a decision, a fix, a system or a name that is not in your current context (\"like last time\", \"how did we…\", \"the X lambda\"), before asking them to explain or guessing. It is a keyword search: pass a few distinctive words (names, table or function names, error text), not a whole sentence; if nothing comes back, try other words, synonyms or the other language (Turkish/English). Results are short excerpts with ids; use read_session or read_note for more. Tell the user which session or file you used.",
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'A few distinctive keywords' },
        project: { type: 'string', description: 'Optional: limit to one AI Office project (name or id; see list_projects)' },
        days: { type: 'integer', description: 'Optional: only conversations active in the last N days' },
        kind: { type: 'string', enum: ['all', 'notes', 'conversations'], description: 'Default all' },
      },
      required: ['query'],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'read_session',
    title: 'Read a past conversation',
    description: 'Read messages of a past conversation found with search_memory: the messages around a hit (pass its msg id), or the start or the end of the conversation. Tool outputs are shortened and secrets are masked.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Conversation id from search_memory' },
        around: { type: 'string', description: 'Optional: msg id from search_memory; shows the messages around it' },
        from: { type: 'string', enum: ['start', 'end'], description: 'Without around: read from the start or the end (default end)' },
        count: { type: 'integer', description: 'How many messages (default 12, at most 40)' },
      },
      required: ['id'],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'read_note',
    title: 'Read a note file',
    description: "Read one of the user's note files found with search_memory (CLAUDE.md, AGENTS.md, Claude memory files). Only files that search_memory can return are readable.",
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path from search_memory (~ is fine)' },
        line: { type: 'integer', description: 'Optional: start near this line' },
      },
      required: ['path'],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'list_projects',
    title: 'List projects',
    description: "List the user's projects in AI Office with their main folders, to narrow search_memory to one project.",
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
];
export const INSTRUCTIONS = "AI Office keeps the user's past conversations and notes from all projects and tools. When the user refers to earlier work, a decision or a system you don't know, call search_memory with a few keywords before asking or guessing, then read_session / read_note for detail. Cite what you used.";

/** Sync is awaited but for at most `ms`; then search with what is there (sync continues in the background, ready for the next search) */
async function fresh(skip, ms = 1000) {
  await Promise.race([quickSync({ skip }), new Promise((r) => setTimeout(r, ms))]);
}

/**
 * Tool call. `deps.noteFiles(projectId|null)`: note files to search [{path, project}];
 * `deps.projects()`: [{id, name, folder}]. `ctx`: { session, client }.
 */
/** Search on the Memory page: the same functions as the MCP search_memory (the user sees what agents see); no request to MCP, nothing logged */
export async function findMemory(query, deps) {
  const q = String(query || '').trim().slice(0, 300);
  if (!q) return { notes: [], convs: [] };
  await fresh(null);
  return { notes: searchNotes({ query: q, files: deps.noteFiles(null), limit: 30 }), convs: searchConversations({ query: q, limit: 20 }) };
}

export async function callTool(name, args = {}, deps, ctx = {}) {
  const t0 = Date.now();
  let text;
  if (name === 'search_memory') text = await toolSearch(args, deps, ctx);
  else if (name === 'read_session') text = await toolReadSession(args, ctx);
  else if (name === 'read_note') text = toolReadNote(args, deps);
  else if (name === 'list_projects') text = toolProjects(deps);
  else throw Object.assign(new Error(`Unknown tool: ${name}`), { code: -32602 });
  const q = name === 'search_memory' ? args.query : name === 'read_session' ? args.id : name === 'read_note' ? args.path : null;
  db.prepare('INSERT INTO mcp_calls (ts, tool, client, session, query, chars, ms) VALUES (?,?,?,?,?,?,?)')
    .run(Date.now(), name, ctx.client || null, ctx.session || null, q ? String(q).slice(0, 200) : null, text.length, Date.now() - t0);
  return text;
}

async function toolSearch(args, deps, ctx) {
  const query = String(args.query || '').trim().slice(0, 300);
  if (!query) return 'Pass a few keywords in query.';
  const kind = ['notes', 'conversations'].includes(args.kind) ? args.kind : 'all';
  let pid = null;
  if (args.project) {
    const p = projectByName(String(args.project));
    if (!p) return `No project called "${args.project}". Call list_projects to see the names.`;
    pid = p.id;
  }
  const days = Number(args.days) > 0 ? Math.min(3650, Math.round(Number(args.days))) : null;
  if (kind !== 'notes') await fresh(ctx.session);
  const notes = kind === 'conversations' ? [] : searchNotes({ query, files: deps.noteFiles(pid) });
  const convs = kind === 'notes' ? [] : searchConversations({ query, project: pid, days, exclude: ctx.session || null });
  if (!notes.length && !convs.length) return `Nothing found for "${query}"${pid ? ` in ${projName(pid)}` : ''}. Try other keywords, a synonym, or the other language.`;
  const out = [];
  let used = 0;
  const add = (s) => { if (used + s.length > SEARCH_CHARS) return false; out.push(s); used += s.length; return true; };
  if (notes.length) {
    add(`Notes (${notes.length}):`);
    notes.forEach((n, i) => add(`${i + 1}. ${short(n.path)}:${n.line}${n.project ? ` · ${n.project}` : ''} · edited ${day(n.mtime)}\n${n.snip.split('\n').map((l) => `   ${l}`).join('\n')}`));
  }
  if (convs.length) {
    add(`${notes.length ? '\n' : ''}Conversations (${convs.length}):`);
    convs.forEach((c, i) => add(`${i + 1}. "${c.title}" · ${c.tool} · last active ${day(c.updated_at)}${c.project ? ` · ${c.project}` : ''}${c.cwd ? ` · ${short(c.cwd)}` : ''}\n   id: ${c.id}${c.msg ? ` · msg: ${c.msg}` : ''}${c.role && c.role !== 'title' ? ` (${c.role}${c.ts ? `, ${when(c.ts)}` : ''})` : ''}\n   ${c.snip}`));
  }
  add('\nMore: read_session {id, around: msg} · read_note {path, line}.');
  return out.join('\n');
}

const CUT = { user: 2000, assistant: 2000, tool: 300, result: 500 };
async function toolReadSession(args, ctx) {
  const id = String(args.id || '').trim();
  if (!/^[a-f0-9]{8,64}$/.test(id)) return 'Pass the id from search_memory.';
  let row = db.prepare('SELECT * FROM archive_sessions WHERE id = ?').get(id);
  if (!row && id.length < 32) row = db.prepare('SELECT * FROM archive_sessions WHERE id LIKE ?').get(`${id}%`);
  if (!row) return `No conversation with id ${id}. Search again with search_memory.`;
  if (ctx.session && row.provider_sid === ctx.session) return 'That is this conversation; it is already in your context.';
  const msgs = JSON.parse(row.messages);
  const count = Math.max(1, Math.min(40, Number(args.count) || 12));
  let start;
  const at = args.around ? msgs.findIndex((m) => m.id === args.around) : -1;
  if (at >= 0) start = Math.max(0, at - Math.floor(count / 2));
  else start = args.from === 'start' ? 0 : Math.max(0, msgs.length - count);
  const slice = msgs.slice(start, start + count);
  const head = `"${row.title}" · ${sourceLabel(row)} · ${short(row.cwd) || 'no folder'} · ${msgs.length} messages · last active ${day(row.updated_at)}\nShowing ${start + 1}–${start + slice.length}${at >= 0 ? ' (around the hit)' : ''}.`;
  const out = [head];
  let used = head.length;
  for (const m of slice) {
    const lim = CUT[m.role] || 800;
    const body = m.text.length > lim ? `${m.text.slice(0, lim)}… [${m.text.length - lim} more characters]` : m.text;
    const s = `\n[${m.role}${m.ts ? ` · ${when(m.ts)}` : ''}${m.id === args.around ? ' · HIT' : ''}]\n${redact(body)}`;
    if (used + s.length > READ_CHARS) { out.push('\n[Stopped here to keep the answer short; ask for fewer messages or move with around.]'); break; }
    out.push(s); used += s.length;
  }
  return out.join('\n');
}

function toolReadNote(args, deps) {
  const want = String(args.path || '').trim().replace(/^~(?=\/)/, HOME);
  const f = deps.noteFiles(null).find((x) => x.path === want);
  if (!f) return 'Only note files returned by search_memory can be read here.';
  const n = noteText(f.path);
  if (!n) return 'The file cannot be read now.';
  const lines = n.text.split('\n');
  const from = Math.max(0, (Number(args.line) || 1) - 1 - 10);
  const out = [`${short(f.path)} · ${lines.length} lines · edited ${day(n.mtime)}`];
  let used = out[0].length;
  for (let i = from; i < lines.length; i++) {
    const s = `${i + 1}: ${lines[i]}`;
    if (used + s.length > READ_CHARS) { out.push(`[Stopped at line ${i}; pass line: ${i + 1} to read on.]`); break; }
    out.push(s); used += s.length + 1;
  }
  return redact(out.join('\n'));
}

function toolProjects(deps) {
  const ps = deps.projects();
  if (!ps.length) return 'No projects yet. search_memory without project searches everything.';
  return ps.map((p) => `- ${p.name}${p.folder ? ` · ${short(p.folder)}` : ''} (id ${p.id})`).join('\n');
}

// ---------- HTTP entry ----------
/**
 * /mcp has no key; instead these conditions (MCP's "validate Origin, bind to localhost only" advice):
 * request from this Mac (127.0.0.1 / ::1), Host exactly 127.0.0.1:<port> or localhost:<port> (DNS rebinding), no Origin header
 * (browsers add Origin to cross-site POSTs; MCP clients don't), JSON body (a browser cannot send JSON without a preflight).
 * Programs on this Mac can already read the records and ~/.ai-office/token from disk, so a key protected nothing here.
 * Returns null if allowed, otherwise [status code, message].
 */
export function mcpGuard({ remote, host, origin, contentType }, port) {
  const ip = String(remote || '').replace(/^::ffff:/, '');
  if (ip !== '127.0.0.1' && ip !== '::1') return [403, 'Memory search answers only to sessions on this Mac'];
  if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(String(host || ''))) return [403, 'Unknown host'];
  if (origin) return [403, 'Browsers cannot use memory search'];
  if (!/^application\/json\b/i.test(String(contentType || ''))) return [415, 'Send JSON'];
  return null;
}
/** The tool doing the search (HTTP has no identity): from the User-Agent */
export const clientOf = (ua = '') => (/claude/i.test(ua) ? 'Claude Code' : /codex/i.test(ua) ? 'Codex' : ua ? String(ua).slice(0, 40) : null);

// ---------- JSON-RPC (MCP) ----------
const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
/** A single JSON-RPC message; returns null for a notification (no id) */
export async function handleRpc(msg, deps, ctx) {
  if (!msg || typeof msg !== 'object') return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } };
  const { id, method, params = {} } = msg;
  if (id === undefined || id === null) return null; // notification (notifications/initialized etc.)
  const ok = (result) => ({ jsonrpc: '2.0', id, result });
  try {
    if (method === 'initialize') {
      const v = PROTOCOLS.includes(params.protocolVersion) ? params.protocolVersion : PROTOCOLS[1];
      return ok({ protocolVersion: v, capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'ai-office', title: 'AI Office memory', version: deps.version || '0' }, instructions: INSTRUCTIONS });
    }
    if (method === 'ping') return ok({});
    if (method === 'tools/list') return ok({ tools: TOOLS });
    if (method === 'tools/call') {
      const text = await callTool(params.name, params.arguments || {}, deps, ctx);
      return ok({ content: [{ type: 'text', text }] });
    }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
  } catch (e) {
    if (e.code === -32602) return { jsonrpc: '2.0', id, error: { code: -32602, message: e.message } };
    console.error('mcp:', e);
    return ok({ content: [{ type: 'text', text: `AI Office could not answer: ${e.message}` }], isError: true });
  }
}

/** Last N days: calls per tool and approximate tokens returned */
export function mcpStats(days = 7) {
  const since = Date.now() - days * 86_400_000;
  const rows = db.prepare('SELECT tool, count(*) n, sum(chars) chars FROM mcp_calls WHERE ts >= ? GROUP BY tool').all(since);
  const sessions = db.prepare('SELECT count(DISTINCT session) n FROM mcp_calls WHERE ts >= ? AND session IS NOT NULL').get(since).n;
  const last = db.prepare('SELECT ts, tool, client, query, chars FROM mcp_calls ORDER BY ts DESC LIMIT 8').all();
  const calls = rows.reduce((s, r) => s + r.n, 0), chars = rows.reduce((s, r) => s + (r.chars || 0), 0);
  return { days, calls, sessions, tokens: tokensOf(chars), by_tool: rows.map((r) => ({ tool: r.tool, calls: r.n, tokens: tokensOf(r.chars || 0) })), last: last.map((r) => ({ ...r, tokens: tokensOf(r.chars) })) };
}

// ---------- Background sync (only while connected; no model) ----------
// Claude Code deletes old records after 30 days: copied hourly even if no search happens.
let timer = null;
export const memoryOn = () => settingsRepo.all().memory_mcp === '1';
export function startMemorySync() {
  if (timer) return;
  const tick = () => { if (memoryOn()) quickSync().catch(() => {}); };
  setTimeout(tick, 20_000);
  timer = setInterval(tick, 60 * 60_000);
}
