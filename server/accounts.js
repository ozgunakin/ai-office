// Model accounts: finding defaults, extra account folders, sign-in flows, API keys in the Keychain.
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';

import { accountsRepo, DATA_DIR } from './db.js';
import { IS_WIN, deleteSecret, findClaude, findCodex, linkDir, linkFile, readSecret, saveSecret, secretEnvLine } from './platform.js';

const run = promisify(execFile);
const require = createRequire(import.meta.url);
export const KEYCHAIN_SERVICE = 'ai-office';
const HOME = os.homedir();

// The Codex SDK ships its own binary; we use the same binary for sign-in commands (npm installs the right package for the machine).
export const CODEX_BIN = findCodex(require.resolve);
// Kimi Code CLI (npm package) runs with this server's node: it needs Node 22, and launchd's PATH may not have node
export const KIMI_JS = path.join(path.dirname(require.resolve('@moonshot-ai/kimi-code/package.json')), 'dist', 'main.mjs');
const KIMI_HOME = path.join(HOME, '.kimi-code');
export const CLAUDE_BIN = findClaude(HOME);

export const PROVIDERS = {
  claude: { name: 'Claude', modes: ['chat', 'agent'] },
  openai: { name: 'ChatGPT', modes: ['chat', 'agent'] },
  gemini: { name: 'Gemini', modes: ['chat', 'agent'] },
  kimi: { name: 'Kimi', modes: ['chat', 'agent'] },
};

// ---------- API keys (Keychain on Mac, a per-user encrypted file on Windows; see platform.js) ----------
const secret = (accountId) => ({ service: KEYCHAIN_SERVICE, account: accountId, dir: DATA_DIR });
export const saveKey = (accountId, key) => saveSecret({ ...secret(accountId), value: key });
export const readKey = (accountId) => readSecret(secret(accountId));
export const deleteKey = (accountId) => deleteSecret(secret(accountId));
/** Line in the Terminal script that reads the key into an environment variable */
export const keyEnvLine = (name, accountId) => secretEnvLine(name, secret(accountId));

// ---------- Session environment ----------
/** Environment variables for an account's child processes (always merged with process.env). */
export async function envFor(account) {
  const env = { ...process.env };
  delete env.CLAUDECODE; // the office may have been started from inside a Claude session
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
  // Gemini (API key only for now): key from the environment; settings and session files in ~/.gemini are shared
  if (account.provider === 'gemini') {
    env.GEMINI_API_KEY = await readKey(account.id);
    delete env.GOOGLE_API_KEY;
  }
  // Kimi: account folder is KIMI_CODE_HOME (default ~/.kimi-code). The API account's config.toml reads the key from KIMI_API_KEY
  if (account.provider === 'kimi') {
    if (account.config_dir) env.KIMI_CODE_HOME = account.config_dir; else delete env.KIMI_CODE_HOME;
    if (account.auth === 'api') env.KIMI_API_KEY = await readKey(account.id); else delete env.KIMI_API_KEY;
  }
  return env;
}

// ---------- Codex usage limits ----------
// The Codex SDK doesn't pass limits on; Codex writes "rate_limits" to its session log every turn, and we read the latest one from there.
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
        // Same scale as Claude's utilization value: 0–1
        const conv = (w) => (w ? { utilization: (w.used_percent ?? 0) / 100, resetsAt: w.resets_at, windowMinutes: w.window_minutes, at: Date.now() } : null);
        return { five_hour: conv(rl.primary), seven_day: conv(rl.secondary) };
      } catch { /* broken line */ }
    }
  }
  return null;
}

