// Memory Graph: hafızanın yapay zekâyla kurulan haritası. Projelerden bağımsız, konu temelli: çalışma alanları; içlerinde sistemler,
// kararlar, açık işler ve yapılanlar; alanlar ve öğeler arası ilişkiler (nedeniyle). Her öğe kaynağını gösterir (not ya da konuşma).
// Sadece kullanıcı Build / Refresh'e basınca, tek model çağrısı. Girdi: not dosyaları (her zaman) ve Shared memory açıksa konuşma parçaları;
// sırlar maskelenir. Sonuç AI Office'te saklanır (silinebilir görünüm önbelleği; bkz. AGENTS.md).
const NOTE_CHARS = 2500, NOTES_TOTAL = 60_000, CONV_PART = 400, CONVS_MAX = 160, INPUT_TOTAL = 140_000;
export const KINDS = ['system', 'decision', 'open', 'built'];

export const GRAPH_SYSTEM = `You build a map of a person's work from the notes their AI assistants keep and from excerpts of their past AI conversations.
Group the work by what it is about, not by folder or project. Output only one JSON object, no other text:
{"areas":[{"id":"a1","name":"…","summary":"…","status":"active|paused|done","project":"…|null","items":[{"id":"i1","name":"…","kind":"system|decision|open|built","detail":"…","date":"YYYY-MM-DD|null","sources":["n3","c12"]}]}],
 "links":[{"from":"a1 or i1","to":"a2 or i5","reason":"…"}]}
Rules:
- 4 to 10 areas, each a real line of work (a product, a system, a writing project, an investigation). Merge small related things.
- 3 to 8 items per area: system = a service, tool, database or codebase that matters; decision = something decided (with its date); open = work still open or a known problem; built = something made or shipped.
- name: short (at most 40 characters). summary: one or two sentences on what the area is and where it stands. detail: one sentence.
- Every item lists 1 to 3 source ids from the input (n… for notes, c… for conversations). Do not invent sources.
- project: the name of one of the listed projects when the area clearly belongs to it, else null.
- links: 3 to 12 meaningful relations between areas or items in different areas, each with a short reason. No obvious or duplicate links.
- Never include people's names, passwords, tokens or keys. Skip chit-chat and one-off questions.
- Write names, summaries and details in the language most of the sources are written in.`;

const clip = (s, n) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n)}…` : t; };
const day = (ms) => (ms ? new Date(ms).toISOString().slice(0, 10) : '?');

/**
 * Modele gidecek metin ve kaynak tablosu. `notes`: [{ path, label, text, mtime, project }], `convs`: [{ id, office_id, title, tool, cwd,
 * updated_at, first, last, project }] (yeniden eskiye), `projects`: [adlar]. `redact`: sır maskeleme. Dönen: { prompt, sources, counts }.
 */
export function graphInput({ notes = [], convs = [], projects = [], redact = (s) => s, home = '' }) {
  const short = (p) => (home && p?.startsWith(home) ? `~${p.slice(home.length)}` : p || '');
  const sources = {}, parts = [];
  let used = 0, nNotes = 0, nConvs = 0;
  parts.push(`Projects in AI Office: ${projects.length ? projects.join(', ') : '(none)'}`, '', '## Notes');
  for (const n of notes) {
    const body = clip(redact(n.text), NOTE_CHARS);
    if (!body || used + body.length > NOTES_TOTAL) continue;
    const id = `n${++nNotes}`;
    sources[id] = { kind: 'note', path: n.path, label: n.label || short(n.path), updated_at: n.mtime || null };
    parts.push(`[${id}] ${n.label || short(n.path)} · edited ${day(n.mtime)}${n.project ? ` · project ${n.project}` : ''}\n${body}`);
    used += body.length;
  }
  if (convs.length) parts.push('', '## Conversations (newest first; first request and last answer, cut)');
  for (const c of convs.slice(0, CONVS_MAX)) {
    const text = `${clip(redact(c.first), CONV_PART)}${c.last ? `\n→ ${clip(redact(c.last), CONV_PART)}` : ''}`;
    const line = `[c${nConvs + 1}] "${clip(redact(c.title), 100)}" · ${c.tool || '?'} · ${day(c.updated_at)} · ${short(c.cwd) || 'no folder'}${c.project ? ` · project ${c.project}` : ''}\n${text}`;
    if (used + line.length > INPUT_TOTAL) break;
    const id = `c${++nConvs}`;
    sources[id] = { kind: 'conv', id: c.id, office_id: c.office_id || null, title: clip(c.title, 120), tool: c.tool || null, updated_at: c.updated_at };
    parts.push(line);
    used += line.length;
  }
  return { prompt: parts.join('\n\n'), sources, counts: { notes: nNotes, conversations: nConvs, chars: used } };
}

/** Model cevabından JSON (``` çitleri ya da öncesindeki/sonrasındaki metin olsa da) */
export function extractJson(text) {
  const s = String(text || '');
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a < 0 || b <= a) throw new Error('The model did not return a map');
  try { return JSON.parse(s.slice(a, b + 1)); } catch { throw new Error('The map the model returned could not be read'); }
}

