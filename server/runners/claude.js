// Claude session (Agent SDK): chat = no tools, agent = Claude Code. Works with a subscription or an API key.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { getSessionMessages, listSessions, query } from '@anthropic-ai/claude-agent-sdk';

import { accountsRepo, DATA_DIR, sessionsRepo } from '../db.js';
import { envFor } from '../accounts.js';
import { CLAUDE_PDF_PAGES, prepareAttachments } from '../attachments.js';
import { clip, LiveSession } from '../live.js';

export const CHAT_DIR = path.join(DATA_DIR, 'chat');
fs.mkdirSync(CHAT_DIR, { recursive: true });

export const CLAUDE_MODES = ['default', 'acceptEdits', 'auto', 'plan'];
const CHAT_PROMPT = 'You are Claude, a helpful assistant inside the user\'s AI Office. Answer in the language the user writes in. Use Markdown when it helps.';

/** Simple queue: fed to the SDK as streaming input. */
class InputChannel {
  #items = []; #waiters = []; #closed = false;
  push(item) { const w = this.#waiters.shift(); if (w) w({ value: item, done: false }); else this.#items.push(item); }
  close() { this.#closed = true; for (const w of this.#waiters.splice(0)) w({ value: undefined, done: true }); }
  [Symbol.asyncIterator]() {
    return { next: () => {
      if (this.#items.length) return Promise.resolve({ value: this.#items.shift(), done: false });
      if (this.#closed) return Promise.resolve({ value: undefined, done: true });
      return new Promise((r) => this.#waiters.push(r));
    } };
  }
}

export class ClaudeLive extends LiveSession {
  constructor(session, account, env) {
    super(session, account);
    this.pending = new Map();
    this.input = new InputChannel();
    const chat = session.mode === 'chat';
    // If provider_sid exists there is a session file on Claude's side: resume from where it left off
    const resume = !!session.provider_sid;
    const sid = session.provider_sid || crypto.randomUUID();
    if (!session.provider_sid) sessionsRepo.update(this.id, { provider_sid: sid });
    this.q = query({
      prompt: this.input,
      options: {
        cwd: chat ? CHAT_DIR : session.cwd,
        ...(resume ? { resume: sid } : { sessionId: sid }),
        env,
        ...(session.model ? { model: session.model } : {}),
        permissionMode: chat ? 'default' : (session.permission || 'default'),
        // The Claude Code session opens as in Terminal: AI Office adds no instructions or memory (Claude reads its own files)
        ...(chat ? { tools: [], systemPrompt: CHAT_PROMPT, settingSources: [] } : { systemPrompt: { type: 'preset', preset: 'claude_code' } }),
        canUseTool: (toolName, input, opts) => this.#askPermission(toolName, input, opts),
      },
    });
    this.#pump();
  }

  send(text, attachments = []) {
    const seq = this.userMessage(text, attachments);
    if (!attachments.length && !this.sending) { this.input.push({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null }); return seq; }
    // Attachments are read from disk (PDF page count too): messages go out back to back without reordering
    const turn = async () => {
      const { parts, notes } = await prepareAttachments(attachments, { pdf: 'native', maxPdfPages: CLAUDE_PDF_PAGES });
      for (const n of notes) this.emit({ kind: 'info', text: n });
      // Images and documents before text (Anthropic's recommended order)
      const content = parts.filter((p) => p.type !== 'text').map((p) => (p.type === 'image' ? { type: 'image', source: { type: 'base64', media_type: p.mime, data: p.data } }
        : { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: p.data }, title: p.name }));
      // PDFs sent as text go in a single text block with the message, first: so the history file has a single user message (external.js matching)
      const body = [...parts.filter((p) => p.type === 'text').map((p) => p.text), text].filter(Boolean).join('\n\n');
      if (body) content.push({ type: 'text', text: body });
      if (!this.closed) this.input.push({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null });
    };
    const p = (this.sending || Promise.resolve()).then(turn).catch((e) => { this.emit({ kind: 'error', message: `Could not attach the files: ${e.message}` }); this.setStatus('error'); });
    this.sending = p;
    p.finally(() => { if (this.sending === p) this.sending = null; });
    return seq;
  }

  #askPermission(toolName, input, { signal, title, description, decisionReason }) {
    const reqId = crypto.randomUUID();
    this.setStatus('waiting');
    const ev = this.emit({
      kind: 'permission', reqId, toolName, title, description, reason: decisionReason,
      summary: input?.command || input?.file_path || title || toolName,
      input: clip(input, 6000),
      questions: toolName === 'AskUserQuestion' ? input.questions : undefined,
    }, { persist: false });
    return new Promise((resolve) => {
      const done = (result, label) => {
        if (!this.pending.has(reqId)) return;
        this.pending.delete(reqId);
        this.emit({ kind: 'permission_done', reqId, decision: label, toolName, summary: input?.command || input?.file_path || toolName });
        if (!this.pending.size) this.setStatus('running');
        resolve(result);
      };
      this.pending.set(reqId, { done, toolName, input, ev });
      signal?.addEventListener('abort', () => done({ behavior: 'deny', message: 'Cancelled' }, 'cancelled'));
    });
  }

  pendingPermissions() {
    return [...this.pending.entries()].map(([reqId, p]) => ({ reqId, toolName: p.toolName }));
  }

  /** Non-persistent pending approval events; resent to a reconnecting client. */
  lastPermissionEvents() {
    return [...this.pending.values()].map((p) => p.ev);
  }

  answer(reqId, { allow, always, answers, message }) {
    const p = this.pending.get(reqId);
    if (!p) return false;
    this.lastActivity = Date.now();
    if (!allow) { p.done({ behavior: 'deny', message: message || 'The user denied this' }, 'denied'); return true; }
    const result = { behavior: 'allow', updatedInput: answers && p.toolName === 'AskUserQuestion' ? { ...p.input, answers } : p.input };
    if (always) result.updatedPermissions = [{ type: 'addRules', rules: [{ toolName: p.toolName }], behavior: 'allow', destination: 'session' }];
    p.done(result, always ? 'approved · always in this session' : 'approved');
    return true;
  }

  async interrupt() {
    for (const p of this.pending.values()) p.done({ behavior: 'deny', message: 'Stopped', interrupt: true }, 'stopped');
    try { await this.q.interrupt(); } catch (e) { this.emit({ kind: 'error', message: String(e?.message || e) }); }
  }

  async setPermission(mode) {
    await this.q.setPermissionMode(mode);
    sessionsRepo.update(this.id, { permission: mode });
    this.emit({ kind: 'mode', mode }, { persist: false });
  }

  /** Summarize the conversation to shrink the context (/compact in Claude Code). Not shown in the chat as a "/compact" message. */
  compact() {
    this.lastActivity = Date.now();
    this.emit({ kind: 'info', text: 'Compacting the conversation…' });
    this.setStatus('running');
    this.input.push({ type: 'user', message: { role: 'user', content: '/compact' }, parent_tool_use_id: null });
  }

  /** How full the context is (from the last response's usage, no extra model call) */
  async #updateContext() {
    try {
      const u = await this.q.getContextUsage({ detail: 'summary' });
      if (!u?.maxTokens) return;
      sessionsRepo.setFlags(this.id, { ctx_tokens: u.totalTokens, ctx_max: u.maxTokens });
      this.emit({ kind: 'context', tokens: u.totalTokens, max: u.maxTokens }, { persist: false });
    } catch { /* old version or closed */ }
  }

  async setModel(model) {
    await this.q.setModel(model || undefined);
    sessionsRepo.setFlags(this.id, { model: model || null });
    this.emit({ kind: 'info', text: `Model: ${model || 'account default'}` });
  }

  dispose() {
    for (const p of this.pending.values()) p.done({ behavior: 'deny', message: 'Session closed' }, 'closed');
    this.input.close();
    try { this.q.close(); } catch { /* closed */ }
  }

  async #pump() {
    try {
      for await (const msg of this.q) {
        this.lastActivity = Date.now();
        if (msg.type === 'rate_limit_event') { this.#rateLimit(msg.rate_limit_info); continue; }
        // The SDK's total_cost_usd is the session's running total on this account (continues across process restarts):
        // this turn's cost = new total - last seen total. If the total dropped, the SDK reset it and all of it is this turn's.
        let turnCost = 0;
        if (msg.type === 'result') {
          const total = msg.total_cost_usd || 0;
          const base = this.costSoFar ?? sessionsRepo.sdkCost(this.id, this.account.id) ?? 0;
          turnCost = total >= base ? total - base : total;
          this.costSoFar = total;
          sessionsRepo.setSdkCost(this.id, this.account.id, total);
        }
        for (const ev of claudeMessageToEvents(msg)) this.emit(ev.kind === 'result' ? { ...ev, cost: turnCost } : ev);
        if (msg.type === 'result') {
          sessionsRepo.addUsage(this.id, turnCost, (msg.usage?.input_tokens || 0) + (msg.usage?.output_tokens || 0));
          this.setStatus(msg.is_error ? 'error' : 'idle');
          this.#updateContext();
        }
      }
      this.close();
    } catch (e) {
      this.emit({ kind: 'error', message: String(e?.message || e) });
      this.setStatus('error');
      this.close();
    }
  }

  #rateLimit(info) {
    if (!info) return;
    if (info.status === 'rejected') this.usageLimited = true;
    const acc = accountsRepo.get(this.account.id);
    const limits = { ...(acc.meta.limits || {}) };
    limits[info.rateLimitType || 'unknown'] = { status: info.status, utilization: info.utilization, resetsAt: info.resetsAt, at: Date.now() };
    accountsRepo.update(this.account.id, { meta: { limits } });
  }
}

// ---------- Message → UI event ----------
const NOISE = /^\s*<(system-reminder|local-command-|command-|user-prompt-submit-hook|task-notification)/;

function toolResultText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((b) => (b.type === 'text' ? b.text : `[${b.type}]`)).join('\n');
  return '';
}

