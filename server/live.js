// Canlı oturumlar: olayları numaralar, veritabanına yazar, tarayıcılara SSE ile yayınlar.
import { eventsRepo, sessionsRepo } from './db.js';
import { isNoiseText, isUsageLimit, previewText } from './text.js';

export const live = new Map(); // sessionId -> LiveSession
export const liveWatchers = new Set(); // yeni canlanan oturumu duymak isteyenler (4'lü görünümün ortak akışı)
const watchers = new Set(); // ofis panosu: oturum durum değişiklikleri
export const turnHooks = new Set(); // her kullanıcı mesajında çağrılır (changes.js: tur başı anlık görüntüsü); (canlı oturum, seq)
export const statusHooks = new Set(); // (oturum, önceki durum, yeni durum): ör. mesaj kuyruğu tur sonunu buradan duyar
export const eventHooks = new Set(); // (canlı oturum, olay): her olaydan sonra; ör. page-versions.js yazılan HTML'in kopyasını alır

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
    // İzleyicilere oturum tamamen kurulunca haber ver (alt sınıfın alanları hazır olsun); arada yazılanlar startSeq'ten itibaren gönderilir
    this.startSeq = this.seq;
    queueMicrotask(() => { for (const w of liveWatchers) { try { w(this); } catch { /* izleyici kapandı */ } } });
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
    // Önizleme yalnızca asistanın metniyle değişir (komut, hata, onay satırları değil); ilk mesajda kullanıcının isteği görünür
    const last = e.kind === 'text' ? (isNoiseText(e.text) ? '' : previewText(e.text)) : e.kind === 'user' && !sessionsRepo.get(this.id)?.last ? previewText(e.text || (e.attachments || []).map((a) => a.name).join(', ')) : '';
    // War Room: oturumun son adımı (komut, onay, metin) kutuda canlı görünür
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
    // Durum değişikliği "yeni bir şey oldu" değildir: boşta kapanma (30 dk) ya da yeniden başlatma updated_at'i ileri alıp "New reply" gösteriyordu.
    // Cevap, onay, hata zaten kendi olaylarıyla (emit) zamanı günceller.
    sessionsRepo.update(this.id, { status }, { touch: false });
    // Durum olayları kalıcı değil: geçmişi açınca canlı durum ayrıca gelir
    this.emit({ kind: 'status', status }, { persist: false });
    broadcastBoard({ type: 'session', id: this.id, status });
    for (const f of statusHooks) { try { f(this, prev, status); } catch (e) { console.error(e); } }
  }

  /** Kullanıcı mesajı; ekler (attachments.js) sadece kısa bilgileriyle (id, ad, tür, boy) olayda durur */
  userMessage(text, attachments = []) {
    this.usageLimited = false;
    this.lastActivity = Date.now();
    const e = this.emit({ kind: 'user', text, ...(attachments.length ? { attachments } : {}) });
    for (const h of turnHooks) { try { h(this, e.seq); } catch { /* anlık görüntü turu etkilemez */ } }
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
