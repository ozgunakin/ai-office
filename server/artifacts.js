// Artifacts: pages produced by sessions, from the logs without calling a model.
// claude.ai artifacts: Claude Code's Artifact tool. Its input (file, title, description, url of an existing artifact) and its result
// ("Published <file> at https://claude.ai/artifact/<id>") are matched. Source: events of AI Office sessions (always) and
// Shared memory's conversation copy (Terminal / VS Code / Desktop sessions; if a copy exists). Only published ones count; other
// artifact links in the text (type templates, examples) don't count.
// Local pages: HTML versions saved by Preview (page_versions). If the same file was also published on claude.ai, it's a single card.
// claude.ai chats: `artifacts` calls in an imported export (collectChatArtifacts); not updated automatically.
const URL_RE = /https:\/\/claude\.ai\/artifact\/([A-Za-z0-9]{10,40})/;
const PUBLISHED = /Published\s+(\S+)\s+at\s+(https:\/\/claude\.ai\/artifact\/[A-Za-z0-9]{10,40})/;
const base = (p) => String(p || '').split(/[\\/]/).pop();

/** Artifact tool input; otherwise null. `text` is "Artifact\n{json}" in the archive, plain JSON in events. */
export function artifactInput(name, input) {
  if (name !== 'Artifact') return null;
  let o = input;
  if (typeof o === 'string') { try { o = JSON.parse(o); } catch { return null; } }
  if (!o || typeof o !== 'object') return null;
  const action = o.action || 'create';
  if (!['create', 'publish'].includes(action)) return null; // quickstart, read, list, status: don't produce anything
  const url = typeof o.url === 'string' && URL_RE.test(o.url) ? o.url.match(URL_RE)[0] : null;
  const file = typeof o.file_path === 'string' ? o.file_path : Array.isArray(o.file_paths) && o.file_paths.length === 1 ? o.file_paths[0] : null;
  if (o.asset) return url ? { url, file: null, title: null, description: null, asset: true } : null; // asset upload: doesn't replace the artifact but updates it
  return { url, file, title: typeof o.title === 'string' ? o.title : null, description: typeof o.description === 'string' ? o.description : null };
}
/** Published file and url from the result text */
export function publishedFrom(text) {
  const m = String(text || '').match(PUBLISHED);
  return m ? { file: m[1], url: m[2] } : null;
}
/** The HTML's <title> (null if none) */
export function htmlTitle(html) {
  const m = String(html || '').match(/<title[^>]*>([^<]{1,200})<\/title>/i);
  return m ? m[1].replace(/\s+/g, ' ').trim() || null : null;
}

/**
 * claude.ai artifacts from session logs. `streams`: [{ session: { kind, id, office_id, title, tool, project, updated_at }, steps }]
 * steps in order: a tool call { name, input, id?, ts } or its result { text, toolUseId?, ts }. A result matches its own call by id if it has one,
 * otherwise (archive copy) the next unmatched call (even when several tools are called at once, results come back in the same order).
 * Returns: url → record (with the latest publish time).
 */
export function collectClaudeArtifacts(streams) {
  const byUrl = new Map();
  for (const { session, steps } of streams) {
    const queue = [], byId = new Map();
    for (const st of steps) {
      if (st.name) { const c = { art: artifactInput(st.name, st.input), ts: st.ts }; queue.push(c); if (st.id) byId.set(st.id, c); continue; }
      let c = st.toolUseId && byId.get(st.toolUseId);
      if (c) queue.splice(queue.indexOf(c), 1); else c = queue.shift();
      const pending = c?.art; if (!pending) continue;
      const pub = publishedFrom(st.text);
      const url = pub?.url || pending.url;
      if (!url) continue;
      const prev = byUrl.get(url);
      const at = st.ts || c.ts || session.updated_at || 0;
      byUrl.set(url, {
        kind: 'claude', url, id: url.match(URL_RE)[1],
        title: pending.title || prev?.title || null, description: pending.description || prev?.description || null,
        file: pub?.file || pending.file || prev?.file || null,
        at: Math.max(at, prev?.at || 0), first_at: prev ? Math.min(at, prev.first_at) : at,
        versions: (prev?.versions || 0) + (pending.asset ? 0 : 1),
        session: !prev || at >= prev.at ? session : prev.session,
      });
    }
  }
  return byUrl;
}

