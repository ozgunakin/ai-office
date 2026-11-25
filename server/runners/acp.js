// ACP (Agent Client Protocol, JSON-RPC 2.0, stdio) oturumlarının ortak kısmı: Gemini CLI (`gemini --acp`) ve Kimi Code (`kimi acp`).
// Sohbet = boş klasörde, izin istekleri otomatik reddedilir; ajan = izin istekleri Claude'daki onay kartına gelir.
// Sağlayıcıya özel kısımlar alt sınıfta: süreç (spawnRpc), modlar, araç adları, hata açıklamaları.
import crypto from 'node:crypto';

import { sessionsRepo } from '../db.js';
import { prepareAttachments } from '../attachments.js';
import { clip, LiveSession } from '../live.js';
import { CHAT_DIR } from './claude.js';
import { CodexRpc } from './codex-rpc.js';

export const ACP_INIT = { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } } };
export const contentText = (content) => (content || []).map((c) => (c.type === 'diff' ? `${c.path}\n${c.newText ?? ''}` : c.content?.text || '')).filter(Boolean).join('\n');
/** Modeller: Gemini `models` alanında, Kimi `configOptions`'ın model seçeneğinde verir */
export function acpModels(r) {
  if (r?.models?.availableModels) return { current: r.models.currentModelId || null, list: r.models.availableModels.map((m) => ({ id: m.modelId, name: m.name, description: m.description })) };
  const o = (r?.configOptions || []).find((x) => x.category === 'model' || x.id === 'model');
  return { current: o?.currentValue || null, list: (o?.options || []).map((m) => ({ id: m.value, name: m.name, description: m.description })) };
}

export class AcpLive extends LiveSession {
  static silenceMs = 40_000;
  static agent = 'Agent'; // mesajlarda geçen ad
  static modes = ['default'];
  static chatMode = 'default';
  static pdfNative = false; // PDF'i gömülü kaynak olarak okuyabiliyor mu (yoksa metni gider)
  static Rpc = CodexRpc;

  constructor(session, account, env, Rpc = new.target.Rpc) {
    super(session, account);
    this.queue = [];
    this.pending = new Map();
    this.tools = new Map(); // toolCallId -> { done }
    this.busy = false;
    this.inTurn = false;
    this.text = '';
    this.chat = session.mode === 'chat';
    this.cwd = this.chat ? CHAT_DIR : session.cwd;
    this.rpc = this.spawnRpc(env, this.cwd, {
      onNotification: (method, params) => this.notification(method, params),
      onRequest: (request) => this.askPermission(request),
      onClose: (error) => {
        this.clearPermissions('cancelled');
        if (!this.closed) { this.emit({ kind: 'error', message: error.message }); this.setStatus('error'); this.close(); }
      },
    }, Rpc);
    this.ready = this.initialize();
    this.ready.catch(() => {}); // drain bir sonraki mesajda bildirir
  }

  get agent() { return this.constructor.agent; }
  // ---------- Alt sınıfın değiştirebileceği kısımlar ----------
  spawnRpc() { throw new Error('spawnRpc is not implemented'); }
  toolName(tc) { return tc?.title || tc?.kind || 'Tool'; }
  toolSummary(tc) { return tc.locations?.[0]?.path || tc.content?.find((c) => c.type === 'diff')?.path || tc.title || this.toolName(tc); }
  cleanText(t) { return t; }
  /** session/load bu hatayla düşerse yeni oturum açılır (sağlayıcı oturumu kaydetmemiş ya da silinmiş) */
  missingSession() { return /invalid session identifier|session not found/i; }
  missingSessionText() { return `${this.agent} had no saved copy of this conversation, so it continues in a new ${this.agent} session. Earlier messages here are not in its context.`; }
  modeErrorText(e) { return e.message; }
  /** İzin isteği aslında bir soru mu (seçenekler cevaplar)? Kimi soruları ve plan onaylarını böyle sorar */
  isChoice() { return false; }
  silenceText() { return `No reply from ${this.agent} for ${Math.round(this.constructor.silenceMs / 1000)} seconds (model: ${this.session.model || 'default'}). Press Stop and pick another model, or keep waiting.`; }

