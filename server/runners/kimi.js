// Kimi session: Kimi Code CLI `kimi acp` (shared part in acp.js). Account folder KIMI_CODE_HOME (default ~/.kimi-code);
// for an API key account the key comes from the environment (KIMI_API_KEY); the account's config.toml only holds its name (api_key_env).
import { KIMI_JS } from '../accounts.js';
import { AcpLive, acpModelLister } from './acp.js';
import { CodexRpc } from './codex-rpc.js';

export const KIMI_MODES = ['default', 'auto', 'yolo', 'plan'];

function spawnAcp(env, cwd, handlers, Rpc = CodexRpc) {
  return new Rpc(process.execPath, env, { ...handlers, args: [KIMI_JS, 'acp'], cwd, label: 'Kimi', jsonrpc: true });
}

// Kimi tool names are the same as Claude's (Read, Write, Edit, Bash, Grep…); if the name is missing from the title it is inferred from the kind and input
const inferName = (tc) => {
  const i = tc.rawInput || {};
  switch (tc.kind) {
    case 'edit': return 'old_string' in i || 'old_str' in i ? 'Edit' : 'Write';
    case 'execute': return 'Bash';
    case 'read': return 'pattern' in i ? 'Search' : 'Read';
    case 'fetch': return 'url' in i ? 'WebFetch' : 'WebSearch';
    default: return null;
  }
};
const isName = (t) => /^[A-Z][A-Za-z]+$/.test(t || '');
const done = (s) => s === 'completed' || s === 'failed';

export class KimiLive extends AcpLive {
  static agent = 'Kimi';
  static modes = KIMI_MODES;
  spawnRpc(env, cwd, handlers, Rpc) { return spawnAcp(env, cwd, handlers, Rpc); }
  toolName(tc) { return (isName(tc?.title) && tc.title) || inferName(tc || {}) || tc?.title || 'Tool'; }
  toolSummary(tc) {
    const ask = (tc.content || []).map((c) => c.content?.text || '').find((t) => t.startsWith('Requesting approval to '));
    return tc.locations?.[0]?.path || tc.content?.find((c) => c.type === 'diff')?.path || tc.rawInput?.command
      || (ask && ask.slice('Requesting approval to '.length)) || tc.title || this.toolName(tc);
  }
  missingSession() { return /session not found|invalid session/i; }
  isChoice(p) { return (p.options || []).some((o) => /^(q\d+_|plan_)/.test(o.optionId || '')); }

  /**
   * While the model writes arguments, Kimi opens a tool by name first ("pending", arguments in chunks), and once it starts running
   * sends an update with the full input to the same id. The row is written only when the full input (or result) arrives; the name comes from the first open.
   */
  toolCall(tc) {
    if (tc.kind === 'think' || this.tools.has(tc.toolCallId)) return super.toolCall(tc);
    if (tc.status === 'pending' && tc.rawInput === undefined) { this.tools.set(tc.toolCallId, { lazy: true, name: tc.title }); return; }
    super.toolCall(tc);
  }
  toolUpdate(u) {
    const t = this.tools.get(u.toolCallId);
    if (t?.lazy && (u.rawInput !== undefined || done(u.status))) {
      this.tools.delete(u.toolCallId);
      super.toolCall({ ...u, title: isName(t.name) ? t.name : u.title, status: 'in_progress' });
    }
    if (!this.tools.get(u.toolCallId)?.lazy) super.toolUpdate(u);
  }
}

// ---------- Models available to the account ----------
export const kimiModels = acpModelLister(spawnAcp);
