// Model hesapları: varsayılanları bulma, ek hesap klasörleri, giriş akışları, Keychain'deki API anahtarları.
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';

import { accountsRepo, DATA_DIR } from './db.js';

const run = promisify(execFile);
const require = createRequire(import.meta.url);
export const KEYCHAIN_SERVICE = 'ai-office';
const HOME = os.homedir();

// Codex SDK kendi ikilisini getirir; giriş komutları için aynı ikiliyi kullanıyoruz.
export const CODEX_BIN = (() => {
  try {
    // Apple Silicon ve Intel Mac: npm o makineye uygun paketi kurar
    const x64 = process.arch === 'x64';
    const pkg = path.dirname(require.resolve(`@openai/codex-darwin-${x64 ? 'x64' : 'arm64'}/package.json`));
    const p = path.join(pkg, 'vendor', x64 ? 'x86_64-apple-darwin' : 'aarch64-apple-darwin', 'bin', 'codex');
    if (fs.existsSync(p)) return p;
  } catch { /* başka platform */ }
  return 'codex';
})();
// Kimi Code CLI (npm paketi) bu sunucunun node'uyla çalışır: Node 22 ister, launchd'nin PATH'inde node olmayabilir
export const KIMI_JS = path.join(path.dirname(require.resolve('@moonshot-ai/kimi-code/package.json')), 'dist', 'main.mjs');
const KIMI_HOME = path.join(HOME, '.kimi-code');
export const CLAUDE_BIN = (() => {
  for (const p of [path.join(HOME, '.local/bin/claude'), '/usr/local/bin/claude', '/opt/homebrew/bin/claude']) if (fs.existsSync(p)) return p;
  return 'claude';
})();

export const PROVIDERS = {
  claude: { name: 'Claude', modes: ['chat', 'agent'] },
  openai: { name: 'ChatGPT', modes: ['chat', 'agent'] },
  gemini: { name: 'Gemini', modes: ['chat', 'agent'] },
  kimi: { name: 'Kimi', modes: ['chat', 'agent'] },
};

// ---------- Keychain ----------
// Anahtar komut satırında görünmesin diye `security -i` ile stdin'den veriliyor.
function securityInteractive(command) {
  return new Promise((resolve, reject) => {
    const p = spawn('security', ['-i']);
    let err = '';
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code) => (code === 0 && !/error/i.test(err) ? resolve() : reject(new Error(err.trim() || `security exited with code ${code}`))));
    p.stdin.end(`${command}\n`);
  });
}
const q = (s) => `"${String(s).replace(/(["\\])/g, '\\$1')}"`;
export async function saveKey(accountId, key) {
  await securityInteractive(`add-generic-password -U -s ${q(KEYCHAIN_SERVICE)} -a ${q(accountId)} -w ${q(key)}`);
}
export async function readKey(accountId) {
  const { stdout } = await run('security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', accountId, '-w']);
  return stdout.trim();
}
export async function deleteKey(accountId) {
  try { await run('security', ['delete-generic-password', '-s', KEYCHAIN_SERVICE, '-a', accountId]); } catch { /* yoksa sorun değil */ }
}

// ---------- Oturum ortamı ----------
/** Bir hesabın alt süreçlerine verilecek ortam değişkenleri (her zaman process.env ile birleştirilir). */
export async function envFor(account) {
  const env = { ...process.env };
  delete env.CLAUDECODE; // ofis bir Claude oturumunun içinden başlatılmış olabilir
  if (account.provider === 'claude') {
    if (account.auth === 'subscription') {
      if (account.config_dir) env.CLAUDE_CONFIG_DIR = account.config_dir;
      delete env.ANTHROPIC_API_KEY;
    } else {
      env.ANTHROPIC_API_KEY = await readKey(account.id);
      delete env.CLAUDE_CODE_OAUTH_TOKEN;
    }
  }
  if (account.provider === 'openai' && account.config_dir) env.CODEX_HOME = account.config_dir;
  // Gemini (şimdilik sadece API anahtarı): anahtar ortamdan; ~/.gemini'deki ayar ve oturum dosyaları ortak
  if (account.provider === 'gemini') {
    env.GEMINI_API_KEY = await readKey(account.id);
    delete env.GOOGLE_API_KEY;
  }
  // Kimi: hesap klasörü KIMI_CODE_HOME (varsayılan ~/.kimi-code). API hesabının config.toml'u anahtarı KIMI_API_KEY'den okur
  if (account.provider === 'kimi') {
    if (account.config_dir) env.KIMI_CODE_HOME = account.config_dir; else delete env.KIMI_CODE_HOME;
    if (account.auth === 'api') env.KIMI_API_KEY = await readKey(account.id); else delete env.KIMI_API_KEY;
  }
  return env;
}

