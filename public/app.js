// AI Office client — a single dependency-free file.
const $ = (s, r = document) => r.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const icon = (n, cls = '') => `<svg class="svg ${cls}"><use href="#i-${n}"/></svg>`;
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
  del(k) { try { localStorage.removeItem(k); } catch { /* private mode */ } },
};

// Theme: Dark (default, War Room navy) or Light; applies to all pages, preference stored on the device
const theme = () => (document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light');
function setTheme(t) {
  document.documentElement.dataset.theme = t;
  store.set('aio-theme', t);
  syncBarColor();
  // Grid panes and the War Room window are separate pages: switch them to the same theme too
  document.querySelectorAll('iframe.pane-frame').forEach((f) => { try { f.contentDocument.documentElement.dataset.theme = t; } catch { /* not loaded */ } });
}
window.addEventListener('storage', (e) => { if (e.key === 'aio-theme') { document.documentElement.dataset.theme = e.newValue === 'dark' ? 'dark' : 'light'; syncBarColor(); } });
/**
 * On iPhone, make the status bar (theme-color) match the color at the very top of the page so the glow isn't cut off by a white band.
 * Colors measured on a phone: darker glow on Home, light blue on other pages, navy session page header on phones.
 */
function syncBarColor() {
  let route = ''; try { route = state.route; } catch { /* no state yet */ }
  const c = theme() === 'dark' ? '#040a30' : route === 'session' && matchMedia('(max-width: 860px)').matches ? '#0c1940' : route === 'home' ? '#bddff1' : '#ebf4fa';
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', c);
  // White clock over the session page's navy header
  document.querySelector('meta[name="apple-mobile-web-app-status-bar-style"]')?.setAttribute('content', c === '#040a30' || c === '#0c1940' ? 'black' : 'default');
}

// Left menu defaults to an icon strip (name shows on hover); the button below the strip pins the menu open, preference on the device (`aio-nav2`).
// The old `aio-nav` key is ignored: the menu was always a strip for a long time, so an old "full" preference must not open it by itself.
function setNavMin(min) {
  document.documentElement.classList.toggle('nav-min', min);
  syncNavRail();
  const t = document.querySelector('.nav-toggle');
  if (t) t.setAttribute('aria-label', min ? 'Open the menu' : 'Collapse the menu');
}
function syncNavRail() { document.documentElement.classList.toggle('nav-rail', document.documentElement.classList.contains('nav-min')); }
setNavMin(store.get('aio-nav2') !== 'open');

const PROVIDERS = {
  claude: { name: 'Claude', mark: 'CLA', color: 'var(--p-claude)', agent: 'Claude Code', maker: 'Anthropic' },
  openai: { name: 'ChatGPT', mark: 'GPT', color: 'var(--p-openai)', agent: 'Codex', maker: 'OpenAI' },
  gemini: { name: 'Gemini', mark: 'Ge', color: 'var(--p-gemini)', agent: 'Gemini CLI', maker: 'Google' },
  kimi: { name: 'Kimi', mark: 'Ki', color: 'var(--p-kimi)', agent: 'Kimi Code', maker: 'Moonshot AI' },
};
const STATUS = { running: 'Working', waiting: 'Needs approval', idle: 'Ready', closed: 'Ready', limited: 'Limit reached', error: 'Error' };
const CLAUDE_MODES = { default: 'Ask before actions', acceptEdits: 'Auto-accept edits', auto: 'Auto (safe actions)', plan: 'Plan only' };
const CODEX_SANDBOX = { 'read-only': 'Read only', 'workspace-write': 'Edit workspace', 'danger-full-access': 'Full access' };
const GEMINI_MODES = { default: 'Ask before actions', autoEdit: 'Auto-accept edits', yolo: 'Allow everything', plan: 'Plan only (read-only)' };
const KIMI_MODES = { default: 'Ask before actions', auto: 'Auto (safe actions)', yolo: 'Allow everything', plan: 'Plan only (read-only)' };
// Agents with a permission mode (Codex has a sandbox instead)
const PERM_MODES = { claude: CLAUDE_MODES, gemini: GEMINI_MODES, kimi: KIMI_MODES };
// Where the session was opened outside AI Office (places.js finds it in the tools' records)
const ORIGINS = { terminal: ['Terminal', 'terminal'], vscode: ['VS Code', 'code'], desktop: ['Desktop', 'laptop'], app: ['Other app', 'layers'] };
/** Name of the app it was opened in (empty for sessions opened in AI Office and imported ones): if opened in another app, that app's name (Conductor, AI Office…) */
const originName = (s) => (s.origin === 'app' ? s.app || 'Other app' : ORIGINS[s.origin]?.[0] || '');

const state = {
  token: store.get('aio-token'),
  route: 'home',
  sessionId: null,
  data: null, // /api/overview
  acctStatus: {}, // accountId -> status
  q: '', results: null, provFilter: 'all', projFilter: 'all',
  connTab: 'accounts',
  stream: null, lastSeq: 0, tools: new Map(), perms: new Map(),
  current: null,
  officeView: store.get('aio-office-view') === 'session' ? 'session' : 'project', // By project (default) | By session
  projectId: null, // open project page (__none = sessions without a project)
  lastResults: '',
  memTab: ['overview', 'archive', 'decisions', 'notes', 'files'].includes(store.get('aio-mem-v2-tab')) ? store.get('aio-mem-v2-tab') : 'overview', // Main memory: Notes | Files // last state of the By session list (so the list doesn't empty and the scroll doesn't jump on refresh)
};

// A pane of the 4-up view: same app, a single session only (no menu, shelf or back button)
const EMBED = new URLSearchParams(location.search).has('pane');
if (EMBED) document.documentElement.classList.add('embed');

if (EMBED) window.addEventListener('message', (e) => {
  if (e.origin !== location.origin || e.source !== parent || e.data?.type !== 'pane-event' || e.data.sid !== state.sessionId) return;
  onStreamEvent(e.data.sid, e.data.ev);
});

// ---------- API ----------
async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${state.token}` },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  if (res.status === 401) { logout(); throw new Error('Unauthorized'); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { status: res.status, data });
  return data;
}

/**
 * SSE over fetch (EventSource can't send headers).
 * The server sends a keep-alive line every 20 s; if nothing arrives for 60 s the connection is considered dead (Mac sleep, phone in background, network change:
 * the read used to wait forever without an error) and an error is thrown so the caller reconnects.
 */
const SSE_STALL_MS = 60_000;
async function sse(path, onEvent, signal) {
  const ctrl = new AbortController();
  const stop = () => ctrl.abort();
  signal?.addEventListener('abort', stop, { once: true });
  let stalled = false, timer;
  const arm = () => { clearTimeout(timer); timer = setTimeout(() => { stalled = true; ctrl.abort(); }, SSE_STALL_MS); };
  try {
    arm();
    const res = await fetch(path, { headers: { Authorization: `Bearer ${state.token}` }, signal: ctrl.signal });
    if (!res.ok) { const e = new Error(`HTTP ${res.status}`); e.status = res.status; throw e; }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      arm();
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
        const line = chunk.split('\n').find((l) => l.startsWith('data: '));
        if (line) onEvent(JSON.parse(line.slice(6)));
      }
    }
  } catch (e) {
    if (stalled && !signal?.aborted) throw Object.assign(new Error('Stream stalled'), { stalled: true });
    throw e;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  }
}

// ---------- Helpers ----------
function toast(text, ok = true, action = null) {
  const el = document.createElement('div');
  el.className = 'toast ink';
  el.innerHTML = `${icon(ok ? 'check' : 'alert')}<span>${esc(text)}</span>`;
  if (action) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'btn sm toast-act'; b.textContent = action.label;
    b.onclick = () => { el.remove(); action.fn(); };
    el.append(b);
  }
  $('#toasts').append(el);
  setTimeout(() => el.remove(), action ? 7000 : 3600);
}
function ago(ms) {
  if (!ms) return '';
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 60) return 'now';
  if (s < 3600) return `${Math.floor(s / 60)} m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 86400 * 7) return `${Math.floor(s / 86400)} d ago`;
  return new Date(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
}
// Paths use / on Mac and \ on Windows (depending on the server's OS); the helpers handle both
const lastSep = (p) => Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
const under = (p, dir) => !!p && !!dir && (p.startsWith(`${dir}/`) || p.startsWith(`${dir}\\`));
const home = (p) => {
  const h = state.data?.home;
  if (p && h && (p === h || under(p, h))) return `~${p.slice(h.length)}`;
  return (p || '').replace(/^\/Users\/[^/]+/, '~');
};
const base = (p) => (p ? p.split(/[\\/]/).filter(Boolean).pop() : '');
const acct = (id) => state.data?.accounts.find((a) => a.id === id);
// Own logos for Claude and ChatGPT, a letter for the others
const PROV_LOGO = { claude: 'logo-claude', openai: 'logo-openai' };
const provMark = (p) => `<span class="prov-mark prov-${esc(p)}" style="background:${PROVIDERS[p]?.color || 'var(--dim)'}" title="${esc(PROVIDERS[p]?.name || p)}">${PROV_LOGO[p] ? `<svg aria-hidden="true"><use href="#i-${PROV_LOGO[p]}"/></svg>` : PROVIDERS[p]?.mark || '?'}</span>`;
function provChip(accountId, withLabel = true) {
  const a = acct(accountId);
  if (!a) return '';
  return `<span class="prov">${provMark(a.provider)}<span>${PROVIDERS[a.provider].name}</span>${withLabel ? `<small>· ${esc(a.label)}${a.auth === 'api' ? ' (API)' : ''}</small>` : ''}</span>`;
}
// ---------- Models ----------
const modelCache = {}; // accountId -> { list, default }
async function getModels(accountId) {
  if (!modelCache[accountId]) {
    modelCache[accountId] = api(`/api/accounts/${accountId}/models`)
      .catch(() => ({ list: [], default: null }))
      .then((m) => { (state.models ||= {})[accountId] = m; return m; });
  }
  return modelCache[accountId];
}
/** Label of the "Default" option: includes the name of the account's default model. */
function defaultModelLabel(m) {
  const d = m?.list?.find((x) => x.value === 'default');
  if (d) {
    // "Opus 5.5 · Best for…" or "Use the default model (currently Opus 5.5)" → "Opus 5.5"
    const cur = (d.description || '').match(/currently ([^)]+)\)/);
    return `Default (${cur ? cur[1] : (d.description || '').split(' · ')[0] || 'recommended'})`;
  }
  const c = m?.default && m.list.find((x) => x.value === m.default);
  return c ? `Default (${c.label})` : 'Default';
}
function modelOptions(m, selected) {
  const list = (m?.list || []).filter((x) => x.value !== 'default');
  return `<option value="">${esc(defaultModelLabel(m))}</option>${list.map((x) => `<option value="${esc(x.value)}" ${x.value === selected ? 'selected' : ''} title="${esc(x.description || '')}">${esc(x.label)}${x.description && x.label.length < 8 ? ` · ${esc(x.description.split(' · ')[0])}` : ''}</option>`).join('')}`;
}
function modelName(accountId, value) {
  if (!value) return 'Default';
  const m = state.models?.[accountId];
  return m?.list?.find((x) => x.value === value)?.label || value;
}

const project = (id) => (id ? state.data?.projects?.find((p) => p.id === id) || state.data?.archivedProjects?.find((p) => p.id === id) : null);
/**
 * Archived projects go to a separate list: the menu, Home cards and project pickers don't see them. Their sessions (except those awaiting approval or running)
 * count as archived, i.e. they appear in War Room → Archived. The server brings the project back automatically when a new session is opened in it after archiving.
 */
function splitProjects(d) {
  const all = [...(d.projects || []), ...(d.archivedProjects || [])];
  d.archivedProjects = all.filter((p) => p.archived_at);
  d.projects = all.filter((p) => !p.archived_at);
  const off = new Set(d.archivedProjects.map((p) => p.id));
  for (const s of d.sessions || []) if (off.has(s.project_id) && !s.archived && !['running', 'waiting'].includes(s.live || s.status)) { s.archived = 1; s.projArchived = true; }
  // Project that came back by itself (new session opened): notify once
  if (state.prevArchived) for (const id of state.prevArchived) if (!off.has(id) && !state.unarchiving?.delete(id)) { const p = d.projects.find((x) => x.id === id); if (p) toast(`${p.name} is back from the archive: a new session started there`); }
  state.prevArchived = off;
}
const projTag = (id) => { const p = project(id); return p ? `<span class="proj-tag" style="color:${p.color}">${esc(p.name)}</span>` : ''; };
const starBtn = (s) => `<button class="btn sm icon ghost star ${s.pinned ? 'on' : ''}" type="button" data-star="${s.id}" aria-pressed="${!!s.pinned}" aria-label="${s.pinned ? 'Unpin' : 'Pin'}" title="${s.pinned ? 'Unpin' : 'Pin'}">${icon(s.pinned ? 'star-fill' : 'star', 'sm')}</button>`;
const statusPill = (s) => `<span class="status ${s}"${s==='limited'?' title="Paused because the account usage limit was reached. Retry after the limit resets or switch accounts."':''}>${s==='limited'?icon('clock','sm'):'<span class="dot"></span>'}${STATUS[s] || s}</span>`;
const modeLabel = (s) => (s.mode === 'chat' ? 'Chat' : PROVIDERS[s.provider]?.agent || 'Agent');
// Session id: Claude session id / Codex thread id (otherwise the app's own id); shown short, clicking copies the full id
const sidOf = (s) => s.provider_sid || s.id;
const sidChip = (s) => sidOf(s) ? `<span class="sid" role="button" tabindex="0" data-copyid="${esc(sidOf(s))}" title="Session ID ${esc(sidOf(s))} (click to copy)">${icon('copy', 'sm')}${esc(sidOf(s).slice(0, 8))}</span>` : '';
const originTag = (s) => {
  const o = ORIGINS[s.origin], name = originName(s);
  if (!o) return '';
  const why = s.app === 'AI Office' ? 'Started in another AI Office on this Mac' : `Started in ${name}, outside AI Office`;
  return `<span class="r-origin" title="${esc(why)}">${icon(o[1], 'sm')}${esc(name)}</span>`;
};
/** Details → Started in: where the session was opened (AI Office, scheduled task, Terminal, VS Code, desktop app, another app, import) */
function startedIn(s) {
  if (s.origin === 'imported') return [icon('download', 'sm'), 'Imported into AI Office'];
  if (!ORIGINS[s.origin]) return [icon(s.schedule_id ? 'timer' : 'session', 'sm'), s.schedule_id ? 'AI Office · scheduled task' : 'AI Office'];
  if (s.origin === 'desktop') return [icon('laptop', 'sm'), `${PROVIDERS[s.provider]?.name || ''} desktop app`.trim()];
  if (s.app === 'AI Office') return [icon('layers', 'sm'), 'Another AI Office on this Mac'];
  return [icon(ORIGINS[s.origin][1], 'sm'), originName(s)];
}
/** Tooltip for the Sessions button in the session header: the session list on the right (most recent activity first, search, switching between them) */
const railTip = (on) => (on ? 'Hide the sessions list on the right' : 'Show your sessions on the right: latest first, with search, to jump between them');
// ---------- Versions: every version and copy is its own session, linked by id (s.ver from the server: n, kind, head / parent / next with today's titles) ----------
/** Old version: its work continued in a newer one */
const isOldVersion = (s) => !!s.moved_to;
/** Workspace → Sessions "Latest versions only": hide old versions everywhere (unless running or waiting) */
const latestOnly = () => store.get('aio-latest-only') === '1';
/** Lists: each version is its own row (Compare: the group is a single card, see the Compare section) */
const isCurrent = (s) => !cmpHidden(s) && (!isOldVersion(s) || !latestOnly() || ['waiting', 'running'].includes(s.live));
/** Counts and the grid: one per chain, its latest version */
const isLatest = (s) => !cmpHidden(s) && (!isOldVersion(s) || ['waiting', 'running'].includes(s.live));
/** Badge next to the title (v2, copy); clicking it shows every version */
function verBadge(s) {
  const v = s.ver; if (!v) return '';
  const copy = v.kind === 'copy' && v.n === 1;
  const tip = copy ? `Copy of “${v.parent_title}”${v.parent_n ? ` v${v.parent_n}` : ''}` : v.n === 1 ? 'First version' : `Version ${v.n} of “${v.head_title}”`;
  return `<span class="vbadge${copy ? ' copy' : ''}" role="button" tabindex="-1" data-vertree="${s.id}" data-tip="${esc(tip)}. Click to see all versions.">${icon(copy ? 'copy' : 'transfer', 'sm')}${copy ? 'copy' : `v${v.n}`}</span>`;
}
/** Where it came from, for the second line: the chain's first session if its name differs; for a copy, the session (and version) it was copied from */
function verFrom(s) {
  const v = s.ver; if (!v) return '';
  if (v.kind === 'copy' && v.n === 1) return `from ${v.parent_title || 'another session'}${v.parent_n ? ` v${v.parent_n}` : ''}`;
  return v.n > 1 && v.head_title && v.head_title !== s.title ? `from ${v.head_title}` : '';
}
/** Old version: "→ v3" (it continued there) */
const movedTag = (s) => (s.ver?.next_id ? `<span class="r-moved" title="Continued in v${s.ver.n + 1}${s.ver.next_title ? `: ${esc(s.ver.next_title)}` : ''}">→ v${s.ver.n + 1}</span>` : '');
/** Version button in the session header (and the Workspace window): opens the version tree */
const verButton = (s) => (s.ver ? `<button class="tool-pill ver-pill" type="button" data-vertree="${s.id}" title="Every version and copy of this work">${icon('transfer', 'sm')}${s.ver.kind === 'copy' && s.ver.n === 1 ? 'Copy' : `v${s.ver.n}`}${s.ver.next_id ? '<span class="vp-old"> · old</span>' : ''}${icon('down', 'sm')}</button>` : '');
/** Version tree: the chain from the first session, copies as branches under the version they came from. Click opens that session */
async function openVerTree(id) {
  let fam;
  try { fam = await api(`/api/sessions/${id}/family`); } catch (e) { toast(e.message, false); return; }
  if (!fam.length) return;
  const kids = new Map();
  for (const x of fam) if (x.parent_id) (kids.get(x.parent_id) || kids.set(x.parent_id, []).get(x.parent_id)).push(x);
  const ids = new Set(fam.map((x) => x.id)), rootNode = fam.find((x) => !x.parent_id || !ids.has(x.parent_id)) || fam[0];
  const cur = state.sessionId || state.wrOpen, seen = new Set();
  const node = (x, depth) => {
    if (seen.has(x.id)) return ''; seen.add(x.id);
    const v = x.ver, copy = x.parent_kind === 'copy' && (v?.n || 1) === 1, st = x.live || x.status;
    const state_ = x.moved_to ? `→ v${(v?.n || 1) + 1}` : x.live === 'waiting' ? 'needs you' : x.live === 'running' ? 'working' : '';
    const meta = [PROVIDERS[x.provider]?.agent || PROVIDERS[x.provider]?.name, copy && v?.parent_n ? `copied from v${v.parent_n}` : '', ago(x.created_at), x.archived ? 'archived' : '', project(x.project_id)?.name].filter(Boolean).join(' · ');
    const row = `<button type="button" class="vt-node${x.id === cur ? ' vt-me' : ''}${copy ? ' cp' : ''}${x.moved_to ? ' old' : ''}" data-verjump="${x.id}" style="--d:${depth}">
      <span class="vt-n">${copy ? 'copy' : `v${v?.n || 1}`}</span><span class="vt-t"><b>${esc(x.title || 'Untitled')}</b><small>${esc(meta)}</small></span>${state_ ? `<span class="vt-st st-${esc(st)}">${esc(state_)}</span>` : ''}</button>`;
    const ch = (kids.get(x.id) || []).sort((a, b) => a.created_at - b.created_at);
    return row + ch.filter((k) => k.parent_kind === 'copy').map((k) => node(k, depth + 1)).join('') + ch.filter((k) => k.parent_kind !== 'copy').map((k) => node(k, depth)).join('');
  };
  const body = node(rootNode, 0) + fam.filter((x) => !seen.has(x.id)).map((x) => node(x, 0)).join('');
  openSheet(`${sheetHead(`Versions of “${esc(rootNode.title || 'Untitled')}”`, 'Each version is its own session. They stay linked by session, so renaming one doesn’t break the chain.')}
    <div class="sheet-body vt-tree">${body}</div>
    <div class="sheet-foot"><span class="muted vt-foot">New version continues from the session you are in; Copy branches off.</span><button class="btn" type="button" data-close>Close</button></div>`);
}
// Version badge / button: opens the tree (before the row's own click, which would open the session); a tree row opens that version
document.addEventListener('click', (e) => {
  const t = e.target.closest?.('[data-vertree]');
  if (t) { e.preventDefault(); e.stopPropagation(); openVerTree(t.dataset.vertree); return; }
  const j = e.target.closest?.('[data-verjump]');
  if (j) { e.preventDefault(); e.stopPropagation(); closeSheet(); go('session', { session: j.dataset.verjump }); }
}, true);
const branchTag = (s) => (s.branch ? `<span class="r-branch" title="Git branch">${icon('branch', 'sm')}${esc(s.branch)}</span>` : '');
const effStatus = (s) => s.live || (s.status === 'running' || s.status === 'waiting' ? 'closed' : s.status);

/** Small, safe markdown: escape first, then limited formatting (code blocks, headings, tables, paragraphs). */
function md(src) {
  const parts = String(src).split(/```[\w+-]*\n?([\s\S]*?)```/g);
  let html = '';
  for (let i = 0; i < parts.length; i++) html += i % 2 ? `<pre><code>${esc(parts[i].replace(/\n$/, ''))}</code></pre>` : mdBlocks(parts[i]);
  return html;
}
const TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const tableCells = (row) => row.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
function mdBlocks(text) {
  const lines = text.split('\n');
  const isTableStart = (k) => lines[k]?.includes('|') && TABLE_SEP.test(lines[k + 1] || '');
  let out = '';
  for (let i = 0; i < lines.length;) {
    const l = lines[i];
    if (!l.trim()) { i++; continue; }
    // Table: header row + separator (|---|:---:|) + rows
    if (isTableStart(i)) {
      const head = tableCells(l);
      const align = tableCells(lines[i + 1]).map((c) => (c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : ''));
      const cell = (tag, c, k) => `<${tag}${align[k] ? ` style="text-align:${align[k]}"` : ''}>${inline(c)}</${tag}>`;
      const rows = [];
      for (i += 2; i < lines.length && lines[i].trim() && lines[i].includes('|'); i++) rows.push(tableCells(lines[i]));
      out += `<div class="md-table"><table><thead><tr>${head.map((c, k) => cell('th', c, k)).join('')}</tr></thead>
        <tbody>${rows.map((r) => `<tr>${head.map((_, k) => cell('td', r[k] ?? '', k)).join('')}</tr>`).join('')}</tbody></table></div>`;
      continue;
    }
    const h = l.match(/^(#{1,4})\s+(.*)$/);
    if (h) { out += `<h${h[1].length + 1}>${inline(h[2])}</h${h[1].length + 1}>`; i++; continue; }
    // Bullet list (- / * / 1.)
    if (/^\s*([-*]|\d+\.)\s+/.test(l)) {
      const ordered = /^\s*\d+\./.test(l);
      const items = [];
      while (i < lines.length && /^\s*([-*]|\d+\.)\s+/.test(lines[i])) {
        let item = lines[i++].replace(/^\s*([-*]|\d+\.)\s+/, '');
        while (i < lines.length && /^\s{2,}\S/.test(lines[i]) && !/^\s*([-*]|\d+\.)\s+/.test(lines[i])) item += `\n${lines[i++].trim()}`; // continuation line
        items.push(`<li>${inline(item)}</li>`);
      }
      out += ordered ? `<ol>${items.join('')}</ol>` : `<ul>${items.join('')}</ul>`;
      continue;
    }
    // Paragraph: up to a blank line, heading or table
    const para = [];
    while (i < lines.length && lines[i].trim() && !isTableStart(i) && !(para.length && (/^#{1,4}\s/.test(lines[i]) || /^\s*([-*]|\d+\.)\s+/.test(lines[i])))) para.push(lines[i++]);
    out += `<p>${inline(para.join('\n'))}</p>`;
  }
  return out;
}
function inline(s) {
  return esc(s)
    .replace(/`([^`\n]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/^#{1,4}\s+(.*)$/gm, '<strong>$1</strong>')
    .replace(/^(\s*)[-*] /gm, '$1• ')
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
}

// ---------- Sign-in ----------
// No key is asked on this Mac (server /api/local-key); other devices sign in with a Connect a device code or the main key.
// "Sign out" stops automatic re-sign-in in this tab (aio-out); when the key changes (401), the tab on the Mac signs in again silently.
function logout({ manual = false } = {}) {
  store.del('aio-token'); state.token = null;
  if (manual) sessionStorage.setItem('aio-out', '1');
  $('#app').hidden = true; $('#login').hidden = false;
  if (!manual) signInHere().then((ok) => { if (ok && !backToMockup()) start(); });
}
let localTry = null;
/**
 * On this Mac, get the main key from the server; false on another device or after a manual sign-out.
 * code: the one-time code `ai-office open` puts in the URL (#signin=…; used for key-less sign-in on Windows).
 */
function signInHere(code) {
  if (EMBED || (!code && sessionStorage.getItem('aio-out'))) return Promise.resolve(false);
  return (localTry ||= fetch('/api/local-key', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(code ? { code } : {}) })
    .then((r) => (r.ok ? r.json() : {}))
    .then((d) => { if (!d.token) return false; state.token = d.token; store.set('aio-token', d.token); return true; })
    .catch(() => false)
    .finally(() => { setTimeout(() => { localTry = null; }, 5000); })); // Avoid a 401 loop: at most one attempt every 5 s
}
$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  state.token = $('#token-input').value.trim();
  try { await api('/api/ping'); store.set('aio-token', state.token); if (!backToMockup()) start(); }
  catch { const er = $('#login-error'); er.textContent = 'That key did not work, or the server is unreachable.'; er.hidden = false; }
});
$('#code-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const c = $('#code-input').value.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (c) pairDevice(c);
});
// XXXX-XXXX format while typing (whether or not the pasted code has a dash)
$('#code-input').addEventListener('input', (e) => {
  const c = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
  e.target.value = c.length > 4 ? `${c.slice(0, 4)}-${c.slice(4)}` : c;
});
/** If a mockup link redirected to sign-in (server/index.js MOCKUP_GATE), go back there after sign-in; the cookie was set via /api/ping */
function backToMockup() {
  const back = store.get('aio-return'); store.del('aio-return');
  if (!back?.startsWith('/_mockups/')) return false;
  location.assign(back); return true;
}

// ---------- Menu ----------
const NAV = [
  { id: 'home', label: 'Home', icon: 'home' }, // Office removed; Home = former Overview
  { id: 'war', label: 'Workspace', icon: 'panes' }, // formerly War Room: tabs Projects · Sessions · Archived, no left channel column and no Live
  { id: 'session', label: 'Session', icon: 'session' }, // page of the most recently opened session (lastSessionId; otherwise New session)
  { id: 'plan', label: 'Plan', icon: 'todo' }, // To-do · Later · Scheduled tek sayfada (2026-12-01)
  { id: 'memory', label: 'Memory', icon: 'layers' },
  { id: 'artifacts', label: 'Artifacts', icon: 'artifact' }, // pages produced by sessions: those published on claude.ai and local HTML
  { id: 'skills', label: 'Skills', icon: 'bolt' }, // the tools' own skill folders
  { id: 'addons', label: 'Add-ons', icon: 'puzzle' }, // the person's or company's own pages; enabled ones listed below it
  { sep: 'Manage' },
  { id: 'connections', label: 'Settings', icon: 'gear' }, // Models & hosts and the old Settings in one page
  { id: 'guide', label: 'Guide', icon: 'book' }, // how to use it (now in the menu; previously only reachable from Get started)
]; // Rules (not built yet) is not in the menu. To-do is now a column of Plan; the To-do button on Home and adding with T remain.
state.navAddons = store.get('aio-nav-addons') !== '0';
document.addEventListener('click', (e) => {
  const f = e.target.closest?.('[data-navfold]'); if (!f) return;
  e.preventDefault(); e.stopPropagation();
  state.navAddons = !state.navAddons; store.set('aio-nav-addons', state.navAddons ? '1' : '0'); renderNav();
}, true);
document.addEventListener('keydown', (e) => { if ((e.key === 'Enter' || e.key === ' ') && e.target.matches?.('[data-navfold]')) { e.preventDefault(); e.stopPropagation(); e.target.click(); } }, true);
function waitingCount() {
  return (state.data?.sessions || []).filter(isWaiting).length;
}
function renderNav() {
  document.documentElement.classList.toggle('wr-route', state.route === 'warroom');
  syncBarColor();
  syncNavRail();
  const cur = state.route === 'session' ? 'session' : state.war ? 'war' : state.route === 'project' ? 'projects' : state.route; // Session is selected in the menu while in a session
  const w = waitingCount();
  // Enabled add-ons right under Add-ons (can be removed from the menu via their card)
  const addons = addonList().filter((a) => addonInMenu(a.id)).map((a, i, all) => ({ id: a.id, label: a.name, addon: a, last: i === all.length - 1 }));
  const items = NAV.flatMap((n) => (n.id === 'addons' ? [n, ...addons] : [n]));
  // Add-ons listed under Add-ons expand/collapse (aio-nav-addons on the device); when collapsed only the open page is shown. Always shown in the narrow menu (CSS).
  const fold = addons.length ? `<span class="nav-fold" role="button" tabindex="0" data-navfold aria-expanded="${state.navAddons}" aria-label="${state.navAddons ? 'Hide' : 'Show'} add-ons" data-tip="${state.navAddons ? 'Hide' : 'Show'} add-ons"></span>` : '';
  $('#nav-items').classList.toggle('nav-addons-closed', !state.navAddons);
  $('#nav-items').innerHTML = items.map((n) => n.sep
    ? `<div class="nav-sep"></div><div class="nav-label">${n.sep}</div>`
    : `<a class="nav-btn ${cur === n.id ? 'active' : ''}${n.addon ? ` nav-addon${n.last ? ' nav-addon-last' : ''}` : ''}${n.id === 'addons' && addons.length ? ' nav-has-addons' : ''}" href="#${n.id === 'session' && lastSessionId() ? `session-${lastSessionId()}` : n.id}" data-go="${n.id}" aria-label="${esc(n.label)}${n.addon ? ' (add-on)' : ''}">${n.addon ? addonIcon(n.addon) : icon(n.icon)}<span class="nav-t">${esc(n.label)}</span>${n.id === 'war' && w ? `<span class="count">${w}</span>` : ''}${n.addon && addonBadge(n.id) ? `<span class="count">${addonBadge(n.id)}</span>` : ''}${n.soon ? '<span class="soon">Soon</span>' : ''}${n.id === 'addons' ? fold : ''}</a>`).join('');
  // Phone: Home · Workspace · + · Plan · More (Search, Settings in More). Pending count on War Room.
  const tabs = [
    { id: 'home', label: 'Home', icon: 'home', on: cur === 'home' },
    { id: 'war', label: 'Workspace', icon: 'panes', badge: w, on: cur === 'war' },
    { fab: true },
    { id: 'plan', label: 'Plan', icon: 'todo', on: cur === 'plan' },
    { act: 'more', label: 'More', icon: 'menu', on: ['projects', 'memory', 'skills', 'addons', 'guide', 'connections'].includes(cur) || isAddon(cur) },
  ];
  $('#tabbar').innerHTML = tabs.map((t) => t.fab
    ? '<button type="button" data-act="new-task" aria-label="New session"><span class="fab">' + icon('plus', 'lg') + '</span></button>'
    : `<button type="button" class="${t.on ? 'on' : ''}" ${t.act ? `data-act="${t.act}"` : `data-go="${t.id}"`}>${icon(t.icon)}${t.label}${t.badge ? `<span class="badge">${t.badge}</span>` : ''}</button>`).join('');
}

// ---------- Routing ----------
const ROUTES = ['home', 'project', 'projects', 'plan', 'grid', 'warroom', 'memory', 'artifacts', 'skills', 'addons', 'connections', 'guide', 'session', 'compare'];
function go(route, opts = {}) {
  if (state.route === 'home' && route !== 'home') hmLeft(); // for "Since you left"
  if (route !== 'memory') mmFlow.full = false;
  // Old addresses (#sessions, #projects) are Office's two views; #project-<id> is the project page
  if (route === 'sessions') { state.wrProj = 'list'; store.set('aio-wr-sel', 'list'); route = 'warroom'; } // old address: War Room → All sessions
  // War Room: My Sessions and the project page with the channel list on the left (state.war). #war → Live board. Going to another page exits it;
  // a session or compare page opened from War Room goes back to War Room. Coming to My Sessions from the menu resets the board view to List.
  if (route === 'war') { state.war = true; route = 'projects'; } // Workspace from the menu: Projects tab (Live removed)
  else if (route === 'war-archived') { state.war = true; state.wrProj = 'archived'; route = 'warroom'; }
  else if (route === 'war-all') { state.war = true; if (['board', 'archived'].includes(state.wrProj)) state.wrProj = 'list'; route = 'warroom'; } // War Room → All sessions (separate address for the back button)
  // My Sessions and My Projects are not in the menu: the session list, project cards and project page always live inside War Room
  else if (opts.war || ['warroom', 'projects', 'project'].includes(route)) state.war = true;
  else if (route === 'war-projects') { state.war = true; route = 'projects'; } // War Room → Projects: My Projects cards with the channel list
  else if (!['project', 'session', 'compare'].includes(route) && state.war) { state.war = false; if (state.wrProj === 'board') state.wrProj = 'list'; }
  if (route === 'session' && state.route !== 'session') state.sessionBack = { route: state.route, project: state.projectId, war: !!state.war };
  // Project page: #project-<id>; My Projects if the project doesn't exist
  if (route === 'project') {
    const pid = opts.project || state.projectId;
    if (pid && (project(pid) || pid === '__none' || state.data?.archivedProjects?.some((p) => p.id === pid))) { if (pid !== state.projectId) { state.projTab = 'sessions'; state.pjArtPv = null; } state.projectId = pid; } else route = 'projects';
  }
  if (route === 'office' || route === 'overview') route = 'home'; // old addresses (Office removed, Overview renamed Home)
  if (route === 'days' || route === 'todo') route = 'plan'; // Days and To-do pages merged into Plan
  if (route === 'settings') { state.connTab = 'general'; route = 'connections'; } // old Settings page: now Settings → General (projects folder)
  if (!ROUTES.includes(route) && !isAddon(route)) route = 'home';
  if (route !== 'session') stopStream();
  if (!FRAME_ROUTES.includes(route)) stopGridStream();
  if (route !== state.route || route !== 'warroom') wrClose();
  if (route !== 'warroom') wrFocus(false);
  state.route = route;
  if (opts.session) state.sessionId = opts.session;
  if (opts.compare) state.compareId = opts.compare;
  const hash = route === 'session' ? `#session-${state.sessionId}` : route === 'project' ? `#project-${state.projectId}` : route === 'compare' ? `#compare-${state.compareId}` : route === 'projects' && state.war ? '#war-projects' : route === 'warroom' && state.war ? (state.wrProj === 'archived' ? '#war-archived' : '#war-all') : `#${route}`;
  // Page changes are added to browser history: on phones, swiping from the edge (and the browser's back button) goes back.
  // The first load and back/forward moves themselves don't write history; an embedded pane never does.
  if (location.hash !== hash) {
    if (opts.replace || EMBED) history.replaceState(null, '', hash);
    else history.pushState({ aio: 1 }, '', hash);
  }
  if (route !== 'session' && route !== 'project' && route !== 'compare') store.set('aio-route', route);
  render();
  $('#view').scrollTop = 0;
}
/** Switch view in Office (stays on the same page, scroll is kept). */
/** War Room → All sessions (search and the full list live here; ⌘K, Search, #sessions land here) */
function openAllSessions({ focus = false } = {}) {
  state.wrProj = 'list';
  if (focus) state.focusSearch = true;
  if (state.route !== 'warroom') go('warroom'); else render();
}
function setOfficeView(view, { focus = false } = {}) {
  state.officeView = view;
  store.set('aio-office-view', view);
  if (focus) state.focusSearch = true;
  if (state.route !== 'office') go('office'); else render();
}
function render() {
  renderNav();
  const inSession = state.route === 'session';
  document.body.classList.toggle('in-session', inSession);
  const v = $('#view');
  if (inSession) { openSession(state.sessionId); return; }
  // Keep the scroll position and the cursor in text fields on re-render (e.g. the 30 s refresh)
  const y = v.scrollTop;
  const act = document.activeElement;
  const focusId = act && v.contains(act) && act.id ? act.id : null;
  const sel = focusId && 'selectionStart' in act ? [act.selectionStart, act.selectionEnd] : null;
  const page = isAddon(state.route) ? viewAddon(state.route) : ({ home: viewOverview, project: viewProject, projects: viewProjects, plan: viewPlan, grid: viewGrid, warroom: viewWarRoom, connections: viewConnections, guide: viewGuide, artifacts: viewArtifacts, memory: viewMemory, skills: viewSkills, addons: viewAddons, compare: viewCompare }[state.route] || viewOverview)();
  v.innerHTML = state.war && ['warroom', 'project', 'projects'].includes(state.route) ? warShell(page) : page;
  syncPills(v);
  if (state.route === 'office' && state.officeView === 'session') afterSessions();
  if (state.route === 'connections' || state.route === 'office') loadStatuses();
  if (state.route === 'office') { loadPreviews(); loadBackground(); }
  if (state.route === 'project') loadBackground();
  if (state.route === 'warroom' || state.route === 'project') wrPaintHead();
  if (state.route === 'warroom' && state.focusSearch) { $('#wr-q')?.focus(); state.focusSearch = false; }
  if (state.route === 'home') afterOverview();
  if (state.route === 'compare') afterCompare();
  if (state.route === 'connections' && state.connTab === 'hosts') loadDevices();
  if (state.route === 'skills') afterSkills();
  if (isAddon(state.route) && addonOn(state.route)) afterAddon(state.route);
  // Files: reload from disk on every render (when the tab opens and on the 30 s refresh)
  if (state.route === 'memory') { if(libraryView==='conversations') loadArchive(); else { loadLibrary(); loadMemoryOverview(); } }
  v.scrollTop = y;
  noteUsage();
  if (focusId) { const el = document.getElementById(focusId); if (el) { el.focus({ preventScroll: true }); if (sel) try { el.setSelectionRange(...sel); } catch { /* non-selectable area */ } } }
}

async function refresh() {
  state.data = await api('/api/overview');
  splitProjects(state.data);
  // Bottom of the menu: this Mac's owner and name (the person who installed it)
  const owner = state.data.owner || '';
  $('#me-name').textContent = owner;
  $('#me-initials').textContent = owner.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toLocaleUpperCase()).join('');
  $('#me-host').textContent = state.data.hosts[0]?.name || '';
  loadAddonClients(); // pages of enabled add-ons (for badges and live events; once)
  baselineSeen(); // sessions seen for the first time (including newly found external sessions) count as seen in their current state
  // 4-up view: panes (iframes) are not reloaded, only their top bars are refreshed
  if (state.route === 'grid' && $('#panes')) { renderNav(); paintGridChrome(); }
  else if (state.route === 'compare' && $('#cmp-cols')) { renderNav(); loadCompare(); } // frames are not reloaded
  else if (state.route !== 'session') render(); else { renderNav(); paintRail(); }
}
let refreshTimer = null;
const refreshSoon = () => { clearTimeout(refreshTimer); refreshTimer = setTimeout(() => refresh().catch(() => {}), 400); };

// ---------- Office ----------
/** Sync the visible label of pill-shaped menus with the selected option (the real <select> is invisible and 16px). */
function syncPills(root = document) {
  root.querySelectorAll('.tool-pill select, .hn-sel select, .ns-sel select').forEach((sel) => {
    const lbl = sel.parentElement.querySelector('.pill-text');
    if (lbl) lbl.textContent = sel.selectedOptions[0]?.textContent || '';
  });
}

/** Quick actions on a card/row: pin, move to project, archive. */
function cardActs(s) {
  if (s.archived) return `<span class="card-acts"><button class="btn sm ghost" type="button" data-unarchive="${s.id}" title="Move back to the lists">${icon('archive', 'sm')}Unarchive</button></span>`;
  return `<span class="card-acts">${starBtn(s)}<button class="btn sm icon ghost" type="button" data-moveproj="${s.id}" aria-label="${s.project_id ? 'Change project' : 'Add to project'}" title="${s.project_id ? 'Change project' : 'Add to project'}">${icon('folder', 'sm')}</button><button class="btn sm icon ghost" type="button" data-archive="${s.id}" aria-label="Archive" title="Archive">${icon('archive', 'sm')}</button></span>`;
}

/** Buttons that open the folder on the Mac (on the project card) */
const openInButtons = (dir) => (dir ? `<button class="btn sm ghost" type="button" data-openin="vscode" data-path="${esc(dir)}" title="Open ${esc(home(dir))} in VS Code">${icon('code', 'sm')}VS Code</button><button class="btn sm ghost" type="button" data-openin="terminal" data-path="${esc(dir)}" title="Open ${esc(home(dir))} in Terminal">${icon('terminal', 'sm')}Terminal</button>` : '');
const OPEN_IN_NAMES = { vscode: 'VS Code', terminal: 'Terminal', finder: 'Finder' };
async function openIn(app, dir) {
  try { const r = await api('/api/open-in', { method: 'POST', body: { app, path: dir } }); toast(`Opened ${home(r.path)} in ${OPEN_IN_NAMES[app]} on your Mac`); }
  catch (e) { toast(e.message, false); }
}

// An error no longer counts as "waiting for you" once you've looked at that session (so it doesn't stay stuck)
const errSeen = (s) => Math.max(state.seen?.[s.id] || 0, s.seen_at || 0) >= s.updated_at;
const isWaiting = (s) => s.live === 'waiting' || (s.status === 'error' && Date.now() - s.updated_at < 86400000 && !errSeen(s));

/** By project: project cards; clicking a card opens the project page. */
function officeByProject(ss, { places = true, head = true } = {}) {
  const active = ss.filter((s) => !s.archived && isCurrent(s));
  const groups = [
    ...(state.data?.projects || []).map((p) => ({ key: p.id, p, list: active.filter((s) => s.project_id === p.id) })),
    { key: '__none', p: null, list: active.filter((s) => !s.project_id) },
  ].filter((g) => g.p || g.list.length);
  const last = (g) => Math.max(0, ...g.list.map((s) => s.updated_at));
  // Most recently worked-on project first; sessions without a project last
  groups.sort((a, b) => (a.p ? 0 : 1) - (b.p ? 0 : 1) || last(b) - last(a));
  const projects = state.data?.projects || [];
  const unsorted = places ? state.data?.unsorted || [] : []; // On Home, folders without a project are already in Tidy up
  const unsortedBlock = unsorted.length ? `<section class="unsorted">
    <div class="section-title"><h2>Places without a project</h2><span class="meta">you keep working here</span></div>
    ${unsorted.map((u) => `<div class="us-row">
      <span class="us-ico">${icon('folder', 'sm')}</span>
      <span class="us-text"><b title="${esc(u.path)}">${esc(home(u.path))}</b><small>${u.count} sessions, from any app, are not in a project</small></span>
      <span class="us-acts">
        <label class="tool-pill">${icon('plus', 'sm')}<span class="pill-text"></span><select data-placelink="${esc(u.path)}" aria-label="Add this place to a project">
          <option value="">Add to project…</option>${projects.map((x) => `<option value="${x.id}">${esc(x.name)}</option>`).join('')}<option value="__new">New project…</option>
        </select></label>
        <button class="btn sm ghost" type="button" data-placedismiss="${esc(u.path)}">Don't ask again</button>
      </span>
    </div>`).join('')}
  </section>` : '';
  const unfiled = active.filter((s) => !s.project_id).length;
  const orgIntro = unfiled && !projects.length ? `<section class="org-intro"><span class="org-intro-ico">${icon('spark')}</span><span class="org-intro-text"><b>Organize your sessions into projects</b><small>Claude reads the titles of your ${unfiled} ${unfiled === 1 ? 'session' : 'sessions'} once and suggests projects. Nothing changes until you review and apply.</small></span><button class="btn primary sm" type="button" data-act="organize">${icon('spark', 'sm')}Organize</button></section>` : '';
  return `${orgIntro}${unsortedBlock}<section class="proj-sec">${head ? `<div class="section-title"><h2>Projects</h2><span class="meta">${(state.data?.projects || []).length}</span>${orgBtn(unfiled)}</div>` : ''}<div class="proj-grid">${groups.map((g) => {
    const running = g.list.filter((s) => s.live === 'running').length;
    const waiting = g.list.filter(isWaiting).length;
    const limited = g.list.filter(s=>effStatus(s)==='limited').length;
    const color = g.p ? g.p.color : 'var(--dim)';
    const name = g.p ? esc(g.p.name) : 'No project';
    // The card shows the project's state (the latest session is already in Latest sessions): session count, this week, API spend, folder
    const week = g.list.filter((s) => Date.now() - s.updated_at < 7 * 86400000).length;
    const apiIds = new Set((state.data?.accounts || []).filter((a) => a.auth === 'api').map((a) => a.id));
    const spend = g.list.filter((s) => apiIds.has(s.account_id)).reduce((n, s) => n + (s.cost_usd || 0), 0);
    const initials = (g.p ? g.p.name : 'No project').replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(Boolean).map((w) => w[0]).join('').slice(0, 2).toLocaleUpperCase();
    const models = [...new Set(g.list.map((s) => s.provider))];
    const when = last(g) ? (Date.now() - last(g) < 120000 ? 'active now' : ago(last(g))) : 'empty';
    const folder = g.p ? suggestedFolder(g.p.id).path : ''; // for the Terminal button
    return `<div class="proj-card pa row" role="button" tabindex="0" data-openproject="${g.key}" style="--pc:${color}">
      <div class="pa-top"><span class="pa-ico">${initials}</span>${g.p ? `<a class="pa-name row-link" href="#project-${g.p.id}">${name}</a>` : `<b class="pa-name">${name}</b>`}</div>
      <div class="pa-stats">
        <div><b>${g.list.length}</b><span>${g.list.length === 1 ? 'session' : 'sessions'}</span></div>
        <div><b>${week}</b><span>this week</span></div>
        <div><b>${spend ? `$${spend < 100 ? spend.toFixed(2) : Math.round(spend)}` : '–'}</b><span>API spend</span></div>
      </div>
      <div class="pa-foot">
        ${waiting ? `<span class="status waiting"><span class="dot"></span>${waiting} waiting</span>` : running ? `<span class="status running"><span class="dot"></span>${running} working</span>` : ''}
        ${limited?`<span class="status limited" title="Sessions paused by account usage limits">${icon('clock','sm')}${limited} limit reached</span>`:''}
        <span class="pa-meta">${last(g) ? (when === 'active now' ? 'Active now' : `Last active ${when}`) : 'No sessions yet'}</span>
        <span class="pa-right">
          <span class="pa-models">${models.map((p) => provMark(p)).join('')}</span>
          ${g.p ? `<span class="pa-acts"><button class="btn sm" type="button" data-act="new-in-project" data-id="${g.p.id}" title="New session in ${esc(g.p.name)}">${icon('plus', 'sm')}New session</button>${folder ? `<button class="btn sm" type="button" data-openin="terminal" data-path="${esc(folder)}" title="Open ${esc(home(folder))} in Terminal">${icon('terminal', 'sm')}Terminal</button>` : ''}</span>` : ''}
        </span>
      </div>
    </div>`;
  }).join('')}</div><button class="btn sm ghost pc-more" type="button" data-projmore hidden></button></section>`;
}

/** Claude Code / Codex instances currently open in this project (AI Office, Terminal, VS Code, desktop); warning if several agents work in the same repo */
function nowLine(pid) {
  const list = (state.background?.running || []).filter((r) => r.project_id === pid);
  if (!list.length) return '';
  const crowded = list.find((r) => r.shared > 1);
  return `<span class="now-label">Now</span>${list.slice(0, 3).map((r) => `<span class="now-item" title="${esc(r.cwd)}">${esc(r.kind)}${r.where && r.where !== 'Other' ? ` · ${esc(r.where)}` : ''} · ${esc(baseName(r.repo || r.cwd))}${r.branch ? ` ${icon('branch', 'sm')}${esc(r.branch)}` : ''}</span>`).join('')}${list.length > 3 ? `<span class="now-item">+${list.length - 3}</span>` : ''}${crowded ? `<span class="now-warn" title="Agents working in the same repository can overwrite each other's changes. Give each one its own worktree.">${icon('alert', 'sm')}${crowded.shared} agents in ${esc(baseName(crowded.repo))}</span>` : ''}`;
}
function renderNow() { document.querySelectorAll('[data-now]').forEach((el) => { el.innerHTML = nowLine(el.dataset.now); }); }

// ---------- Project folder and places (project page → Files & memory, Memory page) ----------
/**
 * The project has no main folder: none is picked automatically. First the folders where the project's sessions were opened are suggested; if Settings has a Projects folder,
 * creating a new folder under it is suggested (only when the user asks), otherwise the user is asked to set one in Settings.
 * The War Room panel, the Memory page and the project page use the same box.
 */
function homeAsk(p, list) {
  const rows = list.map((x) => `<div class="home-pick">
      <span class="home-pick-text"><code title="${esc(x.path)}">${esc(home(x.path))}</code><small>${x.count} ${x.count === 1 ? 'session' : 'sessions'} here${x.owned ? '' : ' · other projects work here too'}</small></span>
      <button class="btn sm" type="button" data-sethome="${esc(x.path)}" data-pid="${p.id}">Use this</button></div>`).join('');
  const create = workDir()
    ? `<button class="btn sm" type="button" data-createfolder="${p.id}">${icon('plus', 'sm')}Create ${esc(home(workDir()))}/${esc(slug(p.name))}…</button>`
    : `<div class="home-nowd"><span class="dim">To create a new folder, first choose your home folder: where your projects live.</span><button class="btn sm" type="button" data-act="set-workdir">${icon('gear', 'sm')}Set your home folder in Settings</button></div>`;
  return `<div class="dim" style="font-size:13.5px">No main folder yet. New sessions start in it and the project’s notes come together there.</div>
    ${rows ? `<div class="home-picks">${rows}</div>` : ''}${create}
    <button class="btn sm ghost" type="button" data-act="edit-project" data-id="${p.id}">${icon('folder', 'sm')}${list.length ? 'Another folder…' : 'Pick an existing folder…'}</button>`;
}
/** Create the project's folder: an empty folder under Settings → Projects folder; the name can be changed, if it exists asks whether to "use" it */
function sheetCreateFolder(pid, name, exists) {
  const p = project(pid); if (!p || !workDir()) return;
  const n = name ?? slug(p.name);
  openSheet(`${sheetHead('Create project folder', esc(p.name))}
    <form class="sheet-body" id="cf-form" data-pid="${pid}">
      <label class="field">Folder
        <span class="cf-row"><code class="cf-base">${esc(home(workDir()))}/</code><input class="input" id="cf-name" value="${esc(n)}" autocomplete="off" spellcheck="false" required></span>
        <span class="hint">An empty folder, created only now. Nothing is written inside it. It becomes ${esc(p.name)}’s main folder: new sessions start there and sessions opened there, from any app, belong to the project.</span>
      </label>
      ${exists ? `<div class="mem-due">${icon('folder', 'sm')}<span><code>${esc(home(exists))}</code> already exists. Use it as ${esc(p.name)}’s main folder? Nothing inside it changes.</span><button class="btn sm" type="button" data-act="cf-use">Use it</button></div>` : ''}
    </form>
    <div class="sheet-foot"><button class="btn ghost" type="button" data-close>Cancel</button><button class="btn primary" type="submit" form="cf-form">${icon('plus', 'sm')}Create</button></div>`);
}
async function createFolder(pid, useExisting = false) {
  const name = $('#cf-name')?.value.trim() || '';
  try {
    const r = await api(`/api/projects/${pid}/folder`, { method: 'POST', body: { name, use_existing: useExisting } });
    closeSheet();
    if (state.projMem) delete state.projMem[pid];
    state.memOverview && loadMemoryOverview();
    await refresh();
    if (state.route === 'project') afterProject();
    toast(`${home(r.path)} is now ${project(pid)?.name}’s folder. Gather its notes there?`, true, { label: 'Merge', fn: () => sheetSync(pid) });
  } catch (e) {
    if (e.status === 409) { sheetCreateFolder(pid, name, e.data?.path || `${workDir()}/${name}`); return; }
    toast(e.message, false);
  }
}
async function setHome(pid, dir) {
  try {
    await api(`/api/projects/${pid}`, { method: 'PATCH', body: { folder: dir } });
    toast(`${home(dir)} is now ${project(pid)?.name}’s folder`);
    await refresh();
    if (state.route === 'project') afterProject();
    if (state.route === 'memory') loadMemoryOverview();
  } catch (e) { toast(e.message, false); }
}
const PLACE_KIND = { folder: 'Project folder', root: 'In your home folder', place: 'Added place' };
/** The project's places, the instruction files in each (parent folders included) and which tool sees the shared AGENTS.md */
function placesBody(p, pl) {
  const rows = pl.places.map((x) => {
    const h = x.health;
    const files = h ? h.files.map((f) => `<button class="result note-row" type="button" data-instr="${esc(f.path)}">
        <span class="ri">${icon('file', 'sm')}</span><span style="min-width:0"><div class="rt">${esc(f.name)}</div><div class="rs"><span>${f.here ? 'in this folder' : esc(home(f.path.slice(0, -f.name.length - 1)))}</span></div></span><span class="rd">Read</span></button>`).join('') : '';
    const mark = (v) => (v ? `<span class="sees-ok">${icon('check', 'sm')}</span>` : `<span class="sees-no">${icon('x', 'sm')}</span>`);
    const hasClaude = h?.files.some((f) => f.here && /CLAUDE/.test(f.name));
    const sees = !h ? '' : h.sees.codex
      ? `<div class="sees">Shared <code>AGENTS.md</code> read by: Claude ${mark(h.sees.claude)} Codex ${mark(true)} Gemini ${mark(h.sees.gemini)}</div>`
      : hasClaude ? '<div class="sees dim">No shared <code>AGENTS.md</code> here: only Claude reads these notes.</div>' : '';
    return `<div class="place">
      <div class="place-head">${icon(x.kind === 'place' ? 'code' : 'folder', 'sm')}<b title="${esc(x.path)}">${esc(home(x.path))}</b>
        ${x.branch ? `<span class="r-branch" title="Only branches starting with this">${icon('branch', 'sm')}${esc(x.branch)}…</span>` : ''}
        <span class="spacer"></span>${x.kind === 'place' ? `<button class="btn sm icon ghost" type="button" data-placedel="${esc(x.path)}" data-branch="${esc(x.branch || '')}" aria-label="Remove this place" title="Remove this place">${icon('x', 'sm')}</button>` : ''}</div>
      <div class="place-sub">${PLACE_KIND[x.kind]}${x.exists ? '' : ' · created with the first session'}</div>
      ${files ? `<div class="results">${files}</div>` : x.exists ? '<div class="place-sub dim">No AGENTS.md or CLAUDE.md here.</div>' : ''}
      ${sees}
    </div>`;
  }).join('');
  // Folders where this project's sessions ran that aren't places yet: added with one tap
  // The root folder itself is never a project's place (each folder under it is a separate project)
  const covered = (d) => d === workDir() || pl.places.some((x) => d === x.path || d.startsWith(`${x.path}/`));
  const used = [...new Set((state.data?.sessions || []).filter((s) => s.project_id === p.id && s.cwd && home(s.cwd) !== '~').map((s) => s.cwd))].filter((d) => !covered(d)).slice(0, 5);
  return `${rows || `<div class="dim" style="font-size:13.5px">No places yet. Add the folders and repositories this project works in; sessions opened there, from any app, land here.</div>`}
    <form class="place-add" id="place-form" data-pid="${p.id}">
      <input class="input" id="place-path" placeholder="Folder or repository, e.g. ~/code/shop" autocomplete="off" spellcheck="false" aria-label="Folder or repository">
      ${browseBtn('place-path')}
      <input class="input" id="place-branch" placeholder="Branch prefix (optional)" autocomplete="off" spellcheck="false" aria-label="Branch prefix">
      <button class="btn sm" type="submit">${icon('plus', 'sm')}Add place</button>
    </form>
    ${used.length ? `<span class="folder-chips">${used.map((d) => `<button type="button" class="chip" data-placefill="${esc(home(d))}" title="Used by sessions in this project">${icon('folder', 'sm')}${esc(base(d) || d)}</button>`).join('')}</span>` : ''}`;
}
/** Places in the Files & memory tab: the project's places and memory are loaded once; the tab re-renders when they arrive */
async function afterProject() {
  const id = state.projectId;
  if (!project(id) || state.placesLoading === id) return;
  state.placesLoading = id;
  try {
    const [pl, m] = await Promise.all([api(`/api/projects/${id}/places`), api(`/api/projects/${id}/memory`)]);
    state.places = { pid: id, ...pl };
    state.projMem = { ...(state.projMem || {}), [id]: m };
  } catch { return; } finally { state.placesLoading = null; }
  paintPlaces();
}
function paintPlaces() { const el = $('#wr-pj-side'); if (el && state.route === 'project' && state.projTab === 'files') keepPanelScroll(el, () => { el.innerHTML = wrProjSide(state.projectId); }); }

/** By session: search + one flat list (project and model filter). Sessions opened elsewhere are here too (labeled by source). */
const viewToggle = () => `<div class="seg" role="group" aria-label="Office view">
  <button type="button" class="${state.officeView === 'project' ? 'on' : ''}" data-oview="project" aria-pressed="${state.officeView === 'project'}">${icon('folder', 'sm')}By project</button>
  <button type="button" class="${state.officeView === 'session' ? 'on' : ''}" data-oview="session" aria-pressed="${state.officeView === 'session'}">${icon('sessions', 'sm')}By session</button>
</div>`;
async function saveProjectOrder(ids) {
  try { state.data.projects = await api('/api/projects/order', { method: 'PUT', body: { ids } }); state.data.archivedProjects = []; splitProjects(state.data); render(); }
  catch (e) { toast(e.message, false); }
}
async function renameProject(id, name) {
  const p = project(id); const v = String(name || '').trim();
  if (!p || !v || v === p.name) { render(); return; }
  try { await api(`/api/projects/${id}`, { method: 'PATCH', body: { name: v } }); toast(`Renamed to ${v}`); await refresh(); }
  catch (e) { toast(e.message, false); render(); }
}
// Rename: saved on blur (Enter also blurs); nothing happens if unchanged
document.addEventListener('focusout', (e) => { if (!e.target.matches?.('[data-rename]')) return; const { rename } = e.target.dataset, v = e.target.value; setTimeout(() => renameProject(rename, v)); }); // deferred: avoid render conflicts while the page changes (the input is being removed)
function officeBySession() {
  const ss = state.data?.sessions || [];
  const projects = state.data?.projects || [];
  if (!['all', 'pinned', 'unfiled', 'archived'].includes(state.projFilter) && !project(state.projFilter)) state.projFilter = 'all';
  const cur = project(state.projFilter);
  const opt = (k, label, count) => `<option value="${k}" ${state.projFilter === k ? 'selected' : ''}>${label} (${count})</option>`;
  const live = ss.filter((s) => !s.archived && isCurrent(s)); // counts: latest version of moved sessions
  return `<label class="search-big">${icon('search', 'lg')}<input id="q" type="search" placeholder="Search titles, messages and commands…" value="${esc(state.q)}" autocomplete="off" aria-label="Search sessions"></label>
    <div class="filter-row">
      <label class="tool-pill proj-filter" style="--pc:${cur ? cur.color : 'var(--dim)'}" title="Show sessions from">${cur ? '<span class="pc-dot"></span>' : icon(state.projFilter === 'pinned' ? 'star' : state.projFilter === 'archived' ? 'archive' : 'folder', 'sm')}<span class="pill-text"></span><select id="proj-filter" aria-label="Project">
        ${opt('all', 'All sessions', live.length)}
        ${opt('pinned', 'Pinned', live.filter((s) => s.pinned).length)}
        ${projects.length ? `<optgroup label="Projects">${projects.map((p) => opt(p.id, esc(p.name), live.filter((s) => s.project_id === p.id).length)).join('')}</optgroup>` : ''}
        ${projects.length ? opt('unfiled', 'No project', live.filter((s) => !s.project_id).length) : ''}
        ${opt('archived', 'Archived', ss.filter((s) => s.archived).length)}
      </select></label>
      <div class="seg" role="group" aria-label="Model">${[['all', 'All models'], ['claude', 'Claude'], ['openai', 'ChatGPT'], ...['gemini', 'kimi'].filter((p) => state.data?.accounts?.some((a) => a.provider === p)).map((p) => [p, PROVIDERS[p].name])].map(([k, l]) => `<button type="button" class="${state.provFilter === k ? 'on' : ''}" data-pfilter="${k}">${l}</button>`).join('')}</div>
      <span class="muted" id="result-count" style="font-size:13px"></span>
      ${orgBtn(ss.filter((s) => !s.project_id && !s.archived).length)}
    </div>
    <div class="results" id="results">${state.lastResults || '<div class="loading">Loading…</div>'}</div>`;
}

/** Reset time: time if today, otherwise day + time; empty if in the past. */
function fmtReset(t) {
  if (!t) return '';
  const ms = t < 1e12 ? t * 1000 : t;
  if (ms < Date.now()) return '';
  const d = new Date(ms);
  return d.toDateString() === new Date().toDateString()
    ? d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleString('en-GB', { weekday: 'short', hour: '2-digit', minute: '2-digit' });
}
const LIMIT_STATUS = { allowed: 'Within limit', allowed_warning: 'Close to the limit', rejected: 'Limit reached' };

function accountCapacity(a) {
  const st = state.acctStatus[a.id];
  const p = a.limits?.five_hour;
  const w = a.limits?.seven_day;
  const pct = (x) => (x?.utilization != null ? Math.min(100, Math.round(x.utilization * 100)) : null);
  const pu = pct(p);
  const wu = pct(w);
  let foot;
  if (a.auth === 'api') {
    const cost = state.data?.stats?.costTodayByAccount?.[a.id] || 0;
    foot = `${st && !st.ok ? st.detail : 'Pay as you go'} · $${cost.toFixed(2)} today`;
  } else if (pu != null) {
    const r = fmtReset(p.resetsAt);
    foot = `5-hour window${r ? ` · resets ${r}` : ''}${wu != null ? ` · weekly ${wu}%` : ''}`;
  } else if (p?.status) {
    // Claude only sends the percentage when close to the limit; until then status + reset
    const r = fmtReset(p.resetsAt);
    foot = `${LIMIT_STATUS[p.status] || p.status}${r ? ` · 5-hour window resets ${r}` : ''}`;
  } else {
    foot = st ? (st.ok ? 'Signed in · usage shows after the first session' : st.detail) : 'Checking…';
  }
  return `<div class="cap">
    <div class="cap-head">${provChip(a.id)}<span class="num muted" style="font-size:12.5px">${pu != null ? `${pu}%` : ''}</span></div>
    ${pu != null ? `<div class="bar ${pu > 80 ? 'warn' : ''}"><i style="width:${Math.max(pu, 1)}%"></i></div>` : ''}
    <div class="cap-foot"><span>${esc(foot)}</span></div>
  </div>`;
}

function viewOffice() {
  const d = state.data;
  if (!d) return '<div class="page"><div class="loading">Loading…</div></div>';
  const ss = d.sessions;
  const running = ss.filter((s) => s.live === 'running');
  const waiting = ss.filter(isWaiting);
  const v = state.officeView;
  const accounts = d.accounts.filter((a) => a.enabled);
  return `<div class="page page-wide page-office">
    <section class="hero hero-clean">
      <h1><svg class="hero-logo only-mobile" aria-hidden="true"><use href="#logo"/></svg>Office</h1>
      <div class="hero-acts">
        <button class="btn hero-btn hero-search hide-mobile" type="button" data-act="search" title="Search sessions"${v === 'session' ? ' style="display:none"' : ''}>${icon('search', 'sm')}<span>Search sessions, messages, commands</span><kbd>⌘K</kbd></button>
        <button class="btn hero-btn" type="button" data-act="new-project">${icon('folder', 'sm')}New project</button>
        <button class="btn hero-btn primary hide-mobile" type="button" data-act="new-task">${icon('plus', 'sm')}New session</button>
      </div>
      <div class="hero-chips">
        <span><b>${running.length}</b> working</span>
        <span><b>${waiting.length}</b> waiting on you</span>
        ${ss.some(s=>!s.archived&&effStatus(s)==='limited')?`<span class="status limited">${icon('clock','sm')}<b>${ss.filter(s=>!s.archived&&effStatus(s)==='limited').length}</b> limit reached</span>`:''}
        <span class="hide-mobile"><b>${d.stats.doneToday}</b> sessions today</span>
        <span><b>$${d.stats.apiCostToday.toFixed(2)}</b> API today</span>
      </div>
    </section>
    <div class="office">
      <div class="office-main ${v === 'session' ? 'om-session' : 'om-project'}">
        <div class="view-toggle">${viewToggle()}</div>
        ${waiting.length ? `<section class="attention">
          <div class="section-title"><h2>Waiting on you</h2><span class="meta">${waiting.length}</span></div>
          ${waiting.map((s) => `<div class="att-row ${s.status === 'error' && s.live !== 'waiting' ? 'error' : ''}">
            <span class="att-icon">${icon(s.live === 'waiting' ? 'hand' : 'alert', 'lg')}</span>
            <div class="att-body"><b>${esc(s.title)}</b><span class="att-cmd">${esc(s.last)}</span><span>${provChip(s.account_id)}</span></div>
            <div class="att-actions"><button class="btn sm ${s.live === 'waiting' ? 'primary' : ''}" type="button" data-session="${s.id}">${s.live === 'waiting' ? 'Review' : 'Open'}</button></div>
          </div>`).join('')}
        </section>` : ''}
        ${v === 'project' ? officeByProject(ss) : officeBySession()}
      </div>
      <aside class="office-side">
        <div class="section-title side-title"><h2>Status</h2></div>
        <section class="panel panel-pad" style="display:grid;gap:14px">
          <div class="section-title"><h2>Account capacity</h2><span class="spacer"></span><button class="btn sm ghost" type="button" data-go="connections">Manage</button></div>
          <div class="cap-list" id="cap-list">${accounts.map(accountCapacity).join('')}</div>
        </section>
        <section class="panel panel-pad bg-panel" style="display:grid;gap:14px">
          <div class="section-title"><h2>Background</h2><span class="meta">running on this Mac</span></div>
          <div class="bg-list" id="bg-list">${backgroundList()}</div>
        </section>
        <section class="panel panel-pad pv-panel" style="display:grid;gap:14px">
          <div class="section-title"><h2>Previews</h2><span class="meta">dev servers on this Mac</span></div>
          <div class="pv-list" id="pv-list">${previewList()}</div>
        </section>
      </aside>
    </div>
  </div>`;
}

// ---------- Previews (dev servers on localhost, from the phone) ----------
function timeLeft(t) {
  const m = Math.max(0, Math.round((t - Date.now()) / 60000));
  return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`;
}
function previewList() {
  const pv = state.previews;
  if (!pv) return '<div class="dim">Looking for dev servers…</div>';
  if (!pv.tailscale) return '<div class="dim">Tailscale is not connected on this Mac, so previews cannot reach your phone.</div>';
  if (!pv.items.length) return '<div class="dim pv-none">No dev servers running. Start one (for example <code>npm run dev</code>) and it shows up here.</div>';
  return pv.items.map((p) => `<div class="pv-row">
    <span class="n"><b>${esc(p.name)}</b><small>:${p.port} · ${esc(home(p.cwd))}</small>
      ${p.open ? `<small class="pv-on">Shared with your devices · closes in ${timeLeft(p.until)}</small>` : p.direct ? '<small class="pv-on">Already reachable over Tailscale</small>' : ''}</span>
    <span class="pv-acts">
      ${p.url ? `<a class="btn sm primary" href="${esc(p.url)}" target="_blank" rel="noopener">Open</a>` : `<button class="btn sm" type="button" data-pv-open="${p.port}">Share</button>`}
      ${p.open ? `<button class="btn sm ghost" type="button" data-pv-close="${p.port}" title="Stop sharing with your devices">Unshare</button>` : ''}
      <button class="btn sm ghost" type="button" data-pv-kill="${p.port}" title="Stop it on this Mac">Stop</button>
    </span>
  </div>`).join('');
}
// ---------- Background: jobs left by Claude Code, open Claude Code / Codex instances, sessions, services ----------
function dur(sec) {
  if (sec >= 86400) return `${Math.floor(sec / 86400)} d`;
  if (sec >= 3600) return `${Math.floor(sec / 3600)} h`;
  return `${Math.max(1, Math.floor(sec / 60))} min`;
}
const baseName = (p) => (p ? p.split(/[\\/]/).filter(Boolean).pop() || '~' : '');
const stopBtn = (attr, label = 'Stop') => `<button class="btn sm ghost" type="button" ${attr}>${label}</button>`;
/** Plain list: stoppable things first (jobs Claude Code left running, services), one-line summaries at the bottom. */
function backgroundList() {
  const b = state.background;
  if (!b) return '<div class="dim">Looking…</div>';
  const items = [];
  // Jobs Claude Code started and left running (mostly dev servers)
  for (const t of b.tasks) {
    const ended = /ended/.test(t.from);
    items.push(`<div class="bg-item">
      <span class="bg-dot ${ended ? 'warn' : ''}"></span>
      <div class="bg-text"><b>${esc(baseName(t.cwd) || t.name)}</b> <span class="bg-what">${esc(t.name)}</span>
        <small>${dur(t.age)} · started by Claude Code${ended ? ' (that session has ended)' : ''}</small></div>
      ${stopBtn(`data-bgstop="${t.pid}" title="${esc(t.command)}"`)}</div>`);
  }
  // Commands AI Office started via Run (stop when AI Office stops)
  for (const r of b.runs || []) {
    items.push(`<div class="bg-item"><span class="bg-dot"></span>
      <div class="bg-text"><b>${esc(r.name)}</b> <span class="bg-what">${esc(r.project || baseName(r.cwd))}</span>
        <small>${runAge(r)} · Started by AI Office · Run${r.port ? ` · port ${r.port}` : ''}</small></div>
      ${stopBtn(`data-runstop="${r.id}" title="${esc(r.command)}"`)}</div>`);
  }
  // Services (started when the Mac boots)
  for (const x of b.services) {
    const extra = x.self ? `${b.sessions.length} ${b.sessions.length === 1 ? 'session' : 'sessions'} open` : '';
    items.push(`<div class="bg-item">
      <span class="bg-dot ${x.running ? '' : 'off'}"></span>
      <div class="bg-text"><b>${esc(x.name)}</b> <span class="bg-what">${x.self ? 'this app' : 'service'}</span>
        <small>${x.running ? `running · up ${dur(x.age)}` : 'stopped'}${extra ? ` · ${extra}` : ''}</small></div>
      ${x.self ? '' : x.running ? stopBtn(`data-svc="${x.label}" data-svc-act="stop"`) : stopBtn(`data-svc="${x.label}" data-svc-act="start"`, 'Start')}</div>`);
  }
  // Summaries: Claude Code / Codex open elsewhere, scheduled jobs
  const counts = new Map();
  for (const r of b.running.filter((r) => r.where !== 'AI Office')) { const k = r.where === 'ChatGPT desktop' ? 'ChatGPT' : r.where; counts.set(k, (counts.get(k) || 0) + 1); }
  const sched = b.scheduled || [];
  return `${items.join('')}
    <div class="bg-sum">
      <div><b>Also open</b> ${counts.size ? [...counts.entries()].map(([k, n]) => `${esc(k)} ${n}`).join(' · ') : 'nothing else'}</div>
      <div><b>Scheduled</b> ${sched.length ? sched.map((x) => `${esc(x.name.replace(/^com\.google\.GoogleUpdater\.wake$/, 'Google updater'))} (${esc(x.schedule)}${x.by ? `, by ${esc(x.by)}` : ''})`).join(' · ') : 'none'}</div>
    </div>`;
}
let backgroundAt = 0;
async function loadBackground(force) {
  if (!force && Date.now() - backgroundAt < 10000) return;
  backgroundAt = Date.now();
  try { state.background = await api('/api/background'); } catch { return; }
  const el = $('#bg-list'); if (el) el.innerHTML = backgroundList();
  renderNow();
}

let previewsAt = 0;
async function loadPreviews(force) {
  if (!force && Date.now() - previewsAt < 10000) return;
  previewsAt = Date.now();
  try { state.previews = await api('/api/previews'); } catch { return; }
  const el = $('#pv-list'); if (el) el.innerHTML = previewList();
  paintOvTidy();
  renderSessionPreviews();
}
/** Previews related to the session: the dev server's folder is inside the session folder or vice versa (the home folder doesn't count). */
function sessionPreviews(s) {
  const cwd = s?.cwd;
  if (!cwd || home(cwd) === '~' || !state.previews?.tailscale) return [];
  return (state.previews.items || []).filter((p) => p.cwd === cwd || p.cwd.startsWith(`${cwd}/`) || cwd.startsWith(`${p.cwd}/`));
}
function renderSessionPreviews() {
  const el = $('#s-previews'); if (!el || !state.current) return;
  el.innerHTML = sessionPreviews(state.current).map((p) => (p.url
    ? `<a class="tool-pill pv-pill on" href="${esc(p.url)}" target="_blank" rel="noopener" title="Open ${esc(p.name)} (:${p.port})">${icon('globe', 'sm')}Preview · ${esc(p.name)}</a>`
    : `<button class="tool-pill pv-pill" type="button" data-pv-open="${p.port}" title="Share ${esc(p.name)} (:${p.port}) with your devices for 4 hours">${icon('globe', 'sm')}Share preview · ${esc(p.name)}</button>`)).join('');
  previewGroup();
}
/**
 * Previews in one place: the page written by the session (#s-preview) and dev servers in the folder (#s-previews). If there is more than one in total,
 * a "Previews · N" dropdown; if only one, the usual button. Called at the end of pvPaintPill and renderSessionPreviews.
 */
function previewGroup() {
  const pg = $('#s-preview'), el = $('#s-previews'); if (!pg || !el || !state.current) return;
  const page = pv.sid === state.current.id && (pv.files.length || pv.links.length) ? (pv.open ? (pv.url ? pvUrlName(pv.url) : pv.file) : pv.last?.url ? pvUrlName(pv.last.url) : pv.files[0]) : null;
  const servers = sessionPreviews(state.current);
  if ((page ? 1 : 0) + servers.length < 2) { pg.hidden = !page; return; }
  pg.hidden = true;
  el.innerHTML = `<details class="tb-menu"><summary class="tool-pill pv-pill${pv.open && !pv.url ? ' on' : ''}">${icon('globe', 'sm')}Previews · ${(page ? 1 : 0) + servers.length}${icon('down', 'sm')}</summary><div class="tb-list">
    ${page ? `<button type="button" data-pg="open">${icon('file', 'sm')}${esc(base(page))}<small>page this session wrote</small></button>` : ''}
    ${servers.map((p) => (p.url ? `<a href="${esc(p.url)}" target="_blank" rel="noopener">${icon('globe', 'sm')}${esc(p.name)}<small>:${p.port} · shared</small></a>`
    : `<button type="button" data-pv-open="${p.port}">${icon('globe', 'sm')}${esc(p.name)}<small>:${p.port} · share with your devices</small></button>`)).join('')}</div></details>`;
}

async function loadStatuses() {
  for (const a of state.data?.accounts || []) {
    if (state.acctStatus[a.id]) continue;
    state.acctStatus[a.id] = null;
    api(`/api/accounts/${a.id}/status`).then((st) => {
      state.acctStatus[a.id] = st;
      // In Office only the capacity box is updated (search box and list stay in place)
      if (state.route === 'office') { const el = $('#cap-list'); if (el) el.innerHTML = (state.data?.accounts || []).filter((x) => x.enabled).map(accountCapacity).join(''); }
      if (state.route === 'connections') render();
      if (state.route === 'home') paintOvLimits();
    }).catch(() => {});
  }
}

// ---------- By session: search and list ----------
function filterSessions(list) {
  const f = state.projFilter;
  let items = state.provFilter === 'all' ? list : list.filter((s) => s.provider === state.provFilter);
  items = items.filter((s) => (f === 'archived' ? s.archived : !s.archived));
  if (!state.q.trim() && f !== 'archived') items = items.filter(isCurrent); // old versions only in search (so their content can be found)
  if (f === 'pinned') items = items.filter((s) => s.pinned);
  else if (f === 'unfiled') items = items.filter((s) => !s.project_id);
  else if (!['all', 'archived'].includes(f)) items = items.filter((s) => s.project_id === f);
  return items.sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0));
}
let searchTimer = null;
async function afterSessions() {
  const inp = $('#q');
  if (state.focusSearch && inp) { inp.focus(); state.focusSearch = false; }
  await runSearch();
}
async function runSearch() {
  // Without a search, the list is drawn immediately from the data at hand (no waiting)
  const list = state.q.trim() ? await api(`/api/sessions?q=${encodeURIComponent(state.q.trim())}`).catch(() => []) : (state.data?.sessions || []);
  const items = filterSessions(list);
  const el = $('#results'); if (!el) return;
  $('#result-count').textContent = `${items.length} ${items.length === 1 ? 'session' : 'sessions'}`;
  const emptyText = state.q ? `No sessions match “${esc(state.q)}”.`
    : state.projFilter === 'pinned' ? 'Nothing pinned yet. Use the star on a session to keep it here.'
      : state.projFilter === 'archived' ? 'No archived sessions.'
        : project(state.projFilter) ? 'No sessions in this project yet. Open a session and pick this project in its header, or choose it when you start a new one.'
          : 'No sessions yet.';
  el.innerHTML = state.lastResults = items.map(sessionRow).join('') || `<div class="empty panel">${emptyText}</div>`;
}

/** Session row (By session, project lists): one-line title, below it project · mode · branch · last message; buttons on hover */
function sessionRow(s, { badge = false, proj = true } = {}) {
  const st = effStatus(s);
  const text = s.match ? esc(s.match.snippet).replace(/\[\[/g, '<mark>').replace(/\]\]/g, '</mark>') : esc(s.last || '');
  return `<div class="srow row${isWaiting(s) ? ' is-waiting' : ''}${s.archived ? ' archived' : ''}" role="button" tabindex="0" data-session="${s.id}"${cmpAttr(s)}>
    ${provMark(s.provider)}
    <span class="sr-main">
      <span class="sr-l1">${badge && isWaiting(s) ? '<span class="needs-badge">Needs you</span>' : ''}<a class="row-link" href="#session-${s.id}">${esc(s.title)}</a>${st === 'idle' || st === 'closed' ? '' : statusPill(st)}</span>
      <span class="sr-l2">${proj ? projTag(s.project_id) : ''}<span class="sr-mode">${esc(modeLabel(s))}</span>${movedTag(s)}${cmpTag(s)}${originTag(s)}${branchTag(s)}${text ? `<span class="sr-msg">${text}</span>` : ''}</span>
    </span>
    <span class="sr-end"><span class="sr-when">${ago(s.updated_at)}</span>${cardActs(s)}</span>
  </div>`;
}

// ---------- Session shelf: switching between sessions running at the same time ----------
// "Seen" info lives on the device: a session is unread if its last change is newer than when you last looked at it.
const seenStored = (() => { try { return JSON.parse(store.get('aio-seen') || 'null'); } catch { return null; } })();
state.seen = seenStored || {};
state.seenReady = !!seenStored;
// Unsent drafts are kept on the device: not lost when leaving the session, reloading or in a pane; deleted on send
state.drafts = new Map(Object.entries((() => { try { return JSON.parse(store.get('aio-drafts') || '{}'); } catch { return {}; } })()));
let draftsTimer = null;
const writeDrafts = () => store.set('aio-drafts', JSON.stringify(Object.fromEntries([...state.drafts].slice(-50))));
const saveDrafts = (now = false) => { clearTimeout(draftsTimer); if (now) writeDrafts(); else draftsTimer = setTimeout(writeDrafts, 300); };
// Deletion is written immediately: the War Room window removes the frame right after sending, and if the pending save never ran the old draft came back
function setDraft(id, text) { if (!id) return; const keep = !!String(text || '').trim(); if (keep) state.drafts.set(id, text); else state.drafts.delete(id); saveDrafts(!keep); }
// Keep it current here when another tab or pane writes a draft
window.addEventListener('storage', (e) => { if (e.key === 'aio-drafts') try { state.drafts = new Map(Object.entries(JSON.parse(e.newValue || '{}'))); } catch { /* broken */ } });
state.railMore = 0; // Number of older sessions added to Recent (Show more)
state.railTab = store.get('aio-rail-tab') === 'projects' ? 'projects' : 'recent'; // right list tab: Recent | Projects (on the device)
state.railProj = null; // project opened in the Projects tab ('__none' = sessions without a project)
const saveSeen = () => store.set('aio-seen', JSON.stringify(state.seen));
/** On first load (or for a session seen for the first time) the current state counts as "seen"; only later changes become unread */
function baselineSeen() {
  let changed = false;
  for (const s of state.data?.sessions || []) if (!(s.id in state.seen)) { state.seen[s.id] = s.schedule_id ? s.created_at : s.updated_at; changed = true; } // show the task's answer (Always) as unread
  state.seenReady = true;
  if (changed) saveSeen();
}
function markSeen(id) {
  const s = state.data?.sessions.find((x) => x.id === id);
  state.seen[id] = Math.max(Date.now(), s?.updated_at || 0);
  saveSeen();
}
const inPane = (id) => (state.route === 'grid' && state.grid.slice(0, state.gridN).includes(id)) || (['warroom', 'project'].includes(state.route) && state.wrOpen === id);
// What's open on screen: the session page (state.sessionId persists after leaving the session, so the page is checked), a Grid pane or the War Room window
const onScreen = (id) => (state.route === 'session' && state.sessionId === id) || inPane(id);
const isUnread = (s) => !onScreen(s.id) && s.live !== 'running' && s.updated_at > Math.max(state.seen[s.id] || 0, s.seen_at || 0) + 2000; // seen_at: task finished with "Only if it needs me"
// Keep it current here when panes (and other tabs) write "seen" info
window.addEventListener('storage', (e) => {
  if (e.key !== 'aio-seen') return;
  try { state.seen = JSON.parse(e.newValue || '{}'); } catch { return; }
  paintRail();
  if (state.route === 'grid' && $('#panes')) paintGridChrome();
});
/** Sessions on the shelf: those waiting for you (approval, error, new reply), running ones, recently used */
function railGroups() {
  const cur = state.sessionId;
  const ss = (state.data?.sessions || []).filter((s) => !s.archived && (isCurrent(s) || s.id === cur));
  // Working: running sessions and those waiting for you (approval, error; on top with a "Needs you" badge). Ones with new replies stay in Recent.
  const working = ss.filter((s) => isWaiting(s) || s.live === 'running');
  const byTime = (a, b) => b.updated_at - a.updated_at;
  // Recent: always the last 10 (pinned first) + the open session; "Show more" adds older ones 10 at a time
  const rest = ss.filter((s) => !working.includes(s)).sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || byTime(a, b));
  const recentList = rest.slice(0, 10);
  const open = rest.find((s) => s.id === cur);
  if (open && !recentList.includes(open)) recentList.push(open);
  const older = rest.filter((s) => !recentList.includes(s)).sort(byTime);
  const urgency = (s) => (s.live === 'waiting' ? 0 : isWaiting(s) ? 1 : 2);
  return [
    { key: 'working', title: 'Working', list: working.sort((a, b) => urgency(a) - urgency(b) || byTime(a, b)) },
    { key: 'recent', title: 'Recent', list: [...recentList, ...older.slice(0, state.railMore)], more: older.length > state.railMore },
  ].filter((g) => g.list.length || g.more);
}
const railOrder = () => railGroups().flatMap((g) => g.list);
function railState(s) {
  if (s.live === 'waiting') return ['waiting', 'Needs approval'];
  if (isWaiting(s)) return ['error', 'Error'];
  if (s.live === 'running') return ['running', 'Working…'];
  if (isUnread(s)) return ['unread', 'New reply'];
  return ['', ago(s.updated_at)];
}
/** Top of the list (drawn once; the box survives list refreshes while typing): tabs, New session (only in Recent; in Projects
 *  each project has a + button), search (session or project name) */
function railTop() {
  return `<div class="rail-tabs" id="rail-tabs" role="tablist"></div>
    <button class="btn sm rail-new" id="rail-new" type="button" data-act="new-task">${icon('plus', 'sm')}New session</button>
    <label class="rail-find">${icon('search', 'sm')}<input id="rail-q" type="search" placeholder="Search sessions or projects" value="${esc(state.railQ || '')}" aria-label="Search sessions or projects" autocomplete="off"></label>
    <div id="rail-list"></div>`;
}
/** Session row in the right list: the project's initials logo on the left, the tool's logo in its corner;
 *  plain project name below, status and time on the right. Clicking the logo or name doesn't open the session; the list switches to that project in the Projects tab
 *  (railpj listener); without a project, a dashed box and "No project". Parallel sessions in the same project are not grouped; every row has a logo.
 *  The app it was opened in is not shown (it was mistaken for the project name); Details has "Started in".
 *  noProj: inside a project's list the project isn't repeated, only the tool's logo on the left. Careful: .map(railRow) would pass the index as noProj; always use (s) => railRow(s) */
function railRow(s, noProj = false) {
  const [cls, label] = railState(s);
  const p = noProj ? null : project(s.project_id);
  const key = p ? esc(p.id) : '__none', tip = p ? `Show ${esc(p.name)}` : 'Show sessions without a project', pc = p ? ` style="--pc:${p.color}"` : '';
  const lead = noProj ? provMark(s.provider)
    : `<span class="rail-plogo${p ? '' : ' none'}" role="button" data-railpj="${key}" title="${tip}"${pc}><span>${p ? esc(pjIni(p)) : '—'}</span>${provMark(s.provider)}</span>`;
  const pj = noProj ? '' : `<span class="rail-pj${p ? '' : ' none'}" role="button" data-railpj="${key}" title="${tip}"${pc}>${p ? esc(p.name) : 'No project'}</span>`;
  return `<button class="rail-item ${s.id === state.sessionId ? 'on' : ''}" type="button" data-rail="${s.id}" title="${esc(s.title)}${p ? ` · ${esc(p.name)}` : ''}" style="--pc:${p ? p.color : 'var(--dim)'}">
      ${lead}<span class="rail-text"><span class="rail-ttl"><b>${esc(s.title)}</b>${verBadge(s)}</span><small>${pj}${verFrom(s) ? `<span class="rail-from">· ${esc(verFrom(s))}</span>` : ''}${isWaiting(s) ? '<span class="needs-badge">Needs you</span>' : s.ver?.next_id && !s.live ? movedTag(s) : `<span class="rail-dot ${cls}"></span><span class="rail-when">${esc(label)}</span>`}</small></span></button>`;
}
const railFold = (x) => String(x).toLocaleLowerCase('tr').replace(/ı/g, 'i'); // Avoid "UI" → "uı": treat ı and i as the same
function railTabs() {
  const n = wrProjectKeys().length;
  const tab = (k, label, extra = '') => `<button class="${state.railTab === k ? 'on' : ''}" type="button" role="tab" aria-selected="${state.railTab === k}" data-act="rail-tab" data-id="${k}">${label}${extra}</button>`;
  return tab('recent', 'Recent') + tab('projects', 'Projects', n ? ` <span class="n">${n}</span>` : '');
}
/** New session in a project: the New session window opens with that project (or no project) selected */
function railNewBtn(k) {
  const tip = k === '__none' ? 'New session without a project' : `New session in ${project(k)?.name || 'this project'}`;
  return `<button class="btn icon sm ghost rail-pjnew" type="button" data-act="new-in-project" data-id="${k === '__none' ? '' : esc(k)}" aria-label="${esc(tip)}" data-tip="${esc(tip)}">${icon('plus', 'sm')}</button>`;
}
/** Projects tab: projects first (count, last activity, waiting/working badge); clicking shows that project's sessions, back returns to projects */
function railProjects() {
  const q = railFold((state.railQ || '').trim());
  const ss = wrSessions();
  const byTime = (a, b) => b.updated_at - a.updated_at;
  const pname = (k) => (k === '__none' ? 'No project' : project(k)?.name || '');
  const logo = (k) => pjLogo(k === '__none' ? null : project(k), 'war-logo');
  const k = state.railProj;
  if (k != null && (k === '__none' || project(k))) {
    const list = wrInProject(ss, k).filter((s) => !q || railFold(`${s.title} ${originName(s)}`).includes(q)).sort(byTime);
    const head = `<div class="rail-crumb"><button class="btn icon sm" type="button" data-act="rail-out" title="All projects" aria-label="All projects">${icon('back', 'sm')}</button>${logo(k)}<b title="${esc(pname(k))}">${esc(pname(k))}</b>${railNewBtn(k)}${k !== '__none' ? `<button class="btn icon sm" type="button" data-openproject="${esc(k)}" title="Open the project page" aria-label="Open the project page">${icon('ext', 'sm')}</button>` : ''}</div>`;
    const empty = q ? '<p class="rail-empty">No session matches.</p>'
      : `<p class="rail-empty">No sessions yet.</p>${k !== '__none' ? `<button class="btn sm" type="button" data-act="new-in-project" data-id="${esc(k)}">${icon('plus', 'sm')}New session here</button>` : ''}`;
    return head + (list.length ? list.map((s) => railRow(s, true)).join('') : empty);
  }
  const rows = wrProjectKeys().map((key) => {
    const list = wrInProject(ss, key).sort(byTime);
    if (q && !railFold(pname(key)).includes(q) && !list.some((s) => railFold(s.title).includes(q))) return '';
    const w = list.filter(isWaiting).length, r = list.filter((s) => s.live === 'running').length, u = list.filter(isUnread).length;
    const pill = w ? `<span class="rail-pill w">${w} needs you</span>` : r ? `<span class="rail-pill r">${r} working</span>` : u ? `<span class="rail-pill u">${u} new</span>` : '';
    const sub = list.length ? `${list.length} ${list.length === 1 ? 'session' : 'sessions'} · ${ago(list[0].updated_at)}` : 'No sessions yet';
    // New session button on the right of the row (next to +, in the container, since the row itself is a button)
    return `<div class="rail-pjrow"><button class="rail-item rail-proj" type="button" data-act="rail-in" data-id="${esc(key)}" title="${esc(pname(key))}">${logo(key)}<span class="rail-text"><b>${esc(pname(key))}</b><small>${sub}</small></span>${pill}<span class="rail-chev">›</span></button>${railNewBtn(key)}</div>`;
  }).join('');
  return rows || `<p class="rail-empty">${q ? 'No project matches.' : 'No projects yet.'}</p>`;
}
function railBody() {
  if (state.railTab === 'projects') return railProjects();
  // Ctrl+1…9 shortcuts keep working; numbers are not shown on the shelf
  // Search: across all (unarchived) sessions, by session or project name; one list
  const fold = railFold;
  const q = fold((state.railQ || '').trim());
  if (q) {
    const hits = (state.data?.sessions || []).filter((s) => !s.archived && fold(`${s.title} ${project(s.project_id)?.name || ''} ${originName(s)}`).includes(q))
      .sort((a, b) => b.updated_at - a.updated_at);
    return hits.length ? `<div class="rail-group"><div class="rail-title">${hits.length} ${hits.length === 1 ? 'session' : 'sessions'}</div>${hits.slice(0, 60).map((x) => railRow(x)).join('')}</div>`
      : '<p class="rail-empty">No session matches.</p>';
  }
  return railGroups().map((g) => `<div class="rail-group"><div class="rail-title">${g.title}</div>${g.list.map((x) => railRow(x)).join('')}${g.key === 'recent' && (g.more || state.railMore) ? `<div class="rail-more">${g.more ? '<button class="btn sm ghost" type="button" data-act="rail-more">Show more</button>' : ''}${state.railMore ? '<button class="btn sm ghost" type="button" data-act="rail-less">Show less</button>' : ''}</div>` : ''}</div>`).join('');
}
/** Phone and narrow screen: horizontal strip below the header (only if there are at least two sessions) */
function stripBody() {
  const list = railOrder();
  if (list.length < 2) return '';
  return list.map((s) => { const [cls] = railState(s); return `<button class="strip-item ${s.id === state.sessionId ? 'on' : ''}" type="button" data-rail="${s.id}" title="${esc(s.title)}">${cls ? `<span class="rail-dot ${cls}"></span>` : ''}<span class="strip-t">${esc(s.title)}</span></button>`; }).join('');
}
function paintRail() {
  if (state.route !== 'session') return;
  const r = $('#rail'); if (r) { if (!$('#rail-list')) r.innerHTML = railTop(); const y = r.scrollTop; $('#rail-tabs').innerHTML = railTabs(); $('#rail-new').hidden = state.railTab !== 'recent'; $('#rail-list').innerHTML = railBody(); r.scrollTop = y; }
  const st = $('#strip'); if (st) { const x = st.scrollLeft; st.innerHTML = stripBody(); st.hidden = !st.innerHTML; st.scrollLeft = x; }
}
/** Project label in a row: doesn't open the session; the right list switches to that project's sessions in the Projects tab (search is cleared) */
document.addEventListener('click', (e) => {
  const tag = e.target.closest?.('#rail [data-railpj]'); if (!tag) return;
  e.preventDefault(); e.stopPropagation();
  state.railTab = 'projects'; store.set('aio-rail-tab', 'projects');
  state.railProj = tag.dataset.railpj; state.railQ = '';
  const q = $('#rail-q'); if (q) q.value = '';
  paintRail(); $('#rail').scrollTop = 0;
}, true);
function switchSession(id) {
  if (!id || id === state.sessionId) return;
  const ta = $('#composer-text');
  if (ta && state.sessionId) setDraft(state.sessionId, ta.value);
  go('session', { session: id, replace: true });
}

// ---------- 4-up view: four sessions side by side; each pane is a single-session frame (approvals, stream and message box work as usual) ----------
state.gridN = store.get('aio-grid-n') === '2' ? 2 : 4;
const gridSlots = () => [0, 1, 2, 3].slice(0, state.gridN);
state.grid = (() => { try { const g = JSON.parse(store.get('aio-grid') || '[]'); return [0, 1, 2, 3].map((i) => g[i] || null); } catch { return [null, null, null, null]; } })();
const saveGrid = () => store.set('aio-grid', JSON.stringify(state.grid));
const gridSession = (id) => (id ? state.data?.sessions.find((x) => x.id === id) : null);
/** Fill empty panes with sessions waiting for you, running and recent ones */
function fillGrid() {
  const queue = railOrder().map((s) => s.id).filter((id) => !state.grid.slice(0, state.gridN).includes(id));
  state.grid = state.grid.map((id, i) => (i >= state.gridN ? id : id && gridSession(id) ? id : queue.shift() || null));
  saveGrid();
}
function paneOptions(sel) {
  const order = railOrder();
  const rest = (state.data?.sessions || []).filter((s) => !s.archived && !order.includes(s)).slice(0, 40);
  const opt = (s) => `<option value="${s.id}" ${s.id === sel ? 'selected' : ''}>${esc(s.title)}</option>`;
  return `<option value="">Pick a session…</option>${order.length ? `<optgroup label="Active">${order.map(opt).join('')}</optgroup>` : ''}${rest.length ? `<optgroup label="Older">${rest.map(opt).join('')}</optgroup>` : ''}`;
}
function paneBar(i) {
  const id = state.grid[i];
  const s = gridSession(id);
  // War Room look: status as a colored light + uppercase label like on cards; a scanning line under the bar while running
  const st = s ? wrState(s) : '';
  return `${s ? provMark(s.provider) : icon('panes', 'sm')}
    <label class="tool-pill pane-pick" title="${esc(s?.title || 'Pick a session')}"><span class="pill-text"></span><select data-panepick="${i}" aria-label="Session in pane ${i + 1}">${paneOptions(id)}</select></label>
    ${s ? `<span class="wr-st pane-st pane-${st}"><i></i>${WR[st]}</span><span class="wr-age">${ago(s.updated_at)}</span>${st === 'working' ? '<span class="pane-scan"></span>' : ''}` : ''}
    <span class="spacer"></span>
    ${s ? `<button class="btn sm icon ghost" type="button" data-paneopen="${s.id}" aria-label="Open full screen" title="Open full screen">${icon('panel', 'sm')}</button>
      <button class="btn sm icon ghost" type="button" data-paneclear="${i}" aria-label="Empty this pane" title="Empty this pane">${icon('x', 'sm')}</button>` : ''}`;
}
function paneBody(i) {
  const s = gridSession(state.grid[i]);
  if (s) return `<iframe class="pane-frame" data-sid="${s.id}" src="/?pane=1#session-${s.id}" title="${esc(s.title)}"></iframe>`;
  const quick = railOrder().filter((x) => !state.grid.includes(x.id)).slice(0, 4);
  return `<div class="pane-empty"><p>Pick a session for this pane.</p>${quick.map((x) => `<button class="btn sm" type="button" data-panefill="${i}" data-id="${x.id}">${provMark(x.provider)}<span>${esc(x.title)}</span></button>`).join('')}</div>`;
}
function viewGrid() {
  if (!state.grid.slice(0, state.gridN).some((id) => gridSession(id))) fillGrid();
  return `<div class="grid-page wr navy wr-gridpage">
    <div class="grid-head wr-head">
      <div class="wr-brand"><span class="wr-mark">${icon('panes')}</span><div><h1>Grid</h1><small>${state.gridN} sessions side by side</small></div></div>
      <div class="seg" role="group" aria-label="Panes">${[2, 4].map((n) => `<button type="button" class="${state.gridN === n ? 'on' : ''}" data-gridn="${n}" aria-pressed="${state.gridN === n}">${n}</button>`).join('')}</div>
      <span class="spacer"></span>
      ${(state.data?.projects || []).length ? `<label class="tool-pill grid-proj" title="Fill the panes with a project's latest sessions">${icon('folder', 'sm')}<span class="pill-text"></span><select data-gridproj aria-label="Load a project's latest sessions">
        <option value="">Load a project…</option>${(state.data?.projects || []).map((p) => { const n = (state.data?.sessions || []).filter((s) => !s.archived && s.project_id === p.id).length; return n ? `<option value="${p.id}">${esc(p.name)} (${n})</option>` : ''; }).join('')}
      </select></label>` : ''}
      <button class="btn sm" type="button" data-act="grid-fill" title="Put sessions that need you, are working or were used recently into the empty panes">Fill empty panes</button></div>
    <div class="panes n${state.gridN}" id="panes">${gridSlots().map((i) => `<section class="pane" data-pane="${i}"><div class="pane-bar" id="pane-bar-${i}">${paneBar(i)}</div><div class="pane-body" id="pane-body-${i}">${paneBody(i)}</div></section>`).join('')}</div>
  </div>`;
}
/** Loads a project's latest sessions into panes (most recently updated first); remaining panes are emptied if the project has few sessions */
function loadProjectIntoGrid(pid) {
  const p = project(pid); if (!p) return;
  const list = (state.data?.sessions || []).filter((s) => !s.archived && isLatest(s) && s.project_id === pid).sort((a, b) => b.updated_at - a.updated_at).slice(0, state.gridN);
  gridSlots().forEach((i) => { state.grid[i] = list[i]?.id || null; });
  saveGrid();
  render();
  regridStream();
  toast(`${list.length} ${list.length === 1 ? 'session' : 'sessions'} from ${p.name}`);
}
/** Only the top bars (status, picker); frames are not reloaded */
function paintGridChrome() {
  for (const i of gridSlots()) {
    const bar = $(`#pane-bar-${i}`); if (bar) bar.innerHTML = paneBar(i);
    if (!state.grid[i]) { const body = $(`#pane-body-${i}`); if (body) body.innerHTML = paneBody(i); }
  }
  syncPills($('#panes'));
}
function setPane(i, id) {
  const other = state.grid.indexOf(id);
  if (id && other !== -1 && other !== i) { state.grid[other] = state.grid[i]; } // if it's already in another pane, swap
  state.grid[i] = id || null;
  saveGrid();
  regridStream();
  for (const j of new Set([i, other].filter((x) => x >= 0 && x < state.gridN))) {
    const bar = $(`#pane-bar-${j}`); if (bar) bar.innerHTML = paneBar(j);
    const body = $(`#pane-body-${j}`); if (body) body.innerHTML = paneBody(j);
  }
  syncPills($('#panes'));
  regridStream();
}

/** Pane events over one connection: panes register (session + last seen seq), events are forwarded to the right pane */
state.gridSubs = new Map();
let gridCtrl = null, gridTimer = null;
const FRAME_ROUTES = ['grid', 'warroom', 'project', 'compare']; // project: cards on the project page also open the War Room window
function stopGridStream() { gridCtrl?.abort(); gridCtrl = null; }
function regridStream() { clearTimeout(gridTimer); gridTimer = setTimeout(openGridStream, 150); }
async function openGridStream() {
  stopGridStream();
  // Frames: panes in Grid, the center window in War Room
  const shown = new Set(state.route === 'grid' ? state.grid.slice(0, state.gridN).filter(Boolean) : state.route === 'compare' ? cmpFrameIds() : state.wrOpen ? [state.wrOpen] : []);
  for (const id of state.gridSubs.keys()) if (!shown.has(id)) state.gridSubs.delete(id);
  if (!FRAME_ROUTES.includes(state.route) || !state.gridSubs.size) return;
  const ctrl = new AbortController();
  gridCtrl = ctrl;
  let delay = 1000;
  while (!ctrl.signal.aborted && FRAME_ROUTES.includes(state.route)) {
    const q = [...state.gridSubs].map(([id, after]) => `${id}:${after}`).join(',');
    try {
      await sse(`/api/streams?s=${encodeURIComponent(q)}`, ({ sid, ev }) => {
        if (ev.seq && ev.kind !== 'permission') state.gridSubs.set(sid, Math.max(state.gridSubs.get(sid) || 0, ev.seq));
        for (const f of document.querySelectorAll(`iframe.pane-frame[data-sid="${sid}"]`)) f.contentWindow?.postMessage({ type: 'pane-event', sid, ev }, location.origin);
      }, ctrl.signal);
      delay = 1000;
    } catch { if (ctrl.signal.aborted) return; }
    await new Promise((r) => setTimeout(r, delay));
    delay = Math.min(delay * 2, 15000);
  }
}
window.addEventListener('message', (e) => {
  if (EMBED || e.origin !== location.origin) return;
  const f = [...document.querySelectorAll('iframe.pane-frame')].find((x) => x.contentWindow === e.source);
  if (!f) return;
  // War Room window: Esc in the frame or sending (if the setting is on) closes the window
  if (f.classList.contains('wr-frame') && f.dataset.sid === state.wrOpen) {
    if (e.data?.type === 'pane-escape') { wrClose(); return; }
    if (e.data?.type === 'pane-moved' && e.data.id) { const id = e.data.id; refresh().then(() => { if (state.wrOpen) wrOpenSession(id); }); return; }
    if (e.data?.type === 'pane-sent') { if (state.wrAutoClose) { const s = gridSession(state.wrOpen); wrClose(); toast(`Sent to “${s?.title || 'session'}”`); } return; }
  }
  if (e.data?.type !== 'pane-stream' || f.dataset.sid !== e.data.id) return;
  state.gridSubs.set(e.data.id, Math.max(state.gridSubs.get(e.data.id) || 0, Number(e.data.after) || 0));
  regridStream();
});

// ---------- My Sessions (formerly War Room): all sessions on one board; clicking a box opens the session in the center window (same frame as a Grid pane) ----------
// View: 'latest' (cards, default; by project via ⋯ → Group by project), 'list' (All sessions list) or 'archived'.
// Projects moved to My Projects, To-do · Later · Scheduled to Plan; old saved selections open Latest.
state.wrProj = 'list'; // List on every open; a Cards choice lasts until the page reloads
state.wrGroup = store.get('aio-wr-group') === '1';
state.wrLatestN = 20;
state.wrFilter = 'all'; state.wrQ = ''; state.wrOpen = null; state.wrMore = new Set(); state.wrLog = null;
state.wrAutoClose = store.get('aio-wr-autoclose') !== '0';
const WR = { need: 'Needs you', error: 'Error', working: 'Working', unread: 'New reply', idle: 'Idle' };
const WR_RANK = { need: 0, error: 1, working: 2, unread: 3, idle: 4 };
function wrState(s) {
  if (s.live === 'waiting') return 'need';
  if (isWaiting(s)) return 'error';
  if (s.live === 'running') return 'working';
  if (isUnread(s)) return 'unread';
  return 'idle';
}
const wrIn = (s, f) => f === 'all' || (f === 'need' ? ['need', 'error'].includes(wrState(s)) : wrState(s) === f);
function wrLine(s, st) {
  if (st === 'need') return s.act?.startsWith('Needs approval') ? s.act : 'Needs approval';
  if (st === 'working') return s.act || 'Working…';
  if (st === 'error') return s.act?.startsWith('Error') ? s.act : s.last || 'Stopped with an error';
  return s.last || '';
}
// Every version is its own row ("Latest versions only" hides the older ones)
const wrSessions = () => (state.data?.sessions || []).filter((s) => !s.archived && isCurrent(s));
// War Room → Archived: archived sessions (not in other lists, but in search); most recently changed first, the search box at the top filters here too
const wrArchived = () => {
  const q = state.wrQ.trim().toLocaleLowerCase('tr');
  return (state.data?.sessions || []).filter((s) => s.archived).filter(wrInPf)
    .filter((s) => !q || [s.title, project(s.project_id)?.name, s.cwd, s.last].join(' ').toLocaleLowerCase('tr').includes(q))
    .sort((a, b) => b.updated_at - a.updated_at);
};
/**
 * The two My Sessions views (List, Cards) share the same filters: search, project, status, model.
 * Search runs on the server over titles, messages and commands (like the old All sessions list); until the reply arrives, local data is matched on title, project, folder, last message.
 */
state.wrProv = 'all'; state.wrFrom = 'all'; state.wrHits = null; let wrSearchTimer = null;
/** Where the session was opened (Started in filter): office | terminal | vscode | desktop | app | imported */
const wrFrom = (s) => (ORIGINS[s.origin] || s.origin === 'imported' ? s.origin : 'office');
function wrSearch() {
  clearTimeout(wrSearchTimer);
  const q = state.wrQ.trim();
  if (!q) { state.wrHits = null; return; }
  wrSearchTimer = setTimeout(async () => {
    const list = await api(`/api/sessions?q=${encodeURIComponent(q)}`).catch(() => null);
    if (!list || state.wrQ.trim() !== q) return;
    state.wrHits = { q, byId: new Map(list.map((x) => [x.id, x])) };
    wrPaintBoard();
  }, 250);
}
function wrList(anyStatus = false) {
  const q = state.wrQ.trim(), ql = q.toLocaleLowerCase('tr');
  const hits = q && state.wrHits?.q === q ? state.wrHits.byId : null;
  let base = wrSessions();
  const meta = (s) => [s.title, project(s.project_id)?.name, s.cwd, s.branch, s.last, s.model, acct(s.account_id)?.label, originName(s)].join(' ').toLocaleLowerCase('tr').includes(ql);
  if (hits) base = base.filter((s) => hits.has(s.id) || meta(s)).map((s) => (hits.has(s.id) ? { ...s, match: hits.get(s.id).match } : s));
  else if (q) base = base.filter(meta);
  return base.filter(wrInPf)
    .filter((s) => state.wrProv === 'all' || s.provider === state.wrProv)
    .filter((s) => state.wrFrom === 'all' || wrFrom(s) === state.wrFrom)
    .filter((s) => anyStatus || wrIn(s, state.wrFilter))
    .sort((a, b) => WR_RANK[wrState(a)] - WR_RANK[wrState(b)] || b.updated_at - a.updated_at);
}
/**
 * Latest: most recently updated first (no project order). First 20, +20 with "Show more".
 * No limit while searching or filtering (all matches, same order).
 */
function wrLatest(list) {
  const all = !!state.wrQ.trim() || state.wrFilter !== 'all' || state.wrProv !== 'all' || state.wrFrom !== 'all';
  const sorted = [...list].sort((a, b) => b.updated_at - a.updated_at);
  return all ? { shown: sorted, more: 0 } : { shown: sorted.slice(0, state.wrLatestN), more: Math.max(0, sorted.length - state.wrLatestN) };
}
function wrTile(s) {
  const st = wrState(s), p = project(s.project_id), a = acct(s.account_id);
  const model = s.model ? modelName(s.account_id, s.model) : '';
  return `<button class="wr-tile wr-${st}" type="button" data-wr="${s.id}"${cmpAttr(s)} title="${esc(s.title)}" style="--pc:${p ? p.color : 'var(--line)'}">
    <span class="wr-top"><span class="wr-st"><i></i>${WR[st]}</span>${movedTag(s)}${cmpTag(s)}${qTag(s)}${s.schedule_id ? `<span class="wr-sched-tag" title="Started by a scheduled task">${icon('timer', 'sm')}</span>` : ''}<span class="wr-mv hide-mobile" role="button" data-wrpop="${s.id}" title="Open in a window over this page" aria-label="Open in a window">${icon('popup', 'sm')}</span><span class="wr-mv wr-mv2" role="button" data-wrmove="${s.id}" title="Rename, change or remove the project, pin or archive" aria-label="Edit session">${icon('pencil', 'sm')}</span><span class="wr-age">${esc(ago(s.updated_at)).replace(/ ago$/, '<span class="wr-ago"> ago</span>')}</span></span>
    <span class="wr-proj" style="--pc:${p ? p.color : 'var(--dim)'}"><i></i>${esc(p ? p.name : 'No project')}</span>
    <span class="wr-title">${esc(s.title || 'Untitled')}${verBadge(s)}</span>
    <span class="wr-line">${esc(wrLine(s, st))}</span>
    ${st === 'need' ? wrAsk(s) : ''}
    <span class="wr-dir" title="${esc(s.cwd || '')}">${icon(s.mode === 'chat' ? 'chat' : 'folder', 'sm')}<span>${s.mode === 'chat' ? 'Chat · no folder' : esc(home(s.cwd) || '~').replace(/\//g, '/<wbr>')}</span></span>
    <span class="wr-meta">${cmpMeta(s) || `${provMark(s.provider)}<span>${esc(a?.label || PROVIDERS[s.provider]?.name || '')}</span>${model ? `<span>${esc(model)}</span>` : ''}`}</span>
  </button>`;
}
/**
 * List view row: same info as the card (status: just a colored dot, name on hover; approval buttons, ⏱ / version / queue tags; no account or model),
 * below it project · branch · last line (the matching spot when searching). No tool name (it has an icon); the app it was opened in shows inside the session. Click opens a window; buttons do their own thing.
 */
function wrRow(s) {
  const st = wrState(s);
  const text = s.match ? esc(s.match.snippet).replace(/\[\[/g, '<mark>').replace(/\]\]/g, '</mark>') : esc(wrLine(s, st));
  return `<div class="srow row wr-row wrr-${st}${s.archived ? ' archived' : ''}" role="button" tabindex="0" data-session="${s.id}"${cmpAttr(s)}>
    ${provMark(s.provider)}
    <span class="wr-st wr-row-st" title="${WR[st]}" aria-label="${WR[st]}" role="img"><i></i></span>
    <span class="sr-main">
      <span class="sr-l1"><a class="row-link" href="#session-${s.id}">${esc(s.title || 'Untitled')}</a>${verBadge(s)}${movedTag(s)}${cmpTag(s)}${qTag(s)}${s.schedule_id ? `<span class="wr-sched-tag" title="Started by a scheduled task">${icon('timer', 'sm')}</span>` : ''}</span>
      <span class="sr-l2">${projTag(s.project_id)}${verFrom(s) ? `<span class="ver-from">${esc(verFrom(s))}</span>` : ''}${branchTag(s)}${text ? `<span class="sr-msg">${text}</span>` : ''}</span>
    </span>
    ${st === 'need' ? `<span class="wr-row-ask">${wrAsk(s)}</span>` : '<span></span>'}
    <span class="sr-end"><span class="sr-when">${ago(s.updated_at)}</span>${s.archived ? cardActs(s) : cardActs(s).replace('<span class="card-acts">', `<span class="card-acts">${wrPopBtn(s.id, 'btn sm icon ghost hide-mobile')}`)}</span>
  </div>`;
}
/** Approve on the card without opening a window: Allow · Always · Deny (no Always in Codex); multiple-choice questions are answered in the window */
function wrAsk(s) {
  const a = s.ask;
  if (!a) return '';
  const n = s.pending > 1 ? `<span class="wr-ask-n">1/${s.pending}</span>` : '';
  if (a.choice) return `<span class="wr-ask"><span class="wr-ab" role="button">Answer</span>${n}</span>`;
  const b = (k, label) => `<span class="wr-ab wr-ab-${k}" role="button" data-wrask="${k}" data-sid="${s.id}" data-req="${esc(a.reqId)}">${label}</span>`;
  return `<span class="wr-ask">${b('allow', 'Allow')}${s.provider === 'openai' ? '' : b('always', 'Always')}${b('deny', 'Deny')}${n}</span>`;
}
// Approval buttons on the card don't open the card; the answer goes through the existing /permission endpoint
document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-wrask]');
  if (!b) return;
  e.preventDefault(); e.stopPropagation();
  const row = b.closest('.wr-ask');
  if (row.classList.contains('busy')) return;
  row.classList.add('busy');
  const k = b.dataset.wrask, s = gridSession(b.dataset.sid);
  try {
    const r = await api(`/api/sessions/${b.dataset.sid}/permission`, { method: 'POST', body: { reqId: b.dataset.req, allow: k !== 'deny', always: k === 'always' } });
    if (!r.ok) throw new Error('Already answered');
    toast(`${{ allow: 'Allowed', always: 'Allowed for this session', deny: 'Denied' }[k]} · ${s?.title || 'session'}`);
  } catch (er) { toast(er.status === 404 ? 'This approval was already answered' : er.message, false); }
  refresh().catch(() => {}); // the card is redrawn with its new state (Working or the next approval)
}, true);
const wrSec = (key, title, color, list, extra = '', more = 0) => `<section class="wr-sec">
  <div class="wr-sec-h"><i style="background:${color}"></i><span class="wr-sec-t" title="${esc(title)}">${esc(title)}</span><span class="n">${list.length + more}</span>${extra}</div>
  <div class="wr-grid">${list.map(wrTile).join('')}${more ? `<button class="wr-more" type="button" data-wrmore="${esc(key)}">Show ${more} more</button>` : ''}</div></section>`;
const wrBoard = () => wrProjectView(wrList());
/** Projects ordered by most recently opened (ties by name); '__none' at the end if there are sessions without a project */
function wrProjectKeys() {
  // If ordered manually, use that order (shared with Channels); projects without a position (newly opened) go first, newest first
  const ps = [...(state.data?.projects || [])].sort((a, b) => (a.sort_order != null) - (b.sort_order != null) || (a.sort_order ?? 0) - (b.sort_order ?? 0) || b.created_at - a.created_at || a.name.localeCompare(b.name)).map((p) => p.id);
  return wrSessions().some((s) => !project(s.project_id)) ? [...ps, '__none'] : ps;
}
const wrInProject = (ss, k) => ss.filter((s) => (k === '__none' ? !project(s.project_id) : s.project_id === k));
const WR_VIEWS = ['latest', 'list', 'board', 'archived'];
// Unpushed work: uncommitted files / commits not on the remote in the project's repos (the server scans once a minute, read-only)
state.gitState = null; state.gitAt = 0;
function loadGitState() {
  if (Date.now() - state.gitAt < 60_000) return;
  state.gitAt = Date.now();
  api('/api/git-state').then((r) => {
    const before = JSON.stringify(state.gitState); state.gitState = r;
    if (before !== JSON.stringify(r)) paintOvTidy();
    if (before === JSON.stringify(r)) return;
    if (state.route === 'projects') paintProjects();
    const g = $('#wr-gitwarn'); if (g && state.route === 'project') g.innerHTML = gitWarn(state.projectId);
  }).catch(() => {});
}
const gitText = (r) => [r.dirty ? `${r.dirty} ${r.dirty === 1 ? 'file' : 'files'} not committed` : '', r.unpushed ? `${r.unpushed} ${r.unpushed === 1 ? 'commit' : 'commits'} not pushed` : ''].filter(Boolean).join(' · ');
const gitDot = (pid) => { const l = state.gitState?.[pid]; return l?.length ? `<span class="git-dot" title="${esc(l.map((r) => `${base(r.root)}: ${gitText(r)}`).join('\n'))}"></span>` : ''; };
/** In the project panel: an orange row for each repo with pending work (its folder can be opened in VS Code / Terminal) */
function gitWarn(pid) {
  const l = state.gitState?.[pid] || [];
  return l.map((r) => `<div class="git-warn">${icon('branch', 'sm')}<span><b title="${esc(home(r.root))}">${esc(base(r.root))}</b>${r.branch && r.branch !== 'HEAD' ? ` <small>${esc(r.branch)}</small>` : ''}<br>${esc(gitText(r))}<br><button class="btn sm git-act" type="button" data-gitcommit="${esc(r.root)}" data-pid="${esc(pid)}" data-push="${r.dirty ? '' : '1'}" title="Opens New session in this folder with the request written; nothing runs until you press Start">${icon(r.dirty ? 'check' : 'send', 'sm')}${r.dirty ? 'Commit' : 'Push'}</button></span>
    <span class="wr-ps-open"><button class="btn sm icon ghost" type="button" data-openin="vscode" data-path="${esc(r.root)}" title="Open in VS Code" aria-label="Open in VS Code">${icon('code', 'sm')}</button><button class="btn sm icon ghost" type="button" data-openin="terminal" data-path="${esc(r.root)}" title="Open in Terminal" aria-label="Open in Terminal">${icon('terminal', 'sm')}</button><button class="btn sm icon ghost" type="button" data-gitdismiss="${esc(r.root)}" data-sig="${esc(r.sig)}" title="Hide until this repository changes" aria-label="Hide">${icon('x', 'sm')}</button></span></div>`).join('');
}
/**
 * Commit (or just push): the New session window opens in that repo, with the project selected and the request written in the message box.
 * Nothing runs until Start is pressed; account and model are the user's choice (commit/push only when the user asks).
 */
function gitCommit(root, pid, pushOnly) {
  saveDraft();
  Object.assign(draft, { project: project(pid) ? pid : '', mode: 'agent', cwd: home(root), cwdTouched: true, title: '',
    text: pushOnly ? `Push the commits in ${base(root)} that are not on the remote yet. Tell me what you pushed.`
      : `Review the uncommitted changes in ${base(root)}, write a commit message, commit and push. Show me the message before committing.` });
  closeSheet(); sheetNew();
}
/** Hide the warning: hidden while the repo stays the same (on the server, across devices); shows again on a new change or commit. With Undo. */
async function gitDismiss(root, sig) {
  const set = async (v) => { await api('/api/git-state/dismiss', { method: 'POST', body: { root, sig: v } }); state.gitAt = 0; loadGitState(); };
  try {
    for (const k in state.gitState || {}) { state.gitState[k] = state.gitState[k].filter((r) => r.root !== root); if (!state.gitState[k].length) delete state.gitState[k]; }
    const g = $('#wr-gitwarn'); if (g && state.route === 'project') g.innerHTML = gitWarn(state.projectId);
    if (state.route === 'projects') paintProjects();
    await set(sig);
    toast(`Hidden until ${base(root)} changes`, true, { label: 'Undo', fn: () => set(null).catch((e) => toast(e.message, false)) });
  } catch (e) { toast(e.message, false); }
}
/** Project filter (in the My Sessions header): all projects, a single project or those without a project; preference on the device */
state.wrPf = store.get('aio-wr-pf') || 'all';
const wrPfOk = () => { if (state.wrPf !== 'all' && state.wrPf !== '__none' && !project(state.wrPf)) state.wrPf = 'all'; return state.wrPf; };
const wrInPf = (s) => { const f = wrPfOk(); return f === 'all' || (f === '__none' ? !project(s.project_id) : s.project_id === f); };
function wrPfSelect() {
  const f = wrPfOk(), p = project(f), all = wrSessions();
  const opt = (k, label) => `<option value="${esc(k)}" ${f === k ? 'selected' : ''}>${label}</option>`;
  const ps = wrProjectKeys().filter((k) => k !== '__none').map(project);
  return `<label class="tool-pill proj-filter wr-pf" style="--pc:${p ? p.color : 'var(--dim)'}" title="Show sessions from">${p ? '<span class="pc-dot"></span>' : icon('folder', 'sm')}<span class="pill-text"></span><select id="wr-pf" aria-label="Project">
    ${opt('all', 'All projects')}${ps.map((x) => opt(x.id, `${esc(x.name)} (${wrInProject(all, x.id).length})`)).join('')}${all.some((s) => !project(s.project_id)) ? opt('__none', 'No project') : ''}
  </select></label>`;
}
/** List | Cards icons: in the list, to the right of the filter row; in cards, to the right of the search row (not in the header) */
const wrViewSeg = () => {
  const v = state.wrProj === 'list' ? 'list' : state.wrProj === 'board' ? 'board' : 'cards';
  const b = (k, to, ic, t, l) => `<button type="button" class="${v === k ? 'on' : ''}" data-wrproj="${to}" aria-pressed="${v === k}" title="${t}" aria-label="${l}">${icon(ic, 'sm')}</button>`;
  return `<div class="seg wr-vseg" role="group" aria-label="View">${b('list', 'list', 'menu', 'Show as a list', 'List')}${b('cards', 'latest', 'grid', 'Show as cards', 'Cards')}</div>`; // the live board is in War Room → Live
};
/** Status filter (replaces the old counter boxes, which were both buttons and filters) */
function wrStatusSelect() {
  const all = wrSessions().filter(wrInPf);
  const opts = [['all', 'Any status'], ['need', 'Needs you'], ['working', 'Working'], ['unread', 'New reply'], ['idle', 'Idle']];
  return `<label class="tool-pill wr-sf${state.wrFilter !== 'all' ? ' on' : ''}" title="Show sessions that are">${icon('clock', 'sm')}<span class="pill-text"></span><select id="wr-sf" aria-label="Status">
    ${opts.map(([k, l]) => `<option value="${k}" ${state.wrFilter === k ? 'selected' : ''}>${l}${k === 'all' ? '' : ` (${all.filter((s) => wrIn(s, k)).length})`}</option>`).join('')}</select></label>`;
}
const wrFiltered = () => !!state.wrQ.trim() || state.wrFilter !== 'all' || state.wrProv !== 'all' || state.wrFrom !== 'all' || wrPfOk() !== 'all';
/** Started in filter: only places that have sessions; hidden if there is only one */
const WR_FROM = { office: 'AI Office', terminal: 'Terminal', vscode: 'VS Code', desktop: 'Desktop app', app: 'Other app', imported: 'Imported' };
function wrFromSelect() {
  const n = {}; for (const s of wrSessions()) n[wrFrom(s)] = (n[wrFrom(s)] || 0) + 1;
  const ks = Object.keys(WR_FROM).filter((k) => n[k]);
  if (ks.length < 2 && state.wrFrom === 'all') return '';
  return `<label class="tool-pill wr-ff${state.wrFrom !== 'all' ? ' on' : ''}" title="Show sessions started in">${icon('laptop', 'sm')}<span class="pill-text"></span><select id="wr-ff" aria-label="Started in">
    <option value="all" ${state.wrFrom === 'all' ? 'selected' : ''}>Started anywhere</option>${ks.map((k) => `<option value="${k}" ${state.wrFrom === k ? 'selected' : ''}>${WR_FROM[k]} (${n[k]})</option>`).join('')}</select></label>`;
}
/** "Latest versions only": hides old versions (those continued in a newer one) in every list; shown only when there are any */
function wrLatestToggle() {
  const on = latestOnly();
  if (!on && !(state.data?.sessions || []).some((s) => !s.archived && isOldVersion(s))) return '';
  return `<button class="tool-pill wr-lo${on ? ' on' : ''}" type="button" data-act="latest-only" aria-pressed="${on}" title="${on ? 'Show every version again' : 'Hide versions whose work continued in a newer one'}">${icon('transfer', 'sm')}Latest versions only</button>`;
}
/** Model filter: only providers that have sessions */
function wrProvSelect() {
  const have = new Set(wrSessions().map((s) => s.provider));
  const ps = Object.keys(PROVIDERS).filter((k) => have.has(k));
  if (ps.length < 2 && state.wrProv === 'all') return '';
  return `<label class="tool-pill wr-mf${state.wrProv !== 'all' ? ' on' : ''}" title="Show sessions of">${state.wrProv === 'all' ? icon('sparkles', 'sm') : provMark(state.wrProv)}<span class="pill-text"></span><select id="wr-mf" aria-label="Model">
    <option value="all" ${state.wrProv === 'all' ? 'selected' : ''}>Any model</option>${ps.map((k) => `<option value="${k}" ${state.wrProv === k ? 'selected' : ''}>${esc(PROVIDERS[k].name)}</option>`).join('')}</select></label>`;
}
/**
 * Waiting for you: if any, a box right below the filter row (the Needs you rows from Home; approvals are given in the row).
 * Follows the project filter, not the status or model filter; the sessions also stay in the list below. No box if none.
 */
state.wrNeedsAll = false;
function wrNeedsBox() {
  if (state.wrProj === 'archived' || state.wrProj === 'board') return ''; // On the War Room board the first column is already the waiting ones
  const ss = wrSessions().filter(wrInPf).filter((s) => ['need', 'error'].includes(wrState(s))).sort((a, b) => b.updated_at - a.updated_at);
  if (!ss.length) return '';
  const SHOW = 5;
  return `<section class="panel hm-sec hm-needs wr-needs"><div class="hm-sh"><h2>Needs you</h2><span class="hm-n warn">${ss.length}</span><span class="spacer"></span><span class="hm-hint hide-mobile">Press <kbd>N</kbd> for the next one</span>${ss.length > SHOW ? `<button class="linkish hm-more" type="button" data-wrneedsall>${state.wrNeedsAll ? 'Show less' : `Show all ${ss.length}`}</button>` : ''}</div>
    <div class="hm-rows">${(state.wrNeedsAll ? ss : ss.slice(0, SHOW)).map(hmNeedRow).join('')}</div></section>`;
}
// Row and Open/Answer in the box: window on desktop, session page on phone (approval buttons have their own handler)
document.addEventListener('click', (e) => {
  if (state.route !== 'warroom') return;
  if (e.target.closest('[data-wrneedsall]')) { state.wrNeedsAll = !state.wrNeedsAll; const el = $('#wr-needs'); if (el) el.innerHTML = wrNeedsBox(); return; }
  const r = e.target.closest('.wr-needs [data-session]');
  if (!r || e.metaKey || e.ctrlKey || e.target.closest('[data-wrask], [data-hmswitch]')) return;
  e.preventDefault(); e.stopPropagation();
  wrOpen(r.dataset.session);
}, true);
const wrCount = (n) => `${n} ${n === 1 ? 'session' : 'sessions'}`;
/** Plain text below the header: how many sessions, how many wait for you, how many are running (not clickable) */
function wrSummary(ss) {
  const n = (sts) => ss.filter((s) => sts.includes(wrState(s))).length;
  const need = n(['need', 'error']), work = n(['working']), nw = n(['unread']);
  return [`${ss.length} ${ss.length === 1 ? 'session' : 'sessions'}`, need ? `<b class="wr-sum-need">${need} need${need === 1 ? 's' : ''} you</b>` : '', work ? `<b class="wr-sum-work">${work} working</b>` : '', nw ? `<b class="wr-sum-new">${nw} new</b>` : ''].filter(Boolean).join(' · ');
}
/**
 * Buttons to the right of the header (replacing the old ⋯ menu, where they were easy to miss): Organize unfiled (if any, with count),
 * Archived, full screen. Group by project is in the filter row (wrGroupBtn).
 */
function wrHeadBtns() {
  const n = (state.data?.sessions || []).filter((s) => s.archived).length;
  const org = (state.data?.sessions || []).filter((s) => !s.project_id && !s.archived).length;
  const arch = state.wrProj === 'archived';
  return `${org ? `<button class="btn sm org-btn hide-mobile" type="button" data-act="organize" title="Claude suggests projects for sessions that are not in one; nothing changes until you apply">${icon('spark', 'sm')}Organize ${org} unfiled</button>` : ''}
    ${state.war ? '' : `<button class="btn sm icon ghost wr-hb${arch ? ' on' : ''}" type="button" data-wrproj="${arch ? 'list' : 'archived'}" aria-pressed="${arch}" title="${arch ? 'Back to sessions' : `Archived sessions (${n}); still in search`}" aria-label="Archived sessions">${icon('archive', 'sm')}</button>`}
    <button class="btn sm icon ghost wr-hb wr-fsb hide-mobile" type="button" data-wrfull title="Full screen" aria-label="Full screen"><span class="wr-fs-on">${icon('expand', 'sm')}</span><span class="wr-fs-off">${icon('minimize', 'sm')}</span></button>`;
}
/** Group by project: one section per project (in both List and Cards) */
const wrGroupBtn = () => `<button class="btn sm ghost wr-groupbtn${state.wrGroup ? ' on' : ''}" type="button" data-wrgroup aria-pressed="${state.wrGroup}" title="${state.wrGroup ? 'One list, latest on top' : 'A section for each project'}">${icon('folder', 'sm')}<span>By project</span></button>`;
state.liveFocus = null; state.liveDoneN = 10; // Recently finished: 10, grows with "Show 10 more"
function liveQueue(all) {
  const byNew = (a, b) => b.updated_at - a.updated_at;
  const need = all.filter((s) => wrState(s) === 'need').sort(byNew).concat(all.filter((s) => wrState(s) === 'error').sort(byNew));
  const work = all.filter((s) => wrState(s) === 'working').sort(byNew), nw = all.filter((s) => wrState(s) === 'unread').sort(byNew);
  const doneAll = all.filter((s) => wrState(s) === 'idle').sort(byNew), done = doneAll.slice(0, state.liveDoneN);
  const hero = need.find((s) => s.id === state.liveFocus) || need[0];
  const lead = (s, cls = '') => { const p = project(s.project_id); return p ? pjLogo(p, cls) : `<span class="lq-pv ${cls}">${provMark(s.provider)}</span>`; };
  const meta = (s) => { const p = project(s.project_id), a = acct(s.account_id); return `${p ? `<span style="color:${p.color};font-weight:650">${esc(p.name)}</span> · ` : 'No project · '}${[a?.label || PROVIDERS[s.provider]?.name, ago(s.updated_at)].filter(Boolean).map(esc).join(' · ')}`; };
  let heroHtml;
  if (!hero) heroHtml = `<div class="lq-hero calm"><div class="lq-lbl ok">${icon('check', 'sm')}Nothing needs you right now</div><p>Approvals and errors from every session land here, one at a time, with their buttons.</p></div>`;
  else {
    const st = wrState(hero), limited = effStatus(hero) === 'limited', cmd = (hero.act || '').replace(/^Needs approval:?\s*/, '');
    const b = (k, l, cls = '') => `<span class="btn ${cls}" role="button" data-wrask="${k}" data-sid="${hero.id}" data-req="${esc(hero.ask?.reqId || '')}">${l}</span>`;
    const acts = st === 'need' ? (hero.ask && !hero.ask.choice ? `<span class="wr-ask lq-ask">${b('allow', 'Allow', 'lq-allow')}${hero.provider === 'openai' ? '' : b('always', 'Always')}${b('deny', 'Deny')}</span>` : `<button class="btn lq-allow" type="button" data-pjgo="${hero.id}">Answer</button>`)
      : `${limited ? `<button class="btn lq-allow" type="button" data-hmswitch="${hero.id}">Switch account</button>` : ''}`;
    heroHtml = `<div class="lq-hero ${st}"><div class="lq-lbl"><span class="lq-dot"></span>${st === 'need' ? 'Needs you' : limited ? 'Limit reached' : 'Error'} · ${need.indexOf(hero) + 1} of ${need.length}</div>
      <div class="lq-who">${lead(hero, 'lq-big')}<div><h3>${esc(hero.title || 'Untitled')}</h3><small>${meta(hero)}</small></div></div>
      ${st === 'need' && cmd && cmd !== 'Needs approval' ? `<div class="lq-what">${esc(PROVIDERS[hero.provider]?.name || 'The agent')} wants to run:</div><code class="lq-cmd">${esc(cmd)}</code>` : st !== 'need' ? `<div class="lq-err">${esc(wrLine(hero, st))}</div>` : ''}
      <div class="lq-acts">${acts}<span class="spacer"></span><button class="btn ghost hide-mobile" type="button" data-wrpop="${hero.id}" data-tip="Open in a window over this page">${icon('popup', 'sm')}Window</button><button class="btn ghost" type="button" data-pjgo="${hero.id}">Open session ›</button></div></div>`;
  }
  const qrow = (s) => `<button type="button" class="lq-q ${wrState(s)}" data-livefocus="${s.id}"><span class="lq-dot"></span>${lead(s, 'lq-sm')}<span class="t"><b>${esc(s.title || 'Untitled')}</b> · ${pname(s)} · ${esc(wrLine(s, wrState(s)).replace(/^Needs approval:?\s*/, ''))}</span>${pop(s)}<em>${esc(ago(s.updated_at).replace(/ ago$/, ''))}</em></button>`;
  // Row: logo, name, when; below it the project name (in its color) and the current step / last reply if any
  // Open in a window (as on cards and the list; desktop): inside the row, visible on hover
  const pop = (s) => `<span class="lq-pop hide-mobile" role="button" tabindex="0" data-wrpop="${s.id}" data-tip="Open in a window over this page" aria-label="Open in a window">${icon('popup', 'sm')}</span>`;
  const pname = (s) => { const p = project(s.project_id); return p ? `<span class="lq-pn" style="color:${p.color}">${esc(p.name)}</span>` : '<span class="lq-pn">No project</span>'; };
  const side = (s, line, cls = '') => `<button type="button" class="lq-w ${cls}" data-pjgo="${s.id}"><span class="lq-wt">${lead(s, 'lq-sm')}<b>${esc(s.title || 'Untitled')}</b>${pop(s)}<em>${esc(ago(s.updated_at).replace(/ ago$/, ''))}</em></span><span class="lq-sub">${pname(s)}${line ? `<code>${esc(line)}</code>` : ''}</span>${cls === 'run' ? '<span class="lq-scan"></span>' : ''}</button>`;
  const rest = need.filter((s) => s !== hero);
  return `<div class="wb-top"><span class="wr-clock" title="Live"><i></i><b id="wr-clock">${wrClock()}</b></span><span>${need.length} need you · ${work.length} working · ${nw.length} new</span><span class="spacer"></span><span class="hide-mobile"><kbd>N</kbd> next · <kbd>A</kbd> allow · <kbd>D</kbd> deny</span></div>
    <div class="lq-grid">
      <div class="lq-main">${heroHtml}${rest.length ? `<h4 class="lq-h">Next in line</h4><div class="lq-queue">${rest.map(qrow).join('')}</div>` : ''}
        <section class="lq-box"><h4 class="lq-h"><span class="lq-dot run"></span>Working now <em>${work.length}</em></h4>${work.map((s) => side(s, `› ${humanAct(s.act) || 'Working…'}`, 'run')).join('') || '<p class="lq-none">Nothing running.</p>'}</section>
        <section class="lq-box"><h4 class="lq-h"><span class="lq-dot new"></span>New replies <em>${nw.length}</em></h4>${nw.map((s) => side(s, s.last ? s.last.slice(0, 140) : '')).join('') || '<p class="lq-none">You have read everything.</p>'}</section></div>
      <div class="lq-side">
        <section class="lq-box"><h4 class="lq-h"><span class="lq-dot idle"></span>Recently finished <em>${doneAll.length}</em></h4>${done.map((s) => `<button type="button" class="lq-d" data-pjgo="${s.id}">${lead(s, 'lq-sm')}<b>${esc(s.title || 'Untitled')}</b>${pname(s)}${pop(s)}<em>${esc(ago(s.updated_at).replace(/ ago$/, ''))}</em></button>`).join('') || '<p class="lq-none">—</p>'}
          ${doneAll.length > done.length ? `<button class="lq-more" type="button" data-livemore>Show ${Math.min(10, doneAll.length - done.length)} more</button>` : ''}</section>
      </div>
    </div>`;
}
document.addEventListener('click', (e) => {
  if (e.target.closest?.('[data-livemore]')) { state.liveDoneN += 10; wrPaintBoard(); return; }
  const b = e.target.closest?.('[data-livefocus]'); if (!b || e.target.closest('[data-wrpop]')) return; state.liveFocus = b.dataset.livefocus; wrPaintBoard();
});
/** Next scheduled task: a thin strip above the cards (goes to Plan); count of others today if any. Follows the project in the filter. */
function wrNextSched() {
  loadSchedules();
  if (state.wrProj === 'archived') return '';
  const f = wrPfOk();
  const up = schOn().filter((x) => x.next_run_at && !x.hold_reason && (f === 'all' || x.project_id === f)).sort((a, b) => a.next_run_at - b.next_run_at);
  if (!up.length) return '';
  const x = up[0], p = project(x.project_id);
  const mins = Math.round((x.next_run_at - Date.now()) / 60000);
  const rel = mins < 1 ? 'now' : mins < 60 ? `in ${mins} min` : mins < 1440 ? `in ${Math.round(mins / 60)} h` : '';
  const end = new Date(); end.setHours(23, 59, 59, 999);
  const more = up.slice(1).filter((y) => y.next_run_at <= end.getTime()).length;
  return `<div class="wr-next">${icon('timer', 'sm')}<span class="wr-next-l">Next scheduled</span><b class="wr-next-t">${esc(schWhen(x.next_run_at))}</b><button class="linkish wr-next-n" type="button" data-schedit="${x.id}" title="Edit this scheduled task">${esc(x.name)}</button>${p ? `<span class="wr-next-p" style="--pc:${p.color}"><i></i>${esc(p.name)}</span>` : ''}${rel ? `<span class="dim">${rel}</span>` : ''}<span class="spacer"></span>${more ? `<span class="dim hide-mobile">+${more} more today</span>` : ''}<button class="btn sm ghost" type="button" data-go="plan">Plan ›</button></div>`;
}
async function archiveProject(id, on) {
  const p = project(id) || state.data?.archivedProjects?.find((x) => x.id === id);
  if (!p) return;
  if (!on) (state.unarchiving ||= new Set()).add(id);
  try { await api(`/api/projects/${id}/archive`, { method: 'POST', body: { on } }); } catch (er) { toast(er.message, false); return; }
  if (on && projOn(id)) go(state.war ? 'war-all' : 'projects');
  await refresh();
  if (on) toast(`${p.name} archived. Find it at the bottom of My Projects; it comes back by itself when a new session starts there.`, true, { label: 'Undo', fn: () => archiveProject(id, false) });
  else toast(`${p.name} is back in the lists`);
}
function wrProjectView(list) {
  if (!WR_VIEWS.includes(state.wrProj)) state.wrProj = 'latest';
  const sel = state.wrProj;
  // All sessions: top-to-bottom list (search in titles, messages and commands; project and model filter)
  // War Room → Live · Focus queue: in front, the next job waiting for you
  // with big approval buttons, below it the queue, running sessions (what they're doing right now) and new replies; recently finished on the right. N next, A approve, D deny.
  if (sel === 'board') return `<div class="wr-pj-main wr-warboard lq">${liveQueue(wrList(true))}</div>`;
  // List: the same sessions row by row (pinned first, then most recent activity); the matching spot shown in the row when searching
  if (sel === 'list') {
    const rows = [...list].sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || b.updated_at - a.updated_at);
    if (state.wrGroup) {
      // By project: section order as on cards (manual order, no project last); most recent activity first within a section
      const f = wrPfOk();
      const secs = wrProjectKeys().filter((k) => f === 'all' || k === f).map((k) => {
        const g = rows.filter((s) => (k === '__none' ? !project(s.project_id) : s.project_id === k));
        if (!g.length) return '';
        const p = project(k);
        const head = `<div class="wr-sec-h"><i style="background:${p ? p.color : 'var(--dim)'}"></i><span class="wr-sec-t">${esc(p ? p.name : 'No project')}</span><span class="n">${g.length}</span>${p ? `<button class="wr-sec-add" type="button" data-act="new-in-project" data-id="${p.id}" title="New session in ${esc(p.name)}">${icon('plus', 'sm')}New session</button>` : ''}<button class="wr-sec-add wr-sec-open" type="button" data-openproject="${esc(k)}" title="Open the project page">${icon('folder', 'sm')}<span class="lbl">Project</span></button></div>`;
        return `<section class="wr-sec">${head}<div class="results">${g.map(wrRow).join('')}</div></section>`;
      }).join('');
      return `<div class="wr-pj-main wr-list by-project">${secs || `<div class="wr-empty">${wrFiltered() ? 'No sessions match.' : 'No sessions yet.'}</div>`}</div>`;
    }
    return `<div class="wr-pj-main wr-list"><div class="results" id="wr-results">${rows.map(wrRow).join('') || `<div class="wr-empty">${wrFiltered() ? 'No sessions match.' : 'No sessions yet.'}</div>`}</div></div>`;
  }
  // By project: fixed order (doesn't move when status changes), most recently opened first within a section; new session and project page in the header
  const section = (k, cap) => {
    const g = wrInProject(list, k);
    if (!g.length) return '';
    const p = project(k);
    const n = (sts) => g.filter((s) => sts.includes(wrState(s))).length;
    const mini = [[n(['need', 'error']), '#f0a64a', 'need you'], [n(['working']), 'var(--ok)', 'working'], [n(['unread']), '#8fb0ff', 'new']].filter((x) => x[0]).map(([c, col, l]) => `<span style="color:${col}">${c} ${l}</span>`).join('');
    // First sessions + older ones waiting for you/running (in place); the rest under "Show more"
    const sorted = [...g].sort((a, b) => b.created_at - a.created_at);
    const every = state.wrMore.has(k) || state.wrQ;
    const shown = every ? sorted : sorted.filter((s, i) => i < cap || wrState(s) !== 'idle');
    const add = p ? `<button class="wr-sec-add" type="button" data-act="new-in-project" data-id="${p.id}" title="New session in ${esc(p.name)}">${icon('plus', 'sm')}New session</button>` : '';
    const page = `<button class="wr-sec-add wr-sec-open" type="button" data-openproject="${esc(k)}" title="Open the project page">${icon('folder', 'sm')}<span class="lbl">Project</span></button>`;
    return wrSec(k, p ? p.name : 'No project', p ? p.color : 'var(--dim)', shown, `<span class="mini">${mini}</span>${add}${page}`, sorted.length - shown.length);
  };
  const latest = () => {
    const { shown, more } = wrLatest(list);
    if (!shown.length) return '';
    return `<div class="wr-grid">${shown.map(wrTile).join('')}${more ? `<button class="wr-more" type="button" data-wrlatest>Show ${Math.min(20, more)} more</button>` : ''}</div>`;
  };
  const archived = () => {
    const g = wrArchived(), aps = state.data?.archivedProjects || [];
    const projs = aps.length ? `<div class="wr-sec-h"><i style="background:var(--dim)"></i>Archived projects<span class="n">${aps.length}</span></div><div class="wr-arch-projs" style="margin-bottom:16px">${aps.map((p) => { const c = (state.data?.sessions || []).filter((s) => s.project_id === p.id).length; return `<div class="wr-arch-proj">${pjLogo(p, 'war-logo')}<button class="linkish" type="button" data-openproject="${p.id}"><b>${esc(p.name)}</b></button><span class="muted">${c} ${c === 1 ? 'session' : 'sessions'} · archived ${ago(p.archived_at)}</span><span class="spacer"></span><button class="btn sm ghost" type="button" data-wrpunarch="${p.id}">${icon('archive', 'sm')}Unarchive</button></div>`; }).join('')}</div>` : '';
    return `${projs}<div class="wr-arch-bar">${icon('archive', 'sm')}<b>Archived sessions</b><span class="dim">${g.length} · hidden from the other lists, still in search. Unarchive from the pencil.</span><span class="spacer"></span><button class="btn sm" type="button" data-wrproj="latest">Back to sessions</button></div>
      ${g.length ? `<div class="wr-grid">${g.map(wrTile).join('')}</div>` : `<div class="wr-empty">${state.wrQ ? 'No archived session matches.' : 'Nothing archived. Archive a session from its pencil; it moves here.'}</div>`}`;
  };
  const f = wrPfOk();
  const body = sel === 'archived' ? archived() : state.wrGroup ? wrProjectKeys().filter((k) => f === 'all' || k === f).map((k) => section(k, 8)).join('') : latest();
  return `<div class="wr-pj-main by-${state.wrGroup && sel !== 'archived' ? 'project' : 'latest'}">${body || `<div class="wr-empty">${wrFiltered() ? 'No sessions match.' : 'No sessions yet.'}</div>`}</div>`;
}

// ---------- My Projects (#projects): project cards, search, ordering/renaming, archived projects at the bottom ----------
state.pjQ = '';
function viewProjects() {
  loadLater(); loadSchedules(); loadGitState();
  const n = (state.data?.projects || []).length, aps = state.data?.archivedProjects || [];
  return `<div class="wr navy wr-projects">
    <header class="wr-head">
      ${state.war ? wsBrand() : `<div class="wr-brand"><span class="wr-mark">${icon('folder')}</span><div><h1>Projects</h1><small>${n} ${n === 1 ? 'project' : 'projects'}</small></div></div>`}
      <span class="wr-acts">
        ${(() => { const org = (state.data?.sessions || []).filter((s) => !s.project_id && !s.archived).length; return org ? `<button class="btn sm org-btn hide-mobile" type="button" data-act="organize" title="Claude suggests projects for sessions that are not in one; nothing changes until you apply">${icon('spark', 'sm')}Organize ${org} unfiled</button>` : ''; })()}
        <button class="btn sm wr-new wr-new-s" type="button" data-act="new-project" title="New project">${icon('plus', 'sm')}<span>New project</span></button>
      </span>
      ${state.war ? wsTabs() : ''}
      <div class="wr-tools"><input class="input wr-search" id="pj-q" type="search" placeholder="Find a project…" value="${esc(state.pjQ)}" autocomplete="off" aria-label="Find a project"><span class="wr-count">Drag a card to reorder</span></div>
    </header>
    <div class="wr-board">
      <div class="pj-grid" id="pj-grid">${pjCards()}</div>
      ${aps.length ? `<details class="pj-arch"><summary>${icon('archive', 'sm')}Archived projects <em>${aps.length}</em><small>They come back by themselves when a new session starts there.</small></summary>
        <div class="wr-arch-projs">${aps.map((p) => { const c = (state.data?.sessions || []).filter((s) => s.project_id === p.id).length; return `<div class="wr-arch-proj"><span class="pc-dot" style="--pc:${p.color}"></span><button class="linkish" type="button" data-openproject="${p.id}"><b>${esc(p.name)}</b></button><span class="muted">${c} ${c === 1 ? 'session' : 'sessions'} · archived ${ago(p.archived_at)}</span><span class="spacer"></span><button class="btn sm ghost" type="button" data-wrpunarch="${p.id}">${icon('archive', 'sm')}Unarchive</button></div>`; }).join('')}</div></details>` : ''}
    </div>
  </div>`;
}
function paintProjects() { const g = $('#pj-grid'); if (g) g.innerHTML = pjCards(); }
/** Project initials ("Web App" → WA) and gradient logo (My Projects, project page, Home) */
const pjIni = (p) => (p ? p.name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toLocaleUpperCase('tr') : '—');
const pjLogo = (p, cls = '') => `<span class="pjb-logo ${cls}" style="--pc:${p ? p.color : '#7c839a'}">${esc(pjIni(p))}</span>`;
/** Soft area chart (SVG; catmull-rom curve → bezier, gradient fill in the project's color). Last 14 days of activity on cards. */
let areaN = 0;
function areaChart(vals, color, h = 56) {
  const w = 300, n = vals.length, max = Math.max(1, ...vals);
  const pts = vals.map((v, i) => [i * (w / (n - 1)), h - 5 - (v / max) * (h - 14)]);
  let d = `M${pts[0][0]},${pts[0][1].toFixed(1)}`;
  for (let i = 0; i < n - 1; i++) {
    const p0 = pts[i - 1] || pts[i], p1 = pts[i], p2 = pts[i + 1], p3 = pts[i + 2] || p2;
    d += ` C${(p1[0] + (p2[0] - p0[0]) / 6).toFixed(1)},${(p1[1] + (p2[1] - p0[1]) / 6).toFixed(1)} ${(p2[0] - (p3[0] - p1[0]) / 6).toFixed(1)},${(p2[1] - (p3[1] - p1[1]) / 6).toFixed(1)} ${p2[0].toFixed(1)},${p2[1].toFixed(1)}`;
  }
  const id = `ag${++areaN}`;
  return `<svg class="area-chart" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true"><defs><linearGradient id="${id}" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="${color}" stop-opacity=".32"/><stop offset="1" stop-color="${color}" stop-opacity="0"/></linearGradient></defs><path d="${d} L${w},${h} L0,${h} Z" fill="url(#${id})"/><path d="${d}" fill="none" stroke="${color}" stroke-width="2" vector-effect="non-scaling-stroke" stroke-linecap="round"/></svg>`;
}
/**
 * Project card · Dashboard:
 * initials gradient logo (as on the project page), name + status chip (waiting / running / new reply; click opens that session; on hover rename, archive, delete instead),
 * big "N sessions this week", last 2 sessions (tool logo, colored dot on the logo corner if there is a status; click opens), counts, a soft chart of the last 14 days at the bottom.
 */
function pjCards() {
  const q = foldText(state.pjQ), all = wrSessions();
  const keys = wrProjectKeys().filter((k) => !q || foldText(project(k)?.name || 'No project').includes(q));
  if (!keys.length) return `<div class="wr-empty">${q ? 'No project matches.' : 'No projects yet. A project keeps its sessions, folder and memory together.'}</div>`;
  const d0 = new Date(); d0.setHours(0, 0, 0, 0);
  const days = [...Array(14)].map((_, i) => d0.getTime() - (13 - i) * 864e5), wk = days[7];
  return keys.map((k) => {
    const p = project(k), g = wrInProject(all, k), color = p ? p.color : '#7c839a';
    const by = (sts) => g.filter((s) => sts.includes(wrState(s))).sort((a, b) => b.updated_at - a.updated_at);
    const need = by(['need', 'error']), work = by(['working']), nw = by(['unread']);
    const later = p ? laterItems().filter((x) => x.project_id === k).length : 0;
    const sch = p ? schOn().filter((x) => x.project_id === k) : [];
    const next = sch.filter((x) => x.next_run_at && !x.hold_reason).sort((a, b) => a.next_run_at - b.next_run_at)[0];
    // Last 14 days: sessions opened or active each day; number of active sessions in the last 7 days
    const inDay = (s, t, e) => (s.created_at >= t && s.created_at < e) || (s.updated_at >= t && s.updated_at < e);
    const perDay = days.map((t) => g.filter((s) => inDay(s, t, t + 864e5)).length);
    const thisWk = g.filter((s) => inDay(s, wk, wk + 7 * 864e5)).length;
    const chip = (cls, l, s) => `<button type="button" class="pjb-chip ${cls}" data-pjgo="${s.id}"><i></i>${l}</button>`;
    const st = need.length ? chip('need', `${need.length} need${need.length === 1 ? 's' : ''} you`, need[0]) : work.length ? chip('work', work.length > 1 ? `${work.length} working` : 'Working', work[0])
      : nw.length ? chip('new', `${nw.length} new`, nw[0]) : '<span class="pjb-chip idle">Idle</span>';
    const recent = [...g].sort((a, b) => b.updated_at - a.updated_at).slice(0, 2);
    const acts = p ? `<span class="pj-acts"><button class="btn sm icon ghost" type="button" data-pjren="${k}" aria-label="Rename" data-tip="Rename">${icon('pencil', 'sm')}</button><button class="btn sm icon ghost" type="button" data-wrparch="${k}" aria-label="Archive" data-tip="Archive: hidden from the lists, comes back when a new session starts there">${icon('archive', 'sm')}</button><button class="btn sm icon ghost" type="button" data-act="delete-project-ask" data-id="${k}" aria-label="Delete" data-tip="Delete: its sessions, folders and files stay">${icon('trash', 'sm')}</button></span>` : '';
    const num = (v, l) => `<span class="${v ? '' : 'zero'}"><b>${v}</b>${l}</span>`;
    return `<div class="pj-card pj-dash${need.length ? ' hot' : ''}" role="button" tabindex="0" data-pjcard="${esc(k)}"${p ? ` draggable="true" data-wrdrag="${k}"` : ''} style="--pc:${color}">
      <div class="pjd-in"><div class="pjd-hd"><span class="pjb-logo pjd-logo">${esc(p ? p.name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toLocaleUpperCase('tr') : '—')}</span><span class="pj-nm"><b class="pj-name">${esc(p ? p.name : 'No project')}</b>${gitDot(k)}</span>${st}${acts}</div>
        <div class="pjd-big"><b>${thisWk}</b><span>${thisWk === 1 ? 'session' : 'sessions'} this week</span></div>
        <div class="pjd-rows">${recent.length ? recent.map((s) => `<button type="button" class="pjb-r pjd-r wrr-${wrState(s)}" data-pjgo="${s.id}"><span class="pjd-pv">${provMark(s.provider)}<i></i></span><span>${esc(s.title || 'Untitled')}</span><em>${esc(ago(s.updated_at).replace(/ ago$/, ''))}</em></button>`).join('') : '<span class="pjb-none">No sessions yet</span>'}</div>
        <div class="pjd-nums">${num(g.length, g.length === 1 ? ' session' : ' sessions')}${later ? num(later, ' later') : ''}${sch.length ? num(sch.length, ' scheduled') : ''}${next ? `<span class="pjd-next">${icon('timer', 'sm')}${esc(schWhen(next.next_run_at))}</span>` : ''}</div></div>
      <div class="pjd-chart">${perDay.some(Boolean) ? areaChart(perDay, color, 64) : '<div class="pjd-flat"></div>'}</div>
    </div>`;
  }).join('');
}
document.addEventListener('click', (e) => { const b = e.target.closest?.('[data-pjgo]'); if (!b || e.target.closest('[data-wrpop]')) return; e.preventDefault(); e.stopPropagation(); wrOpen(b.dataset.pjgo); }, true);
document.addEventListener('input', (e) => { if (e.target.id === 'pj-q') { state.pjQ = e.target.value; paintProjects(); } });
// ---------- Project page (#project-<id>): folder, Open in, Run, ⋯ in the header; tabs Sessions · Plan · Skills · Files & memory · Artifacts ----------
state.projTab = 'sessions';
const PJ_TABS = [['sessions', 'Sessions'], ['plan', 'Plan'], ['skills', 'Skills'], ['files', 'Files & memory'], ['art', 'Artifacts']];
const projOn = (pid) => state.route === 'project' && state.projectId === pid;
function viewProject() {
  const id = state.projectId, none = id === '__none', p = project(id);
  const ap = p ? null : state.data?.archivedProjects?.find((x) => x.id === id), pp = p || ap;
  if (!none && !pp) return `<div class="wr navy wr-projpage"><div class="wr-board"><div class="wr-empty">This project no longer exists. <button class="btn sm" type="button" data-go="projects">My Projects</button></div></div></div>`;
  const ss = none ? wrInProject(wrSessions(), '__none') : (state.data?.sessions || []).filter((s) => s.project_id === id && isCurrent(s));
  const active = ss.filter((s) => !s.archived), archived = ss.filter((s) => s.archived);
  if (none || !PJ_TABS.some(([k]) => k === state.projTab)) state.projTab = 'sessions';
  const tab = state.projTab, dir = p?.home?.path || '';
  if (p) { loadLater(); loadSchedules(); if (!state.artifacts) loadArtifacts(); if (!state.skills) loadSkills().then(() => { if (projOn(id)) render(); }); }
  const cnt = p ? { sessions: active.length, plan: laterItems().filter((x) => x.project_id === id).length + (state.schedules || []).filter((x) => x.project_id === id).length, skills: (state.skills || []).filter((it) => it.scope === id).length, art: (state.artifacts?.items || []).filter((a) => a.session?.project === id).length } : {};
  const openIn = dir ? `<details class="tb-menu"><summary class="btn sm ghost" title="Open ${esc(home(dir))}">${icon('ext', 'sm')}<span>Open in</span></summary><div class="tb-list">
      <button type="button" data-openin="vscode" data-path="${esc(dir)}">${icon('code', 'sm')}VS Code</button>
      <button type="button" data-openin="terminal" data-path="${esc(dir)}">${icon('terminal', 'sm')}Terminal</button>
      <button type="button" data-openin="finder" data-path="${esc(dir)}">${icon('folder', 'sm')}Finder</button></div></details>` : '';
  // Visible buttons instead of a ⋯ menu: name edited in place in the header, color and folder in a dialog, archive, delete
  const more = p ? `<button class="btn sm icon ghost" type="button" data-act="edit-project" data-id="${p.id}" data-tip="Color and folder" aria-label="Color and folder">${icon('gear', 'sm')}</button>
      <button class="btn sm icon ghost" type="button" data-wrparch="${p.id}" data-tip="Archive project: hidden from the lists, comes back when a new session starts there" aria-label="Archive project">${icon('archive', 'sm')}</button>
      <button class="btn sm icon ghost" type="button" data-act="delete-project-ask" data-id="${p.id}" data-tip="Delete project: its sessions, folders and files stay" aria-label="Delete project">${icon('trash', 'sm')}</button>` : '';
  return `<div class="wr navy wr-projpage" style="--pc:${pp ? pp.color : 'var(--dim)'}">
    <header class="wr-head">
      <button class="btn sm icon ghost" type="button" data-go="projects" aria-label="All projects" data-tip="All projects">${icon('back')}</button>
      <div class="wr-brand"><span class="pjb-logo pj-hlogo">${esc(pp ? pp.name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toLocaleUpperCase('tr') : '—')}</span><div><h1>${p ? `<span class="pj-name" data-pjren="${p.id}" data-tip="Click to rename">${esc(p.name)}</span><button class="btn sm icon ghost pj-ren-btn" type="button" data-pjren="${p.id}" aria-label="Rename" data-tip="Rename">${icon('pencil', 'sm')}</button>` : pp ? esc(pp.name) : 'No project'}</h1>
        <small>${dir ? `<span class="mono" title="${esc(dir)}">${esc(home(dir))}</span>` : none ? 'Sessions without a project' : 'No folder yet'} · ${wrSummary(active)}</small></div></div>
      <span class="wr-acts">${openIn}${p && dir ? runMenuBtn(p.id) : ''}${more}
        ${p ? `<button class="btn sm wr-new wr-new-s" type="button" data-act="new-in-project" data-id="${p.id}">${icon('plus', 'sm')}<span>New session</span></button>` : ''}</span>
    </header>
    ${ap ? `<div class="wr-arch-bar pj-archbar">${icon('archive', 'sm')}<b>Archived</b><span class="dim">Hidden from the lists; comes back by itself when a new session starts here.</span><span class="spacer"></span><button class="btn sm" type="button" data-wrpunarch="${ap.id}">Unarchive</button></div>` : ''}
    ${p ? `<nav class="pj-tabs" role="tablist" aria-label="Project">${PJ_TABS.map(([k, l]) => `<button type="button" role="tab" class="${tab === k ? 'on' : ''}" aria-selected="${tab === k}" data-pjtab="${k}">${l}${cnt[k] ? `<em>${cnt[k]}</em>` : ''}</button>`).join('')}</nav>` : ''}
    <div class="wr-board">${tab === 'sessions' ? projSessions(id, p, active, archived) : `<div class="pj-tabbody pj-${tab}" id="wr-pj-side">${wrProjSide(id)}</div>`}</div>
  </div>`;
}
/** Sessions tab: most recent activity first (like Latest); Running, Later, Scheduled, Artifacts on the right */
// Sessions on the project page: Cards (default) or List (the rows from My Sessions); choice stored on the device
state.pjSesView = store.get('aio-pj-ses-view') === 'list' ? 'list' : 'cards';
function projSessions(id, p, active, archived) {
  const sorted = [...active].sort((a, b) => b.updated_at - a.updated_at);
  const list = state.pjSesView === 'list';
  const shown = state.wrMore.has(id) || list ? sorted : sorted.slice(0, 24), more = sorted.length - shown.length;
  const seg = `<div class="seg wr-vseg" role="group" aria-label="View"><button type="button" class="${list ? 'on' : ''}" data-pjsesview="list" aria-pressed="${list}" title="Show as a list" aria-label="List">${icon('menu', 'sm')}</button><button type="button" class="${list ? '' : 'on'}" data-pjsesview="cards" aria-pressed="${!list}" title="Show as cards" aria-label="Cards">${icon('grid', 'sm')}</button></div>`;
  const body = (l) => (list ? `<div class="wr-list"><div class="results">${l.map(wrRow).join('')}</div></div>` : `<div class="wr-grid">${l.map(wrTile).join('')}`);
  const main = `${p ? `<div id="wr-memdue">${wrMemDue(id)}</div><div id="wr-gitwarn">${gitWarn(id)}</div>` : ''}
    <div class="pjs-bar"><b>${sorted.length}</b> ${sorted.length === 1 ? 'session' : 'sessions'} · latest first<span class="spacer"></span>${seg}</div>
    ${shown.length ? (list ? body(shown) : `${body(shown)}${more ? `<button class="wr-more" type="button" data-wrmore="${esc(id)}">Show ${more} more</button>` : ''}</div>`) : `<div class="wr-empty">No sessions in this project yet.</div>`}
    ${archived.length ? `<details class="arch wr-arch"><summary>Archived · ${archived.length}</summary>${list ? body([...archived].sort((a, b) => b.updated_at - a.updated_at)) : `${body([...archived].sort((a, b) => b.updated_at - a.updated_at))}</div>`}</details>` : ''}`;
  return p ? `<div class="wr-pp"><div class="wr-pp-main">${main}</div><aside class="wr-pp-side wr-pj-side" id="wr-pj-side">${wrProjSide(id)}</aside></div>` : `<div class="wr-pp-main">${main}</div>`;
}
/**
 * Refreshed part of the project page (#wr-pj-side): the side panel in the Sessions tab, the tab itself in other tabs.
 * Re-rendered when Later, scheduled tasks, Run, artifacts and memory arrive.
 */
function wrProjSide(pid) {
  const p = project(pid); if (!p) return '';
  if (state.projTab === 'plan') return projPlan(pid);
  if (state.projTab === 'skills') return projSkills(pid);
  if (state.projTab === 'files') return projFiles(pid);
  if (state.projTab === 'art') return projArt(pid);
  return `<div id="wr-runbox">${runBox(pid)}</div>${laterBox(pid)}${schBox(pid)}${artBox(pid)}`;
}
/** Plan tab: the project's Later items and scheduled tasks (all projects on the Plan page) */
function projPlan(pid) {
  loadLater(); loadSchedules();
  const g = state.later ? laterItems().filter((x) => x.project_id === pid) : null;
  const sch = (state.schedules || []).filter((x) => x.project_id === pid);
  return `<section class="panel panel-pad proj-box wr-ps"><div class="section-title"><h2>Later</h2>${g?.length ? `<span class="n">${g.length}</span>` : ''}<span class="spacer"></span><button class="linkish" type="button" data-plango="later">All projects ›</button></div>
      ${!g ? '<div class="dim">Loading…</div>' : g.length ? `<div class="later-list">${g.map((x) => laterRow(x)).join('')}</div>` : '<p class="later-note">Nothing left for later in this project.</p>'}${laterAddRow(pid)}</section>
    <section class="panel panel-pad proj-box wr-ps"><div class="section-title"><h2>To-do</h2>${(state.todos || []).filter((x) => !x.done_at && x.project_id === pid).length ? `<span class="n">${(state.todos || []).filter((x) => !x.done_at && x.project_id === pid).length}</span>` : ''}<span class="spacer"></span><button class="linkish" type="button" data-plango="todo">All to-dos ›</button></div>
      ${todoAddForm(`todo-p-${pid}`, 'Add a to-do for this project…', false, pid)}<div class="todo-listbox" data-pid="${esc(pid)}">${(loadTodos(), todoList({ pid }))}</div></section>
    <section class="panel panel-pad proj-box wr-ps"><div class="section-title"><h2>Scheduled</h2>${sch.length ? `<span class="n">${sch.length}</span>` : ''}<span class="spacer"></span><button class="btn sm" type="button" data-schnew>${icon('plus', 'sm')}New scheduled task</button></div>
      ${!state.schedules ? '<div class="dim">Loading…</div>' : sch.length ? `<div class="sch-rows">${sch.map(schRow).join('')}</div>` : '<p class="later-note">Nothing runs by itself in this project yet. For example: every Monday at 09:00, summarize what changed last week.</p>'}</section>`;
}
/** In the Sessions tab side panel: the project's scheduled tasks (no section if none) */
function schBox(pid) {
  loadSchedules();
  const l = (state.schedules || []).filter((x) => x.project_id === pid);
  if (!l.length) return '';
  return `<section class="panel panel-pad proj-box wr-ps"><div class="section-title"><h2>Scheduled</h2><span class="n">${l.length}</span><span class="spacer"></span><button class="linkish" type="button" data-pjtab="plan">All ›</button></div>
    <div class="later-list">${l.map((x) => `<div class="later-row"><button class="linkish later-t" type="button" data-schedit="${x.id}" title="Edit">${esc(x.name)}</button><small class="dim">${x.enabled ? esc(x.next_run_at ? schWhen(x.next_run_at) : '') : 'Paused'}</small></div>`).join('')}</div></section>`;
}
// Project → Artifacts: local page preview in a right-hand panel instead of a dialog (like the session's Preview; width set by dragging its edge)
state.pjArtPv = null;
function projArt(pid) {
  if (!state.artifacts) { loadArtifacts(); return '<div class="dim">Loading…</div>'; }
  const items = (state.artifacts.items || []).filter((a) => a.session?.project === pid);
  const pv = state.pjArtPv;
  if (items.length && pv) return `<div class="pj-artwrap"><div class="art-grid">${items.map((a) => artCard(a)).join('')}</div>
    <aside class="pj-artpv"><div class="pg-head"><b>Preview</b><span class="pg-name" title="${esc(pv.title)}">${esc(pv.title)}</span><span class="spacer"></span><button class="btn sm ghost" type="button" data-session="${esc(pv.sid)}">Session</button><button class="btn sm icon ghost" type="button" data-artdl aria-label="Download" data-tip="Download this page">${icon('download', 'sm')}</button><button class="btn sm icon ghost" type="button" data-artfull aria-label="Full screen" data-tip="Full screen (Esc to leave)">${icon('maximize', 'sm')}</button><button class="btn sm icon ghost" type="button" data-artpvclose aria-label="Close preview" data-tip="Close preview">${icon('x', 'sm')}</button></div>
      <div class="pj-artpv-body" id="pj-artpv-body"><div class="dim" style="padding:14px">Loading…</div></div></aside></div>`;
  return items.length ? `<div class="art-grid">${items.map((a) => artCard(a)).join('')}</div>`
    : `<p class="dim art-none">No artifacts in this project yet. Pages Claude publishes to claude.ai, or HTML pages a session writes, show up here.${state.artifacts.shared ? '' : ' Turn on shared memory to include sessions from Terminal and VS Code.'}</p>`;
}
/**
 * Files & memory tab: the project's folder (full path, open buttons; otherwise pick or create), unpushed work, skills,
 * below it Memory: folders with notes (collapsible, each file clickable).
 */
function projFiles(pid) {
  const p = project(pid); if (!p) return '';
  const m = projMemFor(pid, () => { const el = $('#wr-pj-side'); if (el && projOn(pid)) keepPanelScroll(el, () => { el.innerHTML = wrProjSide(pid); }); });
  const main = m?.main || p.home?.path || null;
  const folders = (m?.folders || []).filter((f) => f.claude.length || f.instr.length);
  // Folders collapse (main folder starts open); when open, the full path and each file are clickable. Open state is kept across re-renders.
  const open = (state.wrPsOpen ||= {})[pid] ||= new Set(main ? [main] : []);
  const pl = state.places?.pid === pid ? state.places : null;
  if (!pl) afterProject();
  const file = (x) => `<button class="wr-ps-file" type="button" data-instr="${esc(x.path)}" title="${esc(home(x.path))}">${icon('file', 'sm')}<span>${esc(x.name)}</span><small>${ago(x.mtime)}</small></button>`;
  const row = (f) => {
    const meta = [f.claude.length ? `Claude memory · ${f.claude.length}` : '', ...f.instr.map((x) => x.name)].filter(Boolean).join(' · ');
    const on = open.has(f.dir);
    return `<div class="wr-ps-folder ${on ? 'open' : ''}"><button class="wr-ps-row" type="button" data-psfold="${esc(f.dir)}" aria-expanded="${on}" title="${esc(home(f.dir))}">
        <span class="wr-ps-path"><i class="wr-ps-chev" aria-hidden="true"></i><b>${esc(f.home ? '~' : base(f.dir))}</b>${f.main ? '<span class="mem-main">main</span>' : ''}</span><small>${esc(meta)}${f.home ? ' · every topic' : f.shared ? ' · mostly other work' : ''}</small></button>
      ${on ? `<div class="wr-ps-files">${f.home ? '' : `<code class="wr-ps-full">${esc(home(f.dir))}</code>`}${f.claude.length ? `<div class="wr-ps-sub">Claude memory · <span title="${esc(home(path_dir(f.claude[0].path)))}">~/.claude/…/memory</span></div>${f.claude.map(file).join('')}` : ''}${f.instr.length ? `${f.claude.length ? '<div class="wr-ps-sub">In the folder</div>' : ''}${f.instr.map(file).join('')}` : ''}</div>` : ''}</div>`;
  };
  // Project folder: full path + open buttons; Create if not created yet; a pick/create box if none
  const missing = !!main && m?.main_exists === false;
  const rootBox = !m ? '<div class="dim">Loading…</div>' : !main ? `<div class="home-ask">${homeAsk(p, m.suggest || [])}</div>`
    : `<div class="wr-ps-root-row"><code class="wr-ps-rootpath" title="${esc(main)}">${esc(home(main))}</code>${missing
      ? `<button class="btn sm" type="button" data-createfolder="${pid}">${icon('plus', 'sm')}Create</button>`
      : `<span class="wr-ps-open"><button class="btn sm icon ghost" type="button" data-openin="vscode" data-path="${esc(main)}" title="Open in VS Code" aria-label="Open in VS Code">${icon('code', 'sm')}</button><button class="btn sm icon ghost" type="button" data-openin="terminal" data-path="${esc(main)}" title="Open in Terminal" aria-label="Open in Terminal">${icon('terminal', 'sm')}</button><button class="btn sm icon ghost" type="button" data-openin="finder" data-path="${esc(main)}" title="Show in Finder" aria-label="Show in Finder">${icon('folder', 'sm')}</button></span>`}</div>
      ${missing ? '<div class="dim" style="font-size:12px">Not created yet: it is made with the first session there, or now.</div>' : ''}`;
  return `<div class="pj-stack"><section class="panel panel-pad proj-box wr-ps">
      <div class="section-title"><h2>Project folder</h2></div>
      ${rootBox}
      <div id="wr-gitwarn">${gitWarn(pid)}</div>
      <div id="wr-sk-line" data-pid="${esc(pid)}">${skillsLine(pid)}</div>
    </section>
    <section class="panel panel-pad proj-box wr-ps">
      <div class="section-title"><h2>Memory</h2><span class="spacer"></span>${folders.length ? `<button class="btn sm ghost ask-min" type="button" data-askmem="${pid}" title="Ask this project’s memory">${icon('sparkles', 'sm')}Ask</button>` : ''}${main ? `<button class="btn sm ${m?.new_since ? '' : 'ghost'}" type="button" data-sync="${pid}">${icon('refresh', 'sm')}Merge</button>` : ''}</div>
      ${!m ? '<div class="dim">Loading…</div>' : `${main ? `<div class="mem-status ${m.new_since ? 'due' : ''}">${esc(syncState(m))}</div>` : ''}<div class="wr-ps-list">${folders.map(row).join('') || '<div class="dim" style="font-size:13px">No notes yet.</div>'}</div>`}
    </section></div>
    <section class="panel panel-pad proj-box wr-ps pj-places">
      <div class="section-title"><h2>Places</h2><span class="meta">sessions opened here, from any app, belong to this project</span></div>
      ${pl ? placesBody(p, pl) : '<div class="dim">Loading…</div>'}
    </section>`;
}
const path_dir = (p) => String(p).replace(/\/[^/]*$/, '');

// ---------- Later: work left for later ----------
// The real list is the "## Later" sections in the projects' notes files (read by the server). Agents write there themselves (via the one line in the global rules,
// if the user chooses "Turn on"); here it is only shown, Start opens a new session, adding/removing writes to the file (with Undo).
state.later = null; state.laterAt = 0;
const laterItems = () => (state.later?.items || []).filter((it) => !state.data?.archivedProjects?.some((p) => p.id === it.project_id));
function loadLater(force = false) {
  if (!force && Date.now() - state.laterAt < 20_000) return;
  state.laterAt = Date.now();
  api('/api/later').then((r) => {
    state.later = r;
    paintOvTidy(); paintSetup();
    if (state.route === 'home') hmPaintProjects(); // Later count on Home's project cards
    const v = $('#later-list'); if (v && !v.contains(document.activeElement)) v.innerHTML = laterList();
    planCounts();
    if (state.route === 'projects') paintProjects();
    const side = $('#wr-pj-side'); if (side && state.route === 'project' && !side.contains(document.activeElement)) keepPanelScroll(side, () => { side.innerHTML = wrProjSide(state.projectId); });
  }).catch((e) => { state.laterErr = e.status === 404 ? 'Restart AI Office to see this list (the running server is older than this page).' : e.message; const v = $('#later-list'); if (v) v.innerHTML = laterList(); });
}
/** Tools that can be added to the global rule: those with a connected account */
const laterTools = () => { const pv = new Set((state.data?.accounts || []).filter((a) => a.enabled).map((a) => a.provider)); return (state.later?.rule || []).filter((r) => pv.has({ Claude: 'claude', Codex: 'openai', Gemini: 'gemini' }[r.tool])); };
const laterRow = (it, compact = false) => { const i = laterItems().indexOf(it); return `<div class="later-row">${compact ? '' : '<span class="later-bul" aria-hidden="true"></span>'}<span class="later-t" title="${esc(it.text)}">${esc(it.text)}</span><span class="later-acts">
  <button class="btn sm ghost ${compact ? 'icon' : ''}" type="button" data-laterstart="${i}" title="Start a session on this" aria-label="Start">${icon('play', 'sm')}${compact ? '' : 'Start'}</button>
  <button class="btn sm icon ghost" type="button" data-laterdel="${i}" title="Remove from ${esc(home(it.file))}" aria-label="Remove">${icon('trash', 'sm')}</button></span></div>`; };
const laterAddRow = (pid) => `<form class="later-add" data-lateradd="${pid || ''}"><input class="input" name="t" maxlength="300" placeholder="Add something for later…" autocomplete="off">${pid ? '' : `<select class="input" name="p" aria-label="Project">${(state.data?.projects || []).map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join('')}</select>`}<button class="btn sm" type="submit">Add</button></form>`;
function laterRuleNote() {
  const tools = laterTools();
  if (!state.later || !tools.length) return '';
  const on = tools.filter((t) => t.on).length;
  if (tools.some((t) => t.on && !t.current)) return `<div class="later-on"><span>There is a newer version of the rule (for example, items are now written in your language).</span><button class="btn sm primary" type="button" data-act="later-rule">Update</button></div>`;
  return on ? `<p class="later-note">Your agents add things here on their own. <button class="linkish" type="button" data-act="later-rule">Change</button></p>`
    : `<div class="later-on"><span>Let your agents add what you leave for later here, on their own.</span><button class="btn sm primary" type="button" data-act="later-rule">Turn on</button></div>`;
}
/** Later rule: null = unknown / no tool to add to, 'on' | 'old' (old text) | 'off' */
function laterRuleState() {
  const tools = laterTools();
  if (!state.later || !tools.length) return null;
  return tools.some((t) => t.on && !t.current) ? 'old' : tools.some((t) => t.on) ? 'on' : 'off';
}
/**
 * Shared memory and the Later rule: always in Settings → General so they stay visible after the welcome dialog, and on Home (while either is off)
 * as a strip. Buttons open the existing dialogs (mem-search, later-rule).
 */
function setupItems() {
  const m = state.memSearch, lr = laterRuleState();
  return [
    { k: 'mem', ic: 'layers', c: '#06b6d4', t: 'Shared memory', known: !!m, on: !!m?.on,
      d: m?.on ? 'Claude Code and Codex share one memory of your past work.' : 'One memory for all your AI tools: what you worked out in Claude Code yesterday, Codex can find today.',
      btn: m?.on ? `<button class="btn sm ghost" type="button" data-act="mem-search">Manage</button>` : `<button class="btn sm primary" type="button" data-act="mem-search">Turn on</button>` },
    { k: 'later', ic: 'pin', c: '#0ea5e9', t: 'Later list', known: lr !== null, on: lr === 'on' || lr === 'old',
      d: lr === 'old' ? 'On, with an older version of the rule. Update it so items are written in your language.' : lr === 'on' ? 'Your agents add what you leave for later to each project’s Later list.' : 'Let your agents add what you leave for later to each project’s Later list, on their own.',
      btn: lr === 'old' ? `<button class="btn sm primary" type="button" data-act="later-rule">Update</button>` : lr === 'on' ? `<button class="btn sm ghost" type="button" data-act="later-rule">Change</button>` : `<button class="btn sm primary" type="button" data-act="later-rule">Turn on</button>` },
  ];
}
let setupAsked = false; // ask once (avoid looping on error; paintSetup redraws when the state arrives)
function setupSec() {
  if (!setupAsked) { setupAsked = true; if (!state.memSearch) loadMemSearch(); if (!state.later) loadLater(); }
  return `<section class="st-panel"><div class="st-ph"><div><b>Memory & agents</b><small>What your AI tools share and keep track of</small></div></div>
    ${setupItems().map((x) => `<div class="st-frow st-setup"><div class="st-lbl"><b><span class="hm-ico" style="--c:${x.c}">${icon(x.ic, 'sm')}</span>${x.t}</b><small>${!x.known ? (x.k === 'later' && state.later ? 'Add an account first' : 'Checking…') : x.on ? '<span class="st-on">On</span>' : 'Off'}</small></div>
      <div class="st-ctl st-setup-c"><p>${x.d}</p>${x.known ? x.btn : ''}</div></div>`).join('')}
  </section>`;
}
/** On Home: a one-line strip while Shared memory or Later is off; × hides it on that device (removed automatically once both are on) */
// Usage stats are off until the user says yes. The welcome guide asks; installs welcomed before that are asked once here.
const tmChoosable = (tm) => !!tm && (tm.reason === 'off' || !tm.reason);
function hmTelemetryAskHTML() {
  const st = state.data?.settings, tm = st?.telemetry;
  if (!tm || tm.asked || tm.reason !== 'off' || !st.welcomed || wz.open) return '';
  return `<div class="hm-setup hm-tmask"><span class="hm-setup-t">${icon('gauge', 'sm')}<b>Help improve AI Office?</b><span class="dim hide-mobile">Share anonymous usage counts, like which pages are used. Never your messages or files. Off unless you turn it on.</span></span>
    <span class="hm-setup-a"><button class="btn sm ghost" type="button" data-act="welcome-privacy">What's sent</button><button class="btn sm" type="button" data-tmask="0">No thanks</button><button class="btn sm primary" type="button" data-tmask="1">Share anonymous stats</button></span></div>`;
}
function hmSetupHTML() {
  if (store.get('aio-setup-hide') === '1') return '';
  const off = setupItems().filter((x) => x.known && !x.on);
  if (!off.length) return '';
  return `<div class="hm-setup"><span class="hm-setup-t">${icon('sparkles', 'sm')}<b>Finish setting up</b><span class="dim hide-mobile">${off.map((x) => x.t).join(' and ')} ${off.length === 1 ? 'is' : 'are'} off.</span></span>
    <span class="hm-setup-a">${off.map((x) => `<button class="btn sm" type="button" data-act="${x.k === 'mem' ? 'mem-search' : 'later-rule'}">${icon(x.ic, 'sm')}${x.k === 'mem' ? 'Turn on shared memory' : 'Turn on Later list'}</button>`).join('')}
    <button class="btn sm icon ghost" type="button" data-act="setup-hide" aria-label="Hide" data-tip="Hide on this device. It stays in Settings → General.">${icon('x', 'sm')}</button></span></div>`;
}
function paintSetup() {
  const h = $('#hm-setup'); if (h) h.innerHTML = hmTelemetryAskHTML() + hmSetupHTML();
  if (state.route === 'connections' && state.connTab === 'general' && !document.querySelector('.st-body')?.contains(document.activeElement)) render();
}
// ---------- Plan → Later: the projects' "## Later" items, by project; search at the top (the agent deletes the line when the work is done) ----------
state.laterQ = '';
const foldText = (x) => String(x || '').toLocaleLowerCase('tr').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/ı/g, 'i');
const laterHit = (text) => { const w = foldText(state.laterQ).split(/\s+/).filter(Boolean); const t = foldText(text); return w.every((x) => t.includes(x)); };
/**
 * A Later item is one line of text: the first sentence (or first ~90 characters) as the title, the rest as detail (one line, click for all).
 * Items are lines in the projects' notes files, so there is no separate title field; the split is display only.
 */
function laterSplit(text) {
  const t = String(text || '').trim();
  const m = t.match(/^(.{12,110}?)(?:[.:;](?=\s)|\s[—–]\s|\s\()/);
  if (m && t.length > m[1].length + 3) return [m[1].trim(), t.slice(m[0].length).replace(/^[\s.:;—–(]+/, (x) => (x.includes('(') ? '(' : '')).trim()];
  if (t.length <= 96) return [t, ''];
  const cut = t.slice(0, 90).replace(/\s+\S*$/, '');
  return [`${cut}…`, t];
}
state.laterProj = 'all'; state.laterMore = new Set(); state.laterOpenItem = new Set();
function laterList() {
  if (!state.later) return state.laterErr ? `<p class="wr-empty">${esc(state.laterErr)}</p>` : '<div class="dim">Loading…</div>';
  const all = laterItems();
  const items = all.filter((x) => !state.laterQ || laterHit(x.text));
  const keys = wrProjectKeys().filter((k) => k !== '__none');
  const groups = keys.map((k) => [k, items.filter((x) => x.project_id === k)]).filter(([, g]) => g.length);
  if (state.laterProj !== 'all' && !groups.some(([k]) => k === state.laterProj)) state.laterProj = 'all';
  const chips = groups.length > 1 ? `<div class="lt-chips"><button type="button" class="lt-chip${state.laterProj === 'all' ? ' on' : ''}" data-laterproj="all">All <em>${items.length}</em></button>${groups.map(([k, g]) => { const p = project(k); return `<button type="button" class="lt-chip${state.laterProj === k ? ' on' : ''}" data-laterproj="${k}" style="--pc:${p.color}">${pjLogo(p, 'chip-logo')}${esc(p.name)} <em>${g.length}</em></button>`; }).join('')}</div>` : '';
  const SHOW = 3, every = !!state.laterQ || state.laterProj !== 'all';
  const item = (x) => {
    const [t, d] = laterSplit(x.text), i = all.indexOf(x), key = `${x.project_id}:${x.text}`;
    return `<div class="lt-item${state.laterOpenItem.has(key) ? ' open' : ''}" data-ltkey="${esc(key)}" title="${esc(x.text)}"><div class="lt-tx"><div class="lt-t">${esc(t)}</div>${d ? `<div class="lt-d">${esc(d)}</div>` : ''}</div>
      <span class="lt-acts"><button class="btn sm" type="button" data-laterstart="${i}" data-tip="Start a session on this">${icon('play', 'sm')}Start</button><button class="btn sm icon ghost" type="button" data-laterdel="${i}" data-tip="Remove from ${esc(home(x.file))}" aria-label="Remove">${icon('trash', 'sm')}</button></span></div>`;
  };
  const body = groups.filter(([k]) => state.laterProj === 'all' || k === state.laterProj).map(([k, g]) => {
    const p = project(k), open = every || state.laterMore.has(k), shown = open ? g : g.slice(0, SHOW);
    return `<div class="lt-grp" style="--pc:${p.color}"><div class="lt-gh">${pjLogo(p, 'nav-logo')}${esc(p.name)} <span class="n">${g.length}</span><span class="spacer"></span><button class="linkish lt-open" type="button" data-openproject="${k}">Open project ›</button></div>
      ${shown.map(item).join('')}${g.length > shown.length ? `<button class="lt-more" type="button" data-latermore="${k}">Show ${g.length - shown.length} more in ${esc(p.name)}</button>` : ''}</div>`;
  }).join('');
  return `${state.laterQ ? '' : laterRuleNote()}${chips}${body || `<p class="dim later-empty">${state.laterQ ? 'Nothing matches.' : 'Nothing left for later. Your agents add things here when you leave work for later.'}</p>`}
    ${state.laterQ || !(state.data?.projects || []).length ? '' : laterAddRow(state.laterProj !== 'all' ? state.laterProj : null)}`;
}
document.addEventListener('click', (e) => {
  const c = e.target.closest?.('[data-laterproj], [data-latermore], .lt-item');
  if (!c) return;
  const paint = () => { const l = $('#later-list'); if (l) l.innerHTML = laterList(); };
  if (c.dataset.laterproj) { state.laterProj = c.dataset.laterproj; paint(); return; }
  if (c.dataset.latermore) { state.laterMore.add(c.dataset.latermore); paint(); return; }
  if (e.target.closest('button, a, input')) return;
  const k = c.dataset.ltkey; if (state.laterOpenItem.has(k)) state.laterOpenItem.delete(k); else state.laterOpenItem.add(k);
  c.classList.toggle('open');
});
document.addEventListener('input', (e) => {
  if (e.target.id !== 'later-q') return;
  state.laterQ = e.target.value.trim();
  const l = $('#later-list'); if (l) l.innerHTML = laterList();
});
function laterBox(pid) {
  loadLater();
  if (!state.later) return ''; // don't show an empty box before the list arrives
  const g = laterItems().filter((x) => x.project_id === pid);
  const off = laterTools().length && !laterTools().some((t) => t.on);
  return `<section class="panel panel-pad proj-box wr-ps"><div class="section-title"><h2>Later</h2>${g.length ? `<span class="n">${g.length}</span>` : ''}<span class="spacer"></span><button class="linkish later-all" type="button" data-pjtab="plan" title="This project's Later list and scheduled tasks">All ›</button></div>
    ${g.length ? `<div class="later-list later-scroll">${g.map((x) => laterRow(x, true)).join('')}</div>` : `<p class="later-note">Nothing left for later in this project.${off ? ' <button class="linkish" type="button" data-act="later-rule">Let agents add here</button>' : ''}</p>`}${laterAddRow(pid)}</section>`;
}
/** Undo a change written to a file (from the backup) */
const undoFile = (r) => api('/api/places/file/undo', { method: 'POST', body: { path: r.path, mtime: r.mtime, backup: r.backup } });
async function laterAdd(form) {
  const text = form.t.value.trim(); if (!text) return;
  const pid = form.dataset.lateradd || form.p?.value;
  try {
    const r = await api('/api/later', { method: 'POST', body: { project_id: pid, text } });
    form.t.value = '';
    loadLater(true);
    toast(`Added to ${home(r.path)}`, true, { label: 'Undo', fn: async () => { try { await undoFile(r); loadLater(true); } catch (e) { toast(e.message, false); } } });
  } catch (e) { toast(e.message, false); }
}
async function laterRemove(i) {
  const it = laterItems()[i]; if (!it) return;
  try {
    const r = await api('/api/later/remove', { method: 'POST', body: { project_id: it.project_id, file: it.file, text: it.text } });
    loadLater(true);
    toast('Removed', true, { label: 'Undo', fn: async () => { try { await undoFile(r); loadLater(true); } catch (e) { toast(e.message, false); } } });
  } catch (e) { toast(e.message, false); loadLater(true); }
}
/** Start: new session, project selected, task in the message box. The item stays in the list; the agent (or you) deletes it when done. */
function laterStart(i) {
  const it = laterItems()[i]; if (!it) return;
  draft.project = it.project_id; draft.cwdTouched = false; draft.text = it.text; draft.title = '';
  closeSheet(); sheetNew();
}
function sheetLaterRule() {
  const tools = laterTools();
  const anyOn = tools.some((t) => t.on);
  openSheet(`${sheetHead('Later', 'Let your agents add what you leave for later')}
    <div class="sheet-body">
      <p style="margin:0">Adds this to your shared rules, which every session reads. Agents then keep a “## Later” list in each project’s notes, and it shows up here.</p>
      <pre class="later-rule">${esc(state.later?.rule_text || '')}</pre>
      <div class="field">Add it for
        ${tools.map((t) => `<label class="check"><input type="checkbox" data-ruletool="${t.tool}" checked><span><b>${esc(t.tool)}</b><small>${esc(home(t.path))}${t.on ? (t.current ? ' · already on' : ' · on, older text: updates it') : ''}</small></span></label>`).join('')}
      </div>
      <p class="muted" style="margin:0">Only this block is added; the rest of the file stays as it is. You can undo right after, or turn it off here later.</p>
    </div>
    <div class="sheet-foot">${anyOn ? '<button class="btn ghost" type="button" data-act="later-rule-off">Turn off</button><span class="spacer"></span>' : ''}<button class="btn ghost" type="button" data-close>Cancel</button><button class="btn primary" type="button" data-act="later-rule-on">Turn on</button></div>`);
}
async function laterRule(on) {
  const tools = on ? [...document.querySelectorAll('[data-ruletool]')].filter((c) => c.checked).map((c) => c.dataset.ruletool) : laterTools().filter((t) => t.on).map((t) => t.tool);
  try {
    const r = await api('/api/later/rule', { method: 'POST', body: { on, tools } });
    closeSheet(); loadLater(true);
    if (!r.changed.length) { toast('Nothing to change'); return; }
    toast(on ? `Turned on in ${r.changed.map((x) => home(x.path)).join(', ')}` : 'Turned off', true, { label: 'Undo', fn: async () => { try { for (const x of r.changed) await undoFile(x); loadLater(true); } catch (e) { toast(e.message, false); } } });
  } catch (e) { toast(e.message, false); }
}
// ---------- To-do: the user's own simple tasks (manual only; agents don't write them, separate from Later) ----------
// In AI Office's database (`/api/todos`). War Room → To-do full list, a box on Home, quick add from every page (menu button, T key, More on phone).
// Starred (important) items at the top of the open ones. Checking an item moves it down to "Done" (last 30 days shown); delete with Undo.
state.todos = null; state.todosAt = 0; state.todoDoneOpen = store.get('aio-todo-done') === '1';
state.todoEditing = null; state.todoDraft = '';
// Open: important first, then newest first; done: most recently done first (same order as the server)
const todoSort = (l) => [...l].sort((a, b) => !!a.done_at - !!b.done_at || (a.done_at ? b.done_at - a.done_at : (b.important || 0) - (a.important || 0) || b.created_at - a.created_at));
const todoOpen = () => (state.todos || []).filter((x) => !x.done_at);
function loadTodos(force = false) {
  if (!force && Date.now() - state.todosAt < 20_000) return;
  state.todosAt = Date.now();
  api('/api/todos').then((r) => { state.todos = r.items; state.todoErr = null; paintTodos(); })
    .catch((e) => { state.todoErr = e.status === 404 ? 'Restart AI Office to see this list (the running server is older than this page).' : e.message; paintTodos(); });
}
const setTodos = (l) => { state.todos = todoSort(l); paintTodos(); };
/** The list and count in Plan and the Home box are updated in place (the list isn't overwritten while an item is being edited) */
function paintTodos() {
  if (state.todoEditing && document.querySelector('.todo-edit')) return;
  for (const l of document.querySelectorAll('.todo-listbox')) l.innerHTML = todoList({ groups: l.dataset.groups === '1', pid: l.dataset.pid || '' });
  planCounts();
  if (state.route === 'guide') paintGuide(); // "Add a to-do" in the setup steps
  const ot = $('#ov-todos'); if (ot) {
    const f = document.activeElement?.id === 'ov-todo-new', top = ot.querySelector('.hm-todo-scroll')?.scrollTop || 0;
    ot.innerHTML = ovTodos(); if (f) $('#ov-todo-new')?.focus();
    const sc = ot.querySelector('.hm-todo-scroll'); if (sc) sc.scrollTop = top; // don't jump the list to the top when checking
    const n = $('#hm-todo-n'); if (n) n.textContent = hmTodoN();
  }
  const b = $('.ov-todo-btn'); if (b) b.innerHTML = ovTodoBtn();
}
/** "today 14:05", "yesterday", "2 Nov" ("2 Nov 2025" in another year); full date on hover */
function todoDay(t) {
  const d = new Date(t), today = new Date(); today.setHours(0, 0, 0, 0);
  const diff = Math.floor((today - new Date(d).setHours(0, 0, 0, 0)) / 864e5);
  if (diff <= 0) return `today ${d.toTimeString().slice(0, 5)}`;
  if (diff === 1) return 'yesterday';
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', ...(d.getFullYear() !== today.getFullYear() ? { year: 'numeric' } : {}) });
}
const todoFull = (t) => new Date(t).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
function todoRow(x) {
  const meta = x.done_at
    ? `<span title="${todoFull(x.created_at)}">Added ${todoDay(x.created_at)}</span> · <span title="${todoFull(x.done_at)}">Done ${todoDay(x.done_at)}</span>`
    : `<span title="${todoFull(x.created_at)}">Added ${todoDay(x.created_at)}</span>`;
  const tp = project(x.project_id);
  const pl = tp ? ` · <button class="linkish todo-proj" type="button" data-openproject="${tp.id}" style="--pc:${tp.color}">↗ ${esc(tp.name)}</button>` : '';
  const editing = state.todoEditing?.id === x.id;
  return `<div class="later-row todo-row${x.done_at ? ' done' : ''}${x.important && !x.done_at ? ' imp' : ''}" data-todo="${x.id}">
  <button class="todo-box" type="button" data-tododone="${x.id}" aria-pressed="${!!x.done_at}" aria-label="${x.done_at ? 'Mark as not done' : 'Mark as done'}" title="${x.done_at ? 'Not done yet' : 'Done'}">${x.done_at ? icon('check', 'sm') : ''}</button>
  <span class="todo-body">${editing ? `<input class="input todo-edit" id="todo-edit-${x.id}" data-todoid="${x.id}" value="${esc(state.todoEditing.text)}" maxlength="300" aria-label="Edit">`
    : `<button class="todo-t" type="button" data-todoedit="${x.id}" title="Click to edit">${esc(x.text)}</button>`}<small class="todo-when">${meta}${pl}</small></span>
  <span class="later-acts">${x.done_at ? '' : `<button class="btn sm icon ghost todo-star${x.important ? ' on' : ''}" type="button" data-todostar="${x.id}" aria-pressed="${!!x.important}" title="${x.important ? 'Not important' : 'Important: keep it at the top'}" aria-label="${x.important ? 'Not important' : 'Important'}">${icon(x.important ? 'star-fill' : 'star', 'sm')}</button>`}<button class="btn sm icon ghost" type="button" data-tododel="${x.id}" title="Delete" aria-label="Delete">${icon('trash', 'sm')}</button></span></div>`;
}
/** Add row; withProj: optional project picker (Plan), pid: fixed project (project page) */
const todoAddForm = (id, ph = 'Add something to do…', withProj = false, pid = '') => `<form class="later-add todo-add" data-todoadd${pid ? ` data-pid="${esc(pid)}"` : ''}><input class="input" name="t" id="${id}" maxlength="300" placeholder="${ph}" value="${esc(state.todoDraft)}" autocomplete="off" aria-label="Add something to do">${withProj && !pid && (state.data?.projects || []).length ? `<select class="input todo-psel" name="p" aria-label="Project (optional)"><option value="">No project</option>${(state.data?.projects || []).map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join('')}</select>` : ''}<label class="todo-imp" title="Important: keep it at the top"><input type="checkbox" name="imp">${icon('star', 'sm')}<span>Important</span></label><button class="btn sm" type="submit">Add</button></form>`;
/** groups: Today (starred) / Any time in Plan; pid: only that project's items (project page); search filters in Plan */
function todoList({ groups = false, pid = '' } = {}) {
  if (!state.todos) return state.todoErr ? `<p class="wr-empty">${esc(state.todoErr)}</p>` : '<div class="dim">Loading…</div>';
  const q = state.route === 'plan' && !pid ? state.laterQ : '';
  const pick = (l) => l.filter((x) => (!pid || x.project_id === pid) && (!q || laterHit(x.text)));
  const open = pick(todoOpen()), done = pick(state.todos.filter((x) => x.done_at));
  const imp = open.filter((x) => x.important), rest = open.filter((x) => !x.important);
  const openHtml = groups && imp.length && rest.length
    ? `<div class="todo-gh">Today</div><div class="later-list">${imp.map(todoRow).join('')}</div><div class="todo-gh">Any time</div><div class="later-list">${rest.map(todoRow).join('')}</div>`
    : `<div class="later-list">${open.map(todoRow).join('')}</div>`;
  return `${open.length ? openHtml : `<p class="dim later-empty">${q ? 'Nothing matches.' : done.length ? 'All done.' : pid ? 'No to-dos for this project.' : 'Nothing to do yet. Write the small things you will do yourself here.'}</p>`}
    ${done.length ? `<details class="todo-done"${state.todoDoneOpen ? ' open' : ''}><summary>Done <em>${done.length}</em> <small>last 30 days</small></summary><div class="later-list">${done.map(todoRow).join('')}</div></details>` : ''}`;
}
// Home: a "To-do" quick button with count (starred count next to it if any); click opens the full list in a dialog (sheetTodoList)
function ovTodoBtn() {
  loadTodos();
  const open = todoOpen(), imp = open.filter((x) => x.important).length;
  return `${icon('todo', 'sm')}To-do<b class="ov-todo-n" id="ov-todo-n">${state.todos ? open.length : ''}</b>${imp ? `<span class="ov-todo-imp" title="${imp} important">${icon('star-fill', 'sm')}${imp}</span>` : ''}`;
}
/** Full list in a dialog: add row, open items (starred first), Done at the bottom. Rows are the same as in Plan. */
function sheetTodoList() {
  loadTodos();
  openSheet(`${sheetHead('To-do', 'Small things you will do yourself')}
    <div class="sheet-body todo-sheet">${todoAddForm('todo-sheet-t')}<div class="todo-listbox">${todoList()}</div></div>
    <div class="sheet-foot"><button class="btn ghost" type="button" data-act="todo-all">Open full page</button><span class="spacer"></span><button class="btn ghost" type="button" data-close>Close</button></div>`, { wide: true });
}
function openTodoAll() { closeSheet(); planGo('todo'); }
/** Quick add from every page: menu button, T key, More on phone */
function sheetTodo() {
  openSheet(`${sheetHead('Add to-do', 'Something small you will do yourself')}
    <form class="sheet-body todo-quick" data-todoadd data-quick>
      <input class="input" name="t" id="todo-quick-t" maxlength="300" placeholder="What do you need to do?" autocomplete="off" aria-label="What do you need to do?">
      <label class="check"><input type="checkbox" name="imp"><span><b>Important</b><small>Stays at the top of the list</small></span></label>
      <div class="sheet-foot" style="padding:0"><button class="btn ghost" type="button" data-act="todo-all">See all</button><span class="spacer"></span><button class="btn ghost" type="button" data-close>Cancel</button><button class="btn primary" type="submit">Add</button></div>
    </form>`);
  setTimeout(() => $('#todo-quick-t')?.focus(), 30); // open the keyboard on phones too
}
document.addEventListener('toggle', (e) => { if (e.target.matches?.('.todo-done')) { state.todoDoneOpen = e.target.open; store.set('aio-todo-done', e.target.open ? '1' : '0'); } }, true);
document.addEventListener('input', (e) => {
  if (e.target.matches?.('.todo-add input[name=t]')) state.todoDraft = e.target.value; // keep typed text when Home re-renders
  if (e.target.matches?.('.todo-edit') && state.todoEditing) state.todoEditing.text = e.target.value;
});
async function todoAdd(form) {
  const text = form.t.value.trim(); if (!text) return;
  const important = !!form.imp?.checked, project_id = form.dataset.pid || form.p?.value || null;
  try {
    const row = await api('/api/todos', { method: 'POST', body: { text, important, project_id } });
    form.t.value = ''; state.todoDraft = ''; if (form.imp) form.imp.checked = false;
    setTodos([row, ...(state.todos || [])]);
    if ('quick' in form.dataset) { closeSheet(); toast('Added to your to-do list', true, state.route === 'plan' ? null : { label: 'See all', fn: openTodoAll }); }
    else form.t.focus();
  } catch (e) { toast(e.message, false); }
}
async function todoPatch(id, body) {
  try {
    const row = await api(`/api/todos/${id}`, { method: 'PATCH', body });
    setTodos([row, ...(state.todos || []).filter((t) => t.id !== id)]);
    return row;
  } catch (e) { toast(e.message, false); loadTodos(true); return null; }
}
async function todoDone(id) {
  const x = state.todos?.find((t) => t.id === id); if (!x) return;
  const done = !x.done_at;
  if (await todoPatch(id, { done }) && done) toast('Done', true, { label: 'Undo', fn: () => todoDone(id) });
}
function todoStar(id) { const x = state.todos?.find((t) => t.id === id); if (x) todoPatch(id, { important: !x.important }); }
async function todoDel(id) {
  try {
    const row = await api(`/api/todos/${id}`, { method: 'DELETE' });
    setTodos((state.todos || []).filter((t) => t.id !== id));
    toast('Deleted', true, { label: 'Undo', fn: async () => { try { await api('/api/todos', { method: 'POST', body: { restore: row } }); loadTodos(true); } catch (e) { toast(e.message, false); } } });
  } catch (e) { toast(e.message, false); loadTodos(true); }
}
/**
 * Inline editing: Enter or clicking outside saves, Esc cancels. The edited item is kept in state; even if the page re-renders (e.g. a Home refresh)
 * the box with the same id comes back and render() restores focus, so losing focus saves only on a real click outside.
 */
function todoEdit(id) {
  const x = state.todos?.find((t) => t.id === id); if (!x) return;
  state.todoEditing = { id, text: x.text };
  const b = document.querySelector(`[data-todoedit="${id}"]`);
  if (b) b.outerHTML = `<input class="input todo-edit" id="todo-edit-${id}" data-todoid="${id}" value="${esc(x.text)}" maxlength="300" aria-label="Edit">`;
  const inp = $(`#todo-edit-${id}`); if (inp) { inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length); }
}
async function todoFinish(save) {
  const ed = state.todoEditing; if (!ed) return;
  state.todoEditing = null;
  const x = state.todos?.find((t) => t.id === ed.id), v = ed.text.trim();
  if (save && x && v && v !== x.text) { if (await todoPatch(ed.id, { text: v })) return; }
  paintTodos();
}
document.addEventListener('keydown', (e) => {
  if (!e.target.matches?.('.todo-edit')) return;
  if (e.key === 'Enter') { e.preventDefault(); todoFinish(true); }
  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); todoFinish(false); }
}, true);
document.addEventListener('focusout', (e) => {
  if (!e.target.matches?.('.todo-edit')) return;
  const id = e.target.dataset.todoid;
  setTimeout(() => { if (state.todoEditing?.id === id && document.activeElement?.id !== `todo-edit-${id}`) todoFinish(true); }, 0);
});
function wrMemDue(pid) {
  projMemFor(pid, () => { const el = $('#wr-memdue'); if (el && projOn(pid)) el.innerHTML = wrMemDue(pid); });
  return memDueHtml(pid, '');
}
const wrClock = () => new Date().toTimeString().slice(0, 8);
// Bottom strip: latest events from sessions (on first load, filled with the last line of the most recently updated sessions)
function wrSeedLog() {
  if (state.wrLog) return;
  state.wrLog = wrSessions().filter((s) => s.act || s.last).sort((a, b) => b.updated_at - a.updated_at).slice(0, 8).map((s) => ({ t: s.updated_at, id: s.id, text: s.act || s.last }));
}
function wrLogHtml() {
  wrSeedLog();
  if (!state.wrLog.length) return '<span class="wr-quiet">Quiet. Activity from every session shows up here.</span>';
  return state.wrLog.map((x) => {
    const s = gridSession(x.id); if (!s) return '';
    const p = project(s.project_id);
    return `<button type="button" data-wr="${s.id}"><time>${new Date(x.t).toTimeString().slice(0, 8)}</time>${p ? `<b style="color:${p.color}">${esc(p.name)}</b> · ` : ''}${esc(s.title)} <em>— ${esc(x.text)}</em></button>`;
  }).join('');
}
function viewWarRoom() {
  const all = wrSessions();
  const board = wrBoard(); // board first: validates the selected view
  return `<div class="wr navy wr-sessions${state.wrProj === 'list' ? ' wr-listmode' : ''}${state.wrProj === 'board' ? ' wr-boardmode' : ''}">
    <header class="wr-head">
      ${state.war ? wsBrand() : `<div class="wr-brand"><span class="wr-mark">${icon('radar')}</span><div><h1>My Sessions</h1><small id="wr-sum">${wrSummary(all)}</small></div></div>`}
      <span class="wr-acts">
        ${wrHeadBtns()}
        <button class="btn sm wr-new wr-new-s" type="button" data-act="new-task" title="New session">${icon('plus', 'sm')}<span>New session</span></button>
      </span>
      ${state.war ? wsTabs() : ''}
      <div class="wr-tools">
        <input class="input wr-search" id="wr-q" type="search" placeholder="Search sessions…" title="Searches titles, messages and commands" value="${esc(state.wrQ)}" autocomplete="off" aria-label="Search sessions">
        ${wrPfSelect()}${wrStatusSelect()}${wrProvSelect()}${wrFromSelect()}${wrLatestToggle()}
        <span class="wr-count" id="wr-count">${state.wrProj === 'archived' ? '' : wrCount(wrList().length)}</span>${wrGroupBtn()}${wrViewSeg()}
      </div>
    </header>
    <div id="wr-needs">${wrNeedsBox()}</div>
    <div id="wr-next">${wrNextSched()}</div>
    <div class="wr-board" id="wr-board">${board}</div>
    <footer class="wr-comms"><span class="wr-lbl">LIVE</span><div class="wr-log" id="wr-log">${wrLogHtml()}</div><span class="wr-keys"><kbd>N</kbd> next needing you · <kbd>/</kbd> search · <kbd>Esc</kbd> close</span></footer>
  </div>`;
}
/** Keep the scroll position of scrollable boxes in the project panel (Memory folders, Later) on re-render */
function keepPanelScroll(root, paint) {
  const sel = ['.wr-ps-list', '.later-scroll'];
  const ys = sel.map((s) => root?.querySelector(s)?.scrollTop || 0);
  paint();
  sel.forEach((s, i) => { const el = root?.querySelector(s); if (el && ys[i]) el.scrollTop = ys[i]; });
}
/** Only the board, counters and the scheduled task strip (the page isn't redrawn while typing a search or changing a filter) */
function wrPaintBoard() {
  if (state.route !== 'warroom') return;
  const b = $('#wr-board'); if (b) keepPanelScroll(b, () => { b.innerHTML = wrBoard(); });
  const c = $('#wr-count'); if (c) c.textContent = state.wrProj === 'archived' ? '' : wrCount(wrList().length);
  const sm = $('#wr-sum'); if (sm) sm.innerHTML = wrSummary(wrSessions());
  const nx = $('#wr-next'); if (nx) nx.innerHTML = wrNextSched();
  const nd = $('#wr-needs'); if (nd) nd.innerHTML = wrNeedsBox();
}
function wrPopHead(s) {
  const st = wrState(s), p = project(s.project_id);
  const model = s.model ? modelName(s.account_id, s.model) : '';
  return `<div class="wr-ph wr-${st}">
    <div class="wr-ph-main">
      <div class="wr-ph-crumb"><span class="wr-proj" style="--pc:${p ? p.color : 'var(--dim)'}"><i></i>${esc(p ? p.name : 'No project')}</span><span class="wr-st"><i></i>${WR[st]}</span><span class="wr-age">${ago(s.updated_at)}</span></div>
      <h2 class="wr-ph-title" id="wr-ph-title"><span data-wrrename title="${esc(s.title_full || 'Click to rename')}">${esc(s.title_full || s.title || 'Untitled')}</span><button class="btn sm icon ghost wr-rename-btn" type="button" data-wrrename aria-label="Rename session" title="Rename session">${icon('pencil', 'sm')}</button></h2>
      <div class="wr-ph-meta">${provChip(s.account_id)}${model ? `<span>${esc(model)}</span>` : ''}<span class="wr-path">${s.mode === 'chat' ? 'Chat' : esc(home(s.cwd))}</span>${verButton(s)}</div>
    </div>
    <div class="wr-ph-acts">
      ${wrAutoBtn()}
      <button class="btn sm ghost wr-ph-move" type="button" data-wrmovectx title="Continue in a new version, or copy this session (same or another model)">${icon('transfer', 'sm')}New version</button>
      <button class="btn sm icon ghost" type="button" data-wrfullsession="${s.id}" aria-label="Open full session" title="Open full session">${icon('maximize', 'sm')}</button>
      <button class="btn sm icon ghost" type="button" data-wrclose aria-label="Close (Esc)" title="Close (Esc)">${icon('x', 'sm')}</button>
    </div>
  </div>`;
}
/** "Close after sending" as a toggle pill in the button row (previously a checkbox on a separate row below) */
const wrAutoBtn = () => `<button class="btn sm ghost wr-auto ${state.wrAutoClose ? 'on' : ''}" type="button" data-wrauto aria-pressed="${state.wrAutoClose}" title="${state.wrAutoClose ? 'On: this window closes after you send a message or answer. Click to keep it open.' : 'Off: this window stays open after you send. Click to close it after sending.'}">${icon('exit', 'sm')}Auto-close</button>`;
/** Height of the header bar: the project menu sticks right below it */
function wrHeadHeight() { const h = $('.wr-head'), w = $('.wr'); if (h && w) w.style.setProperty('--wr-hh', `${h.offsetHeight}px`); }
window.addEventListener('resize', () => { if (state.route === 'warroom') wrHeadHeight(); });
function wrPaintHead() {
  wrHeadHeight();
  const s = gridSession(state.wrOpen), h = $('#wr-pop-head');
  if (s && h && !$('#wr-rename')) { h.innerHTML = wrPopHead(s); syncPills(h); }
}
/** The title in the window is edited in place: Enter or clicking outside saves, Esc cancels */
function wrRename() {
  const s = gridSession(state.wrOpen), h = $('#wr-ph-title');
  if (!s || !h || $('#wr-rename')) return;
  h.innerHTML = `<input class="input wr-rename" id="wr-rename" value="${esc(s.title || '')}" maxlength="200" aria-label="Session name">`;
  const inp = $('#wr-rename');
  inp.focus(); inp.select();
  let done = false;
  const finish = async (save) => {
    if (done) return; done = true;
    const v = inp.value.trim();
    if (save && v && v !== s.title) {
      try { await api(`/api/sessions/${s.id}/rename`, { method: 'POST', body: { title: v } }); s.title = v; s.title_full = null; refreshSoon(); toast('Session renamed'); } catch (er) { toast(er.message, false); }
    }
    inp.remove(); wrPaintHead(); wrPaintBoard();
  };
  inp.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); finish(true); }
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(false); }
  });
  inp.addEventListener('blur', () => finish(true));
}
function wrOpenSession(id) {
  const s = gridSession(id);
  if (!s) return;
  let root = $('#wr-root');
  if (!root) { root = document.createElement('div'); root.id = 'wr-root'; document.body.append(root); }
  if (state.wrOpen) { markSeen(state.wrOpen); state.gridSubs.delete(state.wrOpen); }
  state.wrOpen = id;
  markSeen(id);
  root.innerHTML = `<div class="wr-scrim" data-wrscrim><div class="wr-pop" role="dialog" aria-modal="true" aria-label="${esc(s.title)}">
    <div class="wr-pop-head" id="wr-pop-head">${wrPopHead(s)}</div>
    <iframe class="pane-frame wr-frame" data-sid="${s.id}" src="/?pane=1#session-${s.id}" title="${esc(s.title)}"></iframe>
  </div></div>`;
  syncPills(root);
  // Focus the message box when the frame loads: type, send, close
  const f = root.querySelector('iframe');
  f.addEventListener('load', () => { const t0 = Date.now(); const tick = () => { const ta = f.contentDocument?.getElementById('composer-text'); if (ta) ta.focus(); else if (Date.now() - t0 < 4000) setTimeout(tick, 120); }; tick(); });
  wrPaintBoard();
}
function wrClose() {
  if (!state.wrOpen) return;
  markSeen(state.wrOpen);
  state.gridSubs.delete(state.wrOpen);
  state.wrOpen = null;
  $('#wr-root')?.replaceChildren();
  regridStream();
  wrPaintBoard();
  if (state.route === 'project') render(); // refresh the cards' state (New reply etc.)
}
/**
 * Clicking a session opens the session page (My Sessions, project page, Needs you box, N key, new session).
 * Opening in a window is done via the window icon on the card and list row (`data-wrpop`); no global setting.
 */
const wrOpen = (id) => go('session', { session: id });
const wrPopBtn = (id, cls = 'btn sm icon ghost') => `<button class="${cls}" type="button" data-wrpop="${id}" title="Open in a window over this page" aria-label="Open in a window">${icon('popup', 'sm')}</button>`;
/** Waiting for you first (approval, error), then new replies */
const wrNext = () => wrSessions().filter((s) => ['need', 'error', 'unread'].includes(wrState(s))).sort((a, b) => WR_RANK[wrState(a)] - WR_RANK[wrState(b)] || b.updated_at - a.updated_at)[0];
function wrKey(e) {
  if (state.wrOpen || e.metaKey || e.ctrlKey || e.altKey || $('#sheet-root').innerHTML) return false;
  if (/INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName)) { if (e.key === 'Escape' && document.activeElement.id === 'wr-q') document.activeElement.blur(); return false; }
  if (e.key === '/') { e.preventDefault(); $('#wr-q')?.focus(); return true; }
  if (state.wrProj === 'board') { // Live: N brings the next one to the front, A / D approve / deny the front job
    if (e.key === 'n' || e.key === 'N') { const q = [...document.querySelectorAll('.lq-q[data-livefocus]')]; if (q.length) { state.liveFocus = q[0].dataset.livefocus; wrPaintBoard(); } else toast('Nothing else needs you'); return true; }
    if (/^[aAdD]$/.test(e.key)) { const b = document.querySelector(`.lq-hero [data-wrask="${/a/i.test(e.key) ? 'allow' : 'deny'}"]`); if (b) { b.click(); return true; } }
  }
  if (e.key === 'n' || e.key === 'N') { const s = wrNext(); if (s) wrOpen(s.id); else toast('Nothing needs you right now'); return true; }
  return false;
}
/** Event from the board stream: the box's row and the bottom strip update in place (if the status changes the summary is refreshed anyway) */
function wrBoardEvent(ev) {
  // New session (from the app or by moving): lands in the strip; its box appears when the summary refreshes
  if (ev.type === 'new' && ev.id) { wrSeedLog(); state.wrLog.unshift({ t: Date.now(), id: ev.id, text: 'New session started' }); state.wrLog.length = Math.min(state.wrLog.length, 30); return; }
  if (ev.type !== 'session' || !state.data) return;
  const s = state.data.sessions.find((x) => x.id === ev.id);
  if (!s) return;
  if (ev.act) s.act = ev.act;
  const label = ev.status ? { running: 'Working', waiting: 'Needs approval', idle: 'Ready', error: 'Error', limited: 'Limit reached' }[ev.status] : '';
  const text = label || ev.act || ev.last;
  if (!text || label === 'Working') return; // show the first step that follows instead of the "Working" line
  wrSeedLog();
  state.wrLog.unshift({ t: Date.now(), id: s.id, text });
  state.wrLog.length = Math.min(state.wrLog.length, 30);
  if (state.route !== 'warroom' && state.route !== 'project') return;
  const log = $('#wr-log'); if (log) log.innerHTML = wrLogHtml();
  const row = document.querySelector(`.wr-row[data-session="${s.id}"] .sr-msg`);
  if (row && !ev.status && !s.match) row.textContent = wrLine(s, wrState(s));
  const tile = document.querySelector(`.wr-tile[data-wr="${s.id}"]`);
  if (tile && !ev.status) {
    const st = wrState(s);
    tile.querySelector('.wr-line').textContent = wrLine(s, st);
    tile.querySelector('.wr-age').textContent = 'now';
    tile.classList.remove('wr-tick'); void tile.offsetWidth; tile.classList.add('wr-tick');
  }
}
setInterval(() => { if (state.route === 'warroom') { const c = $('#wr-clock'); if (c) c.textContent = wrClock(); } }, 1000);
document.addEventListener('input', (e) => { if (e.target.id === 'ask-q') askFlow.q = e.target.value; if (e.target.id === 'conv-q') convSearch(e.target.value); if (e.target.id === 'wr-q') { state.wrQ = e.target.value; wrSearch(); wrPaintBoard(); } });
document.addEventListener('change', (e) => {
  if (e.target.id === 'wr-pf') { state.wrPf = e.target.value; store.set('aio-wr-pf', state.wrPf); render(); } // project filter in the header
  if (e.target.id === 'wr-sf') { state.wrFilter = e.target.value; render(); } // status filter
  if (e.target.id === 'wr-mf') { state.wrProv = e.target.value; render(); } // model filter
  if (e.target.id === 'wr-ff') { state.wrFrom = e.target.value; render(); } // Started in filter
});
document.addEventListener('click', async (e) => {
  const t = e.target.closest('[data-wrparch], [data-wrpunarch], [data-wrrename], [data-wrauto], [data-wrmovectx], [data-wredit], [data-wrpmove], [data-wrpdel], [data-wrlatest], [data-wrproj], [data-wrgroup], [data-wrpop], [data-wr], [data-wrmore], [data-wrclose], [data-wrfullsession], [data-wrfull], [data-wrscrim]');
  if (!t) return;
  // "Edit" inside the card: don't open the card, open the edit dialog (name, project, pin, archive)
  // Window icon on cards and list rows: a window over this page instead of the session page
  const pop = e.target.closest('[data-wrpop]');
  if (pop) { e.preventDefault(); e.stopPropagation(); wrOpenSession(pop.dataset.wrpop); return; }
  const mv = e.target.closest('[data-wrmove]');
  if (mv) { e.preventDefault(); sheetEditSession(mv.dataset.wrmove); return; }
  const d = t.dataset;
  if ('wrscrim' in d) { if (e.target === t) wrClose(); return; }
  if ('wrrename' in d) { wrRename(); return; }
  if ('wrmovectx' in d) { openTransfer(true); return; }
  if ('wrauto' in d) { state.wrAutoClose = !state.wrAutoClose; store.set('aio-wr-autoclose', state.wrAutoClose ? '1' : '0'); t.outerHTML = wrAutoBtn(); toast(state.wrAutoClose ? 'The window closes after you send' : 'The window stays open after you send'); return; }
  if (d.wr) {
    if (e.metaKey || e.ctrlKey) window.open(`${location.pathname}#session-${d.wr}`, '_blank');
    else wrOpen(d.wr); // page or (by preference) window; always a page on phones
    return;
  }
  if ('wredit' in d) { state.wrEdit = !state.wrEdit; render(); return; }
  // Delete project: only the project (label) in AI Office goes; sessions become project-less, folders and files on disk stay. Two clicks.
  if (d.wrparch) { archiveProject(d.wrparch, true); return; }
  if (d.wrpunarch) { archiveProject(d.wrpunarch, false); return; }
  if (d.wrpdel) {
    const p = project(d.wrpdel); if (!p) return;
    if (t.dataset.confirm !== '1') {
      t.dataset.confirm = '1'; t.classList.add('confirm'); t.innerHTML = 'Delete?'; t.title = `Click again to delete ${p.name}. Its sessions stay, unfiled; no folder or file is touched.`;
      setTimeout(() => { if (t.isConnected && t.dataset.confirm === '1') { t.dataset.confirm = ''; t.classList.remove('confirm'); t.innerHTML = icon('trash', 'sm'); } }, 4000);
      return;
    }
    const n = (state.data?.sessions || []).filter((s) => s.project_id === p.id).length;
    try {
      await api(`/api/projects/${p.id}`, { method: 'DELETE' });
      await refresh();
      toast(`Deleted ${p.name}${n ? `; its ${n} ${n === 1 ? 'session is' : 'sessions are'} kept without a project` : ''}. Folders and files are untouched.`);
    } catch (er) { toast(er.message, false); }
    return;
  }
  if (d.wrpmove) { const ids = wrProjectKeys().filter((k) => k !== '__none'); const i = ids.indexOf(d.pid), j = i + Number(d.wrpmove); if (i < 0 || j < 0 || j >= ids.length) return; [ids[i], ids[j]] = [ids[j], ids[i]]; saveProjectOrder(ids); return; }
  if ('wrlatest' in d) { state.wrLatestN += 20; wrPaintBoard(); return; }
  if (d.wrproj) { state.wrProj = d.wrproj; render(); $('#view').scrollTop = 0; return; }
  if ('wrgroup' in d) { state.wrGroup = !state.wrGroup; store.set('aio-wr-group', state.wrGroup ? '1' : '0'); if (state.wrProj === 'archived') state.wrProj = 'list'; render(); return; }
  if (d.wrmore) { state.wrMore.add(d.wrmore); if (state.route === 'warroom') wrPaintBoard(); else render(); return; }
  if ('wrclose' in d) { wrClose(); return; }
  if (d.wrfullsession) { wrClose(); go('session', { session: d.wrfullsession }); return; }
  if ('wrfull' in d) wrFocus(!document.documentElement.classList.contains('wr-focus'));
});
// Drag and drop in the War Room menu: the dropped project goes before the target (order shared with Channels)
let wrDragPid = null;
document.addEventListener('dragstart', (e) => { const el = e.target.closest?.('[data-wrdrag]'); if (!el) return; wrDragPid = el.dataset.wrdrag; el.classList.add('dragging'); e.dataTransfer.effectAllowed = 'move'; });
document.addEventListener('dragend', (e) => { e.target.closest?.('[data-wrdrag]')?.classList.remove('dragging'); document.querySelectorAll('[data-wrdrag].drop').forEach((x) => x.classList.remove('drop')); wrDragPid = null; });
document.addEventListener('dragover', (e) => { const el = e.target.closest?.('[data-wrdrag]'); if (!el || !wrDragPid) return; e.preventDefault(); document.querySelectorAll('[data-wrdrag].drop').forEach((x) => x !== el && x.classList.remove('drop')); if (el.dataset.wrdrag !== wrDragPid) el.classList.add('drop'); });
document.addEventListener('drop', (e) => {
  const el = e.target.closest?.('[data-wrdrag]'); if (!el || !wrDragPid) return; e.preventDefault();
  const ids = wrProjectKeys().filter((k) => k !== '__none' && k !== wrDragPid);
  ids.splice(ids.indexOf(el.dataset.wrdrag), 0, wrDragPid);
  saveProjectOrder(ids);
});
/** Full screen: the menu is hidden, and the browser goes full screen if allowed (the whole page, since the window is outside the frame) */
function wrFocus(on) {
  const root = document.documentElement;
  if (!on && !root.classList.contains('wr-focus')) return;
  root.classList.toggle('wr-focus', on);
  if (on) root.requestFullscreen?.().catch(() => {});
  else if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
}
document.addEventListener('fullscreenchange', () => { if (!document.fullscreenElement) document.documentElement.classList.remove('wr-focus'); });

// ---------- Plan (#plan): work that isn't a session yet ----------
// Coming up at the top (this week of scheduled tasks; a single line if none, templates via Templates), For you on the left (personal to-dos),
// For agents on the right (Later: what agents left, by project, shortened). On phones the three are tabs (selected tab on the device). The header search filters Later and to-dos.
// Phone tabs: To-do first and default (the key changed so everyone starts on To-do)
state.planCol = store.get('aio-plan-tab') || 'todo';
// For you (your own to-dos) / For agents (Later: work left by agents), as on Home; the name makes clear that Later belongs to agents
const PLAN_COLS = [['todo', 'For you'], ['sched', 'Coming up'], ['later', 'For agents']];
const planN = (k) => (k === 'todo' ? (state.todos ? todoOpen().length : '') : k === 'later' ? (state.later ? laterItems().length : '') : (state.schedules ? state.schedules.length : ''));
function planCounts() { if (state.route === 'plan') for (const [k] of PLAN_COLS) { const el = $(`#plan-n-${k}`); if (el) el.textContent = planN(k); } }
function planGo(col) {
  state.planCol = col; store.set('aio-plan-tab', col);
  if (state.route !== 'plan') go('plan'); else planShow();
}
function planShow() {
  document.querySelectorAll('[data-plancol]').forEach((b) => { b.classList.toggle('on', b.dataset.plancol === state.planCol); b.setAttribute('aria-selected', b.dataset.plancol === state.planCol); });
  document.querySelectorAll('.plan-col').forEach((c) => c.classList.toggle('m-on', c.dataset.pc === state.planCol));
}
const SCH_TEMPLATES = [
  { name: 'Morning summary', kind: 'daily', time: '09:00', when: 'Every morning at 09:00', prompt: 'Summarize what failed overnight in my pipelines and what I should look at first.' },
  { name: 'Weekly report', kind: 'weekly', days: [5], time: '17:00', when: 'Every Friday at 17:00', prompt: 'Write a short weekly report of what changed in this project, from the commits and sessions.' },
  { name: 'Cost check', kind: 'weekly', days: [1], time: '08:30', when: 'Every Monday at 08:30', prompt: 'Check cloud costs against last week and flag anything that grew more than 10%.' },
];
/** New task from a template: the dialog opens prefilled, nothing happens until saved */
function schTemplate(i) {
  const t = SCH_TEMPLATES[i], accounts = (state.data?.accounts || []).filter((a) => a.enabled);
  if (!t) return;
  if (!accounts.length) { toast('Add an account first (Settings → Accounts)', false); return; }
  const first = (accounts.find((a) => a.provider === 'claude' && a.is_default) || accounts[0]).id;
  schFlow = { id: null, name: t.name, prompt: t.prompt, project: '', cwd: '', cwdTouched: false, account: first, model: null, mode: 'agent', perm: 'readonly',
    kind: t.kind, time: t.time, days: t.days || [1], every: 6, cron: '0 9 * * 1-5', missed: 'run', notify: 'needs', enabled: true, prev: null };
  sheetSchedule();
}
state.planSchAll = false; state.planTpl = false;
/** Coming up: 7 days from today; tasks that ran today get ✓ (or an error), upcoming ones show their time. The full task list (edit, pause, delete) is under "Manage". */
function planUp() {
  const head = `<div class="plan-ch"><span class="hm-ico" style="--c:#0284c7">${icon('timer', 'sm')}</span><h2>Coming up</h2><span class="n" id="plan-n-sched">${planN('sched')}</span><small class="hide-mobile">· ${state.schedules && !state.schedules.length ? 'no scheduled tasks yet' : 'scheduled tasks'} · runs by itself on this Mac</small><span class="spacer"></span>${state.schedules?.length ? `<button class="btn sm ghost" type="button" data-planschall>${state.planSchAll ? 'Show the week' : `Manage ${state.schedules.length} ${state.schedules.length === 1 ? 'task' : 'tasks'}`}</button>` : state.schedules ? `<button class="btn sm ghost" type="button" data-plantpl aria-expanded="${state.planTpl}">Templates ${icon('down', 'sm')}</button>` : ''}<button class="btn sm primary" type="button" data-schnew>${icon('plus', 'sm')}New scheduled task</button></div>`;
  const sub = `<p class="plan-sub">A scheduled task opens a normal session at the time you pick, with the same account, model and permissions every time. Each run shows up in Workspace marked ${icon('timer', 'sm')}.</p>`;
  if (!state.schedules) return `${head}<div class="plan-body"><div class="dim">${state.schErr ? esc(state.schErr) : 'Loading…'}</div></div>`;
  // A single line when there are no tasks (so to-dos move up); templates open via Templates
  if (!state.schedules.length) return state.planTpl ? `${head}${sub}<div class="plan-tpl">${SCH_TEMPLATES.map((t, i) => `<div class="plan-tp"><b>${esc(t.when)}</b><span>“${esc(t.prompt)}”</span><button class="btn sm" type="button" data-schtpl="${i}">Use this</button></div>`).join('')}</div>` : head;
  if (state.planSchAll) return `${head}${sub}<div class="plan-body" id="sch-list">${schList()}</div>`;
  const day0 = new Date(); day0.setHours(0, 0, 0, 0);
  const days = [...Array(7)].map((_, i) => { const d = new Date(day0); d.setDate(d.getDate() + i); return { start: d.getTime(), end: d.getTime() + 864e5, d, jobs: [] }; });
  for (const x of state.schedules) {
    const p = project(x.project_id), base = { id: x.id, name: x.name, color: p ? p.color : 'var(--dim)' };
    if (x.last_run_at && x.last_run_at >= days[0].start) days[0].jobs.push({ ...base, t: x.last_run_at, st: x.last_status === 'error' ? 'bad' : x.last_status === 'done' ? 'done' : 'ran' });
    for (const t of x.week || []) { const d = days.find((y) => t >= y.start && t < y.end); if (d) d.jobs.push({ ...base, t, st: 'next' }); }
  }
  const job = (j) => `<button type="button" class="plan-job ${j.st}" data-schedit="${j.id}" style="--pc:${j.color}" data-tip="${esc(j.st === 'next' ? `Runs at ${new Date(j.t).toTimeString().slice(0, 5)} · click to edit` : j.st === 'bad' ? 'Last run stopped with an error' : 'Ran today')}"><time>${new Date(j.t).toTimeString().slice(0, 5)}${j.st === 'done' ? ' ✓' : j.st === 'bad' ? ' ✗' : ''}</time><span>${esc(j.name)}</span></button>`;
  const MAX = 4;
  return `${head}<div class="plan-days">${days.map((d, i) => { const l = d.jobs.sort((a, b) => a.t - b.t); return `<div class="plan-day${i === 0 ? ' today' : ''}"><h4>${i === 0 ? 'Today' : i === 1 ? 'Tomorrow' : d.d.toLocaleDateString('en-GB', { weekday: 'short' })}<span>${d.d.getDate()}</span></h4>${l.slice(0, MAX).map(job).join('')}${l.length > MAX ? `<button class="plan-jmore" type="button" data-planschall>+${l.length - MAX} more</button>` : ''}${l.length ? '' : '<span class="plan-none">—</span>'}</div>`; }).join('')}</div>`;
}
function paintPlanUp() { const el = $('#plan-up'); if (el) { el.innerHTML = planUp(); el.classList.toggle('plan-up-min', !!state.schedules && !state.schedules.length && !state.planTpl); } }
function viewPlan() {
  loadTodos(); loadLater(); loadSchedules();
  if (!PLAN_COLS.some(([k]) => k === state.planCol)) state.planCol = 'todo';
  const on = (k) => (state.planCol === k ? ' m-on' : '');
  const initials = (state.data?.owner || '').split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase();
  // To-do first and wide (the list used by hand every day), Later beside it; on desktop both scroll on their own
  return `<div class="wr navy wr-plan">
    <header class="wr-head"><div class="wr-brand"><span class="wr-mark">${icon('todo')}</span><div><h1>Plan</h1><small>What comes next, before it becomes a session</small></div></div>
      <div class="wr-tools"><input class="input wr-search" id="plan-q" type="search" placeholder="Search to-dos and later…" value="${esc(state.laterQ)}" autocomplete="off" aria-label="Search to-dos and later"></div></header>
    <div class="wr-board">
      <div class="seg plan-seg" role="tablist" aria-label="Plan">${PLAN_COLS.map(([k, l]) => `<button type="button" role="tab" class="${state.planCol === k ? 'on' : ''}" aria-selected="${state.planCol === k}" data-plancol="${k}">${l}</button>`).join('')}</div>
      <section class="panel plan-up plan-col${on('sched')}${state.schedules && !state.schedules.length && !state.planTpl ? ' plan-up-min' : ''}" data-pc="sched" id="plan-up">${planUp()}</section>
      <div class="plan-grid">
        <section class="panel plan-todo plan-col${on('todo')}" data-pc="todo">
          <div class="plan-ch"><span class="hm-ico" style="--c:#14b8a6">${icon('check', 'sm')}</span><h2>For you</h2><span class="n" id="plan-n-todo">${planN('todo')}</span><span class="spacer"></span><span class="plan-me">${initials ? `<i>${esc(initials)}</i>` : ''}only you</span></div>
          <p class="plan-sub">Your own to-dos: small things you do yourself. Agents don’t touch this list.</p>
          <div class="plan-body">${todoAddForm('todo-new', 'Add a to-do…', true)}<div id="todo-list" class="todo-listbox" data-groups="1">${todoList({ groups: true })}</div></div>
        </section>
        <section class="panel plan-later plan-col${on('later')}" data-pc="later">
          <div class="plan-ch"><span class="hm-ico" style="--c:#0ea5e9">${icon('pin', 'sm')}</span><h2>For agents</h2><span class="n" id="plan-n-later">${planN('later')}</span><span class="spacer"></span><span class="plan-me">${icon('spark', 'sm')}Later list</span></div>
          <p class="plan-sub">What your sessions left for later. Start hands one to a new session.</p>
          <div class="plan-body" id="later-list">${laterList()}</div>
        </section>
      </div>
    </div>
  </div>`;
}
document.addEventListener('input', (e) => {
  if (e.target.id !== 'plan-q') return;
  state.laterQ = e.target.value.trim();
  const l = $('#later-list'); if (l) l.innerHTML = laterList();
  for (const b of document.querySelectorAll('.todo-listbox[data-groups="1"]')) b.innerHTML = todoList({ groups: true });
});
document.addEventListener('click', (e) => {
  const t = e.target.closest('[data-schtpl], [data-planschall], [data-plantpl]');
  if (!t) return;
  if (t.dataset.schtpl) { schTemplate(Number(t.dataset.schtpl)); return; }
  if (t.hasAttribute('data-plantpl')) { state.planTpl = !state.planTpl; paintPlanUp(); return; }
  state.planSchAll = !state.planSchAll; paintPlanUp();
});
document.addEventListener('click', (e) => {
  const t = e.target.closest('[data-plancol], [data-plango], [data-pjtab]');
  if (!t) return;
  if (t.dataset.plancol) { state.planCol = t.dataset.plancol; store.set('aio-plan-tab', state.planCol); planShow(); return; }
  if (t.dataset.plango) { planGo(t.dataset.plango); return; }
  if (t.dataset.pjtab) { state.projTab = t.dataset.pjtab; if (state.route === 'project') { render(); $('#view').scrollTop = 0; } }
});

// ---------- Home (formerly Overview): main page — limits, usage summary, project cards, link to War Room. Office removed. ----------
state.usage = null; let usageAt = 0;
async function loadUsage(force) {
  if (!force && Date.now() - usageAt < 30000) return;
  usageAt = Date.now();
  try { state.usage = await api('/api/usage'); } catch { state.usage = state.usage || { missing: true }; }
  if (state.route === 'home') { paintOvLimits(); ovCharts(); }
}
const msOf = (t) => (t < 1e12 ? t * 1000 : t);
/** An account's limit rows. If the reset time has passed, the old percentage isn't shown (the new reading arrives with the first session). */
function ovLimitRows(a) {
  if (a.auth === 'api') {
    const today = state.data?.stats?.costTodayByAccount?.[a.id] || 0;
    const month = state.usage?.monthByAccount?.[a.id];
    return [{ l: 'Spend today', money: `$${today.toFixed(2)}` }, { l: 'This month', money: month != null ? `$${month.toFixed(2)}` : state.usage?.missing ? '—' : state.usage ? '$0.00' : '…' }];
  }
  const rows = [];
  for (const [k, l] of [['five_hour', '5-hour window'], ['seven_day', 'Weekly']]) {
    const x = a.limits?.[k];
    if (!x) continue;
    if (x.resetsAt && msOf(x.resetsAt) < Date.now()) { rows.push({ l, txt: 'Reset', foot: 'new reading after the next session' }); continue; }
    const p = x.utilization != null ? Math.min(100, Math.round(x.utilization * 100)) : null;
    const r = fmtReset(x.resetsAt);
    rows.push({ l, p, txt: p != null ? `${p}%` : LIMIT_STATUS[x.status] || x.status, foot: r ? `resets ${r}` : '', warn: (p ?? 0) >= 80 || x.status === 'allowed_warning', full: x.status === 'rejected' || p >= 100 });
  }
  if (!rows.length) { const st = state.acctStatus[a.id]; rows.push({ l: 'Usage', txt: st ? (st.ok ? 'Shows after the first session' : st.detail) : 'Checking…' }); }
  return rows;
}
const ovPeak = (a) => Math.max(-1, ...ovLimitRows(a).map((r) => (r.full ? 101 : r.p ?? (r.warn ? 80 : -1))));
/** Limit cell: one-line label + value, a thin bar below (no bar on the money row). On phones a short label (`.ov-ls`), reset note hidden. */
const OV_SHORT = { '5-hour window': ['5-hour', '5h'], Weekly: ['Weekly', 'Week'], 'Spend today': ['Spend today', 'Today'], 'This month': ['This month', 'Month'], Usage: ['', ''] };
function ovMeter(r) {
  if (!r) return '<div></div>';
  const [long, short] = OV_SHORT[r.l] || [r.l, r.l];
  const cls = r.money ? 'money' : r.full ? 'full' : r.warn ? 'warn' : '';
  const foot = r.foot?.replace('new reading after the next session', 'new reading next session');
  return `<div class="ov-meter ov-cm ${cls}" title="${esc([r.l, r.money || r.txt, r.foot].filter(Boolean).join(' · '))}">
    <div class="ov-mt"><span><span class="ov-ll">${esc(long)}</span><span class="ov-ls">${esc(short)}</span>${foot ? `<em>${esc(foot)}</em>` : ''}</span><b>${r.money || `${r.full ? '⛔ ' : r.warn ? '⚠ ' : ''}${esc(r.txt)}`}</b></div>
    ${r.money ? '' : `<div class="ov-track"><i style="width:${r.p != null ? Math.max(r.p, 1.5) : 0}%"></i></div>`}</div>`;
}
/** Account name on one line: provider (+ API) and the account name dimmed next to it; the account name is omitted if it equals the provider name */
function ovAcctHead(a) {
  const prov = `${PROVIDERS[a.provider]?.name || a.provider}${a.auth === 'api' ? ' API' : ''}`;
  const sub = a.label && a.label !== prov && a.label !== PROVIDERS[a.provider]?.name ? a.label : '';
  return `<div class="ov-ah" title="${esc([prov, sub].filter(Boolean).join(' · '))}">${provMark(a.provider)}<b>${esc(prov)}</b>${sub ? `<small>${esc(sub)}</small>` : ''}</div>`;
}
/**
 * Limits: one box, one row per account (account · 5-hour / today · weekly / this month). So Home doesn't grow with the number of accounts,
 * only the first 4 accounts (closest to the limit on top); an account near or at its limit is never left out of the 4. The rest open in place with "+N more". Disabled accounts are hidden.
 */
const OV_LIMIT_ROWS = 4;
function ovLimitsHtml() {
  const accts = (state.data?.accounts || []).filter((a) => a.enabled);
  if (!accts.length) return '<div class="ov-empty">Your plan limits show here after your first session on each account: how much of the 5-hour and weekly limit is used.</div>';
  const sorted = [...accts].sort((a, b) => ovPeak(b) - ovPeak(a));
  const shown = sorted; // All shown on Home (no "+N more")
  return `${shown.map((a) => {
    const rows = ovLimitRows(a);
    const r5 = rows.find((r) => r.l === '5-hour window' || r.l === 'Spend today') || rows[0];
    const rw = rows.find((r) => r.l === 'Weekly' || r.l === 'This month');
    return `<div class="ov-tr" style="--pcol:${PROVIDERS[a.provider]?.color || 'var(--dim)'}">${ovAcctHead(a)}${ovMeter(r5)}${ovMeter(rw)}</div>`;
  }).join('')}`;
}
function paintOvLimits() { const el = $('#ov-limits'); if (el) el.innerHTML = ovLimitsHtml(); }
/**
 * Home = "what should I do now": at the top what's waiting for you (approval on the card),
 * side by side "continue where you left off" with To-do + Later, below them side by side things to tidy up (git, dev servers, folders without a project) and Limits.
 * Charts removed (code remains: ovCharts). Project cards at the very bottom (first 2 rows, ovFitProjects).
 */
function viewOverview() {
  const d = state.data;
  if (!d) return '<div class="page"><div class="loading">Loading…</div></div>';
  const ss = d.sessions.filter((s) => !s.archived && isCurrent(s));
  const h = new Date().getHours();
  const name = (d.owner || '').split(/\s+/)[0];
  loadUsage(); loadLater(); loadTodos(); if (!state.memSearch) loadMemSearch();
  // Ocean palette: a glow at the top, colored icon squares in section headers
  const ico = (ic, c) => `<span class="hm-ico" style="--c:${c}">${icon(ic, 'sm')}</span>`;
  return `<div class="wr navy ov hm">
    <div class="hm-aurora" aria-hidden="true"></div>
    <div class="ov-page hm-page">
      <div class="hm-head">
        <div class="hm-hello"><h1>${h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening'}${name ? `, ${esc(name)}` : ''}</h1><div class="hm-since" id="hm-since">${hmSinceHTML(ss)}</div></div>
        <div class="hm-tools"><div class="hm-tools-row"><button class="btn ov-ask ask-glow" type="button" data-askmem="all" title="Ask about your past work and notes">${icon('sparkles', 'sm')}Shared Memory</button>
          <button class="hm-search" type="button" data-act="search">${icon('search', 'sm')}<span>Search sessions…</span><kbd>⌘K</kbd></button></div>
          <div class="hm-limit" id="hm-limit">${hmLimitWarn()}</div></div>
      </div>
      <div id="hm-setup">${hmTelemetryAskHTML()}${hmSetupHTML()}</div>
      ${hmComposerHTML()}
      ${hmFirstHTML(ss)}
      <section class="panel hm-sec" id="hm-continue">${hmContinueHTML(ss)}</section>
      ${(d.projects || []).length ? `<section class="panel hm-sec"><div class="hm-sh">${ico('folder', '#0284c7')}<h2>Projects</h2><span class="hm-cnt">· ${d.projects.length}</span><button class="linkish hm-more hm-allproj" type="button" data-go="projects">All projects ›</button><span class="spacer"></span>${(() => { const n = ss.filter((x) => !x.project_id).length; return n ? `<button class="btn sm org-btn hide-mobile" type="button" data-act="organize" title="Group sessions into projects, by folder or with Claude; nothing changes until you apply">${icon('spark', 'sm')}Organize ${n} unfiled</button>` : ''; })()}
          <label class="hm-pfind">${icon('search', 'sm')}<input id="hm-pq" type="search" placeholder="Find a project" value="${esc(state.hmProjQ || '')}" aria-label="Find a project" autocomplete="off"></label></div>
        <div id="hm-projs">${hmProjects(ss.filter(isLatest))}</div></section>`
    : `<section class="panel hm-sec"><div class="hm-sh">${ico('folder', '#0284c7')}<h2>Projects</h2><span class="spacer"></span>${ss.length ? `<button class="btn sm org-btn" type="button" data-act="organize">${icon('spark', 'sm')}Organize ${ss.length} ${ss.length === 1 ? 'session' : 'sessions'}</button>` : ''}<button class="btn sm" type="button" data-act="new-project">${icon('plus', 'sm')}New project</button></div>
        <div class="hm-empty"><div class="hm-ghosts pj" aria-hidden="true"><span><i></i><i></i></span><span><i></i><i></i></span><span><i></i><i></i></span></div><b>Your projects will show up here</b>
          <span>A project is a folder plus its sessions, plans and memory. New ones get a folder in ${workDir() ? `your home folder <code>${esc(home(workDir()))}</code>` : 'your home folder'}; you can also point one at a folder you already have.</span></div></section>`}
      <div class="hm-two">
        <section class="panel hm-sec"><div class="hm-sh">${ico('check', '#14b8a6')}<h2>For you</h2><span class="hm-cnt" id="hm-todo-n">${hmTodoN()}</span><span class="spacer"></span><button class="linkish hm-more" type="button" data-go="todo">All ›</button></div><small class="hm-sub">Your own to-dos</small>
          <div id="ov-todos">${ovTodos()}</div></section>
        <section class="panel hm-sec"><div class="hm-sh">${ico('pin', '#0ea5e9')}<h2>For agents</h2><span class="hm-cnt">${laterItems().length ? `· ${laterItems().length}` : ''}</span><span class="spacer"></span><button class="linkish hm-more" type="button" data-act="open-later">All ›</button></div><small class="hm-sub">Later items in your projects. Start hands one to a new session.</small>
          <div id="ov-later">${hmLaterHTML()}</div></section>
      </div>
      <div class="hm-two">
        <section class="panel hm-sec"><div class="hm-sh">${ico('branch', '#64748b')}<h2>Tidy up</h2><span class="hm-cnt">${ovTidyCount() ? `· ${ovTidyCount()}` : ''}</span></div><div id="ov-tidy">${ovTidy()}</div></section>
        <section class="panel hm-sec"><div class="hm-sh">${ico('gauge', '#6366f1')}<h2>Limits</h2><span class="spacer"></span><button class="linkish hm-more" type="button" data-go="connections">Accounts ›</button></div><div id="ov-limits">${ovLimitsHtml()}</div></section>
      </div>
    </div>
  </div>`;
}
// ---------- Home parts ----------
/** Since the last visit: finished, new reply, error. Last visit time is on the device (written on leaving Home or when the tab is hidden). */
state.homeSince = null;
function hmSinceHTML(ss) {
  const since = (state.homeSince ??= Number(store.get('aio-home-left')) || 0);
  if (!since || Date.now() - since < 60_000) return ''; // first visit or was here a moment ago
  const after = ss.filter((s) => s.updated_at > since);
  const done = after.filter((s) => ['idle', 'unread'].includes(wrState(s))).length;
  const unread = ss.filter((s) => wrState(s) === 'unread').length;
  const err = after.filter((s) => wrState(s) === 'error').length;
  const chip = (n, l, cls) => (n ? `<button type="button" class="hm-chip ${cls}" data-go="warroom">${n} ${l}</button>` : '');
  const chips = chip(done, 'finished', 'ok') + chip(unread, unread === 1 ? 'new reply' : 'new replies', 'new') + chip(err, err === 1 ? 'error' : 'errors', 'bad');
  const when = ago(since);
  return `<span>Since you left <b>${esc(/ ago$/.test(when) ? when : `on ${when}`)}</b>${chips ? ':' : ', nothing new.'}</span>${chips}`;
}
function hmLeft() { if (state.route === 'home') { store.set('aio-home-left', Date.now()); } state.homeSince = null; }
globalThis.document?.addEventListener('visibilitychange', () => { if (document.hidden) hmLeft(); });
/** Subscription past 80% of its weekly limit: a one-line warning below the header */
function hmLimitWarn() {
  let worst = null;
  for (const a of (state.data?.accounts || []).filter((x) => x.enabled && x.auth !== 'api')) {
    const r = ovLimitRows(a).find((x) => x.l === 'Weekly');
    if (r?.p != null && r.p >= 80 && (!worst || r.p > worst.r.p)) worst = { a, r };
  }
  return worst ? `${icon('gauge', 'sm')}${esc(PROVIDERS[worst.a.provider]?.name || '')} weekly limit ${worst.r.p}%${worst.r.foot ? ` · ${esc(worst.r.foot)}` : ''}` : '';
}
/** Waiting row: for an approval, the command and Allow / Always / Deny; for an error, the reason and Switch account (limit) / Open */
function hmNeedRow(s) {
  const st = wrState(s), p = project(s.project_id), limited = effStatus(s) === 'limited';
  const tag = st === 'need' ? '<span class="hm-tag approve">Approve</span>' : `<span class="hm-tag bad">${limited ? 'Limit' : 'Error'}</span>`;
  const cmd = st === 'need' && s.act && s.act !== 'Needs approval' ? `<code class="hm-cmd">${esc(s.act.replace(/^Needs approval:?\s*/, ''))}</code>` : `<small>${esc(wrLine(s, st))}</small>`;
  const acts = st === 'need' ? (s.ask && !s.ask.choice ? `<span class="hm-ask">${wrAsk(s)}</span>` : '<button class="btn sm" type="button" data-session="' + s.id + '">Answer</button>')
    : `${limited ? `<button class="btn sm" type="button" data-hmswitch="${s.id}">Switch account</button>` : ''}<button class="btn sm ghost" type="button" data-session="${s.id}">Open</button>`;
  return `<div class="hm-row hm-need" data-session="${s.id}">${tag}<span class="hm-main"><b>${esc(s.title || 'Untitled')}</b>${p ? `<span class="hm-pn">${esc(p.name)}</span>` : ''}${cmd}</span><span class="hm-acts">${acts}</span></div>`;
}
/** Project cards: most recently active; running and waiting counts */
function hmProjects(ss) {
  const by = new Map();
  for (const s of ss) if (s.project_id) { const x = by.get(s.project_id) || { last: 0, run: 0, need: 0 }; x.last = Math.max(x.last, s.updated_at); if (wrState(s) === 'working') x.run++; if (['need', 'error'].includes(wrState(s))) x.need++; by.set(s.project_id, x); }
  const q = (state.hmProjQ || '').trim().toLocaleLowerCase('tr').replace(/ı/g, 'i');
  const all = (state.data.projects || []).filter((p) => !state.data.archivedProjects?.some((a) => a.id === p.id)).sort((a, b) => (by.get(b.id)?.last || 0) - (by.get(a.id)?.last || 0));
  const hits = q ? all.filter((p) => p.name.toLocaleLowerCase('tr').replace(/ı/g, 'i').includes(q)) : all;
  const SHOW = state.hmProjCols || 6, open = state.hmProjOpen || q; // collapsed: a single row, as many cards as fit on screen (hmFitProjects)
  const ps = open ? hits : hits.slice(0, SHOW);
  if (!hits.length) return `<p class="ov2-empty">No project matches “${esc(state.hmProjQ)}”.</p>`;
  const more = !q && all.length > SHOW ? `<button class="hm-pmore${state.hmProjOpen ? ' open' : ''}" type="button" data-hmprojopen>${state.hmProjOpen ? 'Show less' : `Show all ${all.length} projects`}${icon('down', 'sm')}</button>` : '';
  // Small version of the My Projects card: logo, name, status chip (otherwise sessions this week), 14-day wave
  const d0 = new Date(); d0.setHours(0, 0, 0, 0);
  const days = [...Array(14)].map((_, i) => d0.getTime() - (13 - i) * 864e5);
  return `<div class="hm-projs">${ps.map((p) => {
    const x = by.get(p.id) || {}, g = ss.filter((s) => s.project_id === p.id);
    const inDay = (s, t, e) => (s.created_at >= t && s.created_at < e) || (s.updated_at >= t && s.updated_at < e);
    const perDay = days.map((t) => g.filter((s) => inDay(s, t, t + 864e5)).length), wk = g.filter((s) => inDay(s, days[7], days[7] + 7 * 864e5)).length;
    const nw = g.filter((s) => wrState(s) === 'unread').length;
    const st = x.need ? `<span class="pjb-chip need"><i></i>${x.need} need${x.need === 1 ? 's' : ''} you</span>` : x.run ? '<span class="pjb-chip work"><i></i>Working</span>' : nw ? `<span class="pjb-chip new"><i></i>${nw} new</span>` : `<small>${wk} this week</small>`;
    return `<button type="button" class="hm-proj${x.need ? ' hot' : ''}" data-openproject="${p.id}" style="--pc:${p.color}"><span class="hmp-hd">${pjLogo(p, 'hmp-logo')}<b>${esc(p.name)}</b></span><span class="hmp-meta">${st}</span><span class="hmp-nums"><span><b>${g.length}</b> ${g.length === 1 ? 'session' : 'sessions'}</span>${(() => { const l = laterItems().filter((x) => x.project_id === p.id).length; return l ? `<span><b>${l}</b> later</span>` : ''; })()}</span>${perDay.some(Boolean) ? areaChart(perDay, p.color, 34) : '<span class="hmp-flat"></span>'}</button>`;
  }).join('')}</div>${more}`;
}
/** How many cards fit in a row of the Sessions box; if it changed, the box is redrawn with that many cards (full rows) */
function hmFitCards() {
  const g = $('#hm-continue .hm-cards'); if (!g) return;
  const n = getComputedStyle(g).gridTemplateColumns.split(' ').filter(Boolean).length;
  if (n && n !== state.hmCols) { state.hmCols = n; hmPaintContinue(); }
}
function hmPaintContinue() { const el = $('#hm-continue'); if (el) el.innerHTML = hmContinueHTML(state.data.sessions.filter((x) => !x.archived && isCurrent(x))); }
function hmPaintProjects() { const el = $('#hm-projs'); if (el) el.innerHTML = hmProjects(state.data.sessions.filter((x) => !x.archived && isLatest(x))); }
/** How many cards fit in a row (auto-fill also counts empty columns); if it changed, the strip is redrawn with that many cards */
function hmFitProjects() {
  const g = $('#hm-projs .hm-projs'); if (!g) return;
  const n = getComputedStyle(g).gridTemplateColumns.split(' ').filter(Boolean).length;
  const cols = n < 3 ? 6 : n; // phone and narrow screen: 6 cards stacked (as before)
  if (n && cols !== state.hmProjCols) { state.hmProjCols = cols; hmPaintProjects(); }
}
/**
 * Continue: the old Needs you, Running now and Continue in one section, as cards.
 * Order: waiting for you (approval / error) → running → new reply → most recently opened. 8 cards, grows with "Show 8 more". Chips: status counts + the 3 projects with the most sessions.
 * Filter state.hmProj: 'all' | 'st:need' | 'st:working' | 'st:unread' | project id.
 */
state.hmProj = 'all'; state.hmCols = 4; state.hmRows = 2; // card count = columns per row × rows (measured by hmFitCards); no empty space
const hmCardN = () => (state.hmCols < 2 ? 3 : state.hmCols) * state.hmRows; // single column on phones: 6, then +6
const HM_RANK = { need: 0, error: 0, working: 1, unread: 2, idle: 3 };
const HM_ST = { need: ['Needs you', 'need'], error: ['Error', 'bad'], working: ['Working', 'work'], unread: ['New reply', 'new'] };
function hmContinueHTML(ss) {
  const list = [...ss].sort((a, b) => HM_RANK[wrState(a)] - HM_RANK[wrState(b)] || b.updated_at - a.updated_at);
  const n = { need: 0, working: 0, unread: 0 };
  for (const s of list) { const st = wrState(s); if (st === 'need' || st === 'error') n.need++; else if (n[st] != null) n[st]++; }
  const counts = new Map(); for (const s of list.slice(0, 40)) if (s.project_id) counts.set(s.project_id, (counts.get(s.project_id) || 0) + 1);
  const top = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([id]) => project(id)).filter(Boolean);
  const f = state.hmProj;
  if (f !== 'all' && !(f.startsWith('st:') ? n[f.slice(3)] : top.some((p) => p.id === f))) state.hmProj = 'all';
  const match = (s) => state.hmProj === 'all' || (state.hmProj.startsWith('st:') ? (state.hmProj === 'st:need' ? ['need', 'error'].includes(wrState(s)) : wrState(s) === state.hmProj.slice(3)) : s.project_id === state.hmProj);
  const hits = list.filter(match), shown = hits.slice(0, hmCardN());
  const week = ss.filter((s) => Date.now() - s.updated_at < 7 * 86400_000).length;
  const chip = (id, label, cnt, p, cls = '') => `<button type="button" class="hm-fchip ${cls} ${state.hmProj === id ? 'on' : ''}" data-hmproj="${id}">${p ? pjLogo(p, 'hmf-logo') : ''}${cnt != null && cls ? `<b>${cnt}</b> ` : ''}${esc(label)}${cnt != null && !cls ? ` <em>${cnt}</em>` : ''}</button>`;
  const head = `<div class="hm-sh"><span class="hm-ico" style="--c:#0284c7">${icon('refresh', 'sm')}</span><h2>Sessions</h2>${week ? `<span class="hm-cnt">· ${week} this week</span>` : ''}<span class="spacer"></span>${ss.length ? '<button class="linkish hm-more" type="button" data-go="war-all">All sessions ›</button>' : ''}</div>`;
  if (!ss.length) return `${head}<div class="hm-empty"><div class="hm-ghosts st" aria-hidden="true"><span><i></i><i></i></span><span><i></i><i></i></span><span><i></i><i></i></span></div><b>Your sessions will show up here</b><span>What needs your answer, what's working and what finished, wherever you started it.</span></div>`;
  return `${head}
    <div class="hm-fchips">${chip('all', 'All')}${n.need ? chip('st:need', 'Needs you', n.need, null, 'st-need') : ''}${n.working ? chip('st:working', 'Working', n.working, null, 'st-work') : ''}${n.unread ? chip('st:unread', n.unread === 1 ? 'New reply' : 'New replies', n.unread, null, 'st-new') : ''}${top.map((p) => chip(p.id, p.name, counts.get(p.id), p)).join('')}<button type="button" class="hm-fchip" data-act="search">${icon('search', 'sm')}Search</button></div>
    <div class="hm-cards">${shown.map(hmCard).join('') || '<p class="ov2-empty">Nothing here right now.</p>'}</div>
    ${hmPhoneTip(list, n)}
    ${(() => { const more = hits.length > shown.length, less = state.hmRows > 2; return more || less ? `<div class="hm-cmore">${more ? `<button class="btn sm ghost" type="button" data-hmcmore>Show more</button>` : ''}${less ? '<button class="btn sm ghost" type="button" data-hmcless>Show less</button>' : ''}</div>` : ''; })()}`;
}
/**
 * Phone tip (shown when it's useful, not in the welcome): one line under Continue when a session first waits for approval or after 5 sessions.
 * Only if no device is connected and this page is on the Mac itself; × or Connect hides it for good (aio-phone-tip on the device).
 */
let hmDevAsked = false;
function hmPhoneTip(list, n) {
  if (store.get('aio-phone-tip') === '1' || (!n.need && list.length < 5)) return '';
  if (!state.devices) { if (!hmDevAsked) { hmDevAsked = true; loadDevices().then(() => { if (state.route === 'home') hmPaintContinue(); }); } return ''; }
  if (state.devices.current || state.devices.devices?.length) return '';
  return `<div class="hm-tip">${icon('phone', 'sm')}<span><b>${n.need ? 'Answer from your phone too.' : 'Follow your sessions from your phone.'}</b> Approve, answer and watch them from anywhere.</span><button class="btn sm" type="button" data-act="phone-tip-go">Connect a device</button><button class="btn sm icon ghost" type="button" data-act="phone-tip-hide" aria-label="Hide" data-tip="Don't show again. It stays in Settings → Devices.">${icon('x', 'sm')}</button></div>`;
}
/** Continue card: status chip + when, title, project (or the tool's logo) + where it was opened, last line (current step while running), action buttons */
function hmCard(s) {
  const st = wrState(s), p = project(s.project_id), limited = effStatus(s) === 'limited';
  const where = s.schedule_id ? 'scheduled' : ORIGINS[s.origin] && s.origin !== 'imported' ? originName(s) : '';
  const pill = HM_ST[st] ? `<span class="pjb-chip ${HM_ST[st][1]}"><i></i>${st === 'error' && limited ? 'Limit' : HM_ST[st][0]}</span>` : '';
  const acts = st === 'need' ? (s.ask && !s.ask.choice ? `<span class="hm-ask">${wrAsk(s)}</span>` : `<button class="btn sm" type="button" data-session="${s.id}">Answer</button>`)
    : st === 'error' && limited ? `<button class="btn sm" type="button" data-hmswitch="${s.id}">Switch account</button>`
    : st === 'working' ? `<button class="btn sm ghost" type="button" data-hmstop="${s.id}">Stop</button>` : '';
  // Each card's top row is filled: project (or the tool's logo) + where it was opened + when; status chip at the start of the bottom row (no empty top row)
  return `<div class="hm-cc hmc-${st}" role="button" tabindex="0" data-session="${s.id}">
    <span class="hmcc-pj">${p ? `${pjLogo(p, 'hmf-logo')}<em style="color:${p.color}">${esc(p.name)}</em>` : `${provMark(s.provider)}<span>No project</span>`}${where ? `<span class="hmcc-w">· ${esc(where)}</span>` : ''}<span class="spacer"></span><span class="hm-ago">${esc(ago(s.updated_at).replace(/ ago$/, ''))}</span></span>
    <b class="hmcc-t">${esc(s.title || 'Untitled')}${verBadge(s)}</b>
    <span class="hmcc-ft">${pill}<span class="hmcc-ln${st === 'working' ? ' step' : ''}">${esc(ovLine(s, st))}</span></span>
    ${acts ? `<span class="hmcc-acts">${acts}</span>` : ''}
  </div>`;
}
/** With no sessions yet, below the task box: where new sessions start (home folder) and ready-made starters (tap to fill the box) */
const HM_TRY = [['book', 'Explain this project', 'Explain what this project does, how it is organized and how to run it.'], ['alert', 'Fix an error', 'Help me fix this error: '], ['file', 'Make a page from a file', 'Make a clear one-page summary from this file: '], ['check', 'Run the tests', 'Run the tests and tell me what fails and why.']];
function hmFirstHTML(ss) {
  if (ss.length || !(state.data?.accounts || []).some((a) => a.enabled)) return '';
  const wd = workDir();
  return `<div class="hm-first"><div class="hm-wd">${icon('folder', 'sm')}<span>${wd ? `New sessions start in <code>${esc(home(wd))}</code>, your home folder. Pick a project and it starts in that project's folder instead.` : 'Choose your home folder: where new sessions start and new projects get their folder.'}</span><button class="btn sm ghost" type="button" data-browse="wd-home">${wd ? 'Change' : 'Choose…'}</button><input type="hidden" id="wd-home" value="${esc(home(wd || ''))}"></div>
    <div class="hm-try"><span class="dim">Try:</span>${HM_TRY.map(([ic, l, t], i) => `<button type="button" class="hm-tryb" data-hmtry="${i}">${icon(ic, 'sm')}${esc(l)}</button>`).join('')}</div></div>`;
}
/** For agents: Later items, with their project and a Start button */
function hmLaterHTML() {
  const items = laterItems();
  if (!items.length) return `<p class="ov2-empty">${(state.data?.sessions || []).length ? 'Nothing left for later.' : 'Things your sessions leave for later show up here.'} When a session says “do this later”, it lands here and you start it with one click.</p>`;
  return `<div class="hm-rows">${items.slice(0, 3).map((it) => { const p = project(it.project_id); return `<div class="hm-row hm-later">${pjLogo(p, 'hmc-logo')}<span class="hm-main"><b title="${esc(it.text)}">${esc(it.text)}</b><small${p ? ` style="color:${p.color}"` : ''}>${esc(p?.name || home(it.file))}</small></span>
    <button class="btn sm" type="button" data-laterstart="${laterItems().indexOf(it)}">Start</button></div>`; }).join('')}</div>${items.length > 3 ? `<div class="hm-foot"><span>${items.length - 3} more</span><button class="linkish hm-more" type="button" data-act="open-later">Show more ›</button></div>` : ''}`;
}
// ---------- Task box on Home: same as the new session dialog's draft, without opening a dialog ----------
function hmComposerHTML() {
  const accounts = (state.data?.accounts || []).filter((a) => a.enabled);
  if (!accounts.length) return `<section class="panel hm-new hm-new-empty"><p>Add a model account to start working.</p><button class="btn primary" type="button" data-go="connections">Add account</button></section>`;
  if (draft.accts.length !== 1 || !accounts.some((a) => a.id === draft.accts[0])) draft.accts = [(accounts.find((a) => a.is_default) || accounts[0]).id];
  const a = acct(draft.accts[0]), p = a.provider, agent = draft.mode === 'agent';
  const models = state.models?.[a.id];
  if (!models) getModels(a.id).then(() => hmPaintComposer());
  // Project folder if a project is selected; with "No project", the default folder (projects folder in Settings → General, otherwise the home folder)
  if (agent && !draft.cwdTouched) draft.cwd = home(draft.project ? suggestedFolder(draft.project).path : workDir() || '~');
  const pr = project(draft.project);
  return `<section class="panel hm-new" id="home-new">
    <div class="hn-where">
      <div class="seg hn-mode" role="group" aria-label="Mode"><button type="button" class="${agent ? 'on' : ''}" data-hnmode="agent" title="Works in a folder">Code</button><button type="button" class="${agent ? '' : 'on'}" data-hnmode="chat" title="Just talks; no folder">Chat</button></div>
      ${(state.data?.projects || []).length ? `<label class="hn-pill hn-sel" title="Project">${pr ? `<i class="pc-dot" style="background:${pr.color}"></i>` : ''}<span class="pill-text">${esc(pr ? pr.name : 'No project')}</span><select id="hn-project" aria-label="Project"><option value="">No project</option>${state.data.projects.map((x) => `<option value="${x.id}" ${draft.project === x.id ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select></label>` : ''}
      ${agent ? `<button type="button" class="hn-pill hn-cwd" data-browse="hn-cwd" title="${esc(draft.cwd)} · choose another folder">${icon('folder', 'sm')}<span>${esc(draft.cwd === '~' ? 'Home (~)' : base(draft.cwd) || draft.cwd || 'Choose a folder')}</span>${icon('down', 'sm')}</button><input type="hidden" id="hn-cwd" value="${esc(draft.cwd)}">` : ''}
    </div>
    <textarea id="hn-text" rows="2" placeholder="What should we work on? Describe a task or ask a question…" aria-label="What should be done?">${esc(draft.text)}</textarea>
    ${uplList('new')}
    <div class="hn-bar">
      <label class="hn-pill" title="Who works on it">${provMark(p)}<b>${esc(PROVIDERS[p].name)}</b><select id="hn-acct" aria-label="Account">${accounts.map((x) => `<option value="${x.id}" ${x.id === a.id ? 'selected' : ''}>${esc(PROVIDERS[x.provider].name)}${x.auth === 'api' ? ' API' : ''}${nsAcctSub(x) ? ` · ${esc(nsAcctSub(x))}` : ''}</option>`).join('')}</select>${nsAcctSub(a) ? `<small>${esc(nsAcctSub(a))}</small>` : ''}</label>
      ${models ? `<label class="hn-pill hn-sel" title="Model"><span class="pill-text"></span><select id="hn-model" aria-label="Model">${modelOptions(models, draft.models[p])}</select></label>` : ''}
      ${uplButton('new', 'btn icon sm ghost hn-attach')}
      <span class="spacer"></span>
      <button class="btn primary sm" type="button" data-act="hn-start" id="hn-go" title="Start (⌘↵)">Start<span class="hn-kb hide-mobile">⌘↵</span></button>
    </div>
    <p class="error" id="hn-error" hidden></p>
  </section>`;
}
function hmPaintComposer() { const el = $('#home-new'); if (!el || state.route !== 'home') return; const f = document.activeElement?.id === 'hn-text'; el.outerHTML = hmComposerHTML(); if (f) { const t = $('#hn-text'); t?.focus(); t?.setSelectionRange(t.value.length, t.value.length); } syncPills?.($('#home-new')); }
async function hmStart() {
  const err = $('#hn-error'), go_ = $('#hn-go'), a = acct(draft.accts[0]);
  if (!a) return;
  if (!draft.text.trim() && !uploads.get('new')?.length) { err.textContent = 'Write what should be done.'; err.hidden = false; $('#hn-text')?.focus(); return; }
  err.hidden = true; go_.disabled = true;
  try {
    const attachments = await readyUploads('new');
    const r = await api('/api/sessions', { method: 'POST', body: { account_id: a.id, mode: draft.mode, cwd: draft.mode === 'agent' ? draft.cwd : '', permission: { claude: draft.claudePerm, openai: draft.codexSandbox, gemini: draft.geminiMode, kimi: draft.kimiMode }[a.provider], text: draft.text, title: null, attachments, project_id: draft.project || null, model: draft.models[a.provider] || null } });
    draft.text = ''; store.del('aio-new-text'); clearUploads('new');
    await refresh(); askNotify();
    go('session', { session: r.id });
  } catch (e) { err.textContent = e.message; err.hidden = false; go_.disabled = false; }
}
const ovIc = (n) => `<span class="ov2-ic">${icon(n, 'sm')}</span>`;
/**
 * Make the subtitle in Home rows readable: for a running session a short summary instead of the raw command ("Running npm test", "Writing style.css", "Reading app.js"),
 * for an idle one the first sentence of the last reply. For waiting/errored sessions, the War Room row (whatever the approval or error says).
 */
function ovLine(s, st) {
  if (st === 'need' || st === 'error') return wrLine(s, st);
  if (st === 'working') return humanAct(s.act) || 'Working…';
  const t = String(s.last || '').replace(/\s+/g, ' ').trim();
  const first = t.match(/^.{12,}?[.!?](?=\s|$)/)?.[0] || t;
  return first.length > 140 ? `${first.slice(0, 139)}…` : first;
}
function humanAct(a) {
  if (!a) return '';
  if (a.startsWith('› ')) return `Starting: ${a.slice(2)}`;
  if (!a.startsWith('$ ')) return a;
  const c = a.slice(2).trim();
  if (/^[~/][^\s]*$/.test(c)) return `Working on ${base(c)}`; // Read / Edit / Write: file path
  // In a compound command the real work is the last part (cd … && npm test); env vars and paths are dropped
  const seg = c.split(/&&|\|\||;/).map((x) => x.trim()).filter((x) => x && !/^cd\s/.test(x)).pop() || c;
  const out = seg.match(/^(?:cat|tee|printf|echo)\b[^>]*>>?\s*['"]?([^\s'"<|;&]+)/);
  if (out) return `Writing ${base(out[1])}`;
  const words = seg.replace(/^(?:\w+=\S+\s+)+/, '').split(/\s+/);
  const prog = base(words[0] || '');
  const ok = (w) => w && /^[a-z][\w:.-]{0,24}$/i.test(w);
  const sub = ok(words[1]) ? ` ${words[1]}${words[1] === 'run' && ok(words[2]) ? ` ${words[2]}` : ''}` : ''; // npm run dev
  if (/^(sed|cat|head|tail|less|grep|rg)$/.test(prog)) { const f = words.slice(1).reverse().find((w) => /[\w-]\.[a-z]{1,5}$/i.test(w)); if (f) return `Reading ${base(f.replace(/['"]/g, ''))}`; }
  return prog ? `Running ${prog}${sub}` : 'Working…';
}
/** Session row: status dot, title, last line, project; approval buttons when waiting. Clicking the row opens the session. */
function ovRow(s, need = false) {
  const st = wrState(s), p = project(s.project_id);
  return `<div class="ov2-row" role="button" tabindex="0" data-session="${s.id}"${cmpAttr(s)}>
    <span class="ov2-dot wr-${st}"></span>
    <span class="ov2-main"><b>${esc(s.title || 'Untitled')}${cmpTag(s)}</b><small>${esc(ovLine(s, st))}</small></span>
    <span class="ov2-proj" style="--pc:${p ? p.color : 'var(--dim)'}">${esc(p ? p.name : 'No project')}</span>
    ${need && st === 'need' && s.ask && !s.ask.choice ? wrAsk(s) : `<span class="ov2-ago">${esc(ago(s.updated_at)).replace(/ ago$/, '')}</span>`}
  </div>`;
}
/** To-do: add row + first 4 open items (starred first) */
function ovTodos() {
  loadTodos();
  if (!state.todos) return '<div class="dim">Loading…</div>';
  const open = todoOpen();
  // All of them scroll inside the box (instead of first 4 + "N more"; the list is used daily)
  return `${todoAddForm('ov-todo-new', 'Add a to-do… (T)')}${open.length ? `<div class="later-list hm-todo-scroll">${open.map(todoRow).join('')}</div>` : '<p class="ov2-empty">Nothing to do.</p>'}`;
}
const hmTodoN = () => (state.todos && todoOpen().length ? `· ${todoOpen().length}` : '');
/** First 3 items left in Later across projects (Start opens a session) */
function ovLater() {
  loadLater();
  const items = laterItems();
  if (!items.length) return '';
  return `<div class="ov2-sub">Later in your projects <em>${items.length}</em><button class="linkish" type="button" data-act="open-later">All ›</button></div><div class="later-list">${items.slice(0, 3).map((x) => laterRow(x, true)).join('')}</div>`;
}
/** To tidy up: repos waiting for commit/push, dev servers left running, folders without a project */
function ovTidyItems() {
  loadGitState();
  const repos = new Map();
  for (const [pid, l] of Object.entries(state.gitState || {})) for (const r of l) if (!repos.has(r.root)) repos.set(r.root, { ...r, pid });
  return { repos: [...repos.values()], servers: state.previews?.items || [], places: state.data?.unsorted || [] };
}
const ovTidyCount = () => { const t = ovTidyItems(); return t.repos.length + t.places.length; };
function ovTidy() {
  const { repos, servers, places } = ovTidyItems();
  const projects = state.data?.projects || [];
  const rows = [
    ...repos.map((r) => `<div class="ov2-row static"><span class="ov2-dot wr-need"></span><span class="ov2-main"><b>${esc(base(r.root))} · ${esc(gitText(r))}</b><small>${esc(home(r.root))}${r.branch && r.branch !== 'HEAD' ? ` · ${esc(r.branch)}` : ''}</small></span>
      <span class="ov2-acts"><button class="btn sm" type="button" data-gitcommit="${esc(r.root)}" data-pid="${esc(r.pid)}" data-push="${r.dirty ? '' : '1'}" title="Opens New session in this folder with the request written; nothing runs until you press Start">${r.dirty ? 'Commit' : 'Push'}</button><button class="btn sm icon ghost" type="button" data-gitdismiss="${esc(r.root)}" data-sig="${esc(r.sig)}" title="Hide until this repository changes" aria-label="Hide">${icon('x', 'sm')}</button></span></div>`),
    ...servers.map((p) => `<div class="ov2-row static"><span class="ov2-dot"></span><span class="ov2-main"><b>${esc(p.name)} · port ${p.port}</b><small>${esc(home(p.cwd))}${p.open ? ' · shared with your devices' : ''}</small></span>
      <span class="ov2-acts">${p.url ? `<a class="btn sm" href="${esc(p.url)}" target="_blank" rel="noopener">Open</a>` : `<button class="btn sm" type="button" data-pv-open="${p.port}">Share</button>`}<button class="btn sm ghost" type="button" data-pv-kill="${p.port}" title="Stop it on this Mac">Stop</button></span></div>`),
    ...places.map((u) => `<div class="ov2-row static"><span class="ov2-dot"></span><span class="ov2-main"><b>${esc(baseName(u.path))} · ${u.count} sessions, no project</b><small>${esc(home(u.path))}</small></span>
      <span class="ov2-acts"><label class="tool-pill">${icon('plus', 'sm')}<span class="pill-text"></span><select data-placelink="${esc(u.path)}" aria-label="Add this place to a project"><option value="">Add to project…</option>${projects.map((x) => `<option value="${x.id}">${esc(x.name)}</option>`).join('')}<option value="__new">New project…</option></select></label><button class="btn sm icon ghost" type="button" data-placedismiss="${esc(u.path)}" title="Don't ask again" aria-label="Don't ask again">${icon('x', 'sm')}</button></span></div>`),
  ];
  return rows.length ? `<div class="ov2-rows">${rows.join('')}</div>` : '<p class="ov2-empty">Nothing to tidy up: everything is committed and no dev server is left running.</p>';
}
/** Home boxes refresh in place (git / preview / Later arrive later) */
function paintOvTidy() {
  if (state.route !== 'home') return;
  const t = $('#ov-tidy'); if (t) { t.innerHTML = ovTidy(); syncPills(t); }
  const l = $('#ov-later'); if (l) l.innerHTML = hmLaterHTML();
}
/** Charts: single series, thin bars (≤22px, 4px rounded ends), no grid, only the max and today labeled; value on hover */
function ovCharts() {
  const days = $('#ov-days'), proj = $('#ov-proj');
  if (!days) return;
  if (ovTok()) { ovTokenChart(days); return; }
  const css = (v) => getComputedStyle(days).getPropertyValue(v).trim();
  const NS = 'http://www.w3.org/2000/svg';
  const el = (t, a, p) => { const e = document.createElementNS(NS, t); for (const k in a) e.setAttribute(k, a[k]); p.append(e); return e; };
  const key = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  // Last 14 days (empty days 0); without server data, from the sessions' last-activity day
  const byDay = new Map((state.usage?.days || []).map((r) => [r.d, r.n]));
  if (!state.usage?.days) for (const s of state.data.sessions) { const k = key(new Date(s.updated_at)); byDay.set(k, (byDay.get(k) || 0) + 1); }
  const list = [...Array(14)].map((_, i) => { const d = new Date(); d.setDate(d.getDate() - 13 + i); return { d, v: byDay.get(key(d)) || 0 }; });
  days.innerHTML = '';
  const W = days.clientWidth, H = days.clientHeight, pl = 28, pr = 8, pt = 20, pb = 24, iw = W - pl - pr, ih = H - pt - pb;
  const max = Math.max(5, Math.ceil(Math.max(...list.map((x) => x.v)) / 5) * 5), band = iw / 14, bw = Math.min(22, band * 0.6);
  for (const t of [0, max / 2, max]) { // no horizontal grid lines (they looked like white lines in dark theme), only the value
    const y = pt + ih - (t / max) * ih;
    el('text', { x: pl - 8, y: y + 4, 'text-anchor': 'end', 'font-size': 11, fill: css('--dim') }, days).textContent = t;
  }
  const peak = list.reduce((m, x, i) => (x.v > list[m].v ? i : m), 0);
  list.forEach(({ d, v }, i) => {
    const x = pl + i * band + (band - bw) / 2, hh = (v / max) * ih, y = pt + ih - hh, r = Math.min(4, hh);
    const g = el('g', {}, days);
    el('title', {}, g).textContent = `${d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })}: ${v} ${v === 1 ? 'session' : 'sessions'}`;
    el('rect', { x: pl + i * band, y: pt, width: band, height: ih, fill: 'transparent' }, g); // hover area wider than the bar
    if (hh > 0) el('path', { d: `M${x},${pt + ih} V${y + r} Q${x},${y} ${x + r},${y} H${x + bw - r} Q${x + bw},${y} ${x + bw},${y + r} V${pt + ih} Z`, fill: '#3987e5', opacity: i === 13 ? 1 : 0.78 }, g);
    if ((i === peak || i === 13) && v) el('text', { x: x + bw / 2, y: y - 6, 'text-anchor': 'middle', 'font-size': 12, 'font-weight': 600, fill: css('--text') }, g).textContent = v;
    if (i % 2 === 1 || i === 13) el('text', { x: x + bw / 2, y: H - 6, 'text-anchor': 'middle', 'font-size': 11, fill: css(i === 13 ? '--muted' : '--dim') }, g).textContent = i === 13 ? 'Today' : d.getDate();
  });
  // Sessions per project this week (without the server, those updated in the last 7 days)
  let rows = state.usage?.weekByProject;
  if (!rows) { const m = new Map(); for (const s of state.data.sessions) if (!s.archived && Date.now() - s.updated_at < 7 * 864e5) m.set(s.project_id || null, (m.get(s.project_id || null) || 0) + 1); rows = [...m].map(([p, n]) => ({ p, n })).sort((a, b) => b.n - a.n); }
  rows = rows.slice(0, 7);
  if (!proj) return; // weekly project chart removed (replaced by project cards); the code stays on the client side
  proj.innerHTML = '';
  if (!rows.length) { el('text', { x: 0, y: 20, 'font-size': 13, fill: css('--dim') }, proj).textContent = 'No sessions this week.'; return; }
  const PW = proj.clientWidth, PH = proj.clientHeight, lw = Math.min(190, PW * 0.42), ppr = 30, rowH = PH / Math.max(rows.length, 4), bh = Math.min(14, rowH * 0.5), pmax = Math.max(...rows.map((x) => x.n));
  rows.forEach(({ p, n: v }, i) => {
    const pj = project(p), cy = i * rowH + rowH / 2, w = ((PW - lw - ppr) * v) / pmax, x = lw, y = cy - bh / 2, r = Math.min(4, w);
    const g = el('g', {}, proj);
    el('title', {}, g).textContent = `${pj ? pj.name : 'No project'}: ${v} ${v === 1 ? 'session' : 'sessions'} this week`;
    el('rect', { x: 0, y: cy - 4, width: 8, height: 8, rx: 2, fill: pj ? pj.color : css('--dim') }, g);
    const t = el('text', { x: 16, y: cy + 4, 'font-size': 12.5, fill: css('--muted') }, g);
    t.textContent = pj ? pj.name : 'No project';
    while (t.getComputedTextLength() > lw - 26 && t.textContent.length > 4) t.textContent = `${t.textContent.slice(0, -2)}…`;
    el('path', { d: `M${x},${y} H${x + w - r} Q${x + w},${y} ${x + w},${y + r} V${y + bh - r} Q${x + w},${y + bh} ${x + w - r},${y + bh} H${x} Z`, fill: '#3987e5' }, g);
    el('text', { x: x + w + 8, y: cy + 4, 'font-size': 12, 'font-weight': 600, fill: css('--text') }, g).textContent = v;
  });
}
/**
 * Home project cards: first 2 full rows (on phone a single column, 3 cards), the rest via "Show N more". The column count depends on screen width, so
 * the limit is measured after drawing; since it happens in the same frame, hidden cards never flash.
 */
function ovFitProjects() {
  const grid = $('.ov-projects .proj-grid'), btn = $('.ov-projects [data-projmore]');
  if (!grid || !btn) return;
  const cards = [...grid.children];
  const cols = getComputedStyle(grid).gridTemplateColumns.split(' ').length;
  const limit = cols === 1 ? 3 : cols * 2;
  cards.forEach((c, i) => c.classList.toggle('pc-hide', !state.ovProjAll && i >= limit));
  btn.hidden = cards.length <= limit;
  btn.textContent = state.ovProjAll ? 'Show fewer' : `Show ${cards.length - limit} more`;
}
function afterOverview() { loadStatuses(); loadPreviews(); loadGitState(); loadLater(); loadTodos(); loadUsage(); ovFitProjects(); hmFitProjects(); hmFitCards(); }

// ---------- Home → Tokens: from Claude Code's and Codex's own logs (no model call); cache reads shown separately, bars are new input + output ----------
const ovTok = () => store.get('aio-ov-chart') === 'tokens';
let tokensAt = 0;
async function loadTokens(force) {
  if (!force && Date.now() - tokensAt < 60000 && state.tokens) return;
  tokensAt = Date.now();
  try { state.tokens = await api('/api/tokens'); } catch { state.tokens = state.tokens || { missing: true }; }
  if (state.route === 'home' && ovTok()) ovCharts();
}
const TOK_FAM = { opus: ['Opus', '#3987e5'], sonnet: ['Sonnet', '#2bb3a3'], haiku: ['Haiku', '#d9a441'], fable: ['Fable', '#a37be8'], gpt: ['GPT', '#7fae5b'], gemini: ['Gemini', '#d77a9c'], kimi: ['Kimi', '#c9875a'], other: ['Other', '#8a93ad'] };
const fmtTok = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n || 0));
function ovTokenChart(svg) {
  const t = state.tokens, box = $('#ov-tok');
  svg.innerHTML = '';
  if (!t || t.missing) { if (box) box.innerHTML = `<span class="muted">${t?.missing ? 'Could not read the token logs.' : 'Reading the logs…'}</span>`; return; }
  const css = (v) => getComputedStyle(svg).getPropertyValue(v).trim();
  const NS = 'http://www.w3.org/2000/svg';
  const el = (tag, a, p) => { const e = document.createElementNS(NS, tag); for (const k in a) e.setAttribute(k, a[k]); p.append(e); return e; };
  const key = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const byDay = new Map(t.days.map((r) => [r.d, r]));
  const list = [...Array(14)].map((_, i) => { const d = new Date(); d.setDate(d.getDate() - 13 + i); const r = byDay.get(key(d)); return { d, r, v: r ? r.fresh + r.out : 0 }; });
  const fams = Object.keys(TOK_FAM).filter((f) => list.some((x) => (x.r?.by?.[f] || 0) > 0));
  const W = svg.clientWidth, H = svg.clientHeight, pl = 34, pr = 8, pt = 20, pb = 24, iw = W - pl - pr, ih = H - pt - pb;
  const top = Math.max(...list.map((x) => x.v), 1), max = top * 1.08, band = iw / 14, bw = Math.min(22, band * 0.6);
  for (const v of [0, top / 2, top]) el('text', { x: pl - 8, y: pt + ih - (v / max) * ih + 4, 'text-anchor': 'end', 'font-size': 11, fill: css('--dim') }, svg).textContent = fmtTok(v);
  list.forEach(({ d, r }, i) => {
    const x = pl + i * band + (band - bw) / 2, g = el('g', {}, svg);
    el('title', {}, g).textContent = `${d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })}: ${fmtTok(r?.fresh)} new · ${fmtTok(r?.out)} out · ${fmtTok(r?.cache)} cache read`
      + (r ? `\n${fams.filter((f) => r.by[f]).map((f) => `${TOK_FAM[f][0]} ${fmtTok(r.by[f])}`).join(' · ')}` : '');
    el('rect', { x: pl + i * band, y: pt, width: band, height: ih, fill: 'transparent' }, g);
    let y = pt + ih;
    fams.forEach((f, j) => { // stacked per family; the top segment has a rounded end
      const h = ((r?.by?.[f] || 0) / max) * ih;
      if (h <= 0) return;
      const last = !fams.slice(j + 1).some((g2) => (r?.by?.[g2] || 0) > 0), rr = last ? Math.min(4, h) : 0;
      el('path', { d: `M${x},${y} V${y - h + rr} Q${x},${y - h} ${x + rr},${y - h} H${x + bw - rr} Q${x + bw},${y - h} ${x + bw},${y - h + rr} V${y} Z`, fill: TOK_FAM[f][1], opacity: i === 13 ? 1 : 0.8 }, g);
      y -= h;
    });
    // No value labels above bars: peak value on the axis, today's value right below (Today row); labels overlapped neighbouring bars on narrow screens
    if (i % 2 === 1 || i === 13) el('text', { x: x + bw / 2, y: H - 6, 'text-anchor': 'middle', 'font-size': 11, fill: css(i === 13 ? '--muted' : '--dim') }, g).textContent = i === 13 ? 'Today' : d.getDate();
  });
  if (!box) return;
  const line = (l, o) => `<div class="ov-tok-row"><span class="ov-tok-l">${l}</span><b>${fmtTok(o.fresh)}</b> new · <b>${fmtTok(o.out)}</b> out<span class="ov-tok-c">${fmtTok(o.cache)} cache read</span></div>`;
  const tops = (t.weekByProject || []).slice(0, 3).map(({ p, n }) => `<span class="ov-tok-p" title="New + out in the last 7 days"><i style="background:${project(p)?.color || 'var(--dim)'}"></i>${esc(project(p)?.name || 'No project')} <b>${fmtTok(n)}</b></span>`).join('');
  box.innerHTML = `${line('Today', t.today)}${line('7 days', t.week)}
    <div class="ov-tok-row ov-tok-legend"><span class="ov-tok-l">Models</span>${fams.map((f) => `<span><i style="background:${TOK_FAM[f][1]}"></i>${TOK_FAM[f][0]}</span>`).join('')}</div>
    ${tops ? `<div class="ov-tok-row ov-tok-legend"><span class="ov-tok-l">Projects</span>${tops}</div>` : ''}`;
}
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-ovchart]');
  if (!b) return;
  store.set('aio-ov-chart', b.dataset.ovchart);
  render();
});
window.addEventListener('resize', () => { if (state.route === 'home') { ovCharts(); ovFitProjects(); hmFitProjects(); hmFitCards(); } });
document.addEventListener('click', (e) => {
  const t = e.target.closest('[data-ovwr], [data-ovall], [data-projmore]');
  if (!t) return;
  if (t.dataset.projmore != null) { state.ovProjAll = !state.ovProjAll; ovFitProjects(); return; }
  if (t.dataset.ovwr) { state.wrFilter = t.dataset.ovwr; go('warroom'); return; }
  state.ovAll = !state.ovAll; paintOvLimits(); ovCharts();
});

// ---------- Session ----------
/** Sessions in the menu: the last opened session (on this device); if missing or archived, the most recently active one */
function lastSessionId() {
  const ss = (state.data?.sessions || []).filter((s) => !s.archived);
  const last = store.get('aio-last-session');
  return (ss.find((s) => s.id === last) || [...ss].sort((a, b) => b.updated_at - a.updated_at)[0])?.id || null;
}
async function openSession(id) {
  if (!EMBED) store.set('aio-last-session', id);
  stopStream();
  state.tools.clear(); state.perms.clear();
  const v = $('#view');
  v.innerHTML = '<div class="loading">Loading…</div>';
  let d;
  try { d = await api(`/api/sessions/${id}`); } catch (e) { v.innerHTML = `<div class="page"><div class="empty panel">Could not open this session: ${esc(e.message)}</div></div>`; return; }
  if (state.sessionId !== id) return;
  await getModels(d.session.account_id);
  if (state.sessionId !== id) return;
  state.current = d.session;
  if (!state.seenReady) baselineSeen();
  markSeen(id);
  v.innerHTML = sessionShell(d.session);
  syncPills(v);
  paintRail();
  // Make the opened session visible in the rail and the strip
  for (const sel of ['#rail .rail-item.on', '#strip .strip-item.on']) $(sel)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  const draftText = state.drafts.get(id);
  if (draftText) { const ta = $('#composer-text'); ta.value = draftText; fitComposer(ta); }
  const th = $('#thread');
  if (d.truncated) th.append(note(`${d.truncated} earlier items are not shown`));
  state.threadEvents = d.events;
  state.threadFrom = Math.max(0, d.events.length - THREAD_PAGE);
  if (state.threadFrom) th.append(html(`<button class="btn sm thread-earlier" id="thread-earlier" type="button" data-act="thread-earlier">Show earlier messages</button>`));
  renderSlice(d.events, state.threadFrom, d.events.length);
  if (!d.events.length) th.append(note('No messages yet'));
  qOpen(d.session);
  setStatus(effStatus(d.session));
  showContext(d.session.ctx_tokens, d.session.ctx_max);
  renderSessionPreviews();
  renderSessionRun();
  loadPreviews(true);
  state.lastSeq = d.seq;
  if (d.session.live || EMBED) startStream(id, d.seq); // the pane always registers: if the session comes alive later, events arrive
  unseen = 0;
  th.addEventListener('scroll', updateJump, { passive: true });
  scrollThread(true);
  chgOpened(d);
  pvOpened(d);
}

/**
 * The message box grows with its text. Height is measured in an invisible copy next to it: setting the box itself to "auto" and measuring
 * relaid out the whole chat on every keystroke (typing lagged in chats with 2000+ events). The copy has no scrollbar: on macOS with
 * "always show" scrollbars on, the bar wrapped the line early.
 */
function fitComposer(ta) {
  const max = innerHeight * 0.3;
  let m = ta.nextElementSibling?.classList.contains('fit-mirror') ? ta.nextElementSibling : null;
  if (!m) {
    m = ta.cloneNode(false);
    m.removeAttribute('id'); m.removeAttribute('style'); m.className = 'fit-mirror'; m.tabIndex = -1; m.setAttribute('aria-hidden', 'true');
    ta.after(m);
  }
  m.style.width = `${ta.offsetWidth}px`;
  m.value = ta.value;
  const h = m.scrollHeight;
  const height = `${Math.min(h, max)}px`;
  const overflow = h > max ? 'auto' : 'hidden';
  if (ta.style.height !== height) ta.style.height = height;
  if (ta.style.overflowY !== overflow) ta.style.overflowY = overflow;
}
function sessionShell(s) {
  const a = acct(s.account_id);
  const sameProv = (state.data?.accounts || []).filter((x) => x.enabled && x.provider === s.provider);
  return `<div class="session ${store.get('aio-rail') === 'off' ? 'rail-off' : ''}" id="session">
    <div class="session-col">
      <div class="session-head sh${matchMedia('(max-width: 860px)').matches ? ' navy' : ''}">
        <div class="sh-row">
          <button class="btn icon ghost sh-back" type="button" data-act="session-back" aria-label="Back">${icon('back')}</button>
          <div class="sh-titles">
            <h1 id="s-title" title="Click to rename">${esc(s.title)}</h1>
            <div class="sh-meta"><span id="s-status"></span>${sidChip(s)}<span id="s-ctx" class="sh-ctx" hidden></span><span class="sh-who">${provMark(s.provider)}${esc(a?.label || PROVIDERS[s.provider].name)}${a?.auth === 'api' ? ' (API)' : ''}</span><span class="sh-mode">${esc(modeLabel(s))}</span>${s.cwd ? `<span class="sh-dir" title="${esc(s.cwd)}">${esc(base(s.cwd))}</span>` : ''}</div>
          </div>
          <button class="btn sm icon ghost ctx-toggle" type="button" data-act="ctx" aria-label="Details" data-tip="Details: model, account, folder, permissions, where it started">${icon('info', 'sm')}</button>
          <button class="btn sm icon ghost to-grid" type="button" data-act="to-grid" aria-label="Show in the grid" title="Show this session in the 4-up grid">${icon('panes', 'sm')}</button>
          <button class="btn sm ghost rail-toggle ${store.get('aio-rail') === 'off' ? '' : 'on'}" type="button" data-act="rail-toggle" aria-pressed="${store.get('aio-rail') !== 'off'}" data-tip="${railTip(store.get('aio-rail') !== 'off')}">${icon('rail', 'sm')}<span>Sessions</span></button>
        </div>
        <div class="strip" id="strip" role="toolbar" aria-label="Switch session" hidden></div>
        <div class="sh-tools" role="toolbar" aria-label="Session settings">
          <label class="tool-pill" title="Project">${icon('folder', 'sm')}<span class="pill-text"></span><select id="s-project" aria-label="Project">
            <option value="">No project</option>
            ${(state.data?.projects || []).map((p) => `<option value="${p.id}" ${s.project_id === p.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}
            <option value="__new">+ New project…</option>
          </select></label>
          ${s.mode === 'agent' && s.cwd ? `<details class="tb-menu"><summary class="tool-pill" title="Open this session's folder">${icon('ext', 'sm')}Open In</summary><div class="tb-list">
            <button type="button" data-openin="vscode" data-path="${esc(s.cwd)}">${icon('code', 'sm')}VS Code</button>
            <button type="button" data-openin="finder" data-path="${esc(s.cwd)}">${icon('folder', 'sm')}Finder</button>
            ${s.provider_sid && s.provider !== 'gemini' ? `<button type="button" data-act="resume-terminal" title="Continue this session in Terminal with ${PROVIDERS[s.provider].agent}">${icon('terminal', 'sm')}Terminal<small>continue this session</small></button>` : `<button type="button" data-openin="terminal" data-path="${esc(s.cwd)}">${icon('terminal', 'sm')}Terminal</button>`}
          </div></details>` : ''}
          <button class="tool-pill chg-pill" id="s-changes" type="button" data-chg="open" hidden title="What this session changed in its folder"></button>
          <span class="s-run" id="s-run"></span>
          <button class="tool-pill pg-pill" id="s-preview" type="button" data-pg="open" hidden title="Show the page this session wrote, next to the chat"></button>
          <span class="s-previews" id="s-previews"></span>
          <span class="spacer"></span>
          ${EMBED ? '' : verButton(s)}
          <button class="tool-pill" type="button" data-act="transfer" aria-label="New version" title="Continue in a new version, or copy this session (same or another model)">${icon('transfer', 'sm')}<span class="tp-t">New version</span></button>
          ${s.provider === 'claude' && s.provider_sid ? `<button class="tool-pill" type="button" data-act="compact" aria-label="Compact" title="Summarize the conversation so the next messages send fewer tokens">${icon('layers', 'sm')}<span class="tp-t">Compact</span></button>` : ''}
          <button class="tool-pill" type="button" data-act="archive" aria-label="${s.archived ? 'Unarchive' : 'Archive'}" title="${s.archived ? 'Move back to the lists' : 'Hide from the lists; still searchable'}">${icon('archive', 'sm')}<span class="tp-t">${s.archived ? 'Unarchive' : 'Archive'}</span></button>
        </div>
      </div>
      <div class="thread-wrap">
        <div class="thread" id="thread"></div>
        <button class="jump-btn" id="jump-btn" type="button" data-act="jump" hidden aria-label="Go to the latest message">${icon('down', 'sm')}<span>Latest</span><span class="jump-new" id="jump-new" hidden></span></button>
      </div>
      <form class="composer${s.ver?.next_id && state.verWrite !== s.id ? ' moved' : ''}" id="composer">
        ${s.ver?.next_id ? `<div class="ver-moved" role="status"><span class="vm-ic">${icon('transfer', 'sm')}</span><span class="vm-t"><b>Continued in v${s.ver.n + 1}${s.ver.next_title ? ` · ${esc(s.ver.next_title)}` : ''}</b><small>This is an older version. Messages written here go to this one, not to the newer version.</small></span><span class="vm-acts"><button class="btn sm primary" type="button" data-go="session" data-session="${s.ver.next_id}">Open v${s.ver.n + 1}</button><button class="btn sm ghost" type="button" data-act="ver-write-here">Write here anyway</button></span></div>` : ''}
        <div class="heavy-bar" id="heavy-bar" role="status" hidden></div>
        <div class="q-box" id="q-box" hidden></div>
        <div class="composer-box">
          ${uplList(s.id)}
          <textarea id="composer-text" rows="1" placeholder="Message ${esc(PROVIDERS[s.provider].name)} · ${esc(a?.label || '')}…"></textarea>
          <div class="composer-row">
            ${uplButton(s.id)}
            <label class="tool-pill acct-pill" title="Account for the next messages">${provMark(s.provider)}<span class="pill-text"></span><select id="switch-acct" aria-label="Account">
              ${sameProv.map((x) => `<option value="${x.id}" ${x.id === s.account_id ? 'selected' : ''}>${esc(x.label)}${x.auth === 'api' ? ' (API)' : ''}</option>`).join('')}
            </select></label>
            <label class="tool-pill model-pill" title="Model for the next messages">${icon('spark', 'sm')}<span class="pill-text"></span><select id="s-model" aria-label="Model">${modelOptions(state.models?.[s.account_id], s.model)}</select></label>
            ${s.mode === 'agent' && s.provider === 'openai' ? `<span class="tool-pill static" title="Codex sandbox">${icon('shield', 'sm')}${esc(CODEX_SANDBOX[s.permission] || s.permission || '')}</span>` : ''}
            ${s.mode === 'agent' && PERM_MODES[s.provider] ? `<label class="tool-pill mode-pill" title="What ${PROVIDERS[s.provider].agent} may do without asking">${icon('hand', 'sm')}<span class="pill-text"></span><select id="s-mode" aria-label="Permission mode">${Object.entries(PERM_MODES[s.provider]).map(([k, l]) => `<option value="${k}" ${s.permission === k ? 'selected' : ''}>${l}</option>`).join('')}</select></label>` : ''}
            <span class="spacer"></span>
            <span class="q-hint" id="q-hint" hidden>↵ queue · ⌘↵ stop and send now</span>
            <button class="btn sm stop-btn" type="button" data-act="stop" id="stop-btn" hidden title="Stop the current answer or task">${icon('stop', 'sm')}Stop</button>
            <button class="btn primary sm" type="submit" id="send-btn">${icon('send', 'sm')}Send</button>
          </div>
        </div>
      </form>
    </div>
    <nav class="rail" id="rail" aria-label="Your sessions"></nav>
    <aside class="ctx" aria-label="Details">
      <div class="ctx-close"><b>Details</b><button class="btn sm icon ghost" type="button" data-act="ctx" aria-label="Close">${icon('x', 'sm')}</button></div>
      <section>
        <h3>Where it runs</h3>
        <dl class="kv">
          <dt>Model</dt><dd id="d-model">${PROVIDERS[s.provider].name} · ${esc(s.model ? modelName(s.account_id, s.model) : defaultModelLabel(state.models?.[s.account_id]))}</dd>
          <dt>Account</dt><dd>${esc(a?.label || '?')}${a?.auth === 'api' ? ' (API)' : ''}</dd>
          <dt>Mode</dt><dd>${esc(modeLabel(s))}</dd>
          <dt>Host</dt><dd>${esc(state.data?.hosts[0]?.name || 'This Mac')}</dd>
          <dt>Started in</dt><dd class="d-origin">${(([ic, t]) => `${ic}${esc(t)}`)(startedIn(s))}</dd>
          ${s.cwd ? `<dt>Folder</dt><dd title="${esc(s.cwd)}">${esc(home(s.cwd))}</dd>` : ''}
          ${s.permission ? `<dt>${s.provider === 'openai' ? 'Sandbox' : 'Permissions'}</dt><dd>${esc((s.provider === 'openai' ? CODEX_SANDBOX : PERM_MODES[s.provider])?.[s.permission] || s.permission)}</dd>` : ''}
          <dt>Tokens</dt><dd>${s.tokens ? s.tokens.toLocaleString('en-US') : '—'}</dd>
          ${a?.auth === 'api' ? `<dt>Cost</dt><dd>$${s.cost_usd.toFixed(3)}</dd>` : ''}
          <dt>Started</dt><dd>${new Date(s.created_at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</dd>
        </dl>
      </section>
    </aside>
  </div>`;
}

const note = (text, err) => { const d = document.createElement('div'); d.className = 'note-line'; if (err) d.style.color = 'var(--bad)'; d.textContent = text; return d; };

// The subscription login drops now and then (token expires, "Please run /login"): sign in again in Terminal + Check again.
// For items that arrive as assistant text, only the start is checked (so a "401" mentioned in conversation is not a false alarm)
const AUTH_LOST = /please run \/login|not logged in|oauth token (?:has )?(?:expired|been revoked)|token (?:has been )?revoked|authentication_error|failed to authenticate|invalid (?:api key|bearer token)/i;
const isSignedOut = (text, strict) => {
  const t = String(text || '');
  return t.length < 800 && (strict ? /^\s*(?:not logged in|please run \/login|invalid api key|oauth token|failed to authenticate|(?:api error:\s*)?401\b)/i : AUTH_LOST).test(t);
};
/** Terminal command for an account using this Mac's login; an account with its own login (custom_dir) signs in via the Sign in window */
const loginCmd = (a) => (a.custom_dir || a.auth !== 'subscription' ? null : { claude: 'claude auth login', openai: 'codex login' }[a.provider] || null);
function authHelp(s) {
  const a = acct(s.account_id);
  if (!a || a.auth !== 'subscription' || !['claude', 'openai'].includes(a.provider)) return null;
  const cmd = loginCmd(a);
  const step1 = cmd ? `In Terminal, run <code>${esc(cmd)}</code><button class="btn sm icon ghost" type="button" data-copyid="${esc(cmd)}" aria-label="Copy" data-tip="Copy">${icon('copy', 'sm')}</button>${a.provider === 'claude' ? ' (or open <code>claude</code> and type <code>/login</code>) and sign in in the browser.' : ' and sign in in the browser.'}`
    : 'Press <b>Sign in</b> and follow the steps.';
  return html(`<div class="auth-help"><b>${icon('lock', 'sm')}${esc(a.label)} is signed out</b>
    <p>${PROVIDERS[a.provider].name} sign-ins expire now and then. Sign in again; this session and its history stay as they are.</p>
    <ol><li>${step1}</li><li>Come back and press <b>Check again</b> (also in <b>Settings → Accounts</b>).</li><li>Send your message again.</li></ol>
    <div class="auth-acts">${cmd ? '' : `<button class="btn sm primary" type="button" data-signin="${a.id}">Sign in</button>`}<button class="btn sm${cmd ? ' primary' : ''}" type="button" data-act="acct-recheck" data-acct="${a.id}">${icon('refresh', 'sm')}Check again</button><button class="btn sm ghost" type="button" data-act="acct-settings">Settings → Accounts</button></div></div>`);
}
/** Once below the error note: one box for consecutive text + error, moved below the latest one */
function addAuthHelp(s) {
  const into = addInto || $('#thread'); if (!into) return;
  const n = [...into.children].filter((x) => x.id !== 'typing').slice(-3).find((x) => x.matches('.auth-help')) || authHelp(s);
  if (n) add(n);
}
/**
 * In long chats the first open draws the last 300 events; earlier ones load in chunks via "Show earlier messages": with all 2000+ events on the page
 * scrolling, typing and live events lagged. Events are already loaded (`state.threadEvents`); the button only draws them.
 */
const THREAD_PAGE = 300;
let addInto = null; // if set, add() appends there: the earlier chunk is prepended in one go
function renderSlice(evs, from, to) {
  const tools = new Set();
  for (let i = from; i < to; i++) { renderEvent(evs[i]); if (evs[i].kind === 'tool' && evs[i].id) tools.add(evs[i].id); }
  // Results of tools in this chunk may be in the next (already drawn) chunk
  if (to < evs.length && tools.size) for (let i = to; i < evs.length; i++) if (evs[i].kind === 'tool_result' && tools.has(evs[i].toolUseId)) renderEvent(evs[i]);
}
function showEarlier() {
  const th = $('#thread'); const btn = $('#thread-earlier'); const evs = state.threadEvents;
  if (!th || !btn || !evs) return;
  const to = state.threadFrom; const from = Math.max(0, to - THREAD_PAGE);
  const frag = document.createDocumentFragment();
  addInto = frag;
  try { renderSlice(evs, from, to); } finally { addInto = null; }
  const h = th.scrollHeight;
  btn.after(frag);
  state.threadFrom = from;
  if (!from) btn.remove();
  th.scrollTop += th.scrollHeight - h; // keep the reading position
  rwApply(); chgPaintCards();
}
function add(node) {
  const into = addInto || $('#thread'); if (!into) return;
  if (renderSeq && node.dataset && !node.dataset.seq) node.dataset.seq = renderSeq;
  const t = addInto ? null : $('#typing');
  const before = t && t.parentNode === into ? t : null;
  // Consecutive tool rows collapse into one row ("7 steps · Bash ×4, Read ×2"); text, an approval card or a note starts a new group
  if (node.matches?.('details.tool-d')) {
    const prev = before ? before.previousElementSibling : into.lastElementChild;
    if (prev?.matches('details.tool-g')) { prev.querySelector(':scope > .body').append(node); syncToolGroup(prev); return; }
    if (prev?.matches('details.tool-d')) {
      const g = html(`<details class="tool-d tool-g"><summary>${icon('terminal', 'sm')}<b></b><span class="arg"></span><span class="st"></span></summary><div class="body"></div></details>`);
      if (prev.dataset.seq) g.dataset.seq = prev.dataset.seq;
      prev.replaceWith(g);
      g.querySelector(':scope > .body').append(prev, node);
      syncToolGroup(g);
      return;
    }
  }
  into.insertBefore(node, before);
}
function syncToolGroup(g) {
  const items = [...g.querySelector(':scope > .body').children];
  const counts = new Map(); let errs = 0;
  for (const x of items) {
    const nm = x.querySelector(':scope > summary b').textContent;
    counts.set(nm, (counts.get(nm) || 0) + 1);
    if (x.classList.contains('err')) errs++;
  }
  const last = items.at(-1).querySelector(':scope > summary');
  const busy = last.querySelector('.st').textContent === '…';
  const sum = g.querySelector(':scope > summary');
  sum.querySelector('b').textContent = `${items.length} steps`;
  // While running, the current step; when done, a summary of names
  sum.querySelector('.arg').textContent = busy ? `${last.querySelector('b').textContent}: ${last.querySelector('.arg').textContent}`
    : [...counts].map(([n, c]) => (c > 1 ? `${n} ×${c}` : n)).join(', ');
  sum.querySelector('.st').textContent = errs ? `${errs} error${errs > 1 ? 's' : ''}` : busy ? '…' : '✓';
  g.classList.toggle('err', errs > 0);
  // Open links for produced files are clickable without expanding the group (last 3); if the link has not arrived yet queueFileLinks fills both
  sum.querySelectorAll('.tool-open').forEach((a) => a.remove());
  const seen = new Set();
  const opens = [...g.querySelectorAll(':scope > .body > details > summary .tool-open')].reverse().filter((a) => { const b = base(a.dataset.file); return !seen.has(b) && seen.add(b); }).slice(0, 3).reverse();
  for (const a of opens) {
    const c = html(`<a class="tool-open" data-file="${esc(a.dataset.file)}" target="_blank" rel="noopener" title="Open ${esc(a.dataset.file)}">${icon('globe', 'sm')}${esc(base(a.dataset.file))}</a>`);
    c.hidden = a.hidden;
    if (a.getAttribute('href')) c.href = a.getAttribute('href');
    sum.querySelector('.st').before(c);
  }
}
function scrollThread(force) {
  const th = $('#thread'); if (!th) return;
  if (force || nearBottom(th)) requestAnimationFrame(() => { th.scrollTop = th.scrollHeight; updateJump(); });
}
const nearBottom = (th) => th.scrollHeight - th.scrollTop - th.clientHeight < 200;

// "Latest" button: appears when scrolled up; counts new messages arriving meanwhile
let unseen = 0;
function updateJump() {
  const th = $('#thread'); const btn = $('#jump-btn'); if (!th || !btn) return;
  const far = th.scrollHeight - th.scrollTop - th.clientHeight > 300;
  if (!far) unseen = 0;
  btn.hidden = !far;
  const n = $('#jump-new'); if (n) { n.hidden = !unseen; n.textContent = `${unseen} new`; }
}
function jumpToLatest() {
  const th = $('#thread'); if (!th) return;
  unseen = 0;
  th.scrollTo({ top: th.scrollHeight, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
}
function html(str) { const t = document.createElement('template'); t.innerHTML = str.trim(); return t.content.firstChild; }

let renderSeq = 0; // order of the drawn event: add() writes it to the node
function renderEvent(ev) {
  const s = state.current;
  renderSeq = ev.seq || 0;
  switch (ev.kind) {
    case 'user': {
      const n = html(`<div class="msg-user">${msgUploads(ev)}${esc(ev.text)}</div>`);
      add(n);
      rwDecorate(n, ev);
      if (ev.attachments?.length) loadUploadImages(n);
      break;
    }
    case 'text': {
      const n = html(`<div class="msg-ai">${provMark(s.provider)}<div class="md">${md(ev.text)}</div></div>`);
      add(n);
      outFilesRow(n, mentionedFiles(ev.text, s.mode === 'agent'));
      if (isSignedOut(ev.text, true)) addAuthHelp(s);
      break;
    }
    case 'tool': {
      const files = toolFiles(ev);
      const opens = files.map((f) => `<a class="tool-open" hidden data-file="${esc(f)}" target="_blank" rel="noopener" title="Open ${esc(f)}">${icon('globe', 'sm')}${files.length > 1 ? esc(base(f)) : 'Open'}</a>`).join('');
      const n = html(`<details class="tool-d"><summary>${icon('terminal', 'sm')}<b>${esc(ev.name)}</b><span class="arg">${esc(ev.summary || '')}</span>${opens}<span class="st">…</span></summary><div class="body"><div class="lbl">Input</div><pre>${esc(ev.input || '')}</pre></div></details>`);
      if (ev.id) state.tools.set(ev.id, n);
      add(n);
      if (files.length) queueFileLinks(files);
      break;
    }
    case 'tool_result': {
      const n = state.tools.get(ev.toolUseId);
      if (n) {
        n.querySelector('.st').textContent = ev.isError ? 'error' : '✓';
        if (ev.isError) n.classList.add('err');
        if (ev.text) n.querySelector('.body').append(html('<div class="lbl">Output</div>'), html(`<pre>${esc(ev.text)}</pre>`));
        // Image / PDF / HTML produced by a command (screenshot, report…): a path in the command or its output, once the result arrives (file now exists)
        if (!ev.isError && SHELL_TOOLS.has(n.querySelector('summary b')?.textContent)) {
          // At most 3 (those in the command first): outputs like ls listed dozens of files that did not fit the row
          const files = mentionedFiles(`${n.querySelector('.arg')?.textContent || ''}\n${ev.text || ''}`, s.mode === 'agent').filter((f) => !n.querySelector(`a.tool-open[data-file="${CSS.escape(f)}"]`)).slice(0, 3);
          if (files.length) {
            n.querySelector('.st').insertAdjacentHTML('beforebegin', files.map((f) => `<a class="tool-open" hidden data-file="${esc(f)}" target="_blank" rel="noopener" title="Open ${esc(f)}">${icon('globe', 'sm')}${esc(base(f))}</a>`).join(''));
            queueFileLinks(files);
          }
        }
        const g = n.parentElement?.closest('details.tool-g');
        if (g) syncToolGroup(g);
      }
      break;
    }
    case 'permission': renderPermission(ev); break;
    case 'permission_done': {
      const c = state.perms.get(ev.reqId);
      if (c) { c.classList.add('resolved'); c.querySelectorAll('.actions, .q').forEach((x) => x.remove()); c.querySelector('h3').innerHTML = `${icon('check')}${esc(ev.decision[0].toUpperCase() + ev.decision.slice(1))}`; }
      else add(note(`${ev.toolName || 'Action'}: ${ev.decision}`));
      break;
    }
    case 'result': {
      const bits = [ev.ok === false ? `Finished (${ev.subtype || 'error'})` : '✓ Done'];
      if (ev.durationMs) bits.push(`${Math.round(ev.durationMs / 1000)} s`);
      if (ev.tokens) bits.push(`${ev.tokens.toLocaleString('en-US')} tokens`);
      if (ev.cost && acct(s.account_id)?.auth === 'api') bits.push(`$${ev.cost.toFixed(3)}`);
      add(note(bits.join(' · '), ev.ok === false));
      break;
    }
    case 'status': setStatus(ev.status); break;
    case 'queue': qApply(ev); break;
    case 'mode': { const sel = $('#s-mode'); if (sel) sel.value = ev.mode; break; }
    case 'info': {
      const n = note(ev.text);
      // When moving to a new session the two sessions are linked
      const link = ev.next || ev.from;
      if (link) n.append(' ', html(`<button class="link-btn" type="button" data-go="session" data-session="${esc(link)}">${ev.next ? (s.ver?.next_id === ev.next ? `Open v${s.ver.n + 1}` : 'Open it') : ev.copied ? 'Open the original' : s.ver?.parent_id === ev.from && s.ver.parent_n ? `Open v${s.ver.parent_n}` : 'Open the earlier session'}</button>`));
      add(n);
      break;
    }
    case 'context': showContext(ev.tokens, ev.max); break;
    case 'rewind': case 'rewind_undo': rwEvent(ev); break;
    case 'error': add(note(`Error: ${ev.message}`, true)); if (isSignedOut(ev.message)) addAuthHelp(s); break;
    default: break;
  }
}

// Opening files the session wrote: "Open" on the tool row (server gives a signed, expiring link; session folder only)
const VIEWABLE = /\.(html?|svg|png|jpe?g|gif|webp|avif|pdf|md|markdown|txt|csv|tsv|json|log)$/i;
function toolFiles(ev) {
  if (state.current?.mode !== 'agent') return [];
  const list = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(ev.name) ? [ev.summary]
    : ev.name === 'Edit files' ? String(ev.summary || '').split(', ') : [];
  return [...new Set(list.filter((f) => f && VIEWABLE.test(f)))].slice(0, 6);
}
/**
 * File links (`POST /api/sessions/:id/file-links`, signed and expiring): concurrent requests batched into one, 50 at a time.
 * null for files that cannot be opened (missing, not allowed).
 */
let linkBatch = null;
function fileLink(p) {
  const sid = state.current?.id;
  if (!sid) return Promise.resolve(null);
  if (!linkBatch || linkBatch.sid !== sid) {
    const b = linkBatch = { sid, wait: new Map() };
    setTimeout(async () => {
      if (linkBatch === b) linkBatch = null;
      const paths = [...b.wait.keys()];
      const links = {};
      for (let i = 0; i < paths.length; i += 50) {
        try { Object.assign(links, (await api(`/api/sessions/${b.sid}/file-links`, { method: 'POST', body: { paths: paths.slice(i, i + 50) } })).links); } catch { /* no connection: no link either */ }
      }
      for (const [p, w] of b.wait) w.resolve(links[p]?.url || null);
    }, 150);
  }
  let w = linkBatch.wait.get(p);
  if (!w) { w = {}; w.promise = new Promise((r) => { w.resolve = r; }); linkBatch.wait.set(p, w); }
  return w.promise;
}
function queueFileLinks(files) {
  const sid = state.current?.id;
  for (const f of files) {
    fileLink(f).then((url) => {
      if (!url || state.current?.id !== sid) return;
      document.querySelectorAll(`#thread a.tool-open[data-file="${CSS.escape(f)}"]`).forEach((a) => { a.href = url; a.hidden = false; });
    });
  }
}

// Output files the model says it "saved" (image, PDF, HTML, SVG): models have no tool to send the user files, they write the path.
// Paths in the message that exist on disk become cards below the message (images with a small preview). No instructions are added to the session.
// Path: absolute, ~/… or (in a Code session) relative to the folder; URLs don't count. At most 8 per message.
const OUT_FILE_RE = /(?:^|[\s`'"(\[<=:*])((?:~\/|\/|\.{1,2}\/)?[^\s`'"()<>\[\]=*]+?\.(?:png|jpe?g|gif|webp|avif|svg|pdf|html?))(?=$|[\s`'"),\].:;!?>*])/gim;
const OUT_IMG = /\.(png|jpe?g|gif|webp|avif|svg)$/i;
const SHELL_TOOLS = new Set(['Bash', 'Shell', 'run_shell_command']);
function mentionedFiles(text, agent) {
  const t = String(text || '').replace(/\b[a-z][\w+.-]*:\/\/[^\s)>\]`'"]+/gi, ' ');
  const out = new Set();
  for (const m of t.matchAll(OUT_FILE_RE)) {
    const p = m[1].replace(/^\.\/(?=.)/, '');
    if (!agent && !/^(~\/|\/)/.test(p)) continue;
    out.add(p);
    if (out.size >= 8) break;
  }
  return [...out];
}
function outFilesRow(node, files) {
  if (!files.length) return;
  const sid = state.current?.id;
  Promise.all(files.map((f) => fileLink(f).then((url) => url && { f, url }))).then((list) => {
    list = list.filter(Boolean);
    if (!list.length || state.current?.id !== sid || !node.isConnected) return;
    node.append(html(`<div class="upl-msg out-files">${list.map(({ f, url }) => (OUT_IMG.test(f)
      ? `<a class="upl-thumb" href="${esc(url)}" target="_blank" rel="noopener" data-outimg="${esc(base(f))}" title="${esc(f)}"><img src="${esc(url)}" alt="${esc(base(f))}" loading="lazy"></a>`
      : `<a class="upl-file" href="${esc(url)}" target="_blank" rel="noopener" title="${esc(f)}">${icon('file', 'sm')}<span>${esc(base(f))}</span></a>`)).join('')}</div>`));
    node.querySelectorAll('.out-files img').forEach((img) => img.addEventListener('load', () => scrollThread(), { once: true }));
    scrollThread();
  });
}
document.addEventListener('click', (e) => {
  const a = e.target.closest('a[data-outimg]');
  if (!a) return;
  e.preventDefault(); e.stopImmediatePropagation(); // so the home-screen app's link catcher doesn't open it a second time
  openViewer(a.href, a.dataset.outimg, true);
}, true);

function renderPermission(ev) {
  if (state.perms.has(ev.reqId)) return;
  const s = state.current;
  let body;
  if (ev.toolName === 'AskUserQuestion' && Array.isArray(ev.questions)) {
    body = `<h3>${icon('hand')}${esc(PROVIDERS[s.provider].name)} is asking</h3>${ev.detail ? `<pre>${esc(ev.detail)}</pre>` : ''}${ev.questions.map((q, qi) => `<div class="q" data-qi="${qi}"><b>${esc(q.question)}</b>${q.options.map((o) => `<button class="btn q-opt" type="button" data-opt="${esc(o.label)}"><span>${esc(o.label)}</span>${o.description ? `<small class="muted">${esc(o.description)}</small>` : ''}</button>`).join('')}${ev.noOther ? '' : '<input class="input" placeholder="Other answer" data-other>'}</div>`).join('')}
      <div class="actions"><button class="btn primary" type="button" data-qsend>Answer</button><button class="btn" type="button" data-pdeny>Skip</button></div>`;
  } else {
    let shown = ev.input || '';
    try { const o = JSON.parse(ev.input); shown = ev.showFullInput ? JSON.stringify(o, null, 2) : o.command || JSON.stringify(o, null, 2); } catch { /* plain text */ }
    body = `<h3>${icon('hand')}${esc(ev.title || `${PROVIDERS[s.provider].name} wants to use ${ev.toolName}`)}</h3>
      ${ev.description ? `<div class="rule">${esc(ev.description)}</div>` : ''}
      <pre>${esc(shown)}</pre>
      ${ev.reason ? `<div class="rule">${icon('shield', 'sm')}${esc(ev.reason)}</div>` : ''}
      <div class="actions">
        <button class="btn primary" type="button" data-pallow>${icon('check', 'sm')}Approve</button>
        ${ev.allowAlways === false ? '' : `<button class="btn" type="button" data-palways>Always ${esc(ev.toolName)} in this session</button>`}
        <button class="btn danger" type="button" data-pdeny>Deny</button>
      </div>`;
  }
  const card = html(`<div class="approval-card" data-req="${esc(ev.reqId)}">${body}</div>`);
  state.perms.set(ev.reqId, card);
  add(card);
  scrollThread(true);
  if (document.hidden && 'Notification' in window && Notification.permission === 'granted') new Notification('AI Office: approval needed', { body: ev.title || ev.toolName });
}

/** Context size in the header: tokens sent with each message ("Context 145k"); warning color past the new-session suggestion threshold (`heavyAt`) */
function showContext(tokens, max) {
  const el = $('#s-ctx'); if (!el || !tokens) return;
  const k = tokens >= 1000 ? `${Math.round(tokens / 1000)}k` : String(tokens);
  el.hidden = false;
  el.textContent = `Context ${k}`;
  el.title = `About ${tokens.toLocaleString('en-US')} tokens go with every message${max ? ` (window: ${max.toLocaleString('en-US')})` : ''}. Compact to make it smaller.`;
  el.classList.toggle('warn', tokens >= heavyAt(max));
  syncHeavy(tokens, max);
}

/**
 * Suggest moving to a new session when it grows (strip above the message box). Threshold: 400k or 70% of the window, whichever comes first
 * (400k in a 1M window, 140k in a 200k window). It was 200k; most 1M-window sessions passed that, so it always showed (400k, no setting). Each message resends the whole context, so past this point every turn is expensive and slow.
 * "Not now" silences it for that session until it grows another 150k (on this device, `aio-heavy`). No model is called on its own.
 */
const HEAVY_AT = 400000;
const HEAVY_SNOOZE = 150000;
const heavyAt = (max) => Math.min(HEAVY_AT, max ? Math.round(max * 0.7) : HEAVY_AT);
const heavySnoozed = () => { try { return JSON.parse(store.get('aio-heavy') || '{}'); } catch { return {}; } };
function syncHeavy(tokens, max) {
  const s = state.current; const bar = $('#heavy-bar'); if (!s || !bar) return;
  s.ctx_tokens = tokens; s.ctx_max = max || s.ctx_max;
  const snooze = heavySnoozed()[s.id];
  const show = tokens >= heavyAt(max) && !(snooze && tokens < snooze + HEAVY_SNOOZE);
  bar.hidden = !show;
  if (!show) return;
  const k = `${Math.round(tokens / 1000)}k`;
  const canCompact = s.provider === 'claude' && s.provider_sid;
  bar.innerHTML = `<span class="hb-text"><b>This session has grown.</b> Every message sends about ${k} tokens, so replies get slower and use your limits faster. A new version with a handover note works better.</span>
    <span class="hb-acts"><button class="btn sm primary" type="button" data-act="takeover">${icon('transfer', 'sm')}New version</button>${canCompact ? `<button class="btn sm" type="button" data-act="compact">${icon('layers', 'sm')}Compact</button>` : ''}<button class="btn sm ghost" type="button" data-act="heavy-later">Not now</button></span>`;
}
function heavyLater() {
  const s = state.current; if (!s) return;
  const m = heavySnoozed(); m[s.id] = s.ctx_tokens || 0;
  // Don't let old entries pile up: last 100 sessions
  const keep = Object.fromEntries(Object.entries(m).slice(-100));
  store.set('aio-heavy', JSON.stringify(keep));
  $('#heavy-bar').hidden = true;
}
/** Message box of the session being moved: on the session page its own; when moving from the War Room window, the one inside the window's frame */
const composerEl = () => $('#composer-text') || (transfer.pop ? $('.wr-frame')?.contentDocument?.getElementById('composer-text') : null);
/** On handoff, unsent text in the message box moves to the new session's message box; left in the old session it seemed lost */
function carryDraft(fromId, toId) {
  const ta = composerEl();
  const text = ta?.value || state.drafts.get(fromId) || '';
  if (!text.trim()) return;
  setDraft(toId, text); setDraft(fromId, '');
  if (ta) ta.value = '';
}
const draftNote = () => (composerEl()?.value.trim() ? '<p class="muted" style="margin:0">The message you were writing moves to the new session’s message box.</p>' : '');
// Organize: Claude suggests projects for sessions without one; the user edits, it is applied on approval and reverted with Undo.
// Only AI Office's project labels change; folders and sessions are not touched (consistent with the shell principle).
const orgBtn = (n) => (n ? `<button class="btn sm org-btn" type="button" data-act="organize" title="Group sessions into projects, by folder or with Claude; nothing changes until you apply">${icon('spark', 'sm')}Organize ${n} unfiled ${n === 1 ? 'session' : 'sessions'}</button>` : '');
/**
 * Organize window: two tabs.
 * By folder: no model; folders where unfiled sessions were opened, each a project candidate (the folder becomes the project's folder).
 * With Claude: suggestion from one model call; the new project's folder is guessed from where the sessions were opened and comes preselected.
 * In both, nothing changes until approved; Undo after Apply.
 */
let orgFlow = { tab: 'folder', phase: 'intro', data: null, error: '', folders: null, allF: false, then: null };
function openOrganize(tab) {
  orgFlow = { tab: tab || store.get('aio-org-tab') || 'folder', phase: 'intro', data: null, error: '', folders: null, allF: false, then: orgFlow.then };
  sheetOrganize();
  if (orgFlow.tab === 'folder') loadOrgFolders();
}
async function loadOrgFolders() {
  try { orgFlow.folders = await api('/api/organize/folders'); } catch (e) { orgFlow.error = e.message; }
  if ($('#org-sheet')) sheetOrganize();
}
function sheetOrganize() {
  const ss = (state.data?.sessions || []).filter((s) => !s.archived && !s.project_id);
  const acc = (state.data?.accounts || []).filter((a) => a.enabled && a.provider === 'claude');
  const who = acc.find((a) => a.is_default) || acc.find((a) => a.auth === 'subscription') || acc[0];
  const head = `<div id="org-sheet">${sheetHead('Organize sessions into projects', `${ss.length} ${ss.length === 1 ? 'session is' : 'sessions are'} not in a project`)}</div>`;
  const tabs = `<div class="org-tabs" role="tablist"><button type="button" role="tab" class="${orgFlow.tab === 'folder' ? 'on' : ''}" data-orgtab="folder">${icon('folder', 'sm')}By folder</button><button type="button" role="tab" class="${orgFlow.tab === 'claude' ? 'on' : ''}" data-orgtab="claude">${icon('spark', 'sm')}With Claude</button></div>`;
  const safe = '<p class="org-safe">Nothing changes until you apply. Projects are labels inside AI Office: your files, folders and sessions are not moved or edited. You can undo right after.</p>';
  if (orgFlow.tab === 'folder') {
    const f = orgFlow.folders;
    if (!f) { openSheet(`${head}<div class="sheet-body">${tabs}${orgFlow.error ? `<p class="org-err">${esc(orgFlow.error)}</p>` : '<div class="org-wait"><span class="spinner"></span></div>'}</div><div class="sheet-foot"><button class="btn ghost" type="button" data-close>Cancel</button></div>`, { wide: true }); return; }
    const list = orgFlow.allF ? f.folders : f.folders.filter((x, i) => x.suggested || i < 8);
    const row = (x) => { const i = f.folders.indexOf(x); return `<label class="org-frow"><input type="checkbox" data-orgf="${i}" ${x.suggested ? 'checked' : ''}>
      <span class="org-fmain"><input class="org-fname" data-orgfname="${i}" value="${esc(x.name)}" maxlength="60" aria-label="Project name"><small>${esc(home(x.path))}${x.git ? ' · git' : ''}${x.exists ? '' : ' · folder is gone'}${x.name_taken ? ' · joins the project with this name' : ''}${x.parent ? ' · holds other folders listed here' : ''}</small></span>
      <span class="org-fk">${x.count} ${x.count === 1 ? 'session' : 'sessions'}<small>${esc(ago(x.last))}</small></span></label>`; };
    const body = f.folders.length ? `<p class="muted" style="margin:0">Pick folders to make projects. Each project keeps its folder: new sessions start there, and sessions opened there from any app land in it.</p>
      <div class="org-flist">${list.map(row).join('')}</div>
      ${f.folders.length > list.length ? `<button class="linkish org-fall" type="button" data-orgfall>Show all ${f.folders.length} folders</button>` : ''}
      ${f.loose ? `<p class="hint" style="margin:0">${f.loose} ${f.loose === 1 ? 'session ran' : 'sessions ran'} in your user folder (~), a temporary folder or as a chat. They can't be grouped by folder; <button class="linkish" type="button" data-orgtab="claude">With Claude</button> can sort them.</p>` : ''}`
      : `<p class="muted" style="margin:0">None of these sessions ran in a project folder (they are in ~, a temporary folder or chats). <button class="linkish" type="button" data-orgtab="claude">With Claude</button> can group them by what they are about.</p>`;
    openSheet(`${head}<div class="sheet-body org-body">${tabs}${body}${safe}</div>
      <div class="sheet-foot"><span class="spacer"></span><button class="btn ghost" type="button" data-close>Cancel</button><button class="btn primary" type="button" data-act="org-fapply" ${f.folders.length ? '' : 'disabled'}>${icon('check', 'sm')}Make projects</button></div>`, { wide: true });
    return;
  }
  if (orgFlow.phase === 'loading') {
    openSheet(`${head}<div class="sheet-body">${tabs}<div class="org-wait"><span class="spinner"></span><p>Claude is reading titles and first messages…<br><span class="dim">This takes up to a minute.</span></p></div></div>
      <div class="sheet-foot"><button class="btn ghost" type="button" data-close>Close</button></div>`, { wide: true });
    return;
  }
  if (orgFlow.phase !== 'review') {
    openSheet(`${head}<div class="sheet-body">${tabs}
      <p style="margin:0">Claude reads the title, folder, first message and last reply of each unfiled session, then suggests projects: existing ones where a session fits, new ones for the rest. Each new project gets the folder its sessions ran in.</p>
      ${safe}
      <p class="hint" style="margin:0">One call to Claude Sonnet${who ? ` on ${esc(who.label)}${who.auth === 'api' ? ' (API, usually a few cents)' : ' (your subscription)'}` : ''}. Nothing runs in the background.</p>
      ${orgFlow.error ? `<p class="org-err">${esc(orgFlow.error)}</p>` : ''}
    </div>
    <div class="sheet-foot"><span class="spacer"></span><button class="btn ghost" type="button" data-close>Cancel</button><button class="btn primary" type="button" data-act="org-suggest" ${who ? '' : 'disabled'}>${icon('spark', 'sm')}Suggest projects</button></div>`, { wide: true });
    return;
  }
  const d = orgFlow.data, wd = workDir();
  const row = (s, gi) => `<label class="org-row"><input type="checkbox" ${gi == null ? '' : 'checked'} data-orgsid="${s.id}" data-gi="${gi ?? ''}">${provMark(s.provider)}<span>${esc(s.title)}</span></label>`;
  // Folder row: if guessed, preselected with a reason; otherwise states clearly where new sessions will open (home folder/<name>); Change in both
  const fold = (g, gi) => g.existing ? '' : g.folder
    ? `<div class="org-folder"><input type="checkbox" data-orgfolder="${gi}" checked aria-label="Use this folder">${icon('folder', 'sm')}<b id="orgfold-t-${gi}">${esc(g.folder)}</b><small>${g.folder_why ? (g.folder_why.n === g.folder_why.total ? `all ${g.folder_why.total} sessions ran here` : `${g.folder_why.n} of ${g.folder_why.total} sessions ran here`) : 'Claude’s guess'}</small><span class="spacer"></span><button class="btn sm ghost" type="button" data-browse="orgfold-${gi}">Change</button><input type="hidden" id="orgfold-${gi}" value="${esc(g.folder)}"></div>`
    : `<div class="org-folder new"><input type="checkbox" data-orgfolder="${gi}" hidden>${icon('folder', 'sm')}<b id="orgfold-t-${gi}">${wd ? esc(`${home(wd)}/${slug(g.name)}`) : 'No folder yet'}</b><small>${wd ? 'a new folder in your home folder, made with the first session' : 'its sessions ran in different places'}</small><span class="spacer"></span><button class="btn sm ghost" type="button" data-browse="orgfold-${gi}">${wd ? 'Change' : 'Choose…'}</button><input type="hidden" id="orgfold-${gi}" value=""></div>`;
  openSheet(`${head}<div class="sheet-body org-body">${tabs}
    ${d.groups.length ? d.groups.map((g, gi) => `<section class="org-group">
      <div class="org-ghead">${g.existing ? `<b>${esc(g.name)}</b><span class="org-tag">existing project</span>` : `<input class="input org-name" data-orgname="${gi}" value="${esc(g.name)}" maxlength="60" aria-label="Project name"><span class="org-tag new">new</span>`}</div>
      ${fold(g, gi)}
      <div class="org-list">${g.sessions.map((s) => row(s, gi)).join('')}</div>
    </section>`).join('') : '<p class="muted">Claude found no clear groups for these sessions.</p>'}
    ${d.leave.length ? `<details class="org-leave"><summary>Left unfiled (${d.leave.length})</summary><div class="org-list">${d.leave.map((s) => row(s, null)).join('')}</div></details>` : ''}
    ${d.cost && d.auth === 'api' ? `<p class="hint" style="margin:0">This suggestion cost $${d.cost.toFixed(3)}.</p>` : ''}
  </div>
  <div class="sheet-foot"><button class="btn ghost" type="button" data-act="org-again">Suggest again</button><span class="spacer"></span><button class="btn ghost" type="button" data-close>Cancel</button><button class="btn primary" type="button" data-act="org-apply">${icon('check', 'sm')}Apply</button></div>`, { wide: true });
}
async function organizeSuggest() {
  orgFlow = { ...orgFlow, tab: 'claude', phase: 'loading', data: null, error: '' };
  sheetOrganize();
  try { orgFlow = { ...orgFlow, phase: 'review', data: await api('/api/organize/suggest', { method: 'POST' }), error: '' }; }
  catch (er) { orgFlow = { ...orgFlow, phase: 'intro', data: null, error: er.message }; }
  if ($('#org-sheet')) sheetOrganize();
}
async function organizeApply() {
  const d = orgFlow.data;
  const groups = d.groups.map((g, gi) => {
    const picked = $(`#orgfold-${gi}`)?.value.trim(), on = $(`[data-orgfolder="${gi}"]`);
    // Folder: the one selected in the list (or chosen with Change); otherwise none (new sessions open in home folder/<name>)
    const folder = g.existing ? null : picked && (on?.checked || on?.hidden) ? picked : null;
    return { existing: g.existing, name: g.existing ? g.name : ($(`[data-orgname="${gi}"]`)?.value.trim() || g.name), folder,
      session_ids: [...document.querySelectorAll(`[data-orgsid][data-gi="${gi}"]`)].filter((c) => c.checked).map((c) => c.dataset.orgsid) };
  }).filter((g) => g.session_ids.length);
  await orgApplyGroups(groups);
}
async function organizeFolderApply() {
  const f = orgFlow.folders;
  const groups = [...document.querySelectorAll('[data-orgf]')].filter((c) => c.checked).map((c) => {
    const x = f.folders[Number(c.dataset.orgf)];
    return { name: $(`[data-orgfname="${c.dataset.orgf}"]`)?.value.trim() || x.name, folder: x.path, session_ids: x.session_ids };
  });
  await orgApplyGroups(groups);
}
async function orgApplyGroups(groups) {
  if (!groups.length) { toast('Nothing ticked to apply', false); return; }
  try {
    const r = await api('/api/organize/apply', { method: 'POST', body: { groups } });
    closeSheet(); await refresh();
    toast(`Filed ${r.moved} ${r.moved === 1 ? 'session' : 'sessions'}${r.created ? ` into ${r.created} new ${r.created === 1 ? 'project' : 'projects'}` : ''}`, true, { label: 'Undo', fn: async () => {
      try { const u = await api('/api/organize/undo', { method: 'POST', body: { undo: r.undo } }); await refresh(); toast(`Undone: ${u.restored} ${u.restored === 1 ? 'session is' : 'sessions are'} unfiled again`); }
      catch (e) { toast(e.message, false); }
    } });
  } catch (er) { toast(er.message, false); }
}

function setStatus(st) {
  const pill = $('#s-status'); if (pill) pill.innerHTML = statusPill(st);
  const busy = st === 'running' || st === 'waiting';
  const stop = $('#stop-btn'); if (stop) stop.hidden = !busy;
  let t = $('#typing');
  if (st === 'running') {
    if (!t) { t = html('<div class="typing" id="typing"><i></i><i></i><i></i> working…</div>'); $('#thread')?.append(t); }
    scrollThread();
  } else if (t) t.remove();
  if (state.current) state.current.live = busy || st === 'idle' ? st : null;
  qSyncBusy(busy);
}

function stopStream() { state.stream?.abort(); state.stream = null; }
function onStreamEvent(id, ev) {
  if (ev.seq && ev.kind !== 'permission') { if (ev.seq <= state.lastSeq) return; state.lastSeq = ev.seq; }
  const th = $('#thread');
  const wasNear = th ? nearBottom(th) : true;
  renderEvent(ev);
  if ((ev.kind === 'text' || ev.kind === 'result' || ev.kind === 'permission') && !document.hidden) markSeen(id); // a background tab should not mark it as "seen"
  if (!wasNear && ['text', 'tool', 'permission', 'result', 'error'].includes(ev.kind)) unseen++;
  scrollThread(ev.kind === 'user');
  updateJump();
  chgOnEvent(ev);
  pvOnEvent(ev);
}
async function startStream(id, after) {
  stopStream();
  // Pane: does not open its own connection (browser connection limit); registers with the 4-up page, events come from it
  if (EMBED) {
    state.lastSeq = after;
    state.stream = { abort() {} };
    parent.postMessage({ type: 'pane-stream', id, after }, location.origin);
    return;
  }
  const ctrl = new AbortController();
  state.stream = ctrl;
  state.lastSeq = after;
  let delay = 1000;
  try {
    while (!ctrl.signal.aborted && state.sessionId === id && state.route === 'session') {
      try {
        await sse(`/api/sessions/${id}/stream?after=${state.lastSeq}`, (ev) => onStreamEvent(id, ev), ctrl.signal);
        delay = 1000;
      } catch (e) {
        if (ctrl.signal.aborted) return;
        if (e.status === 404) { setStatus('closed'); return; }
        if (e.stalled) delay = 0; // dead connection: reconnect without waiting
      }
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(Math.max(delay, 500) * 2, 15000);
    }
  } finally {
    // If the stream ended (session closed: 30 min idle, restart) leave no trace: the next message reconnects via `!state.stream`.
    // Previously state.stream stayed set on 404; the new turn's approvals and replies did not arrive until the page was reloaded.
    if (state.stream === ctrl) state.stream = null;
  }
}
// When the tab / phone app comes to the foreground the open session's stream is renewed (a connection dropped in the background shouldn't wait 60 s); missed events come from lastSeq
document.addEventListener('visibilitychange', () => {
  if (document.hidden || EMBED || !state.stream || state.route !== 'session' || !state.sessionId) return;
  startStream(state.sessionId, state.lastSeq);
});

// ---------- Attachments (image, PDF) ----------
// Attachments in the message box: paperclip, paste (screenshot) and drag-and-drop. Files upload as soon as they are added (POST /api/uploads),
// only their ids go with the message. Key: session id, or 'new' for the new-session window.
// Large images are downscaled in the browser (long edge 2000px): models downscale anyway, and phone photos shouldn't exceed the limit.
const UPL_MAX = 20 * 1024 * 1024, UPL_FILES = 10, UPL_EDGE = 2000, UPL_IMG_BYTES = 3.5 * 1024 * 1024;
const UPL_OK = /^(image\/(png|jpeg|gif|webp)|application\/pdf)$/;
const UPL_ACCEPT = 'image/*,application/pdf';
const uploads = new Map(); // key -> [{ lid, name, mime, size, id?, err?, busy?, url?, job? }]
let uplSeq = 0;
const kb = (n) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const uplKeyOf = (el) => (el?.closest('#new-form, #home-new') ? 'new' : el?.closest('#composer') ? state.current?.id : null);

/** Paperclip button and hidden file input in the message box */
const uplButton = (key, cls = 'tool-pill') => `<button class="${cls} upl-btn" type="button" data-upl="${esc(key)}" title="Attach images or PDFs (or paste / drop them here)" aria-label="Attach files">${icon('clip', 'sm')}</button><input type="file" hidden multiple accept="${UPL_ACCEPT}" data-uplinput="${esc(key)}">`;
const uplList = (key) => `<div class="upl-list" data-upllist="${esc(key)}" ${uploads.get(key)?.length ? '' : 'hidden'}>${uplChips(key)}</div>`;
function uplChips(key) {
  return (uploads.get(key) || []).map((u) => `<span class="upl-chip ${u.busy ? 'busy' : ''} ${u.err ? 'err' : ''}" title="${esc(u.err || `${u.name} · ${kb(u.size)}`)}">
    ${u.url ? `<img src="${esc(u.url)}" alt="">` : `<span class="upl-ic">${icon('file', 'sm')}</span>`}<span class="upl-name">${esc(u.err || u.name)}</span>
    <button type="button" data-uplrm="${esc(key)}:${u.lid}" aria-label="Remove ${esc(u.name)}">${icon('x', 'sm')}</button></span>`).join('');
}
function paintUploads(key) {
  for (const el of document.querySelectorAll(`[data-upllist="${CSS.escape(key)}"]`)) { el.innerHTML = uplChips(key); el.hidden = !uploads.get(key)?.length; }
}

/** Downscale large images; convert other formats the browser can open (HEIC from iPhone) to JPEG. GIF as is (animation). */
async function shrinkImage(file) {
  const plain = /^image\/(png|jpeg|webp)$/.test(file.type);
  if (file.type === 'image/gif') return { blob: file, name: file.name };
  let bmp; try { bmp = await createImageBitmap(file); } catch { return { blob: file, name: file.name }; }
  const scale = Math.min(1, UPL_EDGE / Math.max(bmp.width, bmp.height));
  if (plain && scale === 1 && file.size <= UPL_IMG_BYTES) { bmp.close?.(); return { blob: file, name: file.name }; }
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * scale); c.height = Math.round(bmp.height * scale);
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height); bmp.close?.();
  const to = (type, q) => new Promise((r) => c.toBlob(r, type, q));
  let blob = file.type === 'image/png' ? await to('image/png') : null; // keep screenshots as PNG (sharp text)
  if (!blob || blob.size > UPL_IMG_BYTES) blob = await to('image/jpeg', 0.85);
  if (!blob) return { blob: file, name: file.name };
  const ext = blob.type === 'image/png' ? '.png' : '.jpg';
  return { blob, name: `${(file.name || 'image').replace(/\.[^.]+$/, '')}${ext}` };
}

async function uploadBlob(blob, name) {
  const res = await fetch('/api/uploads', { method: 'POST', body: blob, headers: { Authorization: `Bearer ${state.token}`, 'Content-Type': blob.type || 'application/octet-stream', 'X-File-Name': encodeURIComponent(name || 'file') } });
  if (res.status === 401) { logout(); throw new Error('Unauthorized'); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || (res.status === 413 ? 'File is too large' : `Upload failed (HTTP ${res.status})`));
  return data;
}

async function addUploads(key, files) {
  if (!key) return;
  const list = uploads.get(key) || [];
  uploads.set(key, list);
  for (const file of files) {
    if (list.length >= UPL_FILES) { toast(`Up to ${UPL_FILES} files per message`, false); break; }
    const isImg = file.type.startsWith('image/');
    if (!isImg && file.type !== 'application/pdf') { toast(`${file.name}: only images and PDF files can be attached`, false); continue; }
    if (!isImg && file.size > UPL_MAX) { toast(`${file.name}: PDFs can be up to ${UPL_MAX / 1024 / 1024} MB`, false); continue; }
    const u = { lid: ++uplSeq, name: file.name || (isImg ? 'image.png' : 'file.pdf'), mime: file.type, size: file.size, busy: true };
    list.push(u);
    u.job = (async () => {
      try {
        const { blob, name } = isImg ? await shrinkImage(file) : { blob: file, name: u.name };
        if (isImg && !UPL_OK.test(blob.type)) throw new Error(`${u.name}: this image format cannot be read`);
        if (blob.size > UPL_MAX) throw new Error(`${u.name} is larger than ${UPL_MAX / 1024 / 1024} MB`);
        if (isImg) u.url = URL.createObjectURL(blob);
        paintUploads(key);
        const r = await uploadBlob(blob, name);
        Object.assign(u, { id: r.id, name: r.name, mime: r.mime, size: r.size });
        if (!list.includes(u)) api(`/api/uploads/${r.id}`, { method: 'DELETE' }).catch(() => {}); // removed while uploading
      } catch (e) { u.err = e.message; }
      finally { u.busy = false; paintUploads(key); }
    })();
  }
  paintUploads(key);
}
function removeUpload(key, lid) {
  const list = uploads.get(key) || [];
  const i = list.findIndex((u) => u.lid === Number(lid));
  if (i === -1) return;
  const [u] = list.splice(i, 1);
  if (u.url) URL.revokeObjectURL(u.url);
  if (u.id) api(`/api/uploads/${u.id}`, { method: 'DELETE' }).catch(() => {});
  paintUploads(key);
}
/** On send: wait for uploads to finish; don't send if a file failed */
async function readyUploads(key) {
  const list = uploads.get(key) || [];
  await Promise.all(list.map((u) => u.job));
  const bad = list.find((u) => u.err);
  if (bad) throw new Error(`${bad.err}. Remove it to send.`);
  return list.map((u) => u.id);
}
function clearUploads(key) {
  for (const u of uploads.get(key) || []) if (u.url) URL.revokeObjectURL(u.url);
  uploads.delete(key); paintUploads(key);
}

// Sent attachments: the sign-in key goes in a header, so not <img src> but fetch + blob URL (once)
const uplBlobs = new Map(); // id -> Promise<blob: URL>
function uploadUrl(id) {
  if (!uplBlobs.has(id)) {
    uplBlobs.set(id, fetch(`/api/uploads/${encodeURIComponent(id)}`, { headers: { Authorization: `Bearer ${state.token}` } })
      .then((r) => { if (!r.ok) throw new Error(r.status === 404 ? 'File no longer available' : `HTTP ${r.status}`); return r.blob(); })
      .then((b) => URL.createObjectURL(b))
      .catch((e) => { uplBlobs.delete(id); throw e; }));
  }
  return uplBlobs.get(id);
}
const msgUploads = (ev) => (ev.attachments?.length ? `<div class="upl-msg">${ev.attachments.map((a) => (a.mime?.startsWith('image/')
  ? `<button type="button" class="upl-thumb" data-uplopen="${esc(a.id)}" data-name="${esc(a.name)}" data-mime="${esc(a.mime)}" title="${esc(a.name)}"><img data-uplimg="${esc(a.id)}" alt="${esc(a.name)}"></button>`
  : `<button type="button" class="upl-file" data-uplopen="${esc(a.id)}" data-name="${esc(a.name)}" data-mime="${esc(a.mime)}" title="Open ${esc(a.name)}">${icon('file', 'sm')}<span>${esc(a.name)}</span><small>${kb(a.size || 0)}</small></button>`)).join('')}</div>` : '');
function loadUploadImages(root) {
  for (const img of root.querySelectorAll?.('img[data-uplimg]') || []) {
    uploadUrl(img.dataset.uplimg).then((u) => { img.src = u; }).catch(() => img.closest('.upl-thumb')?.classList.add('gone'));
  }
}

document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-upl], [data-uplrm], [data-uplopen]');
  if (!b) return;
  if (b.dataset.upl != null) { b.parentElement.querySelector(`[data-uplinput="${CSS.escape(b.dataset.upl)}"]`)?.click(); return; }
  if (b.dataset.uplrm) { const [key, lid] = b.dataset.uplrm.split(':'); removeUpload(key, lid); return; }
  try { openViewer(await uploadUrl(b.dataset.uplopen), b.dataset.name, b.dataset.mime?.startsWith('image/')); }
  catch (err) { toast(err.message, false); }
});
document.addEventListener('change', (e) => {
  const t = e.target;
  if (!t.matches?.('[data-uplinput]')) return;
  addUploads(t.dataset.uplinput, [...t.files]);
  t.value = '';
});
document.addEventListener('paste', (e) => {
  const key = ['composer-text', 'new-text', 'hn-text'].includes(e.target.id) && uplKeyOf(e.target);
  const files = [...(e.clipboardData?.files || [])];
  if (!key || !files.length) return;
  e.preventDefault();
  addUploads(key, files);
});
// Drag-and-drop: onto the message box or the new-session window
const uplDropTarget = (e) => (e.dataTransfer?.types?.includes('Files') ? e.target.closest?.('#composer, #new-form, #home-new') : null);
document.addEventListener('dragover', (e) => { const f = uplDropTarget(e); if (!f) return; e.preventDefault(); f.classList.add('upl-drop'); });
document.addEventListener('dragleave', (e) => { const f = uplDropTarget(e); if (f && !f.contains(e.relatedTarget)) f.classList.remove('upl-drop'); });
document.addEventListener('drop', (e) => {
  const f = uplDropTarget(e); if (!f) return;
  e.preventDefault(); f.classList.remove('upl-drop');
  addUploads(uplKeyOf(f), [...e.dataTransfer.files]);
});

async function sendMessage({ now = false } = {}) {
  if (qBusy()) return qSubmit(now); // agent is running: queue it (⌘Enter: stop and send now)
  const ta = $('#composer-text');
  const text = ta?.value.trim();
  const key = state.current?.id;
  if (!state.current || (!text && !uploads.get(key)?.length)) return;
  $('#send-btn').disabled = true;
  try {
    const attachments = await readyUploads(key);
    const r = await api(`/api/sessions/${state.current.id}/messages`, { method: 'POST', body: { text, attachments } });
    ta.value = ''; ta.style.height = '';
    clearUploads(key);
    setDraft(state.current.id, '');
    if (!state.stream) startStream(state.current.id, r.seq - 1);
    if (EMBED) parent.postMessage({ type: 'pane-sent' }, location.origin);
    askNotify();
  } catch (e) { add(note(`Could not send: ${e.message}`, true)); }
  finally { $('#send-btn').disabled = false; }
}

// ---------- Settings (model accounts, hosts, devices, folders) ----------
// ---------- Add-ons: a person's or company's own pages (server: server/addons.js) ----------
// Code does not live in AI Office: it is in a git repo or a folder on this Mac. Add a source in Settings → Add-ons, then turn the add-on on.
// An enabled add-on's page (page.js) is fetched with the sign-in key and loaded as a module; window.AIO holds the tools the add-on may use.
const addonList = () => state.data?.addons?.addons || [];
const addonSources = () => state.data?.addons?.sources || [];
const addonMeta = (id) => addonList().find((a) => a.id === id);
const addonOn = (id) => addonMeta(id)?.on === true;
const isAddon = (route) => !!addonMeta(route)?.page;
// An add-on's icon is SVG from its addon.json. It is drawn as a CSS mask (an image), never put into the page as markup,
// so whatever it contains can't run here; the mask takes the text colour like the built-in icons.
const addonIconUrl = (svg) => `url("data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#000" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${svg}</svg>`)}")`;
const addonIcon = (a, cls = '') => (a?.icon ? `<span class="svg addon-mask ${cls}" style="--m:${esc(addonIconUrl(a.icon))}" aria-hidden="true"></span>` : icon('puzzle', cls));
// In the menu: pinned enabled add-ons (stored on this device under a stable key, so pins survive upgrades). Unpinned ones open via Open on the Add-ons page.
const addonPins = () => { try { const v = JSON.parse(store.get('aio-addon-pins') || '[]'); return Array.isArray(v) ? v : []; } catch { return []; } };
const addonInMenu = (id) => addonOn(id) && !!addonMeta(id)?.page && addonPins().includes(id);
const addonMods = {}; // id → { mod, failed }
const addonBadge = (id) => { try { return Number(addonMods[id]?.mod?.badge?.()) || 0; } catch { return 0; } };
/** Load an enabled add-on's page (once; after an update the new version loads on page reload) */
async function loadAddonClient(id) {
  if (addonMods[id]) return addonMods[id];
  const slot = (addonMods[id] = { mod: null, failed: null, loading: true });
  try {
    const r = await api(`/api/addons/${id}/client`);
    if (r.style) { const st = document.createElement('style'); st.dataset.addon = id; st.textContent = r.style; document.head.append(st); }
    if (r.page) {
      const url = URL.createObjectURL(new Blob([r.page], { type: 'text/javascript' }));
      try { slot.mod = (await import(url)).default || {}; } finally { URL.revokeObjectURL(url); }
    } else slot.mod = {};
  } catch (e) { slot.failed = e.message; console.error(`add-on ${id}:`, e); }
  slot.loading = false;
  return slot;
}
/** At startup and when the list changes: pages of enabled add-ons (for badges and live events) */
function loadAddonClients() {
  for (const a of addonList()) if (a.on && a.page && !addonMods[a.id]) loadAddonClient(a.id).then(() => { if (state.route === a.id) render(); else renderNav(); });
}
function viewAddon(id) {
  const a = addonMeta(id), slot = addonMods[id];
  if (!a?.on) return viewAddonOff(a);
  if (!slot || slot.loading) { if (!slot) loadAddonClient(id).then(() => { if (state.route === id) render(); }); return '<div class="page"><div class="loading">Loading…</div></div>'; }
  if (slot.failed || typeof slot.mod?.view !== 'function') {
    return `<div class="page"><div class="page-head"><div><h1>${esc(a.name)}</h1></div></div><section class="panel panel-pad addon-off"><p>This add-on's page did not load${slot.failed ? `: ${esc(slot.failed)}` : ''}.</p></section></div>`;
  }
  try { return slot.mod.view(); } catch (e) { console.error(e); return `<div class="page"><section class="panel panel-pad addon-off"><p>${esc(a.name)} failed: ${esc(e.message)}</p></section></div>`; }
}
function afterAddon(id) { try { addonMods[id]?.mod?.after?.(); } catch (e) { console.error(e); } }
function viewAddonOff(a) {
  return `<div class="page"><div class="page-head"><div><h1>${esc(a?.name || 'Add-on')}</h1>${a?.description ? `<p>${esc(a.description)}</p>` : ''}</div></div>
    <section class="panel panel-pad addon-off"><p>${esc(a?.name || 'This add-on')} is an add-on and it is off on this Mac.</p>
      <button class="btn primary" type="button" data-ao="open">${icon('puzzle', 'sm')}Turn it on in Add-ons</button></section></div>`;
}

// Tools an add-on can use (version: api). Add-ons should not rely on internal names beyond these.
// Set up when the app starts (definitions at the end of the file are ready by then); add-on pages load after that.
const exposeAddonApi = () => { window.AIO = Object.freeze({
  api: 1, call: (p, o) => api(p, o), esc, icon, toast, go, store, $, home, ago, render, renderNav,
  get state() { return state; },
  openSheet, closeSheet, sheetHead, browseBtn, provChip, getModels, modelOptions, syncPills, CODEX_SANDBOX, PERM_MODES,
  /** New session window, prefilled: { project, cwd, title, text } (no message is sent; the person presses Start) */
  newSession(o = {}) {
    saveDraft();
    Object.assign(draft, { project: o.project || '', mode: 'agent', cwd: o.cwd || '', cwdTouched: !!o.cwd, title: String(o.title || '').slice(0, 120), text: o.text || '' });
    closeSheet(); sheetNew();
  },
}); };

// ---------- Add-ons page (in the menu below Skills) ----------
const aoUi = { check: {}, upd: {}, busy: false, input: '', kind: 'git' }; // check: add-on → access; upd: source → update info
function viewAddons() {
  const src = addonSources(), list = addonList(), on = list.filter((a) => a.on).length;
  return `<div class="wr navy wr-addonspage"><header class="wr-head"><div class="wr-brand"><span class="wr-mark">${icon('puzzle')}</span><div><h1>Add-ons</h1><small class="hide-mobile">Pages you or your team write, kept in your own repository.</small></div></div>
    ${list.length ? `<span class="wr-acts"><span class="dim ao-count">${on} of ${list.length} on</span></span>` : ''}</header>
    <div class="ao-page">${src.length ? addonsBody() : addonsEmpty()}</div></div>`;
}
/** With no source yet: what it is for, three examples, three steps and the add box (in Ocean tones) */
function addonsEmpty() {
  // What it can do (shouldn't look like ready-made add-ons: the product ships none)
  const ex = [
    ['panes', '#0284c7', 'Its own page in the menu', 'Whatever your team needs to see every day, next to your sessions and projects.'],
    ['shield', '#06b6d4', 'Runs with your access', 'It reads your systems with the git and cloud sign-ins already on this Mac. Nothing passes through us.'],
    ['sparkles', '#14b8a6', 'Hands work to an agent', 'A button can open a session with the context filled in. Nothing runs until you press Start.'],
  ];
  const steps = [['Add a source', 'A git repository your team shares, or a folder on this Mac.'], ['Turn on what you need', 'Each add-on starts off and checks your access first.'],
    ['Pin it to the menu', 'Press the pin on its card. Only pinned add-ons show in the menu.'], ['Open it from the menu', 'It sits under Add-ons, next to your other pages.']];
  return `<section class="ao-hero">
      <div class="ao-hero-t"><span class="ao-hero-ic">${icon('puzzle', 'lg')}</span>
        <div><h2>Bring your team's own tools into AI Office</h2><p>Add-ons are pages you or your team write: a dashboard, a report, a checklist. Their code lives in your repository, not in AI Office, and they run with your own access on this Mac.</p></div></div>
      ${addonForm(true)}
    </section>
    <div class="ao-ex">${ex.map(([ic, c, t, d]) => `<div class="ao-ex-card" style="--c:${c}"><span class="hm-ico">${icon(ic)}</span><b>${t}</b><p>${d}</p></div>`).join('')}</div>
    <section class="panel ao-steps">
      <div class="ao-steps-h"><h3>How it works</h3><p class="muted">Writing one is a folder with <code>addon.json</code>, a page and an optional server part. See <b>Add-ons</b> in AI Office's README.</p></div>
      <ol>${steps.map(([t, d], i) => `<li><span class="ao-n">${i + 1}</span><b>${t}</b><small>${d}</small></li>`).join('')}</ol></section>`;
}
function addonsBody() {
  const src = addonSources(), list = addonList();
  const srcRows = src.map((s) => {
    const u = aoUi.upd[s.id];
    const n = list.filter((a) => a.source === s.id).length;
    const status = u?.busy ? `${icon('refresh', 'sm')}Checking…` : u?.error ? `<span class="bad">${esc(u.error)}</span>`
      : u?.update ? `<b>New version: ${esc(u.latest)}</b>` : u ? `Up to date${u.current ? ` · ${esc(u.current)}` : ''}` : s.ref ? esc(s.ref) : s.sha ? esc(s.sha) : '';
    return `<div class="addon-src">
      <span class="addon-src-ic">${icon(s.kind === 'git' ? 'branch' : 'folder', 'sm')}</span>
      <div class="addon-src-t"><b>${esc(s.url || s.path)}</b><small>${s.kind === 'git' ? 'Git' : 'Folder'} · ${n} add-on${n === 1 ? '' : 's'}${status ? ` · ${status}` : ''}</small></div>
      ${s.kind === 'git' ? (u?.update ? `<button class="btn sm primary" type="button" data-ao="update" data-id="${s.id}">Review update</button>` : `<button class="btn sm ghost" type="button" data-ao="check-upd" data-id="${s.id}" ${u?.busy ? 'disabled' : ''}>Check for updates</button>`) : ''}
      <button class="btn sm icon ghost" type="button" data-ao="remove-src" data-id="${s.id}" title="Remove this source" aria-label="Remove this source">${icon('x', 'sm')}</button>
    </div>${u?.help ? aoErrBox(u.help) : ''}`;
  }).join('');
  return `${list.length ? `<div class="addons-grid">${list.map(addonCard).join('')}</div>` : ''}
    <section class="panel panel-pad addons-sources">
      <div class="ao-src-h"><h3>Sources</h3><span class="dim">Where your add-ons come from</span><span class="spacer"></span>
        <button class="btn sm" type="button" data-ao="add-open">${icon('plus', 'sm')}Add another source</button></div>
      ${srcRows ? `<div class="addon-src-list">${srcRows}</div>` : ''}</section>`;
}
/** Adding a source: first pick the type (git or folder), then the matching example, description and folder picker. The server still detects the type from the address. */
function addonForm(big) {
  const git = aoUi.kind !== 'folder';
  const ex = git ? ['ssh://git@github.com/team/addons.git', 'https://github.com/team/addons.git'] : ['~/work/addons'];
  return `<div class="ao-add${big ? ' big' : ''}">
    <div class="ao-kind" role="radiogroup" aria-label="Where are the add-ons?">
      <button type="button" class="${git ? 'on' : ''}" role="radio" aria-checked="${git}" data-ao="kind" data-v="git">${icon('branch', 'sm')}<span><b>Git repository</b><small>Your team shares it</small></span></button>
      <button type="button" class="${git ? '' : 'on'}" role="radio" aria-checked="${!git}" data-ao="kind" data-v="folder">${icon('folder', 'sm')}<span><b>Folder on this Mac</b><small>While you write one</small></span></button>
    </div>
    <form class="addon-src-form" id="ao-src-form">
      <input class="input" id="ao-src" placeholder="${git ? 'Paste the address you use with git clone' : 'Pick a folder or type its path, like ~/work/addons'}" value="${esc(aoUi.input)}" autocomplete="off" spellcheck="false" aria-label="${git ? 'Git address' : 'Folder'}">
      ${git ? '' : browseBtn('ao-src')}
      <button class="btn primary" type="submit" ${aoUi.busy ? 'disabled' : ''}>${icon('plus', 'sm')}${aoUi.busy ? (git ? 'Cloning…' : 'Adding…') : 'Add source'}</button></form>
    <div class="ao-eg"><span>${git ? 'For example' : 'Like'}</span>${ex.map((x) => `<button type="button" class="ao-chip" data-ao="example" data-v="${esc(x)}">${esc(x)}</button>`).join('')}</div>
    ${aoUi.err ? aoErrBox(aoUi.err) : ''}
    <p class="muted addon-src-hint">${!big ? (git ? 'Cloned with your own git access. An SSH key with a passphrase must be in the macOS keychain first (<code>ssh-add --apple-use-keychain</code>).' : 'A folder with add-on folders inside, read in place.') : git
      ? 'AI Office clones it with your own git access, the same as running <code>git clone</code> in Terminal. If your SSH key has a passphrase, add it to the macOS keychain once (<code>ssh-add --apple-use-keychain ~/.ssh/your-key</code>): AI Office runs in the background and cannot ask for it. New versions are shown to you, never taken on their own.'
      : 'A folder that holds add-on folders (each with an <code>addon.json</code>). It is read in place, so your changes show up after a reload. Handy while you write an add-on.'}</p>
  </div>`;
}
/** "Add another source" when sources exist: form in a window; redrawn on error and on type change */
function aoAddSheet() {
  aoUi.inSheet = true;
  openSheet(`${sheetHead('Add a source', 'A git repository your team shares, or a folder on this Mac.')}<div class="sheet-body ao-sheet">${addonForm(false)}</div>`);
  $('#ao-src')?.focus();
}
const aoRepaint = () => { if (aoUi.inSheet && $('#sheet-root #ao-src-form')) aoAddSheet(); else { aoUi.inSheet = false; render(); } };
/** Error where git asks for credentials: what happened, what to do, the command to run (Copy) */
const aoErrBox = (e) => `<div class="ao-err" role="alert"><b>${icon('alert', 'sm')}${esc(e.msg)}</b>${e.hint ? `<p>${esc(e.hint)}</p>` : ''}${e.cmd ? `<div class="ao-cmd"><code>${esc(e.cmd)}</code><button class="btn sm" type="button" data-ao="copy" data-v="${esc(e.cmd)}">${icon('copy', 'sm')}Copy</button></div>` : ''}</div>`;
function addonCard(a) {
  const c = aoUi.check[a.id];
  const badge = a.on && addonBadge(a.id) ? `<span class="count">${addonBadge(a.id)}</span>` : '';
  const line = c?.busy ? `<div class="addon-check">${icon('refresh', 'sm')}Checking access…</div>`
    : c ? `<div class="addon-check ${c.ok ? 'ok' : 'bad'}"><span class="dot"></span>${esc(c.detail || (c.ok ? 'OK' : 'No access'))}${!c.ok && c.failedOn ? ` <button class="btn sm ghost" type="button" data-ao="force" data-id="${a.id}">Turn on anyway</button>` : ''}</div>` : '';
  const inMenu = addonInMenu(a.id);
  return `<section class="panel addon-box ${a.on ? 'on' : ''}">
    <div class="addon-top"><span class="addon-ic">${addonIcon(a, 'lg')}</span>
      <div class="addon-name"><b>${esc(a.name)}${badge}</b><span class="addon-state"><span class="dot"></span>${a.on ? 'On' : 'Off'}${a.version ? ` · ${esc(a.version)}` : ''}</span></div>
      ${a.on && a.page ? `<button class="btn sm icon ghost addon-pin${inMenu ? ' on' : ''}" type="button" data-ao="menu" data-id="${a.id}" aria-pressed="${inMenu}" title="${inMenu ? 'Remove from the menu' : 'Pin to the menu'}" aria-label="${inMenu ? 'Remove from the menu' : 'Pin to the menu'}">${icon('pin', 'sm')}</button>` : ''}
      <label class="toggle" title="${a.on ? 'Turn off' : 'Turn on'}"><input type="checkbox" data-ao-toggle="${a.id}" ${a.on ? 'checked' : ''} ${c?.busy || (a.error && !a.on) ? 'disabled' : ''} aria-label="${esc(a.name)} on"><i></i></label></div>
    ${a.description ? `<p class="addon-d">${esc(a.description)}</p>` : ''}
    ${a.needs ? `<p class="addon-needs">Needs: ${esc(a.needs)}</p>` : ''}
    ${a.error ? `<div class="addon-check bad"><span class="dot"></span>${esc(a.error)}</div>` : line}
    <div class="addon-foot">
      ${a.check || !a.on ? `<button class="btn sm ghost" type="button" data-ao="check" data-id="${a.id}" ${c?.busy || a.error ? 'disabled' : ''}>${icon('shield', 'sm')}Check access</button>` : ''}
      <span class="spacer"></span>
      ${a.on && a.page ? `<button class="btn sm primary" type="button" data-go="${a.id}" aria-label="Open ${esc(a.name)}">Open</button>` : ''}
    </div>
  </section>`;
}
const aoSet = (r) => { if (r?.addons && r.sources) state.data.addons = { addons: r.addons, sources: r.sources }; };
async function aoToggle(id, on, force = false) {
  const a = addonMeta(id);
  aoUi.check[id] = { busy: true }; render();
  try {
    const r = await api(`/api/addons/${id}`, { method: 'POST', body: { on, force } });
    aoSet(r);
    if (r.access) aoUi.check[id] = { ...r.access, failedOn: !r.access.ok }; else delete aoUi.check[id];
    if (addonOn(id) === on) {
      if (on && a.page && !addonPins().includes(id)) toast(`${a.name} is on. Pin it to see it in the menu.`, true, { label: 'Pin', fn: () => { store.set('aio-addon-pins', JSON.stringify([...addonPins(), id])); render(); } });
      else toast(on ? `${a.name} is on` : `${a.name} is off`, true, on && a.page ? { label: 'Open', fn: () => go(id) } : null);
    }
    if (on) loadAddonClients();
  } catch (e) { delete aoUi.check[id]; toast(e.message, false); }
  render();
}
async function aoUpdateSheet(id) {
  const s = addonSources().find((x) => x.id === id), u = aoUi.upd[id];
  if (!s || !u?.update) return;
  openSheet(`${sheetHead('Update add-ons', esc(s.url || s.path))}
    <div class="sheet-body">
      <p>From <b>${esc(u.current || '—')}</b> to <b>${esc(u.latest)}</b>. Add-ons run code on this Mac: take the update only from a source you trust.</p>
      ${u.log?.length ? `<div class="field">Changes<pre class="addon-diff">${esc(u.log.join('\n'))}</pre></div>` : ''}
      ${u.files?.length ? `<div class="field">Files<pre class="addon-diff">${esc(u.files.join('\n'))}</pre></div>` : ''}
      <div class="sheet-acts"><button class="btn" type="button" data-close>Not now</button><button class="btn primary" type="button" data-ao="update-go" data-id="${id}">Update</button></div>
    </div>`, { wide: true });
}
document.addEventListener('submit', async (e) => {
  if (e.target.id !== 'ao-src-form') return;
  e.preventDefault();
  const v = $('#ao-src').value.trim();
  if (!v) return;
  const sheet = !!e.target.closest('#sheet-root');
  aoUi.inSheet = sheet;
  aoUi.input = v; aoUi.busy = true; aoUi.err = null; aoRepaint();
  let ok = false;
  try { aoSet(await api('/api/addons/sources', { method: 'POST', body: { source: v } })); ok = true; aoUi.input = ''; toast('Source added. Turn on the add-ons you want.'); }
  catch (er) { if (er.data?.hint || er.data?.cmd) aoUi.err = { msg: er.message, hint: er.data.hint, cmd: er.data.cmd }; else toast(er.message, false); }
  aoUi.busy = false;
  if (sheet && ok) { aoUi.inSheet = false; closeSheet(); render(); } else aoRepaint();
});
document.addEventListener('input', (e) => { if (e.target.id === 'ao-src') aoUi.input = e.target.value; }); // keep typed text across redraws
document.addEventListener('change', (e) => {
  const t = e.target.closest?.('[data-ao-toggle]');
  if (t) { t.disabled = true; aoToggle(t.dataset.aoToggle, t.checked); }
});
document.addEventListener('click', async (e) => {
  const t = e.target.closest('[data-ao]');
  if (!t || t.disabled) return;
  e.preventDefault();
  const id = t.dataset.id;
  switch (t.dataset.ao) {
    case 'open': go('addons'); break;
    case 'example': { const i = $('#ao-src'); if (i) { i.value = t.dataset.v; aoUi.input = t.dataset.v; i.focus(); i.select(); } break; }
    case 'add-open': aoUi.err = null; aoUi.input = ''; aoAddSheet(); break;
    case 'kind': if (aoUi.kind !== t.dataset.v) { aoUi.kind = t.dataset.v; aoUi.input = ''; aoUi.err = null; aoRepaint(); $('#ao-src')?.focus(); } break;
    case 'copy': try { await navigator.clipboard.writeText(t.dataset.v); toast('Copied. Paste it in Terminal.'); } catch { toast(t.dataset.v); } break;
    case 'force': aoToggle(id, true, true); break;
    case 'menu': {
      const pins = addonPins(), pin = !pins.includes(id);
      store.set('aio-addon-pins', JSON.stringify(pin ? [...pins, id] : pins.filter((x) => x !== id)));
      render(); toast(pin ? `${addonMeta(id)?.name} is in the menu` : 'Removed from the menu');
      break;
    }
    case 'check':
      aoUi.check[id] = { busy: true }; render();
      try { aoUi.check[id] = await api(`/api/addons/${id}/check`); } catch (er) { aoUi.check[id] = { ok: false, detail: er.message }; }
      render(); break;
    case 'check-upd':
      aoUi.upd[id] = { busy: true }; render();
      try { aoUi.upd[id] = await api(`/api/addons/sources/${id}/check`, { method: 'POST' }); } catch (er) { aoUi.upd[id] = { error: er.message, help: er.data?.cmd ? { msg: er.message, hint: er.data.hint, cmd: er.data.cmd } : null }; }
      render(); break;
    case 'update': aoUpdateSheet(id); break;
    case 'update-go':
      t.disabled = true;
      try {
        const r = await api(`/api/addons/sources/${id}/update`, { method: 'POST' });
        aoSet(r); delete aoUi.upd[id]; closeSheet();
        toast(r.restart ? 'Updated. Restart AI Office (ai-office restart) and reload this page to use the new version.' : 'Updated. Reload this page to use the new version.');
      } catch (er) { t.disabled = false; toast(er.message, false); }
      render(); break;
    case 'remove-src': {
      const s = addonSources().find((x) => x.id === id);
      if (!confirm(`Remove ${s?.url || s?.path}? Its add-ons turn off. Their settings stay, in case you add it again.`)) return;
      try { aoSet(await api(`/api/addons/sources/${id}`, { method: 'DELETE' })); toast('Source removed'); } catch (er) { toast(er.message, false); }
      render(); break;
    }
    default: break;
  }
});

// Settings: sections on the left, content at a readable width on the right. Former Folders + Appearance → General.
const CONN_SECS = [['accounts', 'key', '#0284c7', 'Accounts'], ['hosts', 'phone', '#06b6d4', 'Devices'], ['general', 'sliders', '#14b8a6', 'General'], ['security', 'shield', '#6366f1', 'Privacy & security']];
const ACCT_EMPTY = { claude: 'Sign in with a Claude subscription or add an Anthropic API key to use Claude chat and Claude Code.', openai: 'Sign in with your ChatGPT subscription to use ChatGPT chat and Codex.',
  gemini: 'Add a Gemini API key to use Gemini chat and Gemini CLI. Google sign-in comes later.', kimi: 'Add a Kimi account to use Kimi chat and Kimi Code: sign in with a Kimi plan that includes Kimi Code, or add a Kimi Platform API key.' };
function viewConnections() {
  const d = state.data;
  if (!d) return '<div class="page"><div class="loading">Loading…</div></div>';
  if (state.connTab === 'folders' || state.connTab === 'appearance') state.connTab = 'general';
  const t = CONN_SECS.some(([k]) => k === state.connTab) ? state.connTab : 'accounts';
  const count = { accounts: d.accounts.length, hosts: state.devices?.devices?.length || 0 };
  const nav = `<nav class="st-nav" aria-label="Settings">${CONN_SECS.map(([k, ic, c, l]) => `<button type="button" class="${t === k ? 'on' : ''}" data-ctab="${k}" aria-current="${t === k}"><span class="st-ic" style="--c:${c}">${icon(ic, 'sm')}</span>${l}${count[k] ? `<small>${count[k]}</small>` : ''}</button>`).join('')}</nav>`;
  const head = (h, p, btn = '') => `<div class="st-h"><div><h2>${h}</h2><p>${p}</p></div>${btn}</div>`;
  const body = t === 'accounts' ? `${head('Accounts', 'The AI accounts sessions run with. The default one is picked first in New session.', `<button class="btn primary" type="button" data-act="add-account">${icon('plus', 'sm')}Add account</button>`)}<div class="st-grid">${accountsSec()}</div>`
    : t === 'hosts' ? `${head('Devices', 'Where sessions run, and the phones and computers that can follow them.', `<button class="btn primary" type="button" data-act="device-pair">${icon('phone', 'sm')}Connect a device</button>`)}<div class="st-grid">${hostsSec()}${devicesSec()}</div>`
    : t === 'general' ? `${head('General', 'How AI Office behaves on this Mac and this device.')}<div class="st-stack">${setupSec()}${foldersSec()}</div>`
    : `${head('Privacy & security', 'Your sign-in key, what leaves this Mac, and what keeps it safe.')}${signInKeyHTML()}${privacySec()}${safeSec()}`;
  return `<div class="wr navy wr-setpage"><header class="wr-head"><div class="wr-brand"><span class="wr-mark">${icon('gear')}</span><div><h1>Settings</h1><small class="hide-mobile">Your AI accounts, devices, and how AI Office behaves on this Mac.</small></div></div></header>
    <div class="st-wrap">${nav}<div class="st-body">${body}</div></div></div>`;
}
function accountsSec() {
  const d = state.data;
  return Object.entries(PROVIDERS).map(([pk, p]) => {
    const list = d.accounts.filter((a) => a.provider === pk);
    const rd = provReadiness(pk);
    return `<section class="st-panel">
      <div class="st-ph st-ph-prov">${provMark(pk)}<div><b>${p.name}</b><small>${p.maker} · ${list.length ? `${list.length} ${list.length === 1 ? 'account' : 'accounts'}` : 'no account'}</small></div>${rd ? `<span class="prov-ready ${rd.k}"><span class="dot"></span>${rd.t}</span>` : ''}<span class="spacer"></span>
        ${list.length ? `<button class="btn sm ghost" type="button" data-setup="${pk}">${icon('sparkles', 'sm')}Set up</button>` : ''}<button class="btn sm ghost" type="button" data-act="add-account" data-prov="${pk}">${icon('plus', 'sm')}Account</button></div>
      ${list.map((a) => {
        const st = state.acctStatus[a.id];
        return `<div class="st-row acct2">
          <div class="st-main"><b>${esc(a.label)}${a.is_default ? '<span class="default-pill">default</span>' : ''}</b><small>${esc(a.email || (a.auth === 'api' ? 'API key in Keychain' : a.custom_dir ? 'Separate sign-in' : 'Signed in on this Mac'))}</small>
            <div class="st-meta"><span>${icon(a.auth === 'api' ? 'key' : 'lock', 'sm')}${a.auth === 'api' ? 'API key' : 'Subscription'}${a.plan ? ` · ${esc(a.plan)}` : ''}</span><span class="acct-status ${st ? (st.ok ? 'ok' : 'bad') : ''}"><span class="dot"></span>${st ? esc(st.detail) : 'Checking…'}</span></div>
            ${st && !st.ok && loginCmd(a) ? `<div class="acct-relogin">Signed out? In Terminal, run <code>${esc(loginCmd(a))}</code><button class="btn sm icon ghost" type="button" data-copyid="${esc(loginCmd(a))}" aria-label="Copy" data-tip="Copy">${icon('copy', 'sm')}</button>${a.provider === 'claude' ? ' (or <code>claude</code>, then <code>/login</code>)' : ''}, sign in in the browser, then press <b>Check again</b>.</div>` : ''}</div>
          ${st && !st.ok && a.custom_dir ? `<button class="btn sm" type="button" data-signin="${a.id}">Sign in</button>` : ''}
          ${a.auth === 'subscription' ? `<button class="btn sm ${st && !st.ok ? '' : 'icon ghost'}" type="button" data-act="acct-recheck" data-acct="${a.id}" aria-label="Check the sign-in again" data-tip="Check the sign-in again">${icon('refresh', 'sm')}${st && !st.ok ? 'Check again' : ''}</button>` : ''}
          ${!a.is_default ? `<button class="btn sm icon ghost" type="button" data-delacct="${a.id}" aria-label="Remove ${esc(a.label)}" title="Remove">${icon('x', 'sm')}</button>` : ''}
          <label class="toggle" title="Enabled"><input type="checkbox" data-acct-toggle="${a.id}" ${a.enabled ? 'checked' : ''} aria-label="${esc(a.label)} enabled"><i></i></label>
        </div>`;
      }).join('') || `<div class="st-row st-empty"><p>${ACCT_EMPTY[pk] || ''}</p><button class="btn sm" type="button" data-setup="${pk}">${icon('sparkles', 'sm')}Set up</button></div>`}
    </section>`;
  }).join('');
}
/** This Mac (where sessions run) and installed tools */
function hostsSec() {
  return (state.data.hosts || []).map((h) => `<section class="st-panel">
    <div class="st-ph"><span class="st-dv">${icon('laptop')}</span><div><b>${esc(h.name)}</b><small>This Mac · sessions run here · ${esc(h.via)}</small></div><span class="spacer"></span><span class="status online"><span class="dot"></span>Online</span></div>
    ${h.agents.length ? `<div class="st-row"><div class="st-main"><small>Installed tools</small><div class="st-tools">${h.agents.map((x) => `<span>${esc(x)}</span>`).join('')}</div></div></div>` : ''}
  </section>`).join('');
}
/** Security summary: four short lines (formerly four cards) */
function safeSec() {
  const items = [['globe', '#0284c7', 'Private network only', 'Listens on this Mac and your Tailscale address; nothing is open to the internet. Device keys and the sign-in key keep others on your tailnet out.'],
    ['key', '#06b6d4', 'API keys in Keychain', 'Stored in the macOS Keychain and passed only to that account’s sessions.'],
    ['hand', '#14b8a6', 'You approve risky steps', 'Claude Code and Codex ask here before an action that needs your permission.'],
    ['clock', '#6366f1', 'Idle devices sign out', 'A connected device not used for 30 days has to connect again.']];
  return `<section class="st-panel"><div class="st-ph"><div><b>How your data stays safe</b></div></div>
    <div class="st-safe">${items.map(([ic, c, b, t]) => `<div><span class="st-sic" style="--c:${c}">${icon(ic, 'sm')}</span><span><b>${b}</b><small>${t}</small></span></div>`).join('')}</div></section>`;
}

/** Project options (shared by the Move to project and Edit session windows): projects, remove from project, new project */
function projChoices(s, sid) {
  const ps = state.data?.projects || [];
  return `${s?.project_id ? `<button class="result" type="button" data-setproj="" data-sid="${sid}"><span class="ri">${icon('x')}</span><span><div class="rt">Remove from ${esc(project(s.project_id)?.name || 'project')}</div><div class="rs">The session stays, without a project</div></span><span></span></button>` : ''}
      ${ps.map((p) => `<button class="result" type="button" data-setproj="${p.id}" data-sid="${sid}"><span class="ri" style="color:${p.color}">${icon('folder')}</span><span style="min-width:0"><div class="rt">${esc(p.name)}</div><div class="rs">${p.count} ${p.count === 1 ? 'session' : 'sessions'}</div></span><span>${s?.project_id === p.id ? icon('check') : ''}</span></button>`).join('')}
      <button class="result" type="button" data-act="new-project-for" data-sid="${sid}"><span class="ri">${icon('plus')}</span><span><div class="rt">New project…</div><div class="rs">Create it and move this session in</div></span><span></span></button>`;
}
function sheetMoveProject(sid) {
  const s = state.data?.sessions.find((x) => x.id === sid) || (state.current?.id === sid ? state.current : null);
  openSheet(`${sheetHead('Move to project', esc(s?.title || ''))}
    <div class="sheet-body" style="gap:8px">${projChoices(s, sid)}</div>`);
}
/** "Edit" on the War Room card: session name, project (move / remove / new), pin and archive in one window */
function sheetEditSession(sid) {
  const s = state.data?.sessions.find((x) => x.id === sid); if (!s) return;
  openSheet(`${sheetHead('Edit session', esc(s.title || ''))}
    <div class="sheet-body edit-sess" style="gap:8px">
      <form class="edit-name" data-editname="${sid}"><input class="input" id="edit-title" value="${esc(s.title || '')}" maxlength="200" aria-label="Session name"><button class="btn" type="submit">Rename</button></form>
      <div class="section-title"><h2>Project</h2></div>
      ${projChoices(s, sid)}
    </div>
    <div class="sheet-foot"><button class="btn ghost" type="button" data-act="edit-pin" data-sid="${sid}">${icon(s.pinned ? 'star-fill' : 'star', 'sm')}${s.pinned ? 'Unpin' : 'Pin'}</button><button class="btn ghost" type="button" data-act="edit-archive" data-sid="${sid}">${icon('archive', 'sm')}${s.projArchived ? 'Unarchive project' : s.archived ? 'Unarchive' : 'Archive'}</button><span class="spacer"></span><button class="btn" type="button" data-close>Done</button></div>`);
}

const ARCHIVED_MSG = 'Archived. Find it in Workspace → Archived.';
/** When pin/archive/project changes: refresh from the server, keep the scroll position. */
async function afterFlagChange() {
  const y = $('#view')?.scrollTop || 0;
  await refresh().catch(() => {});
  if (state.route !== 'session') requestAnimationFrame(() => { $('#view').scrollTop = y; });
}

// ---------- Settings ----------
/** Folder name from project name: "Website (Marketing)" → "website-marketing" */
function slug(name) {
  const tr = { ç: 'c', ğ: 'g', ı: 'i', ö: 'o', ş: 's', ü: 'u' };
  return String(name || '').toLocaleLowerCase('tr').replace(/[çğıöşü]/g, (c) => tr[c]).normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'project';
}
const workDir = () => state.data?.settings?.work_dir || null;
/** Suggested folder for a new session: the project's own folder → default folder/project-name → (no project) default folder → last session's folder. */
function suggestedFolder(pid) {
  const p = project(pid);
  const wd = workDir();
  if (p?.folder) return { path: p.folder, why: 'This project’s folder', src: 'custom' };
  if (p?.places?.length) return { path: p.places[0].path, why: 'This project’s first place', src: 'place' };
  if (p && wd) return { path: `${wd}/${slug(p.name)}`, why: 'Home folder + project name', src: 'default' };
  if (!p && wd) return { path: wd, why: 'Your home folder', src: 'workdir' };
  const r = recentFolders(pid)[0];
  if (!r) return { path: '', why: '', src: null };
  const inProject = p && (state.data?.sessions || []).some((s) => s.project_id === p.id && s.cwd === r);
  return { path: r, why: inProject ? 'Latest session folder in this project' : 'Latest session folder', src: 'recent' };
}
const insideWorkDir = (p) => { const wd = workDir(); return !!(wd && p && (p === wd || p.startsWith(`${wd}/`))); };

/** Settings → General: projects folder and the projects' folders */
function foldersSec() {
  const st = state.data?.settings || {};
  const ps = state.data?.projects || [];
  return `<section class="st-panel">
    <div class="st-frow"><div class="st-lbl"><b>Home folder</b><small>Where new sessions start and new projects get their folder</small></div>
      <div class="st-ctl"><form class="set-row" id="settings-form">
          <input class="input" id="work-dir" value="${esc(home(st.work_dir || ''))}" placeholder="e.g. ~/projects" autocomplete="off" spellcheck="false" aria-label="Home folder">
          ${browseBtn('work-dir')}
          <button class="btn primary" type="submit">Save</button>
          ${st.work_dir ? '<button class="btn ghost" type="button" data-act="clear-workdir">Clear</button>' : ''}
        </form>
        <p>New projects get a folder inside it, named after the project (for example <code>${esc(home(st.work_dir || '~/projects'))}/${esc(slug(ps[0]?.name || 'my-project'))}</code>), created with the first session. Sessions started inside it, from any app, are sorted into that project. Any project can still have its own folder.</p>
        <span class="hint">${st.work_dir ? (st.work_dir_exists ? 'Folder found on this Mac.' : 'This folder does not exist yet; it is created with the first session.') : 'Not set: you pick a folder for each project, and sessions are sorted by the folders you add to projects.'}</span></div></div>
    ${(() => { const n = (state.data?.sessions || []).filter((x) => !x.archived && !x.project_id).length; return `<div class="st-frow"><div class="st-lbl"><b>Organize sessions</b><small>Group sessions into projects</small></div>
      <div class="st-ctl"><p style="margin:0">${n ? `${n} ${n === 1 ? 'session is' : 'sessions are'} not in a project.` : 'Every session is in a project.'} Group them by the folder they ran in, or let Claude suggest projects. Nothing changes until you apply.</p>
        ${n ? `<div><button class="btn sm org-btn" type="button" data-act="organize">${icon('spark', 'sm')}Organize</button></div>` : ''}</div></div>`; })()}
    <div class="st-frow"><div class="st-lbl"><b>Theme</b><small>This device</small></div>
      <div class="st-ctl"><div class="seg" role="group" aria-label="Theme">${[['light', 'sun', 'Light'], ['dark', 'moon', 'Dark']].map(([k, ic, l]) => `<button type="button" class="${theme() === k ? 'on' : ''}" data-act="theme-set" data-theme="${k}">${icon(ic, 'sm')}${l}</button>`).join('')}</div></div></div>
  </section>`;
}
// ---------- Privacy: anonymous usage statistics (Settings → Privacy & security; server: telemetry.js) ----------
const TELEMETRY_OFF = { env: 'Turned off on this Mac by AI_OFFICE_TELEMETRY=0 or DO_NOT_TRACK.', dev: 'Off while AI Office runs from a git checkout (development).', no_token: 'Not set up in this build.' };
const TELEMETRY_SENT = ['App version, macOS version and chip (Apple Silicon or Intel)', 'That AI Office was used that day', 'Which pages and features are used, how often and for how many minutes',
  'Which kinds of AI accounts are connected (for example a Claude subscription or a ChatGPT account) and how many', 'Provider, mode and model name of new sessions', 'Error codes', 'Whether a phone is connected'];
const TELEMETRY_NEVER = ['Your messages and the replies', 'File and folder paths', 'Project and repository names', 'Email addresses, account names and API keys', 'Device and computer names'];
function privacySec() {
  const tm = state.telemetry;
  if (!tm) { if (!state.telemetryLoading) loadTelemetry(); return '<section class="st-panel"><div class="st-row"><div class="loading">Loading…</div></div></section>'; }
  const forced = TELEMETRY_OFF[tm.reason];
  return `<section class="st-panel tm-sec">
    <div class="st-ph"><div><b>Usage statistics</b><small>Off unless you turn it on. Anonymous: counted on this computer, sent about once an hour, tied only to a random ID for this install.</small></div><span class="spacer"></span>
      <label class="toggle" title="Share anonymous usage stats"><input type="checkbox" data-telemetry-toggle ${tm.on && !forced ? 'checked' : ''} ${forced ? 'disabled' : ''} aria-label="Share anonymous usage stats"><i></i></label></div>
    ${forced ? `<div class="st-row"><span class="hint">${forced}</span></div>` : ''}
    <div class="st-cols">
      <div class="st-col sent"><h4>${icon('check', 'sm')}What is sent</h4><ul>${TELEMETRY_SENT.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></div>
      <div class="st-col never"><h4>${icon('lock', 'sm')}Never sent</h4><ul>${TELEMETRY_NEVER.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></div>
    </div>
    <div class="st-foot"><span class="tm-id">Install ID <code>${esc(tm.id)}</code></span><span class="spacer"></span>
      <button class="btn sm ghost" type="button" data-act="telemetry-reset">New ID</button>
      <button class="btn sm" type="button" data-act="telemetry-show">Show data sent</button></div>
  </section>`;
}
async function loadTelemetry() {
  state.telemetryLoading = true;
  try { state.telemetry = await api('/api/telemetry'); } catch { /* retry later */ } finally { state.telemetryLoading = false; }
  if (state.route === 'connections' && state.connTab === 'security') render();
}
function sheetTelemetry() {
  const tm = state.telemetry || {};
  const json = (x) => `<pre class="lib-raw">${esc(JSON.stringify(x, null, 2))}</pre>`;
  openSheet(`${sheetHead('Usage data', 'Exactly what AI Office sends, nothing else')}<div class="sheet-body">
    <h3>Last sent ${tm.last ? `<span class="dim">${esc(new Date(tm.last.at).toLocaleString())}</span>` : ''}</h3>${tm.last ? json(tm.last.events) : '<p class="muted">Nothing sent yet.</p>'}
    <h3>Waiting to be sent</h3><p class="muted">Counted since the last send; goes out within the hour.</p>${tm.pending?.length ? json(tm.pending) : '<p class="muted">Nothing counted since the last send.</p>'}
  </div><div class="sheet-foot"><button class="btn primary" type="button" data-close>Close</button></div>`, { wide: true });
}
/** First launch: once, welcome and statistics note (not shown if statistics are off; so the note is seen in the first version where it is on) */
/**
 * First launch (once, for everyone): how to use it in three steps, Shared memory (preselected: Get started connects it), telemetry note.
 * In a git checkout the Shared memory option starts unchecked (still clickable): so the main AI Office's Claude Code / Codex connection isn't moved over by itself.
 */
/** Projects folder ("Projects folder" in Settings → General): in the welcome window and the Guide; chosen with the "Choose a folder" window */
function wdRowHTML() {
  const wd = workDir();
  return `${icon('folder')}<div><b>Home folder</b><small>${wd ? `New sessions start here; new projects get a folder inside <code>${esc(home(wd))}</code>.` : 'Where you keep your work, e.g. <code>~/projects</code>. New projects get a folder inside it. Optional.'}</small></div>
    <button class="btn sm" type="button" data-browse="wd-pick">${wd ? 'Change' : 'Choose…'}</button><input type="hidden" id="wd-pick" value="${esc(home(wd || ''))}">`;
}
/**
 * Step-by-step welcome: Accounts · Home folder · Past sessions · Memory · Ready.
 * Cannot be skipped: no ×, Esc and outside clicks don't close it; only Back / Next. Opt-out choices are inside the step (Leave as they are, switching a toggle off).
 * Steps that don't apply are hidden (Past sessions if there are no unfiled sessions). When the add-account window closes the wizard returns to its step.
 * When done (Start): chosen settings are applied, welcomed is written, and the Organize window opens if chosen.
 */
const wz = { open: false, i: 0, wd: '', past: 'folder', mem: true, later: true, tm: false };
function wzSteps() {
  const unfiled = (state.data?.sessions || []).filter((s) => !s.archived && !s.project_id).length;
  return ['accounts', 'folder', ...(unfiled ? ['past'] : []), 'memory', 'ready'];
}
const WZ_NAMES = { accounts: 'Accounts', folder: 'Home folder', past: 'Past sessions', memory: 'Memory', ready: 'Ready' };
/** Home folder suggestion: if not set, the server's guess (session folders or a known folder on disk; see organize.js suggestHomeFolder) */
const wzSuggestFolder = () => workDir() || state.data?.settings?.work_dir_suggest?.path || '';
function wzFolderNote() {
  if (workDir()) return 'This is your current home folder.';
  const g = state.data?.settings?.work_dir_suggest;
  if (!g || g.path !== wz.wd) return 'Your choice.';
  return g.why === 'known' ? 'We found this folder on this computer.' : `Your past sessions ran in ${g.count} folders inside it.`;
}
async function sheetWelcome() {
  if (!state.memSearch) await loadMemSearch();
  if (!state.later) { try { state.later = await api('/api/later'); } catch { /* if missing, no Later row */ } }
  const dev = !!state.data?.settings?.from_git;
  Object.assign(wz, { open: true, i: 0, wd: wzSuggestFolder(), past: 'folder', mem: !dev, later: !dev, tm: false });
  paintWelcome();
}
function paintWelcome() {
  if (!wz.open) return;
  const steps = wzSteps();
  wz.i = Math.min(wz.i, steps.length - 1);
  const k = steps[wz.i], last = wz.i === steps.length - 1;
  const accts = (state.data?.accounts || []).filter((a) => a.enabled);
  const ss = (state.data?.sessions || []).filter((s) => !s.archived);
  const unfiled = ss.filter((s) => !s.project_id);
  const byProv = {}; for (const s of unfiled) byProv[s.provider] = (byProv[s.provider] || 0) + 1;
  const memOn = !!state.memSearch?.on, lr = laterRuleState();
  const hasClaude = accts.some((a) => a.provider === 'claude');
  const tm = state.data?.settings?.telemetry || {};
  let h = '', p = '', b = '';
  if (k === 'accounts') {
    h = 'Your AI accounts'; p = 'AI Office runs sessions on your own plans. It never charges for AI use.';
    b = `<div class="wz-list">${accts.map((a) => `<div class="wz-acc">${provMark(a.provider)}<span class="wz-tx"><b>${esc(PROVIDERS[a.provider]?.name || a.provider)}${a.auth === 'api' ? ' API' : ''}</b><small>${/-main$/.test(a.id) ? `Found on this Mac: you are signed in to ${esc({ claude: 'Claude Code', openai: 'Codex', kimi: 'Kimi Code' }[a.provider] || PROVIDERS[a.provider]?.name)}` : esc(a.label || '')}</small></span><span class="pjb-chip work idle-ok"><i></i>${/-main$/.test(a.id) ? 'Ready' : 'Added'}</span></div>`).join('')}
      <div class="wz-acc"><span class="wz-plus">${icon('plus', 'sm')}</span><span class="wz-tx"><b>${accts.length ? 'Another account' : 'Add your first account'}</b><small>Claude, ChatGPT, Gemini or Kimi; a subscription or an API key</small></span><button class="btn sm ${accts.length ? '' : 'primary'}" type="button" data-act="add-account">Add account</button></div></div>
      <p class="wz-tiny">${accts.length ? 'You can add, switch or remove accounts any time in Settings → Accounts.' : 'You need one account to start a session. You can also add it later in Settings → Accounts.'}</p>`;
  } else if (k === 'folder') {
    const wd = wz.wd;
    h = 'Your home folder'; p = 'Where your work lives. New sessions start here, and each project gets its own folder inside it.';
    const kids = []; const seen = new Set();
    for (const s of [...ss].sort((x, y) => y.updated_at - x.updated_at)) {
      if (!wd || !under(s.cwd, wd)) continue;
      const kid = s.cwd.slice(wd.length + 1).split(/[\\/]/)[0];
      if (kid && !seen.has(kid)) { seen.add(kid); kids.push([kid, project(s.project_id)]); }
      if (kids.length >= 3) break;
    }
    b = wd ? `<div class="wz-tree"><div class="r">${icon('folder', 'sm')}<b>${esc(home(wd))}</b><span class="tg">your home folder · new sessions start here</span><button class="btn sm" type="button" data-browse="wz-wd">Change</button><input type="hidden" id="wz-wd" value="${esc(home(wd))}"></div>
        ${kids.map(([n, pr]) => `<div class="r sub">${icon('folder', 'sm')}<span>${esc(n)}</span>${pr ? `<span class="tg">→ project <em style="color:${pr.color}">${esc(pr.name)}</em></span>` : ''}</div>`).join('')}
        <div class="r sub dim">${icon('folder', 'sm')}<span>&lt;new project&gt;</span><span class="tg">→ a new project gets its own folder here</span></div></div>
        <ul class="wz-points"><li>A new project's folder is made with its first session</li><li>Sessions started in a project's folder, from any app, land in that project</li><li>A project can point to any other folder too</li></ul>
        <p class="wz-tiny">${wzFolderNote()} Nothing is created until you start a session.</p>`
      : `<div class="wz-tree"><div class="r">${icon('folder', 'sm')}<span class="dim">No home folder yet</span><button class="btn sm primary" type="button" data-browse="wz-wd">Choose…</button><input type="hidden" id="wz-wd" value=""></div></div>
        <ul class="wz-points"><li>For example <code>~/projects</code>: the folder you keep your work in</li><li>A new project gets its own folder inside it, made with its first session</li><li>Without one, new sessions start in your user folder (~)</li></ul>`;
  } else if (k === 'past') {
    const TOOL = { claude: 'Claude Code', openai: 'Codex', gemini: 'Gemini CLI', kimi: 'Kimi Code' };
    const provs = Object.entries(byProv).map(([pv, n]) => `${TOOL[pv] || PROVIDERS[pv]?.name || pv} (${n})`).join(' and ');
    h = 'Your past sessions are already here';
    p = `We found <b>${unfiled.length} ${unfiled.length === 1 ? 'session' : 'sessions'}</b> without a project${provs ? `, from ${esc(provs)}` : ''}. They show up in Continue right away. Want to group them into projects?`;
    const ch = (v, ic, t, d, meta, dis) => `<label class="wz-choice ${wz.past === v ? 'on' : ''} ${dis ? 'dis' : ''}"><input type="radio" name="wz-past" value="${v}" ${wz.past === v ? 'checked' : ''} ${dis ? 'disabled' : ''}><b>${ic ? icon(ic, 'sm') : ''}${t}</b><small>${d}</small><span class="meta">${meta}</span></label>`;
    b = `<div class="wz-choices">${ch('folder', 'folder', 'Organize by folder', 'One project for each folder you worked in. You pick the folders.', 'Instant · no AI')}${ch('claude', 'spark', 'Organize with Claude', 'Claude reads the session titles and suggests projects.', hasClaude ? 'About a minute · one call on your Claude account' : 'Needs a Claude account', !hasClaude)}${ch('leave', '', 'Leave as they are', 'Keep them without projects. You can organize any time.', 'Nothing to do')}</div>
      <div class="wz-safe">${icon('shield', 'sm')}<div><b>Nothing changes until you say so</b><span>You'll see the list when you finish here and choose what to apply. Projects are labels inside AI Office only: your files, folders and the sessions in Claude Code or Codex are not moved, renamed or edited. Undo right after.</span></div></div>`;
  } else if (k === 'memory') {
    h = 'Let your AI tools remember'; p = 'Two small helpers. Both are recommended, both are off with one click.';
    const tools = laterTools().map((t) => `<code>${esc(home(t.path))}</code>`).join(' and ');
    const opt = (key, ic, c, t, d, on, already, chg) => `<div class="wz-opt"><div class="wz-opt-h"><span class="hm-ico" style="--c:${c}">${icon(ic, 'sm')}</span><span class="wz-tx"><b>${t}</b><small>${d}</small></span>${already ? '<span class="pjb-chip work"><i></i>On</span>' : `<button type="button" class="wz-tg ${on ? 'on' : ''}" data-wztg="${key}" role="switch" aria-checked="${on}" aria-label="${t}"></button>`}</div>
      <details><summary>What it changes</summary><div class="wz-chg">${chg}</div></details></div>`;
    b = opt('mem', 'layers', '#06b6d4', 'Shared memory', 'What you worked out in Claude Code yesterday, Codex can find today. Searches stay on this Mac.', wz.mem, memOn,
      '<span>• Adds an <code>ai-office</code> entry to Claude Code and Codex, so they can search your past work, and lets them search without asking each time</span><span>• Adds a 3-line reminder to your <code>CLAUDE.md</code> and <code>AGENTS.md</code></span><span>• Turn off any time in Memory or Settings → General</span>')
      + (lr ? opt('later', 'pin', '#0ea5e9', 'Later list', 'When you leave something for later, your agents note it; it shows up in Plan and on Home.', wz.later, lr !== 'off',
        `<span>• Adds a short rule to ${tools}; the rest of the file stays as it is</span><span>• Turn off any time in Settings → General</span>`) : '');
  } else {
    h = "You're set"; p = 'Here is what you picked. You can change any of it later.';
    const row = (ok, t, where) => `<div class="wz-sum-r"><span class="${ok ? 'ok' : 'no'}">${icon(ok ? 'check' : 'x', 'sm')}</span><span class="wz-tx"><span>${t}</span><small>${where}</small></span></div>`;
    const memFinal = memOn || wz.mem, laterFinal = lr && (lr !== 'off' || wz.later);
    b = `<div class="wz-sum">${row(accts.length, accts.length ? `${esc([...new Set(accts.map((a) => PROVIDERS[a.provider]?.name))].join(', '))} ${accts.length === 1 ? 'account' : 'accounts'}` : 'No account yet', 'Settings → Accounts')}
      ${row(!!wz.wd, wz.wd ? `Home folder <code>${esc(home(wz.wd))}</code>` : 'No home folder; new sessions start in ~', 'Settings → General')}
      ${steps.includes('past') ? row(wz.past !== 'leave', wz.past === 'folder' ? 'Organize by folder: the list opens next, nothing is applied yet' : wz.past === 'claude' ? 'Organize with Claude: the window opens next, nothing is applied yet' : 'Past sessions stay without projects', 'Home → Projects → Organize') : ''}
      ${row(memFinal, memFinal ? 'Shared memory on' : 'Shared memory off', 'Settings → General')}
      ${lr ? row(laterFinal, laterFinal ? 'Later list on' : 'Later list off', 'Settings → General') : ''}</div>
      ${tmChoosable(tm) ? `<div class="wz-opt wz-tm"><div class="wz-opt-h"><span class="hm-ico" style="--c:#6366f1">${icon('gauge', 'sm')}</span><span class="wz-tx"><b>Help improve AI Office</b><small>Anonymous counts, like which pages are used. Never your sessions, messages or files.</small></span><button type="button" class="wz-tg ${wz.tm ? 'on' : ''}" data-wztg="tm" role="switch" aria-checked="${wz.tm}" aria-label="Share anonymous usage stats"></button></div>
        <details><summary>What would be sent</summary><div class="wz-chg">${TELEMETRY_SENT.map((x) => `<span>• ${esc(x)}</span>`).join('')}<span>Never sent: ${esc(TELEMETRY_NEVER.join('; '))}</span><span>Change it any time in Settings → Privacy &amp; security</span></div></details></div>`
        : TELEMETRY_OFF[tm.reason] && tm.reason !== 'no_token' ? `<p class="wz-tiny">Anonymous usage stats: ${TELEMETRY_OFF[tm.reason]}</p>` : ''}
      <div class="wz-safe calm">${icon('gear', 'sm')}<div><b>Change these later</b><span>Everything here is in Settings, and the Guide can show this welcome again.</span></div></div>`;
  }
  openSheet(`<div class="wz" id="wz-sheet"><div class="wz-head"><span class="wz-of">Welcome to AI Office · ${wz.i + 1} of ${steps.length}</span><h2>${h}</h2><p>${p}</p></div>
    <div class="wz-steps">${steps.map((x, i) => `<button type="button" class="${i === wz.i ? 'on' : i < wz.i ? 'done' : ''}" ${i < wz.i ? `data-wzgo="${i}"` : 'disabled'}><i>${i < wz.i ? icon('check', 'sm') : i + 1}</i><span>${WZ_NAMES[x]}</span></button>`).join('')}</div>
    <div class="wz-bar"><span style="width:${((wz.i + 1) / steps.length) * 100}%"></span></div></div>
    <div class="sheet-body wz-body">${b}</div>
    <div class="sheet-foot">${wz.i ? '<button class="btn ghost" type="button" data-wzgo="back">Back</button>' : ''}<span class="spacer"></span><button class="btn primary" type="button" data-wzgo="next">${last ? 'Start' : 'Next'}</button></div>`, { wide: true });
}
async function wzNext() {
  const steps = wzSteps(), k = steps[wz.i];
  if (k === 'folder' && wz.wd && wz.wd !== workDir()) await saveWorkDir(wz.wd);
  if (wz.i < steps.length - 1) { wz.i++; paintWelcome(); return; }
  // Start: apply settings, close the window, Organize if chosen
  wz.open = false;
  const tmAnswer = tmChoosable(state.data?.settings?.telemetry) ? { telemetry: wz.tm } : {};
  api('/api/settings', { method: 'PATCH', body: { welcomed: true, ...tmAnswer } }).then((st) => { if (state.data) state.data.settings = st; }).catch(() => {});
  if (state.data?.settings) {
    state.data.settings.welcomed = true;
    if ('telemetry' in tmAnswer) state.data.settings.telemetry = { ...state.data.settings.telemetry, on: wz.tm, asked: true }; // so Home does not ask again before the reply lands
  }
  closeSheet();
  if (wz.later && laterRuleState() === 'off') {
    try { await api('/api/later/rule', { method: 'POST', body: { on: true, tools: laterTools().map((t) => t.tool) } }); loadLater(true); }
    catch (e) { toast(`Later list: ${e.message}`, false); }
  }
  if (wz.mem && !state.memSearch?.on) {
    try {
      const r = await api('/api/memory/search-connect', { method: 'POST', body: { on: true, ...memOpts } });
      const bad = r.results.filter((x) => !x.ok);
      state.memSearch = { ...state.memSearch, ...r };
      await loadMemSearch();
      if (bad.length) toast(`Shared memory: ${bad.map((x) => x.label).join(', ')} could not be set up (${bad[0].error}). Try again in Memory.`, false);
    } catch (e) { toast(`Shared memory: ${e.message}`, false); }
  }
  if (state.route === 'home') render(); else go('home'); // Start always goes to Home
  if (wzSteps().includes('past') && wz.past !== 'leave') { openOrganize(wz.past); return; }
  setTimeout(() => $('#hn-text')?.focus(), 50);
}
/** Page counter: one "opened" on page change, one "minute" per minute while the page is open and visible (embedded panes don't count) */
let usagePage = null;
function noteUsage(minute = false) {
  if (EMBED || !state.token || !state.data?.settings?.telemetry?.active) return;
  const page = state.route === 'warroom' && ['list', 'board'].includes(state.wrProj) ? `warroom:${state.wrProj}` : state.route === 'plan' ? `plan:${state.planCol}` : isAddon(state.route) ? `addon:${state.route}` : state.route;
  const send = (body) => api('/api/usage', { method: 'POST', body }).catch(() => {});
  if (page !== usagePage) { usagePage = page; send({ page }); }
  if (minute) send({ page, minute: true });
}
setInterval(() => { if (!document.hidden) noteUsage(true); }, 60_000);

// ---------- Devices: connecting a phone, tablet or another computer (Settings → Devices); the main sign-in key keeps working too ----------
const DEVICE_ACTIVE = 3 * 60 * 1000; // last seen is written at most once a minute; an open app sends a request every 30 s
function devicesSec() {
  const dv = state.devices;
  const rows = !dv ? '<div class="st-row"><div class="loading">Loading…</div></div>'
    : dv.devices.length ? dv.devices.map((x) => {
      const on = x.last_seen && Date.now() - x.last_seen < DEVICE_ACTIVE;
      return `<div class="st-row"><span class="st-dv">${icon(/iPhone|iPad|Android/.test(x.name) ? 'phone' : 'laptop')}</span>
        <div class="st-main"><b>${esc(x.name)}</b><small>${x.id === dv.current ? 'This device · ' : ''}Added ${ago(x.created_at)}${addedBy(x.added_by)}</small></div>
        <span class="status ${on ? 'online' : 'offline'}"><span class="dot"></span>${on ? 'Active now' : `Seen ${ago(x.last_seen) || 'never'}`}</span>
        <button class="btn sm ghost st-danger" type="button" data-act="device-remove" data-id="${x.id}">Remove</button></div>`;
    }).join('')
      : `<div class="st-row st-empty"><p>No phone or other computer yet. Scan a QR code with a phone or tablet, or type a short code on another computer. No key to copy.</p><button class="btn sm" type="button" data-act="device-pair">${icon('phone', 'sm')}Connect a device</button></div>`;
  const tsOff = dv && dv.tailscale === false ? `<div class="st-row ts-off-row">${icon('alert', 'sm')}<p><b>Tailscale is ${dv.tailscale_app === false ? 'not installed' : 'off'} on this Mac.</b> Turn it on to connect a phone or another computer.</p><button class="btn sm" type="button" data-act="device-pair">How</button></div>` : '';
  return `<section class="st-panel" id="dev-sec">
    <div class="st-ph"><div><b>Connected devices</b><small>Each one has its own key: remove a lost phone without signing out anywhere else. A connected device can connect another one.</small></div></div>
    ${tsOff}${rows}
    <div class="st-foot"><span>This Mac signs in by itself; browsers signed in with the key from <code>~/.ai-office/token</code> are not listed. A device not used for 30 days is signed out.</span></div>
  </section>`;
}
/** Who added the device: 'mac', 'key' or the adding device's name (empty in old records) */
const addedBy = (by) => (!by ? '' : by === 'mac' ? ' from this Mac' : by === 'key' ? ' with the sign-in key' : ` from ${esc(by)}`);
async function loadDevices() {
  try { state.devices = await api('/api/devices'); } catch { return; }
  const el = $('#dev-sec');
  if (el) el.outerHTML = devicesSec();
}
// The main key is in Settings → Privacy & security: hidden, with Show / Copy. Not shown on a connected device (the server won't give it either, GET /api/token → 403).
function signInKeyHTML() {
  const k = state.keyInfo;
  const ph = `<div class="st-ph"><div><b>Sign-in key</b><small>For browsers that are not on this Mac and not connected with a code. This Mac opens without it.</small></div></div>`;
  if (!k) { if (!state.keyLoading) loadKeyInfo(); return `<section class="st-panel">${ph}</section>`; }
  if (k.device) return `<section class="st-panel">${ph}<div class="st-row"><p class="hint">To see or change the key, open Settings → Privacy & security on your Mac.</p></div></section>`;
  return `<section class="st-panel">${ph}<div class="st-row st-key"><code class="key-val" id="key-val">${state.keyShown ? esc(k.token) : '•'.repeat(20)}</code>
    <button class="btn sm ghost" type="button" data-act="key-show">${icon('eye', 'sm')}${state.keyShown ? 'Hide' : 'Show'}</button>
    <button class="btn sm ghost" type="button" data-act="key-copy">${icon('copy', 'sm')}Copy</button>
    <button class="btn sm" type="button" data-act="rotate-key">Change sign-in key</button></div></section>`;
}
async function loadKeyInfo() {
  state.keyLoading = true;
  try { state.keyInfo = { token: (await api('/api/token')).token }; } catch (e) { if (e.status === 403) state.keyInfo = { device: true }; } finally { state.keyLoading = false; }
  if (state.keyInfo && state.route === 'connections' && state.connTab === 'security') render();
}
let keyHide = null;
function showKey(on) {
  state.keyShown = on; render();
  clearTimeout(keyHide);
  if (on) keyHide = setTimeout(() => { state.keyShown = false; if (state.route === 'connections') render(); }, 30_000); // don't leave it shown
}
async function copyKey() {
  const t = state.keyInfo?.token; if (!t) return;
  try { await navigator.clipboard.writeText(t); toast('Sign-in key copied'); }
  catch { // http://<mac-name> is not a secure context, no clipboard: show and select
    showKey(true);
    const el = $('#key-val'); const r = document.createRange(); r.selectNodeContents(el); const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r);
    toast('Selected; copy it now');
  }
}

// Changing the sign-in key: in a confirmation window (the button used to need two clicks; the growing label shifted it from under the cursor)
async function sheetRotateKey() {
  const head = sheetHead('Change the sign-in key?');
  openSheet(`${head}<div class="sheet-body"><p class="muted">Loading…</p></div>`);
  if (!state.devices) await loadDevices();
  const n = state.devices?.devices.length || 0;
  openSheet(`${head}<div class="sheet-body"><ul class="rotate-list">
      <li>A new key replaces the one in <code>~/.ai-office/token</code>. The old one stops working everywhere.</li>
      <li>${n ? `<b>${n} connected device${n === 1 ? ' is' : 's are'}</b> signed out and need${n === 1 ? 's' : ''} a new code from Connect a device.` : 'No devices are connected, so nothing else is signed out.'}</li>
      <li>Open file links stop working. This Mac stays signed in.</li></ul></div>
    <div class="sheet-foot"><button class="btn ghost" type="button" data-close>Cancel</button><button class="btn danger" type="button" data-act="rotate-key-go" id="rotate-go">Change key</button></div>`);
}
async function rotateKey() {
  const b = $('#rotate-go'); if (b) { b.disabled = true; b.textContent = 'Changing…'; }
  try {
    const r = await api('/api/token/rotate', { method: 'POST' });
    state.token = r.token; store.set('aio-token', r.token); state.keyInfo = { token: r.token }; state.keyShown = false; render();
    openSheet(`${sheetHead('Sign-in key changed')}<div class="sheet-body"><p>${icon('check', 'sm')} The new key is in <code>~/.ai-office/token</code> (<code>ai-office token</code> prints it). Connect your other devices again with a new code.</p></div>
      <div class="sheet-foot"><button class="btn primary" type="button" data-close>Done</button></div>`);
    loadDevices();
  } catch (er) {
    if (b) { b.disabled = false; b.textContent = 'Change key'; }
    toast(er.message, false);
  }
}

/** Tailscale off (or not installed): the phone can reach this Mac only via Tailscale; Try again after turning it on */
function sheetTailscaleOff(installed) {
  openSheet(`${sheetHead('Turn on Tailscale first')}<div class="sheet-body ts-off">
      <div class="ts-off-note">${icon('alert', 'sm')}<span>Tailscale is ${installed ? 'off' : 'not installed'} on this Mac. Your phone reaches AI Office only through Tailscale, so a code would not work yet.</span></div>
      <ol class="pair-steps">${installed
        ? '<li><b>On this Mac:</b> click the Tailscale icon in the menu bar and turn it on (Connect).</li>'
        : '<li><b>On this Mac:</b> install Tailscale from <a href="https://tailscale.com/download" target="_blank" rel="noopener">tailscale.com/download</a>, open it and sign in.</li>'}
        <li><b>On the phone or other computer:</b> install Tailscale and sign in with the same account.</li>
        <li>Come back here and press <b>Try again</b>.</li></ol>
    </div>
    <div class="sheet-foot"><button class="btn ghost" type="button" data-close>Close</button><button class="btn primary" type="button" data-act="device-pair">Try again</button></div>`);
  loadDevices();
}
let pairRun = 0;
async function sheetPair() {
  const run = ++pairRun;
  const head = sheetHead('Connect a device', 'A phone, tablet or another computer. It needs Tailscale on, in the same tailnet.');
  openSheet(`${head}<div class="sheet-body"><p class="muted">Making a code…</p></div>`);
  // First check whether Tailscale is on (the server checks right then): if off, show how to turn it on instead of a code
  const dv = await api('/api/devices').catch(() => null);
  if (run !== pairRun || !$('#sheet-root .sheet')) return;
  if (dv) { state.devices = dv; if (!dv.tailscale) { sheetTailscaleOff(dv.tailscale_app); return; } }
  let p;
  try { p = await api('/api/devices/pair', { method: 'POST' }); } catch (e) { p = { error: e.message }; }
  if (run !== pairRun || !$('#sheet-root .sheet')) return; // turned off or back on in the meantime
  if (/Tailscale is off/.test(p.error || '')) { sheetTailscaleOff(dv?.tailscale_app ?? true); return; }
  if (p.error) { openSheet(`${head}<div class="sheet-body"><p>${esc(p.error)}</p></div><div class="sheet-foot"><button class="btn" type="button" data-close>Close</button></div>`); return; }
  const code = `${p.code.slice(0, 4)}-${p.code.slice(4)}`;
  openSheet(`${head}<div class="sheet-body pair-body">
      <div class="pair-qr">${p.svg}</div>
      <div class="pair-code" id="pair-code">${esc(code)}</div>
      <ol class="pair-steps"><li><b>Phone or tablet:</b> point the camera at the QR code and tap the link. AI Office opens, already signed in. Share → Add to Home Screen to use it like an app.</li>
        <li><b>Computer:</b> open <code>${esc(p.address)}</code> and type the code.</li></ol>
      <p class="muted pair-left" id="pair-left"></p>
      <details class="pair-url"><summary>Send the link instead</summary><p>Open it on the other device, for example after AirDrop or a message to yourself: <code id="pair-link">${esc(p.url)}</code></p>
        <button class="btn sm" type="button" data-act="copy-pair-link">${icon('copy', 'sm')}Copy link</button></details>
    </div>
    <div class="sheet-foot" id="pair-foot"><button class="btn ghost" type="button" data-close>Close</button></div>`);
  // While the window stays open: countdown and whether the code was used (stops when the window closes)
  const tick = async () => {
    if (run !== pairRun || !$('#pair-left')) return;
    const s = await api(`/api/devices/pair/${encodeURIComponent(p.code)}`).catch(() => null);
    const left = $('#pair-left');
    if (run !== pairRun || !left) return;
    if (s?.status === 'paired') {
      openSheet(`${sheetHead('Device connected')}<div class="sheet-body"><p>${icon('check', 'sm')} <b>${esc(s.device?.name || 'Device')}</b> is signed in. You can remove it any time under Settings → Devices.</p></div>
        <div class="sheet-foot"><button class="btn primary" type="button" data-close>Done</button></div>`);
      loadDevices();
      return;
    }
    const ms = (p.expires || 0) - Date.now();
    if (s?.status === 'expired' || ms <= 0) {
      left.textContent = 'This code has expired.';
      $('.pair-qr')?.classList.add('off'); $('#pair-code')?.classList.add('off');
      $('#pair-foot').innerHTML = `<button class="btn ghost" type="button" data-close>Close</button><button class="btn primary" type="button" data-act="device-pair">New code</button>`;
      return;
    }
    left.textContent = `The code works once and expires in ${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}.`;
    setTimeout(tick, 1500);
  };
  tick();
}

async function saveWorkDir(value) {
  try {
    state.data.settings = await api('/api/settings', { method: 'PATCH', body: { work_dir: value } });
    toast(value ? 'Home folder saved' : 'Home folder cleared');
    refreshSoon();
    render();
  } catch (e) { toast(e.message, false); }
}

// ---------- Guide: one card per screen, at most three lines ----------
// ---------- Guide: live getting-started steps, "How do I…?" (Show me jumps to the screen), illustrated screen cards, What's new, shortcuts; search filters all ----------
const GUIDE_HOW = [
  { q: 'Start something without opening a window', a: 'Type the task in the box on <b>Home</b>, pick the model and folder, press <kbd>⌘</kbd><kbd>↵</kbd>.', go: 'home', k: 'new task home start composer' },
  { q: 'Approve or answer from my phone', a: 'Connect your phone once (<b>Settings → Devices → Connect a device</b>). <b>Home</b> and <b>Workspace → Sessions</b> show Allow / Deny on every session that needs you.', act: 'device-pair', btn: 'Connect a device', k: 'phone mobile approve allow deny tailscale qr' },
  { q: 'Find something I worked on before', a: 'Press <b>Shared memory</b>: ask in plain words, or switch to <b>Search conversations</b>. <kbd>⌘K</kbd> searches session titles.', askmem: 'all', k: 'find search past earlier memory ask conversation' },
  { q: 'Let Claude Code and Codex remember my past work', a: 'Turn on <b>Shared memory</b>. Sessions anywhere on this Mac can then search your notes and past conversations.', act: 'mem-search', btn: 'Shared memory', k: 'shared memory mcp remember codex claude code' },
  { q: 'See what I have been working on', a: '<b>Memory → Memory Graph</b> maps your work into areas, systems, decisions and open work, each with its source.', act: 'guide-graph', k: 'graph map knowledge memory overview' },
  { q: 'See and undo what a session changed', a: '<b>Changes</b> in the session toolbar shows the diff; each turn has <b>Review</b> and <b>Rewind</b>.', act: 'guide-chat', k: 'changes diff review rewind undo git' },
  { q: 'Continue a session in Terminal or VS Code', a: 'In the session, <b>Open In</b> → <b>Terminal</b> continues the same conversation there; VS Code and Finder open its folder.', act: 'guide-chat', k: 'terminal vscode finder open continue' },
  { q: 'Give the same task to two models', a: 'In <b>New session</b>, turn on <b>Compare</b> and pick the models; their answers sit side by side.', act: 'new-task', btn: 'New session', k: 'compare two models side by side' },
  { q: 'Run a task on a schedule', a: '<b>Plan → Scheduled</b>: pick a session or write a prompt and set when it runs.', act: 'guide-sched', k: 'schedule cron daily recurring timer' },
  { q: 'Keep a long session fast', a: 'When a session grows, <b>New version</b> continues in a fresh one with a handover note; <b>Compact</b> shrinks it in place.', act: 'guide-chat', k: 'long slow tokens context compact new version' },
  { q: 'Leave work for later', a: 'Agents keep a “Later” list in each project; you find it in <b>Plan → Later</b> and on Home under <b>For agents</b>, and start any item with <b>Start</b>.', go: 'plan', k: 'later todo for agents backlog' },
  { q: 'Add my team’s own tools', a: '<b>Add-ons</b>: add your team’s git repository (or a folder), turn on what you need and pin it to the menu.', go: 'addons', k: 'add-ons addons plugin extension team tools dashboard repository' },
  { q: 'Find a page a session made', a: '<b>Artifacts</b> lists pages published to claude.ai and HTML pages your sessions wrote, with their project and session.', go: 'artifacts', k: 'artifact page html publish claude.ai' },
  { q: 'Fix “signed out” or “Please run /login”', a: 'Claude sign-ins expire now and then. In Terminal run <code>claude auth login</code> (or open <code>claude</code> and type <code>/login</code>), sign in in the browser, then press <b>Check again</b> in <b>Settings → Accounts</b> and send your message again. Nothing is lost.', act: 'acct-settings', btn: 'Settings → Accounts', k: 'signed out sign in login logged expired token 401 auth authentication account claude codex refresh' },
  { q: 'Use a Claude skill in ChatGPT too', a: 'In <b>Skills</b>, turn the skill on for the other tool. It is linked, or that tool gets its own version when it needs one.', go: 'skills', k: 'skills codex chatgpt gemini kimi share link' },
  { q: 'Preview a page or dev server on my phone', a: 'A session that writes a page shows <b>Preview</b>; a running dev server shows <b>Share preview</b> for your devices.', act: 'guide-chat', k: 'preview dev server vite share phone' },
];
const GUIDE_SCREENS = [
  { icon: 'home', t: 'Home', go: 'home', art: 'home', d: 'What needs you, what is running, your projects and to-dos, and a box to start the next task.' },
  { icon: 'panes', t: 'Workspace', go: 'war-all', art: 'warroom', d: 'Every session in one list, the ones that need you on top with their buttons. Tabs for Projects, Sessions and Archived. <kbd>N</kbd> opens the next one waiting.' },
  { icon: 'folder', t: 'Projects', go: 'projects', art: 'projects', d: 'In Workspace: every project as a card, and each project on its own page with its sessions, folder, memory, Later list, scheduled tasks and artifacts.' },
  { icon: 'todo', t: 'Plan', go: 'plan', art: 'plan', d: 'What comes next, before it becomes a session: your to-dos, what agents left for later, and tasks that run on a schedule.' },
  { icon: 'session', t: 'Chat', go: 'session', art: 'chat', d: 'One session: messages, approvals, changes, previews and the tools around it.' },
  { icon: 'panes', t: 'Grid', go: 'grid', art: 'grid', d: 'Watch and drive up to four sessions side by side. Open it from the Grid button in a session’s header.' },
  { icon: 'layers', t: 'Memory', go: 'memory', art: 'memory', d: 'Your assistants’ notes per project (Memory Files) and a map of your work (Memory Graph).' },
  { icon: 'bolt', t: 'Skills', go: 'skills', art: 'skills', d: 'The skills your AI tools can use, read from their own folders; turn one on for another tool.' },
  { icon: 'artifact', t: 'Artifacts', go: 'artifacts', art: 'artifacts', d: 'Pages your sessions made: published to claude.ai, or written as HTML in your folders.' },
  { icon: 'puzzle', t: 'Add-ons', go: 'addons', art: 'addons', d: 'Pages your team writes, from your own repository; pin them to the menu.' },
];
const GUIDE_NEW = [
  ['Workspace', 'War Room is now Workspace: Projects, Sessions and Archived as tabs, the sessions that need you on top. Session in the menu opens your last session; Grid opens from a session’s header.'],
  ['Add-ons', 'Your team’s own pages, loaded from your repository; pin the ones you use to the menu.'],
  ['Skills', 'Turn a skill on for every AI tool you use, not just the one it was written for.'],
  ['Artifacts', 'Every page your sessions published or wrote, in one place.'],
  ['War Room and Plan', 'War Room puts what needs you first and lists every session and project on the left; each project has its own page there; to-dos, Later and scheduled tasks live together in Plan.'],
  ['Memory Graph', 'A map of your work, built on request from your notes and conversations.'],
  ['Shared memory', 'One memory for Claude Code and Codex; ask it or search your past conversations.'],
  ['Home', 'Start a task right from Home; see what changed since you left.'],
];
const GUIDE_KEYS = [[['⌘', 'K'], 'Search sessions'], [['T'], 'Add a to-do'], [['N'], 'Next session that needs you'], [['/'], 'Search the board'], [['⌘', '↵'], 'Start or send'], [['Esc'], 'Close']];
/** Small schematic drawing of a screen (boxes only; colors from the theme) */
function guideArt(k) {
  const b = (x, y, w, h, c = '') => `<i class="ga-b ${c}" style="left:${x}%;top:${y}%;width:${w}%;height:${h}%"></i>`;
  const arts = {
    home: b(6, 10, 40, 8, 'ga-t') + b(6, 24, 88, 18, 'ga-s') + b(6, 48, 27, 16) + b(37, 48, 27, 16) + b(68, 48, 26, 16) + b(6, 70, 43, 22) + b(52, 70, 42, 22),
    projects: b(5, 10, 28, 36, 'ga-s') + b(36, 10, 28, 36) + b(67, 10, 28, 36, 'ga-o') + b(5, 52, 28, 36) + b(36, 52, 28, 36, 'ga-w') + b(67, 52, 28, 36),
    plan: b(5, 10, 28, 82) + b(36, 10, 28, 82, 'ga-s') + b(67, 10, 28, 82, 'ga-w'),
    warroom: b(5, 10, 18, 82) + b(27, 10, 22, 26, 'ga-w') + b(53, 10, 22, 26, 'ga-o') + b(79, 10, 16, 26) + b(27, 40, 22, 26, 'ga-o') + b(53, 40, 22, 26) + b(79, 40, 16, 26, 'ga-n') + b(27, 70, 22, 22) + b(53, 70, 22, 22, 'ga-w'),
    chat: b(6, 8, 60, 8, 'ga-t') + b(40, 24, 50, 10, 'ga-s') + b(6, 40, 70, 8) + b(6, 52, 60, 8) + b(6, 64, 76, 12, 'ga-o') + b(6, 82, 88, 10),
    grid: b(5, 8, 43, 40) + b(52, 8, 43, 40, 'ga-w') + b(5, 52, 43, 40, 'ga-o') + b(52, 52, 43, 40),
    memory: `<svg viewBox="0 0 100 60" preserveAspectRatio="none" class="ga-svg"><path d="M20 20L45 30L75 15M45 30L60 48M20 20L25 45M75 15L80 40"/><circle cx="20" cy="20" r="4" class="c1"/><circle cx="45" cy="30" r="5" class="c2"/><circle cx="75" cy="15" r="4" class="c3"/><circle cx="60" cy="48" r="3" class="c1"/><circle cx="25" cy="45" r="3" class="c2"/><circle cx="80" cy="40" r="3" class="c3"/></svg>`,
    artifacts: b(5, 10, 28, 38, 'ga-s') + b(36, 10, 28, 38) + b(67, 10, 28, 38, 'ga-n') + b(5, 54, 28, 38) + b(36, 54, 28, 38, 'ga-w') + b(67, 54, 28, 38),
    addons: b(5, 10, 18, 82) + b(27, 10, 68, 30, 'ga-s') + b(27, 46, 32, 46, 'ga-w') + b(63, 46, 32, 46, 'ga-n'),
    skills: b(5, 10, 22, 82) + b(31, 10, 64, 10, 'ga-t') + b(31, 26, 30, 14) + b(65, 26, 30, 14) + b(31, 46, 30, 14) + b(65, 46, 30, 14, 'ga-s') + b(31, 66, 30, 14) + b(65, 66, 30, 14),
  };
  return `<div class="ga">${arts[k] || ''}</div>`;
}
/** Getting-started steps: live status (account, first session, Shared memory, phone) */
function guideSteps() {
  if (!state.memSearch && !memSearchLoading) { memSearchLoading = true; loadMemSearch().finally(() => { memSearchLoading = false; if (state.route === 'guide') paintGuide(); }); }
  if (!state.devices) loadDevices().then(() => { if (state.route === 'guide') paintGuide(); });
  loadTodos();
  const acc = (state.data?.accounts || []).some((a) => a.enabled), ses = (state.data?.sessions || []).length > 0;
  const steps = [
    { done: acc, t: 'Add a model account', d: 'Claude, ChatGPT, Gemini or Kimi, with a subscription or an API key.', btn: `<button class="btn sm primary" type="button" data-go="connections">Add account</button>` },
    { done: !!workDir(), t: 'Set your home folder', d: workDir() ? `New projects go in ${esc(home(workDir()))}.` : 'Where you keep your work; new projects get a folder inside it.', btn: `<button class="btn sm" type="button" data-browse="wd-pick">Choose…</button><input type="hidden" id="wd-pick" value="">` },
    { done: ses, t: 'Start a session', d: 'Code works in a folder; Chat just talks.', btn: `<button class="btn sm${acc ? ' primary' : ''}" type="button" data-act="new-task">New session</button>` },
    { done: (state.todos || []).length > 0, t: 'Add a to-do', d: 'Your own task list. Press <kbd>T</kbd> anywhere to add one.', btn: `<button class="btn sm" type="button" data-act="todo-quick">Add a to-do</button>`, wait: !state.todos },
    { done: !!state.memSearch?.on, t: 'Turn on shared memory', d: 'Claude Code and Codex find your past work.', btn: `<button class="btn sm" type="button" data-act="mem-search">Turn on</button>`, wait: !state.memSearch },
    { done: ['on', 'old'].includes(laterRuleState()), t: 'Turn on the Later list', d: 'Agents note what you leave for later in each project.', btn: `<button class="btn sm" type="button" data-act="later-rule">Turn on</button>`, wait: laterRuleState() === null },
    { done: !!(state.devices?.devices?.length || state.devices?.current), t: 'Connect your phone', d: 'Follow and approve from anywhere.', btn: `<button class="btn sm" type="button" data-act="device-pair">Connect</button>`, wait: !state.devices },
  ];
  const n = steps.filter((x) => x.done).length;
  return `<section class="panel gd-start"><div class="gd-start-h"><div><h2>${n === steps.length ? 'You’re all set' : 'Get set up'}</h2><p>${n} of ${steps.length} done</p></div><div class="gd-bar"><i style="width:${n / steps.length * 100}%"></i></div></div>
    <div class="gd-steps">${steps.map((x, i) => `<div class="gd-step${x.done ? ' done' : ''}"><span class="gd-n">${x.done ? icon('check', 'sm') : i + 1}</span><div><b>${x.t}</b><small>${x.d}</small>${x.done || x.wait ? '' : `<span class="gd-step-act">${x.btn}</span>`}</div></div>`).join('')}</div></section>`;
}
const gdHead = (ic, c) => `<span class="hm-ico" style="--c:${c}">${icon(ic)}</span>`;
const guideHit = (q, ...parts) => !q || parts.join(' ').toLowerCase().replace(/<[^>]+>/g, '').includes(q);
function guideBody() {
  const q = (state.guideQ || '').trim().toLowerCase();
  const how = GUIDE_HOW.filter((h) => guideHit(q, h.q, h.a, h.k));
  const scr = GUIDE_SCREENS.filter((g) => guideHit(q, g.t, g.d));
  const nw = GUIDE_NEW.filter(([t, d]) => guideHit(q, t, d));
  const keys = GUIDE_KEYS.filter(([k, d]) => guideHit(q, k.join(' '), d));
  const show = (h) => h.go ? `data-go="${h.go}"` : h.askmem ? `data-askmem="${h.askmem}"` : `data-act="${h.act}"`;
  if (!how.length && !scr.length && !nw.length && !keys.length) return `<p class="gd-empty">Nothing matches “${esc(state.guideQ)}”.</p>`;
  return `${q ? '' : guideSteps()}
    ${scr.length ? `<section class="gd-sec"><h2>${gdHead('panes', '#0284c7')}The screens</h2><div class="gd-screens">${scr.map((g) => `<button type="button" class="gd-scr" data-go="${g.go}">${guideArt(g.art)}<span class="gd-st">${icon(g.icon, 'sm')}<b>${g.t}</b></span><small>${g.d}</small></button>`).join('')}</div></section>` : ''}
    ${how.length ? `<section class="gd-sec"><h2>${gdHead('book', '#14b8a6')}How do I…?</h2><div class="gd-how">${how.map((h) => `<div class="gd-q"><b>${h.q}</b><p>${h.a}</p><button class="btn sm ghost" type="button" ${show(h)}>${h.btn || 'Show me'} ›</button></div>`).join('')}</div></section>` : ''}
    <div class="gd-two">
      ${nw.length ? `<section class="gd-sec"><h2>${gdHead('sparkles', '#6366f1')}What’s new</h2><div class="panel gd-list">${nw.map(([t, d]) => `<div><span class="gd-dot"></span><b>${t}</b><small>${d}</small></div>`).join('')}</div></section>` : ''}
      ${keys.length ? `<section class="gd-sec"><h2>${gdHead('bolt', '#06b6d4')}Shortcuts</h2><div class="panel gd-keys">${keys.map(([k, d]) => `<div><span>${k.map((x) => `<kbd>${x}</kbd>`).join('')}</span><small>${d}</small></div>`).join('')}</div></section>` : ''}
    </div>`;
}
function paintGuide() { const el = $('#guide-body'); if (el) el.innerHTML = guideBody(); }
function viewGuide() {
  return `<div class="wr navy wr-guidepage gd"><header class="wr-head"><div class="wr-brand"><span class="wr-mark">${icon('book')}</span><div><h1>Guide</h1><small class="hide-mobile">How AI Office works, and how to get things done.</small></div></div>
      <label class="gd-find">${icon('search', 'sm')}<input id="guide-q" type="search" placeholder="Search the guide…" value="${esc(state.guideQ || '')}" aria-label="Search the guide" autocomplete="off"></label>
      <span class="wr-acts"><button class="btn ghost sm" type="button" data-act="welcome-again">${icon('sparkles', 'sm')}Show the welcome again</button></span></header>
    <div id="guide-body" class="gd-body">${guideBody()}</div>
  </div>`;
}

// ---------- Artifacts (server: /api/artifacts, artifacts.js): those published on claude.ai, local pages saved by Preview and
// those in imported claude.ai chats (link goes to the chat, preview is the latest content in the export); no model ----------
state.artQ = ''; state.artProj = '';
let artLoading = false;
async function loadArtifacts(force = false) {
  if (artLoading || (!force && state.artifacts && Date.now() - state.artifactsAt < 30_000)) return;
  artLoading = true;
  try { state.artifacts = await api(`/api/artifacts${force ? '?fresh=1' : ''}`); state.artifactsAt = Date.now(); } catch (e) { state.artifacts = state.artifacts || { items: [], error: e.message }; }
  artLoading = false;
  if (state.route === 'artifacts') paintArtifacts();
  else if (state.route === 'project' && project(state.projectId)) { const el = $('#wr-pj-side'); if (el) keepPanelScroll(el, () => { el.innerHTML = wrProjSide(state.projectId); }); }
}
const artWhen = (t) => (t ? ago(t) : '');
function artCard(a, compact = false) {
  const p = project(a.session?.project), local = a.local, chat = a.kind === 'chat';
  const kindName = a.kind === 'claude' ? 'claude.ai' : chat ? 'claude.ai chat' : 'Local page';
  const kind = `<span class="art-kind ${a.kind === 'page' ? 'local' : 'claude'}">${kindName}</span>`;
  const acts = [
    a.url ? `<a class="btn sm${compact ? ' ghost' : ' primary'}" href="${esc(a.url)}" target="_blank" rel="noopener"${chat ? ' data-tip="Open the chat this was made in"' : ''}>${icon('ext', 'sm')}${chat ? 'Open in claude.ai' : 'Open'}</a>` : '',
    chat ? `<button class="btn sm ghost" type="button" data-artchat="${esc(a.key)}">${icon(a.type === 'text/html' || a.type === 'image/svg+xml' || a.type === 'text/markdown' ? 'globe' : 'code', 'sm')}Preview</button>` : '',
    local ? `<button class="btn sm${a.url || compact ? ' ghost' : ' primary'}" type="button" data-artpv="${esc(local.sid)}" data-vid="${esc(local.vid)}" data-title="${esc(a.title)}">${icon('globe', 'sm')}Preview</button>` : '',
    a.session?.office_id ? `<button class="btn sm ghost" type="button" data-session="${esc(a.session.office_id)}">Session</button>` : a.session?.id && !chat ? `<button class="btn sm ghost" type="button" data-memconv="${esc(a.session.id)}">Conversation</button>` : '',
  ].join('');
  if (compact) return `<div class="art-row"><span class="art-ic">${icon(a.kind === 'claude' ? 'artifact' : 'file', 'sm')}</span><span class="art-main"><b title="${esc(a.title)}">${esc(a.title)}</b><small>${kindName} · ${esc(artWhen(a.at))}</small></span><span class="art-acts">${acts}</span></div>`;
  return `<article class="art-card">
    <div class="art-top">${kind}${p ? `<span class="art-proj">${pjLogo(p, 'nav-logo')}${esc(p.name)}</span>` : ''}<span class="spacer"></span><small>${esc(artWhen(a.at))}</small></div>
    <h3 title="${esc(a.title)}">${esc(a.title)}</h3>
    ${a.description ? `<p>${esc(a.description)}</p>` : ''}
    <div class="art-meta">${a.session?.title ? `<span title="${esc(a.session.title)}">${icon('chat', 'sm')}${esc(a.session.title)}</span>` : ''}${a.file ? `<span class="mono" title="${esc(a.file)}">${esc(base(a.file))}</span>` : ''}${chat && a.type_label ? `<span>${esc(a.type_label)}</span>` : ''}${a.versions > 1 ? `<span>${a.versions} versions</span>` : ''}</div>
    <div class="art-acts">${acts}</div>
  </article>`;
}
function artFiltered() {
  const d = state.artifacts; if (!d) return null;
  const q = (state.artQ || '').trim().toLocaleLowerCase('tr').replace(/ı/g, 'i');
  return d.items.filter((a) => (!state.artProj || (state.artProj === '__none' ? !project(a.session?.project) : a.session?.project === state.artProj))
    && (!q || `${a.title} ${a.description || ''} ${a.file || ''} ${a.session?.title || ''} ${project(a.session?.project)?.name || ''}`.toLocaleLowerCase('tr').replace(/ı/g, 'i').includes(q)));
}
function artBodyHTML() {
  const d = state.artifacts;
  if (!d) { loadArtifacts(); return '<div class="dim">Loading…</div>'; }
  const list = artFiltered();
  const note = (d.shared ? '' : `<div class="mm-banner">${icon('layers', 'sm')}<span>Showing artifacts from AI Office sessions. Turn on shared memory to include the ones made in Terminal, VS Code and the desktop app.</span><button class="btn sm" type="button" data-act="mem-search">Turn on</button></div>`)
    + (d.chats_imported ? '' : `<div class="mm-banner">${icon('artifact', 'sm')}<span>Made artifacts in claude.ai chats? Export your data on claude.ai (Settings → Privacy → Export data) and add <code>conversations.json</code> here. They show up with a link to their chat.</span><button class="btn sm" type="button" data-act="art-import">Add claude.ai chats</button></div>`);
  if (!d.items.length) return `${note}<div class="panel panel-pad art-empty"><h3>No artifacts yet</h3><p class="dim">When Claude publishes a page to claude.ai (an artifact), or a session writes an HTML page in your folders, it shows up here with its project and session.</p></div>`;
  return `${note}<div class="art-count dim">${list.length === d.items.length ? `${d.items.length} ${d.items.length === 1 ? 'artifact' : 'artifacts'}` : `${list.length} of ${d.items.length}`}${d.chats_imported ? ` · <button class="linkish" type="button" data-act="art-import" data-tip="claude.ai chats come from your data export; add a newer one to see new artifacts">${icon('upload', 'sm')}Add a newer claude.ai export</button>` : ''}</div>
    ${list.length ? `<div class="art-grid">${list.map((a) => artCard(a)).join('')}</div>` : '<p class="dim">Nothing matches this filter.</p>'}`;
}
function paintArtifacts() { const el = $('#art-body'); if (el) el.innerHTML = artBodyHTML(); }
function viewArtifacts() {
  loadArtifacts();
  const ps = (state.data?.projects || []).filter((p) => !state.data.archivedProjects?.some((a) => a.id === p.id));
  return `<div class="wr navy wr-mempage wr-artpage"><header class="wr-head"><div class="wr-brand"><span class="wr-mark">${icon('artifact')}</span><div><h1>Artifacts</h1><small class="hide-mobile">Pages your assistants made: published to claude.ai, or written as HTML in your folders.</small></div></div>
    <label class="mem-search art-search">${icon('search', 'sm')}<input id="art-q" type="search" placeholder="Search artifacts…" value="${esc(state.artQ)}" aria-label="Search artifacts" autocomplete="off"></label>
    <label class="art-psel"><select id="art-proj" aria-label="Project"><option value="">All projects</option>${ps.map((p) => `<option value="${p.id}" ${state.artProj === p.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}<option value="__none" ${state.artProj === '__none' ? 'selected' : ''}>Not in a project</option></select></label>
    <span class="wr-acts"><a class="btn ghost sm" href="https://claude.ai/artifacts" target="_blank" rel="noopener" data-tip="Everything you made in claude.ai">${icon('ext', 'sm')}<span class="hide-mobile">claude.ai artifacts</span></a><button class="btn ghost sm" type="button" data-act="art-refresh">${icon('refresh', 'sm')}Refresh</button><input hidden type="file" id="art-upload" accept=".json,application/json"></span></header>
    <div class="art-page" id="art-body">${artBodyHTML()}</div></div>`;
}
/** In the project page's side panel: that project's latest artifacts */
function artBox(pid) {
  if (!state.artifacts) loadArtifacts();
  const items = (state.artifacts?.items || []).filter((a) => a.session?.project === pid);
  const body = !state.artifacts ? '<div class="dim" style="font-size:13px">Loading…</div>'
    : items.length ? `<div class="art-rows">${items.slice(0, 5).map((a) => artCard(a, true)).join('')}</div>`
    : `<p class="dim art-none">No artifacts in this project yet. Pages Claude publishes to claude.ai, or HTML pages a session writes, show up here.${state.artifacts.shared ? '' : ' Turn on shared memory to include sessions from Terminal and VS Code.'}</p>`;
  return `<section class="panel panel-pad proj-box wr-ps" id="wr-artbox"><div class="section-title"><h2>Artifacts</h2>${items.length ? `<span class="dim">${items.length}</span>` : ''}<span class="spacer"></span><button class="linkish" type="button" data-artall="${esc(pid)}">All ›</button></div>
    ${body}</section>`;
}
/** Downloadable version of the artifact in the preview (last opened; Download button) */
const ART_EXT = { 'text/html': 'html', 'image/svg+xml': 'svg', 'text/markdown': 'md', 'application/vnd.ant.react': 'jsx', 'application/vnd.ant.mermaid': 'mmd', 'application/vnd.ant.code': 'txt' };
const artFileName = (title, ext) => { const n = String(title || 'artifact').replace(/[^\p{L}\p{N} ._-]/gu, '').trim().slice(0, 100) || 'artifact'; return n.toLowerCase().endsWith(`.${ext}`) ? n : `${n}.${ext}`; };
document.addEventListener('click', (e) => {
  if (!e.target.closest?.('[data-artdl]')) return;
  if (!state.artDl) { toast('Still loading…', false); return; }
  saveFile(state.artDl.name, state.artDl.content, state.artDl.type);
});
/** Local page preview: the last saved version, in a sandboxed frame (same as the Preview panel) */
async function artPreview(sid, vid, title) {
  state.artDl = null;
  if (state.route === 'project' && state.projTab === 'art' && !matchMedia('(max-width: 860px)').matches) { // on the project tab: panel on the right
    state.pjArtPv = { sid, vid, title };
    const el = $('#wr-pj-side'); if (el) el.innerHTML = wrProjSide(state.projectId);
    try {
      const v = await api(`/api/sessions/${sid}/page-versions/${vid}`);
      const tag = v.base ? `<base href="${esc(new URL(v.base, location.href).href)}">` : '';
      const html = /<head[^>]*>/i.test(v.html) ? v.html.replace(/<head[^>]*>/i, (m) => m + tag) : tag + v.html;
      state.artDl = { name: v.name || artFileName(title, 'html'), content: v.html, type: 'text/html' };
      const box = $('#pj-artpv-body'); if (!box) return;
      box.innerHTML = '<iframe class="art-frame" title="Preview" sandbox="allow-scripts allow-popups allow-forms allow-modals"></iframe>';
      box.querySelector('iframe').srcdoc = html;
    } catch (e) { const box = $('#pj-artpv-body'); if (box) box.innerHTML = `<p class="dim" style="padding:14px">${esc(e.message)}</p>`; }
    return;
  }
  openSheet(`${sheetHead(esc(title || 'Preview'))}<div class="sheet-body art-pv"><div class="dim">Loading…</div></div><div class="sheet-foot"><button class="btn ghost" type="button" data-session="${esc(sid)}">Go to session</button><span class="spacer"></span><button class="btn ghost" type="button" data-artdl>${icon('download', 'sm')}<span>Download</span></button><button class="btn ghost" type="button" data-artfull>${icon('maximize', 'sm')}<span>Full screen</span></button><button class="btn" type="button" data-close>Close</button></div>`, { wide: true });
  try {
    const v = await api(`/api/sessions/${sid}/page-versions/${vid}`);
    const tag = v.base ? `<base href="${esc(new URL(v.base, location.href).href)}">` : '';
    const html = /<head[^>]*>/i.test(v.html) ? v.html.replace(/<head[^>]*>/i, (m) => m + tag) : tag + v.html;
    state.artDl = { name: v.name || artFileName(title, 'html'), content: v.html, type: 'text/html' };
    const box = $('.art-pv'); if (!box) return;
    box.innerHTML = '<iframe class="art-frame" title="Preview" sandbox="allow-scripts allow-popups allow-forms allow-modals"></iframe>';
    box.querySelector('iframe').srcdoc = html;
  } catch (e) { const box = $('.art-pv'); if (box) box.innerHTML = `<p class="dim">${esc(e.message)}</p>`; }
}

/** Artifact in a claude.ai chat: the latest content in the export. HTML/SVG in a sandboxed frame, Markdown as text, others (React, Mermaid, code) as code. */
async function artChatPreview(key) {
  state.artDl = null;
  const a = (state.artifacts?.items || []).find((x) => x.key === key);
  openSheet(`${sheetHead(esc(a?.title || 'Preview'), a ? `${esc(a.type_label || 'Artifact')} · ${esc(a.session?.title || '')}` : '')}<div class="sheet-body art-pv"><div class="dim">Loading…</div></div><div class="sheet-foot">${a?.url ? `<a class="btn ghost" href="${esc(a.url)}" target="_blank" rel="noopener">${icon('ext', 'sm')}Open in claude.ai</a>` : ''}<span class="spacer"></span><button class="btn ghost" type="button" data-artdl>${icon('download', 'sm')}<span>Download</span></button><button class="btn ghost" type="button" data-artfull>${icon('maximize', 'sm')}<span>Full screen</span></button><button class="btn" type="button" data-close>Close</button></div>`, { wide: true });
  try {
    const v = await api(`/api/artifacts/chat?key=${encodeURIComponent(key)}`);
    state.artDl = { name: artFileName(a?.title, ART_EXT[v.type] || 'txt'), content: v.content, type: v.type?.startsWith('application/vnd.ant') ? 'text/plain' : v.type || 'text/plain' };
    const box = $('.art-pv'); if (!box) return;
    if (v.type === 'text/html' || v.type === 'image/svg+xml') {
      box.innerHTML = '<iframe class="art-frame" title="Preview" sandbox="allow-scripts allow-popups allow-forms allow-modals"></iframe>';
      box.querySelector('iframe').srcdoc = v.type === 'image/svg+xml' ? `<!doctype html><body style="margin:0;display:grid;place-items:center;min-height:100vh">${v.content}</body>` : v.content;
    } else if (v.type === 'text/markdown') box.innerHTML = `<div class="art-md md">${md(v.content)}</div>`;
    else box.innerHTML = `<p class="art-pv-note dim">${v.type === 'application/vnd.ant.react' ? 'React component: it runs on claude.ai, here is its code.' : v.type === 'application/vnd.ant.mermaid' ? 'Mermaid diagram: it is drawn on claude.ai, here is its source.' : 'Code'}</p><pre class="art-code"><code>${esc(v.content)}</code></pre>`;
  } catch (e) { const box = $('.art-pv'); if (box) box.innerHTML = `<p class="dim" style="padding:14px">${esc(e.message)}</p>`; }
}

// ---------- Dialogs ----------
function openSheet(inner, { wide = false } = {}) {
  const root = $('#sheet-root');
  const open = root.querySelector('.sheet');
  if (open) {
    // Window already open: only replace its content (so the animation doesn't replay and the scroll position is kept)
    const body = open.querySelector('.sheet-body');
    const y = body ? body.scrollTop : 0;
    const focusId = document.activeElement?.id;
    open.className = `sheet ${wide ? 'wide' : ''}`;
    open.innerHTML = inner;
    const nb = open.querySelector('.sheet-body'); if (nb) nb.scrollTop = y;
    if (focusId && matchMedia('(min-width: 861px)').matches) document.getElementById(focusId)?.focus();
    return;
  }
  root.innerHTML = `<div class="scrim" data-close-scrim><div class="sheet ${wide ? 'wide' : ''}" role="dialog" aria-modal="true">${inner}</div></div>`;
  const f = root.querySelector('textarea, input:not([type=checkbox]):not([type=radio]), select');
  if (f && matchMedia('(min-width: 861px)').matches) f.focus();
}
const closeSheet = () => { const wasWz = !!$('#wz-sheet'); $('#sheet-root').innerHTML = ''; if (wz.open && !wasWz) setTimeout(paintWelcome, 0); }; // while the welcome is open, when another window (add account) closes, the wizard returns to its step
const sheetHead = (title, sub) => `<div class="sheet-head"><div><h2>${title}</h2>${sub ? `<p>${sub}</p>` : ''}</div><button class="btn icon sm ghost" type="button" data-close aria-label="Close">${icon('x', 'sm')}</button></div>`;

// New session
const draft = { accts: [], mode: 'agent', cwd: '', claudePerm: 'acceptEdits', codexSandbox: 'workspace-write', geminiMode: 'autoEdit', kimiMode: 'default', // new session default: edits without asking (no equivalent in Kimi)
  text: store.get('aio-new-text') || '', title: '', project: '', skill: '', skillCall: '', models: { claude: '', openai: '', gemini: '', kimi: '' } };
/** Folder suggestions: first the selected project's sessions, then recent sessions, then known folders (excluding temp folders). */
function recentFolders(projectId) {
  const ss = (state.data?.sessions || []).filter((s) => s.cwd && s.mode === 'agent' && !s.archived).sort((a, b) => b.updated_at - a.updated_at);
  const seen = new Set();
  const out = [];
  const push = (cwd) => { if (cwd && !seen.has(cwd) && !/^\/(private\/)?(tmp|var\/folders)\//.test(cwd)) { seen.add(cwd); out.push(cwd); } };
  if (projectId) ss.filter((s) => s.project_id === projectId).forEach((s) => push(s.cwd));
  ss.forEach((s) => push(s.cwd));
  (state.folders || []).forEach(push);
  return out;
}

/**
 * Warning if the chosen folder is not the project's main folder (doesn't block): Claude keeps separate memory per folder,
 * and the project's memory is collected in the main folder.
 */
function cwdWarn() {
  const p = project(draft.project);
  const main = p?.home?.path;
  const cwd = (draft.cwd || '').trim().replace(/\/+$/, '');
  if (!p || draft.mode !== 'agent' || !main || !cwd || cwd === home(main)) return '';
  const inside = (d) => cwd === home(d) || cwd.startsWith(`${home(d)}/`);
  const known = inside(main) || (p.places || []).some((x) => inside(x.path));
  return `${icon('alert', 'sm')}<span>${known ? `Claude keeps a separate memory for each folder. ${esc(p.name)}’s main folder is <code>${esc(home(main))}</code>.` : `Outside ${esc(p.name)}’s folders. Its memory and notes are in <code>${esc(home(main))}</code>.`}</span>`;
}
/** On phone a small button instead of the folder text field (the field must be 16px on iPhone and took a lot of space): name + parent folder, tap opens the folder picker */
const nsCwdPill = (c) => { const parent = c && c !== '~' ? c.replace(/\/[^/]+\/?$/, '') : ''; return `${icon('folder', 'sm')}<b>${esc(!c ? 'Choose a folder' : c === '~' ? 'Home (~)' : base(c) || c)}</b>${parent ? `<small>${esc(parent)}</small>` : ''}${icon('down', 'sm')}`; };
const paintNsCwdPill = () => { const el = $('#new-cwd-pill'); if (el) el.innerHTML = nsCwdPill(draft.cwd); };
const paintCwdWarn = () => { const el = $('#new-cwd-warn'); if (el) el.innerHTML = cwdWarn(); };
const paintNsSum = () => { const el = $('#new-sum'); if (el) el.innerHTML = nsSummary(); };
/**
 * Project memory status (cached; refreshed at most once a minute, one request at a time). onLoad is called when it arrives.
 * Only file dates are read, no model.
 */
const projMemWaiting = new Map(); // project -> callbacks to run when the request finishes (one request at a time)
function projMemFor(pid, onLoad) {
  const m = state.projMem?.[pid];
  if (m && Date.now() - (m.at || 0) <= 60_000) return m;
  const wait = projMemWaiting.get(pid);
  if (wait) { if (onLoad) wait.push(onLoad); return m; }
  projMemWaiting.set(pid, onLoad ? [onLoad] : []);
  api(`/api/projects/${pid}/memory`).then((r) => { state.projMem = { ...(state.projMem || {}), [pid]: { ...r, at: Date.now() } }; })
    .catch(() => {}).finally(() => { const fns = projMemWaiting.get(pid) || []; projMemWaiting.delete(pid); fns.forEach((fn) => fn()); });
  return m;
}
/** Suggestion if notes in the project's other folders changed since the last merge */
function memDueHtml(pid, label) {
  const m = state.projMem?.[pid];
  if (!m?.main || !m.new_since) return '';
  return `<div class="mem-due">${icon('layers', 'sm')}<span>${esc(syncState(m))}. Merge them into <code>${esc(home(m.main))}</code>${label}?</span><button class="btn sm" type="button" data-sync="${pid}">${label ? 'Merge first' : 'Merge'}</button></div>`;
}
function newMemNote() {
  const pid = draft.project;
  if (!pid || draft.mode !== 'agent') return '';
  projMemFor(pid, () => { const el = $('#new-memnote'); if (el && draft.project === pid) el.innerHTML = newMemNote(); });
  return memDueHtml(pid, ' first');
}
/** New session → Skill: that tool's enabled skills (global + the selected project's); project skills first */
function nsSkills(prov) {
  const ok = (state.skills || []).filter((it) => it.avail?.[prov] && (it.scope === 'general' || it.scope === draft.project)).sort((a, b) => a.name.localeCompare(b.name));
  return [ok.filter((it) => it.scope !== 'general'), ok.filter((it) => it.scope === 'general')];
}
/** The selected skill's invocation at the start of the message (Claude "/name", Codex "$name"…): when tool, project or skill changes, the old one is removed and the new one inserted */
function nsSyncSkill(prov) {
  const it = draft.skill ? state.skills?.find((x) => x.id === draft.skill) : null;
  const call = it && draft.mode === 'agent' && !draft.compare && it.avail?.[prov] && (it.scope === 'general' || it.scope === draft.project) ? it.avail[prov].call.trim() : '';
  if (!call) draft.skill = '';
  if (draft.skillCall === call) return;
  let t = draft.text || '';
  if (draft.skillCall && t.startsWith(draft.skillCall)) t = t.slice(draft.skillCall.length).replace(/^ /, '');
  draft.text = call ? `${call} ${t}` : t;
  draft.skillCall = call;
}
async function sheetNew() {
  const accounts = (state.data?.accounts || []).filter((a) => a.enabled);
  if (!state.skills) await loadSkills().catch(() => {});
  // Single account: no sending the same task to several models at once
  if (draft.accts.length !== 1 || !accounts.some((a) => a.id === draft.accts[0])) draft.accts = accounts[0] ? [accounts[0].id] : [];
  const provs = new Set(draft.accts.map((id) => acct(id)?.provider));
  const folders = state.folders || (state.folders = await api('/api/folders').catch(() => []));
  // Folder: if not changed by hand, the suggested folder (project folder, default folder + project name, or last session's folder)
  const sug = suggestedFolder(draft.project);
  if (!draft.cwdTouched) draft.cwd = home(sug.path);
  const recent = [...new Set([sug.path, ...recentFolders(draft.project)].filter(Boolean))];
  // Model list of the first selected account for each provider (cached)
  const models = {};
  for (const p of provs) {
    const first = draft.accts.find((id) => acct(id)?.provider === p);
    if (first) models[p] = await getModels(first);
  }
  const a = acct(draft.accts[0]);
  const p = a?.provider;
  const agent = draft.mode === 'agent';
  const perm = p && agent ? NS_PERM[p] : null;
  nsSyncSkill(p);
  const [pjSkills, genSkills] = p && agent && !draft.compare ? nsSkills(p) : [[], []];
  const skillSel = pjSkills.length || genSkills.length ? `<label class="ns-sel" title="Start with a skill: its call goes at the start of the message"><small>Skill</small><span class="pill-text"></span><select id="new-skill" aria-label="Skill"><option value="">No skill</option>${[[project(draft.project)?.name, pjSkills], ['General', genSkills]].filter(([, l]) => l.length).map(([g, l]) => `<optgroup label="${esc(g)}">${l.map((it) => `<option value="${it.id}" ${draft.skill === it.id ? 'selected' : ''}>${esc(it.name)}</option>`).join('')}</optgroup>`).join('')}</select></label>` : '';
  const nSel = 1 + (perm && !draft.compare ? 1 : 0) + (skillSel ? 1 : 0);
  // Order: who · message · project (skill, permission) · folder; choosing a project suggests a folder for it
  openSheet(`${sheetHead('New session')}
    <form class="sheet-body ns-body" id="new-form">
      <div class="ns-who">
        ${cmpSwitch(accounts)}${draft.compare ? cmpWho(accounts) : `<div class="ns-acct">
          <button type="button" class="tool-pill ns-acct-btn" data-nsacct aria-haspopup="listbox" aria-expanded="false" title="Who works on it">${a ? `${provMark(p)}<b>${esc(PROVIDERS[p].name)}${a.auth === 'api' ? ' API' : ''}</b>${nsAcctSub(a) ? `<small>${esc(nsAcctSub(a))}</small>` : ''}` : 'Add an account first'}</button>
          <div class="ns-menu" role="listbox" aria-label="Account" hidden>${nsAcctMenu(accounts)}</div>
        </div>
        ${p ? `<label class="tool-pill" title="Model">${icon('spark', 'sm')}<span class="pill-text"></span><select id="new-model-${p}" aria-label="Model">${modelOptions(models[p], draft.models[p])}</select></label>` : ''}`}
        <div class="seg ns-mode" role="group" aria-label="Mode"><button type="button" class="${agent ? 'on' : ''}" data-nmode="agent" title="Works in a folder with ${esc(PROVIDERS[p]?.agent || 'Claude Code / Codex')}">Code</button><button type="button" class="${agent ? '' : 'on'}" data-nmode="chat" title="Just talks; no folder, no tools">Chat</button></div>
      </div>
      <div class="ns-comp">
        <input class="ns-title" id="new-title" maxlength="120" placeholder="Title · optional" value="${esc(draft.title)}" autocomplete="off" aria-label="Title (optional)">
        <textarea id="new-text" placeholder="Ask anything, or describe a task…" aria-label="What should be done?">${esc(draft.text)}</textarea>
        <div class="ns-bar">${uplButton('new', 'btn sm ghost ns-attach').replace('</button>', 'Attach</button>')}${uplList('new')}<span class="ns-kb hide-mobile"><kbd>⌘</kbd><kbd>↵</kbd> to start</span></div>
      </div>
      <div class="ns-two ${nSel === 1 ? 'one' : nSel === 3 ? 'three' : ''}">
        ${(state.data?.projects || []).length ? `<label class="ns-sel">${project(draft.project) ? `<span class="pc-dot" style="background:${project(draft.project).color}"></span>` : ''}<small>Project</small><span class="pill-text"></span><select id="new-project" aria-label="Project"><option value="">No project</option>${state.data.projects.map((x) => `<option value="${x.id}" ${draft.project === x.id ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}<option value="__new">+ New project…</option></select></label>`
          : `<button class="ns-sel ns-newproj" type="button" data-act="ns-new-project" title="Group this session with related ones"><small>Project</small><span>${icon('plus', 'sm')}New project</span></button>`}
        ${skillSel}
        ${perm && !draft.compare ? `<label class="ns-sel" title="${esc(perm.hint)}"><small>${perm.label}</small><span class="pill-text"></span><select id="${perm.id}" aria-label="${esc(perm.hint)}">${Object.entries(perm.opts()).map(([k, l]) => `<option value="${k}" ${draft[perm.key] === k ? 'selected' : ''}>${l}</option>`).join('')}</select></label>` : ''}
      </div>
      ${agent ? `<div class="ns-where">
        <span class="path-row"><button type="button" class="ns-cwd-pill" id="new-cwd-pill" data-browse="new-cwd" title="Choose a folder">${nsCwdPill(draft.cwd)}</button><input class="input ns-path" id="new-cwd" list="folder-list" placeholder="${esc(workDir() ? `${home(workDir())}/…` : '~/code/…')}" value="${esc(draft.cwd)}" autocomplete="off" spellcheck="false" required aria-label="Folder on this Mac" title="${esc(draft.cwdTouched ? '' : `${sug.why}${insideWorkDir(sug.path) ? ' (created if missing)' : ''}`)}">${browseBtn('new-cwd')}</span>
        <datalist id="folder-list">${folders.map((f) => `<option value="${esc(home(f))}"></option>`).join('')}</datalist>
        ${recent.length ? `<span class="folder-chips"><span class="ns-why">Recent</span>${recent.slice(0, 6).map((f, i, all) => `<button type="button" class="chip folder-chip ${home(f) === draft.cwd ? 'on' : ''}" data-cwd="${esc(home(f))}" title="${esc(home(f))}">${esc(home(f) === '~' ? 'Home (~)' : all.some((g) => g !== f && base(g) === base(f)) ? f.split('/').slice(-2).join('/') : base(f))}</button>`).join('')}</span>` : ''}
        <span class="cwd-warn" id="new-cwd-warn">${cwdWarn()}</span>
      </div>` : ''}
      <div id="new-memnote">${newMemNote()}</div>
      ${cmpPermNote()}
      <p class="error" id="new-error" hidden style="color:var(--bad);margin:0"></p>
    </form>
    <div class="sheet-foot ns-foot"><span class="ns-sum" id="new-sum">${nsSummary()}</span><button class="btn ghost" type="button" data-close>Cancel</button><button class="btn primary" type="submit" form="new-form" id="new-go">${icon('play', 'sm')}Start</button></div>`);
  syncPills($('#sheet-root'));
}
/** Permission picker: label, field and options per provider (not in chat) */
const NS_PERM = {
  claude: { id: 'new-perm', key: 'claudePerm', label: 'Permissions', hint: 'What Claude Code may do without asking', opts: () => CLAUDE_MODES },
  openai: { id: 'new-sandbox', key: 'codexSandbox', label: 'Sandbox', hint: 'Codex sandbox. Codex asks for approval when it needs to go beyond it.', opts: () => CODEX_SANDBOX },
  gemini: { id: 'new-gmode', key: 'geminiMode', label: 'Permissions', hint: 'What Gemini CLI may do without asking', opts: () => GEMINI_MODES },
  kimi: { id: 'new-kmode', key: 'kimiMode', label: 'Permissions', hint: 'What Kimi Code may do without asking', opts: () => KIMI_MODES },
};
/** Account name, if different from the provider name */
const nsAcctSub = (a) => (a.label && a.label !== PROVIDERS[a.provider]?.name && a.label !== `${PROVIDERS[a.provider]?.name} API` ? a.label : '');
/** Account menu: subscriptions and API keys separate, each with its 5-hour limit or today's spend */
function nsAcctMenu(accounts) {
  const item = (a) => {
    const r = ovLimitRows(a)[0];
    const lim = r?.money ? `${r.money} today` : r?.p != null ? `5h ${r.p}%` : '';
    return `<button type="button" class="ns-mi ${draft.accts[0] === a.id ? 'on' : ''}" role="option" aria-selected="${draft.accts[0] === a.id}" data-pick="${a.id}">${provMark(a.provider)}
      <span class="ns-mn"><b>${esc(PROVIDERS[a.provider].name)}${a.auth === 'api' ? ' API' : ''}</b><small>${esc(nsAcctSub(a) || PROVIDERS[a.provider].agent)}</small></span>
      <span class="ns-lim ${r?.warn ? 'warn' : ''} ${r?.full ? 'full' : ''}">${esc(lim)}${r?.p != null ? `<i style="--w:${Math.max(r.p, 2)}%"></i>` : ''}</span>
      <span class="ns-ck">${draft.accts[0] === a.id ? icon('check', 'sm') : ''}</span></button>`;
  };
  const subs = accounts.filter((a) => a.auth !== 'api'), keys = accounts.filter((a) => a.auth === 'api');
  return `${subs.length ? `<div class="ns-mg">Subscriptions</div>${subs.map(item).join('')}` : ''}${keys.length ? `<div class="ns-mg">API keys</div>${keys.map(item).join('')}` : ''}`;
}
/** Summary on the bottom row: what will start */
function nsSummary() {
  if (draft.compare) return cmpSummary();
  const a = acct(draft.accts[0]);
  if (!a) return '';
  if (draft.mode !== 'agent') return `${esc(PROVIDERS[a.provider].name)} chat · no folder`;
  const c = (draft.cwd || '').trim().replace(/\/+$/, '');
  return `${esc(PROVIDERS[a.provider].agent)}${c ? ` in <b>${esc(c === '~' ? 'Home (~)' : base(c))}</b>` : ''}`;
}
function saveDraft() {
  const t = $('#new-text'); if (t) draft.text = t.value;
  const ti = $('#new-title'); if (ti) draft.title = ti.value;
  const c = $('#new-cwd'); if (c) draft.cwd = c.value;
  const p = $('#new-perm'); if (p) draft.claudePerm = p.value;
  const sb = $('#new-sandbox'); if (sb) draft.codexSandbox = sb.value;
  const gm = $('#new-gmode'); if (gm) draft.geminiMode = gm.value;
  const km = $('#new-kmode'); if (km) draft.kimiMode = km.value;
  const pj = $('#new-project'); if (pj) draft.project = pj.value;
  for (const p of ['claude', 'openai', 'gemini', 'kimi']) { const m = $(`#new-model-${p}`); if (m) draft.models[p] = m.value; }
}
async function startNew() {
  saveDraft();
  if (draft.compare) return cmpStartNew();
  const err = $('#new-error'); err.hidden = true;
  if (!draft.text.trim() && !uploads.get('new')?.length) { err.textContent = 'Write what should be done.'; err.hidden = false; return; }
  $('#new-go').disabled = true;
  const created = [];
  try {
    const attachments = await readyUploads('new');
    for (const id of draft.accts) {
      const a = acct(id);
      const r = await api('/api/sessions', { method: 'POST', body: { account_id: id, mode: draft.mode, cwd: draft.cwd, permission: { claude: draft.claudePerm, openai: draft.codexSandbox, gemini: draft.geminiMode, kimi: draft.kimiMode }[a.provider], text: draft.text, title: draft.title.trim() || null, attachments, project_id: draft.project || null, model: draft.models[a.provider] || null } });
      created.push(r);
    }
  } catch (e) { err.textContent = e.message; err.hidden = false; $('#new-go').disabled = false; if (!created.length) return; }
  closeSheet();
  draft.text = ''; draft.title = ''; draft.skill = ''; draft.skillCall = ''; store.del('aio-new-text'); clearUploads('new');
  await refresh();
  askNotify();
  if (created.length === 1) { if (state.route === 'warroom') wrOpen(created[0].id); else go('session', { session: created[0].id }); }
  else { go('office'); toast(`${created.length} sessions started`); }
}

// New version / Copy: from the session page (or pane) state.current; from the War Room window's header the open session (`pop`).
// New version: new session with a handoff note, the old one becomes the previous version (moved_to). Copy: separate session with a handoff note, the old one stays as is.
// First option "same model": can also be done on request without waiting for the token threshold (previously only from #heavy-bar).
const FRESH = '__fresh';
const transfer = { sid: null, pop: false, to: null, mode: null, copy: false, history: true, carry: true, info: null, title: null };
const transferSession = () => (transfer.pop ? gridSession(transfer.sid) : state.current);
function openTransfer(pop = false) {
  const s = pop ? gridSession(state.wrOpen) : state.current; if (!s) return;
  Object.assign(transfer, { sid: s.id, pop, to: FRESH, mode: null, copy: !!s.ver?.next_id, title: null });
  sheetTransfer();
}
function sheetTransfer() {
  const s = transferSession(); if (!s) return;
  const targets = (state.data?.accounts || []).filter((a) => a.enabled && a.id !== s.account_id);
  if (transfer.to !== FRESH && !targets.some((a) => a.id === transfer.to)) transfer.to = FRESH;
  const fresh = transfer.to === FRESH, copy = transfer.copy;
  transfer.mode = transfer.mode || s.mode;
  const t = fresh ? acct(s.account_id) : acct(transfer.to);
  // Switching accounts within the same provider doesn't open a new session: only in New version; Copy always opens a new session
  const sameProvider = !copy && !fresh && t && t.provider === s.provider;
  // Notes the new model can't see in this folder (read-only, added to the handoff note): loaded once, the window is redrawn when they arrive
  if (transfer.info?.sid !== s.id) {
    transfer.info = { sid: s.id, loading: true };
    api(`/api/sessions/${s.id}/carry`).then((r) => { transfer.info = { sid: s.id, ...r }; if ($('[data-act="do-transfer"]') && transfer.sid === s.id) sheetTransfer(); }).catch(() => { transfer.info = { sid: s.id }; });
  }
  const carry = fresh ? null : carryOption(s, t, transfer.mode || s.mode);
  const model = s.model ? modelName(s.account_id, s.model) : 'Default model';
  const k = s.ctx_tokens ? ` (now about ${Math.round(s.ctx_tokens / 1000)}k tokens per message)` : '';
  openSheet(`${sheetHead(copy ? 'Copy session' : 'New version', copy ? 'A separate session with this one’s context; this one goes on as is' : 'Continue in a fresh session; this one becomes the previous version')}
    <div class="sheet-body">
      <div class="seg t-kind" role="group"><button type="button" class="${copy ? '' : 'on'}" data-tkind="version" aria-pressed="${!copy}"${s.ver?.next_id ? ` disabled title="This work already continued in v${s.ver.n + 1}. Open v${s.ver.n + 1} to go on, or copy this version to branch off here."` : ''}>${icon('transfer', 'sm')}New version</button><button type="button" class="${copy ? 'on' : ''}" data-tkind="copy" aria-pressed="${copy}">${icon('copy', 'sm')}Copy</button></div>
      <div class="field">${copy ? 'Copy to' : 'Continue with'}
        <div class="pick-grid"><button type="button" class="pick ${fresh ? 'on' : ''}" data-tto="${FRESH}" aria-pressed="${fresh}"><span class="prov">${icon(copy ? 'copy' : 'transfer', 'sm')}Same model</span><small>${esc(model)} · ${esc(acct(s.account_id)?.label || PROVIDERS[s.provider].name)}</small></button>${targets.map((a) => `<button type="button" class="pick ${transfer.to === a.id ? 'on' : ''}" data-tto="${a.id}" aria-pressed="${transfer.to === a.id}">${provChip(a.id, false)}<small>${esc(a.label)}${a.auth === 'api' ? ' · API' : ''}</small></button>`).join('')}</div>
      </div>
      ${fresh && copy ? `<p style="margin:0">A copy starts with the same account, model, folder and project. Its first message is a handover note with the task and the recent messages and commands, not the whole history${k}. This session stays as it is and keeps going; the two are separate from now on.</p>`
      : fresh ? `<p style="margin:0">A new version starts with the same account, model, folder and project. Its first message is a handover note with the task and the recent messages and commands, not the whole history${k}, so every message after that is light again. This session becomes v${s.ver?.n || 1} and stays in your lists; the two are linked as versions.</p>`
      : sameProvider ? `<div class="wait">${icon('transfer', 'sm')}Same model: the session continues as is${s.provider === 'claude' ? ' with its full history' : ''}, only the account changes.</div>` : `
        <div class="field">Mode
          <div class="seg" role="group"><button type="button" class="${transfer.mode === 'chat' ? 'on' : ''}" data-tmode="chat">Chat</button><button type="button" class="${transfer.mode === 'agent' ? 'on' : ''}" data-tmode="agent">Agent</button></div>
        </div>
        <label class="check"><input type="checkbox" id="t-history" ${transfer.history ? 'checked' : ''}><span><b>Include the conversation</b><small>The new model gets a handover note with the recent messages and commands. Without it, only the task title goes over.</small></span></label>`}
      ${!sameProvider && carry ? `<div><label class="check"><input type="checkbox" id="t-carry" ${transfer.carry ? 'checked' : ''}><span><b>${esc(carry.label)}</b><small>${esc(carry.hint)} It goes into the handover note only; no file is changed.</small></span></label>
        <details class="carry-peek"><summary>Show ${carry.files.length === 1 ? 'it' : 'them'}</summary><div class="md">${md(carry.text)}</div></details></div>` : ''}
      ${sameProvider ? '' : `<label class="field">Name<input class="input" id="t-title" value="${esc(transfer.title ?? (copy ? `${s.title} (copy)` : s.title) ?? '')}" maxlength="200" autocomplete="off"><span class="hint">${copy ? `A copy of ${s.ver ? `v${s.ver.n}` : 'this session'}` : `It will be v${(s.ver?.n || 1) + 1}${s.ver?.head_title ? ` of “${esc(s.ver.head_title)}”` : ` of “${esc(s.title)}”`}`}. Linked by session, not by name: rename either one any time.</span></label>`}
      ${sameProvider ? '' : draftNote()}
    </div>
    <div class="sheet-foot"><button class="btn ghost" type="button" data-close>Cancel</button><button class="btn primary" type="button" data-act="do-transfer">${icon(copy ? 'copy' : 'transfer', 'sm')}${copy ? 'Create copy' : sameProvider ? 'Switch account' : 'Start new version'}</button></div>`);
}
/** Folder notes that can be brought along when moving: Claude's memory when moving from Claude to another tool, AGENTS.md when moving to Claude (null if none) */
function carryOption(s, t, mode) {
  const i = transfer.info;
  if (!t || mode !== 'agent' || s.mode !== 'agent' || i?.sid !== s.id) return null;
  if (s.provider === 'claude' && t.provider !== 'claude' && i.claude) return { ...i.claude, label: `Bring what Claude learned in this folder (${i.claude.files.length} ${i.claude.files.length === 1 ? 'note' : 'notes'})`, hint: `Claude keeps notes about ${base(s.cwd)}; ${PROVIDERS[t.provider].name} cannot read them on its own.` };
  if (s.provider !== 'claude' && t.provider === 'claude' && i.agents) return { ...i.agents, label: "Bring this folder's AGENTS.md (Codex's notes)", hint: 'Claude does not read AGENTS.md here unless a CLAUDE.md imports it.' };
  return null;
}
// The name typed in New version / Copy survives redraws (switching model or Copy)
document.addEventListener('input', (e) => { if (e.target.id === 't-title') transfer.title = e.target.value; });
async function doTransfer() {
  const s = transferSession(); if (!s) return;
  const fresh = transfer.to === FRESH, copy = transfer.copy;
  const t = fresh ? acct(s.account_id) : acct(transfer.to);
  const h = $('#t-history'); if (h) transfer.history = h.checked;
  const c = $('#t-carry'); if (c) transfer.carry = c.checked;
  const title = $('#t-title')?.value.trim() || undefined;
  try {
    if (fresh) {
      const r = await api(`/api/sessions/${s.id}/handoff`, { method: 'POST', body: { account_id: s.account_id, mode: s.mode, history: true, copy, title } });
      carryDraft(s.id, r.id);
      await afterMove(r.id, copy ? 'Copy created; the original goes on as is' : 'Continuing in a new version');
    } else if (!copy && t.provider === s.provider) {
      await api(`/api/sessions/${s.id}/account`, { method: 'POST', body: { account_id: t.id } });
      await afterMove(s.id, `Now using ${t.label}`);
    } else {
      const r = await api(`/api/sessions/${s.id}/handoff`, { method: 'POST', body: { account_id: t.id, mode: transfer.mode, history: transfer.history, carry: !!c?.checked, copy, title } });
      carryDraft(s.id, r.id);
      await afterMove(r.id, `${copy ? 'Copied' : 'New version'} on ${PROVIDERS[t.provider].name} · ${t.label}`);
    }
  } catch (e) { toast(e.message, false); }
}
/** After moving: in the War Room window the new (or re-accounted) session opens in the same window; if we're in a pane, the window is notified */
async function afterMove(id, msg) {
  closeSheet();
  if (transfer.pop) { await refresh(); if (state.wrOpen) wrOpenSession(id); toast(msg); return; }
  if (EMBED) parent.postMessage({ type: 'pane-moved', id }, location.origin);
  await refresh(); go('session', { session: id }); toast(msg);
}
// Merging project memory into the main folder: AI Office opens a visible session, the model writes the files (sources are read-only)
let syncFlow = { pid: null, claude: true, codex: true, account: null };
function sheetSync(pid) {
  const p = project(pid); if (!p) return;
  if (syncFlow.pid !== pid) syncFlow = { pid, claude: true, codex: true, account: syncFlow.account, model: syncFlow.model };
  const m = state.projMem?.[pid];
  if (!m || Date.now() - (m.at || 0) > 10_000) {
    api(`/api/projects/${pid}/memory`).then((r) => { state.projMem = { ...(state.projMem || {}), [pid]: { ...r, at: Date.now() } }; if ($('[data-act="sync-go"]') && syncFlow.pid === pid) sheetSync(pid); }).catch((e) => toast(e.message, false));
    if (!m) { openSheet(`${sheetHead('Merge project memory', esc(p.name))}<div class="sheet-body"><div class="dim">Loading…</div></div>`); return; }
  }
  // Only Claude can write Claude's memory; if only ChatGPT is selected, Codex accounts can be chosen too
  const accounts = (state.data?.accounts || []).filter((a) => a.enabled && (a.provider === 'claude' || (!syncFlow.claude && a.provider === 'openai')));
  if (!accounts.some((a) => a.id === syncFlow.account)) { syncFlow.account = (accounts.find((a) => a.provider === 'claude' && a.is_default) || accounts[0])?.id || null; syncFlow.model = null; }
  const src = m.folders.filter((f) => f.claude.length || f.instr.length).map((f) => `<li><code>${esc(home(f.dir))}</code>${f.main ? ' <span class="mem-main">main</span>' : ''}<small>${[f.claude.length ? `Claude’s memory · ${f.claude.length} ${f.claude.length === 1 ? 'note' : 'notes'}` : '', ...f.instr.map((x) => x.name)].filter(Boolean).join(' · ')}${f.home ? ' · home folder: only what concerns this project' : f.shared ? ' · mostly other work: only what concerns this project' : ''}</small></li>`).join('');
  const target = (k, title, sub) => `<button type="button" class="pick ${syncFlow[k] ? 'on' : ''}" data-synctarget="${k}" aria-pressed="${syncFlow[k]}"><span class="prov">${provMark(k === 'claude' ? 'claude' : 'openai')}${title}</span><small>${sub}</small></button>`;
  const ready = m.main && (syncFlow.claude || syncFlow.codex) && syncFlow.account;
  openSheet(`${sheetHead('Merge project memory', esc(p.name))}
    <div class="sheet-body">
      ${m.main ? `<p style="margin:0">Merges what the assistants learned in this project’s folders into its main folder, <code>${esc(home(m.main))}</code>. ${esc(syncState(m))}.</p>` : '<p style="margin:0">Give this project a folder first.</p>'}
      <div class="field">Reads (never changed)<ul class="sync-src">${src || '<li class="dim">No notes yet</li>'}</ul></div>
      <div class="field">Writes, for
        <div class="pick-grid">${target('claude', 'Claude', 'its own memory for this folder')}${target('codex', 'ChatGPT', `AGENTS.md in this folder${m.folders.find((f) => f.main)?.instr.some((x) => x.name === 'AGENTS.md') ? ' (updates it)' : ''}; shows up in git`)}</div>
      </div>
      <div class="field">Done by
        <div class="pick-grid">${accounts.map((a) => `<button type="button" class="pick ${syncFlow.account === a.id ? 'on' : ''}" data-syncacct="${a.id}" aria-pressed="${syncFlow.account === a.id}">${provChip(a.id, false)}<small>${esc(a.label)}${a.auth === 'api' ? ' · API' : ''}</small></button>`).join('') || '<div class="dim">Add a Claude account first.</div>'}</div>
      </div>
      ${syncFlow.account ? memModelField(syncFlow, 'sync-model', () => { if ($('[data-act="sync-go"]')) sheetSync(pid); }) : ''}
      <p class="hint" style="margin:0">A session opens in the main folder and does the merge while you watch; you can stop it any time. The sources are only read and nothing is committed.</p>
    </div>
    <div class="sheet-foot"><button class="btn ghost" type="button" data-close>Cancel</button><button class="btn primary" type="button" data-act="sync-go" ${ready ? '' : 'disabled'}>${icon('refresh', 'sm')}Start merge</button></div>`);
}
/** Memory jobs (merging, shared rules) read and sift notes: default light model (Claude: Sonnet, ChatGPT: the fast/cheap model in the list) */
function lightModel(accountId) {
  const list = state.models?.[accountId]?.list || [];
  const pick = acct(accountId)?.provider === 'claude' ? list.find((x) => x.value === 'sonnet') : list.find((x) => /luna|mini/i.test(x.value));
  return pick?.value || '';
}
/** Model picker in windows; if the list isn't loaded, load it and redraw the window */
function memModelField(flow, id, redraw, hint = 'Reading and merging notes is light work; a smaller model uses less of your limits.') {
  const m = state.models?.[flow.account];
  if (!m) { getModels(flow.account).then(() => { if (flow.model == null) flow.model = lightModel(flow.account); redraw(); }); return ''; }
  if (flow.model == null) flow.model = lightModel(flow.account);
  return `<label class="field">Model<select class="input" id="${id}">${modelOptions(m, flow.model)}</select>${hint ? `<span class="hint">${hint}</span>` : ''}</label>`;
}
/**
 * Ask (Ask memory): a question to memory. No session is opened, no file is written; the answer streams in the window. With Shared memory on, notes and past conversations are searched
 * (status line and sources appear); with it off, all notes in scope are read (server: /api/memory/ask).
 * Questions and answers persist after the window closes (same scope); cleared when the scope changes.
 */
let askFlow = { scope: null, account: null, model: null, q: '', log: [], tab: 'ask' };
/** Scopes: All, General, projects with notes (all projects if the Memory summary isn't loaded) */
const askScopes = () => {
  const withNotes = state.memOverview ? new Set(state.memOverview.projects.filter((p) => p.files).map((p) => p.id)) : null;
  const projects = (state.data?.projects || []).filter((p) => !withNotes || withNotes.has(p.id) || p.id === askFlow.scope);
  return [['all', 'All memory'], ['general', 'Shared rules'], ...projects.map((p) => [p.id, p.name])];
};
const askScopeName = (scope) => (scope === 'all' ? 'All memory' : scope === 'general' ? 'Shared rules' : project(scope)?.name || 'Project');
/** Shared memory window: two tabs. Ask: a question to memory (answer with sources). Search conversations: search past conversations (no model). */
function sheetAsk(scope, tab) {
  if (tab) askFlow.tab = tab;
  const t = askFlow.tab || 'ask';
  if (!state.memSearch && !memSearchLoading) { memSearchLoading = true; loadMemSearch().finally(() => { memSearchLoading = false; if ($('#ask-sheet')) sheetAsk(); }); }
  const ms = state.memSearch, shared = !!ms?.on;
  if (scope && askFlow.scope !== scope) { askFlow.log.forEach((x) => x.ctl?.abort()); askFlow = { ...askFlow, scope, log: [] }; } // the question being typed stays; the answers belonged to that scope
  const accounts = (state.data?.accounts || []).filter((a) => a.enabled && ['claude', 'openai'].includes(a.provider));
  if (!accounts.some((a) => a.id === askFlow.account)) { askFlow.account = (accounts.find((a) => a.provider === 'claude' && a.is_default) || accounts[0])?.id || null; askFlow.model = null; }
  const busy = askFlow.log.some((x) => x.busy);
  const pill = ms ? `<span class="ms-pill ${shared ? 'on' : ''}"><span class="ms-dot ${shared ? 'on' : ''}"></span>${shared ? 'On' : 'Off'}</span>` : '';
  const mode = `<div class="ask-mode ${shared ? 'on' : ''}">${!ms ? '<span class="dim">…</span>' : shared
    ? `<span>Your notes and ${ms.archive.sessions.toLocaleString()} past ${ms.archive.sessions === 1 ? 'conversation' : 'conversations'}. Claude Code and Codex use the same memory.</span><button class="btn sm ghost" type="button" data-act="mem-search">Settings</button>`
    : `<span>${t === 'ask' ? 'Notes only for now.' : `${ms.archive.sessions ? `${ms.archive.sessions.toLocaleString()} ${ms.archive.sessions === 1 ? 'conversation' : 'conversations'} copied by hand.` : 'No conversations copied yet.'}`} Turn on shared memory to include all your past conversations.</span><button class="btn sm" type="button" data-act="mem-search">Turn on</button>`}</div>`;
  const tabs = `<div class="ask-tabrow"><div class="seg ask-tabs" role="tablist">${[['ask', 'sparkles', 'Ask'], ['search', 'search', 'Search conversations']].map(([k, ic, l]) => `<button type="button" role="tab" class="${t === k ? 'on' : ''}" aria-selected="${t === k}" data-asktab="${k}">${icon(ic, 'sm')}${l}</button>`).join('')}</div><span class="spacer"></span><button class="btn sm ask-howbtn ${askFlow.how ? 'on' : ''}" type="button" data-askhow aria-pressed="${!!askFlow.how}">${icon('book', 'sm')}How it works</button></div>`;
  const body = t === 'ask' ? `
      <label class="field">Look in<select class="input" id="ask-scope">${askScopes().map(([v, l]) => `<option value="${esc(v)}" ${v === askFlow.scope ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>
      ${askFlow.log.length ? `<div class="ask-log">${askFlow.log.map((x, i) => askItemHTML(x, i)).join('')}</div>` : ''}
      <label class="field">Ask anything about your past work<textarea class="input" id="ask-q" rows="3" placeholder="What did we decide about…?">${esc(askFlow.q)}</textarea></label>
      <p class="hint" style="margin:0">Answers only from what it finds, and names the source of each fact. Nothing is written and no session opens.</p>
      <div class="field">Asked to
        <div class="pick-grid">${accounts.map((a) => `<button type="button" class="pick ${askFlow.account === a.id ? 'on' : ''}" data-askacct="${a.id}" aria-pressed="${askFlow.account === a.id}">${provChip(a.id, false)}<small>${esc(a.label)}${a.auth === 'api' ? ' · API' : ''}</small></button>`).join('') || '<div class="dim">Add a Claude or ChatGPT account first.</div>'}</div>
      </div>
      ${askFlow.account ? memModelField(askFlow, 'ask-model', () => { if ($('[data-act="ask-go"]')) sheetAsk(); }) : ''}`
    : `
      <label class="search-big ask-conv-q">${icon('search', 'lg')}<input id="conv-q" type="search" placeholder="Search your past conversations…" value="${esc(convFlow.q)}" aria-label="Search your past conversations"></label>
      <div id="conv-results">${convResultsHTML()}</div>`;
  // How it works: collapsed section, what the two tabs do and the difference with Shared memory on/off (stays open across redraws if left open)
  // A prominent "How it works" button at the top, next to the tabs; when open, the box sits right below the tabs
  const how = askFlow.how ? `<div class="ask-how"><div class="ask-how-h">${icon('book', 'sm')}<b>How it works</b><span class="spacer"></span><button class="btn sm icon ghost" type="button" data-askhow aria-label="Close">${icon('x', 'sm')}</button></div>
      <ul class="ms-how">
        <li><b>Ask</b> sends one question to the account you pick. ${shared ? 'First a small call picks search words; AI Office searches your notes and past conversations and passes only the matching excerpts (and a small scope’s notes in full).' : 'With shared memory off, it gets the notes of the place you chose, in full.'} The answer names where each fact came from; click a source to open it.</li>
        <li><b>Search conversations</b> looks for your words in ${ms ? `${ms.archive.sessions.toLocaleString()} copied ${ms.archive.sessions === 1 ? 'conversation' : 'conversations'}` : 'your copied conversations'}. No model is used, nothing leaves this Mac.</li>
        <li><b>Shared memory</b> ${shared ? 'is on: Claude Code and Codex can search the same notes and conversations from any folder, only when they need earlier work.' : 'is off: turn it on to copy all your Claude Code, Codex and desktop conversations here and let your sessions search them too.'} <button class="linkish" type="button" data-act="mem-search">${shared ? 'Settings' : 'What it changes'}</button></li>
        <li>Nothing is written, no session opens, and secrets are masked in what is sent.</li>
      </ul></div>` : '';
  const foot = t === 'ask'
    ? `<span class="spacer"></span><button class="btn ghost hide-mobile" type="button" data-close>Close</button><button class="btn primary" type="button" data-act="ask-go" ${askFlow.account && !busy ? '' : 'disabled'}>${icon('send', 'sm')}Ask</button>`
    : `<button class="btn ghost" type="button" data-act="ask-browse" title="All conversations with filters, and adding your claude.ai chats">${icon('chat', 'sm')}All conversations</button><span class="spacer"></span><button class="btn ghost" type="button" data-close>Close</button>`;
  openSheet(`${sheetHead(`Shared memory ${pill}`, 'One memory for all your AI tools')}
    <div class="sheet-body" id="ask-sheet">${tabs}${how}${mode}${body}
    </div>
    <div class="sheet-foot">${foot}</div>`, { wide: true });
  if (t === 'search') { const i = $('#conv-q'); if (i && matchMedia('(min-width: 861px)').matches) { i.focus(); i.setSelectionRange(i.value.length, i.value.length); } }
}
// Search conversations tab: searches as you type (after 250 ms); results drawn in place (so the input keeps focus)
const convFlow = { q: '', items: null, total: null, busy: false, seq: 0 };
let convTimer = null;
function convSearch(q) {
  convFlow.q = q; clearTimeout(convTimer);
  convTimer = setTimeout(async () => {
    const seq = ++convFlow.seq;
    convFlow.busy = true; paintConv();
    try { const r = await api(`/api/memory/conversations?q=${encodeURIComponent(q.trim())}`); if (seq !== convFlow.seq) return; convFlow.items = r.items; convFlow.total = r.total; }
    catch (e) { if (seq === convFlow.seq) { convFlow.items = []; toast(e.message, false); } }
    convFlow.busy = false; paintConv();
  }, 250);
}
function paintConv() { const el = $('#conv-results'); if (el) el.innerHTML = convResultsHTML(); }
function convResultsHTML() {
  const f = convFlow;
  if (!f.q.trim()) return `<p class="dim conv-empty">Type a few words: a name, a system, an error. It searches what you and your assistants wrote${f.total ? ` in ${f.total.toLocaleString()} conversations` : ''}. No model is used.</p>`;
  if (f.busy && !f.items) return '<p class="dim conv-empty">Searching…</p>';
  if (!f.items?.length) return `<p class="dim conv-empty">Nothing found for “${esc(f.q)}”. Try other words or the other language.</p>`;
  return `<div class="conv-list${f.busy ? ' busy' : ''}">${f.items.map((c) => `<button type="button" class="conv-hit" ${c.office_id ? `data-asksession="${esc(c.office_id)}"` : `data-memconv="${esc(c.id)}" data-msg="${esc(c.msg || '')}"`}>
      <span class="conv-top"><b>${esc(c.title || 'Untitled')}</b><small>${esc([c.tool, c.project].filter(Boolean).join(' · '))} · ${ago(c.updated_at)}</small></span>
      <span class="conv-snip">${esc(c.snip).replace(/«/g, '<mark>').replace(/»/g, '</mark>')}</span></button>`).join('')}</div>`;
}
function askItemHTML(x, i) {
  const shared = x.mode === 'shared';
  const meta = x.busy ? (x.status || (shared ? 'Searching…' : `Reading ${x.files ? `${x.files} ${x.files === 1 ? 'file' : 'files'}` : 'the notes'}…`))
    : [x.who, shared ? 'notes and past conversations' : x.files ? `${x.files} ${x.files === 1 ? 'file' : 'files'} read` : '', x.cost ? `$${x.cost.toFixed(3)}` : ''].filter(Boolean).join(' · ');
  // Sources (shared memory): note → opens in Memory; conversation → the session if it is an AI Office session, otherwise its copy (conversation view)
  const src = (x.sources || []).map((s) => s.kind === 'note'
    ? `<button type="button" class="ask-src" data-asknote="${esc(s.path)}" title="${esc(home(s.path))}">${icon('file', 'sm')}<span>${esc(home(s.path))}</span></button>`
    : `<button type="button" class="ask-src" ${s.office_id ? `data-asksession="${esc(s.office_id)}"` : `data-memconv="${esc(s.id)}" data-msg="${esc(s.msg || '')}"`} title="${esc([s.tool, s.project].filter(Boolean).join(' · '))}">${icon('chat', 'sm')}<span>${esc(s.title || 'Untitled')}</span><small>${esc(s.tool || '')} · ${ago(s.updated_at)}</small></button>`).join('');
  return `<div class="ask-item" id="ask-item-${i}"><div class="ask-q">${esc(x.q)}</div>
    ${x.error ? `<div class="ask-err">${icon('alert', 'sm')}${esc(x.error)}</div>` : `<div class="md note-md ask-a">${x.a ? md(x.a) : '<span class="dim">…</span>'}</div>`}
    ${src && !x.busy ? `<details class="ask-srcs"><summary>Looked at ${x.sources.length} ${x.sources.length === 1 ? 'source' : 'sources'}</summary><div>${src}</div></details>` : ''}
    <small class="dim">${esc(meta)}</small></div>`;
}
function paintAskItem(x) {
  const i = askFlow.log.indexOf(x), el = $(`#ask-item-${i}`);
  if (el) el.outerHTML = askItemHTML(x, i);
  if (!x.busy) { const b = $('[data-act="ask-go"]'); if (b) b.disabled = !askFlow.account || askFlow.log.some((y) => y.busy); }
}
async function startAsk() {
  const q = ($('#ask-q')?.value || '').trim();
  if (!q || !askFlow.account) { $('#ask-q')?.focus(); return; }
  const a = acct(askFlow.account);
  const x = { q, a: '', busy: true, files: 0, who: `${PROVIDERS[a.provider].name} · ${askFlow.model ? modelName(a.id, askFlow.model) : 'default model'}`, ctl: new AbortController() };
  askFlow.log.push(x); askFlow.q = '';
  const scope = askFlow.scope;
  sheetAsk();
  $(`#ask-item-${askFlow.log.length - 1}`)?.scrollIntoView({ block: 'nearest' });
  let frame = 0;
  const paint = () => { frame = 0; if (askFlow.scope === scope && $('[data-act="ask-go"]')) paintAskItem(x); };
  try {
    const res = await fetch('/api/memory/ask', { method: 'POST', signal: x.ctl.signal, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${state.token}` },
      body: JSON.stringify({ scope, question: q, account_id: a.id, model: askFlow.model || null }) });
    if (res.status === 401) { logout(); throw new Error('Unauthorized'); }
    if (!res.ok) { const d = await res.json().catch(() => ({})); throw new Error(d.error || `HTTP ${res.status}`); }
    const reader = res.body.getReader(), dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let n;
      while ((n = buf.indexOf('\n')) >= 0) {
        const m = JSON.parse(buf.slice(0, n)); buf = buf.slice(n + 1);
        if (m.t === 'start') { x.files = m.files; x.mode = m.mode; }
        else if (m.t === 'status') x.status = m.text;
        else if (m.t === 'sources') x.sources = m.items;
        else if (m.t === 'delta') x.a += m.text;
        else if (m.t === 'done') x.cost = a.auth === 'api' ? m.cost : 0;
        else if (m.t === 'error') x.error = m.error;
      }
      if (!frame) frame = requestAnimationFrame(paint);
    }
    if (!x.a && !x.error) x.error = 'No answer came back';
  } catch (e) { if (e.name !== 'AbortError') x.error = e.message; }
  x.busy = false; x.ctl = null;
  if (frame) cancelAnimationFrame(frame);
  paint();
}
// Collecting shared rules: a visible session in the home folder; the model reads every folder's memory and writes only to the chosen shared files
let collectFlow = { claude: true, codex: true, account: null, model: null };
function sheetCollect() {
  const accounts = (state.data?.accounts || []).filter((a) => a.enabled && ['claude', 'openai'].includes(a.provider));
  if (!accounts.some((a) => a.id === collectFlow.account)) { collectFlow.account = (accounts.find((a) => a.provider === 'claude' && a.is_default) || accounts[0])?.id || null; collectFlow.model = null; }
  const g = state.memGeneral?.general || state.memOverview?.general || [];
  const file = (tool) => g.find((x) => x.tool === tool);
  const target = (k, tool, title) => `<button type="button" class="pick ${collectFlow[k] ? 'on' : ''}" data-collecttarget="${k}" aria-pressed="${collectFlow[k]}"><span class="prov">${provMark(k === 'claude' ? 'claude' : 'openai')}${title}</span><small>${esc(home(file(tool)?.path || ''))}${file(tool)?.exists ? ' (updates it)' : ' (creates it)'}</small></button>`;
  const ready = (collectFlow.claude || collectFlow.codex) && collectFlow.account;
  openSheet(`${sheetHead('Create shared rules', 'Rules for all your work, read by every session')}
    <div class="sheet-body">
      <p style="margin:0">Reads the notes in every folder and keeps only what holds everywhere: how to talk to you, how to work with you, what never to do. Project facts stay in their folders.</p>
      <div class="field">Writes, for
        <div class="pick-grid">${target('claude', 'Claude', 'Claude')}${target('codex', 'Codex', 'ChatGPT')}</div>
      </div>
      <div class="field">Done by
        <div class="pick-grid">${accounts.map((a) => `<button type="button" class="pick ${collectFlow.account === a.id ? 'on' : ''}" data-collectacct="${a.id}" aria-pressed="${collectFlow.account === a.id}">${provChip(a.id, false)}<small>${esc(a.label)}${a.auth === 'api' ? ' · API' : ''}</small></button>`).join('') || '<div class="dim">Add an account first.</div>'}</div>
      </div>
      ${collectFlow.account ? memModelField(collectFlow, 'collect-model', () => { if ($('[data-act="collect-go"]')) sheetCollect(); }) : ''}
      <p class="hint" style="margin:0">A session opens in your home folder and does it while you watch; you can stop it any time. The notes it reads are not changed and nothing is committed.</p>
    </div>
    <div class="sheet-foot"><button class="btn ghost" type="button" data-close>Cancel</button><button class="btn primary" type="button" data-act="collect-go" ${ready ? '' : 'disabled'}>${icon('refresh', 'sm')}Start</button></div>`);
}
async function startCollect() {
  try {
    const r = await api('/api/memory/collect', { method: 'POST', body: { account_id: collectFlow.account, claude: collectFlow.claude, codex: collectFlow.codex, model: collectFlow.model || null } });
    closeSheet(); state.memGeneral = null;
    await refresh();
    go('session', { session: r.id });
    toast('Creating your shared rules');
  } catch (e) { toast(e.message, false); }
}
async function startSync() {
  const p = project(syncFlow.pid); if (!p) return;
  try {
    const r = await api(`/api/projects/${p.id}/sync`, { method: 'POST', body: { account_id: syncFlow.account, claude: syncFlow.claude, codex: syncFlow.codex, model: syncFlow.model || null } });
    closeSheet();
    delete state.projMem?.[p.id];
    await refresh();
    if (state.route === 'warroom' || state.route === 'project') wrOpen(r.id); else go('session', { session: r.id });
    toast(`Merging ${p.name}’s memory`);
  } catch (e) { toast(e.message, false); }
}

// Add account
const acctFlow = { provider: 'claude', auth: 'subscription', step: 1, account: null, command: null };
function sheetAccount() {
  if (acctFlow.step === 2) return sheetSignIn();
  if (acctFlow.provider === 'openai') acctFlow.auth = 'subscription';
  if (acctFlow.provider === 'gemini') acctFlow.auth = 'api'; // Google sign-in later
  openSheet(`${sheetHead('Add account', 'Add as many accounts per model as you like')}
    <form class="sheet-body" id="acct-form">
      <div class="field">Model
        <div class="pick-grid">${Object.entries(PROVIDERS).map(([k, p]) => `<button type="button" class="pick ${acctFlow.provider === k ? 'on' : ''}" data-aprov="${k}" aria-pressed="${acctFlow.provider === k}"><span class="prov">${provMark(k)}${p.name}</span><small>${p.maker}</small></button>`).join('')}</div>
      </div>
      <div class="field">How to connect
        <div class="checks">
          ${acctFlow.provider === 'gemini' ? `<label class="check"><input type="radio" name="auth" value="api" checked data-aauth="api"><span><b>API key</b><small>Pay as you go through the Gemini API. Sign-in with a Google account comes later.</small></span></label>` : ''}
          ${acctFlow.provider === 'gemini' ? '' : `<label class="check"><input type="radio" name="auth" value="subscription" ${acctFlow.auth === 'subscription' ? 'checked' : ''} data-aauth="subscription"><span><b>Sign in with my ${PROVIDERS[acctFlow.provider].name} account</b><small>${acctFlow.provider === 'kimi' ? 'Needs a Kimi plan that includes Kimi Code. You confirm a code once in the browser on this Mac.' : 'Uses your subscription. You sign in once in the browser on this Mac.'}</small></span></label>`}
          ${acctFlow.provider === 'claude' || acctFlow.provider === 'kimi' ? `<label class="check"><input type="radio" name="auth" value="api" ${acctFlow.auth === 'api' ? 'checked' : ''} data-aauth="api"><span><b>API key</b><small>Pay as you go through the ${acctFlow.provider === 'kimi' ? 'Kimi Platform (platform.kimi.ai)' : 'Anthropic API'}.</small></span></label>` : ''}
        </div>
      </div>
      <label class="field">Account name <input class="input" id="acct-label" placeholder="e.g. Personal, Work, Customer X" required autocomplete="off"></label>
      ${acctFlow.auth === 'api' ? `<label class="field">API key <input class="input" type="password" id="acct-key" autocomplete="off" placeholder="${{ gemini: 'AIza…', kimi: 'sk-…' }[acctFlow.provider] || 'sk-ant-…'}" required><span class="hint">${icon('lock', 'sm')} ${{ gemini: 'Create one at aistudio.google.com/apikey. Checked with Google, then saved', kimi: 'Create one at platform.kimi.ai. Checked with Kimi, then saved' }[acctFlow.provider] || 'Saved'} in the macOS Keychain; it is never shown again.</span></label>` : ''}
      <p class="error" id="acct-error" hidden style="color:var(--bad);margin:0"></p>
    </form>
    <div class="sheet-foot"><button class="btn ghost" type="button" data-close>Cancel</button><button class="btn primary" type="submit" form="acct-form" id="acct-go">${acctFlow.auth === 'api' ? 'Save account' : 'Continue'}</button></div>`);
}
async function submitAccount() {
  const err = $('#acct-error'); err.hidden = true;
  $('#acct-go').disabled = true;
  try {
    const r = await api('/api/accounts', { method: 'POST', body: { provider: acctFlow.provider, auth: acctFlow.auth, label: $('#acct-label').value.trim(), key: $('#acct-key')?.value.trim() } });
    await refresh();
    if (acctFlow.auth === 'api') { closeSheet(); state.connTab = 'accounts'; go('connections'); toast(`${r.account.label} added`); return; }
    acctFlow.account = r.account; acctFlow.command = r.loginCommand; acctFlow.step = 2;
    sheetSignIn();
  } catch (e) { err.textContent = e.message; err.hidden = false; $('#acct-go').disabled = false; }
}
let signInPoll = null;
function sheetSignIn(status) {
  const a = acctFlow.account;
  openSheet(`${sheetHead(`Sign in: ${esc(a.label)}`, `${PROVIDERS[a.provider].name} subscription`)}
    <div class="sheet-body">
      <p class="muted" style="margin:0">Open the sign-in page on your Mac and finish in the browser there. This account gets its own sign-in, separate from your other ${PROVIDERS[a.provider].name} accounts.</p>
      <button class="btn primary" type="button" data-act="signin-start">${icon('globe', 'sm')}Open sign-in on this Mac</button>
      <div class="field">Or run this in a terminal on the Mac
        <div class="cmdline"><code class="ink" id="signin-cmd">${esc(acctFlow.command || '')}</code><button class="btn icon" type="button" data-act="copy-cmd" aria-label="Copy">${icon('copy', 'sm')}</button></div>
      </div>
      ${status?.url ? `<div class="field">If the browser did not open, open this link on the Mac<div class="cmdline"><code class="ink">${esc(status.url)}</code></div></div>` : ''}
      ${status?.ok ? `<div class="success">${icon('check')}Signed in: ${esc(status.detail)}</div>` : `<div class="wait"><span class="spinner"></span>${status?.running ? 'Waiting for you to finish in the browser…' : 'Not signed in yet'}</div>`}
    </div>
    <div class="sheet-foot"><button class="btn ghost" type="button" data-act="signin-close">${status?.ok ? 'Done' : 'Later'}</button></div>`);
}
async function pollSignIn() {
  clearInterval(signInPoll);
  signInPoll = setInterval(async () => {
    const a = acctFlow.account; if (!a || !$('#signin-cmd')) { clearInterval(signInPoll); return; }
    const [st, lg] = await Promise.all([api(`/api/accounts/${a.id}/status?fresh=1`).catch(() => null), api(`/api/accounts/${a.id}/login`).catch(() => null)]);
    state.acctStatus[a.id] = st;
    sheetSignIn({ ...(st || {}), running: lg?.state?.running, url: lg?.state?.url });
    if (st?.ok) { clearInterval(signInPoll); refresh(); }
  }, 3000);
}

/** Model box status: Ready if an enabled account is signed in, Needs sign-in if an account exists but isn't signed in, Not connected if none (null while checking) */
function provReadiness(pk) {
  const list = (state.data?.accounts || []).filter((a) => a.provider === pk && a.enabled);
  if (list.some((a) => state.acctStatus[a.id]?.ok)) return { k: 'ok', t: 'Ready' };
  if (!list.length) return { k: 'off', t: 'Not connected' };
  return list.some((a) => !state.acctStatus[a.id]) ? null : { k: 'bad', t: 'Needs sign-in' };
}
/**
 * Set up: what's needed to connect a model (subscription / API key, where to get it), what this Mac has, the command to use it in Terminal.
 * No model call; on request a visible setup session opens with a Claude / ChatGPT account (it runs the commands, approval at each step).
 */
let setupFlow = { provider: null, info: null, account: null, model: null };
async function sheetSetup(pk) {
  if (pk && pk !== setupFlow.provider) setupFlow = { ...setupFlow, provider: pk, info: null };
  pk = setupFlow.provider;
  const name = PROVIDERS[pk].name;
  if (!setupFlow.info) {
    openSheet(`${sheetHead(`Set up ${name}`, 'What you need and how to connect')}<div class="sheet-body"><div class="dim">Checking this Mac…</div></div>`, { wide: true });
    try { setupFlow.info = await api('/api/setup'); } catch (e) { toast(e.message, false); return; }
    if (setupFlow.provider !== pk || !$('.sheet')) return; // closed meanwhile or another model was opened
  }
  const info = setupFlow.info, p = info.providers[pk], tools = info.tools;
  const rd = provReadiness(pk);
  const okAcct = (state.data?.accounts || []).find((a) => a.provider === pk && a.enabled && state.acctStatus[a.id]?.ok);
  const needsClaude = pk === 'claude' && !p.terminal;
  // Install commands: those whose installer (npm / Homebrew) is on this Mac; all of them if none
  const can = p.install.filter((x) => x.label === 'npm' ? tools.npm : x.label === 'Homebrew' ? tools.brew : true);
  const cmds = (can.length ? can : p.install).map((x, i) => `<div class="cmdline"><code class="ink" id="setup-cmd-${i}">${esc(x.cmd)}</code><button class="btn icon" type="button" data-copysel="#setup-cmd-${i}" aria-label="Copy" title="Copy (${esc(x.label)})">${icon('copy', 'sm')}</button></div>`).join('');
  const accounts = (state.data?.accounts || []).filter((a) => a.enabled && ['claude', 'openai'].includes(a.provider) && state.acctStatus[a.id]?.ok !== false);
  if (!accounts.some((a) => a.id === setupFlow.account)) { setupFlow.account = (accounts.find((a) => a.provider === 'claude' && a.is_default) || accounts[0])?.id || null; setupFlow.model = null; }
  openSheet(`${sheetHead(`Set up ${name}`, 'What you need and how to connect')}
    <div class="sheet-body setup">
      ${rd?.k === 'ok' ? `<div class="success">${icon('check')}${name} is ready${okAcct ? `: ${esc(okAcct.label)}` : ''}. Add another account below if you like.</div>` : ''}
      <div class="field">1 · Choose how to connect
        <div class="setup-ways">${p.ways.map((w) => `<div class="setup-way">
          <div><b>${esc(w.title)}</b><small>${esc(w.need)} ${esc(w.cost)}${w.auth === 'subscription' && needsClaude ? ' Needs the <code>claude</code> program (step 2).' : ''}</small></div>
          <span class="setup-way-acts"><a class="btn sm ghost" href="${esc(w.where)}" target="_blank" rel="noopener">${icon('globe', 'sm')}${w.auth === 'api' ? 'Get a key' : 'Plans'}</a><button class="btn sm primary" type="button" data-setupway="${w.auth}">Connect</button></span>
        </div>`).join('')}</div>
      </div>
      <div class="field">2 · On this Mac
        <div class="setup-mac">
          <div class="setup-row"><span>${icon('check', 'sm')}</span><div><b>In AI Office</b><small>${p.builtIn ? 'Built in. Nothing to install; you only need an account.' : needsClaude ? 'Claude sessions are built in. To sign in with a subscription, install the <code>claude</code> program first; an API key works without it.' : 'Built in. Nothing to install; you only need an account.'}</small></div></div>
          <div class="setup-row"><span>${icon(p.terminal ? 'check' : 'terminal', 'sm')}</span><div><b>In Terminal <code>${esc(p.bin)}</code></b><small>${p.terminal ? `Installed: ${esc(p.terminal)}` : `Not installed. ${needsClaude ? 'Install it with one of these:' : `Optional: to use ${name} in Terminal too, run one of these:`}`}</small>
            ${p.terminal ? '' : `${cmds}${!tools.npm && !tools.brew && pk !== 'claude' ? '<small>These need Node.js (npm) or Homebrew, and neither was found.</small>' : ''}`}</div></div>
        </div>
      </div>
      <div class="field">3 · Or let an assistant walk you through it
        ${accounts.length ? `<div class="pick-grid">${accounts.map((a) => `<button type="button" class="pick ${setupFlow.account === a.id ? 'on' : ''}" data-setupacct="${a.id}" aria-pressed="${setupFlow.account === a.id}">${provChip(a.id, false)}<small>${esc(a.label)}${a.auth === 'api' ? ' · API' : ''}</small></button>`).join('')}</div>
          ${setupFlow.account ? memModelField(setupFlow, 'setup-model', () => { if ($('[data-act="setup-go"]')) sheetSetup(); }, '') : ''}
          <span class="hint">Opens a session in your home folder. It checks this Mac, asks before running anything, and never asks for your keys in the chat.</span>`
          : '<span class="hint">Connect Claude or ChatGPT first to get a guided setup session. Steps 1 and 2 work without it.</span>'}
      </div>
    </div>
    <div class="sheet-foot"><button class="btn ghost" type="button" data-close>Close</button>${accounts.length ? `<button class="btn primary" type="button" data-act="setup-go" ${setupFlow.account ? '' : 'disabled'}>${icon('sparkles', 'sm')}Start setup session</button>` : ''}</div>`, { wide: true });
}
async function startSetup() {
  try {
    const r = await api(`/api/setup/${setupFlow.provider}/session`, { method: 'POST', body: { account_id: setupFlow.account, model: setupFlow.model || null } });
    closeSheet();
    await refresh();
    go('session', { session: r.id });
    toast(`Setting up ${PROVIDERS[setupFlow.provider].name}`);
  } catch (e) { toast(e.message, false); }
}

// Projects
const PROJECT_COLORS = ['#253955', '#2f7a86', '#c2456b', '#1d7a54', '#7a52c7', '#4b536c', '#a23f8c', '#3b4fb0'];
let projectFlow = { edit: null, assignTo: null, color: null };

function sheetProject() {
  const p = projectFlow.edit ? project(projectFlow.edit) : null;
  projectFlow.color = projectFlow.color || p?.color || PROJECT_COLORS[(state.data?.projects || []).length % PROJECT_COLORS.length];
  openSheet(`${sheetHead(p ? 'Edit project' : 'New project', p ? '' : 'Group related sessions from any model')}
    <form class="sheet-body" id="project-form">
      <label class="field">Name <input class="input" id="project-name" value="${esc(p?.name || projectFlow.name || '')}" placeholder="e.g. Bitbucket migration" required autocomplete="off" maxlength="60"></label>
      <div class="field">Color
        <div class="swatches">${PROJECT_COLORS.map((c) => `<button type="button" class="swatch ${c === projectFlow.color ? 'on' : ''}" style="background:${c}" data-swatch="${c}" aria-label="Color" aria-pressed="${c === projectFlow.color}"></button>`).join('')}</div>
      </div>
      <label class="field">Project folder <span class="dim" style="font-weight:500">(optional)</span>
        <span class="path-row"><input class="input" id="project-folder" value="${esc(home(p?.folder || projectFlow.folder || ''))}" placeholder="${esc(projectFolderPlaceholder(p?.name || ''))}" autocomplete="off" spellcheck="false">${browseBtn('project-folder')}</span>
        <span class="hint">New sessions start here, and sessions opened in this folder from any app (AI Office, Terminal, VS Code) belong to this project. ${workDir() ? 'Leave empty to use your home folder + the project name.' : 'Leave empty to pick a folder each time.'} Add more folders or repositories on the project page.</span>
        ${projFolderChips(p)}
      </label>
      ${projectFlow.assignTo ? '<p class="muted" style="margin:0">This session goes into the new project.</p>' : ''}
      ${projectFlow.forNew ? '<p class="muted" style="margin:0">Your new session goes into this project; what you wrote there stays.</p>' : ''}
    </form>
    <div class="sheet-foot">${p && !p.archived_at ? `<button class="btn ghost" type="button" data-act="project-archive" data-id="${p.id}" title="Hide it and its sessions; it comes back by itself when a new session starts there">${icon('archive', 'sm')}Archive project</button><span class="spacer"></span>` : ''}${projectFlow.forNew ? `<button class="btn ghost" type="button" data-act="project-back">${icon('back', 'sm')}Back</button>` : '<button class="btn ghost" type="button" data-close>Cancel</button>'}<button class="btn primary" type="submit" form="project-form">${p ? 'Save' : 'Create project'}</button></div>`);
}
/** New project from the New session window: entries are kept; after creating, New session opens with that project selected.
 * If a folder was typed for the session, it is suggested as the project's folder (the field can still be changed). */
function nsNewProject() {
  saveDraft();
  projectFlow = { edit: null, assignTo: null, color: null, forNew: true, folder: draft.cwdTouched && draft.mode === 'agent' ? draft.cwd : '' };
  sheetProject();
}
function projectFolderPlaceholder(name) {
  return workDir() ? home(`${workDir()}/${slug(name || 'project-name')}`) : 'Latest session folder';
}
/** Folders used in the project: one tap makes it the project's folder */
function projFolderChips(p) {
  if (!p) return '';
  const fs = [...new Set((state.data?.sessions || []).filter((s) => s.project_id === p.id && s.cwd && s.mode === 'agent').map((s) => s.cwd))].slice(0, 5);
  return fs.length ? `<span class="folder-chips">${fs.map((f) => `<button type="button" class="chip folder-chip" data-pfolder="${esc(home(f))}" title="${esc(home(f))}">${icon('folder', 'sm')}${esc(base(f) || f)}</button>`).join('')}</span>` : '';
}
async function submitProject() {
  const name = $('#project-name').value.trim();
  if (!name) return;
  try {
    const body = { name, color: projectFlow.color, folder: $('#project-folder')?.value.trim() || null };
    const p = projectFlow.edit
      ? await api(`/api/projects/${projectFlow.edit}`, { method: 'PATCH', body })
      : await api('/api/projects', { method: 'POST', body });
    if (projectFlow.assignTo) await api(`/api/sessions/${projectFlow.assignTo}`, { method: 'PATCH', body: { project_id: p.id } });
    if (projectFlow.forNew) { await refresh(); draft.project = p.id; await sheetNew(); toast(`${p.name} created`); return; }
    closeSheet();
    await refresh();
    if (state.route === 'session') openSession(state.sessionId);
    else if (!projectFlow.edit && !projectFlow.assignTo && state.route !== 'warroom') go('project', { project: p.id });
    toast(projectFlow.edit ? 'Project saved' : projectFlow.assignTo ? `Added to ${p.name}` : `${p.name} created`);
  } catch (e) { toast(e.message, false); }
}

async function setFlags(id, body) {
  const updated = await api(`/api/sessions/${id}`, { method: 'PATCH', body });
  const s = state.data?.sessions.find((x) => x.id === id);
  if (s) Object.assign(s, { pinned: updated.pinned, archived: updated.archived, project_id: updated.project_id });
  if (state.current?.id === id) Object.assign(state.current, { pinned: updated.pinned, archived: updated.archived, project_id: updated.project_id });
  return updated;
}
async function submitPlace(pid) {
  const dir = $('#place-path')?.value.trim();
  if (!dir) return;
  const r = await addPlace(pid, dir, $('#place-branch')?.value.trim() || '');
  if (r) { state.places = { pid, ...r }; paintPlaces(); }
}
let instrSheet = null; // file open in the window { r, edit }
async function sheetInstruction(file) {
  try { instrSheet = { r: await api(`/api/places/file?path=${encodeURIComponent(file)}`), edit: false }; } catch (e) { toast(e.message, false); return; }
  paintInstrSheet();
}
function paintInstrSheet() {
  const { r, edit } = instrSheet || {}; if (!r) return;
  openSheet(`${sheetHead(esc(r.name), esc(home(r.path)))}<div class="sheet-body">${edit
    ? `<textarea class="input mem-editor" id="instr-edit-text" spellcheck="false" aria-label="Edit ${esc(r.name)}">${esc(r.content)}</textarea><span class="hint">Saved only when you press Save. The previous version is kept for Undo.</span>`
    : `<div class="md">${md(r.content)}</div>`}</div>
    <div class="sheet-foot">${edit ? '<button class="btn ghost" type="button" data-act="instr-cancel">Cancel</button><button class="btn primary" type="button" data-act="instr-save">Save</button>'
      : `<button class="btn ghost" type="button" data-close>Close</button><button class="btn" type="button" data-act="instr-edit">${icon('pencil', 'sm')}Edit</button>`}</div>`, { wide: true });
}
/** After manually assigning to a project: if the session's location isn't tied to the project, suggest an "always here" rule */
function movedToast(r, pid, text) {
  if (!pid) { toast('Removed from the project'); return; }
  if (r?.placed) { toast(`${text}. Sessions from ${home(r.placed)} go there from now on`, true, { label: 'Undo', fn: async () => { try { await api(`/api/projects/${pid}/places`, { method: 'DELETE', body: { path: r.placed } }); toast(`${home(r.placed)} is no longer tied to the project`); refreshSoon(); } catch (e) { toast(e.message, false); } } }); return; }
  if (!r?.suggest) { toast(text); return; }
  toast(`${text}. Always put sessions from ${home(r.suggest.path)} here?`, true, { label: 'Always', fn: () => addPlace(pid, r.suggest.path) });
}
async function addPlace(pid, dir, branch = '') {
  try {
    const r = await api(`/api/projects/${pid}/places`, { method: 'POST', body: { path: dir, branch } });
    toast(`${home(dir)} now belongs to ${project(pid)?.name}`);
    if (state.route === 'project' && state.projectId === pid) { state.places = r; }
    await refresh();
    return r;
  } catch (e) { toast(e.message, false); return null; }
}
function rerenderList() {
  if (state.route === 'home') render();
  if (state.route === 'warroom' && state.wrProj === 'list') wrPaintBoard();
}

function sheetMore() {
  openSheet(`${sheetHead('More')}
    <div class="sheet-body" style="gap:8px">
      <button class="result" type="button" data-act="todo-quick"><span class="ri">${icon('todo')}</span><span><div class="rt">Add to-do</div><div class="rs">Something small you will do yourself${todoOpen().length ? ` · ${todoOpen().length} open` : ''}</div></span><span></span></button>
      <button class="result" type="button" data-act="search"><span class="ri">${icon('search')}</span><span><div class="rt">Search</div><div class="rs">Titles, messages and commands in every session</div></span><span></span></button>
      <button class="result" type="button" data-go="memory"><span class="ri">${icon('layers')}</span><span><div class="rt">Memory</div><div class="rs">What your assistants keep in their files</div></span><span></span></button>
      <button class="result" type="button" data-go="skills"><span class="ri">${icon('bolt')}</span><span><div class="rt">Skills</div><div class="rs">What your AI tools know how to do</div></span><span></span></button>
      <button class="result" type="button" data-go="addons"><span class="ri">${icon('puzzle')}</span><span><div class="rt">Add-ons</div><div class="rs">${addonList().filter((a) => a.on).map((a) => esc(a.name)).join(', ') || 'Your team\'s own pages'}</div></span><span></span></button>
      ${addonList().filter((a) => addonInMenu(a.id)).map((a) => `<button class="result" type="button" data-go="${a.id}"><span class="ri">${addonIcon(a)}</span><span><div class="rt">${esc(a.name)}${addonBadge(a.id) ? ` <span class="count">${addonBadge(a.id)}</span>` : ''}</div><div class="rs">Add-on</div></span><span></span></button>`).join('')}
      <button class="result" type="button" data-act="theme-toggle" data-close-after><span class="ri">${icon(theme() === 'dark' ? 'sun' : 'moon')}</span><span><div class="rt">${theme() === 'dark' ? 'Light theme' : 'Dark theme'}</div><div class="rs">Switch every page to the ${theme() === 'dark' ? 'light' : 'dark'} look</div></span><span></span></button>
      <button class="result" type="button" data-go="connections"><span class="ri">${icon('gear')}</span><span><div class="rt">Settings</div><div class="rs">Accounts, devices, folders, privacy</div></span><span></span></button>
      <button class="result" type="button" data-act="logout"><span class="ri">${icon('lock')}</span><span><div class="rt">Sign out on this device</div></span><span></span></button>
    </div>`);
}

function askNotify() { if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission().catch(() => {}); }
async function copyText(el) {
  try { await navigator.clipboard.writeText(el.textContent); toast('Copied'); }
  catch { const r = document.createRange(); r.selectNodeContents(el); const s = getSelection(); s.removeAllRanges(); s.addRange(r); toast('Selected; copy it now'); }
}

// ---------- Events ----------
/** Address that can open in a new tab: session, project or page */
function hrefFor(el) {
  if (!el) return null;
  const d = el.dataset;
  return d.session ? `#session-${d.session}` : d.rail ? `#session-${d.rail}` : d.openproject && d.openproject !== '__none' ? `#project-${d.openproject}` : d.go === 'session' ? (lastSessionId() ? `#session-${lastSessionId()}` : null) : d.go ? `#${d.go}` : null;
}
const NEW_TAB_SEL = '[data-session], [data-rail], [data-openproject], [data-go]';
// Middle click: open non-link rows in a new tab too
document.addEventListener('auxclick', (e) => {
  if (e.button !== 1 || e.target.closest('a[href]')) return;
  const href = hrefFor(e.target.closest(NEW_TAB_SEL));
  if (href) { e.preventDefault(); window.open(`${location.pathname}${href}`, '_blank'); }
});
document.addEventListener('click', async (e) => {
  const modified = e.metaKey || e.ctrlKey || e.shiftKey;
  const link = e.target.closest('a[href^="#"]');
  if (link && modified) return; // let the browser open a new tab/window
  if (modified && !e.target.closest('button:not([data-rail]):not([data-go]), input, select, textarea')) {
    const href = hrefFor(e.target.closest(NEW_TAB_SEL));
    if (href) { e.preventDefault(); window.open(`${location.pathname}${href}`, '_blank'); return; }
  }
  if (link) e.preventDefault(); // plain click: navigate within the app
  if (e.target.closest('[data-wrask]')) return; // inline approval buttons: their own listener answers, don't open the row
  const t = e.target.closest('[data-copyid], button, a[data-go], a[data-openproject], [data-close-scrim], h1#s-title, .row, .ov2-row[data-session], .hm-row[data-session], .hm-cc[data-session]');
  if (!t) return;
  if (t.dataset.copyid) {
    e.preventDefault(); e.stopPropagation();
    // Over Tailscale on http there is no navigator.clipboard; copy via a hidden textarea
    const v = t.dataset.copyid;
    let ok = false;
    try { if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(v); ok = true; } } catch { /* try below */ }
    if (!ok) { const ta = document.createElement('textarea'); ta.value = v; ta.setAttribute('readonly', ''); ta.style.cssText = 'position:fixed;opacity:0;top:0'; document.body.append(ta); ta.select(); ta.setSelectionRange(0, v.length); try { ok = document.execCommand('copy'); } catch { /* none */ } ta.remove(); }
    toast(ok ? `Copied session ID ${v}` : `Session ID ${v}`, ok);
    return;
  }
  if (t.matches('[data-close-scrim]') && e.target !== t) return;
  if (t.matches('[data-close-scrim]') && $('#wz-sheet')) return; // the wizard doesn't close on outside click
  if (t.matches('[data-close-scrim]') || t.hasAttribute('data-close')) { closeSheet(); return; }
  const d = t.dataset;

  // Places: read the instruction/memory file, merge memory, delete/fill a place, "don't ask again"
  if (d.rail) { switchSession(d.rail); return; }
  if (d.sethome) { setHome(d.pid, d.sethome); return; }
  if (d.paneopen) { go('session', { session: d.paneopen }); return; }
  if (d.gridn) { state.gridN = Number(d.gridn) === 2 ? 2 : 4; store.set('aio-grid-n', String(state.gridN)); render(); return; }
  if (d.paneclear) { setPane(Number(d.paneclear), null); return; }
  if (d.panefill) { setPane(Number(d.panefill), d.id); return; }
  if (d.instr) { sheetInstruction(d.instr); return; }
  if (d.sync) { if ($('#new-form')) saveDraft(); closeSheet(); sheetSync(d.sync); return; }
  if (d.memsel) {
    state.memSel = d.memsel; store.set('aio-mem-sel', d.memsel); state.memRead = null;
    if (libraryFilters.q) { libraryFilters.q = ''; const q = $('#library-q'); if (q) q.value = ''; }
    const el = $('#mem-main'); if (el) el.innerHTML = memMainHTML();
    if (!matchMedia('(min-width: 861px)').matches) $('#mem-detail')?.scrollIntoView({ block: 'start', behavior: 'smooth' });
    return;
  }
  if (d.memmode) { state.memAllMode = d.memmode; store.set('aio-mem-all-mode', d.memmode); const el = $('#mem-detail'); if (el) el.innerHTML = memDetailHTML(); return; }
  if (d.memfile) { if (state.memEdit && !confirm('Discard your changes?')) return; memOpenFile(d.memfile); return; }
  if (d.memcreate) { state.memRead = { path: d.memcreate, name: d.memcreate.split('/').pop(), content: '', mtime: null }; state.memEdit = true; state.memDraft = ''; const el = $('#mem-detail'); if (el) el.innerHTML = memDetailHTML(); $('#mem-edit-text')?.focus(); return; }
  if (d.createfolder) { sheetCreateFolder(d.createfolder); return; }
  if (d.psfold && state.route === 'project') {
    const set = ((state.wrPsOpen ||= {})[state.projectId] ||= new Set());
    if (set.has(d.psfold)) set.delete(d.psfold); else set.add(d.psfold);
    const el = $('#wr-pj-side'); if (el) keepPanelScroll(el, () => { el.innerHTML = wrProjSide(state.projectId); });
    return;
  }
  if (d.collecttarget) { collectFlow[d.collecttarget] = !collectFlow[d.collecttarget]; sheetCollect(); return; }
  if (d.askacct) { if (askFlow.account !== d.askacct) askFlow.model = null; askFlow.account = d.askacct; sheetAsk(); return; }
  if (d.askmem) { sheetAsk(d.askmem); return; }
  if (d.artpv) { artPreview(d.artpv, d.vid, d.title); return; }
  if (d.artchat) { artChatPreview(d.artchat); return; }
  if (d.artall) { state.artProj = d.artall; state.artQ = ''; go('artifacts'); return; }
  // Home
  if (d.hnmode) { draft.mode = d.hnmode; hmPaintComposer(); return; }
  if ('hmprojopen' in d) { state.hmProjOpen = !state.hmProjOpen; hmPaintProjects(); return; }
  if (d.hmproj) { state.hmProj = d.hmproj; state.hmRows = 2; hmPaintContinue(); return; }
  if (d.wzgo) { if (d.wzgo === 'next') await wzNext(); else { wz.i = d.wzgo === 'back' ? wz.i - 1 : Number(d.wzgo); paintWelcome(); } return; }
  if (d.wztg) { wz[d.wztg] = !wz[d.wztg]; paintWelcome(); return; }
  if (d.tmask) {
    const on = d.tmask === '1';
    try { state.data.settings = await api('/api/settings', { method: 'PATCH', body: { telemetry: on } }); state.telemetry = null; paintSetup(); toast(on ? 'Thanks! Anonymous usage stats are on' : 'Usage stats stay off. You can change it in Settings → Privacy & security'); }
    catch (er) { toast(er.message, false); }
    return;
  }
  if (d.orgtab) { orgFlow.tab = d.orgtab; store.set('aio-org-tab', d.orgtab); orgFlow.error = ''; sheetOrganize(); if (d.orgtab === 'folder' && !orgFlow.folders) loadOrgFolders(); return; }
  if ('orgfall' in d) { orgFlow.allF = true; sheetOrganize(); return; }
  if ('hmcmore' in d) { state.hmRows += 2; hmPaintContinue(); return; }
  if ('hmcless' in d) { state.hmRows = 2; hmPaintContinue(); $('#hm-continue')?.scrollIntoView({ block: 'nearest' }); return; }
  if (d.hmtry) { const x = HM_TRY[Number(d.hmtry)]; if (x) { draft.text = x[2]; store.set('aio-new-text', draft.text); hmPaintComposer(); const ta = $('#hn-text'); ta?.focus(); ta?.setSelectionRange(ta.value.length, ta.value.length); } return; }
  if (d.hmstop) { t.disabled = true; try { await api(`/api/sessions/${d.hmstop}/interrupt`, { method: 'POST' }); toast('Stopping…'); refreshSoon(); } catch (er) { toast(er.message, false); t.disabled = false; } return; }
  if (d.hmswitch) { go('session', { session: d.hmswitch }); for (let i = 0; i < 30 && state.current?.id !== d.hmswitch; i++) await new Promise((r) => setTimeout(r, 100)); if (state.current?.id === d.hmswitch) openTransfer(); return; }
  // Memory → Memory Files | Memory Graph
  if (d.memtab) { state.memMode = d.memtab; store.set('aio-mem-mode', d.memtab); render(); return; }
  if (d.mmsel) { mmSelect(d.mmsel); return; }
  if (d.mmview) { mmFlow.list = d.mmview === 'list'; render(); return; }
  if (d.mmzoom === 'full') { mmFull(!mmFlow.full); return; }
  if (d.mmzoom) { if (d.mmzoom === 'fit') mmSetView({ ...state.memMapLayout.fit }); else mmZoom(d.mmzoom === 'in' ? 1 / 1.3 : 1.3); return; }
  if (d.mmnote) { state.memMode = 'files'; store.set('aio-mem-mode', 'files'); render(); memOpenFile(d.mmnote); return; }
  if (d.mmacct) { mmFlow.account = d.mmacct; mmFlow.model = null; render(); return; }
  if ('mmask' in d) { askFlow.q = `What do I know about ${d.mmq}?`; sheetAsk(project(d.mmask) ? d.mmask : 'all', 'ask'); return; }
  if (d.mmsearch) { convFlow.q = d.mmsearch; sheetAsk(null, 'search'); convSearch(d.mmsearch); return; }
  if (d.asktab) { sheetAsk(null, d.asktab); return; }
  if (d.asknote) { closeSheet(); go('memory'); memOpenFile(d.asknote); return; }
  if (d.asksession) { closeSheet(); go('session', { session: d.asksession }); return; }
  if (d.collectacct) { if (collectFlow.account !== d.collectacct) collectFlow.model = null; collectFlow.account = d.collectacct; sheetCollect(); return; }
  if (d.setup) { setupFlow.info = null; sheetSetup(d.setup); return; }
  if (d.setupacct) { if (setupFlow.account !== d.setupacct) setupFlow.model = null; setupFlow.account = d.setupacct; sheetSetup(); return; }
  if (d.setupway) { acctFlow.provider = setupFlow.provider; acctFlow.auth = d.setupway; acctFlow.step = 1; sheetAccount(); return; }
  if (d.copysel) { const el = $(d.copysel); if (el) copyText(el); return; }
  if ('memclose' in d) { state.memRead = null; const el = $('#mem-detail'); if (el) el.innerHTML = memDetailHTML(); return; }
  if (d.synctarget) { syncFlow[d.synctarget] = !syncFlow[d.synctarget]; sheetSync(syncFlow.pid); return; }
  if (d.syncacct) { if (syncFlow.account !== d.syncacct) syncFlow.model = null; syncFlow.account = d.syncacct; sheetSync(syncFlow.pid); return; }
  if ('placedel' in d && state.projectId) {
    try { state.places = { pid: state.projectId, ...(await api(`/api/projects/${state.projectId}/places`, { method: 'DELETE', body: { path: d.placedel, branch: d.branch || '' } })) }; paintPlaces(); toast('Place removed'); refreshSoon(); }
    catch (er) { toast(er.message, false); }
    return;
  }
  if (d.placefill) { const i = $('#place-path'); if (i) { i.value = d.placefill; i.focus(); } return; }
  if (d.placedismiss) {
    try { await api('/api/places/dismiss', { method: 'POST', body: { path: d.placedismiss } }); await refresh(); toast(`Won't ask about ${home(d.placedismiss)} again`); }
    catch (er) { toast(er.message, false); }
    return;
  }

  if (t.id === 's-title') {
    const cur = state.current; if (!cur) return;
    const v = window.prompt ? window.prompt('Rename session', cur.title) : null;
    if (v && v.trim()) { await api(`/api/sessions/${cur.id}/rename`, { method: 'POST', body: { title: v.trim() } }); cur.title = v.trim(); t.textContent = cur.title; refreshSoon(); }
    return;
  }
  if (d.go === 'session' && !d.session) { closeSheet(); const id = lastSessionId(); if (id) go('session', { session: id }); else { draft.cwdTouched = false; sheetNew(); } return; } // Sessions in the menu
  if (d.go) { closeSheet(); go(d.go, d.session ? {session:d.session} : {}); return; }
  if (d.session) { go('session', { session: d.session }); return; }
  if (d.openproject) { go('project', { project: d.openproject }); return; }
  if (d.oview) { setOfficeView(d.oview); return; }
  if (d.unarchive && gridSession(d.unarchive)?.projArchived) { archiveProject(gridSession(d.unarchive).project_id, false); return; }
  if (d.archive || d.unarchive) {
    const id = d.archive || d.unarchive;
    const next = !!d.archive;
    try {
      await setFlags(id, { archived: next });
      await afterFlagChange();
      if (next) toast(ARCHIVED_MSG, true, { label: 'Undo', fn: async () => { await setFlags(id, { archived: false }); afterFlagChange(); } });
      else toast('Moved back to the lists');
    } catch (er) { toast(er.message, false); }
    return;
  }
  if (d.gitdismiss) { gitDismiss(d.gitdismiss, d.sig); return; }
  if (d.gitcommit) { gitCommit(d.gitcommit, d.pid, d.push === '1'); return; }
  if (d.laterstart) { laterStart(Number(d.laterstart)); return; }
  if (d.laterdel) { laterRemove(Number(d.laterdel)); return; }
  if (d.tododone) { todoDone(d.tododone); return; }
  if (d.todostar) { todoStar(d.todostar); return; }
  if (d.tododel) { todoDel(d.tododel); return; }
  if (d.todoedit) { todoEdit(d.todoedit); return; }
  if (d.moveproj) { sheetMoveProject(d.moveproj); return; }
  if ('setproj' in d) {
    try {
      const prev = state.data?.sessions.find((x) => x.id === d.sid)?.project_id || null;
      const r = await setFlags(d.sid, { project_id: d.setproj || null });
      closeSheet();
      if (!d.setproj && prev) toast(`Removed from ${project(prev)?.name || 'the project'}`, true, { label: 'Undo', fn: async () => { try { await setFlags(d.sid, { project_id: prev }); afterFlagChange(); } catch (e) { toast(e.message, false); } } });
      else movedToast(r, d.setproj, `Moved to ${project(d.setproj)?.name}`);
      if (state.route === 'session') openSession(state.sessionId); else afterFlagChange();
    } catch (er) { toast(er.message, false); }
    return;
  }
  if (d.pfilter) { state.provFilter = d.pfilter; rerenderList(); return; }
  if (d.proj) { state.projFilter = d.proj; rerenderList(); return; }
  if (d.star) {
    const cur = state.data?.sessions.find((x) => x.id === d.star) || (state.current?.id === d.star ? state.current : null);
    const next = !cur?.pinned;
    try {
      await setFlags(d.star, { pinned: next });
      t.outerHTML = starBtn({ id: d.star, pinned: next });
      toast(next ? 'Pinned' : 'Unpinned');
      afterFlagChange();
    } catch (er) { toast(er.message, false); }
    return;
  }
  if (d.swatch) {
    projectFlow.color = d.swatch;
    document.querySelectorAll('.swatch').forEach((x) => { x.classList.toggle('on', x === t); x.setAttribute('aria-pressed', x === t); });
    return;
  }
  if (d.ctab) { state.connTab = d.ctab; render(); return; }
  if (d.memconv) { openArchive(d.memconv, d.msg || ''); return; }
  if (t.hasAttribute('data-nsacct')) { const m = $('.ns-menu'); if (m) { m.hidden = !m.hidden; t.setAttribute('aria-expanded', !m.hidden); } return; }
  if (d.pick) { saveDraft(); draft.accts = [d.pick]; sheetNew(); return; }
  if (d.nmode) { saveDraft(); draft.mode = d.nmode; sheetNew(); return; }
  if (t.classList.contains('folder-chip')) {
    const inp = $('#new-cwd'); if (inp) inp.value = d.cwd;
    draft.cwd = d.cwd; draft.cwdTouched = true; paintNsCwdPill();
    document.querySelectorAll('.folder-chip').forEach((x) => x.classList.toggle('on', x === t));
    paintCwdWarn(); paintNsSum();
    return;
  }
  if (d.pfolder) { const inp = $('#project-folder'); if (inp) inp.value = d.pfolder; document.querySelectorAll('[data-pfolder]').forEach((x) => x.classList.toggle('on', x === t)); return; }
  if(d.libfile){await openLibraryFile(d.libfile,Number(d.line)||0);return;}
  if(d.libremove){try{await api('/api/library/sources',{method:'DELETE',body:{path:d.libremove}});await showLibrarySources();}catch(e){toast(e.message,false);}return;}
  if (d.archive) { openArchive(d.archive, d.message || ''); return; }
  if (d.svc) {
    if (d.svcAct === 'stop' && t.dataset.confirm !== '1') { t.dataset.confirm = '1'; t.textContent = 'Sure?'; t.classList.add('danger'); setTimeout(() => { if (t.isConnected) { t.dataset.confirm = ''; t.textContent = 'Stop'; t.classList.remove('danger'); } }, 4000); return; }
    t.disabled = true;
    try { await api(`/api/services/${d.svc}/${d.svcAct}`, { method: 'POST' }); toast(d.svcAct === 'stop' ? 'Service stopped. It stays off until you start it.' : 'Service started'); } catch (er) { toast(er.message, false); }
    setTimeout(() => { loadBackground(true); loadPreviews(true); }, 1200);
    return;
  }
  if (d.bgstop) {
    if (t.dataset.confirm !== '1') { t.dataset.confirm = '1'; t.textContent = 'Sure?'; t.classList.add('danger'); setTimeout(() => { if (t.isConnected) { t.dataset.confirm = ''; t.textContent = 'Stop'; t.classList.remove('danger'); } }, 4000); return; }
    t.disabled = true;
    try { await api(`/api/background/${d.bgstop}/stop`, { method: 'POST' }); toast('Stopped'); } catch (er) { toast(er.message, false); }
    setTimeout(() => loadBackground(true), 800);
    return;
  }
  if (d.openin) { openIn(d.openin, d.path); return; }
  if (d.pvKill) {
    if (t.dataset.confirm !== '1') { t.dataset.confirm = '1'; t.textContent = 'Sure?'; t.classList.add('danger'); setTimeout(() => { if (t.isConnected) { t.dataset.confirm = ''; t.textContent = 'Stop'; t.classList.remove('danger'); } }, 4000); return; }
    t.disabled = true;
    try { await api(`/api/previews/${d.pvKill}/stop`, { method: 'POST' }); toast('Dev server stopped'); } catch (er) { toast(er.message, false); }
    setTimeout(() => { loadPreviews(true); loadBackground(true); }, 1000);
    return;
  }
  if (d.pvOpen || d.pvClose) {
    t.disabled = true;
    try {
      if (d.pvOpen) { await api(`/api/previews/${d.pvOpen}/open`, { method: 'POST' }); toast('Shared with your Tailscale devices for 4 hours'); }
      else { await api(`/api/previews/${d.pvClose}/close`, { method: 'POST' }); toast('No longer shared'); }
    } catch (er) { toast(er.message, false); }
    await loadPreviews(true);
    return;
  }
  if (d.tto || d.tmode || d.tkind) {
    // keep marks across redraws
    if ($('#t-history')) transfer.history = $('#t-history').checked;
    if ($('#t-carry')) transfer.carry = $('#t-carry').checked;
    if (d.tto) transfer.to = d.tto; else if (d.tkind) transfer.copy = d.tkind === 'copy'; else transfer.mode = d.tmode;
    sheetTransfer(); return;
  }
  if (d.aprov) { acctFlow.provider = d.aprov; sheetAccount(); return; }
  if (d.signin) { acctFlow.account = acct(d.signin); acctFlow.step = 2; const r = await api(`/api/accounts/${d.signin}/login`).catch(() => ({})); acctFlow.command = r.command; sheetSignIn(); pollSignIn(); return; }
  if (d.delacct) {
    const a = acct(d.delacct);
    if (t.dataset.confirm !== '1') { t.dataset.confirm = '1'; t.innerHTML = 'Remove?'; t.classList.remove('icon'); setTimeout(() => { if (t.isConnected) render(); }, 4000); return; }
    try { await api(`/api/accounts/${a.id}`, { method: 'DELETE' }); delete state.acctStatus[a.id]; await refresh(); toast(`${a.label} removed`); } catch (er) { toast(er.message, false); render(); }
    return;
  }

  // Approval card
  const card = t.closest('.approval-card');
  if (card && (t.hasAttribute('data-pallow') || t.hasAttribute('data-palways') || t.hasAttribute('data-pdeny') || t.hasAttribute('data-qsend') || t.hasAttribute('data-opt'))) {
    if (t.hasAttribute('data-opt')) { const q = t.closest('.q'); q.querySelectorAll('.q-opt').forEach((x) => x.classList.toggle('sel', x === t)); return; }
    const body = { reqId: card.dataset.req };
    if (t.hasAttribute('data-qsend')) {
      body.allow = true; body.answers = {};
      card.querySelectorAll('.q').forEach((q) => { const sel = q.querySelector('.q-opt.sel'); const other = q.querySelector('[data-other]')?.value.trim(); body.answers[q.querySelector('b').textContent] = other || sel?.dataset.opt || ''; });
    } else { body.allow = !t.hasAttribute('data-pdeny'); body.always = t.hasAttribute('data-palways'); }
    card.querySelectorAll('button').forEach((b) => { b.disabled = true; });
    try {
      await api(`/api/sessions/${state.current.id}/permission`, { method: 'POST', body });
      // If no other approvals are pending, the answer also counts as "sent" (the War Room window may close)
      if (EMBED && !document.querySelector('.approval-card button:not(:disabled)')) parent.postMessage({ type: 'pane-sent' }, location.origin);
    } catch (er) { toast(er.message, false); }
    return;
  }

  switch (d.act) {
    case 'new-task': {
      // The project open in Office or the selected project filter becomes the new session's project
      closeSheet(); draft.cwdTouched = false; draft.memory = false; draft.skill = ''; nsSyncSkill(acct(draft.accts[0])?.provider);
      if (state.route === 'project') draft.project = project(state.projectId)?.id || '';
      else if (state.route === 'office') draft.project = state.officeView === 'session' ? project(state.projFilter)?.id || '' : '';
      sheetNew(); break;
    }
    case 'search': closeSheet(); openAllSessions({ focus: true }); break;
    case 'filter-proj': state.projFilter = d.id; openAllSessions(); $('#view').scrollTop = 0; break;
    case 'more': sheetMore(); break;
    case 'todo-quick': sheetTodo(); break;
    case 'todo-all': openTodoAll(); break;
    case 'todo-list': if (matchMedia('(max-width: 860px)').matches) openTodoAll(); else sheetTodoList(); break;
    case 'jump': jumpToLatest(); break;
    case 'new-project-for': projectFlow = { edit: null, assignTo: d.sid, color: null }; sheetProject(); break;
    case 'new-in-project': draft.project = d.id; draft.cwdTouched = false; draft.skill = ''; nsSyncSkill(acct(draft.accts[0])?.provider); closeSheet(); sheetNew(); break;
    case 'new-project': projectFlow = { edit: null, assignTo: null, color: null }; sheetProject(); break;
    case 'ns-new-project': nsNewProject(); break;
    case 'later-rule': sheetLaterRule(); break;
    case 'later-rule-on': laterRule(true); break;
    case 'later-rule-off': laterRule(false); break;
    case 'project-back': sheetNew(); break;
    case 'edit-project': projectFlow = { edit: d.id, assignTo: null, color: null }; sheetProject(); break;
    case 'delete-project-ask': { // from the project page's ⋯ menu: confirmation window
      const p = project(d.id); if (!p) break;
      const n = (state.data?.sessions || []).filter((s) => s.project_id === p.id).length;
      openSheet(`${sheetHead('Delete project', esc(p.name))}<div class="sheet-body"><p style="margin:0">Only the project goes. ${n ? `Its ${n} ${n === 1 ? 'session stays' : 'sessions stay'}, without a project. ` : ''}No folder or file is touched. To hide it for a while instead, archive it.</p></div>
        <div class="sheet-foot"><button class="btn ghost" type="button" data-close>Cancel</button><button class="btn primary" type="button" data-act="delete-project" data-id="${p.id}">${icon('trash', 'sm')}Delete project</button></div>`);
      break;
    }
    case 'delete-project': {
      try { await api(`/api/projects/${d.id}`, { method: 'DELETE' }); closeSheet(); state.projFilter = 'all'; await refresh(); if (state.route === 'project' && state.projectId === d.id) go(state.war ? 'war-all' : 'projects'); toast('Project deleted; its sessions are kept. Folders and files are untouched.'); } catch (er) { toast(er.message, false); }
      break;
    }
    case 'archive': {
      const s = state.current;
      if (gridSession(s.id)?.projArchived) { archiveProject(s.project_id, false); break; }
      const next = !s.archived;
      try {
        await setFlags(s.id, { archived: next });
        toast(next ? ARCHIVED_MSG : 'Moved back to the lists');
        await refresh();
        if (next) go('office'); else openSession(s.id);
      } catch (er) { toast(er.message, false); }
      break;
    }
    case 'logout': closeSheet(); logout({ manual: true }); break;
    case 'clear-workdir': saveWorkDir(''); break;
    case 'welcome-privacy': closeSheet(); state.connTab = 'security'; go('connections'); break;
    case 'acct-settings': closeSheet(); state.connTab = 'accounts'; go('connections'); break;
    case 'acct-recheck': { // re-check sign-in (bypasses the server's 60 s cache)
      const a = acct(d.acct); if (!a) break;
      t.disabled = true;
      const st = await api(`/api/accounts/${a.id}/status?fresh=1`).catch(() => null);
      t.disabled = false;
      if (st) state.acctStatus[a.id] = st;
      if (st?.ok) toast(`${a.label} is signed in${state.route === 'session' ? '. Send your message again.' : ''}`);
      else toast(st ? `${a.label}: ${st.detail}. Sign in again in Terminal, then check again.` : 'Could not check the account', false);
      if (state.route === 'connections') render();
      if (state.route === 'home') paintOvLimits();
      break;
    }
    case 'welcome-again': sheetWelcome(); break;
    case 'art-refresh': state.artifactsAt = 0; loadArtifacts(true); break;
    case 'art-import': $('#art-upload')?.click(); break;
    case 'guide-graph': state.memMode = 'map'; store.set('aio-mem-mode', 'map'); go('memory'); break;
    case 'guide-chat': { const id = lastSessionId(); if (id) go('session', { session: id }); else sheetNew(); break; }
    case 'guide-sched': planGo('sched'); break;
    case 'hn-start': hmStart(); break;
    case 'graph-build': {
      t.disabled = true;
      try { state.memMap.job = await api('/api/memory/graph/build', { method: 'POST', body: { account_id: mmFlow.account, model: mmFlow.model || null } }); mmFlow.rebuild = false; render(); loadMemMap(); }
      catch (er) { toast(er.message, false); t.disabled = false; }
      break;
    }
    case 'graph-refresh': mmFlow.rebuild = true; mmFlow.est = null; render(); break;
    case 'graph-cancel': mmFlow.rebuild = false; render(); break;
    case 'graph-clear':
      if (t.dataset.confirm !== '1') { t.dataset.confirm = '1'; t.textContent = 'Clear the graph?'; t.classList.add('danger'); setTimeout(() => { if (t.isConnected) { t.dataset.confirm = ''; t.textContent = 'Clear'; t.classList.remove('danger'); } }, 4000); break; }
      try { await api('/api/memory/graph', { method: 'DELETE' }); state.memMap.graph = null; state.memMapLayout = null; mmFlow.view = null; mmFlow.sel = null; render(); toast('Memory graph cleared'); } catch (er) { toast(er.message, false); }
      break;
    case 'mem-merge-pick': sheetMergePick(); break;
    case 'mem-what': sheetMemWhat(); break;
    case 'telemetry-show': await loadTelemetry(); sheetTelemetry(); break;
    case 'telemetry-reset': try { state.telemetry = await api('/api/telemetry/reset-id', { method: 'POST' }); render(); toast('New install ID'); } catch (er) { toast(er.message, false); } break;
    case 'device-pair': sheetPair(); break;
    case 'phone-tip-go': store.set('aio-phone-tip', '1'); hmPaintContinue(); sheetPair(); break;
    case 'phone-tip-hide': store.set('aio-phone-tip', '1'); hmPaintContinue(); break;
    case 'copy-pair-link': copyText($('#pair-link')); break;
    case 'project-archive': closeSheet(); archiveProject(d.id, true); break;
    case 'open-devices': state.connTab = 'hosts'; go('connections'); break;
    case 'mem-arch': store.set('aio-mem-arch', store.get('aio-mem-arch') === '1' ? '0' : '1'); { const m = $('#mem-main'); if (m) m.innerHTML = memMainHTML(); } break;
    case 'rotate-key': sheetRotateKey(); break;
    case 'key-show': showKey(!state.keyShown); break;
    case 'key-copy': copyKey(); break;
    case 'rotate-key-go': rotateKey(); break;
    case 'open-later': planGo('later'); break;
    case 'device-remove': {
      const self = d.id === state.devices?.current;
      if (t.dataset.confirm !== '1') { t.dataset.confirm = '1'; t.textContent = self ? 'Sign this device out?' : 'Remove?'; t.classList.add('danger'); setTimeout(() => { if (t.isConnected) { t.dataset.confirm = ''; t.textContent = 'Remove'; t.classList.remove('danger'); } }, 4000); break; }
      try { await api(`/api/devices/${d.id}`, { method: 'DELETE' }); } catch (er) { toast(er.message, false); break; }
      if (self) { logout({ manual: true }); break; }
      toast('Device removed; it needs a new code to sign in again');
      loadDevices();
      break;
    }
    // Back from a session: to the page it was opened from (War Room, project, Office…); if opened by direct URL, War Room on phone, Office on desktop
    case 'thread-earlier': showEarlier(); break;
    case 'session-back': if (history.state?.aio && state.sessionBack) { history.back(); break; } { const b = state.sessionBack; if (b?.route === 'project' && b.project) go('project', { project: b.project, war: b.war }); else go(b?.route || (matchMedia('(max-width: 860px)').matches ? 'warroom' : 'office'), { war: b?.war }); break; }
    case 'proj-back': if (history.state?.aio && state.projBack) { history.back(); break; } go(state.projBack && state.projBack !== 'project' && state.projBack !== 'session' ? state.projBack : 'office'); break;
    case 'back-projects': state.officeView = 'project'; store.set('aio-office-view', 'project'); go('office'); break;
    case 'compact': {
      if (t.dataset.confirm !== '1') { t.dataset.confirm = '1'; const old = t.innerHTML; t.textContent = 'Compact? Older details get summarized'; setTimeout(() => { if (t.isConnected) { t.dataset.confirm = ''; t.innerHTML = old; } }, 5000); break; }
      t.disabled = true;
      try {
        await api(`/api/sessions/${state.current.id}/compact`, { method: 'POST' });
        if (!state.stream) startStream(state.current.id, state.lastSeq || 0);
        toast('Compacting… the next messages will send fewer tokens');
      } catch (er) { toast(er.message, false); }
      t.disabled = false; t.dataset.confirm = ''; t.innerHTML = `${icon('layers', 'sm')}Compact`;
      break;
    }
    case 'resume-terminal': {
      // The session opens in Terminal with its own model (claude --resume / codex resume) where it left off; the live connection in the app closes
      // Also called from Office cards (data-id); inside a chat the open session is used
      const rs = t.dataset.id ? (state.data?.sessions || []).find((x) => x.id === t.dataset.id) : state.current;
      if (!rs) break;
      t.disabled = true;
      try {
        await api(`/api/sessions/${rs.id}/terminal`, { method: 'POST' });
        toast(`Opened in Terminal with ${rs.provider === 'openai' ? 'Codex' : 'Claude Code'}. What you write there shows up here. Close it there before you write here.`);
        if (rs === state.current) setStatus('closed');
      } catch (er) { toast(er.message, false); }
      t.disabled = false;
      break;
    }
    case 'library-refresh': await refreshLibrary();break;
    case 'library-stop': await api('/api/library/stop',{method:'POST'});break;
    case 'library-sources': await showLibrarySources();break;
    case 'library-add-source': await addLibrarySourceUI();break;
    case 'library-conversations': libraryView='conversations';state.memTab='archive';render();break;
    case 'ask-browse': closeSheet(); libraryView = 'conversations'; state.memTab = 'archive'; if (state.route === 'memory') render(); else go('memory'); break;
    case 'mem-search': openMemSearch(); break;
    case 'setup-hide': store.set('aio-setup-hide', '1'); paintSetup(); toast('Hidden on this device. Shared memory and the Later list stay in Settings → General.'); break;
    case 'mem-search-on': setMemSearch(true, t); break;
    case 'mem-search-off': setMemSearch(false, t); break;
    case 'library-back': libraryView='files';render();break;
    case 'library-raw': renderLibraryReader(true);break;
    case 'library-read': renderLibraryReader(false);break;
    case 'library-download': if(libraryOpened)downloadLibraryText(libraryOpened.name,libraryOpened.content);break;
    case 'archive-stop': await api('/api/archive/stop',{method:'POST'}); break;
    case 'archive-sync': await runArchiveJob(false); break;
    case 'archive-analyze': await runArchiveJob(true); break;
    case 'archive-import': $('#archive-upload')?.click(); break;
    case 'archive-prev': archiveFilters.offset = Math.max(0, archiveFilters.offset - 40); await loadArchive(); break;
    case 'archive-next': archiveFilters.offset += 40; await loadArchive(); break;
    case 'archive-download': downloadArchive(); break;
    case 'sync-go': t.disabled = true; await startSync(); t.disabled = false; break;
    case 'mem-edit': state.memEdit = true; state.memDraft = state.memRead?.content ?? ''; { const el = $('#mem-detail'); if (el) el.innerHTML = memDetailHTML(); } $('#mem-edit-text')?.focus(); break;
    case 'mem-cancel': state.memEdit = false; state.memDraft = null; if (!state.memRead?.mtime) state.memRead = null; { const el = $('#mem-detail'); if (el) el.innerHTML = memDetailHTML(); } break;
    case 'mem-save': {
      const r = state.memRead; if (!r) break;
      t.disabled = true;
      try { await saveMemFile(r, $('#mem-edit-text')?.value ?? state.memDraft ?? ''); state.memEdit = false; state.memDraft = null; await memOpenFile(r.path, true); }
      catch (e) { toast(e.message, false); t.disabled = false; }
      break;
    }
    case 'instr-edit': if (instrSheet) { instrSheet.edit = true; paintInstrSheet(); $('#instr-edit-text')?.focus(); } break;
    case 'instr-cancel': if (instrSheet) { instrSheet.edit = false; paintInstrSheet(); } break;
    case 'instr-save': {
      const r = instrSheet?.r; if (!r) break;
      t.disabled = true;
      try {
        await saveMemFile(r, $('#instr-edit-text').value, () => { if ($('#instr-edit-text') || instrSheet?.r.path === r.path) sheetInstruction(r.path); });
        await sheetInstruction(r.path);
        const side = $('#wr-pj-side'); if (side && state.route === 'project') keepPanelScroll(side, () => { side.innerHTML = wrProjSide(state.projectId); });
      } catch (e) { toast(e.message, false); t.disabled = false; }
      break;
    }
    case 'set-workdir': closeSheet(); go('settings'); /* Settings → General */ setTimeout(() => { const i = $('#work-dir'); if (i) { i.focus(); i.scrollIntoView({ block: 'center' }); } }, 80); break;
    case 'cf-use': { const f = $('#cf-form'); if (f) await createFolder(f.dataset.pid, true); break; }
    case 'collect': if (!state.memGeneral) state.memGeneral = await api('/api/memory/general').catch(() => null); sheetCollect(); break;
    case 'collect-go': t.disabled = true; await startCollect(); t.disabled = false; break;
    case 'setup-go': t.disabled = true; await startSetup(); t.disabled = false; break;
    case 'ask-go': startAsk(); break;
    case 'ask-memory': sheetAsk(state.memSel === '__general' ? 'general' : project(state.memSel) ? state.memSel : 'all'); break;
    case 'transfer': case 'takeover': openTransfer(); break;
    case 'ver-write-here': state.verWrite = state.current?.id; $('#composer')?.classList.remove('moved'); $('#composer-text')?.focus(); break;
    case 'latest-only': store.set('aio-latest-only', latestOnly() ? '0' : '1'); render(); break;
    case 'edit-pin': case 'edit-archive': {
      const id = t.dataset.sid, cur = state.data?.sessions.find((x) => x.id === id);
      try {
        if (d.act === 'edit-pin') { await setFlags(id, { pinned: !cur?.pinned }); closeSheet(); toast(cur?.pinned ? 'Unpinned' : 'Pinned'); }
        else if (cur?.projArchived) { closeSheet(); await archiveProject(cur.project_id, false); return; }
        else if (cur?.archived) { await setFlags(id, { archived: false }); closeSheet(); toast('Moved back to the lists'); }
        else { await setFlags(id, { archived: true }); closeSheet(); toast(ARCHIVED_MSG, true, { label: 'Undo', fn: async () => { await setFlags(id, { archived: false }); afterFlagChange(); } }); }
        afterFlagChange();
      } catch (er) { toast(er.message, false); }
      break;
    }
    case 'organize': orgFlow.then = null; openOrganize(); break;
    case 'org-fapply': t.disabled = true; await organizeFolderApply(); t.disabled = false; break;
    case 'org-suggest': case 'org-again': organizeSuggest(); break;
    case 'org-apply': t.disabled = true; await organizeApply(); t.disabled = false; break;
    case 'heavy-later': heavyLater(); break;
    case 'do-transfer': doTransfer(); break;
    case 'stop': {
      t.disabled = true;
      try { await api(`/api/sessions/${state.current.id}/interrupt`, { method: 'POST' }); toast('Stopping…'); } catch (er) { toast(er.message, false); }
      t.disabled = false;
      break;
    }
    case 'ctx': $('#session')?.classList.toggle('show-ctx'); break;
    case 'grid-fill': fillGrid(); render(); break;
    case 'rail-more': state.railMore += 10; paintRail(); break;
    case 'rail-less': state.railMore = 0; paintRail(); break;
    case 'rail-tab': state.railTab = d.id; store.set('aio-rail-tab', d.id); paintRail(); $('#rail').scrollTop = 0; break;
    case 'rail-in': state.railProj = d.id; paintRail(); $('#rail').scrollTop = 0; break;
    case 'rail-out': state.railProj = null; paintRail(); break;
    case 'theme-toggle': setTheme(theme() === 'dark' ? 'light' : 'dark'); if ('closeAfter' in d) closeSheet(); break;
    case 'theme-set': setTheme(d.theme === 'dark' ? 'dark' : 'light'); if (state.route === 'connections') render(); break;
    case 'nav-toggle': {
      const min = !document.documentElement.classList.contains('nav-min');
      setNavMin(min);
      store.set('aio-nav2', min ? 'rail' : 'open');
      t.blur();
      break;
    }
    case 'rail-toggle': {
      const off = store.get('aio-rail') !== 'off';
      store.set('aio-rail', off ? 'off' : 'on');
      $('#session')?.classList.toggle('rail-off', off);
      t.classList.toggle('on', !off); t.setAttribute('aria-pressed', String(!off)); t.dataset.tip = railTip(!off);
      if (!off) paintRail();
      break;
    }
    case 'to-grid': {
      const id = state.sessionId;
      if (id && !state.grid.includes(id)) { const free = state.grid.indexOf(null); state.grid[free === -1 ? 0 : free] = id; saveGrid(); }
      go('grid'); break;
    }
    case 'add-account': acctFlow.provider = d.prov || 'claude'; acctFlow.auth = 'subscription'; acctFlow.step = 1; sheetAccount(); break;
    case 'signin-start': try { const r = await api(`/api/accounts/${acctFlow.account.id}/login`, { method: 'POST' }); acctFlow.command = r.command; sheetSignIn({ running: true }); pollSignIn(); } catch (er) { toast(er.message, false); } break;
    case 'signin-close': clearInterval(signInPoll); closeSheet(); acctFlow.step = 1; state.connTab = 'accounts'; await refresh(); go('connections'); break;
    case 'copy-cmd': copyText($('#signin-cmd')); break;
    default: break;
  }
});

document.addEventListener('input', (e) => {
  const t = e.target;
  if (t.id === 'mem-edit-text') state.memDraft = t.value;
  if(t.id==='library-q'&&state.memMode==='map'){mmFind(t.value);return;}
  if(t.id==='library-q'){libraryFilters.q=t.value;libraryFilters.offset=0;clearTimeout(libraryTimer);libraryTimer=setTimeout(loadMemFind,250);}
  if (t.id === 'archive-q') { archiveFilters.q = t.value; archiveFilters.offset = 0; clearTimeout(archiveSearchTimer); archiveSearchTimer = setTimeout(loadArchive, 250); }
  if (t.id === 'q') { state.q = t.value; clearTimeout(searchTimer); searchTimer = setTimeout(() => { runSearch(); }, 250); }
  if (t.id === 'project-name') { const f = $('#project-folder'); if (f) f.placeholder = projectFolderPlaceholder(t.value); }
  if (t.id === 'new-cwd') { draft.cwdTouched = true; draft.cwd = t.value; paintNsCwdPill(); document.querySelectorAll('.folder-chip').forEach((x) => x.classList.toggle('on', x.dataset.cwd === t.value)); paintCwdWarn(); paintNsSum(); }
  if (t.id === 'composer-text') { fitComposer(t); if (state.current) setDraft(state.current.id, t.value); }
  if (t.id === 'new-text') { draft.text = t.value; store.set('aio-new-text', t.value); }
  if (t.id === 'hn-text') { draft.text = t.value; store.set('aio-new-text', t.value); t.style.height = 'auto'; t.style.height = `${Math.min(t.scrollHeight, 260)}px`; }
  if ((t.id === 'pjsk-import' || t.id === 'sk-import') && t.value) { skillImport(t.value, t.id === 'pjsk-import' ? t.dataset.pid : null); t.value = ''; }
  if (t.id === 'pjsk-lib-q') { const q = t.value.trim().toLocaleLowerCase('tr'); document.querySelectorAll('#pjsk-lib-list [data-q]').forEach((r) => { r.hidden = !!q && !r.dataset.q.includes(q); }); }
  if (t.id === 'wd-pick' && t.value) { saveWorkDir(t.value).then(() => { const w = $('#welcome-wd'); if (w) w.innerHTML = wdRowHTML(); }); }
  if (t.id?.startsWith('orgfold-')) { const gi = t.id.slice(8), b = $(`#orgfold-t-${gi}`), c = $(`[data-orgfolder="${gi}"]`); if (b && t.value) { b.textContent = home(t.value); c.checked = true; const w = b.nextElementSibling; if (w) w.textContent = 'you chose this folder'; } }
  if (t.id === 'wz-wd' && t.value) { wz.wd = t.value.replace(/^~(?=\/|$)/, state.data?.home || '~'); paintWelcome(); }
  if (t.name === 'wz-past') { wz.past = t.value; paintWelcome(); }
  if (t.id === 'wd-home' && t.value) { saveWorkDir(t.value).then(() => { if (state.route === 'home') render(); }); }
  if (t.id === 'art-q') { state.artQ = t.value; paintArtifacts(); }
  if (t.id === 'hm-pq') { state.hmProjQ = t.value; hmPaintProjects(); }
  if (t.id === 'hn-cwd') { draft.cwd = t.value; draft.cwdTouched = true; hmPaintComposer(); } // from the folder window ("Choose a folder" in New session)
  if (t.id === 'guide-q') { state.guideQ = t.value; paintGuide(); }
  if (t.id === 'rail-q') { state.railQ = t.value; const l = $('#rail-list'); if (l) l.innerHTML = railBody(); }
});

document.addEventListener('change', async (e) => {
  const t = e.target;
  if (t.dataset.archiveProject) { try { await api(`/api/archive/${t.dataset.archiveProject}/project`,{method:'PATCH',body:{project_id:t.value||null}});await loadArchive(); } catch(e){toast(e.message,false);} }
  if (t.id==='archive-history' && t.value && archiveOpened) { const b=await api(`/api/archive/${archiveOpened.id}/history/${t.value}`); $('#archive-history-content').innerHTML=`<p>${esc(b.content.topic)}</p><ul class="archive-items">${archiveItems(b.content.items)}</ul>`; }
  if (t.dataset.archiveFilter) { archiveFilters[t.dataset.archiveFilter] = t.value; archiveFilters.offset = 0; await loadArchive(); }
  if (t.id === 'archive-upload') await uploadArchive(t.files[0]);
  if (t.id === 'art-upload') { await uploadArchive(t.files[0]); t.value = ''; state.artifactsAt = 0; loadArtifacts(true); }
  if (t.matches('[data-telemetry-toggle]')) {
    try { state.data.settings = await api('/api/settings', { method: 'PATCH', body: { telemetry: t.checked } }); await loadTelemetry(); toast(t.checked ? 'Thanks! Anonymous usage stats are on' : 'Usage stats are off. Nothing more is sent'); } catch (er) { toast(er.message, false); }
  }
  if (t.matches('[data-acct-toggle]')) {
    try { await api(`/api/accounts/${t.dataset.acctToggle}`, { method: 'PATCH', body: { enabled: t.checked } }); await refresh(); } catch (er) { toast(er.message, false); }
  }
  if (t.matches('[data-aauth]')) { acctFlow.auth = t.value; sheetAccount(); }
  if (t.id === 's-project' && state.current) {
    if (t.value === '__new') { t.value = state.current.project_id || ''; projectFlow = { edit: null, assignTo: state.current.id, color: null }; sheetProject(); return; }
    try {
      const r = await setFlags(state.current.id, { project_id: t.value || null });
      movedToast(r, t.value, `Added to ${project(t.value)?.name}`);
      refreshSoon();
    } catch (er) { toast(er.message, false); t.value = state.current.project_id || ''; }
  }
  if (t.id === 's-model' && state.current) {
    const prev = state.current.model || '';
    try {
      await api(`/api/sessions/${state.current.id}/model`, { method: 'POST', body: { model: t.value || null } });
      state.current.model = t.value || null;
      const dm = $('#d-model'); if (dm) dm.textContent = `${PROVIDERS[state.current.provider].name} · ${t.value ? modelName(state.current.account_id, t.value) : defaultModelLabel(state.models?.[state.current.account_id])}`;
      if (!state.stream) add(note(`Model: ${t.value ? modelName(state.current.account_id, t.value) : 'account default'}`));
      toast(`Next messages use ${t.value ? modelName(state.current.account_id, t.value) : 'the default model'}`);
    } catch (er) { toast(er.message, false); t.value = prev; }
  }
  if (t.id === 'sync-model') syncFlow.model = t.value;
  if (t.id === 'collect-model') collectFlow.model = t.value;
  if (t.id === 'setup-model') setupFlow.model = t.value;
  if (t.id === 'ask-model') askFlow.model = t.value;
  if (t.id === 'mm-model') mmFlow.model = t.value;
  if (t.id === 'art-proj') { state.artProj = t.value; paintArtifacts(); }
  if (t.id === 'hn-acct') { draft.accts = [t.value]; hmPaintComposer(); }
  if (t.closest?.('.ns-sel')) syncPills(t.closest('.ns-sel')); // text shown on phone (the select is invisible)
  if (t.id === 'hn-model') { const a = acct(draft.accts[0]); if (a) draft.models[a.provider] = t.value; syncPills($('#home-new')); }
  if (t.id === 'hn-project') { draft.project = t.value; draft.cwdTouched = false; hmPaintComposer(); } // folder per the new selection
  if (t.id === 'ask-scope') { sheetAsk(t.value); return; }
  if (t.id === 'new-model-claude') draft.models.claude = t.value;
  if (t.id === 'new-model-openai') draft.models.openai = t.value;
  if (t.id === 'proj-filter') { state.projFilter = t.value; rerenderList(); return; }
  if (t.dataset.panepick !== undefined) { setPane(Number(t.dataset.panepick), t.value || null); return; }
  if (t.dataset.gridproj !== undefined && t.value) { loadProjectIntoGrid(t.value); return; }
  if (t.dataset.memplace && t.value) {
    const dir = t.dataset.memplace, pid = t.value; t.value = '';
    if (await addPlace(pid, dir)) { state.memUnfiled = null; state.memRead = null; delete state.projMem?.[pid]; await loadMemoryOverview(); }
    return;
  }
  if (t.dataset.placelink && t.value) {
    const dir = t.dataset.placelink;
    if (t.value === '__new') { t.value = ''; projectFlow = { edit: null, assignTo: null, color: null, folder: dir, name: base(dir) }; sheetProject(); return; }
    await addPlace(t.value, dir);
    return;
  }
  if (t.id === 'new-project' && t.value === '__new') { t.value = draft.project || ''; nsNewProject(); return; }
  if (t.id === 'new-project') {
    draft.project = t.value;
    // If the folder wasn't changed by hand, switch to the new project's last folder; if it was, only refresh the suggestions
    const touched = draft.cwdTouched; saveDraft(); draft.cwdTouched = touched; sheetNew();
  }
  if (t.id === 'new-skill') {
    saveDraft(); draft.skill = t.value; nsSyncSkill(acct(draft.accts[0])?.provider);
    const ta = $('#new-text'); if (ta) { ta.value = draft.text; ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }
  }
  if (t.id === 'new-perm') draft.claudePerm = t.value;
  if (t.id === 'new-sandbox') draft.codexSandbox = t.value;
  if (t.id === 'new-gmode') draft.geminiMode = t.value;
  if (t.id === 'new-kmode') draft.kimiMode = t.value;
  if (t.id === 's-mode') { try { await api(`/api/sessions/${state.current.id}/mode`, { method: 'POST', body: { mode: t.value } }); toast(`Permissions: ${PERM_MODES[state.current.provider]?.[t.value] || t.value}`); } catch (er) { toast(er.message, false); } }
  if (t.id === 'switch-acct' && state.current && t.value !== state.current.account_id) {
    try { await api(`/api/sessions/${state.current.id}/account`, { method: 'POST', body: { account_id: t.value } }); await refresh(); go('session', { session: state.current.id }); toast(`Now using ${acct(t.value)?.label}`); } catch (er) { toast(er.message, false); t.value = state.current.account_id; }
  }
});

// New session: closes on click outside the account menu
document.addEventListener('click', (e) => { const m = $('.ns-menu:not([hidden])'); if (m && !e.target.closest('.ns-acct')) { m.hidden = true; $('[data-nsacct]')?.setAttribute('aria-expanded', 'false'); } }, true);
// Runs after the main change handler; if the value is reverted (error, "+ New project…") the label stays current too
document.addEventListener('change', (e) => { if (e.target.matches?.('.tool-pill select')) setTimeout(() => syncPills(), 0); });
// Memory → Session search: two optional settings (permission, reminder)
document.addEventListener('change', (e) => { const k = e.target.dataset?.msopt; if (k) memSearchOption(k, e.target.checked, e.target); });
document.addEventListener('focusout', (e) => { if (e.target.matches?.('.tool-pill select')) setTimeout(() => syncPills(), 0); });

document.addEventListener('submit', (e) => {
  e.preventDefault();
  if (e.target.id === 'composer') sendMessage();
  if (e.target.id === 'new-form') startNew();
  if (e.target.id === 'acct-form') submitAccount();
  if (e.target.id === 'project-form') submitProject();
  if (e.target.matches('[data-lateradd]')) laterAdd(e.target);
  if (e.target.matches('[data-todoadd]')) todoAdd(e.target);
  if (e.target.id === 'place-form') submitPlace(e.target.dataset.pid);
  if (e.target.id === 'cf-form') createFolder(e.target.dataset.pid);
  if (e.target.id === 'settings-form') saveWorkDir($('#work-dir').value.trim());
  if (e.target.id === 'mem-try') memTrySearch();
  if (e.target.dataset.editname) renameFromEdit(e.target.dataset.editname, $('#edit-title').value.trim());
});
async function renameFromEdit(id, title) {
  const s = state.data?.sessions.find((x) => x.id === id);
  if (!title || title === s?.title) { closeSheet(); return; }
  try { await api(`/api/sessions/${id}/rename`, { method: 'POST', body: { title } }); if (s) { s.title = title; s.title_full = null; } closeSheet(); toast('Session renamed'); afterFlagChange(); }
  catch (er) { toast(er.message, false); }
}

document.addEventListener('keydown', (e) => {
  if (state.route === 'session' && e.ctrlKey && !e.metaKey && !e.altKey) {
    if (/^[1-9]$/.test(e.key)) { const s = railOrder()[Number(e.key) - 1]; if (s) { e.preventDefault(); switchSession(s.id); } return; }
  }
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); closeSheet(); openAllSessions({ focus: true }); }
  // T: add a to-do from any page (not while typing, with a window open, or in an embedded pane)
  if ((e.key === 't' || e.key === 'T') && !e.metaKey && !e.ctrlKey && !e.altKey && !EMBED && !state.wrOpen && !$('#sheet-root').innerHTML
    && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName) && !document.activeElement?.isContentEditable && state.token) { e.preventDefault(); sheetTodo(); return; }
  if (e.key === 'Escape' && $('.ns-menu:not([hidden])')) { $('.ns-menu').hidden = true; $('[data-nsacct]')?.setAttribute('aria-expanded', 'false'); return; }
  if (e.target.id === 'hn-text' && e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); if (!$('#hn-go')?.disabled) hmStart(); return; }
  if (['new-text', 'new-title'].includes(e.target.id) && e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); if (!$('#new-go')?.disabled) startNew(); return; }
  if (e.key === 'Escape') {
    if (EMBED && !$('#sheet-root').innerHTML) parent.postMessage({ type: 'pane-escape' }, location.origin);
    if ($('#wz-sheet')) return; // the welcome wizard doesn't close with Esc
    if ($('#sheet-root').innerHTML) closeSheet(); else if (state.wrOpen) wrClose();
  }
  if (state.route === 'warroom' && wrKey(e)) return;
  if (e.key === 'Enter' && e.target.matches?.('[data-rename]')) { e.preventDefault(); e.target.blur(); }
  if ((e.key === 'Enter' || e.key === ' ') && e.target.matches?.('[data-copyid]')) { e.preventDefault(); e.target.click(); return; }
  if ((e.key === 'Enter' || e.key === ' ') && e.target.matches?.('.row[data-session], .hm-cc[data-session]')) { e.preventDefault(); go('session', { session: e.target.dataset.session }); }
  if ((e.key === 'Enter' || e.key === ' ') && e.target.matches?.('.row[data-openproject]')) { e.preventDefault(); e.target.click(); }
  if (e.target.id === 'ask-q' && e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); if (!$('[data-act="ask-go"]')?.disabled) startAsk(); return; }
  if (e.target.id === 'composer-text' && e.key === 'Enter' && !e.shiftKey && !e.isComposing && (matchMedia('(min-width: 861px)').matches || (EMBED && matchMedia('(hover: hover) and (pointer: fine)').matches))) { e.preventDefault(); sendMessage({ now: e.metaKey || e.ctrlKey }); }
});

// Board stream: the summary refreshes when session states change
async function boardStream() {
  for (;;) {
    try {
      await sse('/api/board/stream', (ev) => {
        if (ev.type === 'queue') { qBoardEvent(ev); return; }
        if (ev.type === 'addon') { try { addonMods[ev.addon]?.mod?.onEvent?.(ev); } catch (er) { console.error(er); } return; }
        if (ev.type === 'schedules') { loadSchedules(true); return; }
        wrBoardEvent(ev);
        if (ev.type === 'new' || ev.status) refreshSoon();
        else if (ev.type === 'session' && state.data) {
          const s = state.data.sessions.find((x) => x.id === ev.id);
          if (s && ev.last) { s.last = ev.last; s.updated_at = Date.now(); if (onScreen(ev.id) && !document.hidden) markSeen(ev.id); }
          if (state.route === 'home') refreshSoon();
          paintRail();
        }
      });
    } catch { /* reconnect */ }
    await new Promise((r) => setTimeout(r, 3000));
  }
}

// ---------- Shared conversation archive ----------
const archiveFilters = { q: '', group: '', source: '', from: '', to: '', offset: 0 };
let archiveSearchTimer, archivePoll, archiveRequest = 0, archiveOpened;
const archiveDate = (ts) => ts ? new Date(ts).toLocaleDateString(undefined, {year:'numeric',month:'short',day:'numeric'}) : 'Unknown date';
function archiveTabs() {
  return `<div class="archive-tabs" role="tablist" aria-label="Memory sections">${[['overview','Overview'],['archive','Archive'],['decisions','Decisions'],['notes','Assistant memory'],['files','Notes files']].map(([id,label]) => `<button class="btn ${state.memTab === id ? 'primary' : 'ghost'}" role="tab" aria-selected="${state.memTab === id}" data-memtab="${id}">${label}</button>`).join('')}</div>`;
}
function viewConversationArchive() {
 return `<div class="wr navy wr-mempage"><header class="wr-head"><button class="btn sm icon ghost" type="button" data-act="library-back" aria-label="Back to memory files" title="Back to memory files">${icon('back', 'sm')}</button><div class="wr-brand"><span class="wr-mark">${icon('search')}</span><div><h1>Conversations</h1><small class="hide-mobile">Everything shared memory can search: your past Claude Code, Codex, Claude Desktop and AI Office conversations.</small></div></div></header>
 <div class="page archive-page">
 <div class="archive-toolbar">${state.memSearch?.on ? '' : '<button class="btn" data-act="archive-sync">Refresh conversations</button>'}<button class="btn ghost" data-act="archive-import" title="Export your chats from claude.ai (Settings → Privacy → Export data) and import conversations.json here">Add claude.ai chats</button><input hidden type="file" id="archive-upload" accept=".json,application/json"></div>
 <p class="muted lib-help">${state.memSearch?.on ? 'Shared memory is on: new conversations are copied every hour and before each search.' : 'Shared memory is off: conversations are copied only when you press Refresh.'} Your claude.ai chats are not on this Mac; add them with an export from claude.ai. Searching does not call a model.</p><div id="archive-status">${archiveStatus()}</div>
 <div class="archive-filters"><label>Project or folder<select id="archive-group" data-archive-filter="group"><option value="">All projects and folders</option></select></label><label>Source<select id="archive-source" data-archive-filter="source"><option value="">All sources</option></select></label><label>From<input type="date" data-archive-filter="from" value="${esc(archiveFilters.from)}"></label><label>Through<input type="date" data-archive-filter="to" value="${esc(archiveFilters.to)}"></label></div>
 <label class="search-big">${icon('search','lg')}<input id="archive-q" type="search" placeholder="Search conversation text…" value="${esc(archiveFilters.q)}"></label><div id="archive-content">${state.archive?archiveRows(state.archive):'<div class="loading">Loading…</div>'}</div></div></div>`;
}
function archiveStatus() {
  if (state.archiveUnavailable) return '<div class="panel panel-pad"><b>The server needs a restart</b><p>The page has been updated, but the running server has not loaded the conversation archive yet. Restart AI Office on the Mac, then reload this page.</p><code>ai-office restart</code><p>Restarting closes running AI Office sessions. Existing conversations are preserved.</p></div>';
  const a=state.archive;
  if (!a) return '<span class="muted">Loading archive…</span>';
  const j=a.job;
  return `<div class="archive-stats"><span><b>${a.total}</b> matching conversations</span><span>${a.synced_at ? `Synced ${ago(a.synced_at)}` : 'Not synced yet'}</span></div>
    ${j?.running ? `<p>${esc(j.phase)}${j.total ? ` · ${j.done}/${j.total}` : '…'} <button class="btn sm" data-act="archive-stop">Stop</button></p>` : ''}
    ${j?.errors?.length ? `<details class="archive-errors"><summary>${j.errors.length} issues — some records may be incomplete</summary>${j.errors.map((e)=>`<p>${esc(e)}</p>`).join('')}</details>` : ''}
    <details class="archive-coverage"><summary>Sources and coverage</summary>${a.coverage.map((s)=>`<div><b>${esc(s.label)}</b><span>${s.count} records · ${esc(s.status)}</span></div>`).join('')}<p>Cloud-only Claude chats require a conversations.json export. Attachments are not copied. Source files are read only.</p></details>`;
}
function archiveEvidence(item) {
  return `<div class="archive-evidence">${item.refs.map((ref,i) => { const [id,message]=ref.split(':'); return `<button class="btn sm ghost" data-archive="${esc(id)}" data-message="${esc(message)}">Source ${i+1} ↗</button>`; }).join('')}</div>`;
}
const archiveStatusLabel = {proposed:'Proposed',completed:'Completed',verified:'Verified',open:'Open',resolved:'Resolved',decided:'Decided',superseded:'Superseded'};
function archiveItems(items) {
  return items.map((item)=>`<li><span class="archive-badge status-${esc(item.status)}">${archiveStatusLabel[item.status] || esc(item.status)}</span><p>${esc(item.text)}</p>${archiveEvidence(item)}</li>`).join('');
}
function archiveContent() {
  if (state.archiveUnavailable) return '';
  const a=state.archive;
  if (!a) return '<div class="loading">Loading…</div>';
  const filtered=archiveFilters.q || archiveFilters.source || archiveFilters.from || archiveFilters.to;
  if (state.memTab==='archive' || filtered) return archiveRows(a, state.memTab==='decisions');
  const groups=a.groups.filter((g)=>!archiveFilters.group || g.key===archiveFilters.group);
  if (!groups.length) return '<div class="empty panel">No conversations indexed yet. Sync conversations to build your archive.</div>';
  return `<div class="archive-grid">${groups.map((g)=>{
    const b=g.brief?.content;
    const categories=state.memTab==='decisions' ? [['decision','Decisions']] : [['work','Recent work'],['decision','Decisions'],['followup','Follow-ups']];
    return `<article class="panel panel-pad archive-project"><div class="section-title"><h2>${esc(g.name)}</h2><span class="meta">${g.count} conversations</span></div><p class="muted">Latest activity ${archiveDate(g.updated_at)}${g.brief ? ` · Overview built ${ago(g.brief.updated_at)}` : ''}</p>${g.stale ? '<p class="archive-stale">Overview needs updating</p>' : ''}
    ${b ? `<p>${esc(b.topic)}</p>${categories.map(([kind,label])=>{const items=b.items.filter((i)=>i.kind===kind);return items.length?`<section><h3>${label}</h3><ul class="archive-items">${archiveItems(items.slice(-3).reverse())}</ul>${items.length>3?`<details><summary>${items.length-3} earlier entries</summary><ul class="archive-items">${archiveItems(items.slice(0,-3).reverse())}</ul></details>`:''}</section>`:'';}).join('')}` : '<p class="muted">Conversations are searchable. Choose Update overview to extract work, decisions and follow-ups with source links.</p>'}</article>`;
  }).join('')}</div>`;
}
function archiveRows(a, decisionsOnly=false) {
  if (!a.records.length) return '<div class="empty panel">No conversations match these filters.</div>';
  return `${state.memTab!=='archive'?'<p class="muted">Filtered conversation snapshots. Each summary describes the state at that conversation’s date.</p>':''}<div class="archive-records">${a.records.map((r)=>{
    const b=r.brief?.content;
    return `<article class="panel panel-pad archive-record"><button class="archive-title" data-archive="${r.id}">${esc(r.title)} ↗</button><div class="archive-meta">${esc(r.group_name)} · ${archiveDate(r.updated_at)} · ${r.message_count} entries</div><div class="archive-meta">${esc(r.sources.map((s)=>s.label).join(' · '))}</div><label class="archive-assignment">Project<select aria-label="Project for ${esc(r.title)}" data-archive-project="${r.id}"><option value="">Unassigned</option>${(state.data?.projects||[]).map((p)=>`<option value="${esc(p.id)}" ${r.project_id===p.id?'selected':''}>${esc(p.name)}</option>`).join('')}</select></label>
      ${r.brief?.fingerprint!==r.fingerprint?'<span class="archive-stale">Summary needs updating</span>':''}
      ${r.hits.map((hit)=>`<button class="archive-hit" data-archive="${r.id}" data-message="${esc(hit.message_id)}">${esc(hit.snippet)}</button>`).join('')}
      ${b ? `<p>${esc(b.topic)}</p><details><summary>${decisionsOnly?'Decisions':'Work, decisions and follow-ups'}</summary><ul class="archive-items">${archiveItems(b.items.filter((i)=>!decisionsOnly || i.kind==='decision'))}</ul></details>`:''}</article>`;
  }).join('')}</div><div class="archive-pagination"><button class="btn" data-act="archive-prev" ${archiveFilters.offset===0?'disabled':''}>Previous</button><span>${archiveFilters.offset+1}–${Math.min(archiveFilters.offset+40,a.total)} of ${a.total}</span><button class="btn" data-act="archive-next" ${archiveFilters.offset+40>=a.total?'disabled':''}>Next</button></div>`;
}
async function loadArchive() {
  const request=++archiveRequest;
  try {
    const data=await api(`/api/archive?${new URLSearchParams(archiveFilters)}`);
    if (request!==archiveRequest) return;
    const first=!state.archive; state.archiveUnavailable=false; state.archive=data;
    if(state.route==='memory') {
      if(first && !['notes','files'].includes(state.memTab)) { $('#view').innerHTML=viewMemory(); }
      else { const content=$('#archive-content');if(content)content.innerHTML=archiveContent();const status=$('#archive-status');if(status)status.innerHTML=archiveStatus(); }
      const group=$('#archive-group'); if(group)group.innerHTML=`<option value="">All projects and folders</option>${data.groups.map((g)=>`<option value="${esc(g.key)}" ${archiveFilters.group===g.key?'selected':''}>${esc(g.name)}</option>`).join('')}`;
      const source=$('#archive-source'); if(source)source.innerHTML=`<option value="">All sources</option>${data.sources.map((s)=>`<option ${archiveFilters.source===s?'selected':''}>${esc(s)}</option>`).join('')}`;
      for (const btn of document.querySelectorAll('[data-act="archive-sync"], [data-act="archive-analyze"], [data-act="archive-import"]')) btn.disabled=!!data.job?.running;
    }
    if(data.job?.running) watchArchive();
  } catch(e) {
    if (request!==archiveRequest) return;
    if(e.status===404) {
      state.archiveUnavailable=true;
      const el=$('#archive-status');if(el)el.innerHTML=archiveStatus();
      const content=$('#archive-content');if(content)content.innerHTML='';
      for(const btn of document.querySelectorAll('[data-act="archive-sync"], [data-act="archive-analyze"], [data-act="archive-import"]'))btn.disabled=true;
      return;
    }
    toast(e.message,false); const el=$('#archive-status');if(el)el.textContent=e.message;
  }
}
function watchArchive() {
  if(archivePoll)return;
  archivePoll=setInterval(async()=>{
    try {
      const job=await api('/api/archive/job');
      if(state.archive)state.archive.job=job;
      const el=$('#archive-status');if(el)el.innerHTML=archiveStatus();
      if(!job.running){clearInterval(archivePoll);archivePoll=null;await loadArchive();toast(job.errors.length?'Archive finished with issues. Check Sources and coverage.':'Archive updated',!job.errors.length);}
    }catch{clearInterval(archivePoll);archivePoll=null;}
  },2500);
}
async function runArchiveJob(analyze) {
  try { const job=await api(`/api/archive/${analyze?'analyze':'sync'}`,{method:'POST'});if(state.archive)state.archive.job=job;await loadArchive();watchArchive(); }
  catch(e){toast(e.message,false);}
}
async function uploadArchive(file) {
  if(!file)return;
  try {
    if(file.size>100*1024*1024)throw new Error('The export must be smaller than 100 MB');
    const data=JSON.parse(await file.text());
    const result=await api('/api/archive/import',{method:'POST',body:data});
    toast(`Imported ${result.imported} conversations`);await loadArchive();
  }catch(e){toast(e.message,false);}
}
async function openArchive(id,message='') {
  openSheet(`${sheetHead('Loading conversation…')}<div class="sheet-body">Loading…</div>`,{wide:true});
  try {
    const r=await api(`/api/archive/${encodeURIComponent(id)}`);archiveOpened=r;
    openSheet(`${sheetHead(esc(r.title),`${archiveDate(r.updated_at)} · ${esc(r.sources.map((s)=>s.label).join(' · '))}`)}
      <div class="sheet-body archive-transcript"><details><summary>Archive details · ${r.history.length} summary versions</summary><p>${esc(r.cwd)}</p>${r.sources.filter((s)=>s.path).map((s)=>`<p>${esc(s.path)}</p>`).join('')}<label>Previous summaries<select id="archive-history"><option value="">Choose a version</option>${r.history.map((h)=>`<option value="${h.fingerprint}">${new Date(h.updated_at).toLocaleString()}</option>`).join('')}</select></label><div id="archive-history-content"></div><p>Markdown is stored locally in ~/.ai-office/archive/sessions/ (or your configured AI_OFFICE_HOME).</p></details>
      ${r.messages.map((m)=>`<article id="archive-msg-${m.id}" class="archive-message ${m.id===message?'archive-highlight':''}"><header>${esc(m.role)} · ${archiveDate(m.ts)}</header>${['tool','result'].includes(m.role)?`<details ${m.id===message?'open':''}><summary>${esc(m.text.slice(0,100))}</summary><pre>${esc(m.text)}</pre></details>`:`<pre>${esc(m.text)}</pre>`}</article>`).join('')}</div>
      <div class="sheet-foot">${r.office_id?`<button class="btn" data-go="session" data-session="${esc(r.office_id)}">Open live session</button>`:''}<button class="btn" data-act="archive-download">Download Markdown</button><button class="btn" data-close>Close</button></div>`,{wide:true});
    if(message)document.getElementById(`archive-msg-${message}`)?.scrollIntoView({block:'center'});
  }catch(e){closeSheet();toast(e.message,false);}
}
function downloadArchive() {
  if(!archiveOpened)return;
  const url=URL.createObjectURL(new Blob([archiveOpened.markdown],{type:'text/markdown;charset=utf-8'}));
  const a=document.createElement('a');a.href=url;a.download=`${archiveOpened.title.replace(/[^\p{L}\p{N} _-]/gu,'').slice(0,100)||'conversation'}.md`;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
}

// ---------- Markdown memory library ----------
let libraryView='files',libraryTimer,libraryPoll,libraryRequest=0,libraryOpened;
const libraryFilters={q:'',scope:'all',offset:0};
/**
 * Memory: memory lives in the tools' own files (Claude Code's folder memory, CLAUDE.md, AGENTS.md); AI Office only reads and shows it.
 * Larger version of the War Room project panel: search and items needing sync on top, projects on the left (+ unfiled folders),
 * the selected one's folders and files on the right (files read in place), shared rules as one line at the bottom.
 */
state.memSel = store.get('aio-mem-sel') || '';
state.memAllMode = store.get('aio-mem-all-mode') || 'project';
state.memMode = store.get('aio-mem-mode') || 'files'; // files: Memory Files (note files) · map: Memory Graph (map built with AI)
function viewMemory(){
 if(libraryView==='conversations')return viewConversationArchive();
 if(!state.memSearch&&!memSearchLoading){memSearchLoading=true;loadMemSearch().finally(()=>{memSearchLoading=false;});}
 const map = state.memMode === 'map';
 return `<div class="wr navy wr-mempage"><header class="wr-head"><div class="wr-brand"><span class="wr-mark">${icon('layers')}</span><div><h1>Memory</h1><small class="hide-mobile">What your assistants keep in their own files. AI Office only reads and shows them.</small></div></div>
  <div class="mem-tabrow"><div class="seg mem-tabs" role="tablist" aria-label="Memory view">${[['files', 'Memory Files'], ['map', 'Memory Graph']].map(([k, l]) => `<button type="button" role="tab" class="${state.memMode === k ? 'on' : ''}" aria-selected="${state.memMode === k}" data-memtab="${k}">${l}</button>`).join('')}</div>${map ? mmBarHTML() : ''}</div>
  <label class="mem-search">${icon('search','sm')}<input id="library-q" type="search" placeholder="${map ? 'Find in the graph…' : 'Search all memory…'}" value="${esc(map ? mmFlow.q : libraryFilters.q)}" aria-label="${map ? 'Find in the graph' : 'Search all memory'}"></label>
  <span class="wr-acts"><button class="btn sm ask-glow" type="button" data-act="ask-memory" title="Ask about your past work and notes">${icon('sparkles', 'sm')}Shared memory</button><button class="btn ghost sm" type="button" data-act="mem-what" title="Shared memory, merging project memory and shared rules">${icon('book', 'sm')}What memory does</button><button class="btn ghost sm hide-mobile" data-act="library-sources">Sources</button></span></header>
 <div class="page lib-page mem2" id="mem-body">${map ? memMapHTML() : memBodyHTML()}</div></div>`;
}
// ---------- Memory Graph (server: /api/memory/graph, memory-graph.js): AI-built, topic-based map ----------
// Work areas; inside them systems, decisions, open items, done items (color = area, shape = type); relations between areas with reasons.
// The model runs only on Build / Refresh; building runs as a server job (status polled here every 1.5 s). Layout is computed once in the browser.
const mmFlow = { q: '', sel: null, view: null, list: null, account: null, model: null, est: null };
let mmLoading = false, mmPoll = null;
async function loadMemMap() {
  if (mmLoading) return; mmLoading = true;
  try { const r = await api('/api/memory/graph'); if (JSON.stringify(r.graph) !== JSON.stringify(state.memMap?.graph)) { state.memMapLayout = null; mmFlow.view = null; mmFlow.sel = null; } state.memMap = r; } catch (e) { toast(e.message, false); }
  mmLoading = false;
  clearTimeout(mmPoll);
  if (state.memMap?.job?.running) mmPoll = setTimeout(loadMemMap, 1500);
  if (state.route === 'memory' && state.memMode === 'map') render();
}
const MM_KIND = { system: ['Systems', 'System'], decision: ['Decisions', 'Decision'], open: ['Open work', 'Open'], built: ['Built', 'Built'] };
const mmAreaColor = (i) => `var(--ga${(i % 8) + 1})`;
/** Type shape: system circle, decision diamond, open item ring, done item square */
function mmShape(kind, x, y, r) {
  if (kind === 'decision') return `<path class="mm-dot" d="M${x} ${y - r * 1.25}L${x + r * 1.25} ${y}L${x} ${y + r * 1.25}L${x - r * 1.25} ${y}Z"/>`;
  if (kind === 'built') return `<rect class="mm-dot" x="${x - r}" y="${y - r}" width="${r * 2}" height="${r * 2}" rx="1.5"/>`;
  return `<circle class="mm-dot${kind === 'open' ? ' hollow' : ''}" cx="${x}" cy="${y}" r="${r}"/>`;
}
function mmLayout(g, W = 900, H = 600) {
  const nodes = [], links = [], byId = new Map();
  g.areas.forEach((a, ai) => {
    const n = { id: a.id, type: 'a', a, ai, r: 7 + Math.sqrt(a.items.length) * 2.2, label: a.name }; n.lw = n.label.length * 7.3 + 8; nodes.push(n); byId.set(n.id, n);
    for (const it of a.items) { const m = { id: it.id, type: 'i', it, a, ai, r: 4, label: it.name.length > 34 ? `${it.name.slice(0, 33)}…` : it.name }; m.lw = m.label.length * 6.3 + 6; nodes.push(m); byId.set(m.id, m); links.push({ s: n, t: m }); }
  });
  for (const l of g.links) { const s = byId.get(l.from), t = byId.get(l.to); if (s && t) links.push({ s, t, cross: true, reason: l.reason }); }
  let seed = 11; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const A = nodes.filter((n) => n.type === 'a');
  const cols = Math.max(1, Math.round(Math.sqrt(A.length * W / H))), rows = Math.ceil(A.length / cols);
  A.forEach((n, i) => { const c = i % cols, r = Math.floor(i / cols); n.x = ((c + 0.5) / cols - 0.5) * W * 0.9 + (r % 2 ? W * 0.05 : 0); n.y = ((r + 0.5) / rows - 0.5) * H * 0.85; }); // start at the container's aspect ratio
  for (const n of nodes.filter((x) => x.type === 'i')) { const p = byId.get(n.a.id); n.x = p.x + (rnd() - 0.5) * 120; n.y = p.y + (rnd() - 0.5) * 120; }
  const box = (n) => ({ x0: n.x - n.r - 3, x1: n.x + n.r + 6 + n.lw, y0: n.y - Math.max(n.r, 8) - 2, y1: n.y + Math.max(n.r, 8) + 2 });
  const N = 520;
  for (let it = 0; it < N; it++) {
    const cool = 1 - it / N;
    for (const n of nodes) { n.fx = 0; n.fy = 0; }
    for (let i = 0; i < nodes.length; i++) for (let j = i + 1; j < nodes.length; j++) {
      const a = nodes[i], b = nodes[j]; const dx = b.x - a.x, dy = b.y - a.y, d2 = dx * dx + dy * dy || 1, d = Math.sqrt(d2);
      const k = (a.type === 'a' && b.type === 'a' ? 120000 : a.ai === b.ai ? 1500 : 9000) / d2; // areas repel each other, items gather in their own area
      a.fx -= dx / d * k; a.fy -= dy / d * k; b.fx += dx / d * k; b.fy += dy / d * k;
    }
    for (const l of links) { const dx = l.t.x - l.s.x, dy = l.t.y - l.s.y, d = Math.hypot(dx, dy) || 1, L = l.cross ? 260 : l.s.r + 70 + Math.min(W, H) * 0.04, f = (d - L) * (l.cross ? 0.002 : 0.07); l.s.fx += dx / d * f * (l.cross ? 1 : 0.25); l.s.fy += dy / d * f * (l.cross ? 1 : 0.25); l.t.fx -= dx / d * f; l.t.fy -= dy / d * f; }
    for (const n of nodes) { n.fx -= n.x * 0.0015; n.fy -= n.y * 0.0025; n.x += Math.max(-10, Math.min(10, n.fx)) * cool; n.y += Math.max(-10, Math.min(10, n.fy)) * cool; }
    if (it > N * 0.4) for (let i = 0; i < nodes.length; i++) for (let j = i + 1; j < nodes.length; j++) {
      const P = box(nodes[i]), Q = box(nodes[j]);
      const ox = Math.min(P.x1, Q.x1) - Math.max(P.x0, Q.x0), oy = Math.min(P.y1, Q.y1) - Math.max(P.y0, Q.y0);
      if (ox > 0 && oy > 0) { const a = nodes[i], b = nodes[j]; if (oy < ox) { const s = (a.y < b.y ? -1 : 1) * oy / 2; a.y += s; b.y -= s; } else { const s = (a.x < b.x ? -1 : 1) * ox / 2; a.x += s; b.x -= s; } }
    }
  }
  // Fill the area: positions stretch or compress to the container (font size unchanged); then label overlaps are resolved again
  const pad = 28, bb = () => { const bs = nodes.map(box); return { x0: Math.min(...bs.map((b) => b.x0)), y0: Math.min(...bs.map((b) => b.y0)), x1: Math.max(...bs.map((b) => b.x1)), y1: Math.max(...bs.map((b) => b.y1)) }; };
  let b = bb();
  const sx = Math.min(4, Math.max(0.55, (W - pad * 2) / (b.x1 - b.x0))), sy = Math.min(4, Math.max(0.55, (H - pad * 2) / (b.y1 - b.y0)));
  const cx = (b.x0 + b.x1) / 2, cy = (b.y0 + b.y1) / 2;
  for (const n of nodes) { n.x = cx + (n.x - cx) * sx; n.y = cy + (n.y - cy) * sy; }
  for (let it = 0; it < 80; it++) {
    let moved = false;
    for (let i = 0; i < nodes.length; i++) for (let j = i + 1; j < nodes.length; j++) {
      const P = box(nodes[i]), Q = box(nodes[j]);
      const ox = Math.min(P.x1, Q.x1) - Math.max(P.x0, Q.x0), oy = Math.min(P.y1, Q.y1) - Math.max(P.y0, Q.y0);
      if (ox > 0 && oy > 0) { moved = true; const a = nodes[i], c = nodes[j]; if (oy < ox) { const s2 = (a.y < c.y ? -1 : 1) * (oy / 2 + 0.5); a.y += s2; c.y -= s2; } else { const s2 = (a.x < c.x ? -1 : 1) * (ox / 2 + 0.5); a.x += s2; c.x -= s2; } }
    }
    if (!moved) break;
  }
  // View at the container's aspect ratio: 1 unit ≈ 1 pixel, text at real size
  b = bb();
  let w = b.x1 - b.x0 + pad * 2, h = b.y1 - b.y0 + pad * 2;
  if (w / h < W / H) w = h * W / H; else h = w * H / W;
  return { nodes, links, byId, size: `${W}x${H}`, fit: { x: (b.x0 + b.x1) / 2 - w / 2, y: (b.y0 + b.y1) / 2 - h / 2, w, h } };
}
async function mmEstimate() { try { mmFlow.est = await api('/api/memory/graph/estimate'); } catch { mmFlow.est = { error: true }; } const el = $('#mm-est'); if (el) el.innerHTML = mmEstHTML(); }
const mmEstHTML = () => { const e = mmFlow.est; if (!e) return 'Counting what will be read…'; if (e.error) return ''; return `Reads ${e.notes} ${e.notes === 1 ? 'note' : 'notes'}${e.conversations ? ` and ${e.conversations} recent ${e.conversations === 1 ? 'conversation' : 'conversations'}` : ''} · about ${Math.round(e.tokens / 1000)}k tokens, once`; };
function mmBuildCard(again) {
  const d = state.memMap, accounts = (state.data?.accounts || []).filter((a) => a.enabled && ['claude', 'openai'].includes(a.provider));
  if (!accounts.some((a) => a.id === mmFlow.account)) { mmFlow.account = (accounts.find((a) => a.provider === 'claude' && a.is_default) || accounts[0])?.id || null; mmFlow.model = null; }
  if (!mmFlow.est) mmEstimate();
  return `<section class="panel panel-pad mm-build">
    <h2>${again ? 'Refresh your memory graph' : 'See what you have been working on'}</h2>
    <p>Memory Graph reads your notes${d.shared ? ' and your recent conversations' : ''} and asks a model to map your work: the areas you work on, the systems they use, the decisions you made and what is still open, each with its source.</p>
    ${d.shared ? '' : `<div class="mm-banner">${icon('layers', 'sm')}<span>Shared memory is off, so only your notes are read. Turn it on to add your past conversations.</span><button class="btn sm" type="button" data-act="mem-search">Turn on</button></div>`}
    <p class="dim" id="mm-est">${mmEstHTML()}</p>
    <div class="field">Built by<div class="pick-grid">${accounts.map((a) => `<button type="button" class="pick ${mmFlow.account === a.id ? 'on' : ''}" data-mmacct="${a.id}" aria-pressed="${mmFlow.account === a.id}">${provChip(a.id, false)}<small>${esc(a.label)}${a.auth === 'api' ? ' · API' : ''}</small></button>`).join('') || '<div class="dim">Add a Claude or ChatGPT account first.</div>'}</div></div>
    ${mmFlow.account ? memModelField(mmFlow, 'mm-model', () => { if ($('[data-act="graph-build"]')) render(); }) : ''}
    <p class="hint" style="margin:0">Runs only when you press it. Secrets are masked before anything is sent. The map is kept on this Mac until you refresh or clear it.</p>
    <div class="mm-acts">${again ? '<button class="btn ghost" type="button" data-act="graph-cancel">Cancel</button>' : ''}<button class="btn primary" type="button" data-act="graph-build" ${mmFlow.account ? '' : 'disabled'}>${icon('sparkles', 'sm')}${again ? 'Refresh the map' : 'Build my memory graph'}</button></div>
  </section>`;
}
function memMapHTML() {
  const d = state.memMap;
  if (!d) { if (!mmLoading) loadMemMap(); return '<div class="dim">Loading…</div>'; }
  const g = d.graph, job = d.job;
  if (job?.running) return `<section class="panel panel-pad mm-build mm-running"><span class="spinner"></span><div><b>Building your memory graph</b><p class="dim">${esc(job.status || 'Working…')} · ${Math.round((Date.now() - job.started) / 1000)} s</p><p class="hint">You can leave this page; it keeps going.</p></div></section>`;
  const err = job?.error ? `<div class="mm-banner bad">${icon('alert', 'sm')}<span>The last build failed: ${esc(job.error)}</span></div>` : '';
  if (!g || mmFlow.rebuild) return err + mmBuildCard(!!g);
  const [W, H] = mmBox();
  if (!state.memMapLayout || state.memMapLayout.size !== `${W}x${H}`) { state.memMapLayout = mmLayout(g, W, H); mmFlow.view = null; }
  const L = state.memMapLayout;
  if (!mmFlow.view) mmFlow.view = { ...L.fit };
  if (mmFlow.list === null) mmFlow.list = matchMedia('(max-width: 860px)').matches; // list on phone
  const v = mmFlow.view;
  const graph = `<div class="panel mm-graph" id="mm-graph"><svg id="mm-svg" viewBox="${v.x} ${v.y} ${v.w} ${v.h}" role="img" aria-label="Map of your work areas, their systems, decisions and open work">
      <g class="mm-links">${L.links.map((l, i) => `<line data-l="${i}" class="${l.cross ? 'cross' : ''}" x1="${l.s.x}" y1="${l.s.y}" x2="${l.t.x}" y2="${l.t.y}" style="--pc:${mmAreaColor(l.s.ai)}"/>${l.cross ? `<line class="mm-hit" data-lh="${i}" x1="${l.s.x}" y1="${l.s.y}" x2="${l.t.x}" y2="${l.t.y}"/>` : ''}`).join('')}</g>
      <g class="mm-nodes">${L.nodes.filter((n) => n.type === 'i').map((n) => `<g class="mm-n i k-${n.it.kind}" data-mm="${esc(n.id)}" tabindex="0" style="--pc:${mmAreaColor(n.ai)}">${mmShape(n.it.kind, n.x, n.y, n.r)}<text x="${n.x + n.r + 6}" y="${n.y + 4}">${esc(n.label)}</text></g>`).join('')}
      ${L.nodes.filter((n) => n.type === 'a').map((n) => `<g class="mm-n a" data-mm="${esc(n.id)}" tabindex="0" style="--pc:${mmAreaColor(n.ai)}"><circle class="mm-ring" cx="${n.x}" cy="${n.y}" r="${n.r + 4}"/><circle class="mm-dot" cx="${n.x}" cy="${n.y}" r="${n.r}"/><text x="${n.x + n.r + 7}" y="${n.y + 4.5}">${esc(n.label)}</text></g>`).join('')}</g></svg>
      <div class="mm-tip" id="mm-tip" hidden></div>
      <div class="mm-legend"><span><i class="lg lg-c"></i>System</span><span><i class="lg lg-d"></i>Decision</span><span><i class="lg lg-o"></i>Open</span><span><i class="lg lg-b"></i>Built</span><span><i class="lg lg-x"></i>Related</span></div>
      <div class="mm-ctl"><button type="button" class="btn icon sm ghost" data-mmzoom="in" aria-label="Zoom in" title="Zoom in">+</button><button type="button" class="btn icon sm ghost" data-mmzoom="out" aria-label="Zoom out" title="Zoom out">−</button><button type="button" class="btn sm ghost" data-mmzoom="fit">Fit</button><button type="button" class="btn icon sm ghost" data-mmzoom="full" aria-label="${mmFlow.full ? 'Exit full screen' : 'Full screen'}" title="${mmFlow.full ? 'Exit full screen (Esc)' : 'Full screen'}">${icon(mmFlow.full ? 'minimize' : 'maximize', 'sm')}</button></div></div>`;
  const list = `<div class="panel panel-pad mm-list">${g.areas.map((a, ai) => `<section class="mm-larea"><h3 data-mmsel="${esc(a.id)}"><i class="pc-dot" style="background:${mmAreaColor(ai)}"></i>${esc(a.name)} <small>${esc(a.status)}</small></h3><p>${esc(a.summary)}</p>
    <ul>${a.items.map((it) => `<li data-mmsel="${esc(it.id)}"><b>${esc(it.name)}</b> <small>${MM_KIND[it.kind][1]}${it.date ? ` · ${esc(it.date)}` : ''}</small><br><span>${esc(it.detail)}</span></li>`).join('')}</ul></section>`).join('')}</div>`;
  return `${err}<div class="mm-wrap${mmFlow.full && !mmFlow.list ? ' mm-full' : ''}">${mmFlow.list ? list : graph}<aside class="panel panel-pad mm-side" id="mm-side">${mmSideHTML()}</aside></div>`;
}
/** Approximate size of the graph area (before drawing): page width minus the side panel; height same as in CSS */
function mmBox() {
  if (mmFlow.full) return [Math.round(Math.max(360, innerWidth > 860 ? innerWidth - 28 - 354 : innerWidth - 28) / 20) * 20, Math.round((innerHeight - 28) / 20) * 20]; // full screen
  const body = $('#mem-body'), w = body ? body.clientWidth - 48 : innerWidth - 140;
  return [Math.round(Math.max(360, innerWidth > 860 ? w - 354 : w) / 20) * 20, Math.round(Math.max(460, innerHeight - 250) / 20) * 20];
}
/** Full screen: graph and side panel cover the whole window (not browser fullscreen, so it works on iPhone too); layout redone for that size */
function mmFull(on) { mmFlow.full = on; render(); }
globalThis.document?.addEventListener('keydown', (e) => { if (e.key === 'Escape' && mmFlow.full && state.route === 'memory') mmFull(false); });
// The Memory header is sticky with variable height (tabs, search, two lines on phone): its height is --memhead-h so sticky parts below it stay under it
const memHeadRO = globalThis.ResizeObserver ? new ResizeObserver((es) => { for (const e of es) document.documentElement.style.setProperty('--memhead-h', `${Math.round(e.target.getBoundingClientRect().height)}px`); }) : null;
globalThis.MutationObserver && new MutationObserver(() => { const h = document.querySelector('.wr-mempage > .wr-head'); if (h && !h.dataset.ro) { h.dataset.ro = '1'; memHeadRO?.observe(h); } }).observe(document.getElementById('view') || document.body, { childList: true, subtree: false });
let mmResize = null;
globalThis.addEventListener?.('resize', () => { clearTimeout(mmResize); mmResize = setTimeout(() => { if (state.route === 'memory' && state.memMode === 'map' && state.memMap?.graph && !mmFlow.list) render(); }, 250); });
/** Memory Graph's bar (Built with …, Refresh, Clear, Graph / List): in the header, on the tabs' row; doesn't disappear when the page scrolls */
function mmBarHTML() {
  const d = state.memMap, g = d?.graph;
  if (!g || d.job?.running || mmFlow.rebuild) return '';
  const meta = `Built with ${esc(PROVIDERS[g.provider]?.name || g.provider)}${g.model ? ` ${esc(modelLabel(g.model))}` : ''} · ${ago(g.built_at)} · ${g.counts.notes} notes${g.counts.conversations ? ` and ${g.counts.conversations} conversations` : ''}${d.new_since ? ` · <b>${d.new_since} new ${d.new_since === 1 ? 'conversation' : 'conversations'} since</b>` : ''}`;
  return `<div class="mm-bar"><span class="spacer"></span><span class="dim mm-meta">${meta}</span>
    <button class="btn sm ghost" type="button" data-act="graph-refresh">${icon('refresh', 'sm')}Refresh</button><button class="btn sm ghost" type="button" data-act="graph-clear">Clear</button>
    <div class="seg" role="tablist" aria-label="Graph or list">${[['map', 'Graph'], ['list', 'List']].map(([k, l]) => `<button type="button" class="${(mmFlow.list ? 'list' : 'map') === k ? 'on' : ''}" data-mmview="${k}">${l}</button>`).join('')}</div></div>`;
}
const modelLabel = (m) => String(m).replace(/^claude-/, '').replace(/-/g, ' ').replace(/^\w/, (c) => c.toUpperCase()); // sonnet → Sonnet
/** Source button: a note opens in Memory Files; a conversation opens the session if it's an AI Office session, otherwise its copy */
const mmSrc = (s) => s.kind === 'note'
  ? `<button type="button" class="mm-src" data-mmnote="${esc(s.path)}" title="${esc(s.label || '')}">${icon('file', 'sm')}<span>${esc(s.label || s.path)}</span></button>`
  : `<button type="button" class="mm-src" ${s.office_id ? `data-asksession="${esc(s.office_id)}"` : `data-memconv="${esc(s.id)}"`}>${icon('chat', 'sm')}<span>${esc(s.title || 'Conversation')}</span><small>${esc([s.tool, s.updated_at ? ago(s.updated_at) : ''].filter(Boolean).join(' · '))}</small></button>`;
function mmLinksOf(ids) {
  const L = state.memMapLayout, name = (id) => { const n = L.byId.get(id); return n ? n.label : id; };
  return L.links.filter((l) => l.cross && (ids.has(l.s.id) || ids.has(l.t.id)))
    .map((l) => `<button type="button" class="mm-row" data-mmsel="${esc(ids.has(l.s.id) ? l.t.id : l.s.id)}"><span>${esc(name(l.s.id))} ↔ ${esc(name(l.t.id))}</span><small>${esc(l.reason)}</small></button>`).join('');
}
function mmSideHTML() {
  const g = state.memMap.graph, L = state.memMapLayout, n = mmFlow.sel && L?.byId.get(mmFlow.sel);
  if (!n) {
    return `<h2>What you have been working on</h2>
      <div class="mm-rows">${g.areas.map((a, ai) => `<button type="button" class="mm-row" data-mmsel="${esc(a.id)}"><span><i class="pc-dot" style="background:${mmAreaColor(ai)}"></i> <b>${esc(a.name)}</b> <small class="mm-status s-${a.status}">${esc(a.status)}</small></span><small>${esc(a.summary)}</small></button>`).join('')}</div>
      ${g.links.length ? `<div><h3>Connections</h3><div class="mm-rows">${mmLinksOf(new Set(g.areas.flatMap((a) => [a.id, ...a.items.map((i) => i.id)])))}</div></div>` : ''}`;
  }
  if (n.type === 'a') {
    const a = n.a, ids = new Set([a.id, ...a.items.map((i) => i.id)]), links = mmLinksOf(ids);
    const pid = (state.data?.projects || []).find((p) => p.name === a.project)?.id;
    return `<h2><i class="pc-dot" style="background:${mmAreaColor(n.ai)}"></i> ${esc(a.name)}</h2>
      <div class="mm-tags"><span class="mm-status s-${a.status}">${esc(a.status)}</span>${a.project ? `<span class="mm-proj">${icon('folder', 'sm')}${esc(a.project)}</span>` : ''}</div>
      <p class="mm-summary">${esc(a.summary)}</p>
      ${Object.keys(MM_KIND).map((k) => { const its = a.items.filter((i) => i.kind === k); return its.length ? `<div><h3>${MM_KIND[k][0]}</h3><div class="mm-rows">${its.map((it) => `<button type="button" class="mm-row" data-mmsel="${esc(it.id)}"><span>${esc(it.name)}${it.date ? ` <small>${esc(it.date)}</small>` : ''}</span><small>${esc(it.detail)}</small></button>`).join('')}</div></div>` : ''; }).join('')}
      ${links ? `<div><h3>Connections</h3><div class="mm-rows">${links}</div></div>` : ''}
      <div class="mm-acts"><button class="btn sm ask-glow" type="button" data-mmask="${esc(pid || '')}" data-mmq="${esc(a.name)}">${icon('sparkles', 'sm')}Ask about this</button></div>`;
  }
  const it = n.it, links = mmLinksOf(new Set([it.id]));
  return `<h2>${esc(it.name)}</h2>
    <div class="mm-tags"><span class="mm-kind k-${it.kind}">${MM_KIND[it.kind][1]}</span>${it.date ? `<span class="dim">${esc(it.date)}</span>` : ''}<button type="button" class="mm-chip" data-mmsel="${esc(n.a.id)}"><i class="pc-dot" style="background:${mmAreaColor(n.ai)}"></i> ${esc(n.a.name)}</button></div>
    <p class="mm-summary">${esc(it.detail)}</p>
    ${it.sources.length ? `<div><h3>Sources</h3><div class="mm-rows">${it.sources.map(mmSrc).join('')}</div></div>` : ''}
    ${links ? `<div><h3>Connections</h3><div class="mm-rows">${links}</div></div>` : ''}
    <div class="mm-acts"><button class="btn sm ask-glow" type="button" data-mmask="" data-mmq="${esc(it.name)}">${icon('sparkles', 'sm')}Ask about this</button><button class="btn sm" type="button" data-mmsearch="${esc(it.name)}">${icon('search', 'sm')}Search conversations</button></div>`;
}
/** Selection or hover: neighbours bright, others faded (no redraw) */
function mmFocus(ids) {
  const svg = $('#mm-svg'); if (!svg) return;
  svg.classList.toggle('mm-focus', !!ids);
  const L = state.memMapLayout;
  svg.querySelectorAll('.mm-n').forEach((g) => { g.classList.toggle('on', !!ids && ids.has(g.dataset.mm)); g.classList.toggle('sel', g.dataset.mm === mmFlow.sel); });
  svg.querySelectorAll('.mm-links line[data-l]').forEach((e) => { const l = L.links[e.dataset.l]; e.classList.toggle('on', !!ids && ids.has(l.s.id) && ids.has(l.t.id)); });
}
const mmNeighbors = (id) => { const L = state.memMapLayout, s = new Set([id]); const n = L.byId.get(id); if (n?.type === 'a') n.a.items.forEach((i) => s.add(i.id)); for (const l of L.links) { if (l.s.id === id) s.add(l.t.id); if (l.t.id === id) s.add(l.s.id); } return s; };
function mmSelect(id) {
  mmFlow.sel = id && state.memMapLayout?.byId.has(id) ? id : null;
  const side = $('#mm-side'); if (side) { side.innerHTML = mmSideHTML(); side.scrollTop = 0; }
  mmFocus(mmFlow.sel ? mmNeighbors(mmFlow.sel) : null);
}
function mmFind(q) {
  mmFlow.q = q; const t = q.trim().toLowerCase(), L = state.memMapLayout; if (!L) return;
  if (!t) { mmSelect(mmFlow.sel); return; }
  const hit = new Set(L.nodes.filter((n) => n.label.toLowerCase().includes(t) || (n.it?.detail || n.a?.summary || '').toLowerCase().includes(t)).map((n) => n.id));
  mmFocus(hit.size ? hit : new Set(['-']));
}
function mmSetView(v) { mmFlow.view = v; $('#mm-svg')?.setAttribute('viewBox', `${v.x} ${v.y} ${v.w} ${v.h}`); }
function mmZoom(k, cx, cy) {
  const v = mmFlow.view, f = state.memMapLayout.fit, w = Math.min(f.w * 2, Math.max(f.w / 6, v.w * k)), h = w * v.h / v.w;
  const px = cx ?? v.x + v.w / 2, py = cy ?? v.y + v.h / 2;
  mmSetView({ x: px - (px - v.x) * (w / v.w), y: py - (py - v.y) * (h / v.h), w, h });
}
const mmPoint = (svg, e) => { const r = svg.getBoundingClientRect(), v = mmFlow.view, s = Math.max(v.w / r.width, v.h / r.height); return { x: v.x + (e.clientX - r.left - (r.width - v.w / s) / 2) * s, y: v.y + (e.clientY - r.top - (r.height - v.h / s) / 2) * s }; };
let mmDrag = null;
globalThis.document?.addEventListener('pointerdown', (e) => { const svg = e.target.closest?.('#mm-svg'); if (!svg || e.target.closest('.mm-n')) return; mmDrag = { x: e.clientX, y: e.clientY, v: { ...mmFlow.view }, moved: false }; svg.setPointerCapture?.(e.pointerId); });
globalThis.document?.addEventListener('pointermove', (e) => {
  const svg = $('#mm-svg'); if (!svg) return;
  if (mmDrag) { const r = svg.getBoundingClientRect(), s = Math.max(mmDrag.v.w / r.width, mmDrag.v.h / r.height), dx = e.clientX - mmDrag.x, dy = e.clientY - mmDrag.y; if (Math.abs(dx) + Math.abs(dy) > 3) mmDrag.moved = true; mmSetView({ ...mmDrag.v, x: mmDrag.v.x - dx * s, y: mmDrag.v.y - dy * s }); return; }
  const tip = $('#mm-tip'), g = e.target.closest?.('#mm-svg .mm-n'), hit = e.target.closest?.('#mm-svg .mm-hit');
  const L = state.memMapLayout;
  let html = '';
  if (g) {
    const n = L.byId.get(g.dataset.mm);
    if (!mmFlow.sel && !mmFlow.q) mmFocus(mmNeighbors(n.id));
    html = n.type === 'a' ? `<b>${esc(n.a.name)}</b><small>${esc(n.a.status)} · ${n.a.items.length} items</small><small>${esc(n.a.summary)}</small>`
      : `<b>${esc(n.it.name)}</b><small>${MM_KIND[n.it.kind][1]}${n.it.date ? ` · ${esc(n.it.date)}` : ''} · ${esc(n.a.name)}</small><small>${esc(n.it.detail)}</small>`;
  } else if (hit) {
    const l = L.links[hit.dataset.lh];
    html = `<b>${esc(l.s.label)} ↔ ${esc(l.t.label)}</b><small>${esc(l.reason)}</small>`;
  } else { if (tip) tip.hidden = true; if (e.target.closest?.('#mm-svg') && !mmFlow.sel && !mmFlow.q) mmFocus(null); return; }
  const box = $('#mm-graph').getBoundingClientRect();
  tip.innerHTML = html; tip.hidden = false; tip.style.left = `${Math.min(e.clientX - box.left + 14, box.width - 270)}px`; tip.style.top = `${e.clientY - box.top + 14}px`;
});
globalThis.document?.addEventListener('pointerup', (e) => {
  if (!mmDrag) return; const moved = mmDrag.moved; mmDrag = null;
  if (!moved && e.target.closest?.('#mm-svg') && !e.target.closest('.mm-n')) mmSelect(null);
});
globalThis.document?.addEventListener('wheel', (e) => { const svg = e.target.closest?.('#mm-svg'); if (!svg) return; e.preventDefault(); const p = mmPoint(svg, e); mmZoom(e.deltaY > 0 ? 1.12 : 1 / 1.12, p.x, p.y); }, { passive: false });
// Graph nodes and list rows are not buttons: separate listener (the main click handler only catches buttons)
globalThis.document?.addEventListener('click', (e) => {
  const g = e.target.closest?.('#mm-svg .mm-n'); if (g) { mmSelect(g.dataset.mm === mmFlow.sel ? null : g.dataset.mm); return; }
  const li = e.target.closest?.('.mm-list [data-mmsel]'); if (li) mmSelect(li.dataset.mmsel);
});
globalThis.document?.addEventListener('keydown', (e) => { const g = e.target.closest?.('#mm-svg .mm-n'); if (g && e.key === 'Enter') mmSelect(g.dataset.mm); });
// ---------- Search from any session (MCP): Claude Code / Codex sessions search past conversations and notes from any folder ----------
// Connects only when the user presses; status, last 7 days of usage and a "try" box are in this window.
state.memSearch = null;
let memSearchLoading = false;
const memTry = { q: '', text: '', busy: false };
async function loadMemSearch() {
  try { state.memSearch = await api('/api/memory/search-state'); } catch (e) { toast(e.message, false); }
  document.querySelectorAll('.ms-dot').forEach((d) => d.classList.toggle('on', !!state.memSearch?.on));
  paintSetup();
  const w = $('#mem-what'); if (w && state.memOverview) w.outerHTML = memWhatHTML();
}
async function openMemSearch() {
  if (!state.memSearch) openSheet(`${sheetHead('Shared memory')}<div class="sheet-body"><div class="dim">Loading…</div></div>`);
  await loadMemSearch();
  sheetMemSearch();
}
function sheetMemSearch() {
  const m = state.memSearch; if (!m) return;
  const stale = m.on && m.targets.some((t) => !t.current);
  const row = (t) => `<div class="ms-row"><b>${esc(t.label)}</b><span class="${t.current ? 'ok' : t.on ? 'warn' : 'dim'}">${t.current ? 'Connected' : t.on ? 'Needs update' : 'Not connected'}</span></div>`;
  const st = m.stats;
  const last = st.last.length ? `<div class="ms-last">${st.last.map((c) => `<div><span class="dim">${ago(c.ts)}</span> ${esc(c.tool.replace('_', ' '))}${c.query ? ` · <code>${esc(c.query)}</code>` : ''} <span class="dim">· ${esc(c.client || '?')} · ~${c.tokens.toLocaleString()} tokens</span></div>`).join('')}</div>` : '';
  // Two optional settings: when connected, the state in the files; when not, the choice to pass to Connect
  const opt = (k) => (m.on ? !!m[k] : !!memOpts[k]);
  // Benefit first (short, with an example); how it works, what it changes, options and the try box under a collapsed "How it works"
  const moreOpen = !!$('.ms-more')?.open; // keep it open across redraws (option, try)
  const pill = `<span class="ms-pill ${m.on ? 'on' : ''}"><span class="ms-dot ${m.on ? 'on' : ''}"></span>${m.on ? (stale ? 'Needs update' : 'On') : 'Off'}</span>`;
  openSheet(`${sheetHead(`Shared memory ${pill}`, m.on && st.calls ? `One memory for all your AI tools · used ${st.calls} ${st.calls === 1 ? 'time' : 'times'} in the last 7 days` : 'One memory for all your AI tools')}
    <div class="sheet-body ms-body">
      <p class="ms-lead">Claude Code and Codex remember your past work, in every folder.</p>
      <ul class="ms-benefits">
        <li>${icon('chat', 'sm')}<span><b>No explaining it again.</b> Say “like we did last week” and the session finds it.</span></li>
        <li>${icon('transfer', 'sm')}<span><b>Across tools.</b> What you worked out in Claude Code, Codex can find, and the other way round.</span></li>
        <li>${icon('archive', 'sm')}<span><b>Nothing forgotten.</b> Conversations stay searchable after Claude Code’s 30-day cleanup.</span></li>
      </ul>
      <div class="ms-example"><div class="ms-bubble you"><small>You, in Codex</small>Fix the login bug like we did in the admin panel.</div>
        <div class="ms-bubble ai"><small>Codex</small>Found it: last Tuesday in Claude Code you moved the token refresh into the router guard. Doing the same here…</div></div>
      <p class="ms-trust dim">Stays on this Mac. Read only. Secrets are masked.</p>
      <div class="ms-opts">
        <label class="check"><input type="checkbox" data-msopt="allow" ${opt('allow') ? 'checked' : ''}><span><b>Don't ask before each search</b><small>Claude Code asks once per tool otherwise. Adds <code>mcp__ai-office</code> to <code>~/.claude/settings.json</code>.</small></span></label>
        <label class="check"><input type="checkbox" data-msopt="remind" ${opt('remind') ? 'checked' : ''}><span><b>Remind sessions to search</b><small>Adds a 3-line "Past work" note to <code>~/.claude/CLAUDE.md</code> and <code>~/.codex/AGENTS.md</code>, so sessions remember to look before asking you.</small></span></label>
      </div>
      <details class="ms-more"><summary>How it works and what it changes</summary>
      <div class="ms-rows">${m.targets.map(row).join('')}</div>
      <ul class="ms-how">
        <li>A session calls <code>search_memory</code> only when it needs earlier work; it gets 3–5 short excerpts (~2k tokens). Nothing is added to every message, and no extra process runs per session.</li>
        <li>Read only. No model runs in AI Office; the session does the thinking. Secrets are masked; only programs on this Mac can ask.</li>
        <li>Searches your notes and ${m.archive.sessions.toLocaleString()} copied conversations${m.archive.synced_at ? ` (last copy ${ago(m.archive.synced_at)})` : ''}. While on, new conversations are copied before each search and every hour, so Claude Code's 30-day cleanup loses nothing.</li>
      </ul>
      <div class="ms-writes"><b>What Connect changes</b>
        <ul><li>Adds an <code>ai-office</code> server at <code>${esc(m.url)}</code> with each tool's own <code>mcp add</code> (<code>~/.claude.json</code>, <code>~/.codex/config.toml</code>). No key is written.</li>
        <li>The two options, only if you tick them. The reminder text:</li></ul>
        <pre class="ms-pre">${esc(m.rule_text)}</pre>
        <p class="dim">Disconnect removes all of it. Files are backed up before each change. Sessions that are already open pick it up when they start again.</p></div>
      ${m.on ? `<div class="field">Last 7 days
        <div class="ms-stats"><b>${st.calls}</b> ${st.calls === 1 ? 'call' : 'calls'} in <b>${st.sessions}</b> ${st.sessions === 1 ? 'session' : 'sessions'} · about <b>${st.tokens.toLocaleString()}</b> tokens returned</div>${last}</div>` : ''}
      <form id="mem-try" class="ms-try"><input id="mem-try-q" type="search" placeholder="Try it: a few keywords, e.g. login redirect bug" value="${esc(memTry.q)}" aria-label="Try a search"><button class="btn sm" type="submit" ${memTry.busy ? 'disabled' : ''}>${icon('search', 'sm')}${memTry.busy ? 'Searching…' : 'Search'}</button></form>
      ${memTry.text ? `<pre class="ms-pre ms-result">${esc(memTry.text)}</pre>` : ''}
      </details>
    </div>
    <div class="sheet-foot"><button class="btn ghost" type="button" data-close>Close</button>${m.on ? `${stale ? `<button class="btn" type="button" data-act="mem-search-on">${icon('refresh', 'sm')}Update</button>` : ''}<button class="btn" type="button" data-act="mem-search-off">Disconnect</button>` : `<button class="btn primary" type="button" data-act="mem-search-on">Turn on shared memory</button>`}</div>`);
  if (moreOpen || memTry.text || memTry.busy) { const d = $('.ms-more'); if (d) d.open = true; }
}
const memOpts = { allow: true, remind: true }; // recommended before connecting: both on
async function setMemSearch(on, btn) {
  if (btn) { btn.disabled = true; btn.textContent = on ? 'Connecting…' : 'Disconnecting…'; }
  try {
    // Update (already connected): selected settings are kept
    const opts = state.memSearch?.on ? { allow: !!state.memSearch.allow, remind: !!state.memSearch.remind } : memOpts;
    const r = await api('/api/memory/search-connect', { method: 'POST', body: { on, ...opts } });
    const bad = r.results.filter((x) => !x.ok);
    state.memSearch = { ...state.memSearch, ...r };
    await loadMemSearch();
    sheetMemSearch();
    if (bad.length) toast(`${bad.map((x) => x.label).join(', ')}: ${bad[0].error}`, false);
    else toast(on ? 'Shared memory is on. New Claude Code and Codex sessions can find your past work.' : 'Shared memory is off');
  } catch (e) { toast(e.message, false); if (btn) btn.disabled = false; }
}
async function memSearchOption(k, on, el) {
  if (!state.memSearch?.on) { memOpts[k] = on; return; }
  el.disabled = true;
  try { state.memSearch = { ...state.memSearch, ...(await api('/api/memory/search-options', { method: 'POST', body: { [k]: on } })) }; toast(on ? 'Turned on' : 'Turned off'); }
  catch (er) { toast(er.message, false); }
  sheetMemSearch();
}
async function memTrySearch() {
  memTry.q = $('#mem-try-q')?.value.trim() || ''; if (!memTry.q) return;
  memTry.busy = true; sheetMemSearch();
  try { memTry.text = (await api('/api/memory/search-try', { method: 'POST', body: { query: memTry.q } })).text; }
  catch (e) { memTry.text = e.message; }
  memTry.busy = false;
  await loadMemSearch();
  sheetMemSearch();
  $('#mem-try-q')?.focus();
}
/** Project memory status: last merge and notes changed in other folders since then */
const syncState = (m) => (m.new_since ? `${m.new_since} ${m.new_since === 1 ? 'note' : 'notes'} in other folders ${m.synced_at ? 'changed since the last merge' : 'not merged yet'}` : m.synced_at ? `Merged ${ago(m.synced_at)}` : 'Nothing to merge yet');
function memBodyHTML() {
  const o = state.memOverview;
  if (!o) return '<div class="dim">Loading…</div>';
  const needs = o.projects.filter((p) => p.home && p.new_since);
  const needsHTML = needs.length ? `<section class="panel panel-pad mem-needs"><div class="section-title"><h2>Needs merge</h2><span class="meta">${needs.length}</span></div>
    ${needs.map((p) => `<div class="mem-need" style="--pc:${p.color}"><button class="mo-main" type="button" data-memsel="${p.id}"><span class="pc-dot"></span><b>${esc(p.name)}</b></button><span class="mo-sees mo-due">${esc(syncState(p))}</span><button class="btn sm" type="button" data-sync="${p.id}">${icon('refresh', 'sm')}Merge</button></div>`).join('')}</section>` : '';
  return `<div id="mem-main">${memMainHTML()}</div>`; // Needs sync box removed: orange count in the left list, Sync in the right panel
}
/** With a search: grouped results; otherwise projects + the selected one's content */
function memMainHTML() {
  if (libraryFilters.q.trim()) return `<section class="panel panel-pad mem-detail" id="mem-detail">${memFindHTML()}</section>`;
  const o = state.memOverview;
  // Archived projects hidden by default (same as War Room); shown with the button below the list, preference stored on the device
  const archIds = new Set((state.data?.archivedProjects || []).map((p) => p.id));
  const showArch = store.get('aio-mem-arch') === '1';
  const nArch = o.projects.filter((p) => archIds.has(p.id)).length;
  const projs = o.projects.filter((p) => showArch || !archIds.has(p.id));
  const ids = [...projs.map((p) => p.id), '__all', '__general', '__unfiled'];
  if (!ids.includes(state.memSel)) state.memSel = projs.find((p) => p.home && p.new_since)?.id || '__all';
  const un = state.memUnfiled;
  const item = (key, label, color, badge, proj = null) => `<button type="button" class="mem-nav-item ${state.memSel === key ? 'on' : ''}" data-memsel="${esc(key)}" aria-pressed="${state.memSel === key}">${proj ? pjLogo(proj, 'nav-logo') : `<span class="pc-dot" style="background:${color}"></span>`}<span class="ch-name">${esc(label)}</span>${badge}</button>`;
  const noGeneral = !o.general.some((g) => g.exists);
  const nav = item('__all', 'All', 'var(--ok)', `<span class="ch-n">${state.memAll ? state.memAll.reduce((n, g) => n + g.folders.reduce((k, f) => k + f.claude.length + f.instr.length, 0), 0) : ''}</span>`)
    + item('__general', 'Shared rules', 'var(--text)', noGeneral ? `<span class="mem-badge warn" title="No shared rules yet">${icon('alert', 'sm')}</span>` : '')
    + '<div class="mem-nav-sep" role="separator"></div>'
    + projs.map((p) => item(p.id, archIds.has(p.id) ? `${p.name} (archived)` : p.name, p.color, !p.home ? `<span class="mem-badge warn" title="No main folder yet">${icon('alert', 'sm')}</span>` : p.new_since ? `<span class="mem-badge due" title="${esc(syncState(p))}">${p.new_since}</span>` : `<span class="ch-n">${p.files || ''}</span>`, p)).join('')
    + item('__unfiled', 'Not in a project', 'var(--dim)', `<span class="ch-n">${un ? un.length : ''}</span>`)
    + (nArch ? `<button type="button" class="mem-nav-arch" data-act="mem-arch">${icon('archive', 'sm')}${showArch ? 'Hide' : 'Show'} archived projects (${nArch})</button>` : '');
  return `<div class="mem-cols"><nav class="mem-nav" aria-label="Projects">${nav}</nav><section class="panel panel-pad mem-detail" id="mem-detail">${memDetailHTML()}</section></div>`;
}
/** "What memory does": Shared memory, Merge project memory, Create shared rules. In a window opened by the button in the Memory header (formerly a box at the top of the page) */
function memWhatHTML() {
  const o = state.memOverview, ms = state.memSearch;
  if (!o) return '<div class="dim">Loading…</div>';
  const archIds = new Set((state.data?.archivedProjects || []).map((p) => p.id));
  const projs = o.projects.filter((p) => !archIds.has(p.id) && p.home);
  const due = projs.filter((p) => p.new_since).length;
  const shared = o.general.some((g) => g.exists);
  const card = (ic, t, sub, st, cls, btn) => `<div class="mem-what-card"><div class="mem-what-h"><span class="guide-ic">${icon(ic, 'sm')}</span><b>${t}</b></div><p>${sub}</p>
    <div class="mem-what-f"><span class="mem-what-st ${cls}">${st}</span>${btn}</div></div>`;
  return `<div class="mem-what-grid" id="mem-what">
    ${card('search', 'Shared memory', 'One memory for all your AI tools: what you worked out in Claude Code yesterday, Codex can find today.',
    ms ? (ms.on ? 'Connected' : 'Not connected') : '', ms?.on ? 'ok' : '', `<button class="btn sm ${ms?.on ? 'ghost' : 'primary'}" type="button" data-act="mem-search">${ms?.on ? 'Settings' : 'Connect'}</button>`)}
    ${card('layers', 'Merge project memory', 'Notes spread over a project’s folders come together in its main folder, so every session there knows them.',
    due ? `${due} ${due === 1 ? 'project has' : 'projects have'} new notes` : projs.length ? 'Up to date' : 'No project folders yet', due ? 'due' : '', `<button class="btn sm" type="button" data-act="mem-merge-pick">Choose project</button>`)}
    ${card('book', 'Create shared rules', 'Rules you repeat in every project go into one file that every session reads.',
    shared ? 'Created' : 'Not created yet', shared ? 'ok' : '', `<button class="btn sm" type="button" data-act="collect">${shared ? 'Update' : 'Create'}</button>`)}
  </div>`;
}
function sheetMemWhat() {
  if (!state.memOverview) loadMemoryOverview().then(() => { if ($('#mem-what')) sheetMemWhat(); });
  openSheet(`${sheetHead('What memory does', 'Your assistants keep notes in their own files. These make them more useful.')}<div class="sheet-body">${memWhatHTML()}</div>
    <div class="sheet-foot"><button class="btn ghost" type="button" data-close>Close</button></div>`, { wide: true });
}
/** Merge project memory: project first (those with new notes on top); choosing one opens the usual merge window */
function sheetMergePick() {
  const o = state.memOverview; if (!o) return;
  const archIds = new Set((state.data?.archivedProjects || []).map((p) => p.id));
  const ps = o.projects.filter((p) => !archIds.has(p.id));
  const withHome = ps.filter((p) => p.home).sort((a, b) => (b.new_since || 0) - (a.new_since || 0));
  const noHome = ps.length - withHome.length;
  openSheet(`${sheetHead('Merge project memory', 'Pick a project')}<div class="sheet-body">
    <div class="merge-pick">${withHome.map((p) => `<div class="merge-row" style="--pc:${p.color}"><span class="pc-dot"></span><span class="merge-main"><b>${esc(p.name)}</b><small>${esc(syncState(p))}</small></span><button class="btn sm ${p.new_since ? 'primary' : 'ghost'}" type="button" data-sync="${p.id}">Merge</button></div>`).join('') || '<p class="dim">No project has a main folder yet.</p>'}</div>
    ${noHome ? `<p class="hint" style="margin:0">${noHome} ${noHome === 1 ? 'project has' : 'projects have'} no main folder yet; give ${noHome === 1 ? 'it' : 'them'} one on the project page to merge.</p>` : ''}
  </div><div class="sheet-foot"><button class="btn ghost" type="button" data-close>Close</button></div>`);
}
function memDetailHTML() {
  if (libraryFilters.q.trim()) return memFindHTML();
  const sel = state.memSel;
  const repaint = () => { const el = $('#mem-detail'); if (el && state.route === 'memory' && state.memSel === sel) el.innerHTML = memDetailHTML(); };
  if (sel === '__all') {
    // Two views: by project (each folder under its owning project) or by folder (notes as stored on disk; with the projects using them alongside)
    const mode = state.memAllMode === 'folder' ? 'folder' : 'project';
    const seg = `<div class="seg mem-mode" role="group" aria-label="Group">${[['project', 'By project'], ['folder', 'By folder']].map(([k, l]) => `<button type="button" class="${mode === k ? 'on' : ''}" data-memmode="${k}" aria-pressed="${mode === k}">${l}</button>`).join('')}</div>`;
    const head = (sub) => `<div class="mem-dhead"><div><h2>All memory</h2><p class="dim">${sub}</p></div><span class="mem-dacts"><button class="btn sm ask-glow" type="button" data-askmem="all">${icon('sparkles', 'sm')}Ask</button>${seg}</span></div>`;
    if (mode === 'folder') {
      if (!state.memFolders) { api('/api/memory/folders').then((r) => { state.memFolders = r; repaint(); }).catch((e) => toast(e.message, false)); return `${head('Every folder with notes, the way they sit on disk.')}<div class="dim">Loading…</div>`; }
      const tags = (f) => `<div class="mem-ftags">${f.home ? '<span class="dim">Every topic</span>' : f.projects.length ? f.projects.map((x) => `<button class="mem-ptag" type="button" data-memsel="${esc(x.id)}" style="--pc:${x.color}"><i></i>${esc(x.name)}${x.main ? ' <span class="mem-main">main</span>' : ''}</button>`).join('') : '<span class="dim">Not in a project</span>'}</div>`;
      const rows = state.memFolders.map((f) => memFolderHTML(f, tags(f))).join('');
      return `${head('Every folder with notes, the way they sit on disk, with the projects that use it.')}
        <div class="mem-split"><div class="mem-files">${rows || '<div class="dim">No notes yet.</div>'}</div>${memReaderHTML()}</div>`;
    }
    if (!state.memAll) { api('/api/memory/all').then((r) => { state.memAll = r; repaint(); }).catch((e) => toast(e.message, false)); return `${head('Every folder with notes, once, under the project it belongs to.')}<div class="dim">Loading…</div>`; }
    const hideArch = store.get('aio-mem-arch') !== '1' ? new Set((state.data?.archivedProjects || []).map((p) => p.id)) : new Set();
    const groups = state.memAll.filter((g) => !hideArch.has(g.id)).map((g) => `<div class="mem-group"><div class="mem-ghead" style="--pc:${g.color || 'var(--dim)'}">${g.color ? '<span class="pc-dot"></span>' : ''}<button class="link-btn" type="button" data-memsel="${esc(g.id)}"><b>${esc(g.name)}</b></button>${g.new_since ? `<span class="mem-badge due" title="Notes in other folders not synced yet">${g.new_since}</span>` : ''}</div>
      ${g.folders.map((f) => memFolderHTML(f, '')).join('')}</div>`).join('');
    return `${head('Every folder with notes, once, under the project it belongs to.')}
      <div class="mem-split"><div class="mem-files">${groups || '<div class="dim">No notes yet.</div>'}</div>${memReaderHTML()}</div>`;
  }
  if (sel === '__general') {
    if (!state.memGeneral) { api('/api/memory/general').then((r) => { state.memGeneral = r; repaint(); }).catch((e) => toast(e.message, false)); return '<div class="dim">Loading…</div>'; }
    const g = state.memGeneral;
    const files = g.general.map((x) => x.exists ? `<button type="button" class="mem-file ${state.memRead?.path === x.path ? 'on' : ''}" data-memfile="${esc(x.path)}" title="${esc(home(x.path))}">${icon('file', 'sm')}<span>${esc(x.tool)} · ${esc(home(x.path))}</span><small>${ago(x.mtime)}</small></button>`
      : `<button type="button" class="mem-file off" data-memcreate="${esc(x.path)}" title="Create ${esc(home(x.path))}">${icon('plus', 'sm')}<span>${esc(x.tool)} · ${esc(home(x.path))}</span><small>Create</small></button>`).join('');
    return `<div class="mem-dhead"><div><h2>Shared rules</h2><p class="dim">Rules for all your work, whatever the project. Every session reads its own tool’s file, from AI Office, Terminal or VS Code.</p></div>
      <span class="mem-dacts">${g.general.some((x) => x.exists) || g.home ? `<button class="btn sm ask-glow" type="button" data-askmem="general">${icon('sparkles', 'sm')}Ask</button>` : ''}<button class="btn sm ${g.general.some((x) => x.exists) ? 'ghost' : ''}" type="button" data-act="collect">${icon('refresh', 'sm')}${g.general.some((x) => x.exists) ? 'Update shared rules' : 'Create shared rules'}</button></span></div>
      ${g.collected_at ? `<div class="mem-status">Last updated ${ago(g.collected_at)}</div>` : ''}
      <div class="mem-split"><div class="mem-files"><div class="mem-folder"><div class="mem-fgroup">Shared rules files</div>${files}</div>${g.home ? memFolderHTML(g.home, '<span class="dim mem-fnote">Notes from sessions started in your home folder: every topic</span>') : ''}</div>${memReaderHTML()}</div>`;
  }
  if (sel === '__unfiled') {
    if (!state.memUnfiled) { api('/api/memory/unfiled').then((r) => { state.memUnfiled = r; repaint(); const n = document.querySelector('[data-memsel="__unfiled"] .ch-n'); if (n) n.textContent = r.length; }).catch((e) => toast(e.message, false)); return '<div class="dim">Loading…</div>'; }
    const projects = state.memOverview?.projects || [];
    const folders = state.memUnfiled.map((f) => memFolderHTML(f, f.home ? '<span class="dim mem-fnote">Every topic; the home folder cannot belong to a project</span>' : `<select class="input mem-place" data-memplace="${esc(f.dir)}" aria-label="Add this folder to a project"><option value="">Add to project…</option>${projects.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join('')}</select>`)).join('');
    return `<div class="mem-dhead"><div><h2>Not in a project</h2><p class="dim">Folders with notes that no project claims. Add one to a project and its sessions and notes go there.</p></div></div>
      <div class="mem-split"><div class="mem-files">${folders || '<div class="dim">Every folder with notes belongs to a project.</div>'}</div>${memReaderHTML()}</div>`;
  }
  const p = state.memOverview?.projects.find((x) => x.id === sel); if (!p) return '';
  const m = projMemFor(sel, repaint);
  const head = `<div class="mem-dhead" style="--pc:${p.color}"><div><h2>${pjLogo(p, 'nav-logo')}${esc(p.name)}</h2>${p.home ? `<p class="mono dim">${esc(home(p.home))}</p>` : ''}</div>
    <span class="mem-dacts">${p.files ? `<button class="btn sm ask-glow" type="button" data-askmem="${p.id}">${icon('sparkles', 'sm')}Ask</button>` : ''}${p.home ? `<button class="btn sm ${p.new_since ? '' : 'ghost'}" type="button" data-sync="${p.id}">${icon('refresh', 'sm')}Merge</button>` : ''}<a class="btn sm ghost" href="#project-${p.id}" data-openproject="${p.id}">${icon('folder', 'sm')}Open project</a></span></div>`;
  if (!p.home) return `${head}<div class="mem-nohome home-ask">${homeAsk(project(p.id) || p, m?.suggest || (p.suggest ? [p.suggest] : []))}</div>`;
  if (!m) return `${head}<div class="dim">Loading…</div>`;
  const missing = m.main_exists === false ? `<div class="mem-due">${icon('folder', 'sm')}<span><code>${esc(home(m.main))}</code> is this project’s folder (home folder + name) but it does not exist yet. It is created with the first session there, or now.</span><button class="btn sm" type="button" data-createfolder="${p.id}">Create…</button></div>` : '';
  const folders = m.folders.filter((f) => f.main || f.claude.length || f.instr.length).map((f) => memFolderHTML(f, f.home ? '<span class="dim mem-fnote">Every topic: Sync takes only what concerns this project</span>' : f.shared ? '<span class="dim mem-fnote">Mostly other work: Sync takes only what concerns this project</span>' : '')).join('');
  return `${head}${missing}<div class="mem-status ${m.new_since ? 'due' : ''}">${esc(syncState(m))}</div>
    <div class="mem-split"><div class="mem-files">${folders || `<div class="dim">No notes yet. Claude starts keeping them in <code>${esc(home(m.main))}</code> as you work there.</div>`}</div>${memReaderHTML()}</div>`;
}
function memFolderHTML(f, extra) {
  const file = (x, label) => `<button type="button" class="mem-file ${state.memRead?.path === x.path ? 'on' : ''}" data-memfile="${esc(x.path)}" title="${esc(home(x.path))}">${icon('file', 'sm')}<span>${esc(label || x.name)}</span><small>${ago(x.mtime)}</small></button>`;
  return `<div class="mem-folder"><div class="mem-fhead">${icon('folder', 'sm')}<b title="${esc(f.dir)}">${esc(f.home ? '~ (home folder)' : home(f.dir))}</b>${f.main ? '<span class="mem-main">main</span>' : ''}</div>${extra || ''}
    ${f.claude.length ? `<div class="mem-fgroup">Claude memory · ${f.claude.length} ${f.claude.length === 1 ? 'note' : 'notes'}</div>${f.claude.map((x) => file(x)).join('')}` : ''}${f.instr.map((x) => file(x)).join('')}</div>`;
}
/** The selected file is read in place (no window) */
function memReaderHTML() {
  const r = state.memRead;
  if (!r) return `<div class="mem-reader empty dim">${state.memSel === '__general' && !state.memGeneral?.general.some((x) => x.exists) ? 'No shared rules yet. Create shared rules gathers the rules scattered in your folders’ notes into these files, in a session you watch.' : 'Pick a file to read it here.'}</div>`;
  if (state.memEdit) return `<div class="mem-reader editing" id="mem-reader"><div class="mem-rhead"><b>${esc(r.name)}</b><small class="mono">${esc(home(r.path))}</small></div>
    <textarea class="input mem-editor" id="mem-edit-text" spellcheck="false" aria-label="Edit ${esc(r.name)}">${esc(state.memDraft ?? r.content)}</textarea>
    <div class="mem-edit-foot"><span class="dim">${r.mtime ? 'Saved only when you press Save. The previous version is kept for Undo.' : 'Creates this file when you press Save.'}</span><button class="btn sm ghost" type="button" data-act="mem-cancel">Cancel</button><button class="btn sm primary" type="button" data-act="mem-save">${icon('check', 'sm')}${r.mtime ? 'Save' : 'Create'}</button></div></div>`;
  return `<div class="mem-reader" id="mem-reader"><div class="mem-rhead"><b>${esc(r.name)}</b><small class="mono">${esc(home(r.path))}</small><button class="btn sm ghost" type="button" data-act="mem-edit">${icon('pencil', 'sm')}Edit</button><button class="btn sm icon ghost" type="button" data-memclose aria-label="Close">${icon('x', 'sm')}</button></div><div class="md note-md">${md(r.content)}</div></div>`;
}
/** Save a memory/note file (only on Save; the server checks for conflicts and backs up the previous version); Undo in the toast */
async function saveMemFile(r, content, after) {
  const w = await api('/api/places/file', { method: 'PUT', body: { path: r.path, content, mtime: r.mtime ?? null } });
  memFilesChanged();
  toast(w.created ? `Created ${home(w.path)}` : `Saved ${r.name}`, true, { label: 'Undo', fn: async () => {
    try { await api('/api/places/file/undo', { method: 'POST', body: { path: w.path, mtime: w.mtime, backup: w.backup } }); memFilesChanged(); toast(`${r.name}: change undone`); after?.(true); }
    catch (e) { toast(e.message, false); }
  } });
  return w;
}
/** Files changed: refresh caches, reload the open reader */
function memFilesChanged() {
  state.projMem = {}; state.memAll = null; state.memFolders = null; state.memGeneral = null; state.memUnfiled = null;
  if (state.route === 'memory') loadMemoryOverview();
  if (state.memRead && !state.memEdit) memOpenFile(state.memRead.path, true);
}
async function memOpenFile(file, quiet) {
  try { state.memRead = await api(`/api/places/file?path=${encodeURIComponent(file)}`); } catch (e) { if (!quiet) toast(e.message, false); state.memRead = null; }
  state.memEdit = false; state.memDraft = null;
  const el = $('#mem-detail'); if (el) el.innerHTML = memDetailHTML();
  if (!quiet && !matchMedia('(min-width: 1181px)').matches) $('#mem-reader')?.scrollIntoView({ block: 'start', behavior: 'smooth' });
}
/** Search results: grouped by project, matching line visible (click opens the file at that line) */
function memSearchHTML() {
  const data = state.library;
  if (state.libraryError) return `<div class="panel panel-pad">${esc(state.libraryError)}</div>`;
  if (!data) return '<div class="dim">Searching…</div>';
  if (!data.items.length) return `<div class="empty panel">No memory matches “${esc(libraryFilters.q)}”.</div>`;
  const groups = new Map();
  for (const r of data.items) { const k = libraryScopeName(r.scope); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(r); }
  return `<div class="lib-count muted">${data.total} ${data.total === 1 ? 'file' : 'files'}${data.total > data.items.length ? `, first ${data.items.length} shown: add a word to narrow it` : ''} · ${libraryStatusHTML()}</div>${[...groups].map(([name, rows]) => `<section class="panel panel-pad mem-hits"><div class="section-title"><h2>${esc(name)}</h2><span class="meta">${rows.length}</span></div>
    ${rows.map((r) => `<button class="mem-hit" type="button" data-libfile="${r.id}" data-line="${r.hit?.line || 0}"><span class="mem-hit-name">${icon('file', 'sm')}<b>${esc(r.name)}</b><small>${esc(home(r.path))}</small></span>${r.hit ? `<span class="lib-hit">${esc(r.hit.text)}</span>` : ''}${r.missing ? '<span class="lib-warning">Not in latest scan · cached copy</span>' : ''}</button>`).join('')}</section>`).join('')}`;
}
/**
 * Memory search = the same search as MCP's search_memory (findMemory on the server): notes and past conversations.
 * Clicking a note reads it on the right; clicking a conversation opens it at the matching message ("Open live session" if it's an AI Office session).
 */
state.memFind = null; let memFindReq = 0;
async function loadMemFind() {
  const q = libraryFilters.q.trim(), req = ++memFindReq;
  if (!q) { state.memFind = null; const m = $('#mem-main'); if (m) m.innerHTML = memMainHTML(); return; }
  state.memFind = { q, busy: true, notes: state.memFind?.notes || [], convs: state.memFind?.convs || [] };
  const m = $('#mem-main'); if (m && !$('#mem-find')) m.innerHTML = memMainHTML();
  try { const r = await api(`/api/memory/find?q=${encodeURIComponent(q)}`); if (req !== memFindReq) return; state.memFind = { q, ...r }; }
  catch (e) { if (req !== memFindReq) return; state.memFind = { q, notes: [], convs: [], error: e.status === 404 ? 'Restart AI Office to use this search (the running server is older than this page).' : e.message }; }
  const d = $('#mem-detail'); if (d) d.innerHTML = memFindHTML();
}
function memFindHTML() {
  const f = state.memFind;
  if (!f || f.q !== libraryFilters.q.trim()) { if (!f?.busy) loadMemFind(); return '<div class="dim" id="mem-find">Searching…</div>'; }
  if (f.error) return `<div id="mem-find">${esc(f.error)}</div>`;
  const notes = f.notes.map((n) => `<button type="button" class="mem-file mem-hit2 ${state.memRead?.path === n.path ? 'on' : ''}" data-memfile="${esc(n.path)}" title="${esc(home(n.path))}">${icon('file', 'sm')}<span><b>${esc(base(n.path))}</b>${n.project ? ` <em>${esc(n.project)}</em>` : ''}<small>${esc(n.snip.split('\n').find((l) => l.trim()) || '')}</small></span><small>${ago(n.mtime)}</small></button>`).join('');
  const convs = f.convs.map((c) => `<button type="button" class="mem-file mem-hit2" data-memconv="${esc(c.id)}" data-msg="${esc(c.msg || '')}" title="${esc(c.cwd ? home(c.cwd) : '')}">${icon('chat', 'sm')}<span><b>${esc(c.title || 'Untitled')}</b> <em>${esc([c.tool, c.project].filter(Boolean).join(' · '))}</em><small>${esc(c.snip)}</small></span><small>${ago(c.updated_at)}</small></button>`).join('');
  const none = !f.notes.length && !f.convs.length;
  return `<div id="mem-find" class="mem-split"><div class="mem-files">
    ${f.busy ? '<div class="dim">Searching…</div>' : ''}
    ${none && !f.busy ? `<div class="dim">Nothing found for “${esc(f.q)}”. Try other words or the other language.${state.memSearch?.on ? '' : ' Past conversations are searched once shared memory is on.'}</div>` : ''}
    ${f.notes.length ? `<div class="mem-cap">Notes · ${f.notes.length}</div>${notes}` : ''}
    ${f.convs.length ? `<div class="mem-cap">Conversations · ${f.convs.length}</div>${convs}` : ''}
  </div>${memReaderHTML()}</div>`;
}
async function loadMemoryOverview() {
  try { state.memOverview = await api('/api/memory/overview'); } catch { return; }
  state.memAll = null; state.memFolders = null; state.memGeneral = null; state.memUnfiled = null;
  const el = $('#mem-body'); if (el && state.route === 'memory' && libraryView === 'files' && state.memMode !== 'map') { const y = $('.mem-files')?.scrollTop || 0; el.innerHTML = memBodyHTML(); const f = $('.mem-files'); if (f) f.scrollTop = y; }
}
/** Scan status (next to the search; no model used) */
function libraryStatusHTML(){
 const data=state.library;if(!data)return '';
 const j=data.job;
 return j.running?'<span>checking files…</span>':`<span title="AI Office checks memory files every 10 minutes; no model is used">checked ${data.refreshed_at?ago(data.refreshed_at):'never'}</span> <button class="link-btn" type="button" data-act="library-refresh">Rescan</button>${j.errors?.length?` · <span class="lib-warning">${j.errors.length} issues</span>`:''}`;
}
/** The file's project as a tag (from its folder; not chosen by hand) */
const libraryScopeName = (scope) => (scope === 'general' ? 'Shared rules' : scope === 'unassigned' ? 'Not in a project' : state.library?.projects?.find((p) => p.id === scope)?.name || 'Not in a project');
function paintLibrary(){
 if(state.route!=='memory'||libraryView!=='files'||state.memMode==='map'||!state.memOverview)return;
 const el=$('#mem-main');if(el&&(libraryFilters.q.trim()||!$('#mem-detail')))el.innerHTML=memMainHTML();
}
async function loadLibrary(){const request=++libraryRequest;try{const data=await api(`/api/library?${new URLSearchParams(libraryFilters)}`);if(request!==libraryRequest)return;state.library=data;state.libraryError=null;state.libraryUnavailable=false;paintLibrary();if(data.job.running)watchLibrary();}catch(e){if(request!==libraryRequest)return;state.libraryUnavailable=e.status===404;state.libraryError=e.status===404?'The running server needs a restart: run ai-office restart, then reload this page. Restarting closes running sessions but preserves their records.':e.message;paintLibrary();}}
async function refreshLibrary(){try{const job=await api('/api/library/refresh',{method:'POST'});if(state.library)state.library.job=job;paintLibrary();watchLibrary();}catch(e){toast(e.message,false);}}
function watchLibrary(){if(libraryPoll)return;libraryPoll=setInterval(async()=>{try{const job=await api('/api/library/job');if(state.library)state.library.job=job;const el=$('#lib-status');if(el)el.innerHTML=libraryStatusHTML();if(!job.running){clearInterval(libraryPoll);libraryPoll=null;await loadLibrary();if(!job.quiet)toast(job.errors.length?'Finished with issues. See Last scan.':'Files checked',!job.errors.length);}}catch{clearInterval(libraryPoll);libraryPoll=null;}},1500);}
async function showLibrarySources(){try{const data=await api('/api/library/sources');openSheet(`${sheetHead('Memory sources','Scans known memory files and folders. Session history is read only for working-folder metadata.')}<div class="sheet-body lib-sources"><label class="field">Add a folder or Markdown file<input class="input" id="lib-source-path" placeholder="~/notes or /path/to/memory.md"></label><button class="btn" data-act="library-add-source">Add source</button><p class="muted lib-help">Added folders are scanned for Markdown up to five levels deep. Use Rescan files after changing sources.</p>${data.custom.map(p=>`<div class="lib-source-row"><code>${esc(p)}</code><button class="btn sm ghost" data-libremove="${esc(p)}">Remove source</button></div>`).join('')}<h3>Last scan</h3>${data.roots.length?data.roots.map(r=>`<div class="lib-source-row"><span><b>${esc(r.label)}</b><small>${esc(r.path)}</small></span><span>${esc(r.status)} · ${r.count} new files</span></div>`).join(''):'<p class="muted">Rescan to discover sources.</p>'}</div><div class="sheet-foot"><button class="btn" data-close>Close</button></div>`,{wide:true});}catch(e){toast(e.message,false);}}
async function addLibrarySourceUI(){try{await api('/api/library/sources',{method:'POST',body:{path:$('#lib-source-path').value}});await showLibrarySources();toast('Source added. Rescan files to read it.');}catch(e){toast(e.message,false);}}
async function openLibraryFile(id,line=0){try{libraryOpened=await api(`/api/library/${id}`);openSheet(`${sheetHead(esc(libraryOpened.name),esc(libraryOpened.path))}<div class="lib-reader-toolbar"><button class="btn sm" data-act="library-read">Read</button><button class="btn sm" data-act="library-raw">Markdown</button><span class="muted">Full file · last scan${libraryOpened.missing?' · source unavailable':''}</span></div><div class="sheet-body" id="lib-reader-body"></div><div class="sheet-foot"><button class="btn" data-act="library-download">Download Markdown</button><button class="btn" data-close>Close</button></div>`,{wide:true});renderLibraryReader(!!line,line);}catch(e){toast(e.message,false);}}
function renderLibraryReader(raw,line=0){if(!libraryOpened)return;const body=$('#lib-reader-body');if(!body)return;body.innerHTML=raw?`<pre class="lib-raw">${libraryOpened.content.split('\n').map((text,i)=>`<span id="lib-line-${i+1}" class="${i+1===line?'lib-highlight':''}">${esc(text)||' '}</span>`).join('\n')}</pre>`:`<div class="md note-md">${md(libraryOpened.content)}</div>`;if(line)document.getElementById(`lib-line-${line}`)?.scrollIntoView({block:'center'});}
function downloadLibraryText(name,content){const url=URL.createObjectURL(new Blob([content],{type:'text/markdown;charset=utf-8'}));const a=document.createElement('a');a.href=url;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}

// ---------- Start ----------
// The app opens on the last viewed page; Settings and Guide are never the start page (Home opens)
const START_ROUTES = ['home', 'warroom', 'projects', 'plan', 'grid', 'memory', 'skills', 'addons'];
async function start() {
  sessionStorage.removeItem('aio-out');
  if (!window.AIO) exposeAddonApi();
  $('#login').hidden = true; $('#app').hidden = false;
  const h = location.hash.slice(1);
  const em = EMBED && h.match(/^session-([\w-]+)$/);
  if (em) { state.route = 'session'; state.sessionId = em[1]; } // pane: don't draw another page first
  await refresh();
  if (EMBED) { if (em) go('session', { session: em[1] }); return; }
  const m = h.match(/^session-([\w-]+)$/);
  const pm = h.match(/^project-([\w-]+)$/), cm = h.match(/^compare-([\w-]+)$/);
  if (m) go('session', { session: m[1], replace: true });
  else if (cm) go('compare', { compare: cm[1], replace: true });
  else if (pm) go('project', { project: pm[1], replace: true });
  else go(h || (matchMedia('(max-width: 860px)').matches ? 'warroom' : (START_ROUTES.includes(store.get('aio-route')) || isAddon(store.get('aio-route'))) && store.get('aio-route')) || 'home', { replace: true }); // on phone the app opens with War Room
  boardStream();
  if (!state.data?.settings?.welcomed) sheetWelcome();
  // Prefetch model lists so the new-session window opens without waiting
  for (const a of state.data?.accounts || []) if (a.enabled) getModels(a.id);
}
setInterval(() => { if (state.token && !document.hidden && state.route !== 'session') refresh().catch(() => {}); }, 30000);
document.addEventListener('visibilitychange', () => { if (!document.hidden && state.token) refresh().catch(() => {}); });
// Returning to the tab marks the open session as seen (replies that arrived in the background stay "New reply" until then)
document.addEventListener('visibilitychange', () => { if (document.hidden) return; const id = state.route === 'session' ? state.sessionId : state.wrOpen; if (id) markSeen(id); });

// Device pairing (Settings → Devices → Connect a device): if opened with #pair=<code> or the code was typed on the sign-in screen
// the code is exchanged for a key belonging to this device. If the link opens while the tab is already open the page doesn't reload, only the # part changes: catch that too.
const pairCode = () => (EMBED ? null : location.hash.match(/^#pair=([\w-]+)$/)?.[1]);
async function pairDevice(code) {
  history.replaceState(null, '', location.pathname + location.search); // keep the code out of the address bar and history
  const had = !!state.data;
  try {
    const r = await fetch('/api/pair', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, touch: navigator.maxTouchPoints > 1 }) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || !d.token) throw new Error(d.error || 'Could not connect this device.');
    state.token = d.token; store.set('aio-token', d.token);
    if (backToMockup()) return;
    if (had) go('home', { replace: true }); else start();
    toast('This device is connected');
  } catch (e) {
    // If already signed in, continue with the old key; otherwise show the reason on the sign-in screen
    if (state.token) { if (!had) api('/api/ping').then(start).catch(() => logout()); toast(e.message, false); return; }
    logout({ manual: true }); // don't auto sign in on this Mac and hide the error
    sessionStorage.removeItem('aio-out');
    const er = $('#login-error'); er.textContent = e.message; er.hidden = false;
  }
}
// ---------- Machine name and shortcut key ----------
// Texts were written for Mac ("this Mac", Finder). If AI Office runs on Windows, displayed text becomes "this PC" (except chat content,
// code and text fields); nothing changes on Mac. ⌘ depends on this device: Ctrl+ on non-Apple devices.
const HOST_WORDS = [[/\bthis Mac\b/g, 'this PC'], [/\bThis Mac\b/g, 'This PC'], [/\bthe Mac\b/g, 'the PC'], [/\byour Mac\b/g, 'your PC'],
  [/\bon Mac\b/g, 'on PC'], [/\bMac's\b/g, "PC's"], [/\bFinder\b/g, 'File Explorer'], [/\bthe menu bar\b/g, 'the system tray'],
  [/\b(the )?macOS Keychain\b/g, 'Windows, encrypted for your user'], [/\bin Keychain\b/g, 'stored encrypted on this PC']];
const KEY_WORDS = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent) ? [] : [[/⌘\s?/g, 'Ctrl+']];
const WORD_SKIP = '.md, .thread, pre, code, textarea, input, select, [contenteditable]';
const WORD_ATTRS = ['title', 'placeholder', 'aria-label', 'data-tip'];
let wordRules = null;
function fixWords(node) {
  const fix = (t) => wordRules.reduce((v, [re, to]) => v.replace(re, to), t);
  const one = (n) => {
    if (n.nodeType === 3) { const v = fix(n.nodeValue); if (v !== n.nodeValue) n.nodeValue = v; return; }
    for (const a of WORD_ATTRS) { const x = n.getAttribute(a); if (x) { const v = fix(x); if (v !== x) n.setAttribute(a, v); } }
  };
  if (node.nodeType === 3) { if (!node.parentElement?.closest(WORD_SKIP)) one(node); return; }
  if (node.nodeType !== 1 || node.closest(WORD_SKIP)) return;
  one(node);
  const tw = document.createTreeWalker(node, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
    { acceptNode: (n) => (n.nodeType === 1 && n.matches(WORD_SKIP) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT) });
  for (let n = tw.nextNode(); n; n = tw.nextNode()) one(n);
}
let wordObs = null;
function hostWords(machine) {
  const rules = [...(machine === 'PC' ? HOST_WORDS : []), ...KEY_WORDS];
  if (!rules.length || rules.length === wordRules?.length) return;
  wordRules = rules;
  fixWords(document.body);
  if (wordObs) return;
  wordObs = new MutationObserver((list) => {
    for (const m of list) {
      if (m.type === 'attributes') fixWords(m.target);
      else for (const n of m.addedNodes) fixWords(n);
    }
  });
  wordObs.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: WORD_ATTRS });
}
hostWords(store.get('aio-machine'));
fetch('/hello.json').then((r) => r.json()).then((d) => { if (d.machine) { store.set('aio-machine', d.machine); hostWords(d.machine); } }).catch(() => {});

// ai-office open: a tab opened with #signin=<code> signs in without the key (the code is single-use; keep it out of the address bar)
const signinCode = () => (EMBED ? null : location.hash.match(/^#signin=([\w-]+)$/)?.[1]);
function signInWithCode(code) {
  history.replaceState(null, '', location.pathname + location.search);
  if (state.data) return; // already open
  sessionStorage.removeItem('aio-out');
  localTry = null;
  signInHere(code).then((ok) => {
    if (ok) { if (!backToMockup()) start(); return; }
    if (state.token) return;
    logout({ manual: true });
    const er = $('#login-error'); er.textContent = 'That sign-in link expired or was already used. Run ai-office open again.'; er.hidden = false;
  });
}
window.addEventListener('hashchange', () => { const c = pairCode(); if (c) pairDevice(c); const s = signinCode(); if (s) signInWithCode(s); });
if (signinCode()) signInWithCode(signinCode());
else if (pairCode()) pairDevice(pairCode());
else if (state.token) api('/api/ping').then(start).catch(() => logout());
else logout(); // on this Mac, signs in without asking for the key (signInHere)

// ---------- Links to the app's own address in the home-screen app (iOS, no browser bar) ----------
// Opened inside the app there was no way back (draft PNGs, session files, previews): they open in a viewer with Close on top.
const STANDALONE = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
function openViewer(href, title, isImg) {
  const u = new URL(href, location.href);
  const img = isImg ?? /\.(png|jpe?g|gif|webp|svg)$/i.test(u.pathname);
  const root = document.createElement('div');
  root.className = 'viewer navy';
  root.innerHTML = `<div class="viewer-bar"><button class="btn sm" type="button" data-viewer-close>${icon('x', 'sm')}Close</button><span class="viewer-t">${esc(title || decodeURIComponent(u.pathname.split('/').pop()))}</span></div>
    <div class="viewer-body">${img ? `<img src="${esc(u.href)}" alt="">` : `<iframe src="${esc(u.href)}" title="${esc(title || '')}"${u.origin === location.origin && !/\.pdf$/i.test(u.pathname) ? ' sandbox="allow-scripts allow-popups allow-forms allow-modals allow-downloads"' : ''}></iframe>`}</div>`;
  document.body.append(root);
  // Tapping an image shows it at real size (scroll sideways), tapping again fits it to the screen
  root.querySelector('img')?.addEventListener('click', (e) => e.target.classList.toggle('full'));
}
document.addEventListener('click', (e) => {
  if (e.target.closest('[data-viewer-close]')) { e.target.closest('.viewer')?.remove(); return; }
  if (!STANDALONE || EMBED) return;
  const a = e.target.closest('a[target="_blank"][href]');
  if (!a || a.hidden) return;
  let u; try { u = new URL(a.href, location.href); } catch { return; }
  if (u.origin !== location.origin || (u.pathname === '/' && !u.search)) return; // other sites open in Safari (you can come back)
  e.preventDefault(); e.stopPropagation();
  openViewer(u.href, a.textContent.trim());
}, true);

// ---------- Folder picker ("Browse…") ----------
// The browser's own folder dialog doesn't give the full path: the server lists folders (GET /api/browse), the chosen path is written into the field.
// The window is a separate layer above the open page (and the open window, if any); an 'input' event is dispatched as if the field changed.
// Same list on every device; on the Mac itself an optional "Choose on Mac…" at the bottom (macOS's own dialog).
const browseBtn = (target) => `<button class="btn ghost path-browse" type="button" data-browse="${target}" title="Pick a folder on this Mac">${icon('folder', 'sm')}Browse…</button>`;
let picker = null; // { target, data, hidden, creating, mac }
async function openPicker(target) {
  const inp = document.getElementById(target);
  picker = { target, data: null, hidden: false, creating: false, mac: false };
  const start = inp?.value.trim() || workDir() || '~';
  // If the typed folder doesn't exist yet (e.g. a project folder to be created in the first session) start from the nearest existing parent
  let found = false;
  for (let p = start; p && !found; p = lastSep(p) > 0 ? p.slice(0, lastSep(p)) : '') found = await pickerLoad(p, true, false);
  if (!found && !(await pickerLoad('~', false, false))) { picker = null; return; }
  paintPicker();
}
async function pickerLoad(p, quiet = false, paint = true) {
  if (!picker) return false;
  try { picker.data = await api(`/api/browse?path=${encodeURIComponent(p)}${picker.hidden ? '&hidden=1' : ''}`); }
  catch (e) { if (!quiet) toast(e.message, false); return false; }
  picker.creating = false;
  if (paint) paintPicker();
  return true;
}
function pickerQuick() {
  const d = picker.data, seen = new Set([d.home]), out = [['~', d.home, 'home']];
  const add = (p, ic) => { if (p && !seen.has(p)) { seen.add(p); out.push([base(p) || p, p, ic]); } };
  add(workDir(), 'folder');
  for (const p of state.data?.projects || []) add(p.home?.path || p.folder, 'folder');
  [...(state.data?.sessions || [])].filter((s) => s.cwd).sort((a, b) => b.updated_at - a.updated_at).forEach((s) => add(s.cwd, 'clock'));
  return out.slice(0, 9);
}
function paintPicker() {
  let root = $('#picker-root');
  if (!picker) { root?.remove(); return; }
  if (!root) { root = document.createElement('div'); root.id = 'picker-root'; document.body.append(root); }
  const d = picker.data;
  if (!d) { root.innerHTML = '<div class="picker-scrim"><div class="picker"><div class="loading">Loading…</div></div></div>'; return; }
  // Path: clickable segments from ~ if inside the home folder, otherwise from /
  // Segments come from the server (on Windows C:\ root and \ separator); computed here for older servers
  const sep = d.path.includes('\\') ? '\\' : '/';
  const inHome = d.path === d.home || under(d.path, d.home);
  const rootPath = inHome ? d.home : '/';
  const parts = d.crumbs || [{ name: inHome ? '~' : '/', path: rootPath }, ...(inHome ? d.path.slice(d.home.length) : d.path).split('/').filter(Boolean)
    .map((x, i, all) => ({ name: x, path: `${rootPath === '/' ? '' : rootPath}/${all.slice(0, i + 1).join('/')}` }))];
  const crumbs = parts.map((c, i) => `${i ? `<span>${sep}</span>` : ''}<button type="button" data-picker-go="${esc(c.path)}">${esc(c.name)}</button>`).join('');
  const quick = pickerQuick().map(([label, p, ic]) => `<button type="button" class="chip ${p === d.path ? 'on' : ''}" data-picker-go="${esc(p)}" title="${esc(home(p))}">${icon(ic, 'sm')}${esc(label)}</button>`).join('');
  const rows = d.dirs.map((x) => `<button type="button" class="picker-row" data-picker-go="${esc(x.path)}">${icon('folder', 'sm')}<span>${esc(x.name)}</span>${icon('back', 'sm chev')}</button>`).join('')
    || '<div class="picker-empty dim">No folders inside. Use this folder, or create one.</div>';
  const inner = `
    <div class="picker-head"><h2>Choose a folder</h2><button class="btn icon sm ghost" type="button" data-picker-close aria-label="Close">${icon('x', 'sm')}</button></div>
    <div class="picker-path"><button class="btn icon sm ghost" type="button" data-picker-go="${esc(d.parent || '')}" ${d.parent ? '' : 'disabled'} aria-label="Up one folder" title="Up one folder">${icon('back', 'sm up')}</button><span class="picker-crumbs">${crumbs}</span></div>
    <div class="picker-quick">${quick}</div>
    <div class="picker-list" id="picker-list">${rows}${d.more ? `<div class="picker-empty dim">${d.more} more not shown</div>` : ''}</div>
    ${picker.creating ? `<form class="picker-new" id="picker-new"><input class="input" id="picker-new-name" placeholder="New folder name" autocomplete="off" spellcheck="false" maxlength="120" aria-label="New folder name"><button class="btn sm" type="submit">Create</button><button class="btn sm ghost" type="button" data-picker-newcancel>Cancel</button></form>` : ''}
    <div class="picker-foot">
      <label class="picker-hidden"><input type="checkbox" data-picker-hidden ${picker.hidden ? 'checked' : ''}>Show hidden</label>
      <button class="btn sm ghost" type="button" data-picker-new ${picker.creating ? 'hidden' : ''}>${icon('plus', 'sm')}New folder</button>
      ${d.local ? `<button class="btn sm ghost" type="button" data-picker-mac ${picker.mac ? 'disabled' : ''}>${icon('laptop', 'sm')}${picker.mac ? 'Waiting for your Mac…' : 'Choose on Mac…'}</button>` : ''}
      <span class="picker-sp"></span>
      <button class="btn sm primary" type="button" data-picker-use title="${esc(d.path)}">${icon('check', 'sm')}Use ${esc(base(d.path) || (d.path === d.home ? '~' : '/'))}</button>
    </div>`;
  // If the window is open only its content changes: the opening animation replayed on every folder change and "flickered" on phone
  const box = root.querySelector('.picker');
  if (box) { const qx = box.querySelector('.picker-quick')?.scrollLeft || 0; box.innerHTML = inner; const q = box.querySelector('.picker-quick'); if (q) q.scrollLeft = qx; }
  else root.innerHTML = `<div class="picker-scrim" data-picker-scrim><div class="picker" role="dialog" aria-modal="true" aria-label="Choose a folder">${inner}</div></div>`;
  if (picker.creating) $('#picker-new-name')?.focus();
}
function pickerUse(p) {
  const inp = picker && document.getElementById(picker.target);
  picker = null; paintPicker();
  if (!inp || !p) return;
  inp.value = home(p);
  inp.dispatchEvent(new Event('input', { bubbles: true }));
  inp.focus();
}
document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-browse]');
  if (b) { e.preventDefault(); if (!b.disabled) openPicker(b.dataset.browse); return; }
  if (!picker || !e.target.closest('#picker-root')) return;
  const t = e.target.closest('[data-picker-go], [data-picker-close], [data-picker-use], [data-picker-new], [data-picker-newcancel], [data-picker-mac], [data-picker-scrim]');
  if (!t) return;
  e.stopPropagation();
  const d = t.dataset;
  if ('pickerScrim' in d) { if (e.target === t) { picker = null; paintPicker(); } return; }
  if ('pickerClose' in d) { picker = null; paintPicker(); return; }
  if ('pickerGo' in d) { if (d.pickerGo) { await pickerLoad(d.pickerGo); $('#picker-list')?.scrollTo(0, 0); } return; }
  if ('pickerUse' in d) { pickerUse(picker.data.path); return; }
  if ('pickerNew' in d) { picker.creating = true; paintPicker(); return; }
  if ('pickerNewcancel' in d) { picker.creating = false; paintPicker(); return; }
  if ('pickerMac' in d) {
    picker.mac = true; paintPicker();
    try { const r = await api('/api/browse/choose', { method: 'POST', body: { path: picker.data.path } }); if (r.path) { pickerUse(r.path); return; } }
    catch (er) { toast(er.message, false); }
    if (picker) { picker.mac = false; paintPicker(); }
  }
}, true);
document.addEventListener('change', (e) => { if (picker && e.target.matches('[data-picker-hidden]')) { picker.hidden = e.target.checked; pickerLoad(picker.data.path); } });
document.addEventListener('submit', async (e) => {
  if (e.target.id !== 'picker-new' || !picker) return;
  e.preventDefault(); e.stopPropagation();
  const name = $('#picker-new-name')?.value.trim(); if (!name) return;
  try { const r = await api('/api/browse/folder', { method: 'POST', body: { parent: picker.data.path, name } }); await pickerLoad(r.path); toast(`Created ${home(r.path)}`); }
  catch (er) { toast(er.message, false); }
}, true);
// Esc closes the picker first (the window below stays open)
document.addEventListener('keydown', (e) => { if (picker && e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); picker = null; paintPicker(); } }, true);

// Back/forward (including edge swipe on phone): go to the page in the URL, no new history entry is written
window.addEventListener('popstate', () => {
  if (EMBED || !state.token || !state.data || pairCode()) return; // hashchange handles the #pair= code
  if (document.querySelector('.viewer')) { document.querySelector('.viewer').remove(); }
  if (picker) { picker = null; paintPicker(); }
  if ($('#sheet-root').innerHTML) closeSheet();
  if (state.wrOpen) wrClose();
  const h = location.hash.slice(1);
  const m = h.match(/^session-([\w-]+)$/), pm = h.match(/^project-([\w-]+)$/), cm = h.match(/^compare-([\w-]+)$/);
  if (m) go('session', { session: m[1], pop: true });
  else if (cm) go('compare', { compare: cm[1], pop: true });
  else if (pm) go('project', { project: pm[1], pop: true });
  else go(h || 'office', { pop: true });
});

// War Room → All sessions: clicking a row opens the War Room window on desktop (full page on phone); buttons in the row do their own thing
document.addEventListener('click', (e) => {
  if (!((state.route === 'warroom' && state.wrProj === 'list') || (state.route === 'project' && state.pjSesView === 'list')) || e.metaKey || e.ctrlKey || e.shiftKey) return;
  const row = e.target.closest('.wr-list .srow[data-session]');
  if (!row || e.target.closest('button, select, input, label, a:not(.row-link)')) return;
  e.preventDefault(); e.stopPropagation();
  wrOpen(row.dataset.session);
}, true);

// ---------- Preview panel ----------
// When the session writes an HTML page (Write / Edit / Codex "Edit files") a "Preview" pill appears in the header; the panel shows the page to the right of the chat,
// refreshing as the page is rewritten. On wide screens it opens by itself on the first write (if closed, it won't reopen in that session).
// Desktop: drawn at 1280px wide and scaled down to fit the panel; Phone: 375px. Versions: the server keeps a copy on every write
// (server/page-versions.js); old versions open in a sandboxed frame (srcdoc + sandbox). No instructions are added to the session.
const PV_PAGE = /\.html?$/i;
const PV_W = { desktop: 1280, phone: 375 };
const pv = { sid: null, open: false, url: null, files: [], links: [], last: null, file: null, ver: null, data: null, tools: new Map(), cache: new Map(), dismissed: false, mode: store.get('aio-pv-mode') === 'phone' ? 'phone' : 'desktop', ro: null };

/** Pages written by an event: noted on the tool call, returned if the result succeeded */
function pvSeen(ev) {
  if (ev.kind === 'tool') {
    const f = toolFiles(ev).filter((x) => PV_PAGE.test(x));
    if (f.length && ev.id) pv.tools.set(ev.id, f);
  } else if (ev.kind === 'tool_result' && pv.tools.has(ev.toolUseId)) {
    const f = pv.tools.get(ev.toolUseId);
    pv.tools.delete(ev.toolUseId);
    if (!ev.isError) return f;
  }
  return [];
}
const pvTouch = (f) => { if (pvApps.get(f)) return; pv.files = [f, ...pv.files.filter((x) => x !== f)]; pv.last = { file: f }; pvCheck(f); }; // most recently written first
/**
 * The app's entry page (AI Office's or a Vite project's index.html): doesn't work in preview without its server, isn't listed and the panel
 * doesn't switch to it. The server decides from the content (page-versions → app); asked once per file.
 */
const pvApps = new Map();
async function pvCheck(f) {
  if (pvApps.has(f)) return pvApps.get(f);
  const sid = pv.sid;
  pvApps.set(f, false);
  const d = await api(`/api/sessions/${sid}/page-versions?${new URLSearchParams({ path: f })}`).catch(() => null);
  if (!d?.app) return false;
  pvApps.set(f, true);
  if (pv.sid === sid) {
    pv.files = pv.files.filter((x) => x !== f);
    if (pv.last?.file === f) pv.last = pv.files[0] ? { file: pv.files[0] } : pv.links[0] ? { url: pv.links[0] } : null;
    if (pv.open && !pv.url && pv.file === f) { if (pv.files.length) pvShow({ file: null, ver: null }); else pvClose(); }
    pvPaintPill();
  }
  return true;
}
/** Page in a temp folder (like a script's template): stays in the list but the panel doesn't switch to it by itself */
const pvScratch = (f) => /^\/(private\/)?tmp\/|^\/var\/folders\//.test(f);
const pvUrlName = (u) => { try { const x = new URL(u); return decodeURIComponent(x.pathname.split('/').pop() || '') || x.host; } catch { return u; } };
/** Is it an address served from this Mac (localhost, same machine name, Tailscale); a page or extensionless path (dev server). Otherwise null */
function pvLinkUrl(href) {
  let u; try { u = new URL(href, location.href); } catch { return null; }
  if (!/^https?:$/.test(u.protocol) || !pvLocalHost(u.hostname)) return null;
  const name = decodeURIComponent(u.pathname.split('/').pop() || '');
  if (!PV_PAGE.test(name) && (name.includes('.') || u.origin === location.origin)) return null; // file, image or AI Office itself
  return u.href;
}
/** Page links in the assistant's message (like a draft link): if a script wrote the page it doesn't show as a file, so it is tracked by its link */
const pvLinks = (ev) => (ev.kind === 'text' && ev.text ? [...ev.text.matchAll(/\]\((https?:\/\/[^)\s]+)\)/g)].map((m) => pvLinkUrl(m[1])).filter((u) => u && PV_PAGE.test(pvUrlName(u))) : []);
const pvTouchLink = (u) => { pv.links = [u, ...pv.links.filter((x) => x !== u)]; pv.last = { url: u }; };
/** Open a link in the panel: with versions if it's a file the session wrote, otherwise by its address */
function pvOpenLink(u) {
  const f = pv.files.find((x) => base(x) === pvUrlName(u));
  if (f) { pvShow({ file: f, ver: null }); return true; }
  return pvShowUrl(u);
}
const pvOpenLatest = () => (pv.last?.url ? pvOpenLink(pv.last.url) : pvShow());

function pvOpened(d) {
  const id = d.session.id;
  if (pv.sid !== id) Object.assign(pv, { sid: id, open: false, url: null, last: null, file: null, ver: null, data: null, cache: new Map(), dismissed: false });
  pv.files = []; pv.links = []; pv.tools = new Map();
  for (const ev of d.events || []) { for (const f of pvSeen(ev)) pvTouch(f); for (const u of pvLinks(ev)) pvTouchLink(u); }
  pvPaintPill();
  if (pv.open) { if (pv.url) pvShowUrl(pv.url); else pvShow(); }
}
let pvTimer = null;
function pvOnEvent(ev) {
  if (!state.current || state.current.id !== pv.sid) return;
  const fs = pvSeen(ev), ls = pvLinks(ev);
  if (!fs.length && !ls.length) return;
  fs.forEach(pvTouch); ls.forEach(pvTouchLink);
  pvPaintPill();
  // If the panel is open (or was not closed, so it opens) switch to the latest page: the link in the message, otherwise the written file (excluding temp folders)
  const to = ls.at(-1) || fs.filter((f) => !pvScratch(f)).at(-1);
  if (!to) return;
  clearTimeout(pvTimer);
  pvTimer = setTimeout(async () => {
    if (!pv.open && (pv.dismissed || EMBED || chg.open || !matchMedia('(min-width: 1181px)').matches)) return;
    if (!ls.length && await pvCheck(to)) return; // the app's entry page: the panel doesn't open
    if (ls.length) pvOpenLink(to); else pvShow({ file: to, ver: null });
  }, 300);
}
function pvPaintPill() {
  const b = $('#s-preview'); if (!b || state.current?.id !== pv.sid) return;
  b.hidden = !pv.files.length && !pv.links.length;
  b.classList.toggle('on', pv.open);
  const n = pv.open ? (pv.url ? pvUrlName(pv.url) : pv.file && base(pv.file)) : pv.last?.url ? pvUrlName(pv.last.url) : pv.files[0] && base(pv.files[0]);
  if (n) b.innerHTML = `${icon('globe', 'sm')}Preview<span class="pg-pill-n">· ${esc(n)}</span>`;
  renderSessionPreviews(); // multiple previews are grouped in a dropdown
}
globalThis.document?.addEventListener('toggle', (e) => {
  const m = e.target; if (!m.classList?.contains('tb-menu') || !m.open) return;
  document.querySelectorAll('details.tb-menu[open]').forEach((x) => { if (x !== m) x.open = false; });
  const r = m.querySelector('summary').getBoundingClientRect(), l = m.querySelector('.tb-list');
  // Position by screen, then measure the real position and correct: a box above (backdrop-filter, transform) can shift the origin of fixed
  // Width is measured while at the left (near the right edge the box narrows and wraps)
  const y = r.bottom + 6;
  l.style.top = `${y}px`; l.style.left = '0px';
  const a = l.getBoundingClientRect();
  const x = Math.max(8, Math.min(r.left, innerWidth - a.width - 8));
  l.style.left = `${x - a.left}px`; l.style.top = `${y - (a.top - y)}px`;
}, true);
const tbClose = () => document.querySelectorAll('details.tb-menu[open]').forEach((x) => { x.open = false; });
globalThis.document?.addEventListener('click', (e) => { if (!e.target.closest?.('details.tb-menu') || e.target.closest('.tb-list button, .tb-list a')) setTimeout(tbClose); });
globalThis.document?.addEventListener('scroll', (e) => { if (e.target.closest?.('.sh-tools')) tbClose(); }, true);
globalThis.document?.addEventListener('keydown', (e) => { if (e.key === 'Escape') tbClose(); });
function pvShow(opts = {}) {
  const se = $('#session'); if (!se || !state.current) return;
  pv.url = null;
  Object.assign(pv, opts);
  if (!pv.files.includes(pv.file)) pv.file = pv.files.find((f) => !pvScratch(f)) || pv.files[0] || null;
  if (!pv.file) return;
  // A page in the mockups folder (~/.ai-office/mockups) can't be opened as a file (hidden folder, files.js refuses): open it by its address
  const mu = pvMockupUrl(pv.file);
  if (mu) return pvShowUrl(mu);
  pv.open = true; pv.dismissed = false;
  if (chg.open) chgClose(); // both use the same column
  se.classList.remove('show-ctx');
  if (!$('#pg')) se.append(html('<aside class="pg" id="pg" aria-label="Preview"></aside>'));
  se.classList.add('show-pg');
  pvPaintPill();
  pvLoad();
}
/** Address opened from a link in a message (not a file the session wrote): same panel, no versions */
function pvShowUrl(url) {
  const se = $('#session'); if (!se || !state.current) return false;
  Object.assign(pv, { url, open: true, dismissed: false, data: null });
  if (chg.open) chgClose();
  se.classList.remove('show-ctx');
  if (!$('#pg')) se.append(html('<aside class="pg" id="pg" aria-label="Preview"></aside>'));
  se.classList.add('show-pg');
  pvPaintPill();
  pvPaint();
  return true;
}
/**
 * Link in a message (desktop): if it's a page this session wrote, with versions; if it's a page served from this Mac (localhost, same machine name,
 * Tailscale address), by address, in the Preview on the right. External sites, ⌘/Ctrl click, phone and narrow screens stay in a new tab.
 */
const pvLocalHost = (h) => h === location.hostname || h === 'localhost' || h === '127.0.0.1' || /^100\.\d+\.\d+\.\d+$/.test(h) || !h.includes('.');
function pvFromLink(a) {
  let u; try { u = new URL(a.href, location.href); } catch { return false; }
  const name = decodeURIComponent(u.pathname.split('/').pop() || '');
  if (PV_PAGE.test(name) && pv.sid === state.current?.id) {
    const f = pv.files.find((x) => base(x) === name);
    if (f) { pvShow({ file: f, ver: null }); return true; }
  }
  const url = pvLinkUrl(u.href);
  return url ? pvShowUrl(url) : false;
}
window.addEventListener('click', (e) => {
  if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || EMBED || state.route !== 'session') return;
  const a = e.target.closest?.('#thread a[target="_blank"][href]');
  if (!a || a.hidden || !matchMedia('(min-width: 1181px)').matches) return;
  if (pvFromLink(a)) { e.preventDefault(); e.stopPropagation(); }
}, true); // caught on window: before the full-screen viewer of the app added to the phone's home screen
function pvClose(byUser) {
  pv.open = false; pv.data = null; pv.url = null;
  if (byUser) pv.dismissed = true;
  pv.ro?.disconnect(); pv.ro = null;
  $('#session')?.classList.remove('show-pg'); $('#pg')?.remove();
  pvPaintPill();
}
async function pvLoad() {
  if (pv.url) { pvPaint(); return; } // address: the frame reloads
  const { sid, file } = pv;
  let d;
  try { d = await api(`/api/sessions/${sid}/page-versions?${new URLSearchParams({ path: file })}`); } catch (e) { d = { error: e.message }; }
  if (pv.sid !== sid || pv.file !== file || !pv.open) return;
  pv.data = d;
  pvPaint();
}
/** Version buttons: stored copies; if the file on disk matches none (changed outside or written before this feature) "Now" at the end */
function pvChips() {
  const vers = pv.data?.versions || [];
  const chips = vers.map((v, i) => ({ key: v.id, label: `v${i + 1}`, at: v.at, live: v.current }));
  if (!vers.some((v) => v.current)) chips.push({ key: 'now', label: vers.length ? 'Now' : 'v1', at: null, live: true });
  const sel = chips.find((c) => c.key === pv.ver) || chips.findLast((c) => c.live) || chips.at(-1);
  return { chips, sel };
}
function pvPaint() {
  const el = $('#pg'); if (!el) return;
  const d = pv.url ? { url: pv.url } : pv.data || {};
  const urlName = pv.url ? pvUrlName(pv.url) : '';
  // Picker: page links in messages (excluding ones whose file was written; value starts with "u:") and pages the session wrote
  const items = [...pv.links.filter((u) => !pv.files.some((f) => base(f) === pvUrlName(u))).map((u) => ({ v: `u:${u}`, n: pvUrlName(u), t: u })), ...pv.files.map((f) => ({ v: f, n: base(f), t: f }))];
  const cur = pv.url ? `u:${pv.url}` : pv.file;
  if (!items.some((i) => i.v === cur)) items.unshift(pv.url ? { v: cur, n: urlName, t: pv.url } : { v: cur, n: base(pv.file), t: pv.file });
  const ci = items.find((i) => i.v === cur);
  const fileSel = items.length > 1
    ? `<label class="tool-pill pg-file" title="${esc(ci.t)}">${icon('file', 'sm')}<span class="pill-text">${esc(ci.n)}</span><select data-pgfile aria-label="Page">${items.map((i) => `<option value="${esc(i.v)}" ${i.v === cur ? 'selected' : ''}>${esc(i.n)}</option>`).join('')}</select></label>`
    : `<span class="pg-name" title="${esc(ci.t)}">${esc(ci.n)}</span>`;
  const head = `<div class="pg-head"><b>Preview</b>${fileSel}
    <span class="seg pg-seg">${['desktop', 'phone'].map((m) => `<button type="button" class="${pv.mode === m ? 'on' : ''}" data-pg="mode" data-mode="${m}" title="${m === 'phone' ? 'Phone width (375px)' : 'Desktop width (1280px), scaled to fit'}">${icon(m === 'phone' ? 'phone' : 'laptop', 'sm')}<span>${m === 'phone' ? 'Phone' : 'Desktop'}</span></button>`).join('')}</span>
    <span class="spacer"></span>
    <button class="btn sm icon ghost" type="button" data-pg="reload" aria-label="Reload" title="Reload">${icon('refresh', 'sm')}</button>
    ${d.url ? `<button class="btn sm icon ghost" type="button" data-pg="download" aria-label="Download" title="Download this page">${icon('download', 'sm')}</button>` : ''}
    ${d.url ? `<a class="btn sm icon ghost" href="${esc(pvFrameSrc(d.url))}" target="_blank" rel="noopener" aria-label="Open in a new tab" title="Open in a new tab">${icon('ext', 'sm')}</a>` : ''}
    <button class="btn sm icon ghost" type="button" data-pg="close" aria-label="Close">${icon('x', 'sm')}</button></div>`;
  if (d.error) { el.innerHTML = `${head}<div class="chg-empty">${esc(d.error)}</div>`; return; }
  if (!d.url) { el.innerHTML = `${head}<div class="chg-empty">Loading…</div>`; return; }
  const { chips, sel } = pv.url ? { chips: [], sel: { live: true } } : pvChips();
  const vers = chips.length > 1 ? `<div class="pg-vers">${chips.map((c) => `<button type="button" class="${c === sel ? 'on' : ''}" data-pg="ver" data-ver="${esc(c.key)}" title="${c.at ? `Written ${esc(ago(c.at))}` : 'As it is on disk now'}">${c.label}</button>`).join('')}
    ${sel.live ? '' : '<span class="pg-old">Older version · images and styles come from the folder as it is now</span>'}</div>` : '';
  const src = sel.live ? pvFrameSrc(d.url) : null;
  el.innerHTML = `${head}${vers}<div class="pg-stage"><div class="pg-box ${pv.mode}"><iframe class="pg-frame" title="Preview of ${esc(pv.url ? urlName : base(pv.file))}" sandbox="allow-scripts allow-popups allow-forms allow-modals${src && !onAppPort(new URL(src)) ? ' allow-same-origin' : ''}"></iframe></div></div>`;
  const fr = el.querySelector('.pg-frame');
  if (sel.live) fr.src = src;
  else pvOldVersion(sel.key).then((h) => { if (fr.isConnected && h != null) fr.srcdoc = h; });
  pv.ro?.disconnect();
  pv.ro = new ResizeObserver(pvFit);
  pv.ro.observe(el.querySelector('.pg-stage'));
  pvFit();
}
/**
 * Frame address: a mockup (/_mockups) or file link (/files) from AI Office's own origin opens from the server's pages port
 * (server/index.js PAGES_PORT). On the same origin the sandbox must lack allow-same-origin; there localStorage and fetch failed and the page stayed blank.
 * On a separate origin the page runs unrestricted and can't reach AI Office's data. Without a pages port (old server, port busy) the address is unchanged.
 */
function pvMockupUrl(file) {
  const dir = state.data?.settings?.mockups_dir;
  if (!dir || !file?.startsWith(`${dir}/`)) return null;
  return new URL(`/_mockups/${file.slice(dir.length + 1).split('/').map(encodeURIComponent).join('/')}`, location.href).href;
}
const portOf = (u) => u.port || (u.protocol === 'https:' ? '443' : '80');
/** A link to AI Office's own port, under any of this computer's names (localhost, 127.0.0.1, its Tailscale name…) */
const onAppPort = (u) => portOf(u) === portOf(location);
function pvFrameSrc(href) {
  const port = state.data?.settings?.pages_port;
  let u; try { u = new URL(href, location.href); } catch { return href; }
  if (!port || !onAppPort(u) || !/^\/(_mockups|files)\//.test(u.pathname)) return u.href;
  u.port = String(port);
  return u.href;
}
/** Content of an old version; a <base> is added so relative css/js/images come from the current folder (signed link) */
async function pvOldVersion(vid) {
  if (!pv.cache.has(vid)) {
    try {
      const v = await api(`/api/sessions/${pv.sid}/page-versions/${vid}`);
      const tag = v.base ? `<base href="${esc(new URL(v.base, location.href).href)}">` : '';
      pv.cache.set(vid, /<head[^>]*>/i.test(v.html) ? v.html.replace(/<head[^>]*>/i, (m) => m + tag) : tag + v.html);
    } catch (e) { toast(e.message, false); return null; }
  }
  return pv.cache.get(vid);
}
/** Downloads the selected page: the stored copy if it's an old version, otherwise the file on disk or the page at the address (HTML only; relative css/images not included) */
async function pvDownload() {
  const name = pv.url ? pvUrlName(pv.url) : base(pv.file);
  try {
    if (!pv.url) {
      const { sel } = pvChips();
      if (!sel.live) { const v = await api(`/api/sessions/${pv.sid}/page-versions/${sel.key}`); return saveFile(name, v.html, 'text/html'); }
      return saveFile(name, await fetchBlob(pv.data.url));
    }
    // If this server's page was opened under another name (localhost ↔ Mac name) fetch from the same origin; if the dev server doesn't allow it, new tab
    const u = new URL(pv.url);
    if (u.port === location.port) { u.protocol = location.protocol; u.host = location.host; }
    saveFile(name, await fetchBlob(u.href));
  } catch {
    if (pv.url) { window.open(pv.url, '_blank', 'noopener'); toast('Could not download it here; opened in a new tab (⌘S saves it)', false); }
    else toast('Could not download this page', false);
  }
}
async function fetchBlob(url) {
  const r = await fetch(url, { credentials: 'same-origin' });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.blob();
}
/** Downloads text or a blob as a file */
function saveFile(name, data, type = 'text/plain') {
  const url = URL.createObjectURL(data instanceof Blob ? data : new Blob([data], { type: `${type};charset=utf-8` }));
  const a = document.createElement('a'); a.href = url; a.download = name || 'download'; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
/** The frame is drawn at the chosen width and scaled down to fit the panel; height is the panel's height */
function pvFit() {
  const st = $('#pg .pg-stage'); const box = $('#pg .pg-box'); const fr = $('#pg .pg-frame');
  if (!st || !box || !fr) return;
  const w = PV_W[pv.mode];
  const bw = box.offsetWidth - box.clientWidth; // frame border (thick on phone)
  const k = Math.min(1, (st.clientWidth - 24 - bw) / w);
  const h = Math.max(200, (st.clientHeight - 24 - bw) / k);
  const fh = pv.mode === 'phone' ? Math.min(h, 812) : h;
  Object.assign(fr.style, { width: `${w}px`, height: `${fh}px`, transform: `scale(${k})` });
  Object.assign(box.style, { width: `${w * k + bw}px`, height: `${fh * k + bw}px` });
}
document.addEventListener('click', (e) => {
  const t = e.target.closest('[data-pg]'); if (!t) return;
  switch (t.dataset.pg) {
    case 'open': if (pv.open) pvClose(true); else pvOpenLatest(); break;
    case 'close': pvClose(true); break;
    case 'reload': pvLoad(); break;
    case 'download': pvDownload(); break;
    case 'ver': pv.ver = t.dataset.ver; pvPaint(); break;
    case 'mode':
      pv.mode = t.dataset.mode; store.set('aio-pv-mode', pv.mode);
      document.querySelectorAll('#pg [data-pg="mode"]').forEach((b) => b.classList.toggle('on', b.dataset.mode === pv.mode));
      $('#pg .pg-box')?.classList.remove('desktop', 'phone'); $('#pg .pg-box')?.classList.add(pv.mode);
      pvFit();
      break;
    default: break;
  }
});
document.addEventListener('change', (e) => {
  if (!e.target.matches('[data-pgfile]')) return;
  const v = e.target.value;
  if (v.startsWith('u:')) { pvShowUrl(v.slice(2)); return; }
  pv.url = null; pv.file = v; pv.ver = null;
  pvPaintPill(); pvLoad();
});

// ---------- Diff & review, turn rewind (Rewind) ----------
// The server takes a git snapshot of the session folder on every user message (server/changes.js). A "Changes" pill in the header (since session start),
// after each turn a "Changed N files" card in the chat, a panel on the right (full screen on phone): This turn | Whole session, comments per line,
// "Send N comments to agent". Rewind: hover over your own message (long press on phone) for "Rewind to here" / "Edit & resend".
const chg = { sid: null, open: false, scope: 'turn', turn: null, data: null, turns: [], whole: null, reason: null, comments: new Map(), editing: null, loading: false, confirm: null };
const rw = { events: [] }; // seen rewind / rewind_undo events (fade ranges)
const CHG_LINES = 1500; // at most this many diff lines are drawn per file

/** Session opened: state reset (if another session), pill and cards loaded, rewound turns faded */
function chgOpened(d) {
  const id = d.session.id;
  if (chg.sid !== id) Object.assign(chg, { sid: id, open: false, scope: 'turn', turn: null, data: null, turns: [], whole: null, reason: null, editing: null, confirm: null });
  rw.events = (d.events || []).filter((e) => e.kind === 'rewind' || e.kind === 'rewind_undo');
  rwApply();
  chgLoadTurns();
  if (chg.open) chgShow();
}
let chgTimer = null, chgPanelTimer = null;
function chgOnEvent(ev) {
  if (!state.current || state.current.id !== chg.sid) return;
  if (['user', 'result', 'rewind', 'rewind_undo', 'status'].includes(ev.kind)) { clearTimeout(chgTimer); chgTimer = setTimeout(chgLoadTurns, ev.kind === 'status' ? 1500 : 700); }
  // While the panel is open it refreshes as the agent writes files (throttled)
  if (chg.open && ['tool_result', 'result'].includes(ev.kind)) { clearTimeout(chgPanelTimer); chgPanelTimer = setTimeout(() => chgLoad(), 1500); }
}
async function chgLoadTurns() {
  const sid = chg.sid; if (!sid || state.current?.id !== sid) return;
  let r; try { r = await api(`/api/sessions/${sid}/changes/turns`); } catch { return; }
  if (chg.sid !== sid) return;
  chg.turns = r.turns || []; chg.whole = r.session; chg.reason = r.reason;
  chgPaintPill(); chgPaintCards();
}
function chgPaintPill() {
  const b = $('#s-changes'); if (!b || state.current?.id !== chg.sid) return;
  const w = chg.whole;
  if (state.current.mode !== 'agent' || (!w && chg.reason !== 'not-repo')) { b.hidden = true; return; }
  b.hidden = false;
  b.classList.toggle('on', chg.open);
  b.innerHTML = w ? `${icon('file', 'sm')}Changes${w.files ? ` · ${w.files} ${w.files === 1 ? 'file' : 'files'} <span class="chg-a">+${w.add}</span> <span class="chg-d">−${w.del}</span>` : ''}` : `${icon('file', 'sm')}Changes`;
}
/** At the end of each turn (before the next user message) a "Changed N files" card; no card for the running turn (pill and panel show it) */
function chgPaintCards() {
  const th = $('#thread'); if (!th || state.current?.id !== chg.sid) return;
  th.querySelectorAll('.chg-card').forEach((c) => c.remove());
  const users = [...th.querySelectorAll(':scope > .msg-user[data-seq]')];
  const busy = ['running', 'waiting'].includes(state.current.live);
  for (const t of chg.turns) {
    if (t.last && busy) continue;
    const u = users.find((x) => Number(x.dataset.seq) === t.seq); if (!u) continue;
    const next = users.find((x) => Number(x.dataset.seq) > t.seq);
    const end = next ? Number(next.dataset.seq) : Infinity;
    // Card right after the turn's last row (before later notes such as the rewind line)
    const own = [...th.querySelectorAll(':scope > [data-seq]:not(.rw-line):not(.chg-card)')].filter((x) => Number(x.dataset.seq) >= t.seq && Number(x.dataset.seq) < end);
    const card = html(`<div class="chg-card" data-seq="${t.seq}"><span class="chg-ic">±</span><div class="chg-ct"><b>Changed ${t.files} ${t.files === 1 ? 'file' : 'files'}</b><small>${t.last ? 'this turn' : 'in this turn'} · <span class="chg-a">+${t.add}</span> <span class="chg-d">−${t.del}</span></small></div><button class="btn sm" type="button" data-chg="turn" data-turn="${t.seq}">View changes</button></div>`);
    (own.at(-1) || u).after(card);
  }
  rwApply();
}

// Panel
async function chgLoad() {
  const sid = chg.sid; if (!sid) return;
  chg.loading = true; chgPaint();
  const q = new URLSearchParams({ scope: chg.scope, ...(chg.scope === 'turn' && chg.turn ? { turn: chg.turn } : {}) });
  try { const d = await api(`/api/sessions/${sid}/changes?${q}`); if (chg.sid === sid) { chg.data = { ...d, files: d.patch ? chgParse(d.patch) : [] }; } }
  catch (e) { if (chg.sid === sid) chg.data = { available: false, error: e.message }; }
  chg.loading = false; chgPaint();
}
function chgShow(opts = {}) {
  const se = $('#session'); if (!se || !state.current) return;
  Object.assign(chg, opts, { open: true });
  se.classList.remove('show-ctx');
  if (pv.open) pvClose(); // both use the same column
  if (!$('#chg')) se.append(html('<aside class="chg" id="chg" aria-label="Changes"></aside>'));
  se.classList.add('show-chg');
  chgPaintPill();
  chgLoad();
}
function chgClose() { chg.open = false; chg.editing = null; $('#session')?.classList.remove('show-chg'); $('#chg')?.remove(); chgPaintPill(); }

/** git diff text → files and lines (with old/new line numbers) */
function chgParse(patch) {
  const files = []; let f = null, h = null, o = 0, n = 0;
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) { f = { path: line.match(/ b\/(.*)$/)?.[1] || '', hunks: [], binary: false, isNew: false, gone: false }; files.push(f); h = null; continue; }
    if (!f) continue;
    if (!h) {
      if (line.startsWith('new file')) f.isNew = true;
      else if (line.startsWith('deleted file')) f.gone = true;
      else if (line.startsWith('+++ ')) { if (line.slice(4) !== '/dev/null') f.path = line.slice(4).replace(/^b\//, ''); }
      else if (line.startsWith('--- ')) { if (line.slice(4) !== '/dev/null' && !f.path) f.path = line.slice(4).replace(/^a\//, ''); }
      else if (line.startsWith('Binary files')) f.binary = true;
    }
    const m = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/);
    if (m) { h = { ctx: m[3].trim(), o: +m[1], n: +m[2], lines: [] }; f.hunks.push(h); o = +m[1]; n = +m[2]; continue; }
    if (!h) continue;
    const c = line[0];
    if (c === '+') h.lines.push({ t: 'add', n: n++, s: line.slice(1) });
    else if (c === '-') h.lines.push({ t: 'del', o: o++, s: line.slice(1) });
    else if (c === ' ') h.lines.push({ t: 'ctx', o: o++, n: n++, s: line.slice(1) });
  }
  return files;
}
const chgComments = () => chg.comments.get(chg.sid) || [];
const chgKey = (path, side, line) => `${path}\n${side}\n${line}`;
function chgPaint() {
  const el = $('#chg'); if (!el) return;
  const d = chg.data; const s = state.current;
  const lastTurn = chg.turns.at(-1)?.seq;
  const turnLabel = chg.scope === 'turn' && chg.turn && chg.turn !== lastTurn ? 'That turn' : 'This turn';
  const comments = chgComments();
  const body = el.querySelector('.chg-diff'); const y = body ? body.scrollTop : 0;
  const head = `<div class="chg-head"><b>Changes</b>
    <span class="seg chg-seg" role="tablist"><button type="button" class="${chg.scope === 'turn' ? 'on' : ''}" data-chg="scope" data-scope="turn">${turnLabel}</button><button type="button" class="${chg.scope === 'session' ? 'on' : ''}" data-chg="scope" data-scope="session">Whole session</button></span>
    <span class="spacer"></span>
    ${d?.available && d.files?.length ? `<button class="btn sm" type="button" data-chg="review" title="Open a new session where another model reviews these changes">${icon('sparkles', 'sm')}<span class="chg-long">Ask another model to review</span><span class="chg-short">Review</span></button>` : ''}
    ${d?.root ? `<button class="btn sm ghost hide-mobile" type="button" data-openin="vscode" data-path="${esc(d.root)}" title="Open ${esc(home(d.root))} in VS Code">${icon('code', 'sm')}VS Code</button>` : ''}
    <button class="btn sm icon ghost" type="button" data-chg="close" aria-label="Close">${icon('x', 'sm')}</button></div>`;
  let main;
  if (!d || (chg.loading && !d)) main = '<div class="chg-empty">Loading…</div>';
  else if (d.error) main = `<div class="chg-empty">${esc(d.error)}</div>`;
  else if (!d.available) main = `<div class="chg-empty">${d.reason === 'not-repo' ? `${esc(home(s.cwd))} is not in a git repository, so AI Office cannot show what changed here.` : d.reason === 'timeout' ? 'This repository is too large to snapshot quickly, so changes are not shown.' : 'No snapshot yet. Changes show up after the next message.'}</div>`;
  else if (!d.files.length) main = `<div class="chg-empty">${chg.scope === 'turn' ? 'No files changed in this turn.' : 'No files changed in this session.'}</div>`;
  else {
    const warn = d.others?.length ? `<div class="chg-warn">${icon('alert', 'sm')}<span>${d.others.length === 1 ? `Another session works in this repository (${esc(d.others[0].title)})` : `${d.others.length} other sessions work in this repository`}. Its changes may show up here too.</span></div>` : '';
    const list = `<div class="chg-files">${d.files.map((f, i) => {
      const st = d.list.find((x) => x.path === f.path) || { add: 0, del: 0 };
      const nc = comments.filter((c) => c.path === f.path).length;
      return `<button type="button" class="chg-file" data-chg="file" data-i="${i}"><span class="chg-nm" title="${esc(f.path)}">${esc(f.path)}</span>${f.isNew ? '<span class="chg-tag">new</span>' : f.gone ? '<span class="chg-tag del">deleted</span>' : ''}${nc ? `<span class="chg-tag cm">${nc} ${nc === 1 ? 'comment' : 'comments'}</span>` : ''}${f.binary ? '<span class="chg-tag">binary</span>' : `<span class="chg-a">+${st.add}</span><span class="chg-d">−${st.del}</span>`}</button>`;
    }).join('')}</div>`;
    const diff = d.files.map((f, i) => chgFileHtml(f, i, comments)).join('') + (d.truncated ? '<div class="chg-empty">The diff is too long; the rest is not shown. Open the folder in VS Code to see everything.</div>' : '');
    main = `${warn}${list}<div class="chg-diff">${diff}</div>`;
  }
  const foot = d?.available && d.files?.length ? `<div class="chg-foot">${comments.length ? `<span class="chg-tag cm">${comments.length} ${comments.length === 1 ? 'comment' : 'comments'}</span>` : ''}<span class="chg-hint">Click a line to comment</span><span class="spacer"></span>${comments.length ? `<button class="btn sm ghost" type="button" data-chg="clear">Clear</button><button class="btn sm primary" type="button" data-chg="send">${icon('send', 'sm')}Send ${comments.length} ${comments.length === 1 ? 'comment' : 'comments'} to agent</button>` : ''}</div>` : '';
  el.innerHTML = `${head}<div class="chg-main">${main}</div>${foot}`;
  const nb = el.querySelector('.chg-diff'); if (nb) nb.scrollTop = y;
  const ta = el.querySelector('.chg-cedit textarea'); if (ta) ta.focus();
}
function chgFileHtml(f, i, comments) {
  const confirm = chg.confirm === f.path;
  const headRow = `<div class="chg-fh" id="chg-f${i}"><span class="chg-nm" title="${esc(f.path)}">${esc(f.path)}</span><span class="spacer"></span><button class="btn xs ${confirm ? 'danger' : 'ghost'}" type="button" data-chg="discard" data-path="${esc(f.path)}" title="Put this file back the way it was at the start of ${chg.scope === 'turn' ? 'the turn' : 'the session'}">${confirm ? 'Discard?' : 'Discard this file…'}</button></div>`;
  if (f.binary) return `${headRow}<div class="chg-empty sm">Binary file</div>`;
  let shown = 0;
  const byKey = new Map(comments.filter((c) => c.path === f.path).map((c) => [chgKey(c.path, c.side, c.line), c]));
  const rows = f.hunks.map((h, hi) => {
    if (shown >= CHG_LINES) return '';
    const lines = h.lines.slice(0, Math.max(0, CHG_LINES - shown));
    shown += lines.length;
    return `<div class="chg-hunk">@@ ${esc(h.ctx || `line ${h.n}`)} @@</div>${lines.map((l, li) => {
      const side = l.t === 'del' ? 'old' : 'new'; const num = l.t === 'del' ? l.o : l.n;
      const k = chgKey(f.path, side, num);
      const c = byKey.get(k); const editing = chg.editing === k;
      const row = `<div class="chg-ln ${l.t === 'ctx' ? 'cx' : l.t}${c || editing ? ' sel' : ''}" data-chg="line" data-i="${i}" data-h="${hi}" data-l="${li}"><span>${l.o ?? ''}</span><span>${l.n ?? ''}</span><span>${l.t === 'add' ? '+' : l.t === 'del' ? '−' : ''}</span><code>${esc(l.s) || ' '}</code></div>`;
      const box = editing ? `<form class="chg-cedit" data-chg-form="${esc(k)}"><textarea rows="2" placeholder="Comment for the agent…">${esc(c?.text || '')}</textarea><div><button class="btn xs ghost" type="button" data-chg="cancel">Cancel</button><button class="btn xs primary" type="submit">Save</button></div></form>`
        : c ? `<div class="chg-cbox"><div class="chg-who">Your comment · line ${num}<span class="spacer"></span><button class="link-btn" type="button" data-chg="cedit" data-key="${esc(k)}">Edit</button><button class="link-btn" type="button" data-chg="cdel" data-key="${esc(k)}">Delete</button></div>${esc(c.text)}</div>` : '';
      return row + box;
    }).join('')}`;
  }).join('');
  const more = f.hunks.reduce((n, h) => n + h.lines.length, 0) - shown;
  return `${headRow}${rows}${more > 0 ? `<div class="chg-empty sm">${more} more lines not shown</div>` : ''}`;
}
function chgLineOf(el) {
  const f = chg.data?.files?.[+el.dataset.i]; const l = f?.hunks[+el.dataset.h]?.lines[+el.dataset.l];
  return f && l ? { path: f.path, side: l.t === 'del' ? 'old' : 'new', line: l.t === 'del' ? l.o : l.n, quote: l.s } : null;
}
function chgReviewText() {
  const list = chgComments();
  return ['Review comments on your changes:', '', ...list.map((c, i) => `${i + 1}. \`${c.path}:${c.line}\`${c.side === 'old' ? ' (removed line)' : ''}\n   > ${c.quote.trim().slice(0, 200)}\n   ${c.text.replace(/\n/g, '\n   ')}`)].join('\n');
}
/** Have another model review: the New session window opens prefilled with the diff (another provider's account first); nothing runs until Start is pressed */
function chgReview() {
  const s = state.current; const d = chg.data; if (!s || !d?.patch) return;
  const accts = (state.data?.accounts || []).filter((a) => a.enabled);
  // First another provider's subscription account (no extra cost), then an API account, otherwise another account of the same provider
  const pick = accts.find((a) => a.provider !== s.provider && a.auth === 'subscription') || accts.find((a) => a.provider !== s.provider) || accts.find((a) => a.id !== s.account_id) || accts[0];
  const MAX = 40000;
  const patch = d.patch.length > MAX ? `${d.patch.slice(0, MAX)}\n… (diff cut here; ${d.files.length} files changed in total)` : d.patch;
  saveDraft();
  Object.assign(draft, { accts: pick ? [pick.id] : draft.accts, mode: 'agent', cwd: home(s.cwd), cwdTouched: true, project: s.project_id || '', title: `Review: ${s.title}`.slice(0, 120),
    text: `Review these changes made in ${home(d.root)} (${chg.scope === 'turn' ? 'the last turn' : 'the whole session'} of another assistant's work, git diff below). Point out bugs, risky parts and anything missing. Do not change any files.\n\n\`\`\`diff\n${patch}\n\`\`\`` });
  closeSheet(); sheetNew();
}
document.addEventListener('click', async (e) => {
  const t = e.target.closest('[data-chg]'); if (!t || !state.current) return;
  const k = t.dataset.chg;
  if (k === 'line' && e.target.closest('.chg-cedit')) return;
  e.preventDefault();
  switch (k) {
    case 'open': if (chg.open) chgClose(); else chgShow({ scope: chg.turns.at(-1)?.last && chg.turns.at(-1)?.files ? 'turn' : 'session', turn: null }); break;
    case 'turn': chgShow({ scope: 'turn', turn: Number(t.dataset.turn) }); break;
    case 'close': chgClose(); break;
    case 'scope': chg.scope = t.dataset.scope; chg.turn = chg.scope === 'turn' ? chg.turn : null; chg.confirm = null; chgLoad(); break;
    case 'file': $(`#chg-f${t.dataset.i}`)?.scrollIntoView({ block: 'start', behavior: 'smooth' }); break;
    case 'line': { const L = chgLineOf(t); if (!L) return; chg.editing = chgKey(L.path, L.side, L.line); chgPaint(); break; }
    case 'cancel': chg.editing = null; chgPaint(); break;
    case 'cedit': chg.editing = t.dataset.key; chgPaint(); break;
    case 'cdel': chg.comments.set(chg.sid, chgComments().filter((c) => chgKey(c.path, c.side, c.line) !== t.dataset.key)); chgPaint(); break;
    case 'clear': chg.comments.set(chg.sid, []); chg.editing = null; chgPaint(); break;
    case 'send': {
      const text = chgReviewText(); const sid = chg.sid;
      t.disabled = true;
      try {
        const how = await sendOrQueue(sid, text); // in the message queue section: sends if idle, queues if running
        chg.comments.set(sid, []); chg.editing = null; chgPaint();
        toast(how.queued ? 'The agent is busy: comments are queued and go when it finishes' : 'Comments sent to the agent');
      } catch (er) { t.disabled = false; toast(er.message, false); }
      break;
    }
    case 'review': chgReview(); break;
    case 'discard': {
      const p = t.dataset.path;
      if (chg.confirm !== p) { chg.confirm = p; chgPaint(); return; }
      chg.confirm = null;
      try {
        const r = await api(`/api/sessions/${chg.sid}/changes/discard`, { method: 'POST', body: { path: p, scope: chg.scope, turn: chg.scope === 'turn' ? chg.turn : null } });
        toast(`${base(p)} restored`, true, r.undo ? { label: 'Undo', fn: async () => { try { await api('/api/changes/undo', { method: 'POST', body: { id: r.undo } }); toast('Undone'); } catch (er) { toast(er.message, false); } chgLoad(); chgLoadTurns(); } } : null);
      } catch (er) { toast(er.message, false); }
      chgLoad(); chgLoadTurns();
      break;
    }
    default: break;
  }
});
document.addEventListener('submit', (e) => {
  const f = e.target.closest('[data-chg-form]'); if (!f) return;
  e.preventDefault();
  const key = f.dataset.chgForm; const text = f.querySelector('textarea').value.trim();
  const [path, side, line] = key.split('\n');
  const list = chgComments().filter((c) => chgKey(c.path, c.side, c.line) !== key);
  if (text) {
    // The row's text from the diff (goes to the agent with the comment)
    let quote = '';
    for (const fl of chg.data?.files || []) if (fl.path === path) for (const h of fl.hunks) for (const l of h.lines) if ((side === 'old' ? l.t === 'del' && l.o : l.t !== 'del' && l.n) === Number(line)) quote = l.s;
    list.push({ path, side, line: Number(line), quote, text });
  }
  chg.comments.set(chg.sid, list); chg.editing = null; chgPaint();
});
document.addEventListener('keydown', (e) => {
  if (!e.target.closest?.('.chg-cedit')) return;
  if (e.key === 'Escape') { chg.editing = null; chgPaint(); }
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); e.target.closest('form').requestSubmit(); }
});

// Rewind
function rwDecorate(n, ev) {
  if (!ev.seq) return;
  n.dataset.seq = ev.seq;
  n.append(html(`<span class="rw-hov"><button class="btn xs" type="button" data-rw="rewind" data-seq="${ev.seq}" title="Go back to just before this message">${icon('back', 'sm')}Rewind to here</button><button class="btn xs" type="button" data-rw="edit" data-seq="${ev.seq}" title="Go back and put this message in the box to change it">${icon('pencil', 'sm')}Edit &amp; resend</button></span>`));
}
/** Rewound turns: each rewind event not undone hides the range [fromSeq, rewindSeq); "Show" shows them faded */
function rwRanges() {
  const undone = new Set(rw.events.filter((e) => e.kind === 'rewind_undo').map((e) => e.of));
  return rw.events.filter((e) => e.kind === 'rewind' && e.fade && !undone.has(e.seq)).map((e) => ({ from: e.fromSeq, to: e.seq }));
}
function rwApply() {
  const th = $('#thread'); if (!th) return;
  const ranges = rwRanges();
  for (const el of th.querySelectorAll(':scope > [data-seq]')) {
    const seq = Number(el.dataset.seq);
    const r = ranges.find((x) => seq >= x.from && seq < x.to);
    el.classList.toggle('rw-old', !!r);
    if (r) el.dataset.rwof = r.to; else { delete el.dataset.rwof; el.classList.remove('rw-open'); }
  }
  const undone = new Set(rw.events.filter((e) => e.kind === 'rewind_undo').map((e) => e.of));
  const lastUser = Math.max(0, ...[...th.querySelectorAll(':scope > .msg-user[data-seq]')].map((u) => Number(u.dataset.seq)));
  for (const line of th.querySelectorAll('.rw-line')) {
    const seq = Number(line.dataset.rwseq);
    line.classList.toggle('undone', undone.has(seq));
    // If a new message was written after the chat was rewound, no Undo (the server refuses too)
    line.classList.toggle('noundo', !!line.dataset.fade && lastUser > seq);
  }
}
function rwEvent(ev) {
  if (!rw.events.some((x) => x.seq === ev.seq && x.kind === ev.kind)) rw.events.push(ev);
  if (ev.kind === 'rewind') {
    const n = html(`<div class="rw-line" data-rwseq="${ev.seq}" ${ev.fade ? 'data-fade="1"' : ''}><span>${icon('back', 'sm')}${esc(ev.text || 'Rewound')}</span>${ev.fade && ev.count ? `<button class="link-btn" type="button" data-rw="show" data-seq="${ev.seq}">Show</button>` : ''}<button class="link-btn rw-undo" type="button" data-rw="undo" data-seq="${ev.seq}">Undo</button><em class="rw-undone">· undone</em></div>`);
    add(n);
  }
  rwApply();
}
/** If the rewind event didn't come from the stream (written while the session was closed) it is drawn here */
function rwLocal(ev) {
  if (!ev?.seq || ev.seq <= state.lastSeq) return;
  state.lastSeq = ev.seq;
  renderEvent(ev); scrollThread(true);
}
async function rwSheet(seq, edit = false) {
  const s = state.current; if (!s) return;
  openSheet(`${sheetHead(edit ? 'Edit &amp; resend' : 'Rewind to this message?')}<div class="sheet-body"><div class="dim">Loading…</div></div>`);
  let p; try { p = await api(`/api/sessions/${s.id}/rewind?seq=${seq}`); } catch (e) { openSheet(`${sheetHead('Rewind')}<div class="sheet-body"><p>${esc(e.message)}</p></div>`); return; }
  const canCode = p.code; const canConv = p.conv !== 'none';
  const def = canCode && canConv ? 'both' : canCode ? 'code' : 'conv';
  const opt = (v, title, sub, ok) => `<label class="rw-opt ${ok ? '' : 'off'}"><input type="radio" name="rw-what" value="${v}" ${v === def ? 'checked' : ''} ${ok ? '' : 'disabled'}><span><b>${title}</b><small>${sub}</small></span></label>`;
  const nFiles = p.files.length;
  const turns = p.turnsAfter;
  const convSub = p.conv === 'handoff' ? `${PROVIDERS[s.provider].name} cannot cut its history: the conversation goes on in a new version that starts with a handover note up to this message.`
    : `${turns ? `The ${turns === 1 ? 'turn' : `${turns} turns`} after it leave the conversation; the model forgets them.` : 'The model forgets this message and its answer.'}`;
  const codeWhy = !canCode ? (p.reason === 'not-repo' ? ' (not a git repository)' : p.reason === 'chat' ? ' (chat has no files)' : ' (no snapshot for this message)') : '';
  const files = nFiles ? `<div class="rw-files"><b>Files that change (${nFiles})</b>${p.files.slice(0, 12).map((f) => `<div><code>${esc(f.path)}</code><small>${f.status === 'A' ? 'deleted, it was new' : f.status === 'D' ? 'comes back' : 'goes back'}</small></div>`).join('')}${nFiles > 12 ? `<div class="dim">and ${nFiles - 12} more</div>` : ''}</div>` : canCode ? '<p class="dim rw-files">No files changed since this message.</p>' : '';
  openSheet(`${sheetHead(edit ? 'Edit &amp; resend' : 'Rewind to this message?', `Goes back to just before: <b>“${esc(p.text.slice(0, 140))}${p.text.length > 140 ? '…' : ''}”</b>${turns ? ` · ${turns} ${turns === 1 ? 'turn' : 'turns'} after it` : ''}`)}
    <form class="sheet-body rw-body" id="rw-form" data-seq="${seq}">
      ${opt('both', 'Code and conversation', `Files go back to how they were. ${convSub}`, canCode && canConv)}
      ${opt('conv', `Conversation only${canConv ? '' : ' (nothing saved by the model yet)'}`, 'Files stay as they are now.', canConv)}
      ${opt('code', `Code only${codeWhy}`, 'The conversation stays; files go back.', canCode)}
      ${files}
      ${p.headMoved ? `<div class="chg-warn">${icon('alert', 'sm')}<span>Commits were made after this message. Files go back; commits are not undone.</span></div>` : ''}
      ${p.running ? `<div class="chg-warn">${icon('alert', 'sm')}<span>The agent is working. Stop it first, then rewind.</span></div>` : ''}
      <label class="rw-cb"><input type="checkbox" id="rw-put" checked> Put my message back in the box to edit it</label>
    </form>
    <div class="sheet-foot"><button class="btn ghost" type="button" data-close>Cancel</button><button class="btn primary" type="submit" form="rw-form" ${p.running || (!canCode && !canConv) ? 'disabled' : ''}>${icon('back', 'sm')}Rewind</button></div>`);
}
async function rwDo(form) {
  const s = state.current; if (!s) return;
  const seq = Number(form.dataset.seq);
  const what = form.querySelector('input[name="rw-what"]:checked')?.value || 'both';
  const put = form.querySelector('#rw-put')?.checked;
  const text = (state.threadEvents || []).find((e) => e.seq === seq)?.text ?? '';
  const btn = $('[form="rw-form"][type=submit]'); if (btn) btn.disabled = true;
  try {
    const r = await api(`/api/sessions/${s.id}/rewind`, { method: 'POST', body: { seq, code: what !== 'conv', conv: what !== 'code' } });
    if (r.handoff) {
      // Gemini/Kimi: new version with the conversation up to that message (handoff note); the typed message goes into the new session's box
      const h = await api(`/api/sessions/${s.id}/handoff`, { method: 'POST', body: { account_id: s.account_id, mode: s.mode, history: true, before: seq } });
      if (put && text) setDraft(h.id, text);
      closeSheet();
      if (EMBED) parent.postMessage({ type: 'pane-moved', id: h.id }, location.origin);
      await refresh(); go('session', { session: h.id }); toast('Continuing in a new version from that message');
      return;
    }
    closeSheet();
    rwLocal(r.event);
    if (put && text) { setDraft(s.id, text); const ta = $('#composer-text'); if (ta) { ta.value = text; fitComposer(ta); ta.focus(); } }
    chgLoadTurns(); if (chg.open) chgLoad();
    toast(r.event.text || 'Rewound', true, { label: 'Undo', fn: () => rwUndo(r.event.seq) });
  } catch (e) { if (btn) btn.disabled = false; toast(e.message, false); }
}
async function rwUndo(seq) {
  const s = state.current; if (!s) return;
  try { const r = await api(`/api/sessions/${s.id}/rewind/undo`, { method: 'POST', body: { seq } }); rwLocal(r.event); toast('Rewind undone'); chgLoadTurns(); if (chg.open) chgLoad(); }
  catch (e) { toast(e.message, false); }
}
document.addEventListener('click', (e) => {
  const t = e.target.closest('[data-rw]');
  if (!t) { if (!e.target.closest('.msg-user')) document.querySelectorAll('.msg-user.rw-show').forEach((x) => x.classList.remove('rw-show')); return; }
  if (!state.current) return;
  e.preventDefault(); e.stopPropagation();
  const seq = Number(t.dataset.seq);
  switch (t.dataset.rw) {
    case 'rewind': rwSheet(seq); break;
    case 'edit': rwSheet(seq, true); break;
    case 'undo': rwUndo(seq); break;
    case 'show': {
      const els = document.querySelectorAll(`#thread [data-rwof="${seq}"]`);
      const open = ![...els].some((x) => x.classList.contains('rw-open'));
      els.forEach((x) => x.classList.toggle('rw-open', open));
      t.textContent = open ? 'Hide' : 'Show';
      break;
    }
    default: break;
  }
});
document.addEventListener('submit', (e) => { if (e.target.id === 'rw-form') { e.preventDefault(); rwDo(e.target); } });
// On phone a long press shows the message's Rewind buttons
let rwPress = null;
document.addEventListener('touchstart', (e) => {
  const m = e.target.closest?.('#thread .msg-user[data-seq]'); if (!m || e.target.closest('[data-rw]')) return;
  clearTimeout(rwPress);
  rwPress = setTimeout(() => { document.querySelectorAll('.msg-user.rw-show').forEach((x) => x !== m && x.classList.remove('rw-show')); m.classList.add('rw-show'); navigator.vibrate?.(10); }, 500);
}, { passive: true });
for (const ev of ['touchend', 'touchmove', 'touchcancel']) document.addEventListener(ev, () => clearTimeout(rwPress), { passive: true });
// ---------- Message queue ----------
// While the agent runs Send → Queue: the message enters the server-side queue and goes out in order when the turn ends (server/queue.js).
// ⌘Enter stops the turn and sends immediately. Not sent while waiting for approval; error, limit, Stop or restart pauses the queue.
const Q_REASON = { restart: 'AI Office restarted', stopped: 'you stopped the agent', error: 'the last turn ended with an error', limited: 'usage limit reached', closed: 'the session closed', moved: 'this session moved to a new version', failed: 'the next message could not be sent' };
const qState = { sid: null, items: [], paused: null, editing: null, drag: null };
const qBusy = () => ['running', 'waiting'].includes(state.current?.live);

/** For other features (e.g. diff review comments): send if the session is idle, queue if running */
async function sendOrQueue(sessionId, text) {
  const s = state.current?.id === sessionId ? state.current : gridSession(sessionId);
  if (['running', 'waiting'].includes(s?.live)) {
    const r = await api(`/api/sessions/${sessionId}/queue`, { method: 'POST', body: { text } });
    if (qState.sid === sessionId) qPaint(r);
    return { queued: true };
  }
  const r = await api(`/api/sessions/${sessionId}/messages`, { method: 'POST', body: { text } });
  if (state.current?.id === sessionId && !state.stream) startStream(sessionId, r.seq - 1);
  return { queued: false, seq: r.seq };
}

/** From the message box: Enter queues, ⌘Enter (now) stops the running turn and sends immediately */
async function qSubmit(now) {
  const ta = $('#composer-text'), id = state.current?.id;
  const text = ta?.value.trim();
  if (!id || (!text && !uploads.get(id)?.length)) return;
  const btn = $('#send-btn'); btn.disabled = true;
  try {
    const attachments = await readyUploads(id);
    const r = await api(`/api/sessions/${id}/queue${now ? '/now' : ''}`, { method: 'POST', body: { text, attachments } });
    ta.value = ''; ta.style.height = '';
    clearUploads(id);
    setDraft(id, '');
    qPaint(r);
    if (now && !state.stream) startStream(id, r.seq - 1);
    if (EMBED) parent.postMessage({ type: 'pane-sent' }, location.origin);
  } catch (e) { toast(`Could not ${now ? 'send' : 'queue'}: ${e.message}`, false); }
  finally { btn.disabled = false; }
}

/** When a session opens: fetch the list if there are queued messages */
function qOpen(s) {
  Object.assign(qState, { sid: s.id, items: [], paused: s.queue_paused || null, editing: null });
  qRender();
  if (s.queued) qLoad();
}
async function qLoad() {
  const id = qState.sid;
  if (!id) return;
  try { const r = await api(`/api/sessions/${id}/queue`); if (qState.sid === id) qPaint(r); } catch { /* retried later */ }
}
let qLoadTimer;
const qLoadSoon = () => { clearTimeout(qLoadTimer); qLoadTimer = setTimeout(qLoad, 120); };
function qPaint(r) { qState.items = r.items || []; qState.paused = r.paused || null; qRender(); }
/** Queue event in the session stream or a board event: the open session's list is refreshed */
function qApply(ev) {
  if (!qState.sid || ev.id && ev.id !== qState.sid) return;
  if (ev.queued !== qState.items.length || (ev.queue_paused || null) !== qState.paused) qLoadSoon();
}

/** Send button becomes Queue while running (setStatus calls it) */
function qSyncBusy(busy) {
  const b = $('#send-btn'); if (!b) return;
  const want = busy ? 'queue' : 'send';
  if (b.dataset.q !== want) {
    b.dataset.q = want;
    b.innerHTML = busy ? `${icon('layers', 'sm')}Queue` : `${icon('send', 'sm')}Send`;
    b.title = busy ? 'Add to the queue: it is sent when the agent finishes. ⌘↵ stops the agent and sends now.' : '';
  }
  const h = $('#q-hint'); if (h) h.hidden = !busy;
  qRender();
}

function qRender() {
  const box = $('#q-box');
  if (!box || qState.sid !== state.current?.id) return;
  const items = qState.items;
  if (!items.length) { box.hidden = true; box.innerHTML = ''; return; }
  // Don't redraw the box while editing in place (keep the text)
  if (qState.editing && box.querySelector(`[data-qid="${qState.editing}"] .q-edit`)) return;
  const waiting = state.current?.live === 'waiting';
  const sub = qState.paused ? '' : waiting ? 'waits while the agent needs your approval' : qBusy() ? 'sent one by one when the agent finishes' : 'sending…';
  box.hidden = false;
  box.innerHTML = `<div class="q-head"><b>Queued · ${items.length}</b>${sub ? `<span>${sub}</span>` : ''}</div>
    ${qState.paused ? `<div class="q-paused">${icon('alert', 'sm')}<span>Queue paused: ${esc(Q_REASON[qState.paused] || qState.paused)}.</span><button class="btn sm" type="button" data-q="resume">${icon('play', 'sm')}Send next</button></div>` : ''}
    ${items.map((it, i) => `<div class="q-item" data-qid="${esc(it.id)}" draggable="true">
      <span class="q-grip" aria-hidden="true">⋮⋮</span><span class="q-n">${i + 1}</span>
      ${qState.editing === it.id ? `<input class="q-edit input" value="${esc(it.text)}" aria-label="Edit queued message">` : `<span class="q-tx" title="${esc(it.text)}">${esc(it.text.replace(/\s+/g, ' ')) || '<i>attachments only</i>'}</span>`}
      ${it.attachments?.length ? `<span class="q-att" title="${esc(it.attachments.map((a) => a.name).join(', '))}">${icon('clip', 'sm')}${it.attachments.length}</span>` : ''}
      <span class="q-acts">
        <button class="btn xs ghost q-mv" type="button" data-q="up" ${i ? '' : 'disabled'} aria-label="Move up">↑</button><button class="btn xs ghost q-mv" type="button" data-q="down" ${i < items.length - 1 ? '' : 'disabled'} aria-label="Move down">↓</button>
        <button class="btn xs" type="button" data-q="edit">Edit</button><button class="btn xs" type="button" data-q="now" title="${qBusy() ? 'Stop the agent and send this now' : 'Send this now'}">Send now</button><button class="btn xs ghost" type="button" data-q="del" aria-label="Remove from the queue">${icon('x', 'sm')}</button>
      </span>
    </div>`).join('')}`;
  const ed = box.querySelector('.q-edit');
  if (ed) { ed.focus(); ed.setSelectionRange(ed.value.length, ed.value.length); }
}

async function qOrder(ids) {
  const id = qState.sid;
  qState.items = ids.map((x) => qState.items.find((it) => it.id === x)).filter(Boolean); qRender(); // settle into place immediately
  try { qPaint(await api(`/api/sessions/${id}/queue/order`, { method: 'POST', body: { ids } })); } catch (e) { toast(e.message, false); qLoad(); }
}
async function qSaveEdit(qid, text, cancel) {
  if (qState.editing !== qid) return;
  qState.editing = null;
  const it = qState.items.find((x) => x.id === qid);
  if (cancel || !it || text.trim() === it.text) { qRender(); return; }
  try { qPaint(await api(`/api/queue/${qid}`, { method: 'PATCH', body: { text } })); } catch (e) { toast(e.message, false); qRender(); }
}

document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-q]');
  if (!b || !b.closest('#q-box')) return;
  e.preventDefault();
  const id = qState.sid, k = b.dataset.q;
  const qid = b.closest('[data-qid]')?.dataset.qid;
  const ids = qState.items.map((x) => x.id);
  try {
    if (k === 'resume') {
      b.disabled = true;
      qPaint(await api(`/api/sessions/${id}/queue/resume`, { method: 'POST' }));
      if (!state.stream) startStream(id, state.lastSeq);
    } else if (k === 'up' || k === 'down') {
      const i = ids.indexOf(qid), j = k === 'up' ? i - 1 : i + 1;
      if (i < 0 || j < 0 || j >= ids.length) return;
      [ids[i], ids[j]] = [ids[j], ids[i]];
      await qOrder(ids);
    } else if (k === 'edit') { qState.editing = qid; qRender(); }
    else if (k === 'now') {
      b.disabled = true;
      const r = await api(`/api/sessions/${id}/queue/now`, { method: 'POST', body: { id: qid } });
      qPaint(r);
      if (!state.stream) startStream(id, r.seq - 1);
    } else if (k === 'del') {
      const r = await api(`/api/queue/${qid}`, { method: 'DELETE' });
      qPaint(r);
      toast('Removed from the queue', true, { label: 'Undo', fn: async () => {
        try { const u = await api(`/api/sessions/${id}/queue/restore`, { method: 'POST', body: { item: r.removed } }); if (qState.sid === id) qPaint(u); } catch (er) { toast(er.message, false); }
      } });
    }
  } catch (er) { toast(er.message, false); b.disabled = false; }
});
document.addEventListener('keydown', (e) => {
  if (!e.target.matches?.('#q-box .q-edit')) return;
  const qid = e.target.closest('[data-qid]').dataset.qid;
  if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); qSaveEdit(qid, e.target.value); }
  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); qSaveEdit(qid, '', true); }
}, true);
document.addEventListener('focusout', (e) => { if (e.target.matches?.('#q-box .q-edit')) qSaveEdit(e.target.closest('[data-qid]').dataset.qid, e.target.value); });
// Drag to reorder (↑↓ on touch)
document.addEventListener('dragstart', (e) => {
  const it = e.target.closest?.('#q-box .q-item');
  if (!it || qState.editing) return;
  qState.drag = it.dataset.qid; it.classList.add('q-dragging');
  e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', '');
});
document.addEventListener('dragover', (e) => {
  const it = qState.drag && e.target.closest?.('#q-box .q-item');
  if (!it) return;
  e.preventDefault();
  document.querySelectorAll('#q-box .q-over').forEach((x) => x.classList.remove('q-over'));
  if (it.dataset.qid !== qState.drag) it.classList.add('q-over');
});
document.addEventListener('drop', (e) => {
  const it = qState.drag && e.target.closest?.('#q-box .q-item');
  if (!it) return;
  e.preventDefault();
  const ids = qState.items.map((x) => x.id).filter((x) => x !== qState.drag);
  const at = ids.indexOf(it.dataset.qid);
  const from = qState.items.findIndex((x) => x.id === qState.drag), to = qState.items.findIndex((x) => x.id === it.dataset.qid);
  ids.splice(from < to ? at + 1 : at, 0, qState.drag); // dragged down: below the target; dragged up: above it
  qState.drag = null;
  qOrder(ids);
});
document.addEventListener('dragend', () => { qState.drag = null; document.querySelectorAll('#q-box .q-dragging, #q-box .q-over').forEach((x) => x.classList.remove('q-dragging', 'q-over')); });

/** War Room card: "2 queued" or "queue paused" (short on phone) */
function qTag(s) {
  if (!s.queued) return '';
  const tip = `${s.queued} queued${s.queue_paused ? ` · paused: ${Q_REASON[s.queue_paused] || s.queue_paused}` : ''}`;
  return s.queue_paused
    ? `<span class="r-ver wr-q paused" title="${esc(tip)}"><span class="wr-q-l">queue </span>paused</span>`
    : `<span class="r-ver wr-q" title="${esc(tip)}">${s.queued}<span class="wr-q-l"> queued</span><span class="wr-q-s">q</span></span>`;
}
/** Board event: the card's label changes in place, the open session's list is refreshed */
function qBoardEvent(ev) {
  const s = state.data?.sessions.find((x) => x.id === ev.id);
  if (s) {
    s.queued = ev.queued; s.queue_paused = ev.queue_paused || null;
    document.querySelectorAll(`.wr-tile[data-wr="${ev.id}"]`).forEach((tile) => {
      tile.querySelector('.wr-q')?.remove();
      tile.querySelector('.wr-mv')?.insertAdjacentHTML('beforebegin', qTag(s));
    });
  }
  if (state.current?.id === ev.id) qApply(ev);
}
// ---------- Skills: the tools' own skill folders (server: server/skills.js) ----------
// AI Office doesn't store skills: it reads and shows the tools' (Claude Code, Codex, Gemini CLI, Kimi Code) folders. Tools come from one list (PROVIDERS order;
// SKILL_TOOLS on the server). Turning a tool on links to the original skill (no copy); for a skill that uses something specific to its original tool (toolOnly) it first
// asks and prepares a session that writes that tool's own version (starts on Start). The user doesn't pick a method. Edits are backed up (Undo).
// Typing "/" in the message box (also "$" in Codex) lists the skills of that session's tool.
state.skills = null; state.skillUsage = null; state.skillQ = ''; state.skillOpen = null; state.skillDetail = null; state.skillEdit = false; state.skillDraft = null;
state.skillTool = 'all'; state.skillSrc = 'all'; state.skillSort = store.get('aio-skill-sort') || 'group'; state.skillProj = null; state.skillAsk = null;
let skillsLoading = null, skillsAt = 0, skillQTimer = null;
const SK_TOOLS = Object.keys(PROVIDERS);
const SK_TC = { claude: '#d97757', openai: '#10a37f', gemini: '#4f7df3', kimi: '#6d5dfc' }; // the tool's accent color (prompt box, row)
const SK_SRC = { mine: 'Mine', project: 'Projects', claudeai: 'claude.ai', plugin: 'Plugins', builtin: 'Built-in' };
const SK_ORDER = ['mine', 'project', 'claudeai', 'plugin', 'builtin'];
const skOn = (t) => (state.data?.accounts || []).some((a) => a.enabled && a.provider === t); // installed on this Mac (has an account in AI Office)
const skHas = (it, t) => !!it.avail?.[t];
const skMissing = (it) => SK_TOOLS.filter((t) => !skHas(it, t));
const skEvery = (it) => !skMissing(it).length;
const skNeedsOwn = (it, t) => !!it.toolOnly?.length && t !== it.origin.tool; // needs its own version in that tool
const skNames = (ts) => ts.map((t) => PROVIDERS[t].name).join(', ');
const skIni = (n) => n.split(/[\s:._-]+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase();
const skGroup = (it) => (it.source === 'project' ? project(it.scope)?.name || 'Project' : it.source === 'builtin' ? `${PROVIDERS[it.origin.tool]?.name} built-in` : it.source === 'mine' ? 'Mine' : it.group);
const skColor = (it) => (it.source === 'plugin' ? ['#7c3aed', '#db2777', '#2563eb', '#0891b2', '#ea580c', '#059669'][[...it.group].reduce((a, c) => a + c.charCodeAt(0), 0) % 6]
  : it.source === 'project' ? project(it.scope)?.color || '#0891b2' : SK_TC[it.origin.tool] && it.source !== 'mine' ? SK_TC[it.origin.tool] : '#0ea5e9');
function loadSkills(force = false) {
  if (skillsLoading) return skillsLoading;
  if (!force && state.skills && Date.now() - skillsAt < 20_000) return Promise.resolve(state.skills);
  skillsLoading = api(`/api/skills${force ? '?fresh=1' : ''}`).then((r) => { state.skills = r.items; skillsAt = Date.now(); state.skillsOld = false; return r.items; })
    .catch((e) => { if (e.status === 404) state.skillsOld = true; return state.skills || []; })
    .finally(() => { skillsLoading = null; });
  return skillsLoading;
}
function loadSkillUsage() {
  if (state.skillUsage || state.skillUsageBusy) return;
  state.skillUsageBusy = true;
  api('/api/skills/usage').then((u) => { state.skillUsage = u; paintSkills(); }).catch(() => {}).finally(() => { state.skillUsageBusy = false; });
}
/** How many times used in the last 30 days (Claude: Skill tool and /command; Codex: SKILL.md reads). null if usage hasn't arrived yet. */
function skillUses(it) {
  const u = state.skillUsage; if (!u) return null;
  let n = 0;
  if (skHas(it, 'claude')) n += (u.claude[it.qname]?.n || 0) + (it.qname !== it.name ? u.claude[it.name]?.n || 0 : 0);
  if (skHas(it, 'openai')) n += u.openai[it.name]?.n || 0;
  return n;
}
const skillUseChip = (it) => { const n = skillUses(it); return n ? `<span class="sk-uses" title="Times used in the last 30 days">${n}×</span>` : ''; };
function skillsFiltered() {
  const q = state.skillQ.trim().toLocaleLowerCase('tr');
  return (state.skills || []).filter((it) => (state.skillTool === 'all' || (state.skillTool === 'every' ? skEvery(it) : skHas(it, state.skillTool)))
    && (state.skillSrc === 'all' || it.source === state.skillSrc) && (!state.skillProj || it.scope === state.skillProj)
    && (!q || `${it.qname} ${it.description} ${skGroup(it)}`.toLocaleLowerCase('tr').includes(q)));
}
function viewSkills() {
  if (!state.skills) loadSkills().then(paintSkills);
  loadSkillUsage();
  const tools = SK_TOOLS.filter(skOn);
  return `<div class="wr navy wr-mempage wr-skillspage"><header class="wr-head"><div class="wr-brand"><span class="wr-mark">${icon('bolt')}</span><div><h1>Skills</h1><small class="hide-mobile">Reusable instructions your AI tools load when a task matches. One format for every tool.</small></div></div>
    <span class="wr-acts"><label class="mem-search sk-search">${icon('search', 'sm')}<input id="skills-q" type="search" placeholder="Search skills…" value="${esc(state.skillQ)}" aria-label="Search skills"></label>
      <details class="tb-menu sk-newm"><summary class="btn sm primary">${icon('plus', 'sm')}New skill${icon('down', 'sm')}</summary><div class="tb-list">${(tools.length ? tools : ['claude']).map((t) => `<button type="button" data-skact="create" data-tool="${t}">${provMark(t)}Create with ${PROVIDERS[t].name}</button>`).join('')}<button type="button" data-browse="sk-import" title="AI Office doesn’t search your whole disk: point it at a folder with a SKILL.md, or a folder of skills. It stays where it is; your skills link to it.">${icon('folder', 'sm')}Add from a folder…</button></div></details><input type="hidden" id="sk-import" value=""></span></header>
    <div class="page sk-page" id="skills-body">${skillsBodyHTML()}</div></div>`;
}
function afterSkills() { loadSkills().then(() => { if (Date.now() - skillsAt < 1000) paintSkills(); }); }
function paintSkills() {
  const el = $('#skills-body');
  if (!el || state.route !== 'skills') return;
  const pv = el.querySelector('.sk-panel'), y = pv?.scrollTop || 0;
  el.innerHTML = skillsBodyHTML();
  const p2 = el.querySelector('.sk-panel'); if (p2) p2.scrollTop = y;
}
function skillsBodyHTML() {
  if (state.skillsOld) return '<div class="panel panel-pad">Restart AI Office to see skills (the running server is older than this page).</div>';
  const all = state.skills;
  if (!all) return '<div class="dim">Loading…</div>';
  if (state.skillProj && !project(state.skillProj)) state.skillProj = null;
  // Tool boxes: all, each tool ("not set up" if not installed; enabled ones wait for "ready"), those available everywhere
  const n = (f) => all.filter(f).length;
  const tile = (k, mark, big, label, off = false) => `<button type="button" class="sk-tile ${state.skillTool === k ? 'on' : ''} ${off ? 'off' : ''}" data-sktool="${k}" aria-pressed="${state.skillTool === k}">${mark}<span><b>${big}</b><small>${label}</small></span></button>`;
  const tiles = tile('all', `<span class="sk-tmark">${icon('bolt', 'sm')}</span>`, all.length, 'skills on this Mac')
    + SK_TOOLS.map((t) => { const c = n((it) => skHas(it, t)); return tile(t, provMark(t), c, skOn(t) ? `in ${PROVIDERS[t].name}` : `${PROVIDERS[t].name} · <i>not set up${c ? ' · ready' : ''}</i>`, !skOn(t)); }).join('')
    + tile('every', `<span class="sk-tmark every" style="background:conic-gradient(${SK_TOOLS.map((t, i) => `${SK_TC[t] || '#64748b'} ${(i / SK_TOOLS.length) * 100}% ${((i + 1) / SK_TOOLS.length) * 100}%`).join(',')})"></span>`, n(skEvery), 'in every tool');
  const cnt = (k) => n((it) => k === 'all' || it.source === k);
  const chip = (k, label) => `<button type="button" class="sk-chip ${state.skillSrc === k ? 'on' : ''}" data-sksrc="${k}">${esc(label)} <em>${cnt(k)}</em></button>`;
  const chips = chip('all', 'All sources') + SK_ORDER.filter((k) => k === 'mine' || cnt(k)).map((k) => chip(k, SK_SRC[k])).join('')
    + (state.skillProj ? `<button type="button" class="sk-chip on" data-skproj="" title="Show every project">${pjLogo(project(state.skillProj), 'nav-logo')}${esc(project(state.skillProj).name)} ${icon('x', 'sm')}</button>` : '');
  const sort = `<span class="seg">${[['group', 'By source'], ['az', 'A–Z'], ['recent', 'Recently changed']].map(([k, l]) => `<button type="button" class="${state.skillSort === k ? 'on' : ''}" data-sksort="${k}">${l}</button>`).join('')}</span>`;
  const items = skillsFiltered();
  let cards = '';
  if (!state.skillQ.trim() && state.skillTool === 'all' && ['all', 'mine'].includes(state.skillSrc) && !state.skillProj && !all.some((it) => it.source === 'mine')) {
    const tools = SK_TOOLS.filter(skOn);
    cards += `<section class="sk-sec"><div class="sk-sec-h"><span class="sk-lg sm" style="background:#0ea5e9">ME</span><b>Mine</b><small>Skills you write</small></div>
      <div class="sk-empty"><span class="sk-tmark">${icon('pencil', 'sm')}</span><span><b>No skills of your own yet.</b> Turn something you repeat into a skill: write it once, every tool can use it. Have skills in a folder somewhere? Add the folder.</span>${(tools.length ? tools : ['claude']).map((t) => `<button class="btn sm" type="button" data-skact="create" data-tool="${t}">${provMark(t)}Create with ${PROVIDERS[t].name}</button>`).join('')}<button class="btn sm" type="button" data-browse="sk-import">${icon('folder', 'sm')}Add from a folder…</button></div></section>`;
  }
  if (state.skillSort === 'group') {
    const groups = new Map();
    for (const it of items) { const k = `${it.source}|${skGroup(it)}`; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(it); }
    const keys = [...groups.keys()].sort((a, b) => SK_ORDER.indexOf(a.split('|')[0]) - SK_ORDER.indexOf(b.split('|')[0]) || a.localeCompare(b));
    const sub = { claudeai: 'Synced from your claude.ai account', plugin: 'Plugin', builtin: 'Comes with the tool', project: 'In this project’s folders' };
    cards += keys.map((k) => { const g = groups.get(k).sort((a, b) => a.name.localeCompare(b.name)), it = g[0];
      return `<section class="sk-sec"><div class="sk-sec-h">${it.source === 'project' && project(it.scope) ? pjLogo(project(it.scope), 'nav-logo') : `<span class="sk-lg sm" style="background:${skColor(it)}">${esc(skIni(skGroup(it)))}</span>`}<b>${esc(skGroup(it))}</b><span class="sk-n">${g.length}</span><small>${sub[it.source] || ''}</small></div><div class="sk-grid">${g.map(skillCard).join('')}</div></section>`; }).join('');
  } else {
    const l = [...items].sort(state.skillSort === 'az' ? (a, b) => a.name.localeCompare(b.name) : (a, b) => b.mtime - a.mtime);
    cards += `<div class="sk-grid">${l.map(skillCard).join('')}</div>`;
  }
  if (!items.length) cards += `<p class="dim">${state.skillQ.trim() ? `No skill matches “${esc(state.skillQ)}”.` : 'No skills here.'}</p>`;
  return `<div class="sk-tools">${tiles}</div><div class="sk-filters">${chips}${sort}</div>
    <div class="sk-body ${state.skillOpen ? 'pv' : ''}"><div class="sk-cards">${cards}</div>${state.skillOpen ? `<aside class="sk-panel" id="sk-reader">${skillPanelHTML()}</aside>` : ''}</div>`;
}
function skillCard(it) {
  const miss = skMissing(it);
  return `<div class="sk-card ${state.skillOpen === it.id ? 'on' : ''}" role="button" tabindex="0" data-skill="${it.id}" title="${esc(it.qname)}">
    <span class="sk-ct"><span class="sk-lg" style="background:${skColor(it)}">${esc(skIni(it.name))}</span><b>${esc(it.name)}</b></span>
    <p>${esc(it.description || 'No description')}</p>
    <span class="sk-ft">${it.tools.map((t) => `<span class="sk-tm ${skOn(t) ? '' : 'ready'}" title="${esc(PROVIDERS[t].name)}${skOn(t) ? '' : ' · ready when you set it up'}">${provMark(t)}</span>`).join('')}
      <span class="sk-of">${skEvery(it) ? '<b>Everywhere</b>' : `${it.tools.length} of ${SK_TOOLS.length}`}</span>${skillUseChip(it)}<span class="spacer"></span>
      ${miss.length ? `<button type="button" class="sk-every" data-skevery="${it.id}" title="Use it in ${esc(skNames(miss))} too">${icon('plus', 'sm')}Everywhere</button>` : ''}</span></div>`;
}
/** Prompt box: needs its own version in this tool/these tools. Under that tool's row if one tool, above the list if several. */
function skillAskHTML(it, tools) {
  const ready = tools.filter(skOn), notset = tools.filter((t) => !skOn(t)), one = tools.length === 1;
  return `<div class="sk-ask" style="--tc:${one ? SK_TC[tools[0]] || '#0ea5e9' : '#0ea5e9'}"><b>${tools.map(provMark).join('')}${esc(skNames(tools))} ${one ? 'needs its' : 'need their'} own version</b>
    <p>This skill uses ${esc(it.toolOnly.join(', '))}, which only ${esc(PROVIDERS[it.origin.tool]?.name || '')} has. AI Office prepares ${one ? `a ${esc(PROVIDERS[tools[0]].name)} session` : 'a session in each tool'} that writes a version doing the same job with its own tools; it starts when you press Start.${notset.length ? ` Set up ${esc(skNames(notset))} first (Settings → Accounts).` : ''}</p>
    <div class="sk-ask-acts">${ready.length ? `<button class="btn sm sk-make" type="button" data-skact="make">Make ${ready.length === 1 ? `${esc(PROVIDERS[ready[0]].name)} version` : 'versions'}</button>` : ''}<button class="btn sm ghost" type="button" data-skact="ask-cancel">Cancel</button></div></div>`;
}
const SKILL_RO = { synced: 'Kept up to date by claude.ai', plugin: 'Comes with a plugin', system: 'Comes with the tool' };
function skillPanelHTML() {
  const d = state.skillDetail;
  const it = state.skills?.find((x) => x.id === state.skillOpen) || d?.item;
  if (!it || !d || d.item.id !== state.skillOpen) return '<div class="dim sk-pad">Loading…</div>';
  if (state.skillEdit) return `<div class="sk-ph"><b>${esc(it.name)}</b><small class="mono">${esc(home(d.file))}</small></div>
    <div class="sk-pad"><textarea class="input mem-editor" id="skill-edit-text" spellcheck="false" aria-label="Edit ${esc(it.name)}">${esc(state.skillDraft ?? d.content)}</textarea>
    <div class="mem-edit-foot"><span class="dim">Saved only when you press Save. The previous version is kept for Undo.</span><button class="btn sm ghost" type="button" data-skact="cancel">Cancel</button><button class="btn sm primary" type="button" data-skact="save">${icon('check', 'sm')}Save</button></div></div>`;
  const ask = state.skillAsk?.id === it.id ? state.skillAsk.tools : [];
  const row = (t) => {
    const a = it.avail[t], on = !!a, orig = a?.kind === 'original', name = PROVIDERS[t].name, asking = ask.includes(t);
    const sub = orig ? 'Where this skill comes from'
      : on ? `${a.kind === 'own' ? `${name}’s own version` : 'Same skill · stays in sync with the original'}${skOn(t) ? '' : ` · ready when you set up ${name}`}`
      : !skOn(t) ? 'Not set up on this Mac' : skNeedsOwn(it, t) ? `Off · turning it on makes a ${name} version` : 'Off';
    const conn = on && !orig && it.connector && t !== 'claude' ? `<small class="sk-warn">Needs the same connector (MCP) in ${esc(name)}</small>` : '';
    const ctl = orig ? '<span class="sk-orig">✓ Original</span>' : `<button type="button" class="sk-sw ${on ? 'on' : ''} ${asking ? 'wait' : ''}" data-sksw="${t}" role="switch" aria-checked="${on}" aria-label="Use in ${esc(name)}"></button>`;
    return `<div class="sk-av ${skOn(t) ? '' : 'dim'} ${asking && ask.length === 1 ? 'asking' : ''}" style="--tc:${SK_TC[t] || '#0ea5e9'}">${provMark(t)}<span class="x"><b>${esc(name)}${on && skOn(t) ? `<code>${esc(a.call.trim())}</code>` : ''}</b><small>${sub}</small>${conn}</span>${ctl}</div>${asking && ask.length === 1 ? skillAskHTML(it, ask) : ''}`;
  };
  const miss = skMissing(it);
  const ro = it.readonly ? SKILL_RO[it.origin.kind] : '';
  const sf = state.skillFile;
  const files = d.files.length > 1 ? `<details class="sk-files" ${sf ? 'open' : ''}><summary>Files · ${d.files.length}</summary>${d.files.map((f) => `<button type="button" class="mem-file ${sf?.path === f.path ? 'on' : ''}" data-skfile="${esc(f.path)}" title="${esc(home(f.path))}">${icon('file', 'sm')}<span>${esc(f.rel)}</span><small>${f.size < 1024 ? `${f.size} B` : `${Math.round(f.size / 1024)} KB`}</small></button>`).join('')}</details>` : '';
  const content = sf ? `<div class="sk-fhead"><code>${esc(base(sf.path))}</code><button class="link-btn" type="button" data-skact="back">Back to SKILL.md</button></div>${/\.md$/i.test(sf.path) ? `<div class="md note-md">${md(sf.content)}</div>` : `<pre class="sk-pre">${esc(sf.content)}</pre>`}`
    : `<div class="md note-md">${md(d.body)}</div>`;
  const uses = skillUses(it);
  const can = it.tools.some(skOn);
  return `<div class="sk-ph"><span class="sk-lg lg" style="background:${skColor(it)}">${esc(skIni(it.name))}</span><div class="x"><h2>${esc(it.name)}</h2><small>${esc(skGroup(it))} · changed ${esc(ago(it.mtime))}${uses === null ? '' : ` · ${uses ? `${uses}× in 30 days` : 'not used in 30 days'}`}</small></div>
      <button class="btn sm primary" type="button" data-skact="new" ${can ? 'title="New session with this skill; pick the tool, project and folder"' : 'disabled title="Turn it on for a tool you have set up first"'}>${icon('plus', 'sm')}New session</button><button class="btn sm icon ghost" type="button" data-skact="close" aria-label="Close" title="Close">${icon('x', 'sm')}</button></div>
    ${it.description ? `<div class="sk-pad"><div class="sk-desc" title="${esc(it.description)}">${esc(it.description)}</div></div>` : ''}
    <div class="sk-pad"><h3 class="sk-h3">Available in${miss.length ? `<button class="btn sm sk-everybtn" type="button" data-skevery="${it.id}">Use everywhere</button>` : ''}</h3>
      ${ask.length > 1 ? skillAskHTML(it, ask) : ''}<div class="sk-avail">${SK_TOOLS.map(row).join('')}</div>
      <p class="sk-note">Turn a tool on to use this skill there. If it works as is, every tool shares the same skill; if it needs ${esc(PROVIDERS[it.origin.tool]?.name || '')}-only tools, AI Office makes a version for that tool.</p></div>
    <div class="sk-pad"><h3 class="sk-h3">SKILL.md</h3>
      ${ro ? `<div class="sk-ro dim">${icon('lock', 'sm')}${esc(ro)}: read only here.</div>` : ''}
      <div class="sk-acts">${it.readonly ? '' : `<button class="btn sm" type="button" data-skact="edit">${icon('pencil', 'sm')}Edit</button>`}<button class="btn sm ghost" type="button" data-openin="finder" data-path="${esc(d.dir)}" title="Show in Finder">${icon('folder', 'sm')}Finder</button></div>
      ${files}${content}</div>`;
}
async function openSkill(id, quiet) {
  if (state.skillOpen !== id) state.skillAsk = state.skillAsk?.id === id ? state.skillAsk : null;
  state.skillOpen = id; state.skillEdit = false; state.skillDraft = null; state.skillFile = null;
  if (state.skillDetail?.item.id !== id) state.skillDetail = null;
  paintSkills();
  try { state.skillDetail = await api(`/api/skills/${id}`); } catch (e) { if (!quiet) toast(e.message, false); state.skillOpen = null; }
  paintSkills();
  if (!quiet && !matchMedia('(min-width: 1181px)').matches) $('#sk-reader')?.scrollIntoView({ block: 'start', behavior: 'smooth' });
}
async function skillsChanged() { await loadSkills(true); if (state.skillOpen && state.skills.some((x) => x.id === state.skillOpen)) await openSkill(state.skillOpen, true); else { state.skillOpen = null; paintSkills(); } }
const skAccount = (tool) => { const accs = (state.data?.accounts || []).filter((a) => a.enabled && a.provider === tool); if (!accs.length) toast(`Add a ${PROVIDERS[tool].name} account first (Settings → Accounts)`, false); return accs[0] || null; };
/** New session (our window) with this skill selected: the selected account's tool if enabled there, otherwise the first installed tool where the skill is enabled; for a project skill, the project and its folder. Nothing runs until Start is pressed. */
function skillNewSession(it) {
  const cur = acct(draft.accts[0])?.provider;
  const tool = skHas(it, cur) && skOn(cur) ? cur : SK_TOOLS.find((t) => skHas(it, t) && skOn(t));
  if (!tool) { toast('Turn it on for a tool you have set up first', false); return; }
  if (cur !== tool) { const acc = skAccount(tool); if (!acc) return; draft.accts = [acc.id]; }
  draft.mode = 'agent'; draft.compare = false; draft.skill = it.id;
  // Project skill: the session opens in the folder holding the skill (the tool sees the skill from there)
  if (it.scope !== 'general' && project(it.scope)) { draft.project = it.scope; const a = it.avail[tool]; if (a.root) { draft.cwd = home(a.root); draft.cwdTouched = true; } else draft.cwdTouched = false; }
  closeSheet(); sheetNew();
}
/** "Create with …": a session of that tool in the tool's skill folder (global or the filtered project's), first message prefilled; starts when Start is pressed */
async function skillCreate(tool = 'claude') {
  if (!skAccount(tool)) return;
  const p = state.skillProj ? project(state.skillProj) : null;
  if (p && !p.home?.path) { toast(`Give ${p.name} a folder first`, false); return; }
  let cwd;
  try { cwd = (await api('/api/skills/folder', { method: 'POST', body: { tool, project_id: p?.id } })).path; } catch (e) { toast(e.message, false); return; }
  if (acct(draft.accts[0])?.provider !== tool) draft.accts = [skAccount(tool).id];
  draft.mode = 'agent'; draft.cwd = home(cwd); draft.cwdTouched = true; draft.project = p?.id || ''; draft.title = 'New skill';
  draft.text = `Help me write a new skill. First ask me what it should do and when it should be used. Then create <skill-name>/SKILL.md in this folder (${home(cwd)}${p ? `, in the ${p.name} project` : ', so every session can use it'}): frontmatter with name and a description that says when to use it, then short instructions, plus any helper files it needs. Use the skill-creator skill if you have it.`;
  closeSheet(); sheetNew();
}
/** "Make … version": a session in the target tool that reads the original and writes a version doing the same job with the tool's own tools into the tool's folder (on Start) */
async function skillAdapt(it, tool) {
  const acc = skAccount(tool); if (!acc) return false;
  const proj = it.scope !== 'general' ? it.scope : '';
  let dir;
  try { dir = (await api('/api/skills/folder', { method: 'POST', body: { tool, project_id: proj || undefined } })).path; } catch (e) { toast(e.message, false); return false; }
  const name = PROVIDERS[tool].name, from = PROVIDERS[it.origin.tool]?.name || 'the original tool', dest = `${home(dir)}/${it.name.replace(/[^\w.-]+/g, '-')}`;
  if (acct(draft.accts[0])?.provider !== tool) draft.accts = [acc.id];
  draft.mode = 'agent'; draft.cwd = home(dir); draft.cwdTouched = true; draft.project = proj; draft.title = `${it.name} for ${name}`;
  draft.text = `Make a ${name} version of the skill "${it.name}". The original is in ${home(it.origin.dir)}: read its SKILL.md and the other files there, and don't change them. It uses ${it.toolOnly.join(', ')}, which only ${from} has. Create ${dest}/ with the same name and description in SKILL.md, rewrite the steps that need those tools so they do the same job with the tools you have, and copy the helper files that still apply. If something can't be done here, say so in the skill instead of pretending.`;
  closeSheet(); sheetNew();
  return true;
}
const skEnable = (it, t) => api(`/api/skills/${it.id}/enable`, { method: 'POST', body: { to: t } });
const skDisable = (it, t) => api(`/api/skills/${it.id}/disable`, { method: 'POST', body: { to: t } });
/** Turn a tool on / off. If turning on needs its own version, ask first under that tool's row. */
async function skillToggle(it, t) {
  const name = PROVIDERS[t].name;
  if (!skHas(it, t)) {
    if (skNeedsOwn(it, t)) { const same = state.skillAsk?.id === it.id && state.skillAsk.tools.length === 1 && state.skillAsk.tools[0] === t; state.skillAsk = same ? null : { id: it.id, tools: [t] }; paintSkills(); return; }
    try {
      await skEnable(it, t);
      toast(`${it.name} now works in ${name}${skOn(t) ? '' : ' (ready when you set it up)'}`, true, { label: 'Undo', fn: async () => { try { await skDisable(it, t); await skillsChanged(); } catch (e) { toast(e.message, false); } } });
    } catch (e) { toast(e.message, false); }
    await skillsChanged();
    return;
  }
  try {
    const r = await skDisable(it, t);
    const also = r.also?.length ? ` and ${skNames(r.also)}` : '';
    toast(r.trashed ? `${name}’s version moved to the Trash${also}` : `Turned off in ${name}${also} (the original stays)`, true, { label: 'Undo', fn: async () => {
      try { if (r.trashed) await api('/api/skills/restore', { method: 'POST', body: { path: r.trashed } }); else await skEnable(it, t); await skillsChanged(); } catch (e) { toast(e.message, false); }
    } });
  } catch (e) { toast(e.message, false); }
  await skillsChanged();
}
/** Everywhere: link to the tools where it works as is; one question in the panel for those that need their own version */
async function skillEverywhere(it) {
  const miss = skMissing(it), own = miss.filter((t) => skNeedsOwn(it, t)), link = miss.filter((t) => !skNeedsOwn(it, t)), done = [];
  for (const t of link) { try { await skEnable(it, t); done.push(t); } catch (e) { toast(e.message, false); break; } }
  if (done.length) toast(`${it.name} now works in ${skNames(done)}`, true, { label: 'Undo', fn: async () => { try { for (const t of done) await skDisable(it, t); await skillsChanged(); } catch (e) { toast(e.message, false); } } });
  if (own.length) state.skillAsk = { id: it.id, tools: own };
  await loadSkills(true);
  await openSkill(it.id, true);
}
async function skillSave() {
  const d = state.skillDetail; if (!d) return;
  const content = $('#skill-edit-text')?.value ?? state.skillDraft ?? d.content;
  try {
    const w = await api('/api/places/file', { method: 'PUT', body: { path: d.file, content, mtime: d.mtime } });
    state.skillEdit = false; state.skillDraft = null;
    toast(`Saved ${d.item.name}`, true, { label: 'Undo', fn: async () => {
      try { await api('/api/places/file/undo', { method: 'POST', body: { path: w.path, mtime: w.mtime, backup: w.backup } }); toast(`${d.item.name}: change undone`); await skillsChanged(); } catch (e) { toast(e.message, false); }
    } });
    await skillsChanged();
  } catch (e) { toast(e.message, false); }
}
document.addEventListener('click', async (e) => {
  const t = e.target.closest('[data-skevery], [data-sksw], [data-skact], [data-skfile], [data-sktool], [data-sksrc], [data-sksort], [data-skproj], [data-skillsproj], [data-skill], .sk-pick [data-skpick]');
  if (!t) return;
  const d = t.dataset;
  if (d.skpick !== undefined) return; // the picker in the message box handles its own mousedown
  if (d.skillsproj) { state.skillProj = d.skillsproj; state.skillSrc = 'all'; state.skillTool = 'all'; state.skillQ = ''; go('skills'); return; }
  if (d.skevery) { e.stopPropagation(); const it = state.skills?.find((x) => x.id === d.skevery); if (it) { t.disabled = true; await skillEverywhere(it); } return; }
  if (d.sktool) { state.skillTool = d.sktool; paintSkills(); return; }
  if (d.sksrc) { state.skillSrc = d.sksrc; paintSkills(); return; }
  if (d.sksort) { state.skillSort = d.sksort; store.set('aio-skill-sort', d.sksort); paintSkills(); return; }
  if (d.skproj !== undefined) { state.skillProj = d.skproj || null; paintSkills(); return; }
  if (d.skill) { if (state.skillOpen === d.skill) { state.skillOpen = null; state.skillDetail = null; state.skillAsk = null; paintSkills(); } else openSkill(d.skill); return; }
  if (d.skfile) { try { const r = await api(`/api/places/file?path=${encodeURIComponent(d.skfile)}`); state.skillFile = { path: r.path, content: r.content }; paintSkills(); } catch (er) { toast(er.message, false); } return; }
  const it = state.skills?.find((x) => x.id === state.skillOpen);
  if (d.sksw) { if (it) { t.disabled = true; await skillToggle(it, d.sksw); } return; }
  switch (d.skact) {
    case 'create': { if (d.pid) state.skillProj = d.pid; const cur = acct(draft.accts[0])?.provider; skillCreate(d.tool || (skOn(cur) ? cur : SK_TOOLS.find(skOn) || 'claude')); break; }
    case 'close': state.skillOpen = null; state.skillDetail = null; state.skillEdit = false; state.skillAsk = null; paintSkills(); break;
    case 'back': state.skillFile = null; paintSkills(); break;
    case 'new': if (it) skillNewSession(it); break;
    case 'make': {
      // Several tools: one after another (each in its own session window); the rest stay in the question box
      const ask = state.skillAsk; if (!it || !ask) break;
      const next = ask.tools.find(skOn); if (!next) break;
      if (await skillAdapt(it, next)) { const rest = ask.tools.filter((x) => x !== next); state.skillAsk = rest.some(skOn) ? { id: it.id, tools: rest } : null; paintSkills(); }
      break;
    }
    case 'ask-cancel': state.skillAsk = null; paintSkills(); break;
    case 'edit': state.skillEdit = true; state.skillDraft = state.skillDetail?.content ?? ''; paintSkills(); $('#skill-edit-text')?.focus(); break;
    case 'cancel': state.skillEdit = false; state.skillDraft = null; paintSkills(); break;
    case 'save': t.disabled = true; await skillSave(); break;
    default: break;
  }
});
document.addEventListener('keydown', (e) => { if ((e.key === 'Enter' || e.key === ' ') && e.target.matches?.('.sk-card[data-skill]')) { e.preventDefault(); e.target.click(); } });
document.addEventListener('input', (e) => {
  const t = e.target;
  if (t.id === 'skills-q') { state.skillQ = t.value; clearTimeout(skillQTimer); skillQTimer = setTimeout(paintSkills, 150); }
  if (t.id === 'skill-edit-text') state.skillDraft = t.value;
  if (t.id === 'composer-text') skillPick(t);
});

/**
 * Project page → Skills tab: only skills in the project's folders (and which tools they are on). Global skills are not shown here
 * (otherwise they all looked added to the project). If none, have one written (Create with …) or add a skill folder you have (it is copied).
 * Clicking a row opens that skill on the Skills page (filtered to this project).
 */
function projSkills(pid) {
  if (!state.skills) { loadSkills().then(() => { const el = $('#wr-pj-side'); if (el && projOn(pid) && state.projTab === 'skills') el.innerHTML = wrProjSide(pid); }); return '<div class="dim">Loading…</div>'; }
  const p = project(pid);
  const mine = state.skills.filter((it) => it.scope === pid).sort((a, b) => a.name.localeCompare(b.name));
  const tools = SK_TOOLS.filter(skOn);
  const row = (it) => `<button type="button" class="pjsk-row" data-skillgo="${it.id}" data-pid="${esc(pid)}" title="Open in Skills">
      <span class="sk-lg" style="background:${skColor(it)}">${esc(skIni(it.name))}</span>
      <span class="pjsk-t"><b>${esc(it.name)}</b><small>${esc(it.description || 'No description')}</small></span>
      <span class="pjsk-tools">${it.tools.map((t) => `<span class="sk-tm ${skOn(t) ? '' : 'ready'}" title="${esc(PROVIDERS[t].name)}">${provMark(t)}</span>`).join('')}</span><span class="pjsk-go">›</span></button>`;
  const add = `<button class="btn sm primary" type="button" data-skact="create" data-pid="${esc(pid)}" title="A session in this project that writes a new skill with you; pick the model there">${icon('plus', 'sm')}Create new skill</button>
    <button class="btn sm" type="button" data-pjsklib="${esc(pid)}" title="Pick one of your skills, or a folder with a SKILL.md; it is copied into this project">${icon('bolt', 'sm')}Select from library</button>`;
  return `<section class="panel panel-pad proj-box wr-ps"><div class="section-title"><h2>Skills in this project</h2>${mine.length ? `<span class="n">${mine.length}</span><span class="spacer"></span><span class="pjsk-add">${add}</span>` : ''}</div>
      ${mine.length ? `<div class="pjsk-list">${mine.map(row).join('')}</div><p class="pjsk-note">Used only by sessions opened in this project’s folders.</p>`
        : `<div class="pjsk-empty"><p><b>No skills in this project yet.</b> Write a new one, or pick one from your skills library (or a folder). Project skills live in the project folder, travel with it, and are used only by sessions opened here.</p><div class="sk-acts">${add}</div></div>`}</section>`;
}
/** Select from library: skills in the library (Skills page); the chosen one is copied into the project's .claude/skills. Add from a folder at the bottom. */
function sheetSkillLib(pid) {
  const p = project(pid); if (!p) return;
  const list = (state.skills || []).filter((it) => it.scope !== pid).sort((a, b) => a.name.localeCompare(b.name));
  openSheet(`${sheetHead(`Add a skill to ${esc(p.name)}`, 'It is copied into the project folder, so it travels with the project')}
    <div class="sheet-body pjsk-lib">
      <label class="mem-search">${icon('search', 'sm')}<input id="pjsk-lib-q" type="search" placeholder="Search your skills…" aria-label="Search your skills" autocomplete="off"></label>
      <div class="pjsk-list" id="pjsk-lib-list">${list.map((it) => `<div class="pjsk-row" data-q="${esc(`${it.name} ${it.description} ${skGroup(it)}`.toLocaleLowerCase('tr'))}">
        <span class="sk-lg" style="background:${skColor(it)}">${esc(skIni(it.name))}</span>
        <span class="pjsk-t"><b>${esc(it.name)}</b><small>${esc(skGroup(it))} · ${esc(it.description || 'No description')}</small></span>
        <button class="btn sm" type="button" data-pjskadd="${it.id}" data-pid="${esc(pid)}">${icon('plus', 'sm')}Add</button></div>`).join('') || '<p class="dim">Your library is empty. Add a skill from a folder below.</p>'}</div>
    </div>
    <div class="sheet-foot"><button class="btn sm" type="button" data-browse="pjsk-import" title="A folder with a SKILL.md (or a folder of skill folders), e.g. one a colleague shared">${icon('folder', 'sm')}Add from a folder…</button><input type="hidden" id="pjsk-import" data-pid="${esc(pid)}" value=""><span class="spacer"></span><button class="btn ghost" type="button" data-close>Close</button></div>`);
  $('#pjsk-lib-q')?.focus();
}
/** Adding from a folder or the library: copy into the project (project_id), link into the library */
async function skillImport(from, pid) {
  try {
    const r = await api('/api/skills/import', { method: 'POST', body: { from, project_id: pid || undefined } });
    const names = r.added.map((x) => x.name).join(', ');
    toast(`Added ${names} to ${pid ? project(pid)?.name || 'the project' : 'your skills'}${r.skipped.length ? ` (${r.skipped.join(', ')} already there)` : ''}`);
    await loadSkills(true);
    if (pid && projOn(pid)) { closeSheet(); render(); } else paintSkills();
  } catch (e) { toast(e.message, false); }
}
document.addEventListener('click', async (e) => {
  const lib = e.target.closest?.('[data-pjsklib]'); if (lib) { if (!state.skills) await loadSkills(); sheetSkillLib(lib.dataset.pjsklib); return; }
  const add = e.target.closest?.('[data-pjskadd]'); if (!add) return;
  const it = state.skills?.find((x) => x.id === add.dataset.pjskadd); if (!it) return;
  add.disabled = true; await skillImport(it.origin.dir, add.dataset.pid);
});
document.addEventListener('click', (e) => {
  const b = e.target.closest?.('[data-skillgo]'); if (!b) return;
  state.skillProj = b.dataset.pid || null; state.skillSrc = 'all'; state.skillTool = 'all'; state.skillQ = '';
  go('skills'); openSkill(b.dataset.skillgo);
});
/** War Room project panel: the project's own skills on one line (goes to the Skills page filtered to that project) */
function skillsLine(pid) {
  if (!state.skills || Date.now() - skillsAt > 60_000) loadSkills().then(() => { const el = $('#wr-sk-line'); if (el && el.dataset.pid === pid) el.innerHTML = skillsLine(pid); });
  const mine = (state.skills || []).filter((it) => it.scope === pid);
  if (!mine.length) return '';
  const names = mine.slice(0, 4).map((it) => `<b>${esc(it.name)}</b>`).join(', ') + (mine.length > 4 ? ` +${mine.length - 4}` : '');
  return `<button class="sk-line" type="button" data-skillsproj="${esc(pid)}" title="Open in Skills">${icon('bolt', 'sm')}<span>Skills: ${names}</span><span class="sk-line-go">›</span></button>`;
}

// Skill picker in the message box: typing "/" at line start (also "$" in Codex) lists the skills of that session's tool (global + project skills in the session's folder)
const skp = { list: [], i: 0, ta: null };
function skillChoices(s, q) {
  const tool = SK_TOOLS.includes(s?.provider) ? s.provider : null;
  if (!tool) return [];
  const cwd = s.cwd || '';
  q = q.toLocaleLowerCase('tr');
  return (state.skills || []).map((it) => ({ it, c: it.avail?.[tool] })).filter((x) => x.c && (!x.c.root || cwd === x.c.root || cwd.startsWith(`${x.c.root}/`)))
    .filter((x) => !q || x.it.qname.toLocaleLowerCase('tr').includes(q))
    .sort((a, b) => (skillUses(b.it) || 0) - (skillUses(a.it) || 0) || (a.it.qname.startsWith(q) ? 0 : 1) - (b.it.qname.startsWith(q) ? 0 : 1) || a.it.qname.localeCompare(b.it.qname))
    .slice(0, 6);
}
function skillPickClose() { skp.list = []; document.querySelectorAll('.sk-pick').forEach((x) => x.remove()); }
function skillPick(ta) {
  const s = state.current;
  const m = /^([/$])([\w:.-]*)$/.exec(ta.value);
  if (!m || !s || (m[1] === '$' && s.provider !== 'openai')) { skillPickClose(); return; }
  if (!state.skills) { loadSkills().then(() => { if (document.activeElement === ta) skillPick(ta); }); return; }
  if (!state.skillUsage) loadSkillUsage();
  skp.list = skillChoices(s, m[2]); skp.ta = ta;
  if (skp.i >= skp.list.length) skp.i = 0;
  const box = ta.closest('.composer-box'); if (!box) return;
  let el = box.querySelector('.sk-pick');
  if (!skp.list.length) { el?.remove(); return; }
  if (!el) { el = document.createElement('div'); el.className = 'sk-pick'; el.setAttribute('role', 'listbox'); el.setAttribute('aria-label', 'Skills'); box.prepend(el); }
  el.innerHTML = skp.list.map((x, i) => `<button type="button" role="option" class="${i === skp.i ? 'on' : ''}" aria-selected="${i === skp.i}" data-skpick="${i}"><code>${esc(x.c.call.trim())}</code><small>${esc(x.it.description)}</small></button>`).join('');
}
function skillPickUse(i) {
  const x = skp.list[i], ta = skp.ta; if (!x || !ta) return;
  ta.value = x.c.call.endsWith(' ') ? x.c.call : `${x.c.call} `;
  skillPickClose();
  ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length);
  fitComposer(ta); if (state.current) setDraft(state.current.id, ta.value);
}
document.addEventListener('mousedown', (e) => { const b = e.target.closest('.sk-pick [data-skpick]'); if (b) { e.preventDefault(); skillPickUse(Number(b.dataset.skpick)); } });
document.addEventListener('focusout', (e) => { if (e.target.id === 'composer-text') setTimeout(() => { if (document.activeElement?.id !== 'composer-text') skillPickClose(); }, 150); });
// While the picker is open, arrows / Enter / Tab / Esc go to the picker (sending and closing the window do not fire)
document.addEventListener('keydown', (e) => {
  if (e.target.id !== 'composer-text' || !skp.list.length || !document.querySelector('.sk-pick')) return;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { skp.i = (skp.i + (e.key === 'ArrowDown' ? 1 : -1) + skp.list.length) % skp.list.length; skillPick(e.target); }
  else if ((e.key === 'Enter' && !e.shiftKey && !e.isComposing) || e.key === 'Tab') skillPickUse(skp.i);
  else if (e.key === 'Escape') skillPickClose();
  else return;
  e.preventDefault(); e.stopPropagation();
}, true);
// ---------- Project Run: the project's commands (dev server, tests…) ----------
// Commands live only in AI Office's database (nothing is written to the repo). Nothing runs until Run is pressed; they stop when AI Office closes.
// ▶ Run menu in the War Room project header, Running box in the side panel, same menu in the session header (if the folder belongs to the project).
state.run = {}; // proje id -> { commands, suggestions, folder, at }
const runOf = (pid) => state.run[pid] || null;
const runRunning = (pid) => (runOf(pid)?.commands || []).filter((c) => c.status === 'running');
function runAge(r) {
  const s = Math.max(0, Math.round(((r.ended_at || Date.now()) - r.started_at) / 1000));
  return s < 60 ? `${s} s` : dur(s);
}
function loadRun(pid, force = false) {
  const cur = runOf(pid);
  if (!pid || (!force && cur && (cur.loading || Date.now() - cur.at < 2500))) return Promise.resolve(cur);
  state.run[pid] = { ...(cur || { commands: [], suggestions: [], folder: null }), at: Date.now(), loading: true };
  return api(`/api/run?project=${encodeURIComponent(pid)}`).then((r) => {
    state.run[pid] = { ...r, at: Date.now() };
    if (r.commands.some((c) => c.port)) loadPreviews();
    runPaint(pid);
    return state.run[pid];
  }).catch(() => { if (state.run[pid]) state.run[pid].loading = false; return null; });
}
/** The project whose main folder or one of whose places contains the session's folder */
function sessionRunProject(s) {
  if (!s?.cwd || s.mode !== 'agent') return null;
  const p = project(s.project_id);
  if (!p) return null;
  const dirs = [p.home?.path, ...(p.places || []).map((x) => x.path)].filter(Boolean);
  return dirs.some((d) => s.cwd === d || s.cwd.startsWith(`${d}/`)) ? p : null;
}
const runBtnInner = (pid) => { const n = runRunning(pid).length; return `${icon('play', 'sm')}Run${n ? ` · ${n}` : ''}<span class="run-caret" aria-hidden="true"></span>`; };
function runMenuBtn(pid) {
  if (!runOf(pid)) loadRun(pid);
  return `<button class="wr-sec-add wr-sec-run" type="button" data-runmenu="${pid}" aria-haspopup="menu" title="Run a command of this project">${runBtnInner(pid)}</button>`;
}
function renderSessionRun() {
  const el = $('#s-run'); if (!el) return;
  const p = sessionRunProject(state.current);
  if (!p) { el.innerHTML = ''; return; }
  if (!runOf(p.id)) loadRun(p.id);
  el.innerHTML = `<button class="tool-pill" type="button" data-runmenu="${p.id}" aria-haspopup="menu" title="Run a command of ${esc(p.name)}">${runBtnInner(p.id)}</button>`;
}
/** Running box in the side panel: running, failed, and finished in the last 10 minutes */
function runBox(pid) {
  const r = runOf(pid);
  if (!r) { loadRun(pid); return ''; }
  const shown = r.commands.filter((c) => c.status === 'running' || c.status === 'failed' || ((c.status === 'ok' || c.status === 'stopped') && Date.now() - c.ended_at < 600_000));
  if (!shown.length) return '';
  return `<section class="panel panel-pad proj-box wr-ps run-box">
    <div class="section-title"><h2>Running</h2><span class="spacer"></span><button class="btn sm ghost" type="button" data-runmenu="${pid}" aria-haspopup="menu">${icon('play', 'sm')}Run</button></div>
    <div class="run-rows">${shown.map((c) => runRow(c, pid)).join('')}</div>
    <p class="run-note">Commands started here stop when AI Office stops.</p>
  </section>`;
}
function runPreviewBtn(c) {
  if (!c.port) return '';
  const p = (state.previews?.items || []).find((x) => x.port === c.port);
  if (!p || !state.previews?.tailscale) return '';
  return p.url ? `<a class="btn sm" href="${esc(p.url)}" target="_blank" rel="noopener">${icon('globe', 'sm')}Open preview</a>`
    : `<button class="btn sm" type="button" data-pv-open="${c.port}" title="Share :${c.port} with your devices for 4 hours">${icon('globe', 'sm')}Share preview</button>`;
}
/** Status: "running · 12 min · :5173 · 180 MB" or "failed (exit 1) 2 m ago" */
function runState(c) {
  if (c.status === 'running') return ['running', runAge(c), c.port ? `:${c.port}` : '', c.mem ? `${c.mem} MB` : ''].filter(Boolean).join(' · ');
  const st = { ok: 'finished', failed: `failed${c.code != null ? ` (exit ${c.code})` : ''}`, stopped: 'stopped' }[c.status];
  return st ? `${st} ${ago(c.ended_at)}` : 'not running';
}
const runMeta = (c) => `${c.command} · ${runState(c).replace(/^running · /, '')}`;
function runRow(c, pid) {
  const acts = c.status === 'running'
    ? `${runPreviewBtn(c)}<button class="btn sm" type="button" data-runlogs="${c.id}" data-pid="${pid}">Logs</button><button class="btn sm ghost" type="button" data-runstop="${c.id}" data-pid="${pid}">Stop</button>`
    : `${c.status === 'failed' ? `<button class="btn sm primary" type="button" data-runfix="${c.id}" data-pid="${pid}">${icon('sparkles', 'sm')}Fix with agent</button>` : ''}<button class="btn sm" type="button" data-runlogs="${c.id}" data-pid="${pid}">Logs</button><button class="btn sm ghost" type="button" data-runstart="${c.id}" data-pid="${pid}">Rerun</button>`;
  return `<div class="run-row"><span class="run-dot st-${c.status}" aria-hidden="true"></span><div class="run-main"><b>${esc(c.name)}</b><small title="${esc(c.command)}">${esc(runMeta(c))}</small></div><div class="run-acts">${acts}</div></div>`;
}
function runPaint(pid) {
  if (projOn(pid)) { const box = $('#wr-runbox'); if (box) box.innerHTML = runBox(pid); }
  document.querySelectorAll(`[data-runmenu="${pid}"]`).forEach((b) => { if (!b.closest('.run-box')) b.innerHTML = runBtnInner(pid); });
  const pop = $('#run-pop'); if (pop && pop.dataset.pid === pid) pop.innerHTML = runMenuHtml(pid);
  const sm = $('#run-sheet-menu'); if (sm && sm.dataset.pid === pid) sm.innerHTML = runMenuHtml(pid);
  const ed = $('#run-edit'); if (ed && ed.dataset.pid === pid && !ed.contains(document.activeElement)) ed.innerHTML = runEditBody(pid);
}
// Menu: commands, package.json / Makefile suggestions (+ adds to the list), Edit run commands…
function runMenuHtml(pid) {
  const r = runOf(pid);
  if (!r) return '<div class="run-mh">Loading…</div>';
  const cmds = r.commands, sugs = r.suggestions || [];
  const srcs = [...new Set(sugs.map((s) => s.source))].join(' and ');
  return `${cmds.map((c) => `<button class="run-mi" type="button" role="menuitem" data-runstart="${c.id}" data-pid="${pid}"><span class="run-dot st-${c.status}" aria-hidden="true"></span><span class="run-mi-n">${esc(c.name)}${c.status === 'running' ? ' <em>running</em>' : ''}</span><small>${esc(c.command)}</small></button>`).join('')}
    ${cmds.length ? '' : `<div class="run-mh">${r.folder ? 'No run commands yet' : 'Set the project folder first'}</div>`}
    ${sugs.length ? `<div class="run-sep"></div><div class="run-mh">Found in ${esc(srcs)}</div>${sugs.map((s, i) => `<button class="run-mi" type="button" role="menuitem" data-runsug="${i}" data-pid="${pid}" title="Add to this project's run commands"><span class="run-plus" aria-hidden="true">+</span><span class="run-mi-n">${esc(s.name)}</span><small>${esc(s.command)}</small></button>`).join('')}` : ''}
    <div class="run-sep"></div><button class="run-mi" type="button" role="menuitem" data-runedit="${pid}"><span class="run-plus" aria-hidden="true">${icon('pencil', 'sm')}</span><span class="run-mi-n">Edit run commands…</span></button>
    <div class="run-foot">Runs in ${esc(home(r.folder) || 'the project folder')} · stops when AI Office stops</div>`;
}
const closeRunMenu = () => $('#run-pop')?.remove();
function openRunMenu(btn, pid) {
  const open = $('#run-pop');
  closeRunMenu();
  if (open && open.dataset.pid === pid && open.dataset.anchor === btn.dataset.anchorId) return; // same button: close
  loadRun(pid, true);
  if (matchMedia('(max-width: 860px)').matches) { // sheet on phone
    openSheet(`${sheetHead(`Run · ${esc(project(pid)?.name || '')}`)}<div class="sheet-body run-menu" id="run-sheet-menu" data-pid="${pid}">${runMenuHtml(pid)}</div>`);
    return;
  }
  btn.dataset.anchorId ||= Math.random().toString(36).slice(2);
  const el = document.createElement('div');
  el.className = 'run-pop run-menu'; el.id = 'run-pop'; el.dataset.pid = pid; el.dataset.anchor = btn.dataset.anchorId; el.setAttribute('role', 'menu');
  el.innerHTML = runMenuHtml(pid);
  document.body.append(el);
  const b = btn.getBoundingClientRect(), w = el.offsetWidth, h = el.offsetHeight;
  const left = b.right - w >= 8 ? b.right - w : b.left; // right-aligned; if it doesn't fit, to the left of the button
  el.style.left = `${Math.max(8, Math.min(left, innerWidth - w - 8))}px`;
  el.style.top = `${b.bottom + 6 + h > innerHeight - 8 && b.top - h - 6 > 8 ? b.top - h - 6 : b.bottom + 6}px`;
}
async function runStart(id, pid, restart = false) {
  const c = runOf(pid)?.commands.find((x) => x.id === id);
  if (c?.status === 'running' && !restart) { sheetRunRestart(c, pid); return; }
  try {
    await api(`/api/run/${id}/start`, { method: 'POST', body: { restart } });
    toast(`${restart ? 'Restarted' : 'Started'} ${c?.name || 'command'}`);
  } catch (e) {
    if (e.status === 409 && c) { await loadRun(pid, true); sheetRunRestart(c, pid); return; }
    toast(e.message, false);
  }
  loadRun(pid, true);
}
function sheetRunRestart(c, pid) {
  openSheet(`${sheetHead(`Restart ${esc(c.name)}?`, 'It is running now. Restarting stops it and starts it again.')}
    <div class="sheet-body"><code class="run-cmd">${esc(c.command)}</code></div>
    <div class="sheet-foot"><button class="btn ghost" type="button" data-runlogs="${c.id}" data-pid="${pid}">Logs</button><button class="btn ghost" type="button" data-runstop="${c.id}" data-pid="${pid}" data-close-after>Stop</button><span class="spacer"></span><button class="btn ghost" type="button" data-close>Cancel</button><button class="btn primary" type="button" data-runrestart="${c.id}" data-pid="${pid}">${icon('refresh', 'sm')}Restart</button></div>`);
}
async function runStop(id, pid) {
  try { await api(`/api/run/${id}/stop`, { method: 'POST' }); toast('Stopped'); } catch (e) { toast(e.message, false); }
  if (pid) loadRun(pid, true);
  setTimeout(() => loadBackground(true), 300);
}
/** Failed: New session in that project/folder, with the command, exit code and end of the log in the message. Nothing runs until Start is pressed. */
async function runFix(id, pid) {
  let r;
  try { r = await api(`/api/run/${id}/logs`); } catch (e) { toast(e.message, false); return; }
  const tail = (r.lines || []).slice(-60).join('\n');
  saveDraft();
  Object.assign(draft, { project: project(pid) ? pid : '', mode: 'agent', cwd: home(r.cwd || runOf(pid)?.folder || ''), cwdTouched: true, title: '',
    text: `The run command "${r.name}" failed in ${home(r.cwd)}${r.code != null ? ` with exit code ${r.code}` : ''}.\n\nCommand: ${r.command}\n\nLast lines of its output:\n\`\`\`\n${tail || '(no output)'}\n\`\`\`\n\nFind the cause and fix it, then tell me what you changed.` });
  closeSheet(); sheetNew();
}
// Log window: refreshes every 1.5 s while open; stays at the bottom if scrolled to the bottom
let runLogTimer = null;
function sheetRunLogs(id, pid) {
  const c = runOf(pid)?.commands.find((x) => x.id === id);
  openSheet(`${sheetHead(`Logs · ${esc(c?.name || '')}`, esc(c?.command || ''))}
    <div class="sheet-body run-log-body"><div class="run-log-status" id="run-log-st"></div><pre class="run-log" id="run-log" data-id="${id}" data-pid="${pid}">Loading…</pre></div>
    <div class="sheet-foot" id="run-log-acts"><span class="spacer"></span><button class="btn ghost" type="button" data-close>Close</button></div>`, { wide: true });
  clearInterval(runLogTimer);
  const tick = async () => {
    const pre = $('#run-log');
    if (!pre || pre.dataset.id !== id) { clearInterval(runLogTimer); return; }
    let r;
    try { r = await api(`/api/run/${id}/logs`); } catch { return; }
    const atEnd = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 40;
    pre.textContent = r.lines.length ? r.lines.join('\n') : r.status === 'idle' ? 'Not run since AI Office started.' : 'No output yet.';
    if (atEnd) pre.scrollTop = pre.scrollHeight;
    const st = $('#run-log-st');
    if (st) st.innerHTML = `<span class="run-dot st-${r.status}" aria-hidden="true"></span>${esc(runState(r))}${r.seq > r.lines.length ? ` · last ${r.lines.length} lines` : ''}`;
    const acts = $('#run-log-acts');
    if (acts) acts.innerHTML = `${r.status === 'failed' ? `<button class="btn primary" type="button" data-runfix="${id}" data-pid="${pid}">${icon('sparkles', 'sm')}Fix with agent</button>` : ''}${r.status === 'running' ? `${runPreviewBtn(r)}<button class="btn ghost" type="button" data-runstop="${id}" data-pid="${pid}">Stop</button>` : `<button class="btn ghost" type="button" data-runstart="${id}" data-pid="${pid}">${r.status === 'idle' ? 'Run' : 'Rerun'}</button>`}<span class="spacer"></span><button class="btn ghost" type="button" data-close>Close</button>`;
  };
  tick(); runLogTimer = setInterval(tick, 1500);
}
// Edit commands: name, command, folder (empty = main folder), order, delete (Undo), suggestions
function runEditBody(pid) {
  const r = runOf(pid);
  if (!r) return '<div class="dim">Loading…</div>';
  const rows = r.commands.map((c, i) => `<div class="run-ed-row" data-runrow="${c.id}">
      <div class="run-ed-fields">
        <input class="input" data-runf="name" value="${esc(c.name)}" maxlength="60" placeholder="Name" aria-label="Name">
        <input class="input mono" data-runf="command" value="${esc(c.command)}" maxlength="2000" placeholder="Command" aria-label="Command">
        <input class="input mono" data-runf="folder" value="${esc(home(c.folder || ''))}" placeholder="${esc(home(r.folder) || 'Project folder')}" aria-label="Folder (empty = project folder)">
      </div>
      <div class="run-ed-acts">
        <button class="btn sm icon ghost" type="button" data-runmove="${c.id}" data-dir="-1" ${i ? '' : 'disabled'} aria-label="Move up" title="Move up">↑</button>
        <button class="btn sm icon ghost" type="button" data-runmove="${c.id}" data-dir="1" ${i < r.commands.length - 1 ? '' : 'disabled'} aria-label="Move down" title="Move down">↓</button>
        <button class="btn sm icon ghost" type="button" data-rundel="${c.id}" data-pid="${pid}" aria-label="Delete" title="Delete">${icon('trash', 'sm')}</button>
      </div></div>`).join('');
  const sugs = r.suggestions || [];
  return `${rows || '<p class="dim run-ed-empty">No run commands yet. Add one below, or pick from what was found in the folder.</p>'}
    <form class="run-ed-add" data-runadd="${pid}">
      <input class="input" name="name" maxlength="60" placeholder="Name (Dev server)" aria-label="Name">
      <input class="input mono" name="command" maxlength="2000" placeholder="Command (npm run dev)" aria-label="Command" required>
      <button class="btn sm" type="submit">${icon('plus', 'sm')}Add</button>
    </form>
    ${sugs.length ? `<div class="run-mh">Found in ${esc(home(r.folder))}</div><div class="run-sugs">${sugs.map((s, i) => `<button class="run-sug" type="button" data-runsug="${i}" data-pid="${pid}"><span class="run-plus" aria-hidden="true">+</span><b>${esc(s.name)}</b><code>${esc(s.command)}</code><small>${esc(s.source)}</small></button>`).join('')}</div>` : ''}
    <p class="run-note">Saved in AI Office only; nothing is written to the repository. Commands run in your login shell, like in Terminal, and stop when AI Office stops.</p>`;
}
function sheetRunEdit(pid) {
  closeRunMenu();
  loadRun(pid, true);
  openSheet(`${sheetHead(`Run commands · ${esc(project(pid)?.name || '')}`, 'What ▶ Run offers for this project')}
    <div class="sheet-body run-edit" id="run-edit" data-pid="${pid}">${runEditBody(pid)}</div>
    <div class="sheet-foot"><span class="spacer"></span><button class="btn primary" type="button" data-close>Done</button></div>`, { wide: true });
}
async function runAddSuggestion(pid, i) {
  const s = runOf(pid)?.suggestions?.[Number(i)];
  if (!s) return;
  try { await api('/api/run/commands', { method: 'POST', body: { project_id: pid, name: s.name, command: s.command } }); toast(`Added ${s.name}`); } catch (e) { toast(e.message, false); }
  await loadRun(pid, true);
}
async function runDelete(id, pid) {
  try {
    const { removed } = await api(`/api/run/commands/${id}`, { method: 'DELETE' });
    await loadRun(pid, true);
    if (removed) toast(`Deleted ${removed.name}`, true, { label: 'Undo', fn: async () => { try { await api('/api/run/commands', { method: 'POST', body: { restore: removed } }); } catch (e) { toast(e.message, false); } loadRun(pid, true); } });
  } catch (e) { toast(e.message, false); }
}
async function runMove(id, dir) {
  const ed = $('#run-edit'); const pid = ed?.dataset.pid; const r = runOf(pid);
  if (!r) return;
  const ids = r.commands.map((c) => c.id), i = ids.indexOf(id), j = i + Number(dir);
  if (i < 0 || j < 0 || j >= ids.length) return;
  [ids[i], ids[j]] = [ids[j], ids[i]];
  try { await api('/api/run/order', { method: 'POST', body: { project_id: pid, ids } }); } catch (e) { toast(e.message, false); }
  await loadRun(pid, true);
}
document.addEventListener('click', (e) => {
  const t = e.target.closest('[data-runmenu], [data-runstart], [data-runrestart], [data-runstop], [data-runlogs], [data-runfix], [data-runedit], [data-runsug], [data-rundel], [data-runmove]');
  if (!t) { if (!e.target.closest('#run-pop')) closeRunMenu(); return; }
  e.preventDefault(); e.stopPropagation();
  const d = t.dataset, pid = d.pid || d.runmenu || d.runedit;
  if (d.runmenu) { openRunMenu(t, d.runmenu); return; }
  closeRunMenu();
  if (d.runstart) { if (t.closest('#run-sheet-menu') && !runOf(pid)?.commands.find((c) => c.id === d.runstart && c.status === 'running')) closeSheet(); runStart(d.runstart, pid); return; }
  if (d.runrestart) { closeSheet(); runStart(d.runrestart, pid, true); return; }
  if (d.runstop) { if (d.closeAfter !== undefined) closeSheet(); runStop(d.runstop, pid || [...Object.keys(state.run)].find((k) => runOf(k)?.commands.some((c) => c.id === d.runstop))); return; }
  if (d.runlogs) { sheetRunLogs(d.runlogs, pid); return; }
  if (d.runfix) { runFix(d.runfix, pid); return; }
  if (d.runedit) { sheetRunEdit(d.runedit); return; }
  if (d.runsug) { runAddSuggestion(pid, d.runsug); return; }
  if (d.rundel) { runDelete(d.rundel, pid); return; }
  if (d.runmove) { runMove(d.runmove, d.dir); }
}, true);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeRunMenu(); });
addEventListener('resize', closeRunMenu);
document.addEventListener('scroll', (e) => { if (!e.target.closest?.('#run-pop')) closeRunMenu(); }, true);
// Editing: saved when a field changes
document.addEventListener('change', async (e) => {
  const f = e.target.closest?.('[data-runf]');
  if (!f) return;
  const row = f.closest('[data-runrow]'), pid = $('#run-edit')?.dataset.pid;
  try { await api(`/api/run/commands/${row.dataset.runrow}`, { method: 'PATCH', body: { [f.dataset.runf]: f.value } }); toast('Saved'); }
  catch (er) { toast(er.message, false); }
  if (pid) { await loadRun(pid, true); const ed = $('#run-edit'); if (ed) ed.innerHTML = runEditBody(pid); }
});
document.addEventListener('submit', async (e) => {
  const form = e.target.closest?.('[data-runadd]');
  if (!form) return;
  e.preventDefault();
  const pid = form.dataset.runadd, fd = new FormData(form);
  try { await api('/api/run/commands', { method: 'POST', body: { project_id: pid, name: fd.get('name'), command: fd.get('command') } }); toast('Added'); }
  catch (er) { toast(er.message, false); return; }
  await loadRun(pid, true);
  const ed = $('#run-edit'); if (ed) { ed.innerHTML = runEditBody(pid); ed.querySelector('[data-runadd] input[name=name]')?.focus(); }
}, true);
// While a command is running, status and duration refresh (selected project in War Room, open session's project)
setInterval(() => {
  if (document.hidden) return;
  const pids = new Set();
  if (state.route === 'project' && project(state.projectId)) pids.add(state.projectId);
  if (state.route === 'session') { const p = sessionRunProject(state.current); if (p) pids.add(p.id); }
  for (const pid of pids) { const r = runOf(pid); if (!r || runRunning(pid).length || Date.now() - r.at > 30_000) loadRun(pid); }
}, 3000);
// ---------- Scheduled tasks (War Room → Scheduled; server: schedules.js) ----------
// A task the user set up opens a normal session when due (⏱ in War Room). AI Office runs nothing else on its own.
state.schedules = null; state.schedulesAt = 0; state.schErr = null;
const SCH_KINDS = { daily: 'Every day', weekdays: 'Weekdays', weekly: 'Weekly', hours: 'Every N hours', cron: 'Custom' };
const SCH_PERMS = { readonly: 'Read-only', ask: 'Ask me', edit: 'Auto-edit' };
// Same mapping as permissionFor on the server: the window shows the selected account's own option name
const SCH_PERM_MAP = {
  readonly: { claude: 'plan', openai: 'read-only', gemini: 'plan', kimi: 'plan' },
  ask: { claude: 'default', openai: 'read-only', gemini: 'default', kimi: 'default' },
  edit: { claude: 'acceptEdits', openai: 'workspace-write', gemini: 'autoEdit', kimi: 'auto' },
};
const SCH_DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
function schPermLabel(provider, perm) {
  const v = SCH_PERM_MAP[perm]?.[provider];
  const list = provider === 'openai' ? CODEX_SANDBOX : PERM_MODES[provider];
  return v && list ? list[v] : '';
}
/** "Today 08:30", "Tomorrow 08:30", "Mon 24 Nov 08:30" */
function schWhen(t) {
  if (!t) return '';
  const d = new Date(t), today = new Date(); today.setHours(0, 0, 0, 0);
  const days = Math.round((new Date(d).setHours(0, 0, 0, 0) - today.getTime()) / 864e5);
  const hhmm = d.toTimeString().slice(0, 5);
  if (days === 0) return `Today ${hhmm}`;
  if (days === 1) return `Tomorrow ${hhmm}`;
  if (days === -1) return `Yesterday ${hhmm}`;
  return `${d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })} ${hhmm}`;
}
function loadSchedules(force = false) {
  if (!force && Date.now() - state.schedulesAt < 20_000) return;
  state.schedulesAt = Date.now();
  api('/api/schedules').then((r) => { state.schedules = r.items; state.schErr = null; paintSchedules(); })
    .catch((e) => { state.schErr = e.status === 404 ? 'Restart AI Office to use scheduled tasks (the running server is older than this page).' : e.message; paintSchedules(); });
}
/** The list and count in Plan, the strip in My Sessions, project cards and the project page update in place */
function paintSchedules() {
  if (state.route === 'plan') paintPlanUp(); else { const l = $('#sch-list'); if (l) l.innerHTML = schList(); }
  const h = $('#sch-sub'); if (h) h.textContent = schSub();
  planCounts();
  const nx = $('#wr-next'); if (nx && state.route === 'warroom') nx.innerHTML = wrNextSched();
  if (state.route === 'projects') paintProjects();
  const side = $('#wr-pj-side'); if (side && state.route === 'project' && !side.contains(document.activeElement)) keepPanelScroll(side, () => { side.innerHTML = wrProjSide(state.projectId); });
}
const schOn = () => (state.schedules || []).filter((x) => x.enabled);
function schSub() {
  if (!state.schedules) return 'Runs on this Mac while AI Office is running';
  const on = schOn().length, off = state.schedules.length - on;
  return ['Runs on this Mac while AI Office is running', state.schedules.length ? `${on} on${off ? `, ${off} paused` : ''}` : ''].filter(Boolean).join(' · ');
}
function schView() {
  loadSchedules();
  return `<div class="later-page sch-page">
    <div class="sch-head"><div><b>Scheduled</b><small id="sch-sub">${esc(schSub())}</small></div><span class="spacer"></span><button class="btn sm primary" type="button" data-schnew>${icon('plus', 'sm')}New scheduled task</button></div>
    <div id="sch-list">${schList()}</div>
  </div>`;
}
function schList() {
  if (!state.schedules) return state.schErr ? `<p class="wr-empty">${esc(state.schErr)}</p>` : '<div class="dim">Loading…</div>';
  if (!state.schedules.length) return `<div class="sch-empty"><p>Nothing scheduled yet.</p><p class="dim">A scheduled task opens a normal session at the time you pick, with the account, model and permissions you choose: a morning summary of failed pipelines, a weekly cost check. Each run shows up in Workspace marked ${icon('timer', 'sm')}.</p><button class="btn sm" type="button" data-schnew>${icon('plus', 'sm')}New scheduled task</button></div>`;
  // Model names from the account's model list; if not loaded, load once and redraw the list
  for (const id of new Set(state.schedules.map((x) => x.account_id))) if (acct(id) && !state.models?.[id]) getModels(id).then(() => paintSchedules());
  return `<div class="sch-rows">${state.schedules.map(schRow).join('')}</div><p class="sch-foot dim">Each run is a normal session in War Room, marked ${icon('timer', 'sm')}. If the Mac is asleep or AI Office is off at that time, the task follows its own rule when it comes back.</p>`;
}
function schLast(x) {
  const s = x.last_session_id ? gridSession(x.last_session_id) : null;
  const open = s ? ` · <button class="linkish" type="button" data-wr="${s.id}">Open</button>` : '';
  if (x.hold_reason) return `<span class="sch-st warn">${icon('clock', 'sm')}${esc(x.hold_reason)} · retries ${esc(schWhen(x.hold_until))}</span>`;
  switch (x.last_status) {
    case 'running': return `<span class="sch-st ok"><i class="sch-dot"></i>Running now${open}</span>`;
    case 'waiting': return `<span class="sch-st warn"><i class="sch-dot"></i>Waiting for you · ${esc(schWhen(x.last_run_at))}${open}</span>`;
    case 'done': return `<span class="sch-st ok">${icon('check', 'sm')}${esc(schWhen(x.last_run_at))}${s?.last ? ` · “${esc(s.last.slice(0, 90))}”` : ''}${x.last_note ? ` · ${esc(x.last_note)}` : ''}${open}</span>`;
    case 'error': return `<span class="sch-st bad">${icon('alert', 'sm')}${esc(schWhen(x.last_run_at))} · ${esc(x.last_note || 'Stopped with an error')}${open}</span>`;
    case 'skipped': return `<span class="sch-st">${esc(x.last_note || 'Skipped')}</span>`;
    default: return '<span class="sch-st">Not run yet</span>';
  }
}
function schRow(x) {
  const a = acct(x.account_id), p = project(x.project_id);
  const model = x.model ? modelName(x.account_id, x.model) : 'Default model';
  const where = x.mode === 'chat' ? 'Chat' : p ? p.name : ['~', ''].includes(home(x.cwd || '')) ? 'Home (~)' : base(x.cwd);
  const perm = x.mode === 'chat' ? '' : SCH_PERMS[x.perm];
  const next = !x.enabled ? 'Paused' : x.hold_reason || !x.next_run_at ? '' : `Next: ${schWhen(x.next_run_at)}`; // if deferred, the row shows the retry time
  return `<div class="sch-row${x.enabled ? '' : ' off'}" style="--pc:${p ? p.color : 'var(--line)'}">
    <button class="sch-toggle${x.enabled ? ' on' : ''}" type="button" role="switch" aria-checked="${x.enabled}" data-schtoggle="${x.id}" title="${x.enabled ? 'On · click to pause' : 'Paused · click to turn on'}" aria-label="${x.enabled ? 'Pause' : 'Turn on'} ${esc(x.name)}"></button>
    <div class="sch-main">
      <button class="sch-t" type="button" data-schedit="${x.id}" title="Edit">${esc(x.name)}</button>
      <small class="sch-s">${[esc(x.when_text), p || x.mode === 'chat' ? esc(where) : `<span title="${esc(x.cwd || '')}">${esc(where)}</span>`, `${a ? provMark(a.provider) : ''}${esc(a ? `${PROVIDERS[a.provider].name}${a.auth === 'api' ? ' API' : ''}` : 'Account removed')} · ${esc(model)}`, esc(perm)].filter(Boolean).join(' · ')}</small>
      <small class="sch-last">${schLast(x)}${next ? `<span class="sch-next">${esc(next)}</span>` : ''}</small>
    </div>
    <span class="later-acts sch-acts"><button class="btn sm" type="button" data-schrun="${x.id}" title="Start it now; the next scheduled time stays the same">${icon('play', 'sm')}<span>Run now</span></button><button class="btn sm icon ghost" type="button" data-schedit="${x.id}" title="Edit" aria-label="Edit">${icon('pencil', 'sm')}</button><button class="btn sm icon ghost" type="button" data-schdel="${x.id}" title="Delete" aria-label="Delete">${icon('trash', 'sm')}</button></span>
  </div>`;
}

// Window: same for a new task and editing
let schFlow = null;
async function sheetSchedule(id = null) {
  const accounts = (state.data?.accounts || []).filter((a) => a.enabled);
  if (!accounts.length) { toast('Add an account first (Settings → Accounts)', false); return; }
  const x = id ? state.schedules?.find((s) => s.id === id) : null;
  if (id && !x) return;
  if (!schFlow || schFlow.id !== id) {
    const first = (accounts.find((a) => a.provider === 'claude' && a.is_default) || accounts[0]).id;
    schFlow = x ? { id, name: x.name, prompt: x.prompt, project: x.project_id || '', cwd: home(x.cwd || ''), cwdTouched: true, account: x.account_id, model: x.model || '', mode: x.mode, perm: x.perm,
      kind: x.spec.kind, time: x.spec.time || '08:30', days: x.spec.days || [1], every: x.spec.every || 6, cron: x.spec.cron || '0 9 * * 1-5', missed: x.missed, notify: x.notify, enabled: x.enabled, prev: null }
      : { id: null, name: '', prompt: '', project: '', cwd: '', cwdTouched: false, account: first, model: null, mode: 'agent', perm: 'readonly',
        kind: 'weekdays', time: '08:30', days: [1], every: 6, cron: '0 9 * * 1-5', missed: 'run', notify: 'needs', enabled: true, prev: null };
  }
  const f = schFlow;
  if (!accounts.some((a) => a.id === f.account)) { f.account = accounts[0].id; f.model = null; }
  const m = await getModels(f.account);
  if (f.model === null) f.model = lightModel(f.account); // default light model for recurring jobs (can be changed)
  if (!f.cwdTouched) f.cwd = home(suggestedFolder(f.project).path || '');
  const a = acct(f.account), agent = f.mode === 'agent';
  const seg = (attr, opts, cur) => `<div class="seg" role="group">${Object.entries(opts).map(([k, l]) => `<button type="button" class="${String(cur) === k ? 'on' : ''}" ${attr}="${k}" aria-pressed="${String(cur) === k}">${l}</button>`).join('')}</div>`;
  const permHint = agent ? `${esc(PROVIDERS[a.provider].agent)}: ${esc(schPermLabel(a.provider, f.perm))}${f.perm === 'readonly' ? ' · reads, changes nothing' : f.perm === 'ask' ? ' · the run waits for your approval' : ' · edits files without asking'}` : 'Chat has no tools';
  openSheet(`${sheetHead(f.id ? 'Edit scheduled task' : 'New scheduled task', 'Opens a normal session at the time you pick')}
    <form class="sheet-body sch-form" id="sch-form">
      <label class="field">Name<input class="input" id="sch-name" maxlength="120" value="${esc(f.name)}" placeholder="Morning summary" autocomplete="off"></label>
      <label class="field">What to do<textarea class="input" id="sch-prompt" placeholder="List the Step Functions runs that failed since yesterday and the likely cause of each. Do not fix anything.">${esc(f.prompt)}</textarea></label>
      <div class="sch-two">
        <label class="field">Project<select class="input" id="sch-project"><option value="">No project</option>${(state.data?.projects || []).map((p) => `<option value="${p.id}" ${f.project === p.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select></label>
        <label class="field">Account<select class="input" id="sch-acct">${accounts.map((x) => `<option value="${x.id}" ${f.account === x.id ? 'selected' : ''}>${esc(PROVIDERS[x.provider].name)}${x.auth === 'api' ? ' API' : ''}${nsAcctSub(x) ? ` · ${esc(nsAcctSub(x))}` : ''}</option>`).join('')}</select></label>
        <label class="field">Model<select class="input" id="sch-model">${modelOptions(m, f.model)}</select></label>
        <div class="field">Mode${seg('data-schmode', { agent: 'Code', chat: 'Chat' }, f.mode)}</div>
      </div>
      ${agent ? `<label class="field">Folder<span class="path-row"><input class="input ns-path" id="sch-cwd" value="${esc(f.cwd)}" placeholder="~/code/…" autocomplete="off" spellcheck="false">${browseBtn('sch-cwd')}</span></label>` : ''}
      <div class="field">When${seg('data-schkind', SCH_KINDS, f.kind)}
        <div class="sch-when">
          ${f.kind === 'cron' ? `<input class="input mono" id="sch-cron" value="${esc(f.cron)}" placeholder="0 9 * * 1-5" autocomplete="off" spellcheck="false" aria-label="Cron: minute hour day month weekday">`
            : `${f.kind === 'hours' ? `<label class="sch-inl">Every<input class="input" id="sch-every" type="number" min="1" max="23" value="${esc(f.every)}" aria-label="Every N hours">hours from</label>` : ''}<input class="input sch-time" id="sch-time" type="time" value="${esc(f.time)}" aria-label="Time">`}
          ${f.kind === 'weekly' ? `<span class="sch-days">${[1, 2, 3, 4, 5, 6, 0].map((d) => `<button type="button" class="chip ${f.days.includes(d) ? 'on' : ''}" data-schday="${d}" aria-pressed="${f.days.includes(d)}">${SCH_DAYS[d]}</button>`).join('')}</span>` : ''}
        </div>
        <span class="hint" id="sch-prev">${schPrevText()}</span>
      </div>
      ${agent ? `<div class="field">Permissions${seg('data-schperm', { readonly: 'Read-only (recommended)', ask: 'Ask me', edit: 'Auto-edit' }, f.perm)}<span class="hint">${permHint}</span></div>` : ''}
      <div class="sch-two">
        <div class="field">If the Mac was asleep${seg('data-schmissed', { run: 'Run when it wakes', skip: 'Skip' }, f.missed)}</div>
        <div class="field">Tell me${seg('data-schnotify', { always: 'Always', needs: 'Only if it needs me' }, f.notify)}<span class="hint">${f.notify === 'needs' ? 'A run that ends fine is not marked as a new reply; approvals and errors still show in Needs you.' : 'Every finished run shows as a new reply.'}</span></div>
      </div>
      <p class="error" id="sch-error" hidden style="color:var(--bad);margin:0"></p>
    </form>
    <div class="sheet-foot">${f.id ? `<button class="btn ghost" type="button" data-schdel="${f.id}">${icon('trash', 'sm')}Delete</button>` : ''}<span class="spacer"></span><button class="btn ghost" type="button" data-schsave="run" title="${f.id ? 'Save and start it now' : 'Save it and start the first run now'}">${icon('play', 'sm')}Run once now</button><button class="btn ghost" type="button" data-close>Cancel</button><button class="btn primary" type="button" data-schsave="save">Save</button></div>`, { wide: true });
  syncPills($('#sheet-root'));
  schPreview();
}
function schPrevText() {
  const p = schFlow?.prev;
  if (!p) return '';
  if (p.error) return `<span style="color:var(--bad)">${esc(p.error)}</span>`;
  return p.upcoming.length ? `Next: ${p.upcoming.map(schWhen).map(esc).join(' · ')}` : '';
}
/** Read fields from the window (so they are not lost on redraw) */
function schRead() {
  const f = schFlow; if (!f) return;
  const v = (id) => document.getElementById(id);
  if (v('sch-name')) f.name = v('sch-name').value;
  if (v('sch-prompt')) f.prompt = v('sch-prompt').value;
  if (v('sch-project')) f.project = v('sch-project').value;
  if (v('sch-model')) f.model = v('sch-model').value;
  if (v('sch-cwd')) f.cwd = v('sch-cwd').value;
  if (v('sch-time')) f.time = v('sch-time').value;
  if (v('sch-every')) f.every = Number(v('sch-every').value) || f.every;
  if (v('sch-cron')) f.cron = v('sch-cron').value;
}
const schSpec = (f) => ({ kind: f.kind, time: f.time, days: f.days, every: f.every, cron: f.cron });
let schPrevTimer = null;
function schPreview() {
  clearTimeout(schPrevTimer);
  schPrevTimer = setTimeout(async () => {
    const f = schFlow; if (!f) return;
    const spec = schSpec(f), key = JSON.stringify(spec);
    try { const r = await api('/api/schedules/preview', { method: 'POST', body: { spec } }); if (schFlow === f) f.prev = { key, upcoming: r.upcoming }; }
    catch (e) { if (schFlow === f) f.prev = { key, error: e.message, upcoming: [] }; }
    const el = $('#sch-prev'); if (el && schFlow === f && JSON.stringify(schSpec(f)) === key) el.innerHTML = schPrevText();
  }, 200);
}
async function schSave(andRun) {
  schRead();
  const f = schFlow; if (!f) return;
  const err = $('#sch-error'); err.hidden = true;
  const body = { name: f.name, prompt: f.prompt, project_id: f.project || null, cwd: f.cwd, account_id: f.account, model: f.model || null, mode: f.mode, perm: f.perm, spec: schSpec(f), missed: f.missed, notify: f.notify, enabled: f.enabled };
  const btns = [...document.querySelectorAll('#sheet-root [data-schsave]')]; btns.forEach((b) => { b.disabled = true; });
  try {
    const s = await api(f.id ? `/api/schedules/${f.id}` : '/api/schedules', { method: f.id ? 'PATCH' : 'POST', body });
    schFlow = null; closeSheet();
    state.schedules = [s, ...(state.schedules || []).filter((x) => x.id !== s.id)];
    loadSchedules(true);
    if (andRun) await schRun(s.id);
    else toast(`${f.id ? 'Saved' : 'Scheduled'} · ${s.enabled && s.next_run_at ? `next run ${schWhen(s.next_run_at)}` : 'paused'}`);
  } catch (e) { err.textContent = e.message; err.hidden = false; btns.forEach((b) => { b.disabled = false; }); }
}
async function schRun(id) {
  const x = state.schedules?.find((s) => s.id === id);
  try {
    const r = await api(`/api/schedules/${id}/run`, { method: 'POST' });
    await refresh();
    loadSchedules(true);
    toast(`Started · ${x?.name || 'scheduled task'}`, true, { label: 'Open', fn: () => (state.route === 'warroom' ? wrOpen(r.id) : go('session', { session: r.id })) });
  } catch (e) { toast(e.message, false); loadSchedules(true); }
}
async function schDelete(id) {
  const x = state.schedules?.find((s) => s.id === id); if (!x) return;
  try {
    const row = await api(`/api/schedules/${id}`, { method: 'DELETE' });
    if (schFlow?.id === id) { schFlow = null; closeSheet(); }
    state.schedules = state.schedules.filter((s) => s.id !== id); paintSchedules();
    toast(`Deleted · ${x.name}`, true, { label: 'Undo', fn: async () => { try { await api('/api/schedules', { method: 'POST', body: { restore: row } }); loadSchedules(true); } catch (e) { toast(e.message, false); } } });
  } catch (e) { toast(e.message, false); }
}
async function schToggle(id) {
  const x = state.schedules?.find((s) => s.id === id); if (!x) return;
  try {
    const s = await api(`/api/schedules/${id}`, { method: 'PATCH', body: { enabled: !x.enabled } });
    state.schedules = state.schedules.map((y) => (y.id === id ? s : y)); paintSchedules();
    toast(s.enabled ? `On · next run ${schWhen(s.next_run_at)}` : `Paused · ${s.name}`);
  } catch (e) { toast(e.message, false); }
}
document.addEventListener('click', (e) => {
  const t = e.target.closest('[data-schnew], [data-schedit], [data-schrun], [data-schdel], [data-schtoggle], [data-schsave], [data-schmode], [data-schkind], [data-schday], [data-schperm], [data-schmissed], [data-schnotify]');
  if (!t) return;
  e.preventDefault();
  const d = t.dataset;
  if ('schnew' in d) { schFlow = null; sheetSchedule(); return; }
  if (d.schedit) { sheetSchedule(d.schedit); return; }
  if (d.schrun) { t.disabled = true; schRun(d.schrun).finally(() => { t.disabled = false; }); return; }
  if (d.schdel) { schDelete(d.schdel); return; }
  if (d.schtoggle) { schToggle(d.schtoggle); return; }
  if (d.schsave) { schSave(d.schsave === 'run'); return; }
  if (!schFlow) return;
  schRead();
  if (d.schmode) schFlow.mode = d.schmode;
  if (d.schkind) schFlow.kind = d.schkind;
  if (d.schday) { const n = Number(d.schday); schFlow.days = schFlow.days.includes(n) ? schFlow.days.filter((x) => x !== n) : [...schFlow.days, n]; }
  if (d.schperm) schFlow.perm = d.schperm;
  if (d.schmissed) schFlow.missed = d.schmissed;
  if (d.schnotify) schFlow.notify = d.schnotify;
  sheetSchedule(schFlow.id);
});
document.addEventListener('change', (e) => {
  if (!schFlow) return;
  if (e.target.id === 'sch-acct') { schRead(); schFlow.account = e.target.value; schFlow.model = null; sheetSchedule(schFlow.id); }
  if (e.target.id === 'sch-project') { schRead(); sheetSchedule(schFlow.id); }
});
document.addEventListener('input', (e) => {
  if (!schFlow) return;
  if (e.target.id === 'sch-cwd') schFlow.cwdTouched = true;
  if (['sch-time', 'sch-every', 'sch-cron'].includes(e.target.id)) { schRead(); schPreview(); }
});

// ---------- Compare: same question to several models (2–4 accounts/models) ----------
// Each model is a normal session tied to a group (compare_id). In lists the group is one card (the most urgent member represents it; pending approval comes first),
// the card opens the compare screen: columns use the same frame as a Grid pane (message box hidden), shared message box at the bottom.
// Read-only in Code mode (plan / read-only): models writing in the same folder would overwrite each other. "Continue with this" archives the others (with Undo).
state.compareId = null; state.cmp = null; state.cmpTab = 0; state.cmpBack = null;
const CMP_MAX = 4;
if (EMBED && new URLSearchParams(location.search).has('cmp')) document.documentElement.classList.add('cmp-pane'); // the pane has no box of its own

let cmpCache = { src: null, groups: new Map(), rep: new Map() };
/** Open groups (at least 2 unarchived members) and the member shown on each group's card */
function cmpMaps() {
  const ss = state.data?.sessions || [];
  if (cmpCache.src !== ss) {
    const groups = new Map(), rep = new Map();
    for (const x of ss) if (x.compare_id && !x.archived) { if (!groups.has(x.compare_id)) groups.set(x.compare_id, []); groups.get(x.compare_id).push(x); }
    for (const [k, l] of groups) {
      if (l.length < 2) { groups.delete(k); continue; }
      l.sort((a, b) => a.created_at - b.created_at);
      rep.set(k, [...l].sort((a, b) => WR_RANK[wrState(a)] - WR_RANK[wrState(b)] || b.updated_at - a.updated_at)[0].id);
    }
    cmpCache = { src: ss, groups, rep };
  }
  return cmpCache;
}
/** Other group members are hidden in lists (isCurrent) */
function cmpHidden(s) {
  if (!s?.compare_id || s.archived) return false;
  const { rep } = cmpMaps();
  return rep.has(s.compare_id) && rep.get(s.compare_id) !== s.id;
}
const cmpOpen = (s) => !!s?.compare_id && !s.archived && cmpMaps().groups.has(s.compare_id);
const cmpAttr = (s) => (cmpOpen(s) ? ` data-compare="${esc(s.compare_id)}"` : '');
function cmpTag(s) {
  if (!cmpOpen(s)) return '';
  const n = cmpMaps().groups.get(s.compare_id).length;
  return `<span class="r-ver r-cmp" title="The same question asked to ${n} models. Open to compare the answers.">${icon('panes', 'sm')}Compare · ${n}</span>`;
}
/** Bottom line of the War Room card: the group's models */
function cmpMeta(s) {
  if (!cmpOpen(s)) return '';
  return cmpMaps().groups.get(s.compare_id).map((x) => `<span class="cmp-mm">${provMark(x.provider)}<span>${esc(x.model ? modelName(x.account_id, x.model) : PROVIDERS[x.provider]?.name || '')}</span></span>`).join('');
}
function openCompare(gid) {
  if (state.route !== 'compare') state.cmpBack = state.route;
  if (state.cmp?.id !== gid) { state.cmp = null; state.cmpTab = 0; }
  go('compare', { compare: gid });
}
// A group card/row opens the comparison (before the card's own click: window, capture phase). Approve and edit buttons on the card do their own thing.
window.addEventListener('click', (e) => {
  const el = e.target.closest?.('[data-compare]');
  if (!el || e.metaKey || e.ctrlKey || e.shiftKey || e.button) return;
  if (e.target.closest('[data-wrask], [data-wrpop], [data-wrmove], .card-acts, select, input, label')) return;
  e.preventDefault(); e.stopImmediatePropagation(); e.stopPropagation();
  openCompare(el.dataset.compare);
}, true);

// --- New session window: Compare switch and model choices (draft.cmp = [{ account, model }]) ---
function cmpSwitch(accounts) {
  if (!accounts.length) return '';
  return `<button type="button" class="cmp-switch ${draft.compare ? 'on' : ''}" data-cmpswitch aria-pressed="${!!draft.compare}" title="Ask 2–4 models the same thing and compare the answers side by side"><span class="cmp-sw" aria-hidden="true"></span>Compare</button>`;
}
/** On open: the selected account + an account from another provider (else another model of the same account) */
function cmpDefaults(accounts) {
  const first = acct(draft.accts[0]) || accounts[0];
  if (!first) return [];
  const picks = [{ account: first.id, model: draft.models[first.provider] || '' }];
  const other = accounts.find((a) => a.provider !== first.provider) || accounts.find((a) => a.id !== first.id);
  if (other) picks.push({ account: other.id, model: '' });
  else {
    const alt = (state.models?.[first.id]?.list || []).find((x) => x.value !== 'default' && x.value !== picks[0].model);
    if (alt) picks.push({ account: first.id, model: alt.value });
  }
  return picks;
}
function cmpWho(accounts) {
  draft.cmp = (draft.cmp || []).filter((p) => accounts.some((a) => a.id === p.account));
  const chips = draft.cmp.map((p, i) => {
    const a = acct(p.account), name = `${PROVIDERS[a.provider].name}${a.auth === 'api' ? ' API' : ''}`;
    return `<span class="cmp-chip" title="${esc(a.label)}">${provMark(a.provider)}<b>${esc(name)}</b><label class="tool-pill cmp-model" title="Model"><span class="pill-text"></span><select data-cmpmodel="${i}" aria-label="Model for ${esc(name)}">${modelOptions(state.models?.[a.id], p.model)}</select></label><button type="button" class="cmp-x" data-cmpdel="${i}" aria-label="Remove ${esc(name)}" title="Remove">${icon('x', 'sm')}</button></span>`;
  }).join('');
  const add = draft.cmp.length < CMP_MAX ? `<div class="ns-acct cmp-add"><button type="button" class="btn sm ghost" data-cmpaddbtn aria-haspopup="listbox" aria-expanded="false">${icon('plus', 'sm')}Add model</button>
    <div class="ns-menu" role="listbox" aria-label="Add a model" hidden>${accounts.map((a) => `<button type="button" class="ns-mi" role="option" data-cmpadd="${a.id}">${provMark(a.provider)}<span class="ns-mn"><b>${esc(PROVIDERS[a.provider].name)}${a.auth === 'api' ? ' API' : ''}</b><small>${esc(nsAcctSub(a) || PROVIDERS[a.provider].agent)}</small></span></button>`).join('')}</div></div>` : '';
  return `<div class="cmp-chips">${chips}${add}</div>`;
}
const cmpPermNote = () => (draft.compare && draft.mode === 'agent' ? `<p class="cmp-note">${icon('shield', 'sm')}<span>Code compare runs <b>read-only</b> (plan mode): models writing in one folder would overwrite each other’s changes.</span></p>` : '');
function cmpSummary() {
  const n = (draft.cmp || []).length;
  if (draft.mode !== 'agent') return `${n} models · Chat`;
  const c = (draft.cwd || '').trim().replace(/\/+$/, '');
  return `${n} models · read-only${c ? ` in <b>${esc(c === '~' ? 'Home (~)' : base(c))}</b>` : ''}`;
}
async function cmpStartNew() {
  const err = $('#new-error'); err.hidden = true;
  const fail = (m) => { err.textContent = m; err.hidden = false; };
  const picks = (draft.cmp || []).map((p) => ({ account_id: p.account, model: p.model || null }));
  if (picks.length < 2) return fail('Pick at least 2 models to compare.');
  if (new Set(picks.map((p) => `${p.account_id}|${p.model || ''}`)).size !== picks.length) return fail('The same model is picked twice.');
  if (!draft.text.trim() && !uploads.get('new')?.length) return fail('Write what should be done.');
  $('#new-go').disabled = true;
  try {
    const attachments = await readyUploads('new');
    const r = await api('/api/compare', { method: 'POST', body: { picks, mode: draft.mode, cwd: draft.cwd, text: draft.text, title: draft.title.trim() || null, attachments, project_id: draft.project || null } });
    closeSheet();
    draft.text = ''; draft.title = ''; draft.skill = ''; draft.skillCall = ''; store.del('aio-new-text'); clearUploads('new');
    await refresh();
    askNotify();
    if (r.failed) toast(`${r.failed} of the models could not start`, false);
    openCompare(r.id);
  } catch (e) { fail(e.message); $('#new-go').disabled = false; }
}
document.addEventListener('click', async (e) => {
  const t = e.target.closest('[data-cmpswitch], [data-cmpdel], [data-cmpadd], [data-cmpaddbtn]');
  if (!t || !t.closest('#sheet-root')) return;
  e.preventDefault();
  const accounts = (state.data?.accounts || []).filter((a) => a.enabled);
  if (t.hasAttribute('data-cmpaddbtn')) { const m = t.parentElement.querySelector('.ns-menu'); m.hidden = !m.hidden; t.setAttribute('aria-expanded', !m.hidden); return; }
  saveDraft();
  if (t.hasAttribute('data-cmpswitch')) {
    draft.compare = !draft.compare;
    if (draft.compare && !(draft.cmp || []).length) { await Promise.all(accounts.map((a) => getModels(a.id))); draft.cmp = cmpDefaults(accounts); }
  } else if (t.dataset.cmpdel != null) draft.cmp.splice(Number(t.dataset.cmpdel), 1);
  else if (t.dataset.cmpadd && draft.cmp.length < CMP_MAX) {
    await getModels(t.dataset.cmpadd);
    // Same account a second time: with its first model not yet chosen
    const used = new Set(draft.cmp.filter((p) => p.account === t.dataset.cmpadd).map((p) => p.model || ''));
    const free = used.has('') ? (state.models?.[t.dataset.cmpadd]?.list || []).find((x) => x.value !== 'default' && !used.has(x.value))?.value || '' : '';
    draft.cmp.push({ account: t.dataset.cmpadd, model: free });
  }
  sheetNew();
});
document.addEventListener('change', (e) => {
  const i = e.target.dataset?.cmpmodel;
  if (i == null || !draft.cmp?.[i]) return;
  draft.cmp[i].model = e.target.value;
  syncPills(e.target.closest('.cmp-chip'));
});

// --- Compare screen (#compare-<id>) ---
function cmpMembers() {
  if (state.cmp?.id === state.compareId && state.cmp.sessions) return state.cmp.sessions.filter((s) => !s.archived);
  return (state.data?.sessions || []).filter((s) => s.compare_id === state.compareId && !s.archived).sort((a, b) => a.created_at - b.created_at);
}
const cmpFrameIds = () => cmpMembers().map((s) => s.id);
/** Member's current state: live status from the board (30 s and event-driven refresh), duration from the compare endpoint */
function cmpSess(id) {
  const m = state.cmp?.sessions?.find((x) => x.id === id);
  const d = (state.data?.sessions || []).find((x) => x.id === id);
  return d ? { ...m, ...d, turn_ms: m?.turn_ms } : m;
}
function loadCompare() {
  const gid = state.compareId; if (!gid) return;
  api(`/api/compare/${gid}`).then((r) => {
    if (state.compareId !== gid || state.route !== 'compare') return;
    const before = state.cmp?.id === gid ? cmpFrameIds().join() : null;
    state.cmp = { id: gid, ...r };
    if (before !== cmpFrameIds().join() || !$('#cmp-cols')) render(); else paintCompare();
  }).catch((e) => { if (e.status === 404 && state.compareId === gid) { state.cmp = { id: gid, missing: true, sessions: [] }; render(); } });
}
const afterCompare = () => { if (state.cmp?.id !== state.compareId) loadCompare(); else { paintCompare(); loadCompare(); } };
const cmpDur = (ms) => (ms == null ? '' : ms < 60000 ? `${Math.max(1, Math.round(ms / 1000))} s` : `${Math.floor(ms / 60000)} m ${String(Math.round((ms % 60000) / 1000)).padStart(2, '0')} s`);
function cmpColHead(s) {
  const a = acct(s.account_id), st = wrState(s);
  const model = s.model ? modelName(s.account_id, s.model) : defaultModelLabel(state.models?.[s.account_id]);
  return `${provMark(s.provider)}<span class="cmp-who"><b>${esc(PROVIDERS[s.provider]?.name || '')}${a?.auth === 'api' ? ' API' : ''}</b><small>${esc(model)}</small></span>
    <span class="wr-st pane-st pane-${st}"><i></i>${WR[st]}</span>${st === 'working' ? '<span class="pane-scan"></span>' : ''}
    <span class="spacer"></span>
    ${st === 'working' || st === 'need' ? `<button class="btn sm stop-btn" type="button" data-cmpstop="${s.id}" title="Stop this model">${icon('stop', 'sm')}Stop</button>` : ''}
    <button class="btn sm icon ghost" type="button" data-cmpfull="${s.id}" aria-label="Open full size" title="Open this answer full size">${icon('maximize', 'sm')}</button>`;
}
function cmpColFoot(s) {
  const a = acct(s.account_id), st = wrState(s);
  const bits = [st === 'working' ? 'writing…' : cmpDur(s.turn_ms), s.tokens ? `${fmtTok(s.tokens)} tokens` : '', a?.auth === 'api' && s.cost_usd ? `$${s.cost_usd.toFixed(s.cost_usd < 0.1 ? 3 : 2)}` : ''].filter(Boolean);
  return `<span class="cmp-stats">${esc(bits.join(' · ') || '—')}</span><span class="spacer"></span><button class="btn sm" type="button" data-cmpchoose="${s.id}" title="Keep this answer and continue with it; the others are archived">${icon('check', 'sm')}Continue with this</button>`;
}
function cmpToOptions(ms, sel) {
  return `<option value="all">All ${ms.length}</option>${ms.map((s) => `<option value="${s.id}" ${sel === s.id ? 'selected' : ''}>${esc(PROVIDERS[s.provider]?.name || '')} · ${esc(s.model ? modelName(s.account_id, s.model) : 'Default')}</option>`).join('')}`;
}
function viewCompare() {
  const back = `<button class="btn sm icon ghost" type="button" data-cmpback aria-label="Back" title="Back">${icon('back', 'sm')}</button>`;
  const shell = (title, body) => `<div class="grid-page wr navy wr-gridpage cmp-page"><div class="grid-head wr-head">${back}<div class="wr-brand"><span class="wr-mark">${icon('panes')}</span><div><h1>${title}</h1></div></div></div>${body}</div>`;
  if (state.cmp?.missing) return shell('Compare', '<div class="cmp-empty">This comparison no longer exists.</div>');
  const ms = cmpMembers().map((s) => cmpSess(s.id) || s);
  const g = state.cmp?.id === state.compareId ? state.cmp.group : null;
  if (!ms.length) {
    if (g?.chosen) return shell('Compare', `<div class="cmp-empty">You continued with one of the answers.<button class="btn sm" type="button" data-cmpfull="${g.chosen}">Open it</button></div>`);
    return shell('Compare', `<div class="cmp-empty">${state.cmp ? 'All answers are archived. Find them in Workspace → Archived.' : 'Loading…'}</div>`);
  }
  state.cmpTab = Math.min(state.cmpTab, ms.length - 1);
  return `<div class="grid-page wr navy wr-gridpage cmp-page">
    <div class="grid-head wr-head">${back}
      <div class="wr-brand"><span class="wr-mark">${icon('panes')}</span><div><h1 id="cmp-title" title="${esc(g?.title || ms[0].title)}">Compare · ${esc(g?.title || ms[0].title)}</h1><small id="cmp-sub">${cmpSub(ms)}</small></div></div>
      <span class="spacer"></span>
      <button class="btn sm ghost" type="button" data-cmparchive title="Archive all answers" aria-label="Archive all">${icon('archive', 'sm')}<span class="hide-mobile">Archive all</span></button>
    </div>
    <div class="seg cmp-tabs" id="cmp-tabs" role="tablist">${ms.map((s, i) => `<button type="button" role="tab" class="${i === state.cmpTab ? 'on' : ''}" data-cmptab="${i}" aria-selected="${i === state.cmpTab}">${provMark(s.provider)}<span>${esc(s.model ? modelName(s.account_id, s.model) : PROVIDERS[s.provider]?.name || '')}</span></button>`).join('')}</div>
    <div class="cmp-cols" id="cmp-cols" style="--n:${ms.length}">${ms.map((s, i) => `<section class="pane cmp-col ${i === state.cmpTab ? 'on' : ''}" data-cmpcol="${s.id}">
      <div class="pane-bar cmp-colh" id="cmp-h-${s.id}">${cmpColHead(s)}</div>
      <iframe class="pane-frame cmp-frame" data-sid="${s.id}" src="/?pane=1&cmp=1#session-${s.id}" title="${esc(PROVIDERS[s.provider]?.name || '')} answer"></iframe>
      <div class="cmp-colf" id="cmp-f-${s.id}">${cmpColFoot(s)}</div>
    </section>`).join('')}</div>
    <form class="cmp-comp" id="cmp-form">
      <textarea id="cmp-text" rows="1" placeholder="Follow-up…" aria-label="Follow-up message"></textarea>
      <div class="cmp-row">
        <label class="tool-pill" title="Who gets the message">${icon('send', 'sm')}<span class="pill-text"></span><select id="cmp-to" aria-label="Send to">${cmpToOptions(ms, state.cmpTo)}</select></label>
        <span class="spacer"></span><span class="ns-kb hide-mobile"><kbd>⌘</kbd><kbd>↵</kbd></span>
        <button class="btn primary sm" type="submit" id="cmp-send">${icon('send', 'sm')}${!state.cmpTo || state.cmpTo === 'all' ? 'Send to all' : 'Send'}</button>
      </div>
    </form>
  </div>`;
}
function cmpSub(ms) {
  const first = Math.min(...ms.map((s) => s.created_at));
  return `${ms.length} models · ${ms[0].mode === 'agent' ? 'Read-only code' : 'Chat'} · started ${ago(first)}`;
}
/** Only headers and subtitles (frames are not reloaded) */
function paintCompare() {
  if (state.route !== 'compare' || !$('#cmp-cols')) return;
  const ms = cmpMembers().map((s) => cmpSess(s.id) || s);
  for (const s of ms) {
    const h = $(`#cmp-h-${s.id}`); if (h) h.innerHTML = cmpColHead(s);
    const f = $(`#cmp-f-${s.id}`); if (f) f.innerHTML = cmpColFoot(s);
    const col = h?.closest('.cmp-col'); if (col) col.classList.toggle('is-need', wrState(s) === 'need');
  }
  const sub = $('#cmp-sub'); if (sub && ms.length) sub.textContent = cmpSub(ms);
  syncPills($('.cmp-page'));
}
async function cmpSend() {
  const t = $('#cmp-text'), b = $('#cmp-send');
  const text = t.value.trim(); if (!text || b.disabled) return;
  const to = $('#cmp-to').value, ms = cmpMembers();
  b.disabled = true;
  try {
    await api(`/api/compare/${state.compareId}/messages`, { method: 'POST', body: { text, to } });
    t.value = ''; fitCmpText();
    const one = ms.find((s) => s.id === to);
    toast(one ? `Sent to ${PROVIDERS[one.provider]?.name}` : `Sent to ${ms.length} models`);
    refreshSoon();
  } catch (e) { toast(e.message, false); }
  b.disabled = false;
}
function fitCmpText() { const t = $('#cmp-text'); if (!t) return; t.style.height = 'auto'; t.style.height = `${Math.min(t.scrollHeight, innerHeight * 0.3)}px`; }
async function cmpChoose(id) {
  const gid = state.compareId, s = cmpSess(id);
  try {
    const r = await api(`/api/compare/${gid}/choose`, { method: 'POST', body: { id } });
    await refresh();
    go('session', { session: id });
    toast(`Continuing with ${PROVIDERS[s?.provider]?.name || 'this answer'}. The other answers are archived.`, true, { label: 'Undo', fn: async () => {
      try { await api(`/api/compare/${gid}/unchoose`, { method: 'POST', body: { archived: r.archived } }); await refresh(); openCompare(gid); } catch (er) { toast(er.message, false); }
    } });
  } catch (e) { toast(e.message, false); }
}
async function cmpArchiveAll() {
  const gid = state.compareId;
  try {
    const r = await api(`/api/compare/${gid}/archive`, { method: 'POST', body: { on: true } });
    await refresh();
    go(state.cmpBack && state.cmpBack !== 'compare' && state.cmpBack !== 'session' ? state.cmpBack : 'warroom');
    toast(ARCHIVED_MSG, true, { label: 'Undo', fn: async () => {
      try { await api(`/api/compare/${gid}/archive`, { method: 'POST', body: { on: false, ids: r.ids } }); await refresh(); openCompare(gid); } catch (er) { toast(er.message, false); }
    } });
  } catch (e) { toast(e.message, false); }
}
document.addEventListener('click', async (e) => {
  if (state.route !== 'compare') return;
  const t = e.target.closest('[data-cmpback], [data-cmparchive], [data-cmptab], [data-cmpstop], [data-cmpfull], [data-cmpchoose]');
  if (!t) return;
  e.preventDefault();
  const d = t.dataset;
  if ('cmpback' in d) { go(state.cmpBack && !['compare', 'session'].includes(state.cmpBack) ? state.cmpBack : 'warroom'); return; }
  if ('cmparchive' in d) { cmpArchiveAll(); return; }
  if (d.cmptab != null) {
    state.cmpTab = Number(d.cmptab);
    document.querySelectorAll('.cmp-col').forEach((c, i) => c.classList.toggle('on', i === state.cmpTab));
    document.querySelectorAll('#cmp-tabs [data-cmptab]').forEach((b, i) => { b.classList.toggle('on', i === state.cmpTab); b.setAttribute('aria-selected', i === state.cmpTab); });
    return;
  }
  if (d.cmpstop) { t.disabled = true; try { await api(`/api/sessions/${d.cmpstop}/interrupt`, { method: 'POST' }); toast('Stopping…'); } catch (er) { toast(er.message, false); } return; }
  if (d.cmpfull) { go('session', { session: d.cmpfull }); return; }
  if (d.cmpchoose) { t.disabled = true; await cmpChoose(d.cmpchoose); }
});
document.addEventListener('submit', (e) => { if (e.target.id === 'cmp-form') { e.preventDefault(); cmpSend(); } });
document.addEventListener('keydown', (e) => {
  if (e.target.id !== 'cmp-text' || e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
  // ⌘↵ everywhere; plain Enter sends on mouse devices (new line on phones)
  if (e.metaKey || e.ctrlKey || matchMedia('(pointer: fine)').matches) { e.preventDefault(); cmpSend(); }
});
document.addEventListener('input', (e) => { if (e.target.id === 'cmp-text') fitCmpText(); });
document.addEventListener('change', (e) => {
  if (e.target.id !== 'cmp-to') return;
  state.cmpTo = e.target.value;
  syncPills(e.target.closest('.cmp-row'));
  const b = $('#cmp-send'); if (b) b.innerHTML = `${icon('send', 'sm')}${state.cmpTo === 'all' ? 'Send to all' : 'Send'}`;
});

// ---------- Tooltips on icon buttons: shown immediately on hover (the browser's title was slow and small) ----------
// icon buttons with a title (and data-tip); the title is removed while shown (no double tooltip) and restored afterwards. Not on touch.
const TIP_SEL = '.btn.icon[title], .wr-mv[title], .wr-hb[title], .wr-vseg button[title], .wr-row-st[title], .wr-groupbtn[title], [data-tip]';
let tipEl = null, tipFor = null;
function tipHide() {
  if (tipFor && tipFor.dataset.tipTitle != null) { tipFor.setAttribute('title', tipFor.dataset.tipTitle); delete tipFor.dataset.tipTitle; }
  tipFor = null; tipEl?.remove(); tipEl = null;
}
document.addEventListener('mouseover', (e) => {
  const t = e.target.closest?.(TIP_SEL);
  if (t === tipFor && t?.isConnected) return;
  tipHide();
  if (!t || matchMedia('(hover: none)').matches) return;
  const text = t.dataset.tip || t.getAttribute('title');
  if (!text) return;
  tipFor = t;
  if (t.hasAttribute('title')) { t.dataset.tipTitle = t.getAttribute('title'); t.removeAttribute('title'); }
  tipEl = document.createElement('div'); tipEl.className = 'aio-tip'; tipEl.setAttribute('role', 'tooltip'); tipEl.textContent = text;
  document.body.append(tipEl);
  const r = t.getBoundingClientRect(), w = tipEl.offsetWidth, h = tipEl.offsetHeight;
  const x = Math.max(6, Math.min(r.left + r.width / 2 - w / 2, innerWidth - w - 6));
  const y = r.bottom + 8 + h > innerHeight - 6 ? r.top - h - 8 : r.bottom + 8;
  tipEl.style.left = `${x}px`; tipEl.style.top = `${y}px`;
});
document.addEventListener('mouseout', (e) => { if (tipFor && !tipFor.contains(e.relatedTarget)) tipHide(); });
document.addEventListener('mousedown', tipHide, true);
window.addEventListener('scroll', tipHide, true);
window.addEventListener('blur', tipHide);

// ---------- Preview / Changes panel width: drag the panel's left edge (per device `aio-side-w`), double-click resets ----------
{ const w = Number(store.get('aio-side-w')); if (w > 0) document.documentElement.style.setProperty('--side-w', `${w}px`); }
const sideEdge = (e) => {
  if (EMBED || matchMedia('(max-width: 860px)').matches) return null;
  const p = e.target.closest?.('.session.show-pg .pg, .session.show-chg .chg, .pj-artwrap .pj-artpv');
  if (!p || e.target !== p) return null; // the strip on the edge (::before) passes the event to the panel itself
  return e.clientX - p.getBoundingClientRect().left < 6 ? p : null;
};
document.addEventListener('pointerdown', (e) => {
  const p = sideEdge(e); if (!p || e.button) return;
  e.preventDefault();
  const root = document.documentElement, se = p.closest('.session, .pj-artwrap');
  root.classList.add('side-dragging');
  let w = 0;
  const move = (ev) => {
    const r = se.getBoundingClientRect(), fixed = getComputedStyle(p).position === 'fixed';
    const right = fixed ? innerWidth : r.right, max = fixed ? innerWidth - 40 : r.width - 560; // the chat keeps at least 560px (so the message box fits on one line; same limit in CSS)
    w = Math.round(Math.max(320, Math.min(max, right - ev.clientX)));
    root.style.setProperty('--side-w', `${w}px`);
  };
  const up = () => { root.classList.remove('side-dragging'); removeEventListener('pointermove', move); removeEventListener('pointerup', up); if (w) store.set('aio-side-w', String(w)); };
  addEventListener('pointermove', move); addEventListener('pointerup', up);
});
document.addEventListener('dblclick', (e) => { if (!sideEdge(e)) return; document.documentElement.style.removeProperty('--side-w'); store.set('aio-side-w', ''); });

// ---------- Sessions list width (right side of the session page): drag its left edge (per device `aio-rail-w`), double-click resets to default (250px) ----------
{ const w = Number(store.get('aio-rail-w')); if (w > 0) document.documentElement.style.setProperty('--rail-w', `${w}px`); }
const RAIL_MIN = 200, RAIL_MAX = 560;
const railEdge = (e) => {
  if (EMBED || !matchMedia('(min-width: 1181px)').matches) return null;
  const r = e.target.closest?.('.session:not(.show-ctx):not(.show-pg):not(.show-chg):not(.rail-off) > .rail');
  return r && e.clientX - r.getBoundingClientRect().left < 6 ? r : null;
};
let railHot = null;
document.addEventListener('pointermove', (e) => {
  if (document.documentElement.classList.contains('side-dragging')) return;
  const r = railEdge(e);
  if (r === railHot) return;
  railHot?.classList.remove('rail-edge'); railHot = r; r?.classList.add('rail-edge');
}, { passive: true });
document.addEventListener('pointerdown', (e) => {
  const r = railEdge(e); if (!r || e.button) return;
  e.preventDefault();
  const root = document.documentElement, se = r.closest('.session');
  root.classList.add('side-dragging');
  let w = 0;
  const move = (ev) => {
    const b = se.getBoundingClientRect();
    w = Math.round(Math.max(RAIL_MIN, Math.min(RAIL_MAX, b.width - 560, b.right - ev.clientX))); // the chat keeps at least 560px (same limit in CSS)
    root.style.setProperty('--rail-w', `${w}px`);
  };
  const up = () => { root.classList.remove('side-dragging'); removeEventListener('pointermove', move); removeEventListener('pointerup', up); if (w) store.set('aio-rail-w', String(w)); };
  addEventListener('pointermove', move); addEventListener('pointerup', up);
});
document.addEventListener('dblclick', (e) => { if (!railEdge(e)) return; document.documentElement.style.removeProperty('--rail-w'); store.set('aio-rail-w', ''); });

// ---------- Project card and project page: click, inline rename ----------
document.addEventListener('click', (e) => {
  const r = e.target.closest?.('[data-pjren]');
  if (r) { e.preventDefault(); e.stopPropagation(); pjRename(r.dataset.pjren); return; }
  const c = e.target.closest?.('.pj-card[data-pjcard]');
  if (!c || e.target.closest('.pj-acts, input, button')) return;
  go('project', { project: c.dataset.pjcard, war: state.war });
});
document.addEventListener('keydown', (e) => { if ((e.key === 'Enter' || e.key === ' ') && e.target.matches?.('.pj-card[data-pjcard]')) { e.preventDefault(); go('project', { project: e.target.dataset.pjcard }); } });
/** Rename in place (on the card or in the project page header): Enter / click outside saves (renameProject), Esc cancels */
function pjRename(pid) {
  const p = project(pid); if (!p) return;
  const el = document.querySelector(`.pj-card[data-pjcard="${pid}"] .pj-name, .wr-projpage .pj-name[data-pjren="${pid}"]`);
  if (!el || el.querySelector('input')) return;
  const card = el.closest('.pj-card'); if (card) card.draggable = false;
  el.innerHTML = `<input class="input pj-ren" value="${esc(p.name)}" maxlength="60" aria-label="Project name" data-rename="${pid}">`;
  const inp = el.querySelector('input'); inp.focus(); inp.select();
  inp.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && !ev.isComposing) { ev.preventDefault(); inp.blur(); }
    if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); inp.value = p.name; inp.blur(); }
  });
  inp.addEventListener('click', (ev) => ev.stopPropagation());
}

document.addEventListener('click', (e) => { const b = e.target.closest?.('[data-pjsesview]'); if (!b) return; state.pjSesView = b.dataset.pjsesview; store.set('aio-pj-ses-view', state.pjSesView); render(); });

// ---------- Workspace (#war-projects, #war-all, #war-archived; formerly War Room) ----------
// No left channel column and no Live; tabs in the header:
// Projects (default) · Sessions (pending ones in the Needs you box at the top) · Archived. Project page is full width, back button goes to Projects.
function warShell(inner) {
  return `<div class="war-shell"><div class="war-main">${inner}</div></div>`;
}
/** Left side of the Workspace header (same on the Projects and Sessions tabs): name and short summary */
function wsBrand() {
  const all = wrSessions(), np = wrProjectKeys().filter((k) => k !== '__none').length;
  const need = all.filter((s) => ['need', 'error'].includes(wrState(s))).length;
  return `<div class="wr-brand"><span class="wr-mark">${icon('panes')}</span><div><h1>Workspace</h1><small id="wr-sum">${all.length} ${all.length === 1 ? 'session' : 'sessions'} · ${np} ${np === 1 ? 'project' : 'projects'}${need ? ` · ${need} need${need === 1 ? 's' : ''} you` : ''}</small></div></div>`;
}
/** Workspace tabs: inside the header, above the toolbar row */
function wsTabs() {
  const sel = state.route === 'projects' ? 'projects' : state.wrProj === 'archived' ? 'archived' : 'all';
  const all = wrSessions(), np = wrProjectKeys().filter((k) => k !== '__none').length;
  const need = all.filter((s) => ['need', 'error'].includes(wrState(s))).length;
  const nArch = (state.data?.sessions || []).filter((s) => s.archived).length + (state.data?.archivedProjects || []).length;
  const tab = (k, label, extra) => `<button type="button" role="tab" class="${sel === k ? 'on' : ''}" aria-selected="${sel === k}" data-war="${k}">${label}${extra}</button>`;
  return `<nav class="pj-tabs ws-tabs" role="tablist" aria-label="Workspace">${tab('projects', 'Projects', np ? `<em>${np}</em>` : '')}${tab('all', 'Sessions', `<em>${all.length}</em>${need ? `<span class="needs-badge" title="${need} need you">${need}</span>` : ''}`)}${tab('archived', 'Archived', nArch ? `<em>${nArch}</em>` : '')}</nav>`;
}
document.addEventListener('click', (e) => {
  const b = e.target.closest?.('[data-war]'); if (!b) return;
  const k = b.dataset.war;
  if (k === 'archived') { state.wrProj = 'archived'; go('warroom', { war: true }); }
  else if (k === 'projects') go('war-projects');
  else if (k === 'all') go('war-all');
  else go('project', { project: k, war: true });
  $('#view').scrollTop = 0;
});

document.addEventListener('click', (e) => { if (!e.target.closest?.('[data-askhow]')) return; askFlow.how = !askFlow.how; sheetAsk(); });

document.addEventListener('click', (e) => { if (!e.target.closest?.('[data-artpvclose]')) return; state.pjArtPv = null; const el = $('#wr-pj-side'); if (el) el.innerHTML = wrProjSide(state.projectId); });

// Artifact preview full screen: the panel in the window (Artifacts page) and in the project tab; same button or Esc to go back
function artFull(on) {
  const el = document.querySelector('.sheet:has(.art-pv), .pj-artpv'); if (!el) return;
  const full = on ?? !el.classList.contains('art-full');
  el.classList.toggle('art-full', full);
  document.documentElement.classList.toggle('art-fullscreen', full);
  el.querySelectorAll('[data-artfull]').forEach((b) => { b.innerHTML = `${icon(full ? 'minimize' : 'maximize', 'sm')}${b.classList.contains('icon') ? '' : `<span>${full ? 'Exit full screen' : 'Full screen'}</span>`}`; if (b.dataset.tip) b.dataset.tip = full ? 'Exit full screen (Esc)' : 'Full screen (Esc to leave)'; });
}
document.addEventListener('click', (e) => { if (e.target.closest?.('[data-artfull]')) artFull(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && document.documentElement.classList.contains('art-fullscreen')) { e.preventDefault(); e.stopImmediatePropagation(); artFull(false); } }, true);
