// "Ask memory": a question to memory. Only when the user asks; no session is opened, no file is written, the answer streams in.
// With Shared memory off: the note files of the chosen scope go to the model together with the question (one call, no tools).
// With it on (conversations are copied): search terms are pulled from the question (small call), and notes and conversations are searched with
// Shared memory's own search; the hits (plus the scope's notes if it's small) go to the model. Search code is in memory-mcp.js; only prompts here.
import fs from 'node:fs';
import os from 'node:os';

import { query } from '@anthropic-ai/claude-agent-sdk';

import { CODEX_BIN, envFor } from './accounts.js';
import { CHAT_DIR } from './runners/claude.js';
import { CodexRpc } from './runners/codex-rpc.js';

export const ASK_PROVIDERS = ['claude', 'openai'];
const MAX_TEXT = 400_000; // modele gidecek en fazla not metni (~100k token)
const home = (p) => String(p || '').replace(os.homedir(), '~');
const readSafe = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };

const SYSTEM = `You answer questions about a person's notes: the memory and instruction files their AI assistants keep for their work.
You get the notes, each under its file path, then the question.
- Answer only from these notes. If they do not say, say so plainly; do not guess or fill in from general knowledge.
- After each fact, name the file it comes from in parentheses, as its path (for example ~/.claude/CLAUDE.md).
- When notes disagree, say so and prefer the one that looks newer (dates in the text, or the file's modified date).
- Never repeat secrets (passwords, tokens, API keys), even if a note contains one.
- Be short and direct. Answer in the language of the question. Do not use tools.`;