  /**
   * Mesaj + ekler: resim `image` bloğu; PDF'i doğrudan okuyan ajana (Gemini) gömülü kaynak, okumayana (Kimi) metni.
   * Ajan resim almadığını bildirirse (`promptCapabilities.image`) resim gönderilmez, sohbete not düşer.
   */
  async promptFor(text, attachments) {
    const caps = this.caps || {};
    const native = this.constructor.pdfNative && caps.embeddedContext !== false;
    const { parts, notes } = await prepareAttachments(attachments, { pdf: native ? 'native' : 'text' });
    const prompt = [];
    // Gemini CLI (0.65) mesajda gömülü kaynak varken `image` bloklarını atıyor: o durumda resimler de gömülü kaynak olarak gider
    const asResource = parts.some((p) => p.type === 'pdf');
    for (const p of parts) {
      if (p.type === 'image') {
        if (caps.image === false) { notes.push(`${p.name}: ${this.agent} does not accept images, so it was not sent.`); continue; }
        prompt.push(asResource ? { type: 'resource', resource: { uri: p.name, mimeType: p.mime, blob: p.data } } : { type: 'image', mimeType: p.mime, data: p.data });
      } else if (p.type === 'pdf') prompt.push({ type: 'resource', resource: { uri: p.name, mimeType: 'application/pdf', blob: p.data } });
      else prompt.push({ type: 'text', text: p.text });
    }
    for (const n of notes) this.emit({ kind: 'info', text: n });
    if (text || !prompt.length) prompt.push({ type: 'text', text });
    return prompt;
  }

  async initialize() {
    const init = await this.rpc.request('initialize', ACP_INIT);
    this.caps = init?.agentCapabilities?.promptCapabilities;
    const base = { cwd: this.cwd, mcpServers: [] };
    const sid = this.session.provider_sid;
    // session/load eski konuşmayı güncelleme olarak yeniden yollar (bir kısmı cevaptan sonra): tur dışındaki güncellemeler yok sayılır,
    // aşağıdaki set_mode gidiş-dönüşü de kalanların gelmesini bekletir
    let r = null;
    if (sid) {
      try { r = await this.rpc.request('session/load', { ...base, sessionId: sid }); this.sid = sid; }
      catch (e) {
        // Oturum her mesajda aynı hatayla düşmesin, yeni oturumla devam et
        if (!this.missingSession().test(e.message)) throw e;
        this.emit({ kind: 'info', text: this.missingSessionText() });
      }
    }
    if (!r) {
      r = await this.rpc.request('session/new', base);
      this.sid = r.sessionId;
      this.session.provider_sid = this.sid;
      sessionsRepo.update(this.id, { provider_sid: this.sid });
    }
    this.defaultModel = acpModels(r).current;
    const mode = this.chat ? this.constructor.chatMode : (this.session.permission || 'default');
    try { await this.rpc.request('session/set_mode', { sessionId: this.sid, modeId: mode }); }
    catch (e) {
      // Mod reddedilirse (Gemini: güvenilmeyen klasör) oturum düşmesin, her adımda sorsun
      if (mode === 'default') throw e;
      await this.rpc.request('session/set_mode', { sessionId: this.sid, modeId: 'default' });
      sessionsRepo.update(this.id, { permission: 'default' });
      this.emit({ kind: 'info', text: `${this.modeErrorText(e)} Until then it asks before each action.` });
      this.emit({ kind: 'mode', mode: 'default' }, { persist: false });
    }
    if (this.session.model) await this.rpc.request('session/set_model', { sessionId: this.sid, modelId: this.session.model });
  }

  send(text, attachments = []) {
    const seq = this.userMessage(text, attachments);
    this.queue.push({ text, attachments });
    if (!this.busy) this.drain();
    return seq;
  }

  async drain() {
    this.busy = true;
    const silenceMs = this.constructor.silenceMs;
    try {
      await this.ready;
      while (this.queue.length && !this.closed) {
        const { text, attachments } = this.queue.shift();
        const prompt = await this.promptFor(text, attachments);
        this.text = ''; this.tools.clear(); this.inTurn = true;
        this.heard = Date.now(); this.warned = false;
        this.setStatus('running');
        const watch = setInterval(() => this.checkSilence(), Math.min(5000, silenceMs));
        let r;
        try { r = await this.rpc.request('session/prompt', { sessionId: this.sid, prompt }, 0); }
        finally { clearInterval(watch); this.inTurn = false; this.flushText(); this.clearPermissions('cancelled'); }
        if (r.stopReason === 'cancelled') { this.emit({ kind: 'info', text: 'Stopped' }); continue; }
        const tokens = r.usage?.totalTokens || 0;
        sessionsRepo.addUsage(this.id, 0, tokens);
        if (r.stopReason === 'refusal') this.emit({ kind: 'error', message: `${this.agent} declined to answer` });
        else if (r.stopReason === 'max_tokens' || r.stopReason === 'max_turn_requests') this.emit({ kind: 'info', text: `${this.agent} stopped: the reply reached its length limit` });
        this.emit({ kind: 'result', ok: r.stopReason !== 'refusal', tokens });
      }
    } catch (error) {
      if (!this.closed) { this.emit({ kind: 'error', message: error.message }); this.setStatus('error'); }
      this.queue = [];
    } finally {
      this.busy = false;
      if (!this.closed && this.status === 'running') this.setStatus('idle');
    }
  }

