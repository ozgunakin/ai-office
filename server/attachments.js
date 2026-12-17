// Files attached to a message (image, PDF). The browser uploads the file first (`POST /api/uploads`) and sends the ids with the message.
// Files live under ~/.ai-office/uploads/<id>/; nothing is written to the user's folders. They aren't deleted so they show up again in the chat;
// only uploads that were never sent are cleaned up after a day.
// Passing to the provider: images go directly to every provider; PDFs directly to Claude and Gemini, as text to Codex and Kimi
// (macOS PDFKit, nothing extra to install). If a scanned PDF has no text, the user is told.
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

import { DATA_DIR } from './db.js';
import { IS_WIN } from './platform.js';

const execFileP = promisify(execFile);
export const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true, mode: 0o700 });

export const MAX_UPLOAD = 20 * 1024 * 1024; // single file
export const MAX_FILES = 10; // single message
const MAX_PDF_TEXT = 150_000; // max size of a PDF sent as text (characters)
const CLAUDE_PDF_PAGES = 100; // Claude doesn't take longer PDFs directly: the text is sent

const fail = (status, message) => Object.assign(new Error(message), { status });

/** Type from the file's first bytes (without trusting the extension or what the browser says) */
function sniff(buf) {
  const b = (i) => buf[i];
  if (b(0) === 0x89 && b(1) === 0x50 && b(2) === 0x4e && b(3) === 0x47) return 'image/png';
  if (b(0) === 0xff && b(1) === 0xd8 && b(2) === 0xff) return 'image/jpeg';
  if (buf.subarray(0, 4).toString('latin1') === 'GIF8') return 'image/gif';
  if (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (buf.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  return null;
}
const EXT = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp', 'application/pdf': '.pdf' };

/** Display name: no path or control characters, extension matches the type */
function cleanName(name, mime) {
  let n = String(name || '').split(/[\\/]/).pop().replace(/[\u0000-\u001f\u007f"<>]/g, '').trim().slice(0, 120);
  if (!n || n.startsWith('.')) n = `file${n}`;
  const ext = EXT[mime];
  if (!n.toLowerCase().endsWith(ext) && !(mime === 'image/jpeg' && /\.jpe?g$/i.test(n))) n += ext;
  return n;
}

const metaPath = (id) => path.join(UPLOAD_DIR, id, 'meta.json');
const validId = (id) => typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id);

export function saveUpload(buf, name) {
  if (!buf?.length) throw fail(400, 'Empty file');
  if (buf.length > MAX_UPLOAD) throw fail(413, `Files can be up to ${MAX_UPLOAD / 1024 / 1024} MB`);
  const mime = sniff(buf);
  if (!mime) throw fail(415, 'Only images (PNG, JPEG, GIF, WebP) and PDF files can be attached');
  const id = crypto.randomUUID();
  const meta = { id, name: cleanName(name, mime), mime, size: buf.length, at: Date.now(), used: false };
  fs.mkdirSync(path.join(UPLOAD_DIR, id), { mode: 0o700 });
  fs.writeFileSync(path.join(UPLOAD_DIR, id, `file${EXT[mime]}`), buf, { mode: 0o600 });
  fs.writeFileSync(metaPath(id), JSON.stringify(meta));
  return publicMeta(meta);
}

export function getUpload(id) {
  if (!validId(id)) return null;
  try {
    const meta = JSON.parse(fs.readFileSync(metaPath(id), 'utf8'));
    return { ...meta, path: path.join(UPLOAD_DIR, id, `file${EXT[meta.mime]}`) };
  } catch { return null; }
}
const publicMeta = (m) => ({ id: m.id, name: m.name, mime: m.mime, size: m.size });

/** A message's attachments: validate the id list, mark as used; returns short info to store in the event */
export function takeUploads(ids) {
  const list = [].concat(ids || []);
  if (list.length > MAX_FILES) throw fail(400, `Up to ${MAX_FILES} files per message`);
  return list.map((id) => {
    const u = getUpload(id);
    if (!u) throw fail(400, 'An attached file is missing. Attach it again.');
    if (!u.used) fs.writeFileSync(metaPath(id), JSON.stringify({ ...publicMeta(u), at: u.at, used: true }));
    return publicMeta(u);
  });
}

/** Upload removed before sending (sent files aren't deleted since they show in the chat) */
export function dropUpload(id) {
  const u = getUpload(id);
  if (!u || u.used) return false;
  fs.rmSync(path.join(UPLOAD_DIR, id), { recursive: true, force: true });
  return true;
}

/** Uploads never sent and older than a day */
export function cleanupUploads(maxAge = 24 * 3600 * 1000) {
  let n = 0;
  for (const id of fs.readdirSync(UPLOAD_DIR)) {
    const u = getUpload(id);
    if (u && !u.used && Date.now() - u.at > maxAge) { fs.rmSync(path.join(UPLOAD_DIR, id), { recursive: true, force: true }); n++; }
  }
  return n;
}

// PDF page count and text: macOS PDFKit (JXA). The result is stored in the upload's folder.
const PDF_JXA = `ObjC.import('Quartz');
function run(argv) {
  const doc = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(argv[0]));
  if (!doc || doc.isNil()) return JSON.stringify({ error: 'unreadable' });
  const s = doc.string;
  return JSON.stringify({ pages: doc.pageCount, text: s && !s.isNil() ? s.js : '' });
}`;
export async function pdfInfo(u) {
  const cache = path.join(path.dirname(u.path), 'text.json');
  try { return JSON.parse(fs.readFileSync(cache, 'utf8')); } catch { /* first time */ }
  let info;
  // Text is extracted by macOS's PDF reader (osascript); not available on Windows yet
  if (IS_WIN) return { error: 'unsupported' };
  try {
    const { stdout } = await execFileP('osascript', ['-l', 'JavaScript', '-e', PDF_JXA, u.path], { timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
    info = JSON.parse(stdout);
  } catch { info = { error: 'unreadable' }; }
  if (!info.error) fs.writeFileSync(cache, JSON.stringify(info));
  return info;
}

/** The PDF's text, formatted for the model (and a note for the user if there is no text) */
async function pdfAsText(u) {
  const info = await pdfInfo(u);
  const pages = info.pages ? ` pages="${info.pages}"` : '';
  let text = String(info.text || '').trim();
  if (info.error === 'unsupported') {
    return {
      text: `<attachment name="${u.name}"${pages}>The text of this PDF could not be read on this computer.</attachment>`,
      note: `${u.name}: PDF text is not read on Windows yet, so this model cannot see its content. Claude reads PDFs directly; pick a Claude account for this file.`,
    };
  }
  if (!text) {
    return {
      text: `<attachment name="${u.name}"${pages}>No text could be read from this PDF (it may be scanned pages).</attachment>`,
      note: `${u.name}: no text could be read (scanned pages?), so the model cannot see its content.`,
    };
  }
  let more = '';
  if (text.length > MAX_PDF_TEXT) { more = `\n… (${text.length - MAX_PDF_TEXT} more characters not included)`; text = text.slice(0, MAX_PDF_TEXT); }
  return { text: `<attachment name="${u.name}"${pages}>\n${text}${more}\n</attachment>` };
}

/**
 * Attachments as sent to the provider (in order):
 *   { type: 'image', name, mime, path, data }  — data base64
 *   { type: 'pdf', name, path, data, pages }   — if the provider reads PDFs directly
 *   { type: 'text', name, text }               — the PDF's text
 * `pdf: 'native' | 'text'`, `maxPdfPages`: PDFs longer than this go as text.
 * `notes`: warnings to show the user (e.g. scanned PDF).
 */
export async function prepareAttachments(atts, { pdf = 'native', maxPdfPages = Infinity } = {}) {
  const parts = []; const notes = [];
  for (const a of atts || []) {
    const u = getUpload(a.id);
    if (!u) { notes.push(`${a.name}: the file is no longer available, so it was not sent.`); continue; }
    const data = () => fs.readFileSync(u.path).toString('base64');
    if (u.mime.startsWith('image/')) { parts.push({ type: 'image', name: u.name, mime: u.mime, path: u.path, data: data() }); continue; }
    if (pdf === 'native') {
      const info = maxPdfPages < Infinity ? await pdfInfo(u) : {};
      if (!(info.pages > maxPdfPages)) { parts.push({ type: 'pdf', name: u.name, path: u.path, data: data(), pages: info.pages }); continue; }
      notes.push(`${u.name} has ${info.pages} pages, more than ${maxPdfPages}: its text was sent instead of the pages.`);
    }
    const t = await pdfAsText(u);
    if (t.note) notes.push(t.note);
    parts.push({ type: 'text', name: u.name, text: t.text });
  }
  return { parts, notes };
}
export { CLAUDE_PDF_PAGES };