/** Models Codex shows in its UI (from its own cache) and the default in config.toml. */
export function codexModels(account) {
  const home = account.config_dir || path.join(HOME, '.codex');
  let list = [];
  try {
    const d = JSON.parse(fs.readFileSync(path.join(home, 'models_cache.json'), 'utf8'));
    list = (Array.isArray(d) ? d : d.models || []).filter((m) => m.visibility === 'list')
      .map((m) => ({ value: m.slug, label: m.display_name || m.slug, description: m.description || '' }));
  } catch { /* empty if there is no cache */ }
  let def = null;
  try { def = (fs.readFileSync(path.join(home, 'config.toml'), 'utf8').match(/^model\s*=\s*"([^"]+)"/m) || [])[1] || null; } catch { /* missing */ }
  return { list, default: def };
}

// ---------- Status ----------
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
      // Sign-in info is in a file; whether the plan covers Kimi Code is only known at the first message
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

// ---------- Default accounts ----------
export async function ensureDefaults() {
  const existing = accountsRepo.list();
  // The default Claude account is added only if Claude Code is signed in on this Mac (otherwise a broken account that couldn't be deleted remained;
  // new sessions picked it too). If you sign in with `claude` later, it is added on the next start.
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

// ---------- Adding accounts ----------
/** Ask Google before saving the key (model list: free, not a model call). */
async function checkGeminiKey(key) {
  if (!key || /\s/.test(key)) throw new Error('Paste your Gemini API key (from Google AI Studio)');
  let r;
  try { r = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1', { headers: { 'x-goog-api-key': key }, signal: AbortSignal.timeout(15_000) }); }
  catch { throw new Error('Could not reach Google to check the key. Check the internet connection and try again.'); }
  if (r.status === 400 || r.status === 401 || r.status === 403) throw new Error('Google did not accept this API key');
  if (!r.ok) throw new Error(`Google could not check the key right now (HTTP ${r.status}). Try again.`);
}

/**
 * Ask for the model list before saving a Kimi Platform key (free, not a model call). Tries platform.kimi.ai first, then platform.kimi.com.
 * Returns the platform and models, to write the same config as Kimi Code's `/login` → API key flow.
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
/** The API account's config.toml: the key isn't in the file, it comes from the environment (api_key_env). */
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
    // In Kimi each account has its own folder (sign-in info, config, sessions); for an API account the config holds the key's name
    const checked = auth === 'api' ? await checkKimiKey(key) : null;
    config_dir = path.join(DATA_DIR, 'accounts', id, 'kimi');
    fs.mkdirSync(config_dir, { recursive: true, mode: 0o700 });
    if (checked) fs.writeFileSync(path.join(config_dir, 'config.toml'), kimiApiConfig(checked), { mode: 0o600 });
  } else if (auth === 'subscription') {
    config_dir = path.join(DATA_DIR, 'accounts', id, provider === 'claude' ? 'claude' : 'codex');
    fs.mkdirSync(config_dir, { recursive: true, mode: 0o700 });
    if (provider === 'claude') {
      // Settings, skills and CLAUDE.md are the same in every account
      for (const name of LINKED) {
        const src = path.join(HOME, '.claude', name);
        if (fs.existsSync(src)) try { (fs.statSync(src).isDirectory() ? linkDir : linkFile)(src, path.join(config_dir, name)); } catch { /* already exists */ }
      }
    } else {
      const src = path.join(HOME, '.codex', 'config.toml');
      if (fs.existsSync(src)) try { fs.copyFileSync(src, path.join(config_dir, 'config.toml')); } catch { /* missing */ }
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

// ---------- Sign-in (opens in the browser) ----------
const logins = new Map(); // accountId -> { proc, output, started }

const q = (s) => `"${String(s).replace(/(["\\])/g, '\\$1')}"`;
/** Command that does the same sign-in in Terminal (PowerShell syntax on Windows) */
export function loginCommand(account) {
  if (IS_WIN) {
    const ps = (v) => `'${String(v).replace(/'/g, "''")}'`;
    if (account.provider === 'claude') return `$env:CLAUDE_CONFIG_DIR=${ps(account.config_dir)}; & ${ps(CLAUDE_BIN)} auth login`;
    if (account.provider === 'openai') return `$env:CODEX_HOME=${ps(account.config_dir)}; & ${ps(CODEX_BIN)} login`;
    if (account.provider === 'kimi') return `$env:KIMI_CODE_HOME=${ps(account.config_dir)}; & ${ps(process.execPath)} ${ps(KIMI_JS)} login`;
    return '';
  }
  if (account.provider === 'claude') return `CLAUDE_CONFIG_DIR=${q(account.config_dir)} ${CLAUDE_BIN} auth login`;
  if (account.provider === 'openai') return `CODEX_HOME=${q(account.config_dir)} ${q(CODEX_BIN)} login`;
  if (account.provider === 'kimi') return `KIMI_CODE_HOME=${q(account.config_dir)} ${q(process.execPath)} ${q(KIMI_JS)} login`;
  return '';
}

/** Starts the sign-in flow on this Mac; a browser opens and the user finishes signing in there. */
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
  // If the browser can't be opened, let the user open the URL by hand
  const url = (s.output.match(/https:\/\/\S+/) || [])[0] || null;
  return { running: s.proc.exitCode === null, exitCode: s.proc.exitCode, url };
}
