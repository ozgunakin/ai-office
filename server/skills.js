// Skills: araçların (Claude Code, Codex, Gemini CLI, Kimi Code) kendi skill klasörlerini okur ve gösterir. AI Office kendi skill'ini tutmaz, oturumlara bir şey eklemez.
// Biçim hepsinde aynı (klasör + SKILL.md); farkı okudukları klasör ve çağrı biçimi (SKILL_TOOLS). Kaynaklar: kullanıcı klasörleri (~/.claude/skills,
// ~/.codex/skills, ~/.gemini/skills, ~/.kimi-code/skills, ortak ~/.agents/skills), claude.ai'den gelen skill ve eklentiler (skills/synced, plugins/synced),
// Claude Code'a kurulu eklentiler (plugins/installed_plugins.json), projelerin klasörlerindeki .claude/.agents/.codex/.gemini/.kimi-code skills.
// Yazma sadece kullanıcı basınca: bir aracı açmak o aracın klasörüne asıl skill'e bağlantı koyar, kapatmak bağlantıyı siler (ayrı sürümü Çöp'e taşır; Undo'lu).
// Kullanım sayısı oturum kayıtlarından (model yok): Claude'da Skill aracı ve /komut, Codex'te SKILL.md'yi okuyan araç çağrısı.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { linkDir, removeLink, trashDir } from './platform.js';

export const USAGE_DAYS = 30;
const hash = (s) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 12);
const real = (p) => { try { return fs.realpathSync(p); } catch { return null; } };
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
const subdirs = (dir, { hidden = false } = {}) => {
  try { return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => (e.isDirectory() || e.isSymbolicLink()) && (hidden || !e.name.startsWith('.')) && isDir(path.join(dir, e.name))).map((e) => path.join(dir, e.name)); } catch { return []; }
};
const short = (p, home) => (p === home ? '~' : p.startsWith(`${home}${path.sep}`) ? `~${p.slice(home.length)}` : p);
const isLink = (p) => { try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; } };
const readHead = (f, n = 200_000) => { try { return fs.readFileSync(f, 'utf8').slice(0, n); } catch { return ''; } };

/**
 * Araçlar. Yeni bir araç gelince buraya bir satır (ve index.js dirs() içinde ayar klasörleri): proj = projede okuduğu klasör,
 * shared = ~/.agents/skills'i (projede .agents/skills) okuyor mu, call = mesaj kutusuna yazılan çağrı.
 */
export const SKILL_TOOLS = [
  { id: 'claude', name: 'Claude', proj: '.claude', shared: false, call: (it) => `/${it.qname}` },
  { id: 'openai', name: 'ChatGPT', proj: '.agents', shared: true, call: (it) => `$${it.name}` },
  { id: 'gemini', name: 'Gemini', proj: '.gemini', shared: true, call: (it) => `Use the ${it.name} skill. ` },
  { id: 'kimi', name: 'Kimi', proj: '.kimi-code', shared: true, call: (it) => `/skill:${it.name}` },
];
const TOOL_IDS = SKILL_TOOLS.map((t) => t.id);
const SHARED = SKILL_TOOLS.filter((t) => t.shared).map((t) => t.id);
/** Araçların kendi genel skill klasörleri (açınca bağlantı buraya konur) */
export const toolHomes = (home = os.homedir()) => ({
  claude: path.join(home, '.claude', 'skills'),
  openai: path.join(process.env.CODEX_HOME || path.join(home, '.codex'), 'skills'),
  gemini: path.join(home, '.gemini', 'skills'),
  kimi: path.join(process.env.KIMI_CODE_HOME || path.join(home, '.kimi-code'), 'skills'),
});

/**
 * Skill'in başka araçta karşılığı olmayan bir şey kullanıp kullanmadığı (içerikten, model yok). Varsa o araçta açarken AI Office o aracın kendi
 * sürümünü yazdırmayı önerir; yoksa aynı skill bağlanır.
 */