/**
 * Cevabı doğrula: bilinmeyen kaynak, tür ve bağlar atılır; kimlikler tekil; boş alanlar düşer. `sources`: graphInput'un tablosu.
 * Dönen grafikte kaynaklar çözülmüş haldedir (istemci tıklayınca notu ya da konuşmayı açar).
 */
export function cleanGraph(raw, sources, projects = []) {
  const known = new Set(projects);
  const ids = new Set();
  const uid = (v, p) => { let id = String(v || '').slice(0, 12) || p; while (ids.has(id)) id += '_'; ids.add(id); return id; };
  const src = (list) => [...new Set((Array.isArray(list) ? list : []).map(String))].filter((k) => sources[k]).slice(0, 3).map((k) => sources[k]);
  const date = (d) => (/^\d{4}-\d{2}-\d{2}$/.test(String(d || '')) ? d : null);
  const areas = [];
  for (const a of (Array.isArray(raw?.areas) ? raw.areas : []).slice(0, 12)) {
    const items = [];
    for (const it of (Array.isArray(a?.items) ? a.items : []).slice(0, 10)) {
      const name = clip(it?.name, 60);
      if (!name) continue;
      items.push({ id: uid(it.id, `i${ids.size}`), name, kind: KINDS.includes(it.kind) ? it.kind : 'built', detail: clip(it.detail, 300), date: date(it.date), sources: src(it.sources) });
    }
    const name = clip(a?.name, 60);
    if (!name || !items.length) continue;
    areas.push({ id: uid(a.id, `a${ids.size}`), name, summary: clip(a.summary, 400), status: ['active', 'paused', 'done'].includes(a.status) ? a.status : 'active',
      project: known.has(a.project) ? a.project : null, items });
  }
  const all = new Set(areas.flatMap((a) => [a.id, ...a.items.map((i) => i.id)]));
  const seen = new Set();
  const links = (Array.isArray(raw?.links) ? raw.links : []).slice(0, 20).map((l) => ({ from: String(l?.from || ''), to: String(l?.to || ''), reason: clip(l?.reason, 200) }))
    .filter((l) => all.has(l.from) && all.has(l.to) && l.from !== l.to && l.reason && !seen.has([l.from, l.to].sort().join()) && seen.add([l.from, l.to].sort().join()));
  if (!areas.length) throw new Error('The model returned an empty map');
  return { areas, links };
}

/** Bir konuşmanın modele gidecek parçaları: ilk kullanıcı isteği ve son asistan cevabı */
export function convParts(messagesJson) {
  let msgs = [];
  try { msgs = JSON.parse(messagesJson || '[]'); } catch { /* bozuk kayıt */ }
  return { first: msgs.find((m) => m.role === 'user')?.text || '', last: [...msgs].reverse().find((m) => m.role === 'assistant')?.text || '' };
}
