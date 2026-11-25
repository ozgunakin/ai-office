// Local stdio only: requests from the agent are forwarded to the UI, never auto-approved.
// Codex App Server ve Gemini CLI (ACP) aynı satır başına bir JSON mesajı düzenini kullanıyor; ACP ayrıca `jsonrpc: "2.0"` ister.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

export class CodexRpc {
  constructor(binary, env, { onNotification, onRequest, onClose, args = ['app-server'], cwd, label = 'Codex', jsonrpc = false }, spawnProcess = spawn) {
    this.pending = new Map();
    this.nextId = 0;
    this.label = label;
    this.jsonrpc = jsonrpc;
    this.child = spawnProcess(binary, args, { env, cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    const fail = (error) => {
      if (this.closed) return;
      this.closed = true;
      for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(error); }
      this.pending.clear();
      onClose(error);
    };
    this.child.on('error', fail);
    this.child.on('exit', () => fail(new Error(`${label} connection closed`)));
    this.child.stdin.on('error', fail);
    // Drain diagnostics without persisting account/config details.
    this.child.stderr.resume();
    this.lines = createInterface({ input: this.child.stdout });
    this.lines.on('line', (line) => {
      let message;
      try { message = JSON.parse(line); } catch { fail(new Error(`Invalid ${label} response`)); this.child.kill(); return; }
      if (message.method) {
        if (message.id !== undefined) onRequest(message);
        else onNotification(message.method, message.params || {});
      } else {
        const p = this.pending.get(message.id);
        if (!p) return;
        this.pending.delete(message.id); clearTimeout(p.timer);
        // ACP asıl açıklamayı data.details'te veriyor ("Internal error" yerine)
        if (message.error) p.reject(new Error(message.error.data?.details || message.error.message || `${label} request failed`));
        else p.resolve(message.result);
      }
    });
  }
  write(message) {
    if (this.closed) throw new Error(`${this.label} connection is closed`);
    this.child.stdin.write(`${JSON.stringify(this.jsonrpc ? { jsonrpc: '2.0', ...message } : message)}\n`);
  }
  /** timeoutMs = 0: süresiz (Gemini'de bir tur dakikalarca sürebilir; Stop ile kesilir). */
  request(method, params, timeoutMs = 120_000) {
    if (this.closed) return Promise.reject(new Error(`${this.label} connection is closed`));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = timeoutMs ? setTimeout(() => { this.pending.delete(id); reject(new Error(`${this.label} ${method} timed out`)); }, timeoutMs) : null;
      this.pending.set(id, { resolve, reject, timer });
      try { this.write({ id, method, params }); }
      catch (error) { clearTimeout(timer); this.pending.delete(id); reject(error); }
    });
  }
  notify(method, params) { this.write({ method, params }); }
  respond(id, result) { this.write({ id, result }); }
  reject(id) { this.write({ id, error: { code: -32601, message: 'This request is not supported by AI Office' } }); }
  dispose() { this.child.kill(); }
}