export function toolOnly(text, tool) {
  const t = String(text || ''), out = [];
  if (tool === 'claude') {
    if (/claude-in-chrome|Claude in Chrome/i.test(t)) out.push('Claude in Chrome');
    if (/computer[ -]use|mcp__computer/i.test(t)) out.push('computer use');
    if (/built-in browser|browser pane/i.test(t)) out.push('the built-in browser');
    if (/the Artifact tool|`Artifact`|\bArtifact(Data|Check|Comments)\b/.test(t)) out.push('the Artifact tool');
    if (/memory_user_edits|conversation_search/.test(t)) out.push('claude.ai memory tools');
  } else if (tool === 'openai' && /image_gen\b|\$CODEX_HOME|codex (cli )?config|config\.toml|statusline/i.test(t)) out.push('Codex’s own tools');
  return out;
}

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
/** Eklentinin adı (plugin.json displayName / name); claude.ai'den gelen klasör adı çoğu zaman kimlik (UUID) */
function pluginInfo(dir) {
  try { const j = JSON.parse(fs.readFileSync(path.join(dir, '.claude-plugin', 'plugin.json'), 'utf8')); return { id: j.name || path.basename(dir), title: j.displayName || j.name || path.basename(dir) }; } catch { return { id: path.basename(dir), title: path.basename(dir) }; }
}
export function skillSources({ home = os.homedir(), claudeDirs = [], codexDirs = [], geminiDirs = [], kimiDirs = [], projects = [] } = {}) {
  const src = [];
  const one = (tool, more) => ({ tool, tools: [tool], ...more });
  for (const d of claudeDirs) {
    src.push(one('claude', { kind: 'user', dir: path.join(d, 'skills'), scope: 'general', label: 'Mine' }));
    // claude.ai'den eşitlenen skill'ler (Claude Code'da "anthropic-skills:<ad>") ve eklentiler ("<eklenti>:<ad>")
    for (const org of subdirs(path.join(d, 'skills', 'synced'))) src.push(one('claude', { kind: 'synced', plugin: 'anthropic-skills', dir: org, scope: 'general', label: 'claude.ai' }));
    for (const org of subdirs(path.join(d, 'plugins', 'synced'))) {
      // Aynı eklentinin eski kopyası da durabiliyor: kullanılanı (.in_use) seç
      const pls = subdirs(org).map((pl) => ({ pl, ...pluginInfo(pl), used: fs.existsSync(path.join(pl, '.in_use')) }));
      for (const x of pls) {
        if (!x.used && pls.some((y) => y !== x && y.id === x.id && y.used)) continue;
        src.push(one('claude', { kind: 'plugin', plugin: x.id, dir: path.join(x.pl, 'skills'), scope: 'general', label: x.title }));
      }
    }
    for (const pl of installedPlugins(d)) src.push(one('claude', { kind: 'plugin', plugin: pl.name, dir: path.join(pl.dir, 'skills'), scope: 'general', label: pluginInfo(pl.dir).title }));
  }
  for (const d of codexDirs) {
    src.push(one('openai', { kind: 'user', dir: path.join(d, 'skills'), scope: 'general', label: 'Mine' }));
    src.push(one('openai', { kind: 'system', dir: path.join(d, 'skills', '.system'), scope: 'general', label: 'ChatGPT built-in' }));
  }
  for (const d of geminiDirs) src.push(one('gemini', { kind: 'user', dir: path.join(d, 'skills'), scope: 'general', label: 'Mine' }));
  for (const d of kimiDirs) src.push(one('kimi', { kind: 'user', dir: path.join(d, 'skills'), scope: 'general', label: 'Mine' }));
  src.push({ tool: SHARED[0], tools: SHARED, kind: 'user', dir: path.join(home, '.agents', 'skills'), scope: 'general', label: 'Mine' });
  for (const p of projects) {
    for (const f of p.folders || []) {
      if (!f || f === home) continue;
      const pj = (tool, sub, tools = [tool]) => ({ tool, tools, kind: 'project', dir: path.join(f, sub, 'skills'), scope: p.id, root: f, label: p.name });
      src.push(pj('claude', '.claude'), pj(SHARED[0], '.agents', SHARED), pj('openai', '.codex'), pj('gemini', '.gemini'), pj('kimi', '.kimi-code'));
    }
  }
  const seen = new Set();
  return src.filter((s) => { const r = real(s.dir); if (!r || seen.has(`${s.kind}:${r}`)) return false; seen.add(`${s.kind}:${r}`); s.real = r; return true; });
}

