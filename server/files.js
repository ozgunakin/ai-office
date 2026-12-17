// Opening files produced by sessions (HTML, images, PDF…) in the browser.
// A link carries a time-limited key signed by the server and a root folder; nothing outside that root and no hidden files (.env, .git, .ssh…) open; read-only.
// Root: the session folder if the file is in it (so the HTML's relative css/js/images work); otherwise the file's own folder if it's in the home folder (excluding ~/Library and hidden
// folders) or in temp folders (/tmp, $TMPDIR). The model often writes screenshots and PDFs there.
// HTML and SVG open isolated (sandbox): their code runs but can't reach the app's origin, sign-in key or data.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const FILE_LINK_TTL = 2 * 60 * 60 * 1000;
export const VIEWABLE = /\.(html?|svg|png|jpe?g|gif|webp|avif|pdf|md|markdown|txt|csv|tsv|json|log)$/i;
const AS_TEXT = /\.(md|markdown|txt|csv|tsv|log)$/i;
const INERT = /\.(png|jpe?g|gif|webp|avif|pdf)$/i; // types that can't run code in the browser

const fail = (status, message) => Object.assign(new Error(message), { status });
const real = (p) => { try { return fs.realpathSync(p); } catch { return null; } };
const real_ = real; // the local `real` variable in resolveInside shadows this
const inside = (p, root) => p === root || p.startsWith(root + path.sep);
const hidden = (rel) => rel.split(path.sep).some((seg) => seg.startsWith('.'));

/** Places outside the session folder that can be opened: the home folder (excluding ~/Library and hidden folders) and temp folders */
export function openableOutside(file, home = os.homedir()) {
  const h = real(home);
  if (h && inside(file, h)) {
    const rel = path.relative(h, file);
    return !!rel && !hidden(rel) && rel.split(path.sep)[0] !== 'Library';
  }
  const t = ['/tmp', os.tmpdir()].map(real).find((x) => x && inside(file, x));
  return !!t && !hidden(path.relative(t, file));
}

export function fileLinks(key) {
  const sign = (payload) => crypto.createHmac('sha256', typeof key === 'function' ? key() : key).update(payload).digest('base64url').slice(0, 32);

  /** The real file inside the session folder (no escaping via symlinks); error otherwise. */
  function resolveInside(cwd, p) {
    const root = fs.realpathSync(cwd);
    const abs = path.resolve(root, p);
    let real;
    try { real = fs.realpathSync(abs); } catch { throw fail(404, 'File not found'); }
    if (real !== root && !real.startsWith(root + path.sep)) throw fail(403, 'Only files inside the session folder can be opened');
    const rel = path.relative(root, real);
    if (rel.split(path.sep).some((seg) => seg.startsWith('.'))) throw fail(403, 'Hidden files cannot be opened');
    // ~/Library (messages, browser data, keychains) can't be opened from any root
    const h = real_(os.homedir());
    if (h && inside(real, h) && path.relative(h, real).split(path.sep)[0] === 'Library') throw fail(403, 'Files in ~/Library cannot be opened');
    if (!fs.statSync(real).isFile()) throw fail(404, 'Not a file');
    return { real, rel };
  }

  /**
   * File link for a session: /files/<session>.<expiry>.<root>.<signature>/<path relative to root>. Path is absolute, ~/… or (for a session with a folder) relative to the session folder.
   */
  function link(session, p, home = os.homedir()) {
    const cwd = session.mode === 'agent' && session.cwd ? real(session.cwd) : null;
    const raw = String(p).replace(/^~(?=\/)/, home);
    if (!path.isAbsolute(raw) && !cwd) throw fail(400, 'This session has no folder');
    const file = real(path.resolve(cwd || '/', raw));
    if (!file) throw fail(404, 'File not found');
    if (!fs.statSync(file).isFile()) throw fail(404, 'Not a file');
    let root;
    if (cwd && inside(file, cwd)) root = cwd;
    // Outside the session folder: the file's folder (so the HTML's relative files work); if that folder is the home folder itself, only that file
    // (otherwise the link would expose the whole home folder for 2 hours)
    else if (openableOutside(file, home)) root = path.dirname(file) === real(home) ? file : path.dirname(file);
    else throw fail(403, 'Only files in the session folder, your home folder or a temporary folder can be opened');
    const { rel } = resolveInside(root, file);
    const exp = Date.now() + FILE_LINK_TTL;
    const r64 = Buffer.from(root).toString('base64url');
    const token = `${session.id}.${exp}.${r64}.${sign(`${session.id}.${exp}.${r64}`)}`;
    return `/files/${token}/${rel.split(path.sep).map(encodeURIComponent).join('/')}`;
  }

  /** GET /files/:token/* — the HTML's relative links (css, js, images) work with the same key. */
  function serve(getSession) {
    return (req, res) => {
      const page = (status, msg) => res.status(status).set({ 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }).send(msg);
      // Old format (no root = session folder) kept for links opened within the last 2 hours
      const m = String(req.params.token || '').match(/^([\w-]+)\.(\d+)\.(?:([\w-]+)\.)?([\w-]+)$/);
      if (!m) return page(404, 'Not found');
      const [, sid, exp, r64, sig] = m;
      const want = Buffer.from(sign(r64 ? `${sid}.${exp}.${r64}` : `${sid}.${exp}`));
      const got = Buffer.from(sig);
      if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return page(403, 'This link is not valid.');
      if (Date.now() > Number(exp)) return page(410, 'This link has expired. Open the session again and use the Open button.');
      const s = getSession(sid);
      const root = r64 ? Buffer.from(r64, 'base64url').toString() : s?.cwd;
      if (!s || !root) return page(404, 'Session not found');
      let file;
      // req.params[0] arrives already decoded in Express (don't decode again)
      try { file = resolveInside(root, req.params[0] || ''); } catch (e) { return page(e.status || 400, e.message); }
      const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
      // Isolated origin: code on the page can't reach the office's localStorage, cookies or API
      // Every file except images and PDF opens on an isolated origin (not just .html/.svg: types like .shtml, .xht can also run as pages).
      // PDFs get no sandbox: the browser's PDF viewer won't open in a sandbox, and a PDF can't run code on the app's origin anyway.
      if (!INERT.test(file.real)) headers['Content-Security-Policy'] = 'sandbox allow-scripts allow-popups allow-forms allow-modals allow-downloads';
      if (AS_TEXT.test(file.real)) headers['Content-Type'] = 'text/plain; charset=utf-8';
      res.set(headers);
      // Hidden file check is in resolveInside (the folder itself may be in a hidden place)
      res.sendFile(file.real, { dotfiles: 'allow' }, (e) => { if (e && !res.headersSent) page(404, 'File not found'); });
    };
  }

  return { link, serve };
}
