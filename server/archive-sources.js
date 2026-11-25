// Read-only adapters. Never traverse browser caches or account credential files.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';
export const digest = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
export const timestamp = (v, fallback = 0) => typeof v === 'number' ? v : Date.parse(v) || fallback;
const textOf = (v) => typeof v === 'string' ? v : Array.isArray(v) ? v.map((b) => b.text || '').filter(Boolean).join('\n') : '';
export function contentMessages(role, content, ts) {
  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content || [];
  const out = [];
  for (const b of blocks) {
    if (b.type === 'tool_use') out.push({ role: 'tool', text: `${b.name}\n${JSON.stringify(b.input)}`, ts });
    else if (b.type === 'tool_result') out.push({ role: 'result', text: textOf(b.content) || JSON.stringify(b.content ?? ''), ts });
    else if (b.text) out.push({ role, text: b.text, ts });
  }
  return out;
}
export function identifyMessages(messages) {
  const counts = new Map();
  return messages.filter((m) => m.text?.trim()).map((m) => {
    const h = digest(`${m.role}\n${m.text.trim()}`).slice(0, 20);
    const n = (counts.get(h) || 0) + 1; counts.set(h, n);
    return { ...m, content_key: `${h}-${n}`, id: m.native_id ? digest(m.native_id).slice(0,24) : `${h}-${n}` };
  });
}
export function mergeMessages(old, incoming) {
  const out = [...old], byId = new Map(old.map((m) => [m.id,m]));
  const byContent = new Map(old.map((m) => [m.content_key || m.id,m]));
  let at = -1;
  for (const m of incoming) {
    const candidate = byContent.get(m.content_key || m.id);
    const same = byId.get(m.id) || (candidate && (!candidate.native_id || !m.native_id) ? candidate : null);
    if (same) { at = out.findIndex((x) => x.id === same.id); continue; }
    out.splice(++at, 0, m); byId.set(m.id,m); byContent.set(m.content_key || m.id,m);
  }
  return out;
}
export async function* walk(root, accept, depth = 8) {
  let entries;
  try { entries = await fs.promises.readdir(root, { withFileTypes: true }); }
  catch (e) { if (e.code === 'ENOENT') return; throw e; }
  for (const e of entries) {
    const file = path.join(root, e.name);
    if (e.isDirectory() && depth > 0 && !['node_modules', '.git', 'subagents', 'plugins', 'skills-plugin', 'rpm'].includes(e.name)) yield* walk(file, accept, depth - 1);
    else if (e.isFile() && accept(e.name, file)) yield file;
  }
}
export async function readTranscript(file, provider) {
  const out = { sid: '', cwd: '', title: '', created_at: 0, updated_at: 0, messages: [], malformed: 0 };
  const stream = fs.createReadStream(file, { encoding: 'utf8' });
  const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      let d; try { d = JSON.parse(line); } catch { out.malformed++; continue; }
      const ts = timestamp(d.timestamp || d._audit_timestamp);
      if (ts) { out.created_at = out.created_at ? Math.min(out.created_at, ts) : ts; out.updated_at = Math.max(out.updated_at, ts); }
      if (provider === 'openai') {
        const p = d.payload || {};
        if (d.type === 'session_meta') { out.sid = p.id; out.cwd = p.cwd || ''; }
        if (d.type !== 'response_item') continue;
        if (p.type === 'message' && ['user', 'assistant'].includes(p.role)) {
          const text = textOf(p.content);
          if (p.role === 'user' && /^\s*(?:# AGENTS\.md instructions|<(?:environment_context|user_instructions|permissions|developer_instructions)>)/.test(text)) continue;
          if (text) out.messages.push({ role: p.role, text, ts });
        } else if (['function_call', 'custom_tool_call'].includes(p.type)) out.messages.push({ role: 'tool', text: `${p.name}\n${p.arguments || p.input || ''}`, ts });
        else if (['function_call_output', 'custom_tool_call_output'].includes(p.type)) out.messages.push({ role: 'result', text: typeof p.output === 'string' ? p.output : JSON.stringify(p.output || ''), ts });
      } else {
        out.sid ||= d.sessionId || d.session_id || '';
        out.cwd ||= d.cwd || '';
        if (d.type === 'custom-title') out.title = d.customTitle || out.title;
        if (!['user', 'assistant'].includes(d.type) || d.isSidechain || d.parent_tool_use_id || d.isMeta) continue;
        out.messages.push(...contentMessages(d.type, d.message?.content, ts).map((m,i) => ({...m, ...(d.uuid ? {native_id:`${d.uuid}:${i}`} : {})})));
      }
    }
  } finally { lines.close(); stream.destroy(); }
  out.messages = identifyMessages(out.messages);
  out.title ||= out.messages.find((m) => m.role === 'user')?.text.replace(/\s+/g, ' ').slice(0, 140) || 'Untitled conversation';
  return out;
}

// Claude's conversations.json export; imported explicitly, no browser-cookie access.
export function parseClaudeExport(data) {
  const rows = Array.isArray(data) ? data : data?.conversations;
  if (!Array.isArray(rows) || rows.some((r) => !r.uuid || !Array.isArray(r.chat_messages))) throw new Error('Choose the conversations.json file from a Claude data export');
  return rows.map((r) => ({
    sid: r.uuid, title: String(r.name || 'Untitled conversation'), cwd: '',
    created_at: timestamp(r.created_at), updated_at: timestamp(r.updated_at || r.created_at),
    messages: identifyMessages(r.chat_messages.flatMap((m) => contentMessages(m.sender === 'human' ? 'user' : 'assistant', m.content?.length ? m.content : m.text, timestamp(m.created_at)))),
  }));
}
