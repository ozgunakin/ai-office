// Claude oturumu (Agent SDK): sohbet = araçsız, ajan = Claude Code. Abonelik ya da API anahtarıyla çalışır.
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

/** Basit kuyruk: SDK'ya streaming input olarak verilir. */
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
    // provider_sid zaten varsa Claude tarafında oturum dosyası vardır: kaldığı yerden devam et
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
        // Claude Code oturumu Terminal'deki gibi açılır: AI Office talimat ya da hafıza eklemez (Claude kendi dosyalarını kendisi okur)
        ...(chat ? { tools: [], systemPrompt: CHAT_PROMPT, settingSources: [] } : { systemPrompt: { type: 'preset', preset: 'claude_code' } }),
        canUseTool: (toolName, input, opts) => this.#askPermission(toolName, input, opts),
      },
    });
    this.#pump();
  }

  send(text, attachments = []) {
    const seq = this.userMessage(text, attachments);
    if (!attachments.length && !this.sending) { this.input.push({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null }); return seq; }
    // Ekler diskten okunur (PDF'in sayfa sayısı da): mesajlar sırası bozulmadan arka arkaya gider
    const turn = async () => {
      const { parts, notes } = await prepareAttachments(attachments, { pdf: 'native', maxPdfPages: CLAUDE_PDF_PAGES });
      for (const n of notes) this.emit({ kind: 'info', text: n });
      // Resimler ve belgeler metinden önce (Anthropic'in önerdiği sıra)
      const content = parts.filter((p) => p.type !== 'text').map((p) => (p.type === 'image' ? { type: 'image', source: { type: 'base64', media_type: p.mime, data: p.data } }
        : { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: p.data }, title: p.name }));
      // Metin olarak giden PDF'ler mesajla tek metin bloğunda, önde: geçmiş dosyasında tek kullanıcı mesajı olsun (external.js eşleştirmesi)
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

  /** Kalıcı olmayan bekleyen onay olayları; yeniden bağlanan istemciye tekrar gönderilir. */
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

  /** Konuşmayı özetleyip bağlamı küçült (Claude Code'daki /compact). Sohbete "/compact" mesajı olarak görünmez. */
  compact() {
    this.lastActivity = Date.now();
    this.emit({ kind: 'info', text: 'Compacting the conversation…' });
    this.setStatus('running');
    this.input.push({ type: 'user', message: { role: 'user', content: '/compact' }, parent_tool_use_id: null });
  }

  /** Bağlamın ne kadar dolu olduğu (son cevabın kullanımından, ek model çağrısı yok) */
  async #updateContext() {
    try {
      const u = await this.q.getContextUsage({ detail: 'summary' });
      if (!u?.maxTokens) return;
      sessionsRepo.setFlags(this.id, { ctx_tokens: u.totalTokens, ctx_max: u.maxTokens });
      this.emit({ kind: 'context', tokens: u.totalTokens, max: u.maxTokens }, { persist: false });
    } catch { /* eski sürüm ya da kapalı */ }
  }

  async setModel(model) {
    await this.q.setModel(model || undefined);
    sessionsRepo.setFlags(this.id, { model: model || null });
    this.emit({ kind: 'info', text: `Model: ${model || 'account default'}` });
  }

  dispose() {
    for (const p of this.pending.values()) p.done({ behavior: 'deny', message: 'Session closed' }, 'closed');
    this.input.close();
    try { this.q.close(); } catch { /* kapalı */ }
  }

  async #pump() {
    try {
      for await (const msg of this.q) {
        this.lastActivity = Date.now();
        if (msg.type === 'rate_limit_event') { this.#rateLimit(msg.rate_limit_info); continue; }
        // SDK'nın total_cost_usd'si oturumun bu hesaptaki birikmiş toplamı (süreç yeniden başlasa da devam eder):
        // bu turun maliyeti = yeni toplam - son görülen toplam. Toplam düşmüşse SDK sıfırlamıştır, hepsi bu turundur.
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

// ---------- Mesaj → arayüz olayı ----------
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

// ---------- Hesabın kullanabildiği modeller ----------
const modelCache = new Map(); // accountId -> { at, list }
/** SDK'nın listesini almak için mesaj göndermeden kısa bir sorgu açıp kapatıyoruz (model çağrısı yapılmaz). */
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
    try { q.close(); } catch { /* kapalı */ }
  }
}

// ---------- Bu Mac'teki Claude Code oturumları (içe aktarma) ----------
let lock = Promise.resolve();
/** SDK oturum dosyalarını CLAUDE_CONFIG_DIR'den okur; ek hesaplar için ortamı geçici değiştiriyoruz. */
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

/** Claude Code geçmişi: ana konuşmadaki her mesaj için arayüz olayları (alt ajanlar ve sistem mesajları hariç). */
export async function claudeTranscript(account, providerSid, dir) {
  const msgs = await withConfigDir(account.config_dir, () => getSessionMessages(providerSid, dir ? { dir } : undefined));
  return msgs.filter((m) => !m.parent_tool_use_id && m.type !== 'system')
    .map((m) => apiContentToEvents(m.type === 'assistant' ? 'assistant' : 'user', m.message?.content));
}
export async function importClaudeHistory(account, providerSid) {
  return (await claudeTranscript(account, providerSid)).flat();
}