// ---------- Codex kullanım limitleri ----------
// Codex SDK limitleri iletmiyor; Codex her turda kendi oturum günlüğüne "rate_limits" yazıyor, en sonuncusunu oradan okuyoruz.
function newestRollouts(sessionsDir, max = 6) {
  const out = [];
  const desc = (dir) => { try { return fs.readdirSync(dir).sort().reverse(); } catch { return []; } };
  for (const y of desc(sessionsDir)) for (const m of desc(path.join(sessionsDir, y))) for (const d of desc(path.join(sessionsDir, y, m))) {
    for (const f of desc(path.join(sessionsDir, y, m, d))) {
      if (f.endsWith('.jsonl')) out.push(path.join(sessionsDir, y, m, d, f));
      if (out.length >= max) return out;
    }
  }
  return out;
}
export function readCodexLimits(account) {
  const dir = path.join(account.config_dir || path.join(HOME, '.codex'), 'sessions');
  for (const file of newestRollouts(dir)) {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    const lines = text.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('"rate_limits"')) continue;
      try {
        const find = (o) => (o && typeof o === 'object' ? (o.rate_limits || Object.values(o).map(find).find(Boolean)) : null);
        const rl = find(JSON.parse(lines[i]));
        if (!rl?.primary) continue;
        // Claude'un utilization değeriyle aynı ölçek: 0–1
        const conv = (w) => (w ? { utilization: (w.used_percent ?? 0) / 100, resetsAt: w.resets_at, windowMinutes: w.window_minutes, at: Date.now() } : null);
        return { five_hour: conv(rl.primary), seven_day: conv(rl.secondary) };
      } catch { /* bozuk satır */ }
    }
  }
  return null;
}

