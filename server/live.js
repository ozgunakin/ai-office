// Live sessions: number events, write them to the database, broadcast to browsers via SSE.
import { eventsRepo, sessionsRepo } from './db.js';
import { isNoiseText, isUsageLimit, previewText } from './text.js';

export const live = new Map(); // sessionId -> LiveSession
export const liveWatchers = new Set(); // listeners for newly live sessions (the 4-pane view's shared stream)
const watchers = new Set(); // office board: session status changes
export const turnHooks = new Set(); // called on every user message (changes.js: turn-start snapshot); (live session, seq)
export const statusHooks = new Set(); // (session, previous status, new status): e.g. the message queue hears about turn end here
export const eventHooks = new Set(); // (live session, event): after every event; e.g. page-versions.js copies the HTML that was written

export function broadcastBoard(payload) {
  const line = `data: ${JSON.stringify(payload)}\n\n`;
  for (const res of watchers) res.write(line);
}
export function addBoardWatcher(res) { watchers.add(res); return () => watchers.delete(res); }

export function clip(v, n = 4000) {
  if (v == null) return '';
  const s = typeof v === 'string' ? v : JSON.stringify(v, null, 2);
  return s.length > n ? `${s.slice(0, n)}\n… (${s.length - n} more characters)` : s;
}

const IDLE_CLOSE_MS = 30 * 60 * 1000;


export class LiveSession {
  constructor(session, account) {
    this.id = session.id;
    this.session = session;
    this.account = account;
    this.status = 'idle';
    this.clients = new Set();
    this.seq = eventsRepo.nextSeq(session.id) - 1;
    this.lastActivity = Date.now();
    live.set(this.id, this);
    // Notify watchers once the session is fully set up (subclass fields ready); anything written meanwhile is sent from startSeq
    this.startSeq = this.seq;
    queueMicrotask(() => { for (const w of liveWatchers) { try { w(this); } catch { /* watcher closed */ } } });
    this.idleTimer = setInterval(() => {
      if (this.status === 'idle' && Date.now() - this.lastActivity > IDLE_CLOSE_MS) this.close('Closed after 30 minutes idle');
    }, 60_000);
  }

  emit(ev, { persist = true } = {}) {
    if (['error', 'text'].includes(ev.kind) && isUsageLimit(ev.message || ev.text)) {
      this.usageLimited = true;
      if (ev.kind === 'error') ev = { ...ev, kind: 'info', text: ev.message };
    }
    const e = { seq: ++this.seq, ts: Date.now(), ...ev };
    if (persist) eventsRepo.add(this.id, e);
    const line = `data: ${JSON.stringify(e)}\n\n`;
    for (const res of this.clients) res.write(line);
    for (const h of eventHooks) { try { h(this, e); } catch (er) { console.error(er); } }
    // The preview only changes with the assistant's text (not command, error or approval lines); on the first message the user's request shows
    const last = e.kind === 'text' ? (isNoiseText(e.text) ? '' : previewText(e.text)) : e.kind === 'user' && !sessionsRepo.get(this.id)?.last ? previewText(e.text || (e.attachments || []).map((a) => a.name).join(', ')) : '';
    // War Room: the session's last step (command, approval, text) shows live in the box
    const act = summarize(e);
    if (act) this.act = act;
    if (last) { sessionsRepo.update(this.id, { last }); broadcastBoard({ type: 'session', id: this.id, last, act }); }
    else if (act) { sessionsRepo.touch(this.id); broadcastBoard({ type: 'session', id: this.id, act }); }
    return e;
  }

  setStatus(status) {
    if (this.usageLimited && ['idle', 'closed', 'error'].includes(status)) status = 'limited';
    if (this.status === status) return;
    const prev = this.status;
    this.status = status;
    // A status change is not "something new happened": idle close (30 min) or restart used to move updated_at forward and show "New reply".
    // Replies, approvals and errors already update the time with their own events (emit).
    sessionsRepo.update(this.id, { status }, { touch: false });
    // Status events are not persisted: when history is opened the live status comes separately
    this.emit({ kind: 'status', status }, { persist: false });
    broadcastBoard({ type: 'session', id: this.id, status });
    for (const f of statusHooks) { try { f(this, prev, status); } catch (e) { console.error(e); } }
  }

  /** User message; attachments (attachments.js) stay in the event only as short info (id, name, type, size) */
  userMessage(text, attachments = []) {
    this.usageLimited = false;
    this.lastActivity = Date.now();
    const e = this.emit({ kind: 'user', text, ...(attachments.length ? { attachments } : {}) });
    for (const h of turnHooks) { try { h(this, e.seq); } catch { /* the snapshot does not affect the turn */ } }
    this.setStatus('running');
    return e.seq;
  }

  close(reason) {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.idleTimer);
    this.dispose?.();
    if (reason) this.emit({ kind: 'info', text: reason });
    if (!['error','limited'].includes(this.status)) this.setStatus('closed');
    for (const res of this.clients) res.end();
    this.clients.clear();
    live.delete(this.id);
  }
}

function summarize(e) {
  switch (e.kind) {
    case 'user': return `› ${(e.text.split('\n')[0] || (e.attachments || []).map((a) => a.name).join(', ')).slice(0, 160)}`;
    case 'text': return e.text.split('\n').find((l) => l.trim())?.slice(0, 160) || '';
    case 'tool': return `$ ${String(e.summary || e.name).slice(0, 160)}`;
    case 'permission': return `Needs approval: ${String(e.summary || e.toolName).slice(0, 140)}`;
    case 'error': return `Error: ${e.message.slice(0, 150)}`;
    default: return null;
  }
}
