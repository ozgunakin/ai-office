// Gemini oturumu: `gemini --acp` (ortak kısım acp.js). Anahtar ortamdan (GEMINI_API_KEY) gelir; Gemini'nin ayar dosyasına yazılmaz.
import path from 'node:path';
import { createRequire } from 'node:module';

import { AcpLive, acpModelLister } from './acp.js';
import { CodexRpc } from './codex-rpc.js';

const require = createRequire(import.meta.url);
// Paketin kendi giriş dosyası, bu sunucunun node'uyla: launchd'nin PATH'inde node olmayabilir
export const GEMINI_JS = path.join(path.dirname(require.resolve('@google/gemini-cli/package.json')), 'bundle', 'gemini.js');
export const GEMINI_MODES = ['default', 'autoEdit', 'yolo', 'plan'];

// Gemini CLI araç adları (toolCallId'nin öneki) → arayüzdeki ad; Write/Edit adları "Open" bağlantısını da açar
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
  static pdfNative = true; // gömülü PDF'i Gemini'ye dosya olarak verir
  spawnRpc(env, cwd, handlers, Rpc) { return spawnAcp(env, cwd, handlers, Rpc); }
  toolName(tc) {
    const raw = String(tc?.toolCallId || '').split('__')[0];
    return TOOL_NAMES[raw] || raw || tc?.kind || 'Tool';
  }
  cleanText(t) { return t.split('\n').filter((l) => !l.startsWith('[MODE_UPDATE]')).join('\n'); }
  // Gemini CLI oturumu ancak bir tur tamamlanınca kaydeder: ilk turu bitmeden kapanan oturum (Stop, yeniden başlatma) ya da silinmiş dosya
  missingSessionText() { return 'Gemini had no saved copy of this conversation (it saves one only after a reply completes), so it continues in a new Gemini session. Earlier messages here are not in its context.'; }
  // Gemini CLI güvenmediği klasörde autoEdit/yolo'ya izin vermiyor
  modeErrorText(e) {
    return /untrusted folder/i.test(e.message)
      ? 'Gemini CLI does not trust this folder yet, so it cannot auto-approve. To trust it, run `gemini` in this folder once in Terminal and choose “Trust folder”.'
      : e.message;
  }
  // Google "model meşgul" (503) ya da "kota doldu" (429) dediğinde Gemini CLI hiçbir şey bildirmeden uzun süre yeniden dener
  silenceText() { return `No reply from Gemini for ${Math.round(GeminiLive.silenceMs / 1000)} seconds (model: ${this.session.model || 'Auto'}). Gemini CLI keeps retrying while Google reports the model as busy or its quota as used up. Press Stop and pick another model, or keep waiting.`; }
}

// ---------- Hesabın kullanabildiği modeller ----------
// Her listede Gemini'nin geçmişinde boş bir oturum dosyası kalır
export const geminiModels = acpModelLister(spawnAcp);
