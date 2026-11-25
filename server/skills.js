// Skills: Claude Code ve Codex'in kendi skill klasörlerini okur ve gösterir. AI Office kendi skill'ini tutmaz, oturumlara bir şey eklemez.
// Kaynaklar: kullanıcı klasörleri (~/.claude/skills, ~/.codex/skills, ~/.agents/skills), claude.ai'den gelen skill ve eklentiler
// (skills/synced, plugins/synced), Claude Code'a kurulu eklentiler (plugins/installed_plugins.json), projelerin klasörlerindeki
// .claude/skills, .agents/skills, .codex/skills. Yazma sadece kullanıcı basınca: başka araca kopyalama (Undo'lu) ve "Create with Claude" için klasör.
// Kullanım sayısı oturum kayıtlarından (model yok): Claude'da Skill aracı ve /komut, Codex'te SKILL.md'yi okuyan araç çağrısı.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const USAGE_DAYS = 30;
const hash = (s) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 12);
const real = (p) => { try { return fs.realpathSync(p); } catch { return null; } };
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
const subdirs = (dir, { hidden = false } = {}) => {
  try { return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => (e.isDirectory() || e.isSymbolicLink()) && (hidden || !e.name.startsWith('.')) && isDir(path.join(dir, e.name))).map((e) => path.join(dir, e.name)); } catch { return []; }
};
const short = (p, home) => (p === home ? '~' : p.startsWith(`${home}/`) ? `~${p.slice(home.length)}` : p);

