// Hafıza aramasını Claude Code ve Codex'e bağlama (Memory → Session search → Connect). Sadece kullanıcı basınca çalışır.
// Zorunlu tek değişiklik: aracın kendi `mcp add` komutuyla kullanıcı düzeyinde HTTP MCP kaydı (~/.claude.json, ~/.codex/config.toml).
// Süreç açılmaz; araçlar doğrudan http://127.0.0.1:<port>/mcp adresine bağlanır, ayar dosyalarına anahtar yazılmaz.
// İsteğe bağlı (varsayılan kapalı): Claude'un izin listesinde bu salt okunur araçlar (sormadan çalışsın) ve genel kural dosyalarında kısa bir hatırlatma.
// Disconnect hepsini geri alır.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';

import { accountsRepo, settingsRepo } from './db.js';
import { CLAUDE_BIN, CODEX_BIN } from './accounts.js';

const run = promisify(execFile);
const require = createRequire(import.meta.url);
const HOME = os.homedir();
export const MCP_NAME = 'ai-office';
export const mcpUrl = (port) => `http://127.0.0.1:${port}/mcp`;

// Claude Code: SDK'nın getirdiği ikili (her zaman var), yoksa kullanıcınınki
const CLAUDE = (() => {
  try {
    const p = path.join(path.dirname(require.resolve(`@anthropic-ai/claude-agent-sdk-darwin-${process.arch === 'x64' ? 'x64' : 'arm64'}/package.json`)), 'claude');
    if (fs.existsSync(p)) return p;
  } catch { /* başka platform */ }
  return CLAUDE_BIN;
})();