export function apiContentToEvents(role, content, { includeUserText = true } = {}) {
  const out = [];
  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : (content || []);
  for (const b of blocks) {
    if (b.type === 'text') {
      if (!b.text?.trim()) continue;
      if (role === 'user') { if (includeUserText && !NOISE.test(b.text)) out.push({ kind: 'user', text: b.text }); }
      else out.push({ kind: 'text', text: b.text });
    } else if (b.type === 'tool_use') {
      const inp = b.input || {};
      out.push({ kind: 'tool', id: b.id, name: b.name, summary: inp.command || inp.file_path || inp.pattern || inp.url || inp.query || inp.description || '', input: clip(inp, 4000) });
    } else if (b.type === 'tool_result') {
      out.push({ kind: 'tool_result', toolUseId: b.tool_use_id, isError: !!b.is_error, text: clip(toolResultText(b.content), 4000) });
    }
  }
  return out;
}

function claudeMessageToEvents(msg) {
  if (msg.parent_tool_use_id) return [];
  switch (msg.type) {
    case 'assistant': return apiContentToEvents('assistant', msg.message?.content);
    case 'user': return apiContentToEvents('user', msg.message?.content, { includeUserText: false });
    case 'result': return [{ kind: 'result', ok: msg.subtype === 'success' && !msg.is_error, subtype: msg.subtype, cost: msg.total_cost_usd, durationMs: msg.duration_ms }];
    case 'system':
      if (msg.subtype === 'compact_boundary') {
        const m = msg.compact_metadata || {};
        const k = (n) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
        return [{ kind: 'info', text: `Conversation compacted${m.pre_tokens ? `: ${k(m.pre_tokens)}${m.post_tokens ? ` → ${k(m.post_tokens)}` : ''} tokens` : ''}${m.trigger === 'auto' ? ' (automatically)' : ''}` }];
      }
      return msg.subtype === 'init' ? [{ kind: 'init', model: msg.model }] : [];
    default: return [];
  }
}