/** SKILL.md'nin başındaki YAML: name, description (tek satır, tırnaklı ya da > / | ile çok satır) */
export function parseFrontmatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(String(text || ''));
  const out = {};
  if (!m) return out;
  const lines = m[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const mm = /^([A-Za-z_-]+):\s*(.*)$/.exec(lines[i]);
    if (!mm) continue;
    let v = mm[2].trim();
    if (/^[>|][+-]?$/.test(v)) { // çok satırlı değer: girintili satırlar
      const acc = [];
      while (i + 1 < lines.length && (/^\s+\S/.test(lines[i + 1]) || !lines[i + 1].trim())) acc.push(lines[++i].trim());
      v = acc.join(v.startsWith('|') ? '\n' : ' ').trim();
    } else if (/^(["']).*\1$/.test(v)) v = v.slice(1, -1).replace(/\\"/g, '"');
    out[mm[1].toLowerCase()] = v;
  }
  return out;
}
/** Ön bilgiyi atılmış SKILL.md gövdesi (okuyucuda gösterilir) */
export const stripFrontmatter = (text) => String(text || '').replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');

/** Claude Code'a kurulu eklentiler: installed_plugins.json (v2: { plugins: { "ad@market": [{ installPath }] } }, v1: nesne) */
function installedPlugins(configDir) {
  let j;
  try { j = JSON.parse(fs.readFileSync(path.join(configDir, 'plugins', 'installed_plugins.json'), 'utf8')); } catch { return []; }
  const out = [];
  for (const [key, v] of Object.entries(j?.plugins || {})) {
    for (const x of [].concat(v || [])) if (x?.installPath) out.push({ name: key.split('@')[0], dir: x.installPath });
  }
  return out;
}

/**
 * Taranacak skill klasörleri. claudeDirs / codexDirs: hesapların ayar klasörleri (varsayılanlar dahil);
 * projects: [{ id, name, folders: [ana klasör, yerler] }]. Aynı klasör (sembolik bağlantı) bir kez.
 */
export function skillSources({ home = os.homedir(), claudeDirs = [], codexDirs = [], projects = [] } = {}) {
  const src = [];
  for (const d of claudeDirs) {
    src.push({ tool: 'claude', kind: 'user', dir: path.join(d, 'skills'), scope: 'general', label: `General · ${short(path.join(d, 'skills'), home)}` });
    // claude.ai'den eşitlenen skill'ler (Claude Code'da "anthropic-skills:<ad>") ve eklentiler ("<eklenti>:<ad>")
    for (const org of subdirs(path.join(d, 'skills', 'synced'))) src.push({ tool: 'claude', kind: 'synced', plugin: 'anthropic-skills', dir: org, scope: 'general', label: 'General · claude.ai (synced)' });
    for (const org of subdirs(path.join(d, 'plugins', 'synced'))) {
      for (const pl of subdirs(org)) src.push({ tool: 'claude', kind: 'plugin', plugin: path.basename(pl), dir: path.join(pl, 'skills'), scope: 'general', label: `Plugin · ${path.basename(pl)}` });
    }
    for (const pl of installedPlugins(d)) src.push({ tool: 'claude', kind: 'plugin', plugin: pl.name, dir: path.join(pl.dir, 'skills'), scope: 'general', label: `Plugin · ${pl.name}` });
  }
  for (const d of codexDirs) {
    src.push({ tool: 'openai', kind: 'user', dir: path.join(d, 'skills'), scope: 'general', label: `ChatGPT · ${short(path.join(d, 'skills'), home)}` });
    src.push({ tool: 'openai', kind: 'system', dir: path.join(d, 'skills', '.system'), scope: 'general', label: 'ChatGPT · built-in' });
  }
  src.push({ tool: 'openai', kind: 'user', dir: path.join(home, '.agents', 'skills'), scope: 'general', label: 'ChatGPT · ~/.agents/skills' });
  for (const p of projects) {
    for (const f of p.folders || []) {
      if (!f || f === home) continue;
      src.push({ tool: 'claude', kind: 'project', dir: path.join(f, '.claude', 'skills'), scope: p.id, root: f, label: '.claude/skills' });
      src.push({ tool: 'openai', kind: 'project', dir: path.join(f, '.agents', 'skills'), scope: p.id, root: f, label: '.agents/skills' });
      src.push({ tool: 'openai', kind: 'project', dir: path.join(f, '.codex', 'skills'), scope: p.id, root: f, label: '.codex/skills' });
    }
  }
  const seen = new Set();
  return src.filter((s) => { const r = real(s.dir); if (!r || seen.has(`${s.kind}:${r}`)) return false; seen.add(`${s.kind}:${r}`); s.real = r; return true; });
}

/**
 * Bütün skill'ler. Aynı kapsamda aynı adlı skill (ör. hem ~/.claude/skills hem ~/.codex/skills'te) tek satır, iki aracın rozetiyle.
 * Claude'da çağrı "/ad" (eklentide "/eklenti:ad"), Codex'te "$ad".
 */
export function listSkills(opts = {}) {
  const byKey = new Map();
  for (const s of skillSources(opts)) {
    for (const dir of subdirs(s.dir)) {
      const file = path.join(dir, 'SKILL.md');
      let text, st;
      try { st = fs.statSync(file); text = fs.readFileSync(file, 'utf8').slice(0, 20_000); } catch { continue; }
      const fm = parseFrontmatter(text);
      const name = String(fm.name || path.basename(dir)).trim();
      const qname = s.plugin ? `${s.plugin}:${name}` : name;
      const key = `${s.scope}|${qname}`;
      const copy = { tool: s.tool, kind: s.kind, plugin: s.plugin || null, dir, file, root: s.root || null, label: s.label, mtime: Math.round(st.mtimeMs),
        invoke: s.tool === 'claude' ? `/${qname}` : `$${name}` };
      const it = byKey.get(key);
      if (it) {
        if (!it.copies.some((c) => c.dir === dir)) it.copies.push(copy);
        if (!it.tools.includes(s.tool)) it.tools.push(s.tool);
        if (!it.description && fm.description) it.description = fm.description;
        it.mtime = Math.max(it.mtime, copy.mtime);
      } else {
        byKey.set(key, { id: hash(key), key, name, qname, description: String(fm.description || '').trim(), scope: s.scope, group: s.label, tools: [s.tool], copies: [copy], mtime: copy.mtime });
      }
    }
  }
  const items = [...byKey.values()];
  // Eşitlenen / eklenti / yerleşik skill'leri araçlar günceller: burada düzenlenmez (kopyalanabilir)
  for (const it of items) it.readonly = it.copies.every((c) => ['synced', 'plugin', 'system'].includes(c.kind));
  return items.sort((a, b) => a.name.localeCompare(b.name));
}

/** Skill klasöründeki dosyalar (gizliler ve node_modules hariç, en çok 80) */
export function skillFiles(dir) {
  const out = [];
  const walk = (d, depth) => {
    let list;
    try { list = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of list.sort((a, b) => a.name.localeCompare(b.name))) {
      if (out.length >= 80 || e.name.startsWith('.') || e.name === 'node_modules') continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) { if (depth < 3) walk(p, depth + 1); continue; }
      let size = 0; try { size = fs.statSync(p).size; } catch { /* silindi */ }
      out.push({ path: p, rel: path.relative(dir, p), size });
    }
  };
  walk(dir, 0);
  return out;
}

