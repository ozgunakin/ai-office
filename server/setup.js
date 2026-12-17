// Setup helper (Settings → Model Accounts → Set up): what is needed to connect a model and what this Mac has.
// Read only: installs nothing, writes no files. Install commands are run by the user or by the setup session they open.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { IS_WIN } from './platform.js';

const HOME = os.homedir();

/**
 * Per provider: ways to connect (with the auth value from Add account), whether it is ready inside AI Office, the command to use it in Terminal.
 * ChatGPT (Codex), Gemini CLI and Kimi Code ship with AI Office's own packages; Claude sessions also run on the SDK's own binary,
 * only the subscription sign-in needs the `claude` program.
 */
export const SETUP = {
  claude: {
    name: 'Claude', bin: 'claude',
    ways: [
      { auth: 'subscription', title: 'Claude subscription', need: 'A Claude Pro or Max plan.', where: 'https://claude.ai/upgrade', cost: 'Monthly plan, with usage limits that reset every few hours.' },
      { auth: 'api', title: 'Anthropic API key', need: 'An API key from the Anthropic Console.', where: 'https://console.anthropic.com/settings/keys', cost: 'Pay as you go, per token.' },
    ],
    install: [{ label: 'Installer', cmd: 'curl -fsSL https://claude.ai/install.sh | bash' }, { label: 'npm', cmd: 'npm install -g @anthropic-ai/claude-code' }],
  },
  openai: {
    name: 'ChatGPT', bin: 'codex', builtIn: true,
    ways: [
      { auth: 'subscription', title: 'ChatGPT subscription', need: 'A ChatGPT Plus, Pro, Business or Enterprise plan.', where: 'https://chatgpt.com/pricing', cost: 'Monthly plan; Codex has its own usage limits.' },
    ],
    install: [{ label: 'npm', cmd: 'npm install -g @openai/codex' }, { label: 'Homebrew', cmd: 'brew install --cask codex' }],
  },
  gemini: {
    name: 'Gemini', bin: 'gemini', builtIn: true,
    ways: [
      { auth: 'api', title: 'Gemini API key', need: 'An API key from Google AI Studio.', where: 'https://aistudio.google.com/apikey', cost: 'Free tier with daily limits; pay as you go after that. Sign-in with a Google account comes later.' },
    ],
    install: [{ label: 'npm', cmd: 'npm install -g @google/gemini-cli' }, { label: 'Homebrew', cmd: 'brew install gemini-cli' }],
  },
  kimi: {
    name: 'Kimi', bin: 'kimi', builtIn: true,
    ways: [
      { auth: 'subscription', title: 'Kimi Code plan', need: 'A Kimi plan that includes Kimi Code (Kimi Work alone is not enough).', where: 'https://www.kimi.com', cost: 'Monthly plan.' },
      { auth: 'api', title: 'Kimi Platform API key', need: 'An API key from the Kimi Platform.', where: 'https://platform.kimi.ai', cost: 'Pay as you go, per token.' },
    ],
    install: [{ label: 'npm', cmd: 'npm install -g @moonshot-ai/kimi-code' }],
  },
};