// ---------- Models available to the account ----------
const modelCache = new Map(); // accountId -> { at, list }
/** To get the SDK's list we open and close a short query without sending a message (no model call). */
export async function claudeModels(account, env) {
  const c = modelCache.get(account.id);
  if (c && Date.now() - c.at < 6 * 3600 * 1000) return c.list;
  const input = new InputChannel();
  const q = query({ prompt: input, options: { cwd: CHAT_DIR, env, tools: [], settingSources: [] } });
  try {
    const list = await Promise.race([q.supportedModels(), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 30000))]);
    const out = list.map((m) => ({ value: m.value, label: m.displayName || m.value, description: m.description || '' }));
    modelCache.set(account.id, { at: Date.now(), list: out });
    return out;
  } finally {
    input.close();
    try { q.close(); } catch { /* closed */ }
  }
}

// ---------- Claude Code sessions on this Mac (import) ----------
let lock = Promise.resolve();
/** The SDK reads session files from CLAUDE_CONFIG_DIR; for extra accounts we change the environment temporarily. */
export function withConfigDir(dir, fn) {
  const runIt = async () => {
    const prev = process.env.CLAUDE_CONFIG_DIR;
    if (dir) process.env.CLAUDE_CONFIG_DIR = dir; else delete process.env.CLAUDE_CONFIG_DIR;
    try { return await fn(); } finally { if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prev; }
  };
  const p = lock.then(runIt, runIt);
  lock = p.catch(() => {});
  return p;
}

export async function listClaudeCodeSessions(account, limit = 200) {
  const list = await withConfigDir(account.config_dir, () => listSessions({ limit, includeProgrammatic: false }));
  return list.map((s) => ({
    provider_sid: s.sessionId,
    title: s.customTitle || s.summary || s.firstPrompt || '(untitled)',
    cwd: s.cwd || '',
    updated_at: s.lastModified,
    created_at: s.createdAt || s.lastModified,
  }));
}

/** Claude Code history: UI events for each message in the main conversation (excluding subagents and system messages). */
export async function claudeTranscript(account, providerSid, dir) {
  const msgs = await withConfigDir(account.config_dir, () => getSessionMessages(providerSid, dir ? { dir } : undefined));
  return msgs.filter((m) => !m.parent_tool_use_id && m.type !== 'system')
    .map((m) => apiContentToEvents(m.type === 'assistant' ? 'assistant' : 'user', m.message?.content));
}
export async function importClaudeHistory(account, providerSid) {
  return (await claudeTranscript(account, providerSid)).flat();
}