const MANAGED = ['synced', 'plugin', 'system'];
const SRC_OF = { user: 'mine', project: 'project', synced: 'claudeai', plugin: 'plugin', system: 'builtin' };
/**
 * Bütün skill'ler. Aynı kapsamda aynı adlı skill (ör. asıl claude.ai skill'i ve ChatGPT'ye konan bağlantısı) tek satır.
 * Her satırda: origin (asıl kopya), avail (araç → original | same | own, klasör, çağrı), toolOnly (asılın aracına özgü kullandıkları),
 * connector (eklentinin bağlayıcısı var mı), source (mine | project | claudeai | plugin | builtin), group (bölüm başlığı).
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
      const copy = { tool: s.tool, tools: s.tools, kind: s.kind, plugin: s.plugin || null, dir, file, root: s.root || null, label: s.label, mtime: Math.round(st.mtimeMs), link: isLink(dir) };
      // Eşitlenen / eklenti skill'inin başka araca konan bağlantısı (adı eklentisiz) asılın satırına katılır
      let key = `${s.scope}|${qname}`;
      if (!s.plugin && !byKey.has(key)) { const r = real(dir); const host = [...byKey.values()].find((x) => x.scope === s.scope && x.name === name && x.copies.some((c) => real(c.dir) === r)); if (host) key = host.key; }
      const it = byKey.get(key);
      if (it) {
        if (!it.copies.some((c) => c.dir === dir)) it.copies.push(copy);
        if (!it.description && fm.description) it.description = fm.description;
        it.mtime = Math.max(it.mtime, copy.mtime);
      } else {
        byKey.set(key, { id: hash(key), key, name, qname, description: String(fm.description || '').trim(), scope: s.scope, copies: [copy], mtime: copy.mtime });
      }
    }
  }
  // Asılı başka araçta olan bir kopyanın (ayrı sürüm) satırı, adı eşleşen eklenti/claude.ai skill'ine katılır (bağlantı değilse de)
  const items = [...byKey.values()];
  for (const it of items.filter((x) => x.qname === x.name)) {
    const host = items.find((x) => x !== it && x.scope === it.scope && x.name === it.name && x.qname !== x.name);
    // Aynı araçta ikisi de varsa (ör. kendi ~/.claude/skills/pdf'in ve claude.ai'nin pdf'i) ayrı skill'lerdir: katılmaz
    const overlap = host && it.copies.some((c) => host.copies.some((h) => h.tools.some((t) => c.tools.includes(t))));
    if (host && !overlap && !it.copies.some((c) => MANAGED.includes(c.kind))) { host.copies.push(...it.copies); host.mtime = Math.max(host.mtime, it.mtime); it.merged = true; }
  }
  const out = items.filter((x) => !x.merged);
  for (const it of out) {
    // Asıl: bağlantı olmayan ilk kopya (araçların yönettikleri önde)
    const origin = it.copies.find((c) => MANAGED.includes(c.kind) && !c.link) || it.copies.find((c) => !c.link) || it.copies[0];
    const oreal = real(origin.dir), ohash = hash(readHead(origin.file));
    it.avail = {};
    for (const c of it.copies) {
      const kind = c === origin ? 'original' : real(c.dir) === oreal || hash(readHead(c.file)) === ohash ? 'same' : 'own';
      for (const t of c.tools) {
        const k = c === origin && t !== origin.tool ? 'same' : kind; // ortak klasördeki asıl: diğer araçlar için "aynı skill"
        if (!it.avail[t] || it.avail[t].kind === 'same') it.avail[t] = { kind: k, dir: c.dir, file: c.file, root: c.root, call: SKILL_TOOLS.find((x) => x.id === t).call(it) };
      }
    }
    it.tools = TOOL_IDS.filter((t) => it.avail[t]);
    it.origin = { tool: origin.tool, kind: origin.kind, dir: origin.dir };
    it.source = SRC_OF[origin.kind] || 'mine';
    it.group = origin.label;
    it.toolOnly = toolOnly(readHead(origin.file), origin.tool);
    it.connector = origin.kind === 'plugin' && fs.existsSync(path.join(path.dirname(path.dirname(origin.dir)), '.mcp.json'));
    // Eşitlenen / eklenti / yerleşik skill'leri araçlar günceller: burada düzenlenmez
    it.readonly = MANAGED.includes(origin.kind);
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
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

/** Bir aracı açınca bağlantının konacağı yer: aracın kendi klasörü (genel) ya da aynı projede aracın okuduğu klasör */
export function enableTarget(it, to, { home = os.homedir(), homes = toolHomes(home) } = {}) {
  const t = SKILL_TOOLS.find((x) => x.id === to);
  if (!t || it.avail?.[to]) return null;
  const folder = it.name.replace(/[^\w.-]+/g, '-');
  if (it.scope === 'general') return path.join(homes[to], folder);
  const root = it.copies.find((c) => c.root)?.root;
  return root ? path.join(root, t.proj, 'skills', folder) : null;
}
const made = new Map(); // açarken oluşturulan üst klasörler (kapatınca boşsa silinir) ve Çöp'e taşınanlar (Undo)
/** Aracı aç: asıl skill klasörüne bağlantı (kopya yok; asıl değişince o araç da yeni halini görür) */
export function enableSkill(it, to, opts = {}) {
  const dest = enableTarget(it, to, opts);
  if (!dest) throw Object.assign(new Error(it.avail?.[to] ? 'Already there' : 'There is nowhere to put this skill'), { status: 400 });
  if (fs.existsSync(dest) || isLink(dest)) throw Object.assign(new Error(`${short(dest, opts.home || os.homedir())} already exists`), { status: 409 });
  const dirs = [];
  for (let d = path.dirname(dest); !fs.existsSync(d); d = path.dirname(d)) dirs.push(d);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  linkDir(it.origin.dir, dest);
  made.set(dest, { dirs });
  return { to: dest };
}
/**
 * Aracı kapat: bağlantıysa silinir; ayrı bir sürümse (kendi klasörü) Çöp'e taşınır (Undo geri getirir). Asıl kapatılamaz.
 * Ortak klasördeki (~/.agents/skills) kopya birden çok aracı kapsar: hepsi birlikte kapanır (also).
 */