/** Terminal's PATH: since launchd's PATH is narrow, known install locations are checked too (including every node version in nvm). */
export function searchDirs(env = process.env, home = HOME) {
  const nvm = path.join(home, '.nvm', 'versions', 'node');
  let nodes = [];
  try { nodes = fs.readdirSync(nvm).sort().reverse().map((v) => path.join(nvm, v, 'bin')); } catch { /* no nvm */ }
  // On Windows PATH is separated by ; and may be named Path; npm's global programs are in %APPDATA%\npm
  const pathVar = env[Object.keys(env).find((k) => k.toUpperCase() === 'PATH') || 'PATH'];
  const extra = IS_WIN
    ? [path.join(home, '.local', 'bin'), env.APPDATA && path.join(env.APPDATA, 'npm'), path.join(home, '.bun', 'bin'), env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Volta', 'bin')]
    : [path.join(home, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', path.join(home, '.npm-global', 'bin'), path.join(home, '.bun', 'bin'), path.join(home, '.volta', 'bin'), ...nodes];
  const dirs = [...String(pathVar || '').split(path.delimiter), ...extra];
  return [...new Set(dirs.filter(Boolean))];
}
/** Executable program: on Mac a file with execute permission, on Windows one with a .exe / .cmd / .bat extension (no permission concept) */
const WIN_EXT = ['.exe', '.cmd', '.bat'];
export function findBin(name, dirs) {
  for (const d of dirs) {
    if (IS_WIN) {
      for (const ext of WIN_EXT) { const p = path.join(d, name + ext); try { if (fs.statSync(p).isFile()) return p; } catch { /* none */ } }
      continue;
    }
    const p = path.join(d, name);
    try { fs.accessSync(p, fs.constants.X_OK); if (fs.statSync(p).isFile()) return p; } catch { /* none */ }
  }
  return null;
}
const tilde = (p) => (p && p.startsWith(HOME) ? `~${p.slice(HOME.length)}` : p);

/** What this Mac has: each provider's Terminal program, npm and Homebrew (for install commands). */
export function detectSetup({ env = process.env, home = HOME } = {}) {
  const dirs = searchDirs(env, home);
  const tools = { npm: tilde(findBin('npm', dirs)), brew: tilde(findBin('brew', dirs)) };
  const providers = {};
  for (const [k, p] of Object.entries(SETUP)) providers[k] = { ...p, terminal: tilde(findBin(p.bin, dirs)) };
  return { providers, tools };
}

/** First message of the setup session: the user sees it, the model guides step by step. Keys/passwords are never written to the chat. */
export function setupPrompt(provider, info) {
  const p = info.providers[provider];
  const ways = p.ways.map((w) => `- ${w.title}: ${w.need} Get it at ${w.where}. ${w.cost}`);
  const installs = p.install.map((x) => `- ${x.label}: ${x.cmd}`);
  return [
    `Help me set up ${p.name} on this Mac, one step at a time. I use AI Office, a local app that runs my Claude, ChatGPT, Gemini and Kimi sessions.`,
    '',
    'What is already known:',
    p.builtIn ? `- AI Office already includes the ${p.name} program it needs. To use ${p.name} inside AI Office I only need an account.`
      : `- AI Office runs Claude sessions with its own copy of Claude Code. Signing in with a Claude subscription needs the \`claude\` program on this Mac.`,
    `- \`${p.bin}\` in Terminal: ${p.terminal ? `installed at ${p.terminal}` : 'not found'}.`,
    `- npm: ${info.tools.npm || 'not found'}; Homebrew: ${info.tools.brew || 'not found'}.`,
    '',
    'Ways to connect:',
    ...ways,
    '',
    `To use ${p.name} in Terminal too, it can be installed with:`,
    ...installs,
    '',
    'Please:',
    '1. Check what is on this Mac before suggesting anything (versions, whether I am already signed in). Read only.',
    '2. Ask me which way I want to connect, and explain the difference in a sentence or two if I am unsure.',
    `3. ${p.builtIn ? 'If I want to use it in Terminal too, offer' : 'If I want a subscription sign-in or Terminal use and the program is missing, offer'} to install it with one of the commands above. Ask before running anything.`,
    '4. Tell me exactly where to click in AI Office to finish: Settings → Model Accounts → the + Account button next to ' + `${p.name}.`,
    '   Sign-ins open in the browser on this Mac; API keys are pasted there and saved in the macOS Keychain.',
    '',
    'Rules:',
    '- Never ask me to paste an API key, password or token into this chat, and never write one to a file.',
    '- Do not use sudo. If something fails because of file permissions, explain the fix and let me run it myself.',
    '- Do not change AI Office or its data folder (~/.ai-office). Do not edit shell profiles without asking.',
    '- Keep each reply short, and answer in the language I write in.',
  ].join('\n');
}
