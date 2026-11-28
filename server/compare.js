// Compare: aynı soru birden çok modele (2–4 hesap/model). Her model normal bir oturum; oturumlar bir gruba bağlı (sessions.compare_id).
// "Continue with this": seçilen oturum gruptan çıkar ve normal devam eder, diğerleri arşivlenir (Undo'lu). Model kendiliğinden çağrılmaz.
import crypto from 'node:crypto';
import { db, eventsRepo, now, sessionsRepo } from './db.js';
import { trackFeature } from './telemetry.js';

db.exec(`CREATE TABLE IF NOT EXISTS compare_groups (
  id          TEXT PRIMARY KEY,
  title       TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  chosen      TEXT                       -- "Continue with this" ile seçilen oturum (null = karşılaştırma sürüyor)
)`);
if (!db.prepare('PRAGMA table_info(sessions)').all().some((c) => c.name === 'compare_id')) db.exec('ALTER TABLE sessions ADD COLUMN compare_id TEXT');

export const MIN_PICKS = 2, MAX_PICKS = 4;
// Code modunda karşılaştırma sadece okur: aynı klasörde yazan modeller birbirinin değişikliklerini ezer
export const READ_ONLY = { claude: 'plan', openai: 'read-only', gemini: 'plan', kimi: 'plan' };

export const compareRepo = {
  get: (id) => db.prepare('SELECT * FROM compare_groups WHERE id = ?').get(id) || null,
  insert(title) {
    const id = crypto.randomUUID();
    db.prepare('INSERT INTO compare_groups (id, title, created_at) VALUES (?, ?, ?)').run(id, title, now());
    return compareRepo.get(id);
  },
  /** Gruba bağlı oturumlar (arşivliler dahil), açılış sırasıyla */
  members: (id) => db.prepare('SELECT * FROM sessions WHERE compare_id = ? ORDER BY created_at, rowid').all(id),
  link: (sid, gid) => db.prepare('UPDATE sessions SET compare_id = ? WHERE id = ?').run(gid, sid),
  setChosen: (id, sid) => db.prepare('UPDATE compare_groups SET chosen = ? WHERE id = ?').run(sid, id),
};

/** Seçimler: 2–4 farklı hesap+model; aynı hesap farklı modelle iki kez seçilebilir */
export function cleanPicks(picks) {
  const out = [], seen = new Set();
  for (const p of [].concat(picks || [])) {
    const account_id = String(p?.account_id || '');
    const model = p?.model ? String(p.model).slice(0, 80) : null;
    const key = `${account_id}|${model || ''}`;
    if (!account_id || seen.has(key)) continue;
    seen.add(key); out.push({ account_id, model });
  }
  return out;
}

/** Sütun altındaki bilgi: son turun süresi (son kullanıcı mesajından sonraki sonuca kadar), token ve maliyet oturumdan */
export function lastTurnMs(sid) {
  const u = db.prepare("SELECT ts, seq FROM events WHERE session_id = ? AND kind = 'user' ORDER BY seq DESC LIMIT 1").get(sid);
  if (!u) return null;
  const r = db.prepare("SELECT ts FROM events WHERE session_id = ? AND kind = 'result' AND seq > ? ORDER BY seq LIMIT 1").get(sid, u.seq);
  return r ? Math.max(0, r.ts - u.ts) : null;
}

/**
 * Uçlar. deps: index.js'teki ortak yardımcılar (oturum açma yolu aynı: createSession).
 */