/** Codex'in arayüzde gösterdiği modeller (kendi önbelleğinden) ve config.toml'daki varsayılan. */
export function codexModels(account) {
  const home = account.config_dir || path.join(HOME, '.codex');
  let list = [];
  try {
    const d = JSON.parse(fs.readFileSync(path.join(home, 'models_cache.json'), 'utf8'));
    list = (Array.isArray(d) ? d : d.models || []).filter((m) => m.visibility === 'list')
      .map((m) => ({ value: m.slug, label: m.display_name || m.slug, description: m.description || '' }));
  } catch { /* önbellek yoksa boş */ }
  let def = null;
  try { def = (fs.readFileSync(path.join(home, 'config.toml'), 'utf8').match(/^model\s*=\s*"([^"]+)"/m) || [])[1] || null; } catch { /* yok */ }
  return { list, default: def };
}

// ---------- Durum ----------
export async function checkStatus(account) {
  try {
    if (account.provider === 'claude' && account.auth === 'subscription') {
      const env = await envFor(account);
      const { stdout } = await run(CLAUDE_BIN, ['auth', 'status'], { env, timeout: 20000 });
      const s = JSON.parse(stdout);
      return { ok: !!s.loggedIn, detail: s.loggedIn ? [s.email, s.orgName, s.subscriptionType].filter(Boolean).join(' · ') : 'Not signed in', email: s.email, plan: s.subscriptionType, org: s.orgName };
    }
    if (account.auth === 'api') {
      const key = await readKey(account.id).catch(() => '');
      return key ? { ok: true, detail: `API key ••••${key.slice(-4)}` } : { ok: false, detail: 'No API key saved' };
    }
    if (account.provider === 'kimi') {
      // Giriş bilgisi dosyada; planın Kimi Code'u kapsayıp kapsamadığı ancak ilk mesajda anlaşılır
      const signedIn = fs.existsSync(path.join(account.config_dir || KIMI_HOME, 'credentials', 'kimi-code.json'));
      return { ok: signedIn, detail: signedIn ? 'Signed in to Kimi Code' : 'Not signed in' };
    }
    if (account.provider === 'openai') {
      const env = await envFor(account);
      const { stdout, stderr } = await run(CODEX_BIN, ['login', 'status'], { env, timeout: 20000 });
      const out = `${stdout}${stderr}`.trim();
      return { ok: /logged in/i.test(out) && !/not logged in/i.test(out), detail: out.split('\n')[0] };
    }
  } catch (e) {
    return { ok: false, detail: String(e.stderr || e.message || e).split('\n')[0].slice(0, 200) };
  }
  return { ok: false, detail: 'Not supported yet' };
}

// ---------- Varsayılan hesaplar ----------
export async function ensureDefaults() {
  const existing = accountsRepo.list();
  // Varsayılan Claude hesabı sadece bu Mac'te Claude Code'a giriş yapılmışsa eklenir (yoksa silinemeyen, çalışmayan bir hesap kalıyordu;
  // yeni oturum da onu seçiyordu). Sonradan `claude` ile giriş yapılırsa bir sonraki açılışta eklenir.
  if (!existing.some((a) => a.provider === 'claude' && a.is_default)) {
    const st = await checkStatus({ id: 'claude-main', provider: 'claude', auth: 'subscription' });
    if (st.ok) accountsRepo.insert({ id: 'claude-main', provider: 'claude', auth: 'subscription', label: st.org ? `${st.org}` : 'Claude', is_default: true, meta: { email: st.email, plan: st.plan } });
  }
  if (!existing.some((a) => a.provider === 'openai' && a.is_default) && fs.existsSync(path.join(HOME, '.codex', 'auth.json'))) {
    accountsRepo.insert({ id: 'chatgpt-main', provider: 'openai', auth: 'subscription', label: 'ChatGPT', is_default: true });
  }
  if (!existing.some((a) => a.provider === 'kimi' && a.is_default) && fs.existsSync(path.join(KIMI_HOME, 'credentials', 'kimi-code.json'))) {
    accountsRepo.insert({ id: 'kimi-main', provider: 'kimi', auth: 'subscription', label: 'Kimi', is_default: true });
  }
}

// ---------- Hesap ekleme ----------
/** Anahtarı kaydetmeden önce Google'a sor (model listesi: ücretsiz, model çağrısı değil). */
async function checkGeminiKey(key) {
  if (!key || /\s/.test(key)) throw new Error('Paste your Gemini API key (from Google AI Studio)');
  let r;
  try { r = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1', { headers: { 'x-goog-api-key': key }, signal: AbortSignal.timeout(15_000) }); }
  catch { throw new Error('Could not reach Google to check the key. Check the internet connection and try again.'); }
  if (r.status === 400 || r.status === 401 || r.status === 403) throw new Error('Google did not accept this API key');
  if (!r.ok) throw new Error(`Google could not check the key right now (HTTP ${r.status}). Try again.`);
}

/**
 * Kimi Platform anahtarını kaydetmeden önce model listesini sor (ücretsiz, model çağrısı değil). Önce platform.kimi.ai, olmazsa platform.kimi.com.
 * Kimi Code'un `/login` → API key akışının yazdığı ayarın aynısı için platform ve modeller döner.
 */
const KIMI_PLATFORMS = [
  { id: 'moonshot-ai', baseUrl: 'https://api.moonshot.ai/v1' },
  { id: 'moonshot-cn', baseUrl: 'https://api.moonshot.cn/v1' },
];
async function checkKimiKey(key) {
  if (!key || /\s/.test(key)) throw new Error('Paste your Kimi Platform API key (from platform.kimi.ai)');
  for (const platform of KIMI_PLATFORMS) {
    let r;
    try { r = await fetch(`${platform.baseUrl}/models`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15_000) }); }
    catch { continue; }
    if (r.status === 401 || r.status === 403) continue;
    if (!r.ok) throw new Error(`Kimi could not check the key right now (HTTP ${r.status}). Try again.`);
    const models = ((await r.json()).data || []).filter((m) => String(m.id).startsWith('kimi-k') && m.supports_tool_use !== false);
    if (!models.length) throw new Error('This key works, but it has no Kimi models that can use tools');
    return { platform, models };
  }
  throw new Error('Kimi did not accept this API key (checked platform.kimi.ai and platform.kimi.com)');
}
/** API hesabının config.toml'u: anahtar dosyada değil, ortamdan (api_key_env). */
export function kimiApiConfig({ platform, models }) {
  const s = (v) => JSON.stringify(String(v));
  const caps = (m) => ['tool_use', ...(m.supports_reasoning ? ['thinking'] : []), ...(m.supports_image_in ? ['image_in'] : []), ...(m.supports_video_in ? ['video_in'] : [])];
  const out = [`default_model = ${s(`${platform.id}/${models[0].id}`)}`, '', `[providers.${s(platform.id)}]`, 'type = "kimi"', `base_url = ${s(platform.baseUrl)}`, 'api_key_env = "KIMI_API_KEY"'];
  for (const m of models) {
    out.push('', `[models.${s(`${platform.id}/${m.id}`)}]`, `provider = ${s(platform.id)}`, `model = ${s(m.id)}`,
      `max_context_size = ${Number(m.context_length) || 131072}`, `capabilities = [ ${caps(m).map(s).join(', ')} ]`);
    if (m.display_name) out.push(`display_name = ${s(m.display_name)}`);
  }
  return `${out.join('\n')}\n`;
}

