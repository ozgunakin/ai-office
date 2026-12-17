// Gemini session: `gemini --acp` (shared part in acp.js). The key comes from the environment (GEMINI_API_KEY); it is not written to Gemini's settings file.
import path from 'node:path';
import { createRequire } from 'node:module';

import { AcpLive, acpModelLister } from './acp.js';
import { CodexRpc } from './codex-rpc.js';

const require = createRequire(import.meta.url);
// The package's own entry file, run with this server's node: launchd's PATH may not have node
export const GEMINI_JS = path.join(path.dirname(require.resolve('@google/gemini-cli/package.json')), 'bundle', 'gemini.js');
export const GEMINI_MODES = ['default', 'autoEdit', 'yolo', 'plan'];

// Gemini CLI tool names (toolCallId prefix) → name in the UI; Write/Edit names also enable the "Open" link
const TOOL_NAMES = {
  run_shell_command: 'Shell', write_file: 'Write', replace: 'Edit', read_file: 'Read', read_many_files: 'Read',
  list_directory: 'List', glob: 'Glob', grep_search: 'Grep', search_file_content: 'Grep', google_web_search: 'Web search', web_fetch: 'Fetch',
};

function spawnAcp(env, cwd, handlers, Rpc = CodexRpc) {
  return new Rpc(process.execPath, { ...env, GEMINI_CLI_NO_RELAUNCH: 'true' }, { ...handlers, args: [GEMINI_JS, '--acp'], cwd, label: 'Gemini', jsonrpc: true });
}

export class GeminiLive extends AcpLive {
  static agent = 'Gemini';
  static modes = GEMINI_MODES;
  static pdfNative = true; // gives an embedded PDF to Gemini as a file
  spawnRpc(env, cwd, handlers, Rpc) { return spawnAcp(env, cwd, handlers, Rpc); }
  toolName(tc) {
    const raw = String(tc?.toolCallId || '').split('__')[0];
    return TOOL_NAMES[raw] || raw || tc?.kind || 'Tool';
  }
  cleanText(t) { return t.split('\n').filter((l) => !l.startsWith('[MODE_UPDATE]')).join('\n'); }
  // Gemini CLI saves a session only once a turn completes: a session closed before its first turn finished (Stop, restart) or a deleted file
  missingSessionText() { return 'Gemini had no saved copy of this conversation (it saves one only after a reply completes), so it continues in a new Gemini session. Earlier messages here are not in its context.'; }
  // Gemini CLI does not allow autoEdit/yolo in an untrusted folder
  modeErrorText(e) {
    return /untrusted folder/i.test(e.message)
      ? 'Gemini CLI does not trust this folder yet, so it cannot auto-approve. To trust it, run `gemini` in this folder once in Terminal and choose “Trust folder”.'
      : e.message;
  }
  // When Google says "model busy" (503) or "quota exceeded" (429), Gemini CLI retries for a long time without reporting anything
  silenceText() { return `No reply from Gemini for ${Math.round(GeminiLive.silenceMs / 1000)} seconds (model: ${this.session.model || 'Auto'}). Gemini CLI keeps retrying while Google reports the model as busy or its quota as used up. Press Stop and pick another model, or keep waiting.`; }
}

// ---------- Models available to the account ----------
// Each listing leaves an empty session file in Gemini's history
export const geminiModels = acpModelLister(spawnAcp);
