// Mesaj kuyruğu: ajan çalışırken yazılan mesajlar sırayla, tur bitince tek tek gönderilir.
// Kuyruk sunucuda durur (sayfa kapansa da, telefondan yazılsa da çalışır). Gönderim normal mesajla aynı yoldan gider
// (sağlayıcıdan bağımsız: Claude, Codex, Gemini, Kimi). Onay beklerken gönderilmez; hata, kullanım limiti, kullanıcının
// Stop'u, oturumun kapanması ya da AI Office'in yeniden başlaması kuyruğu durdurur ("paused"); kullanıcı devam ettirir.
import crypto from 'node:crypto';
import { db, now, sessionsRepo } from './db.js';
import { broadcastBoard, live, statusHooks } from './live.js';

db.exec(`
  CREATE TABLE IF NOT EXISTS queue (
    id          TEXT PRIMARY KEY,
    session_id  TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    text        TEXT NOT NULL,
    attachments TEXT NOT NULL DEFAULT '[]', -- takeUploads'un kısa bilgileri (id, ad, tür, boy)
    position    REAL NOT NULL,
    created_at  INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS queue_session ON queue(session_id, position);
  CREATE TABLE IF NOT EXISTS queue_paused (
    session_id  TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    reason      TEXT NOT NULL,              -- restart | stopped | error | limited | closed | moved | failed
    at          INTEGER NOT NULL
  );
`);

export const QUEUE_MAX = 20; // oturum başına
export const QUEUE_TEXT_MAX = 100_000;
const BUSY = ['running', 'waiting'];
// Her oturum kartında okunur (publicSession): hazır sorgular
const countQ = db.prepare('SELECT COUNT(*) n FROM queue WHERE session_id = ?');
const pausedQ = db.prepare('SELECT reason FROM queue_paused WHERE session_id = ?');
const row = (r) => r && { id: r.id, session_id: r.session_id, text: r.text, attachments: JSON.parse(r.attachments || '[]'), position: r.position, created_at: r.created_at };