// Shared memory path: search terms first, then the answer from the hits
export const KEYWORDS_SYSTEM = `You turn a question into searches for a keyword search engine over a person's notes and past AI conversations.
- Write 2 to 4 searches, one per line, each 1 to 4 distinctive words: names, systems, files, commands, error text. No filler words.
- If the question is not in English, write each search in the question's language and also in English.
- Output only the searches: no numbering, quotes or other text.`;
export const SHARED_SYSTEM = `You answer questions about a person's past work, from search results: excerpts of their notes and of their past AI conversations (Claude Code, Codex, Claude Desktop, AI Office), and sometimes the full notes of one project.
- Answer only from these. If they do not answer the question, say so plainly and name what was searched; do not guess or fill in from general knowledge.
- After each fact, name its source in parentheses: a note as its path (for example ~/.claude/CLAUDE.md), a conversation as its title, tool and date.
- When sources disagree, say so and prefer the newer one.
- Never repeat secrets (passwords, tokens, API keys), even if an excerpt contains one.
- Be short and direct. Answer in the language of the question. Do not use tools.`;
/** Searches from the terms reply: one per line, at most 6; the question itself if empty */
export function parseSearches(text, question) {
  const out = [...new Set(String(text || '').split('\n').map((l) => l.replace(/^[\s\-*\d.)"'`]+|["'`]+$/g, '').trim()).filter((l) => l.length >= 2 && l.length <= 80))].slice(0, 6);
  return out.length ? out : [String(question).slice(0, 200)];
}
/** Text for the model from the hits; the scope's notes (if small) first */
export function sharedPrompt({ scopeName, notes, notesFiles, convs, searches, question }) {
  const parts = [`Searched for: ${searches.join(' · ')}`];
  if (notes) parts.push('', `Full notes for ${scopeName}:`, '', notes);
  if (notesFiles.length) parts.push('', 'Note excerpts found:', '', ...notesFiles.map((n) => `### ${home(n.path)}:${n.line}${n.mtime ? ` (modified ${new Date(n.mtime).toISOString().slice(0, 10)})` : ''}\n${n.snip}`));
  if (convs.length) parts.push('', 'Conversation excerpts found:', '', ...convs.map((c) => `### "${c.title}" · ${c.tool} · ${new Date(c.ts || c.updated_at).toISOString().slice(0, 10)}${c.cwd ? ` · ${home(c.cwd)}` : ''}\n${c.text}`));
  if (!notes && !notesFiles.length && !convs.length) parts.push('', '(nothing found)');
  parts.push('', '---', '', `Question: ${question}`);
  return parts.join('\n');
}

/** Text for the model: each file with its path and modified date; truncated if too long (and says so) */
export function notesText(files) {
  const parts = [];
  for (const f of files) {
    const body = readSafe(f.path).trim();
    if (!body) continue;
    const when = f.mtime ? ` (modified ${new Date(f.mtime).toISOString().slice(0, 10)})` : '';
    parts.push(`### ${home(f.path)}${when}\n\n${body}`);
  }
  let text = parts.join('\n\n');
  if (text.length > MAX_TEXT) text = `${text.slice(0, MAX_TEXT)}\n\n… (cut: ${text.length - MAX_TEXT} more characters of notes were left out)`;
  return { text, count: parts.length };
}

export function askPrompt(scopeName, notes, question) {
  return [`Notes for: ${scopeName}`, '', notes || '(no notes)', '', '---', '', `Question: ${question}`].join('\n');
}

/**
 * Ask the question; text chunks arrive via `onDelta`. `signal` cancels (when the user closes the window).
 * Returns: { text, cost } (cost only for Claude, meaningful on an API account).
 */
export async function askMemory({ account, model, prompt, onDelta = () => {}, signal, system = SYSTEM }) {
  if (!ASK_PROVIDERS.includes(account.provider)) throw new Error('Ask memory works with Claude and ChatGPT accounts for now');
  const env = await envFor(account);
  return account.provider === 'claude' ? askClaude({ env, model, prompt, onDelta, signal, system }) : askCodex({ env, model, prompt, onDelta, signal, system });
}

async function askClaude({ env, model, prompt, onDelta, signal, system }) {
  const abortController = new AbortController();
  signal?.addEventListener('abort', () => abortController.abort(), { once: true });
  const q = query({
    prompt,
    options: {
      cwd: CHAT_DIR, env, ...(model ? { model } : {}), tools: [], settingSources: [], maxTurns: 1, persistSession: false,
      systemPrompt: system, includePartialMessages: true, abortController,
    },
  });
  let text = '', cost = 0;
  for await (const msg of q) {
    if (msg.type === 'stream_event' && msg.event?.type === 'content_block_delta' && msg.event.delta?.type === 'text_delta') {
      text += msg.event.delta.text; onDelta(msg.event.delta.text);
    } else if (msg.type === 'result') {
      cost = msg.total_cost_usd || 0;
      if (msg.is_error && !text) throw new Error(msg.result || (msg.errors || []).join(' ') || 'Claude could not answer');
      if (!text && msg.result) { text = msg.result; onDelta(text); }
    }
  }
  return { text, cost };
}

// Codex: ephemeral thread, leaves no trace in Codex history; read-only, never asks for approval, requests are denied
async function askCodex({ env, model, prompt, onDelta, signal, system }) {
  let text = '', done, failed;
  const finished = new Promise((resolve, reject) => { done = resolve; failed = reject; });
  finished.catch(() => {}); // an early error (initialize) must not crash the process with an unhandled rejection
  const rpc = new CodexRpc(CODEX_BIN, env, {
    onRequest: (r) => rpc.reject(r.id),
    onClose: (e) => failed(e),
    onNotification: (method, p) => {
      if (method === 'item/agentMessage/delta' && p.delta) { text += p.delta; onDelta(p.delta); }
      else if (method === 'error' && !p.willRetry) failed(new Error(p.error?.message || 'Codex error'));
      else if (method === 'turn/completed') {
        if (p.turn?.status === 'failed') failed(new Error(p.turn.error?.message || 'Codex could not answer'));
        else done();
      }
    },
  });
  const stop = () => { failed(new Error('Cancelled')); rpc.dispose(); };
  signal?.addEventListener('abort', stop, { once: true });
  try {
    await rpc.request('initialize', { clientInfo: { name: 'ai_office', title: 'AI Office', version: '0.1.0' } });
    rpc.write({ method: 'initialized', params: {} });
    const t = await rpc.request('thread/start', {
      cwd: CHAT_DIR, sandbox: 'read-only', approvalPolicy: 'never', ephemeral: true, developerInstructions: system, ...(model ? { model } : {}),
    });
    await rpc.request('turn/start', { threadId: t.thread.id, input: [{ type: 'text', text: prompt, text_elements: [] }], model: model || null });
    await finished;
    return { text, cost: 0 };
  } finally {
    signal?.removeEventListener('abort', stop);
    rpc.dispose();
  }
}