  /** Sağlayıcı sessizce yeniden denerken oturum sebepsiz "Working"de kalmasın diye uzun sessizlikte nedenini bir kez yaz. */
  checkSilence() {
    if (this.warned || this.status !== 'running' || Date.now() - this.heard < this.constructor.silenceMs) return;
    this.warned = true;
    this.emit({ kind: 'info', text: this.silenceText() });
  }

  /** Metin parça parça gelir; araç çağrısından önce ve tur sonunda tek mesaj olarak yazılır */
  flushText() {
    const t = this.cleanText(this.text).trim();
    this.text = '';
    if (t) this.emit({ kind: 'text', text: t });
  }

  notification(method, p) {
    if (method !== 'session/update' || p.sessionId !== this.sid) return;
    const u = p.update || {};
    if (u.sessionUpdate === 'current_mode_update' && !this.chat && this.constructor.modes.includes(u.currentModeId)) {
      sessionsRepo.update(this.id, { permission: u.currentModeId });
      this.emit({ kind: 'mode', mode: u.currentModeId }, { persist: false });
      return;
    }
    if (!this.inTurn) return; // session/load'un yeniden yolladığı geçmiş
    this.lastActivity = this.heard = Date.now();
    switch (u.sessionUpdate) {
      case 'agent_message_chunk': if (u.content?.type === 'text') this.text += u.content.text; break;
      case 'tool_call': this.toolCall(u); break;
      case 'tool_call_update': this.toolUpdate(u); break;
      case 'usage_update':
        if (u.size) { sessionsRepo.setFlags(this.id, { ctx_tokens: u.used, ctx_max: u.size }); this.emit({ kind: 'context', tokens: u.used, max: u.size }, { persist: false }); }
        break;
    }
  }
  toolCall(tc) {
    // "think" araçları ajanın kendi durum notu: sohbete yazılmaz
    if (tc.kind === 'think' || this.tools.has(tc.toolCallId)) {
      if (!this.tools.has(tc.toolCallId)) this.tools.set(tc.toolCallId, { skip: true });
      return;
    }
    this.flushText();
    this.tools.set(tc.toolCallId, {});
    this.emit({ kind: 'tool', id: tc.toolCallId, name: this.toolName(tc), summary: this.toolSummary(tc), input: clip(contentText(tc.content) || tc.title || '', 4000) });
    if (['completed', 'failed'].includes(tc.status)) this.toolUpdate(tc);
  }
  toolUpdate(u) {
    const t = this.tools.get(u.toolCallId);
    if (!t || t.skip || t.done || !['completed', 'failed'].includes(u.status)) return;
    t.done = true;
    this.emit({ kind: 'tool_result', toolUseId: u.toolCallId, isError: u.status === 'failed', text: clip(u.kind === 'edit' ? u.status : (contentText(u.content) || u.status), 4000) });
  }