/** Dosya bir skill klasörünün içinde mi (okuma/düzenleme izni için; gizli dosyalar hariç) */
export function inSkill(file, items) {
  const r = real(file) || path.resolve(String(file || ''));
  if (!r || path.basename(r).startsWith('.')) return false;
  return items.some((it) => it.copies.some((c) => { const d = real(c.dir); return d && r.startsWith(`${d}${path.sep}`); }));
}

/** Kopyanın gideceği yer: kişinin kendi klasörü (genel) ya da aynı projenin klasörü; Codex projede .agents/skills */
export function copyTarget(it, to, { home = os.homedir(), claudeHome = path.join(home, '.claude'), codexHome = path.join(home, '.codex') } = {}) {
  if (it.tools.includes(to)) return null;
  const folder = it.name.replace(/[^\w.-]+/g, '-');
  if (it.scope === 'general') return path.join(to === 'claude' ? claudeHome : codexHome, 'skills', folder);
  const root = it.copies.find((c) => c.root)?.root;
  return root ? path.join(root, to === 'claude' ? '.claude' : '.agents', 'skills', folder) : null;
}
const madeCopies = new Map(); // oluşturulan kopya -> zaman (Undo sadece bunları siler)
export function copySkill(it, to, opts) {
  const dest = copyTarget(it, to, opts);
  if (!dest) throw Object.assign(new Error('There is nowhere to copy this skill'), { status: 400 });
  if (fs.existsSync(dest)) throw Object.assign(new Error(`${dest.replace(os.homedir(), '~')} already exists`), { status: 409 });
  // Kopya için açılan üst klasörler (ör. .agents/skills) Undo'da boşsa onlar da silinir
  const made = [];
  for (let d = path.dirname(dest); !fs.existsSync(d); d = path.dirname(d)) made.push(d);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.cpSync(it.copies[0].dir, dest, { recursive: true, errorOnExist: true, force: false, filter: (s) => !path.basename(s).startsWith('.') || s === it.copies[0].dir });
  madeCopies.set(dest, { at: Date.now(), made });
  return { to: dest };
}
export function removeCopy(dest) {
  const m = madeCopies.get(dest);
  if (!m || Date.now() - m.at > 864e5) throw Object.assign(new Error('Only a copy made here in the last day can be undone'), { status: 404 });
  fs.rmSync(dest, { recursive: true, force: true });
  for (const d of m.made) { try { fs.rmdirSync(d); } catch { break; } } // boş değilse dokunmaz
  madeCopies.delete(dest);
  return { removed: dest };
}