/** Bağlanacak yerler: varsayılan Claude ve Codex ayarları + kendi klasörü olan ek hesaplar */
export function memoryTargets() {
  const out = [{ tool: 'claude', dir: null, label: 'Claude Code' }, { tool: 'codex', dir: null, label: 'Codex' }];
  for (const a of accountsRepo.list()) {
    if (!a.config_dir) continue;
    if (a.provider === 'claude') out.push({ tool: 'claude', dir: a.config_dir, label: `Claude Code · ${a.label}` });
    if (a.provider === 'openai') out.push({ tool: 'codex', dir: a.config_dir, label: `Codex · ${a.label}` });
  }
  return out;
}
const claudeJson = (t) => (t.dir ? path.join(t.dir, '.claude.json') : path.join(HOME, '.claude.json'));
const claudeSettings = (t) => path.join(t.dir || path.join(HOME, '.claude'), 'settings.json');
const codexToml = (t) => path.join(t.dir || path.join(HOME, '.codex'), 'config.toml');
const envFor = (t) => {
  const env = { ...process.env };
  delete env.CLAUDE_CONFIG_DIR; delete env.CODEX_HOME;
  if (t.dir) env[t.tool === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME'] = t.dir;
  return env;
};
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const readText = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
const ALLOW_RULE = `mcp__${MCP_NAME}`;

/** Bir yerin durumu: kayıt var mı, bu AI Office'in adresini mi gösteriyor; Claude'da izin satırı var mı */
export function targetState(t, url) {
  if (t.tool === 'claude') {
    const s = readJson(claudeJson(t))?.mcpServers?.[MCP_NAME];
    const allowed = (readJson(claudeSettings(t))?.permissions?.allow || []).includes(ALLOW_RULE);
    return { ...t, on: !!s, current: !!s && s.type === 'http' && s.url === url, allowed };
  }
  const toml = readText(codexToml(t));
  const m = toml.match(new RegExp(`^\\[mcp_servers\\.(?:"${MCP_NAME}"|${MCP_NAME})\\]\\s*\\n([\\s\\S]*?)(?=^\\[|(?![\\s\\S]))`, 'm'));
  return { ...t, on: !!m, current: !!m && m[1].includes(`"${url}"`), allowed: null };
}

async function cli(t, args) {
  return run(t.tool === 'claude' ? CLAUDE : CODEX_BIN, args, { env: envFor(t), timeout: 30_000, cwd: HOME });
}
/** Claude'un izin listesine (settings.json) salt okunur araçları ekle / çıkar; dosya yoksa oluşturulur */
function setAllowed(t, on, write) {
  const f = claudeSettings(t);
  const d = readJson(f) || (fs.existsSync(f) ? null : {});
  if (!d) throw new Error(`${f.replace(HOME, '~')} could not be read as JSON; it was left as is`);
  const allow = d.permissions?.allow || [];
  if (on === allow.includes(ALLOW_RULE)) return;
  d.permissions = { ...(d.permissions || {}), allow: on ? [...allow, ALLOW_RULE] : allow.filter((x) => x !== ALLOW_RULE) };
  write(f, `${JSON.stringify(d, null, 2)}\n`);
}

// ---------- Genel kural dosyalarında hatırlatma (isteğe bağlı) ----------
const OPEN = '<!-- ai-office:memory -->', CLOSE = '<!-- /ai-office:memory -->';
export const MEMORY_RULE = `${OPEN}
## Past work
Your past conversations and notes from all projects are searchable with the \`ai-office\` MCP tools. When the user refers to earlier work, a decision, a system or a name you don't know, call \`search_memory\` with a few keywords before asking or guessing, and say which session or file you used.
${CLOSE}`;
const ruleFiles = () => [
  { tool: 'claude', path: path.join(HOME, '.claude', 'CLAUDE.md') },
  { tool: 'codex', path: path.join(HOME, '.codex', 'AGENTS.md') },
];
const blockRe = new RegExp(`\\n*${OPEN}[\\s\\S]*?${CLOSE}\\n*`, 'g');
export const hasMemoryRule = (text) => String(text || '').includes(OPEN);
export function withRule(text, on) {
  const base = String(text || '').replace(blockRe, '\n\n').replace(/\n{3,}/g, '\n\n').trimEnd();
  if (!on) return base ? `${base}\n` : '';
  return `${base ? `${base}\n\n` : ''}${MEMORY_RULE}\n`;
}
function setRules(on, write) {
  for (const r of ruleFiles()) {
    const cur = readText(r.path);
    if (on ? cur.includes(MEMORY_RULE) : !hasMemoryRule(cur)) continue;
    const next = withRule(cur, on);
    // Dosyayı sadece bu blok için açtıysak (ör. ~/.codex/AGENTS.md) boş bırakmak yerine kaldır
    if (!next.trim()) fs.rmSync(r.path, { force: true });
    else write(r.path, next);
  }
}

/** İsteğe bağlı iki ayar (bağlıyken de değişir; MCP kaydına dokunmaz). `write`: yedekli yazma (index.js writeBacked) */
export function setMemoryOptions({ allow, remind }, write) {
  if (allow !== undefined) for (const t of memoryTargets().filter((x) => x.tool === 'claude')) setAllowed(t, !!allow, write);
  if (remind !== undefined) setRules(!!remind, write);
}

/** Bağla / kopar. Hata olan yer atlanır, diğerleri yapılır; sonuç yer yer döner. Kopunca isteğe bağlı ayarlar da geri alınır. */
export async function setMemoryConnection(on, { port, write, allow = false, remind = false }) {
  const url = mcpUrl(port);
  const results = [];
  for (const t of memoryTargets()) {
    try {
      if (t.tool === 'claude') {
        await cli(t, ['mcp', 'remove', '--scope', 'user', MCP_NAME]).catch(() => {});
        if (on) await cli(t, ['mcp', 'add', '--transport', 'http', '--scope', 'user', MCP_NAME, url]);
      } else {
        await cli(t, ['mcp', 'remove', MCP_NAME]).catch(() => {});
        if (on) await cli(t, ['mcp', 'add', MCP_NAME, '--url', url]);
      }
      results.push({ label: t.label, ok: true });
    } catch (e) {
      results.push({ label: t.label, ok: false, error: String(e.stderr || e.message || e).trim().slice(0, 300) });
    }
  }
  setMemoryOptions(on ? { allow, remind } : { allow: false, remind: false }, write);
  settingsRepo.set('memory_mcp', on ? '1' : '');
  return results;
}

/**
 * Bağlıyken adres eskidiyse (port değişti) yeniden bağlanmak için seçenekler, gerek yoksa null. Açılışta çağrılır (git kopyasında değil).
 * Seçenekler dosyalardan okunur; hatırlatma metni eski sürümdeyse de "açık" sayılır (kapatılmasın).
 */
export function staleConnection(st) {
  if (!st.on || !st.targets.some((t) => t.on && !t.current)) return null;
  return { allow: st.targets.some((t) => t.tool === 'claude' && t.allowed), remind: st.rules.some((r) => r.on) };
}

export function memoryConnectionState({ port }) {
  const url = mcpUrl(port);
  const targets = memoryTargets().map((t) => targetState(t, url));
  const rules = ruleFiles().map((r) => { const t = readText(r.path); return { ...r, on: hasMemoryRule(t), current: t.includes(MEMORY_RULE) }; });
  const claude = targets.filter((t) => t.tool === 'claude');
  return {
    on: settingsRepo.all().memory_mcp === '1', url, targets, rules, rule_text: MEMORY_RULE,
    allow: claude.length > 0 && claude.every((t) => t.allowed), remind: rules.every((r) => r.current),
  };
}