export const queueRepo = {
  list: (sid) => db.prepare('SELECT * FROM queue WHERE session_id = ? ORDER BY position, created_at').all(String(sid)).map(row),
  get: (id) => row(db.prepare('SELECT * FROM queue WHERE id = ?').get(String(id))),
  count: (sid) => countQ.get(String(sid)).n,
  paused: (sid) => pausedQ.get(String(sid))?.reason || null,
  add(sid, text, attachments = []) {
    const last = db.prepare('SELECT MAX(position) p FROM queue WHERE session_id = ?').get(sid).p;
    const r = { id: crypto.randomBytes(6).toString('hex'), session_id: sid, text, attachments: JSON.stringify(attachments), position: (last ?? 0) + 1, created_at: now() };
    db.prepare('INSERT INTO queue (id, session_id, text, attachments, position, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(r.id, r.session_id, r.text, r.attachments, r.position, r.created_at);
    return row(r);
  },
  /** Silineni yerine geri koy (Undo): aynı id ve sıra */
  restore(r) {
    db.prepare('INSERT OR REPLACE INTO queue (id, session_id, text, attachments, position, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(r.id, r.session_id, r.text, JSON.stringify(r.attachments || []), r.position, r.created_at || now());
    return this.get(r.id);
  },
  setText: (id, text) => db.prepare('UPDATE queue SET text = ? WHERE id = ?').run(text, String(id)),
  remove: (id) => db.prepare('DELETE FROM queue WHERE id = ?').run(String(id)),
  /** Verilen sıraya göre 1, 2, 3…; listede olmayanlar sonda eski sıralarıyla kalır */
  reorder(sid, ids) {
    const cur = this.list(sid);
    const known = new Set(cur.map((r) => r.id));
    const order = [...new Set(ids.map(String))].filter((id) => known.has(id));
    for (const r of cur) if (!order.includes(r.id)) order.push(r.id);
    const up = db.prepare('UPDATE queue SET position = ? WHERE id = ?');
    order.forEach((id, i) => up.run(i + 1, id));
  },
  pause(sid, reason) { db.prepare('INSERT OR IGNORE INTO queue_paused (session_id, reason, at) VALUES (?, ?, ?)').run(sid, reason, now()); },
  unpause: (sid) => db.prepare('DELETE FROM queue_paused WHERE session_id = ?').run(String(sid)),
};

// AI Office yeniden başladı: kuyrukta bekleyenler kendiliğinden gitmesin, kullanıcı devam ettirsin
db.prepare(`INSERT OR IGNORE INTO queue_paused (session_id, reason, at) SELECT DISTINCT session_id, 'restart', ? FROM queue`).run(now());

/** War Room kartı ve oturum listesi için: kaç mesaj sırada, duruyorsa neden */
export function queueInfo(sid) {
  const n = queueRepo.count(sid);
  return n ? { queued: n, queue_paused: queueRepo.paused(sid) } : { queued: 0, queue_paused: null };
}

let sender = null; // (sessionId, text, attachments) => seq; index.js normal gönderim yolunu verir
const pumping = new Set(); // gönderilmekte olan
const hold = new Set();    // "şimdi gönder" sürerken (durdur + gönder) tur sonu kuyruğu tetiklemesin

/** Kuyruk değişti: panolar (War Room kartı) ve açık oturum sayfası (gömülü bölme dahil) tazelensin */
function changed(sid) {
  if (!queueRepo.count(sid)) queueRepo.unpause(sid); // boş kuyruk durmuş sayılmaz
  const info = queueInfo(sid);
  broadcastBoard({ type: 'queue', id: sid, ...info });
  const l = live.get(sid);
  if (l && !l.closed) l.emit({ kind: 'queue', ...info }, { persist: false });
}

function pause(sid, reason) {
  if (!queueRepo.count(sid)) return;
  queueRepo.pause(sid, reason);
  changed(sid);
}

/** Sıradaki mesajı gönder: oturum boştaysa, kuyruk durmamışsa ve şu an başka gönderim yoksa */
export async function pump(sid) {
  if (!sender || pumping.has(sid) || hold.has(sid) || queueRepo.paused(sid)) return false;
  const l = live.get(sid);
  if (l && BUSY.includes(l.status)) return false;
  const s = sessionsRepo.get(sid);
  if (!s) return false;
  if (s.moved_to) { pause(sid, 'moved'); return false; }
  const next = queueRepo.list(sid)[0];
  if (!next) return false;
  pumping.add(sid);
  queueRepo.remove(next.id);
  try {
    await sender(sid, next.text, next.attachments);
  } catch (e) {
    queueRepo.restore(next); // gönderilemedi: başa geri koy ve dur
    queueRepo.pause(sid, 'failed');
    console.error('queue: send failed', e?.message || e);
  } finally {
    pumping.delete(sid);
    changed(sid);
  }
  return true;
}

// Tur sonu: normal biterse sıradaki gider; hata/limit/kapanma kuyruğu durdurur. Onay beklerken (waiting) bir şey olmaz.
statusHooks.add((l, prev, status) => {
  const sid = l.id;
  if (hold.has(sid) || !BUSY.includes(prev)) return;
  if (status === 'idle') setImmediate(() => pump(sid).catch(() => {}));
  else if (['error', 'limited', 'closed'].includes(status)) pause(sid, status);
});

export function enqueue(sid, text, attachments = []) {
  const t = String(text ?? '').trim();
  if (!t && !attachments.length) throw Object.assign(new Error('Empty message'), { status: 400 });
  if (t.length > QUEUE_TEXT_MAX) throw Object.assign(new Error('Message is too long'), { status: 400 });
  if (queueRepo.count(sid) >= QUEUE_MAX) throw Object.assign(new Error(`Up to ${QUEUE_MAX} queued messages`), { status: 400 });
  const r = queueRepo.add(sid, t, attachments);
  changed(sid);
  // Tur bu arada bittiyse beklemeden gider
  setImmediate(() => pump(sid).catch(() => {}));
  return r;
}

/** Kullanıcı Stop'a bastı ya da oturum yeni sürüme taşınıyor: tur sonu sıradaki gitmesin */
export function queueStopped(sid, reason = 'stopped') { pause(sid, reason); }

const settle = async (sid, ms) => {
  const end = Date.now() + ms;
  while (Date.now() < end && BUSY.includes(live.get(sid)?.status)) await new Promise((r) => setTimeout(r, 100));
};

/** Şimdi gönder: çalışan turu durdur, bu mesajı hemen gönder (kuyruğun geri kalanı bu tur bitince sürer) */
export async function sendNow(sid, text, attachments = []) {
  hold.add(sid);
  try {
    const l = live.get(sid);
    if (l && BUSY.includes(l.status)) {
      await l.interrupt().catch(() => {});
      await settle(sid, 8000);
    }
    return await sender(sid, text, attachments);
  } finally {
    hold.delete(sid);
  }
}

export function resumeQueue(sid) {
  queueRepo.unpause(sid);
  changed(sid);
  setImmediate(() => pump(sid).catch(() => {}));
}

/** HTTP uçları; index.js tek satırla bağlar */
export function queueRoutes(app, { wrap, fail, send, takeUploads }) {
  sender = send;
  const sessionOf = (id) => { const s = sessionsRepo.get(id); if (!s) throw fail(404, 'Session not found'); return s; };
  const itemOf = (id) => { const r = queueRepo.get(id); if (!r) throw fail(404, 'This message is no longer in the queue'); return r; };
  const state = (sid) => ({ items: queueRepo.list(sid), paused: queueRepo.paused(sid) });

  app.get('/api/sessions/:id/queue', wrap(async (req, res) => res.json(state(sessionOf(req.params.id).id))));
  app.post('/api/sessions/:id/queue', wrap(async (req, res) => {
    const s = sessionOf(req.params.id);
    const item = enqueue(s.id, req.body?.text, takeUploads(req.body?.attachments));
    res.json({ item, ...state(s.id) });
  }));
  app.post('/api/sessions/:id/queue/restore', wrap(async (req, res) => {
    const s = sessionOf(req.params.id), r = req.body?.item;
    if (!r?.id || typeof r.text !== 'string') throw fail(400, 'Nothing to restore');
    queueRepo.restore({ ...r, session_id: s.id, text: r.text.slice(0, QUEUE_TEXT_MAX), position: Number(r.position) || 0 });
    changed(s.id);
    res.json(state(s.id));
  }));
  app.post('/api/sessions/:id/queue/order', wrap(async (req, res) => {
    const s = sessionOf(req.params.id);
    queueRepo.reorder(s.id, [].concat(req.body?.ids || []));
    changed(s.id);
    res.json(state(s.id));
  }));
  app.post('/api/sessions/:id/queue/resume', wrap(async (req, res) => {
    const s = sessionOf(req.params.id);
    resumeQueue(s.id);
    res.json(state(s.id));
  }));
  // Şimdi gönder: kuyruktaki bir mesaj ({id}) ya da mesaj kutusundaki yazı ({text, attachments})
  app.post('/api/sessions/:id/queue/now', wrap(async (req, res) => {
    const s = sessionOf(req.params.id);
    let text, atts;
    if (req.body?.id) {
      const r = itemOf(req.body.id);
      if (r.session_id !== s.id) throw fail(400, 'Wrong session');
      queueRepo.remove(r.id);
      ({ text, attachments: atts } = r);
      changed(s.id);
    } else {
      text = String(req.body?.text || '').trim();
      atts = takeUploads(req.body?.attachments);
      if (!text && !atts.length) throw fail(400, 'Empty message');
    }
    const seq = await sendNow(s.id, text, atts);
    res.json({ seq, ...state(s.id) });
  }));
  app.patch('/api/queue/:qid', wrap(async (req, res) => {
    const r = itemOf(req.params.qid);
    const t = String(req.body?.text ?? '').trim();
    if (!t && !r.attachments.length) throw fail(400, 'Write something, or remove it from the queue');
    queueRepo.setText(r.id, t.slice(0, QUEUE_TEXT_MAX));
    changed(r.session_id);
    res.json(state(r.session_id));
  }));
  app.delete('/api/queue/:qid', wrap(async (req, res) => {
    const r = itemOf(req.params.qid);
    queueRepo.remove(r.id);
    changed(r.session_id);
    res.json({ removed: r, ...state(r.session_id) });
  }));
}