export function mountCompare(app, { wrap, fail, createSession, publicSession, ensureLive, takeUploads, live, broadcastBoard, accountsRepo, titleFrom }) {
  const group = (id) => { const g = compareRepo.get(id); if (!g) throw fail(404, 'Comparison not found'); return g; };

  app.post('/api/compare', wrap(async (req, res) => {
    const b = req.body || {};
    const picks = cleanPicks(b.picks);
    if (picks.length < MIN_PICKS) throw fail(400, `Pick at least ${MIN_PICKS} models to compare`);
    if (picks.length > MAX_PICKS) throw fail(400, `Up to ${MAX_PICKS} models at once`);
    const mode = b.mode === 'agent' ? 'agent' : 'chat';
    const msg = String(b.text || '').trim();
    if (!msg && ![].concat(b.attachments || []).length) throw fail(400, 'Write a first message');
    for (const p of picks) { const a = accountsRepo.get(p.account_id); if (!a || !a.enabled) throw fail(400, 'Pick enabled accounts'); }
    const title = String(b.title || '').replace(/\s+/g, ' ').trim().slice(0, 120) || titleFrom(msg || 'Compare');
    const g = compareRepo.insert(title);
    const ids = [];
    trackFeature('compare');
    for (const p of picks) {
      const a = accountsRepo.get(p.account_id);
      try {
        const r = await createSession({ account_id: a.id, model: p.model, mode, cwd: b.cwd, permission: mode === 'agent' ? READ_ONLY[a.provider] : null, text: msg, title, attachments: b.attachments, project_id: b.project_id },
          { after: (s) => compareRepo.link(s.id, g.id), quiet: true });
        ids.push(r.id);
      } catch (e) {
        if (!ids.length) { db.prepare('DELETE FROM compare_groups WHERE id = ?').run(g.id); throw e; }
        // Biri açılamadıysa diğerleri sürer; hangisinin açılmadığı cevapta
        ids.push(null);
      }
    }
    broadcastBoard({ type: 'new' });
    res.json({ id: g.id, sessions: ids.filter(Boolean), failed: ids.filter((x) => !x).length });
  }));

  app.get('/api/compare/:id', wrap(async (req, res) => {
    const g = group(req.params.id);
    res.json({ group: g, sessions: compareRepo.members(g.id).map((s) => ({ ...publicSession(s), turn_ms: lastTurnMs(s.id) })) });
  }));

  // Ortak mesaj kutusu: hepsine ya da tek modele
  app.post('/api/compare/:id/messages', wrap(async (req, res) => {
    const g = group(req.params.id);
    const msg = String(req.body?.text || '').trim();
    if (!msg && ![].concat(req.body?.attachments || []).length) throw fail(400, 'Empty message');
    const to = req.body?.to && req.body.to !== 'all' ? String(req.body.to) : null;
    const targets = compareRepo.members(g.id).filter((s) => !s.archived && (!to || s.id === to));
    if (!targets.length) throw fail(400, 'No model to send to');
    const sent = [];
    for (const s of targets) {
      const l = await ensureLive(s);
      sent.push({ id: s.id, seq: l.send(msg, takeUploads(req.body?.attachments)) });
    }
    res.json({ sent });
  }));

  // Continue with this: diğerleri durur ve arşivlenir; seçilen oturum gruptan çıkar (listelerde normal oturum olur)
  app.post('/api/compare/:id/choose', wrap(async (req, res) => {
    const g = group(req.params.id);
    const ms = compareRepo.members(g.id);
    const pick = ms.find((s) => s.id === req.body?.id);
    if (!pick) throw fail(400, 'That session is not in this comparison');
    const archived = [];
    for (const s of ms) {
      if (s.id === pick.id || s.archived) continue;
      const l = live.get(s.id);
      if (l && ['running', 'waiting'].includes(l.status)) await l.interrupt().catch(() => {});
      sessionsRepo.setFlags(s.id, { archived: 1, pinned: 0 });
      archived.push(s.id);
    }
    compareRepo.link(pick.id, null);
    compareRepo.setChosen(g.id, pick.id);
    broadcastBoard({ type: 'new' });
    res.json({ ok: true, chosen: pick.id, archived });
  }));

  // Undo: arşivlenenler geri, seçilen oturum yine gruba
  app.post('/api/compare/:id/unchoose', wrap(async (req, res) => {
    const g = group(req.params.id);
    if (g.chosen) compareRepo.link(g.chosen, g.id);
    for (const id of [].concat(req.body?.archived || [])) {
      const s = sessionsRepo.get(String(id));
      if (s?.compare_id === g.id) sessionsRepo.setFlags(s.id, { archived: 0 });
    }
    compareRepo.setChosen(g.id, null);
    broadcastBoard({ type: 'new' });
    res.json({ ok: true });
  }));

  // Archive all (ve Undo: on=false). Çalışanlar önce durur.
  app.post('/api/compare/:id/archive', wrap(async (req, res) => {
    const g = group(req.params.id);
    const on = req.body?.on !== false;
    const ids = on ? compareRepo.members(g.id).filter((s) => !s.archived).map((s) => s.id) : [].concat(req.body?.ids || []).map(String);
    for (const id of ids) {
      const s = sessionsRepo.get(id);
      if (!s || s.compare_id !== g.id) continue;
      if (on) { const l = live.get(id); if (l && ['running', 'waiting'].includes(l.status)) await l.interrupt().catch(() => {}); }
      sessionsRepo.setFlags(id, on ? { archived: 1, pinned: 0 } : { archived: 0 });
    }
    broadcastBoard({ type: 'new' });
    res.json({ ok: true, ids });
  }));
}
