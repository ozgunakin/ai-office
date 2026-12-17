// Interactive Codex App Server: sandbox stays enabled, exceptions require user approval.
import crypto from 'node:crypto';
import { sessionsRepo } from '../db.js';
import { CODEX_BIN } from '../accounts.js';
import { prepareAttachments } from '../attachments.js';
import { clip, LiveSession } from '../live.js';
import { CHAT_DIR } from './claude.js';
import { CodexRpc } from './codex-rpc.js';

export const CODEX_SANDBOXES = ['read-only', 'workspace-write', 'danger-full-access'];

export class CodexLive extends LiveSession {
  constructor(session, account, env, Rpc = CodexRpc) {
    super(session, account);
    this.queue = [];
    this.pending = new Map();
    this.items = new Map();
    this.busy = false;
    this.rpc = new Rpc(CODEX_BIN, env, {
      onNotification: (method, params) => this.notification(method, params),
      onRequest: (request) => this.askPermission(request),
      onClose: (error) => {
        this.clearPermissions('cancelled');
        if (!this.closed) { this.emit({ kind: 'error', message: error.message }); this.setStatus('error'); }
        this.finishTurn?.();
      },
    });
    this.ready = this.initialize();
    this.ready.catch(() => {}); // reported by drain when the next user message is sent
  }

  async initialize() {
    await this.rpc.request('initialize', { clientInfo: { name: 'ai_office', title: 'AI Office', version: '0.1.0' } });
    this.rpc.write({ method: 'initialized', params: {} });
    const chat = this.session.mode === 'chat';
    const params = {
      cwd: chat ? CHAT_DIR : this.session.cwd,
      sandbox: chat ? 'read-only' : (this.session.permission || 'workspace-write'),
      approvalPolicy: chat ? 'never' : 'on-request',
      approvalsReviewer: 'user',
      config: { 'sandbox_workspace_write.network_access': !chat && this.session.permission !== 'read-only' },
      ...(this.session.model ? { model: this.session.model } : {}),
    };
    const sid = this.session.provider_sid;
    const result = await this.rpc.request(sid ? 'thread/resume' : 'thread/start', sid ? { ...params, threadId: sid } : params);
    this.threadId = result.thread.id;
    this.session.provider_sid = this.threadId;
    sessionsRepo.update(this.id, { provider_sid: this.threadId });
  }

  async setModel(model) {
    if (this.busy) throw new Error('Wait for the current reply to finish, then change the model');
    this.session.model = model || null;
    sessionsRepo.setFlags(this.id, { model: model || null });
    this.emit({ kind: 'info', text: `Model: ${model || 'account default'}` });
  }
  send(text, attachments = []) {
    const seq = this.userMessage(text, attachments);
    this.queue.push({ text, attachments });
    if (!this.busy) this.drain();
    return seq;
  }
  pendingPermissions() { return [...this.pending.values()].map(({ ev }) => ({ reqId: ev.reqId, toolName: ev.toolName })); }
  lastPermissionEvents() { return [...this.pending.values()].map(({ ev }) => ev); }