const LINKED = ['settings.json', 'CLAUDE.md', 'skills', 'agents', 'commands'];

export async function createAccount({ provider, auth, label, key }) {
  const id = `${provider === 'openai' ? 'chatgpt' : provider}-${crypto.randomBytes(3).toString('hex')}`;
  let config_dir = null;
  if (provider === 'kimi') {
    // Kimi'de her hesabın kendi klasörü var (giriş bilgisi, ayar, oturumlar); API hesabında ayar anahtarın adını taşır
    const checked = auth === 'api' ? await checkKimiKey(key) : null;
    config_dir = path.join(DATA_DIR, 'accounts', id, 'kimi');
    fs.mkdirSync(config_dir, { recursive: true, mode: 0o700 });
    if (checked) fs.writeFileSync(path.join(config_dir, 'config.toml'), kimiApiConfig(checked), { mode: 0o600 });
  } else if (auth === 'subscription') {
    config_dir = path.join(DATA_DIR, 'accounts', id, provider === 'claude' ? 'claude' : 'codex');
    fs.mkdirSync(config_dir, { recursive: true, mode: 0o700 });
    if (provider === 'claude') {
      // Ayarlar, skiller ve CLAUDE.md her hesapta aynı olsun
      for (const name of LINKED) {
        const src = path.join(HOME, '.claude', name);
        if (fs.existsSync(src)) try { fs.symlinkSync(src, path.join(config_dir, name)); } catch { /* zaten var */ }
      }
    } else {
      const src = path.join(HOME, '.codex', 'config.toml');
      if (fs.existsSync(src)) try { fs.copyFileSync(src, path.join(config_dir, 'config.toml')); } catch { /* yok */ }
    }
  }
  if (auth === 'api') {
    if (provider === 'claude' && (!key || !/^sk-ant-/.test(key))) throw new Error('This does not look like an Anthropic API key (it should start with sk-ant-)');
    if (provider === 'gemini') await checkGeminiKey(key);
    if (provider === 'openai') throw new Error('API keys are not supported for ChatGPT yet');
    await saveKey(id, key);
  }
  return accountsRepo.insert({ id, provider, auth, label: label || PROVIDERS[provider].name, config_dir });
}

export async function removeAccount(account) {
  if (account.is_default) throw new Error('The default account cannot be removed');
  if (account.auth === 'api') await deleteKey(account.id);
  if (account.config_dir && account.config_dir.startsWith(path.join(DATA_DIR, 'accounts'))) {
    fs.rmSync(path.dirname(account.config_dir), { recursive: true, force: true });
  }
  accountsRepo.remove(account.id);
}

// ---------- Giriş (tarayıcıda açılır) ----------
const logins = new Map(); // accountId -> { proc, output, started }

export function loginCommand(account) {
  if (account.provider === 'claude') return `CLAUDE_CONFIG_DIR=${q(account.config_dir)} ${CLAUDE_BIN} auth login`;
  if (account.provider === 'openai') return `CODEX_HOME=${q(account.config_dir)} ${q(CODEX_BIN)} login`;
  if (account.provider === 'kimi') return `KIMI_CODE_HOME=${q(account.config_dir)} ${q(process.execPath)} ${q(KIMI_JS)} login`;
  return '';
}

/** Bu Mac'te giriş akışını başlatır; tarayıcı açılır, kullanıcı girişi orada tamamlar. */
export async function startLogin(account) {
  if (account.auth !== 'subscription' || !account.config_dir) throw new Error('This account does not need a sign-in');
  const prev = logins.get(account.id);
  if (prev?.proc && prev.proc.exitCode === null) return { running: true };
  const env = await envFor(account);
  const [bin, args] = account.provider === 'claude' ? [CLAUDE_BIN, ['auth', 'login']]
    : account.provider === 'kimi' ? [process.execPath, [KIMI_JS, 'login']] : [CODEX_BIN, ['login']];
  const proc = spawn(bin, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const state = { proc, output: '', started: Date.now() };
  const onData = (d) => { state.output = (state.output + d).slice(-4000); };
  proc.stdout.on('data', onData);
  proc.stderr.on('data', onData);
  setTimeout(() => { if (proc.exitCode === null) proc.kill(); }, 10 * 60 * 1000);
  logins.set(account.id, state);
  return { running: true };
}

export function loginState(account) {
  const s = logins.get(account.id);
  if (!s) return null;
  // Tarayıcıda açılamazsa kullanıcı adresi elle açabilsin
  const url = (s.output.match(/https:\/\/\S+/) || [])[0] || null;
  return { running: s.proc.exitCode === null, exitCode: s.proc.exitCode, url };
}