export function disableSkill(it, to, { home = os.homedir() } = {}) {
  const a = it.avail?.[to];
  if (!a) throw Object.assign(new Error('Not there'), { status: 400 });
  // Asıl hiç silinmez; ortak klasördeki asıl (~/.agents/skills) onu okuyan bütün araçların asılıdır
  if (a.kind === 'original' || a.dir === it.origin.dir) throw Object.assign(new Error(a.kind === 'original' ? 'This is where the skill comes from' : `This skill lives in a folder ${it.tools.filter((t) => it.avail[t].dir === a.dir).map((t) => SKILL_TOOLS.find((x) => x.id === t).name).join(', ')} all read; it can’t be turned off for one of them`), { status: 400 });
  const c = it.copies.find((x) => x.dir === a.dir);
  const also = (c?.tools || [to]).filter((t) => t !== to && it.avail[t]?.dir === a.dir);
  if (isLink(a.dir)) {
    removeLink(a.dir);
    for (const d of made.get(a.dir)?.dirs || []) { try { fs.rmdirSync(d); } catch { break; } } // boş değilse dokunmaz
    made.delete(a.dir);
    return { removed: a.dir, also };
  }
  const trash = trashDir(home);
  fs.mkdirSync(trash, { recursive: true });
  const dest = path.join(trash, `${path.basename(a.dir)} (${to}) ${new Date().toISOString().slice(0, 19).replace(/:/g, '.')}`);
  fs.renameSync(a.dir, dest);
  made.set(dest, { from: a.dir, at: Date.now() });
  return { trashed: dest, from: a.dir, also };
}
/**
 * Skill ekle: SKILL.md'li bir klasör (ya da içinde skill klasörleri olan bir klasör) hedef skill klasörüne. AI Office diski taramaz;
 * başka yerdeki skill'ler böyle tanıtılır. link: bağlantı (asıl yerinde kalır, güncellenince yenisi görülür; kütüphane), değilse kopya (proje: klasörle birlikte gider).
 */
