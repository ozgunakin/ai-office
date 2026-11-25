// Tek görünüm: uygulamanın kaydı + uygulama dışında yazılanlar.
// Uygulama, kendi başlattığı turları (özetlemeden önceki tam geçmiş dahil) veritabanında tutar. Aynı oturum Terminal, VS Code,
// Claude masaüstü ya da elle `claude --resume` ile devam ettirilirse o mesajlar sadece sağlayıcının geçmiş dosyasındadır.
// Oturum açılınca dosya okunur; uygulamada olmayan mesajlar bulunur, hemen öncesindeki ortak mesajın arkasına yerleştirilir
// ve aramaya eklenir. Dosyaya yazılmaz.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { accountsRepo, eventsRepo, externalRepo, sessionsRepo } from './db.js';
import { clip } from './live.js';
import { isNoiseText, isProviderContext, previewText } from './text.js';
import { claudeTranscript } from './runners/claude.js';

const hash = (t) => crypto.createHash('sha1').update(String(t ?? '').trim()).digest('hex').slice(0, 16);
export function evKey(e) {
  switch (e.kind) {
    case 'tool': return e.id ? `tool:${e.id}` : null;
    case 'tool_result': return e.toolUseId ? `res:${e.toolUseId}` : null;
    case 'text': return `text:${hash(e.text)}`;
    case 'user': return `user:${hash(e.text)}`;
    default: return null;
  }
}
const COMPACTED = /^This session is being continued from a previous conversation/;
const ATTACHED = /^(?:\s*<attachment name="[^"]*"[^>]*>[\s\S]*?<\/attachment>|\s*<image\b[^>]*>\s*<\/image>)+\s*/;

/** Codex'in oturum dosyası: <CODEX_HOME>/sessions/YYYY/MM/DD/rollout-…-<thread>.jsonl */
function codexRollout(account, threadId) {
  const root = path.join(account.config_dir || path.join(os.homedir(), '.codex'), 'sessions');
  const desc = (d) => { try { return fs.readdirSync(d).sort().reverse(); } catch { return []; } };
  for (const y of desc(root)) for (const m of desc(path.join(root, y))) for (const d of desc(path.join(root, y, m))) {
    const f = desc(path.join(root, y, m, d)).find((x) => x.endsWith(`${threadId}.jsonl`));
    if (f) return path.join(root, y, m, d, f);
  }
  return null;
}
function codexTranscript(account, threadId) {
  const file = codexRollout(account, threadId);
  if (!file) return null;
  const out = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    let d;
    try { d = JSON.parse(line); } catch { continue; }
    const p = d?.payload;
    if (d?.type !== 'response_item' || p?.type !== 'message' || !['user', 'assistant'].includes(p.role)) continue;
    const text = (p.content || []).map((c) => c.text || '').join('').trim();
    if (!text || (p.role === 'user' && isProviderContext(text))) continue;
    out.push({ kind: p.role === 'user' ? 'user' : 'text', text: clip(text, 20000) });
  }
  return out;
}

/** Sağlayıcının geçmiş dosyasındaki olaylar (sırayla); okunamazsa null */
async function providerEvents(s) {
  const a = accountsRepo.get(s.account_id);
  if (!a || !s.provider_sid) return null;
  if (s.provider === 'claude') return (await claudeTranscript(a, s.provider_sid, s.cwd || undefined)).flat();
  if (s.provider === 'openai') return codexTranscript(a, s.provider_sid);
  return null;
}

/** Dosyada olup uygulamada olmayan mesajları bul ve kaydet. Yeni bulunan sayısını döner. */
export async function discoverExternal(s) {
  const events = await providerEvents(s).catch(() => null);
  if (!events?.length) return 0;
  const mine = eventsRepo.list(s.id);
  const known = new Set(mine.map(evKey).filter(Boolean));
  const ext = externalRepo.list(s.id);
  for (const x of ext) known.add(x.key);
  // Uygulamanın gönderdiği ilk mesajın başında hafıza bloğu olabilir (Codex): sonu aynıysa aynı mesaj say
  const myUserTexts = mine.filter((e) => e.kind === 'user').map((e) => e.text.trim()).filter(Boolean);
  const isKnown = (e, k) => known.has(k) || (e.kind === 'user' && myUserTexts.some((t) => e.text.trim().endsWith(t)));

  let ord = ext.length ? Math.max(...ext.map((x) => x.ord)) + 1 : 0;
  let last = null;
  let added = 0;
  let lastText = null;
  for (let e of events) {
    if (e.kind === 'user' && COMPACTED.test(e.text)) continue; // özetleme notu
    // Uygulamadan gönderilen eklerin modele giden kısmı (PDF metni, Codex'in resim etiketi) mesajın başında: karşılaştırmadan önce at
    if (e.kind === 'user' && ATTACHED.test(e.text)) { const t = e.text.replace(ATTACHED, ''); if (!t.trim()) continue; e = { ...e, text: t }; }
    const k = evKey(e);
    if (!k) continue;
    if (isKnown(e, k)) { last = k; continue; }
    externalRepo.add(s.id, { key: k, anchor: last, ord: ord++, data: e });
    known.add(k);
    last = k;
    added++;
    if (e.kind === 'text' && !isNoiseText(e.text)) lastText = e.text;
  }
  // AI Office'in oturumu dışarıda devam ettiyse listede en üste çıksın; baştan dışarıda açılmış oturumun zamanını tarama (places.js) yönetir
  if (added) sessionsRepo.update(s.id, lastText ? { last: previewText(lastText) } : { status: s.status }, { touch: s.origin === 'office' });
  return added;
}

/** Görüntülenecek olaylar: uygulamanın kaydı + dışarıda yazılanlar, doğru yerlerinde ve önlerinde bir notla */
export function mergedEvents(sid, mine) {
  // Also hide context imported before this filter existed, without deleting history.
  const ext = externalRepo.list(sid).filter((x) => !(x.data.kind === 'user' && isProviderContext(x.data.text)));
  if (!ext.length) return mine;
  const out = [...mine];
  const extKeys = new Set(ext.map((x) => x.key));
  const posOf = (key) => { for (let i = out.length - 1; i >= 0; i--) if (out[i]._key === key || evKey(out[i]) === key) return i; return -1; };
  let noted = false;
  for (const x of ext) {
    const at = x.anchor ? posOf(x.anchor) : -1;
    const ev = { ...x.data, _key: x.key, external: true, ts: x.found_at };
    if (!x.anchor || !extKeys.has(x.anchor)) noted = false; // dışarıdaki yeni bir parçanın başı
    // Not, parçadaki ilk gerçek mesajın ya da araç çağrısının önüne (sadece komut sonucuysa not yok)
    const note = !noted && x.data.kind !== 'tool_result';
    if (note) noted = true;
    const items = note ? [{ kind: 'info', text: 'Written outside AI Office (Terminal, VS Code or the desktop app)', ts: x.found_at, _key: `note:${x.key}` }, ev] : [ev];
    if (at !== -1) { out.splice(at + 1, 0, ...items); continue; }
    // Önünde bilinen olay yok (dosyanın başı): bulunduğu andan sonra uygulamada yazılanların önüne. Sona koymak, masaüstünde başlayıp
    // sonra AI Office'ten devam eden oturumda eski konuşmayı yeni cevapların altına itiyordu (yeni cevaplar ekranda görünmüyordu).
    const later = out.findIndex((e) => e.seq && e.ts > x.found_at);
    if (later === -1) out.push(...items); else out.splice(later, 0, ...items);
  }
  return out.map(({ _key, ...e }) => e);
}