// ---------- Kullanım: son 30 günün oturum kayıtları (değişmeyen dosya yeniden okunmaz) ----------
const usageFiles = new Map(); // dosya -> { size, mtime, hits: [{ tool, name, ts }] }
// Klasör gezintisi de beklemeli: ilk tarama (binlerce kayıt) sunucunun diğer isteklerini kilitlemesin
async function walkJsonl(dir, since, out) {
  let list;
  try { list = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of list) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) await walkJsonl(p, since, out);
    else if (e.name.endsWith('.jsonl')) { try { const st = await fs.promises.stat(p); if (st.mtimeMs >= since) out.push({ p, st }); } catch { /* silindi */ } }
  }
  return out;
}
/** Claude Code kaydı: Skill aracı (input.skill) ve kullanıcının yazdığı /komut (<command-name>) */
export function parseClaudeUsage(text) {
  const hits = [];
  for (const l of String(text).split('\n')) {
    const tool = l.includes('"name":"Skill"');
    const cmd = l.includes('<command-name>');
    if (!tool && !cmd) continue;
    let d;
    try { d = JSON.parse(l); } catch { continue; }
    const ts = Date.parse(d.timestamp) || 0;
    if (tool) for (const c of [].concat(d.message?.content || [])) if (c?.type === 'tool_use' && c.name === 'Skill' && c.input?.skill) hits.push({ tool: 'claude', name: String(c.input.skill).replace(/^\//, ''), ts });
    if (cmd && d.type === 'user') for (const m of l.matchAll(/<command-name>\/?([^<\s]+)<\/command-name>/g)) hits.push({ tool: 'claude', name: m[1], ts });
  }
  return hits;
}
/** Codex kaydı: skill'in SKILL.md'sini okuyan araç çağrısı (oturum başına bir kez; talimatlardaki skill listesi sayılmaz) */
export function parseCodexUsage(text) {
  const seen = new Map();
  for (const l of String(text).split('\n')) {
    if (!l.includes('SKILL.md') || !/"type":"(function_call|custom_tool_call|local_shell_call)"/.test(l)) continue;
    let d;
    try { d = JSON.parse(l); } catch { continue; }
    const p = d.payload || {};
    if (!['function_call', 'custom_tool_call', 'local_shell_call'].includes(p.type)) continue;
    const s = JSON.stringify([p.arguments, p.input, p.action]);
    for (const m of s.matchAll(/skills\/(?:\.system\/)?([A-Za-z0-9_.-]+)\/SKILL\.md/g)) if (!seen.has(m[1])) seen.set(m[1], Date.parse(d.timestamp) || 0);
  }
  return [...seen].map(([name, ts]) => ({ tool: 'openai', name, ts }));
}
/** { claude: { "ad" | "eklenti:ad": { n, last } }, openai: { ad: { n, last } } } */
export async function skillUsage({ claudeDirs = [], codexDirs = [], now = Date.now() } = {}) {
  const since = now - USAGE_DAYS * 864e5;
  const list = [];
  const seenDir = new Set();
  const add = async (d, sub, kind) => { const r = real(path.join(d, sub)); if (!r || seenDir.has(r)) return; seenDir.add(r); (await walkJsonl(r, since, [])).forEach((f) => list.push({ ...f, kind })); };
  for (const d of claudeDirs) await add(d, 'projects', 'claude');
  for (const d of codexDirs) await add(d, 'sessions', 'codex');
  const out = { claude: {}, openai: {} };
  for (const { p, st, kind } of list) {
    let c = usageFiles.get(p);
    if (!c || c.size !== st.size || c.mtime !== st.mtimeMs) {
      let text = '';
      try { text = await fs.promises.readFile(p, 'utf8'); } catch { continue; }
      c = { size: st.size, mtime: st.mtimeMs, hits: kind === 'claude' ? parseClaudeUsage(text) : parseCodexUsage(text) };
      usageFiles.set(p, c);
    }
    for (const h of c.hits) {
      if (h.ts < since) continue;
      const o = (out[h.tool][h.name] ||= { n: 0, last: 0 });
      o.n++; o.last = Math.max(o.last, h.ts);
    }
  }
  const live = new Set(list.map((x) => x.p));
  for (const p of usageFiles.keys()) if (!live.has(p)) usageFiles.delete(p);
  return out;
}

/**
 * Sunucu uçları (index.js'ten tek satırla). deps: { wrap, fail, dirs() → { claude, codex }, projects() → [{ id, name, folders }] }.
 * Liste 20 sn, kullanım 5 dk saklanır.
 */
let listCache = { at: 0, items: null };
let usageCache = { at: 0, data: null, busy: null };
let depsRef = null;
const optsOf = (deps) => { const d = deps.dirs(); return { claudeDirs: d.claude, codexDirs: d.codex, projects: deps.projects() }; };
export function skillItems(fresh = false) {
  if (!depsRef) return [];
  if (fresh || !listCache.items || Date.now() - listCache.at > 20_000) listCache = { at: Date.now(), items: listSkills(optsOf(depsRef)) };
  return listCache.items;
}
/** knownFile (index.js) için: bir skill'in klasöründeki dosya mı */
export const isSkillFile = (file) => !!file && inSkill(file, skillItems());

export function registerSkillRoutes(app, deps) {
  depsRef = deps;
  const { wrap, fail } = deps;
  const find = (id) => { const it = skillItems().find((x) => x.id === id) || skillItems(true).find((x) => x.id === id); if (!it) throw fail(404, 'Skill not found'); return it; };
  app.get('/api/skills', wrap(async (req, res) => res.json({ items: skillItems(req.query.fresh === '1') })));
  app.get('/api/skills/usage', wrap(async (req, res) => {
    if (!usageCache.data || Date.now() - usageCache.at > 300_000) {
      const d = deps.dirs();
      usageCache.busy ||= skillUsage({ claudeDirs: d.claude, codexDirs: d.codex }).then((r) => { usageCache = { at: Date.now(), data: r, busy: null }; return r; }).finally(() => { usageCache.busy = null; });
      await usageCache.busy;
    }
    res.json(usageCache.data);
  }));
  app.get('/api/skills/:id', wrap(async (req, res) => {
    const it = find(req.params.id);
    // Düzenlenecek kopya: araçların güncellemediği ilk kopya (yoksa ilki, sadece okunur)
    const c = it.copies.find((x) => !['synced', 'plugin', 'system'].includes(x.kind)) || it.copies[0];
    let content = '', mtime = null;
    try { content = fs.readFileSync(c.file, 'utf8').slice(0, 300_000); mtime = Math.round(fs.statSync(c.file).mtimeMs); } catch { /* silindi */ }
    res.json({ item: it, file: c.file, dir: c.dir, mtime, content, body: stripFrontmatter(content), files: skillFiles(c.dir),
      targets: { claude: copyTarget(it, 'claude'), openai: copyTarget(it, 'openai') } });
  }));
  app.post('/api/skills/:id/copy', wrap(async (req, res) => {
    const to = req.body?.to === 'claude' ? 'claude' : req.body?.to === 'openai' ? 'openai' : null;
    if (!to) throw fail(400, 'Pick Claude or ChatGPT');
    const r = copySkill(find(req.params.id), to);
    skillItems(true);
    res.json(r);
  }));
  app.post('/api/skills/uncopy', wrap(async (req, res) => { const r = removeCopy(String(req.body?.path || '')); skillItems(true); res.json(r); }));
  // "Create with Claude": skill klasörünü (yoksa) açar; oturum kullanıcı Start'a basınca başlar
  app.post('/api/skills/folder', wrap(async (req, res) => {
    let dir = path.join(os.homedir(), '.claude', 'skills');
    if (req.body?.project_id) {
      const p = deps.projects().find((x) => x.id === req.body.project_id);
      const root = p?.folders?.find((f) => f && fs.existsSync(f));
      if (!root) throw fail(400, 'Give this project a folder first');
      dir = path.join(root, '.claude', 'skills');
    }
    fs.mkdirSync(dir, { recursive: true });
    res.json({ path: dir });
  }));
}