  askPermission(request) {
    const { method, params: p = {} } = request;
    const approval = ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'item/permissions/requestApproval'].includes(method);
    const question = method === 'item/tool/requestUserInput';
    if ((!approval && !question) || p.threadId !== this.threadId || this.session.mode === 'chat') {
      this.rpc.reject(request.id); return;
    }
    const item = this.items.get(p.itemId);
    const toolName = question ? 'AskUserQuestion' : method.includes('commandExecution') ? 'Shell' : method.includes('fileChange') ? 'Edit files' : 'Additional permissions';
    const reqId = crypto.randomUUID();
    const ev = this.emit({
      kind: 'permission', reqId, toolName, title: question ? undefined : `Codex needs approval: ${toolName}`,
      reason: p.reason, summary: p.command || item?.command || toolName,
      // Full command/diff must be reviewable before accepting.
      input: JSON.stringify({ ...p, ...(item ? { proposedItem: item } : {}) }, null, 2),
      allowAlways: false,
      showFullInput: true,
      questions: question ? (p.questions || []).map((q) => ({ ...q, options: q.options || [] })) : undefined,
    }, { persist: false });
    this.pending.set(reqId, { request, ev });
    this.setStatus('waiting');
  }
  answer(reqId, { allow, answers }) {
    const entry = this.pending.get(reqId);
    if (!entry) return false;
    const { request, ev } = entry;
    const p = request.params;
    let result;
    if (request.method === 'item/permissions/requestApproval') result = { permissions: allow ? p.permissions : {}, scope: 'turn' };
    else if (request.method === 'item/tool/requestUserInput') result = { answers: Object.fromEntries((p.questions || []).map((q) => [q.id, { answers: allow ? [String(answers?.[q.question] || '')] : [] }])) };
    else result = { decision: allow ? 'accept' : 'decline' };
    this.rpc.respond(request.id, result);
    this.pending.delete(reqId);
    this.emit({ kind: 'permission_done', reqId, decision: allow ? 'approved' : 'denied', toolName: ev.toolName, summary: ev.summary });
    this.lastActivity = Date.now();
    if (!this.pending.size) this.setStatus('running');
    return true;
  }
  clearPermissions(decision) {
    for (const [reqId, { ev }] of this.pending) this.emit({ kind: 'permission_done', reqId, decision, toolName: ev.toolName });
    this.pending.clear();
  }
  async interrupt() {
    this.queue = [];
    this.stopping = true;
    for (const reqId of [...this.pending.keys()]) this.answer(reqId, { allow: false });
    if (this.turnId) await this.rpc.request('turn/interrupt', { threadId: this.threadId, turnId: this.turnId });
  }
  async setPermission() { throw new Error('Start a new session to change the Codex sandbox'); }
  dispose() { this.queue = []; this.clearPermissions('cancelled'); this.rpc.dispose(); this.finishTurn?.(); }

  async drain() {
    this.busy = true;
    try {
      await this.ready;
      while (this.queue.length && !this.closed) {
        this.stopping = false;
        const { text, attachments } = this.queue.shift();
        this.items.clear(); this.tokens = 0; this.turnId = null;
        this.setStatus('running');
        // Images go to Codex as file paths (Codex reads them itself); Codex cannot read PDFs, so their text is sent
        const { parts, notes } = await prepareAttachments(attachments, { pdf: 'text' });
        for (const n of notes) this.emit({ kind: 'info', text: n });
        const input = parts.map((p) => (p.type === 'image' ? { type: 'localImage', path: p.path } : { type: 'text', text: p.text, text_elements: [] }));
        if (text) input.push({ type: 'text', text, text_elements: [] });
        const completed = new Promise((resolve) => { this.finishTurn = resolve; });
        const result = await this.rpc.request('turn/start', {
          threadId: this.threadId, input, model: this.session.model || null,
        });
        this.turnId = result.turn.id;
        if (this.stopping) await this.rpc.request('turn/interrupt', { threadId: this.threadId, turnId: this.turnId });
        await completed;
        this.turnId = null; this.finishTurn = null;
        if (['error','limited'].includes(this.status)) { this.queue = []; break; }
      }
    } catch (error) {
      if (!this.closed) { this.emit({ kind: 'error', message: error.message }); this.setStatus('error'); }
      this.queue = []; this.clearPermissions('cancelled');
    } finally {
      this.busy = false;
      if (!this.closed && this.status === 'running') this.setStatus('idle');
    }
  }

  notification(method, p) {
    if (p.threadId && p.threadId !== this.threadId) return;
    this.lastActivity = Date.now();
    if (method === 'serverRequest/resolved') {
      for (const [reqId, entry] of this.pending) if (entry.request.id === p.requestId) {
        this.pending.delete(reqId); this.emit({ kind: 'permission_done', reqId, decision: 'resolved', toolName: entry.ev.toolName });
      }
      if (!this.pending.size && this.status === 'waiting') this.setStatus('running');
    } else if (method === 'thread/tokenUsage/updated') this.tokens = p.tokenUsage?.last?.totalTokens || 0;
    else if (method === 'turn/started') this.turnId = p.turn.id;
    else if (method === 'turn/completed') {
      this.clearPermissions('cancelled');
      if (p.turn.status === 'failed') { this.emit({ kind: 'error', message: p.turn.error?.message || 'Turn failed' }); this.setStatus('error'); }
      else if (p.turn.status === 'interrupted') this.emit({ kind: 'info', text: 'Stopped' });
      else { sessionsRepo.addUsage(this.id, 0, this.tokens); this.emit({ kind: 'result', ok: true, tokens: this.tokens }); }
      if (this.status === 'waiting') this.setStatus('running');
      this.finishTurn?.();
    } else if (method === 'error' && !p.willRetry) {
      this.emit({ kind: 'error', message: p.error?.message || 'Codex error' });
    } else if (method === 'item/started') {
      const it = p.item; this.items.set(it.id, it);
      if (it.type === 'commandExecution') this.emit({ kind: 'tool', id: it.id, name: 'Shell', summary: it.command, input: it.command });
      if (it.type === 'fileChange') this.emit({ kind: 'tool', id: it.id, name: 'Edit files', summary: it.changes.map((c) => c.path).join(', '), input: clip(it.changes) });
    } else if (method === 'item/completed') this.item(p.item);
  }
  item(it) {
    switch (it.type) {
      case 'agentMessage': case 'plan': if (it.text?.trim()) this.emit({ kind: 'text', text: it.text }); break;
      case 'commandExecution': this.emit({ kind: 'tool_result', toolUseId: it.id, isError: it.status !== 'completed' || (it.exitCode ?? 0) !== 0, text: clip(it.aggregatedOutput || `(exit ${it.exitCode ?? '?'})`, 4000) }); break;
      case 'fileChange': this.emit({ kind: 'tool_result', toolUseId: it.id, isError: it.status !== 'completed', text: it.status }); break;
      case 'mcpToolCall':
        this.emit({ kind: 'tool', id: it.id, name: `${it.server} · ${it.tool}`, summary: it.tool, input: clip(it.arguments) });
        this.emit({ kind: 'tool_result', toolUseId: it.id, isError: it.status !== 'completed', text: clip(it.error?.message || it.result?.content?.map((c) => c.text || `[${c.type}]`).join('\n') || it.status) }); break;
      case 'webSearch':
        this.emit({ kind: 'tool', id: it.id, name: 'Web search', summary: it.query || 'Search', input: it.query || '' });
        this.emit({ kind: 'tool_result', toolUseId: it.id, isError: false, text: 'done' }); break;
    }
  }
}