  askPermission(request) {
    const p = request.params || {};
    if (request.method !== 'session/request_permission' || p.sessionId !== this.sid) { this.rpc.reject(request.id); return; }
    const pick = (kind) => p.options?.find((o) => o.kind === kind)?.optionId;
    const tc = p.toolCall || {};
    const reqId = crypto.randomUUID();
    if (this.isChoice(p)) return this.askChoice(request, reqId);
    if (this.chat) { this.rpc.respond(request.id, { outcome: pick('reject_once') ? { outcome: 'selected', optionId: pick('reject_once') } : { outcome: 'cancelled' } }); return; }
    this.flushText();
    const name = this.toolName(tc);
    const ev = this.emit({
      kind: 'permission', reqId, toolName: name, title: `${this.agent} needs approval: ${tc.title || name}`,
      summary: this.toolSummary(tc), input: clip(contentText(tc.content) || tc.title || '', 6000), showFullInput: true,
      allowAlways: !!pick('allow_always'),
    }, { persist: false });
    this.pending.set(reqId, { request, ev, pick });
    this.setStatus('waiting');
  }
  /** Soru kartı (Claude'un AskUserQuestion kartı): her seçenek bir cevap; "Skip" seçeneği kartın Skip düğmesi olur. Serbest cevap yok. */
  askChoice(request, reqId) {
    this.flushText();
    const p = request.params;
    const tc = p.toolCall || {};
    const skip = p.options.find((o) => o.kind === 'reject_once' && /^skip$/i.test(o.name));
    const lines = contentText(tc.content).split('\n');
    // Soru: içeriğin son satırı; plan onayında öncesi (planın kendisi) kartta ayrıca görünür
    const question = lines.pop() || tc.title || 'Choose an option';
    const ev = this.emit({
      kind: 'permission', reqId, toolName: 'AskUserQuestion', title: tc.title, summary: question,
      questions: [{ question, options: p.options.filter((o) => o !== skip).map((o) => ({ label: o.name })) }],
      detail: clip(lines.join('\n').trim(), 6000) || undefined, noOther: true,
    }, { persist: false });
    this.pending.set(reqId, { request, ev, choice: { options: p.options, skip } });
    this.setStatus('waiting');
  }
  answer(reqId, { allow, always, answers }) {
    const entry = this.pending.get(reqId);
    if (!entry) return false;
    const { request, ev, pick, choice } = entry;
    let optionId; let decision;
    if (choice) {
      const label = allow && answers ? Object.values(answers)[0] : null;
      optionId = (label && choice.options.find((o) => o.name === label)?.optionId) || choice.skip?.optionId;
      decision = optionId && optionId !== choice.skip?.optionId ? `answered: ${label}` : 'skipped';
    } else {
      optionId = allow ? (always && pick('allow_always')) || pick('allow_once') : pick('reject_once');
      decision = allow ? (always ? 'approved · always in this session' : 'approved') : 'denied';
    }
    this.rpc.respond(request.id, { outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } });
    this.pending.delete(reqId);
    this.emit({ kind: 'permission_done', reqId, decision, toolName: ev.toolName, summary: ev.summary });
    this.lastActivity = this.heard = Date.now();
    if (!this.pending.size) this.setStatus('running');
    return true;
  }
  pendingPermissions() { return [...this.pending.values()].map(({ ev }) => ({ reqId: ev.reqId, toolName: ev.toolName })); }
  lastPermissionEvents() { return [...this.pending.values()].map(({ ev }) => ev); }
  clearPermissions(decision) {
    for (const [reqId, { request, ev }] of this.pending) {
      try { this.rpc.respond(request.id, { outcome: { outcome: 'cancelled' } }); } catch { /* bağlantı kapalı */ }
      this.emit({ kind: 'permission_done', reqId, decision, toolName: ev.toolName });
    }
    this.pending.clear();
    if (this.status === 'waiting' && !this.closed) this.setStatus('running');
  }

  async interrupt() {
    this.queue = [];
    this.clearPermissions('stopped');
    if (this.inTurn) this.rpc.notify('session/cancel', { sessionId: this.sid });
  }
  async setPermission(mode) {
    await this.ready;
    try { await this.rpc.request('session/set_mode', { sessionId: this.sid, modeId: mode }); }
    catch (e) { throw new Error(this.modeErrorText(e)); }
    sessionsRepo.update(this.id, { permission: mode });
    this.emit({ kind: 'mode', mode }, { persist: false });
  }
  async setModel(model) {
    await this.ready;
    const modelId = model || this.defaultModel;
    if (modelId) await this.rpc.request('session/set_model', { sessionId: this.sid, modelId });
    this.session.model = model || null;
    sessionsRepo.setFlags(this.id, { model: model || null });
    this.emit({ kind: 'info', text: `Model: ${model || 'account default'}` });
  }
  dispose() { this.queue = []; this.clearPermissions('cancelled'); this.rpc.dispose(); }
}

// ---------- Hesabın kullanabildiği modeller ----------
/** Listeyi ajanın kendisinden alır: oturum açıp hemen kapatır, mesaj gönderilmez (model çağrısı yok). 6 saat önbellek. */
export function acpModelLister(spawn) {
  const cache = new Map(); // accountId -> { at, value }
  return async (account, env, Rpc = CodexRpc) => {
    const c = cache.get(account.id);
    if (c && Date.now() - c.at < 6 * 3600 * 1000) return c.value;
    let rpc;
    const closed = new Promise((_, rej) => {
      rpc = spawn(env, CHAT_DIR, { onNotification: () => {}, onRequest: (r) => rpc.reject(r.id), onClose: rej }, Rpc);
    });
    closed.catch(() => {});
    try {
      const r = await Promise.race([(async () => {
        await rpc.request('initialize', ACP_INIT, 30_000);
        return rpc.request('session/new', { cwd: CHAT_DIR, mcpServers: [] }, 30_000);
      })(), closed]);
      // Hesabın varsayılanı menüde "Default (…)" olarak görünsün, ayrıca bir satır daha olmasın
      const { current, list } = acpModels(r);
      const value = {
        list: list.map((m) => (m.id === current
          ? { value: 'default', label: m.name || m.id, description: m.name || m.id }
          : { value: m.id, label: m.name || m.id, description: m.description || '' })),
        default: null,
      };
      cache.set(account.id, { at: Date.now(), value });
      return value;
    } finally { rpc.dispose(); }
  };
}