// Things made in claude.ai chats: the `artifacts` tool in an imported export (conversations.json). Input { id, type, title, command,
// content | old_str + new_str }; create/rewrite replaces the content, update replaces a fragment. The link goes to the chat it was made in.
const CHAT_TYPES = { 'text/html': 'HTML', 'image/svg+xml': 'SVG', 'text/markdown': 'Markdown', 'application/vnd.ant.react': 'React',
  'application/vnd.ant.mermaid': 'Mermaid', 'application/vnd.ant.code': 'Code' };
export const chatTypeLabel = (t) => CHAT_TYPES[t] || 'Artifact';

// In older exports the artifact is in the reply text: <antArtifact identifier="…" type="…" title="…">content</antArtifact>
const ANT_RE = /<antArtifact\b([^>]*)>([\s\S]*?)<\/antArtifact>/g;
const attr = (s, k) => s.match(new RegExp(`\\b${k}="([^"]*)"`))?.[1];
export function antArtifacts(text) {
  const out = [];
  for (const m of String(text || '').matchAll(ANT_RE)) {
    const id = attr(m[1], 'identifier'); if (!id) continue;
    out.push({ id, type: attr(m[1], 'type') || null, title: attr(m[1], 'title') || null, language: attr(m[1], 'language') || null, command: 'create', content: m[2].replace(/^\n/, '') });
  }
  return out;
}

/**
 * Artifacts from imported claude.ai chats. `chats`: [{ session: { id, chat, title, project, updated_at }, steps: [{ name, input, ts } | { text, ts }] }]
 * (`chat` = claude.ai chat id). Returns: [{ kind: 'chat', key, url, title, type, versions, at, first_at, content, session }].
 */
export function collectChatArtifacts(chats) {
  const out = [];
  for (const { session, steps } of chats) {
    const byId = new Map();
    const calls = steps.flatMap((st) => (st.name === 'artifacts' ? [st] : st.text ? antArtifacts(st.text).map((input) => ({ input, ts: st.ts })) : []));
    for (const st of calls) {
      let o = st.input;
      if (typeof o === 'string') { try { o = JSON.parse(o); } catch { continue; } }
      if (!o || typeof o.id !== 'string' || !o.id) continue;
      const prev = byId.get(o.id);
      const cmd = o.command || 'create';
      let content = prev?.content ?? '';
      if (cmd === 'create' || cmd === 'rewrite') { if (typeof o.content !== 'string') continue; content = o.content; }
      else if (cmd === 'update') { if (!prev || typeof o.old_str !== 'string' || typeof o.new_str !== 'string') continue; content = content.replace(o.old_str, () => o.new_str); }
      else continue;
      const at = st.ts || session.updated_at || 0;
      byId.set(o.id, {
        kind: 'chat', key: `${session.id}:${o.id}`, url: session.chat ? `https://claude.ai/chat/${session.chat}` : null,
        title: (typeof o.title === 'string' && o.title.trim()) || prev?.title || 'Artifact', description: null, file: null,
        type: (typeof o.type === 'string' && o.type) || prev?.type || null, language: o.language || prev?.language || null,
        versions: (prev?.versions || 0) + 1, at: Math.max(at, prev?.at || 0), first_at: prev ? Math.min(at, prev.first_at) : at, content, session,
      });
    }
    out.push(...byId.values());
  }
  return out;
}

/**
 * claude.ai artifacts + local pages + those from claude.ai chats in one list (newest first).
 * `pages`: [{ path, session, at, versions, vid, sid, title }]; `chats`: collectChatArtifacts output (content isn't included in the list, `size` is).
 */
export function mergeArtifacts(claude, pages, chats = []) {
  const out = [...claude.values()].map((a) => ({ ...a, title: a.title || (a.file ? base(a.file).replace(/\.html?$/i, '') : 'Artifact') }));
  const byFile = new Map(out.filter((a) => a.file).map((a) => [a.file, a]));
  for (const p of pages) {
    const pub = byFile.get(p.path);
    if (pub) { pub.local = { sid: p.sid, vid: p.vid, path: p.path }; if (!pub.title || pub.title === base(pub.file).replace(/\.html?$/i, '')) pub.title = p.title || pub.title; continue; }
    out.push({ kind: 'page', url: null, title: p.title || base(p.path), description: null, file: p.path, at: p.at, first_at: p.first_at, versions: p.versions, session: p.session, local: { sid: p.sid, vid: p.vid, path: p.path } });
  }
  for (const { content, ...c } of chats) out.push({ ...c, type_label: chatTypeLabel(c.type), size: content.length });
  return out.sort((a, b) => b.at - a.at);
}
