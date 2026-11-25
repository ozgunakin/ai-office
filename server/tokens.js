// Harcanan tokenler (Home): araçların kendi kayıtlarından okunur, model çağrısı yok.
// Claude Code her cevabın token sayısını ~/.claude/projects/**/*.jsonl'a, Codex her turunkini ~/.codex/sessions/**/*.jsonl'a yazar;
// oturum nerede açılmış olursa olsun (Terminal, VS Code, AI Office) sayılır. Değişmeyen dosya yeniden okunmaz.
// Önbellekten okunan tokenler ayrı tutulur: Claude'da günde yüz milyonlarca olup asıl harcamayı (yeni girdi + çıktı) gölgeliyor.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const TOKEN_DAYS = 14;
const files = new Map(); // dosya -> { size, mtime, rows: [{ k, ts, model, cwd, fresh, cache, out }] }

/** Gün anahtarı yerel saate göre (Home'daki günlerle aynı) */
export const dayKey = (t) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

/** Model ailesi: grafikte renk */
export function family(model = '') {
  const m = String(model).toLowerCase();
  if (m.includes('opus')) return 'opus';
  if (m.includes('sonnet')) return 'sonnet';
  if (m.includes('haiku')) return 'haiku';
  if (m.includes('fable')) return 'fable';
  if (m.includes('gemini')) return 'gemini';
  if (m.includes('kimi')) return 'kimi';
  if (/gpt|codex|^o\d|luna/.test(m)) return 'gpt';
  return 'other';
}

function walk(dir, since, out = []) {
  let list;
  try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of list) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, since, out);
    else if (e.name.endsWith('.jsonl')) { try { const st = fs.statSync(p); if (st.mtimeMs >= since) out.push({ p, st }); } catch { /* silindi */ } }
  }
  return out;
}

/** Claude Code kaydı: her asistan cevabında message.usage; aynı cevap birkaç satırda tekrar edebilir (k ile ayıklanır) */
export function parseClaude(text) {
  const rows = [];
  let cwd = null;
  for (const l of text.split('\n')) {
    if (!l.includes('"usage"')) continue;
    let d;
    try { d = JSON.parse(l); } catch { continue; }
    const m = d.message;
    if (d.type !== 'assistant' || !m?.usage) continue;
    cwd = d.cwd || cwd;
    const u = m.usage;
    rows.push({
      k: `c:${m.id}:${d.requestId || ''}`, ts: Date.parse(d.timestamp), model: m.model, cwd,
      fresh: (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0), cache: u.cache_read_input_tokens || 0, out: u.output_tokens || 0,
    });
  }
  return rows;
}

/** Codex kaydı: token_count olayında son turun kullanımı; aynı toplam tekrar gelirse sayılmaz. Model turn_context'ten, klasör session_meta'dan. */
export function parseCodex(text, file = '') {
  const rows = [];
  let model = null, cwd = null, prev = null, n = 0;
  for (const l of text.split('\n')) {
    if (!l.includes('token_count') && !l.includes('turn_context') && !l.includes('session_meta')) continue;
    let d;
    try { d = JSON.parse(l); } catch { continue; }
    const p = d.payload || {};
    if (d.type === 'session_meta') { cwd = p.cwd || cwd; continue; }
    if (d.type === 'turn_context') { model = p.model || model; cwd = p.cwd || cwd; continue; }
    const info = p.type === 'token_count' ? p.info : null;
    const u = info?.last_token_usage;
    if (!u) continue;
    const total = info.total_token_usage?.total_tokens;
    if (total != null && total === prev) continue;
    prev = total;
    const cached = u.cached_input_tokens || 0;
    rows.push({ k: `x:${file}:${n++}`, ts: Date.parse(d.timestamp), model, cwd, fresh: Math.max(0, (u.input_tokens || 0) - cached), cache: cached, out: u.output_tokens || 0 });
  }
  return rows;
}

async function rowsOf(p, st, kind) {
  const c = files.get(p);
  if (c && c.size === st.size && c.mtime === st.mtimeMs) return c.rows;
  let text = '';
  try { text = await fs.promises.readFile(p, 'utf8'); } catch { return []; } // dosya dosya beklenir: ilk tarama (~2 sn) sunucuyu kilitlemez
  const rows = kind === 'claude' ? parseClaude(text) : parseCodex(text, p);
  files.set(p, { size: st.size, mtime: st.mtimeMs, rows });
  return rows;
}

/**
 * Son 14 günün tokenleri: gün başına model ailesine göre, bugün ve bu hafta toplamları, bu hafta en çok harcayan projeler.
 * dirs: { claude: [config klasörleri], codex: [CODEX_HOME'lar] }; resolve(cwd) → proje id ya da null.
 */
export async function tokenUsage({ dirs, resolve = () => null, now = Date.now() } = {}) {
  const start = new Date(now); start.setHours(0, 0, 0, 0); start.setDate(start.getDate() - (TOKEN_DAYS - 1));
  const since = start.getTime();
  const week = since + (TOKEN_DAYS - 7) * 864e5;
  const today = dayKey(now);
  const seen = new Set();
  const days = new Map();
  const sum = () => ({ fresh: 0, cache: 0, out: 0 });
  const tot = { today: sum(), week: sum() };
  const projects = new Map();
  const pid = new Map();
  const add = (o, r) => { o.fresh += r.fresh; o.cache += r.cache; o.out += r.out; };
  const list = [
    ...dirs.claude.flatMap((d) => walk(path.join(d, 'projects'), since).map((f) => ({ ...f, kind: 'claude' }))),
    ...dirs.codex.flatMap((d) => walk(path.join(d, 'sessions'), since).map((f) => ({ ...f, kind: 'codex' }))),
  ];
  for (const { p, st, kind } of list) {
    for (const r of await rowsOf(p, st, kind)) {
      if (!(r.ts >= since) || seen.has(r.k)) continue;
      seen.add(r.k);
      const d = dayKey(r.ts);
      const day = days.get(d) || days.set(d, { d, ...sum(), by: {} }).get(d);
      add(day, r);
      const f = family(r.model);
      day.by[f] = (day.by[f] || 0) + r.fresh + r.out;
      if (d === today) add(tot.today, r);
      if (r.ts >= week) {
        add(tot.week, r);
        if (!pid.has(r.cwd)) pid.set(r.cwd, (r.cwd && r.cwd !== os.homedir() && resolve(r.cwd)) || null);
        const id = pid.get(r.cwd);
        projects.set(id, (projects.get(id) || 0) + r.fresh + r.out);
      }
    }
  }
  // Silinen dosyaların önbelleği bırakılır
  const live = new Set(list.map((x) => x.p));
  for (const p of files.keys()) if (!live.has(p)) files.delete(p);
  return {
    days: [...days.values()].sort((a, b) => a.d.localeCompare(b.d)),
    today: tot.today, week: tot.week,
    weekByProject: [...projects].map(([p, n]) => ({ p, n })).sort((a, b) => b.n - a.n),
  };
}