export function importSkill(from, destDir, { home = os.homedir(), link = false } = {}) {
  const src = path.resolve(String(from || '').replace(/^~(?=$|[\\/])/, home));
  const has = (d) => fs.existsSync(path.join(d, 'SKILL.md'));
  const dirs = has(src) ? [src] : subdirs(src).filter(has);
  if (!dirs.length) throw Object.assign(new Error('No skill there: pick a folder with a SKILL.md in it, or a folder of skill folders'), { status: 400 });
  const added = [], skipped = [];
  for (const d of dirs) {
    const name = String(parseFrontmatter(readHead(path.join(d, 'SKILL.md'))).name || path.basename(d)).trim().replace(/[^\w.-]+/g, '-');
    const dest = path.join(destDir, name);
    if (fs.existsSync(dest) || isLink(dest)) { skipped.push(name); continue; }
    fs.mkdirSync(destDir, { recursive: true });
    if (link) linkDir(d, dest);
    else fs.cpSync(d, dest, { recursive: true, errorOnExist: true, force: false, filter: (x) => !['.git', 'node_modules', '.DS_Store'].includes(path.basename(x)) });
    added.push({ name, to: dest });
  }
  if (!added.length) throw Object.assign(new Error(`${skipped.join(', ')} ${skipped.length === 1 ? 'is' : 'are'} already there`), { status: 409 });
  return { added, skipped };
}
/** Kapatmayı geri al: Çöp'e taşınan sürüm yerine döner (sadece burada taşınanlar, bir gün içinde) */
export function restoreSkill(trashed) {
  const m = made.get(trashed);
  if (!m?.from || Date.now() - m.at > 864e5) throw Object.assign(new Error('Only a skill moved to the Trash here in the last day can be restored'), { status: 404 });
  if (fs.existsSync(m.from)) throw Object.assign(new Error('Something is already there'), { status: 409 });
  fs.renameSync(trashed, m.from);
  made.delete(trashed);
  return { restored: m.from };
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
const optsOf = (deps) => { const d = deps.dirs(); return { claudeDirs: d.claude, codexDirs: d.codex, geminiDirs: d.gemini || [], kimiDirs: d.kimi || [], projects: deps.projects() }; };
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
    // Gösterilen / düzenlenen: asıl kopya (araçların yönettiği asıl sadece okunur)
    const c = it.copies.find((x) => x.dir === it.origin.dir) || it.copies[0];
    let content = '', mtime = null;
    try { content = fs.readFileSync(c.file, 'utf8').slice(0, 300_000); mtime = Math.round(fs.statSync(c.file).mtimeMs); } catch { /* silindi */ }
    res.json({ item: it, file: c.file, dir: c.dir, mtime, content, body: stripFrontmatter(content), files: skillFiles(c.dir),
      targets: Object.fromEntries(SKILL_TOOLS.map((t) => [t.id, enableTarget(it, t.id)])) });
  }));
  const toolOf = (req) => { const to = String(req.body?.to || ''); if (!TOOL_IDS.includes(to)) throw fail(400, 'Pick a tool'); return to; };
  app.post('/api/skills/:id/enable', wrap(async (req, res) => { const r = enableSkill(find(req.params.id), toolOf(req)); skillItems(true); res.json(r); }));
  app.post('/api/skills/:id/disable', wrap(async (req, res) => { const r = disableSkill(find(req.params.id), toolOf(req)); skillItems(true); res.json(r); }));
  // Projeye: kopya (projenin .claude/skills'i); kütüphaneye (proje yok): ~/.claude/skills'e bağlantı
  app.post('/api/skills/import', wrap(async (req, res) => {
    let dest = toolHomes().claude, link = true;
    if (req.body?.project_id) {
      const p = deps.projects().find((x) => x.id === req.body.project_id);
      const root = p?.folders?.find((f) => f && fs.existsSync(f));
      if (!root) throw fail(400, 'Give this project a folder first');
      dest = path.join(root, '.claude', 'skills'); link = false;
    }
    const r = importSkill(req.body?.from, dest, { link });
    skillItems(true);
    res.json(r);
  }));
  app.post('/api/skills/restore', wrap(async (req, res) => { const r = restoreSkill(String(req.body?.path || '')); skillItems(true); res.json(r); }));
  // "Create with …" ve "Make … version": aracın skill klasörünü (yoksa) açar; oturum kullanıcı Start'a basınca başlar
  app.post('/api/skills/folder', wrap(async (req, res) => {
    const tool = SKILL_TOOLS.find((t) => t.id === (req.body?.tool || 'claude'));
    if (!tool) throw fail(400, 'Pick a tool');
    let dir = toolHomes()[tool.id];
    if (req.body?.project_id) {
      const p = deps.projects().find((x) => x.id === req.body.project_id);
      const root = p?.folders?.find((f) => f && fs.existsSync(f));
      if (!root) throw fail(400, 'Give this project a folder first');
      dir = path.join(root, tool.proj, 'skills');
    }
    fs.mkdirSync(dir, { recursive: true });
    res.json({ path: dir });
  }));
}
