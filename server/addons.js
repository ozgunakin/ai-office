// Add-ons: pages written by a person or company. The code doesn't live in AI Office but in a source:
// a git repo (AI Office clones it with the person's own git access) or a folder on this Mac.
// Every folder in the source (or the source itself) with an addon.json is an add-on. Add-ons are off by default;
// when turned on, the server module is loaded, its endpoints run under /api/addon/<id>/ and its page is loaded into the UI.
// An add-on runs code on this Mac: adding a source, turning on and updating need the main key (not a connected device).
// Updates are never automatic: if the source has a new version it is shown, and taken once the person confirms (newest tag if there are tags).
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import express from 'express';

import { DATA_DIR, db, json, projectsRepo, settingsRepo } from './db.js';

export const ADDON_API = 1;
const execFileP = promisify(execFile);
const ID = /^[a-z][a-z0-9-]{1,39}$/;
// Must not clash with UI page names (the add-on's page opens at #<id>)
const RESERVED = new Set(['home', 'project', 'projects', 'plan', 'grid', 'warroom', 'war', 'memory', 'artifacts', 'skills', 'connections', 'settings',
  'guide', 'session', 'compare', 'addons', 'addon', 'todo', 'days', 'search', 'new', 'more']);
const CLONES = path.join(DATA_DIR, 'addons');

// ---------- Sources ----------
const sources = () => { const v = json(settingsRepo.all().addon_sources || '[]', []); return Array.isArray(v) ? v : []; };
const saveSources = (list) => settingsRepo.set('addon_sources', JSON.stringify(list));
const home = (p) => p.replace(os.homedir(), '~');

/** Is it a git URL? ssh / https / git@host:path and codecommit:: (git-remote-codecommit). Local and command-running forms like file:// and ext:: are not allowed. */
export function gitUrl(raw) {
  const s = String(raw || '').trim();
  if (/^(https|ssh):\/\/[^\s]+$/i.test(s)) return s;
  if (/^[\w.-]+@[\w.-]+:[^\s]+$/.test(s)) return s;
  if (/^codecommit::[\w-]+:\/\/[^\s]+$/.test(s)) return s;
  return null;
}
const git = (cwd, args, timeout = 60_000) => execFileP('git', ['-c', 'protocol.ext.allow=never', '-c', 'protocol.file.allow=never', ...args],
  { cwd, timeout, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND || 'ssh -o BatchMode=yes' }, maxBuffer: 4 << 20 })
  .then((r) => r.stdout.trim());
const gitErr = (e) => String(e?.stderr || e?.message || e).trim().split('\n').filter((l) => l && !/post-quantum|store now, decrypt|openssh\.com\/pq|^\*\*/i.test(l)).slice(-2).join(' ').slice(0, 300);

/** Host of an SSH URL (ssh://[user@]host/… or user@host:path) */
const sshHost = (url) => (url.match(/^ssh:\/\/(?:[^@/]+@)?([^/:]+)/i) || url.match(/^[\w.-]+@([\w.-]+):/) || [])[1] || null;
/** Key ssh will use for this host (from ~/.ssh/config, `ssh -G`); null if not found */
async function sshKeyFor(host) {
  if (!host) return null;
  try {
    const out = (await execFileP('ssh', ['-G', host], { timeout: 5000 })).stdout;
    const keys = out.split('\n').filter((l) => l.startsWith('identityfile ')).map((l) => l.slice(13).trim());
    return keys.find((k) => fs.existsSync(k.replace(/^~(?=\/)/, os.homedir()))) || null;
  } catch { return null; }
}
/**
 * Cases where git asks for credentials and AI Office can't prompt (the service runs in the background, no window to type a passphrase or password).
 * Says what to do and the command to run instead of the raw git error; null if it isn't such an error.
 */
export async function gitAccessHelp(url, raw) {
  const err = String(raw || '');
  if (/Host key verification failed/i.test(err)) {
    return { message: `This Mac has not connected to ${sshHost(url) || 'this server'} before, so git does not know its host key yet.`,
      hint: 'Run this once in Terminal and answer yes when it asks to trust the host, then add the source again.', cmd: `git ls-remote ${url}` };
  }
  if (/Permission denied \(publickey|passphrase|sign_and_send_pubkey|Load key|no such identity|Could not read from remote/i.test(err) && !/^https:/i.test(url)) {
    const key = await sshKeyFor(sshHost(url));
    return { message: 'Git could not use your SSH key. If the key has a passphrase, AI Office cannot type it: it runs in the background without a window to ask.',
      hint: 'Add the key to the macOS keychain once in Terminal (it asks for the passphrase one last time), then add the source again. If it still fails, check that git clone works in Terminal.',
      cmd: `ssh-add --apple-use-keychain ${key || '~/.ssh/<your key>'}` };
  }
  if (/could not read Username|Authentication failed|terminal prompts disabled|403|401/i.test(err)) {
    return { message: 'Git needs a username and password (or token) for this address, and AI Office cannot ask for them.',
      hint: 'Sign in once in Terminal; your git credential helper keeps it. Then add the source again. An SSH address avoids this.', cmd: `git ls-remote ${url}` };
  }
  return null;
}
/** Git error for the user: if it's a sign-in problem, what to do (hint, cmd); otherwise the last lines of the raw error */
async function gitFail(prefix, url, e) {
  const help = await gitAccessHelp(url, e?.stderr || e?.message || e);
  if (help) return Object.assign(fail(400, help.message), { hint: help.hint, cmd: help.cmd });
  return fail(400, `${prefix}: ${gitErr(e)}`);
}

/** Tags in version order (newest first); empty if none */
async function tags(dir) { return (await git(dir, ['tag', '--sort=-v:refname']).catch(() => '')).split('\n').filter(Boolean); }
/** Revision of the source to use: newest tag if any, otherwise the tip of the remote default branch */
async function latestRef(dir) {
  const t = await tags(dir);
  if (t.length) return { ref: t[0], tag: true };
  const head = await git(dir, ['rev-parse', '--abbrev-ref', 'origin/HEAD']).catch(() => 'origin/main');
  return { ref: head, tag: false };
}
const shortSha = (dir, ref) => git(dir, ['rev-parse', '--short', `${ref}^{commit}`]).catch(() => '');

/** Add a source: a git URL is cloned, a folder is read in place. It must contain at least one add-on. */
export async function addSource(input) {
  const raw = String(input || '').trim();
  if (!raw) throw fail(400, 'Enter a git address or a folder on this Mac');
  const list = sources();
  const url = gitUrl(raw);
  let src;
  if (url) {
    if (list.some((s) => s.url === url)) throw fail(400, 'This source is already added');
    const slug = (url.replace(/\.git$/, '').split(/[/:]/).filter(Boolean).pop() || 'source').replace(/[^\w.-]/g, '').slice(0, 40) || 'source';
    fs.mkdirSync(CLONES, { recursive: true });
    const dir = path.join(CLONES, `${slug}-${crypto.randomBytes(3).toString('hex')}`);
    try { await git(CLONES, ['clone', '--quiet', url, dir], 180_000); }
    catch (e) { fs.rmSync(dir, { recursive: true, force: true }); throw await gitFail('Could not clone', url, e); }
    const { ref, tag } = await latestRef(dir);
    if (tag) await git(dir, ['checkout', '--quiet', ref]).catch(() => {});
    src = { id: crypto.randomUUID(), kind: 'git', url, path: dir, ref: tag ? ref : null, sha: await shortSha(dir, 'HEAD'), added_at: Date.now() };
  } else {
    const expanded = raw.replace(/^~(?=$|\/)/, os.homedir());
    if (!path.isAbsolute(expanded)) throw fail(400, 'Use a git address (ssh://, https://, git@…) or a full folder path like ~/work/addons');
    const p = path.resolve(expanded);
    if (!fs.existsSync(p) || !fs.statSync(p).isDirectory()) throw fail(400, 'Folder not found');
    if (list.some((s) => s.path === p)) throw fail(400, 'This folder is already added');
    src = { id: crypto.randomUUID(), kind: 'folder', path: p, added_at: Date.now() };
  }
  const found = scanSource(src);
  if (!found.length) {
    if (src.kind === 'git') fs.rmSync(src.path, { recursive: true, force: true });
    throw fail(400, 'No add-ons found there (an add-on is a folder with addon.json)');
  }
  const clash = found.find((a) => discover().some((b) => b.id === a.id));
  if (clash) {
    if (src.kind === 'git') fs.rmSync(src.path, { recursive: true, force: true });
    throw fail(400, `An add-on named "${clash.id}" is already installed from another source`);
  }
  saveSources([...list, src]);
  // Previously enabled ones (from an older install, or a source removed and added again) load right away
  for (const a of found) if (addonOn(a.id) && !a.error) await load(a);
  return src;
}

/** Remove a source: its add-ons are turned off (their settings and tables are kept; re-adding the same source picks up where it left off) */
export async function removeSource(id) {
  const list = sources(), src = list.find((s) => s.id === id);
  if (!src) throw fail(404, 'Source not found');
  for (const a of scanSource(src)) await setAddon(a.id, false).catch(() => {});
  saveSources(list.filter((s) => s.id !== id));
  if (src.kind === 'git' && src.path.startsWith(CLONES + path.sep)) fs.rmSync(src.path, { recursive: true, force: true });
  return { ok: true };
}

/** Is there a new version (check only): git fetch, then the files changed between the current and the newest revision */
export async function checkUpdate(id) {
  const src = sources().find((s) => s.id === id);
  if (!src) throw fail(404, 'Source not found');
  if (src.kind !== 'git') return { kind: 'folder', note: 'A folder is read as it is. Changes in it show up after a restart.' };
  try { await git(src.path, ['fetch', '--quiet', '--tags', '--prune', 'origin'], 120_000); }
  catch (e) { throw await gitFail('Could not reach the source', src.url, e); }
  const { ref, tag } = await latestRef(src.path);
  const cur = await shortSha(src.path, 'HEAD'), next = await shortSha(src.path, ref);
  if (!next || cur === next) return { current: src.ref || cur, latest: tag ? ref : next, update: false };
  const files = (await git(src.path, ['diff', '--stat=120', '--stat-count=40', 'HEAD', ref]).catch(() => '')).split('\n').filter(Boolean);
  const log = (await git(src.path, ['log', '--format=%h %an: %s', '-n', '20', `HEAD..${ref}`]).catch(() => '')).split('\n').filter(Boolean);
  return { current: src.ref || cur, latest: tag ? ref : next, update: true, files, log };
}

/** Update (after the person confirms): newest tag or branch tip. The server side loads on restart, the page right away. */
export async function updateSource(id) {
  const list = sources(), src = list.find((s) => s.id === id);
  if (!src || src.kind !== 'git') throw fail(404, 'Source not found');
  const { ref, tag } = await latestRef(src.path);
  try {
    if (tag) await git(src.path, ['checkout', '--quiet', ref]);
    else { await git(src.path, ['checkout', '--quiet', ref.replace(/^origin\//, '')]).catch(() => {}); await git(src.path, ['merge', '--quiet', '--ff-only', ref]); }
  } catch (e) { throw fail(400, `Could not update: ${gitErr(e)}`); }
  Object.assign(src, { ref: tag ? ref : null, sha: await shortSha(src.path, 'HEAD'), updated_at: Date.now() });
  saveSources(list);
  const restart = scanSource(src).some((a) => loaded.has(a.id) && a.server);
  return { source: publicSource(src), restart };
}

// ---------- Add-ons ----------
/** Add-ons in a source: the source itself or a subfolder (one level) with a valid addon.json */
export function scanSource(src) {
  const dirs = [src.path];
  try { for (const d of fs.readdirSync(src.path, { withFileTypes: true })) if (d.isDirectory() && !d.name.startsWith('.') && d.name !== 'node_modules') dirs.push(path.join(src.path, d.name)); } catch { return []; }
  return dirs.map((dir) => readManifest(dir, src)).filter(Boolean);
}
/** Read and validate addon.json; null if invalid (the error shows on the source's card) */
export function readManifest(dir, src = null) {
  const file = path.join(dir, 'addon.json');
  if (!fs.existsSync(file)) return null;
  const m = json(fs.readFileSync(file, 'utf8'), null);
  const base = { dir, source: src?.id || null };
  if (!m || typeof m !== 'object') return { ...base, id: path.basename(dir), name: path.basename(dir), error: 'addon.json could not be read' };
  const id = String(m.id || '');
  const out = {
    ...base, id, name: String(m.name || id).slice(0, 40), version: String(m.version || '').slice(0, 20),
    description: String(m.description || '').slice(0, 400), needs: String(m.needs || '').slice(0, 300),
    icon: typeof m.icon === 'string' && m.icon.length < 2000 && !/<script|on\w+=/i.test(m.icon) ? m.icon : null,
    api: Number(m.api) || 1,
    server: m.server ? String(m.server) : null, page: m.page ? String(m.page) : null, style: m.style ? String(m.style) : null,
  };
  if (!ID.test(id)) out.error = 'The id must be lowercase letters, digits and dashes (2–40), starting with a letter';
  else if (RESERVED.has(id)) out.error = `"${id}" is a page name in AI Office; pick another id`;
  else if (out.api > ADDON_API) out.error = `Needs a newer AI Office (add-on API ${out.api}, this one has ${ADDON_API})`;
  for (const k of ['server', 'page', 'style']) {
    if (!out[k] || out.error) continue;
    const f = path.resolve(dir, out[k]);
    if (!f.startsWith(dir + path.sep) || !fs.existsSync(f)) out.error = `${k} file not found: ${out[k]}`;
  }
  return out;
}
/** Add-ons from all sources (if an id appears twice, the first wins) */
export function discover() {
  const seen = new Set(), out = [];
  for (const src of sources()) for (const a of scanSource(src)) { if (seen.has(a.id)) continue; seen.add(a.id); out.push(a); }
  return out;
}
const findAddon = (id) => discover().find((a) => a.id === id);

/** Enabled add-ons: { id: true } (same format as the older setting, so enabled add-ons stay enabled after moving over) */
export function addonState() {
  const saved = json(settingsRepo.all().addons || '{}', {});
  return Object.fromEntries(Object.entries(saved).filter(([, v]) => v === true));
}
export const addonOn = (id) => addonState()[id] === true;

// ---------- Loading (server module) ----------
// The add-on's server module: `export default async function setup(ai)`; may return { check, start, stop }.
// ai: id, dir, router (express, under /api/addon/<id>/), wrap, fail, db, json, settings, projects, broadcast, startSession, fileLink.
// The same tools may be needed while the module loads (e.g. creating tables): globalThis.aioffice.
const loaded = new Map(); // id → { router, check, stop, error }
let hooks = null;

/** Once from index.js: core functions such as opening sessions, file links, live broadcast */
export function initAddons(app, h) {
  hooks = h;
  globalThis.aioffice = Object.freeze({
    api: ADDON_API, db, json, settings: settingsRepo, projects: projectsRepo, wrap: h.wrap, fail: h.fail,
    broadcast: (id, ev) => h.broadcast({ ...ev, type: 'addon', addon: id }),
    startSession: h.startSession, fileLink: h.fileLink,
  });
  // Endpoints of an enabled add-on; 404 if off or failed to load
  app.use('/api/addon/:id', (req, res, next) => {
    const id = req.params.id, l = loaded.get(id);
    if (!addonOn(id) || !l?.router) return res.status(404).json({ error: l?.error ? `This add-on did not load: ${l.error}` : 'This add-on is turned off. Turn it on under Add-ons.' });
    l.router(req, res, next);
  });
}

/** Load enabled add-ons (server start) */
export async function loadEnabled() {
  for (const a of discover()) if (addonOn(a.id) && !a.error) await load(a);
}

async function load(a) {
  if (loaded.has(a.id) && !loaded.get(a.id).error) return loaded.get(a.id);
  const entry = { router: null, check: null, stop: null, error: null };
  loaded.set(a.id, entry);
  if (!a.server) { entry.router = express.Router(); return entry; }
  try {
    const mod = await import(pathToFileURL(path.join(a.dir, a.server)).href);
    if (typeof mod.default !== 'function') throw new Error(`${a.server} has no default export (export default function setup(ai))`);
    const router = express.Router();
    const ai = { ...globalThis.aioffice, id: a.id, dir: a.dir, router, broadcast: (ev) => globalThis.aioffice.broadcast(a.id, ev) };
    const r = (await mod.default(ai)) || {};
    Object.assign(entry, { router, check: typeof r.check === 'function' ? r.check : null, stop: typeof r.stop === 'function' ? r.stop : null });
    if (typeof r.start === 'function') setTimeout(() => Promise.resolve(r.start()).catch((e) => console.error(`add-on ${a.id} start:`, e.message)), 3000);
  } catch (e) {
    entry.error = String(e?.message || e).slice(0, 300);
    console.error(`add-on ${a.id}:`, e);
  }
  return entry;
}

export async function checkAddon(id) {
  const a = findAddon(id);
  if (!a) throw fail(404, 'Unknown add-on');
  const l = await load(a);
  if (l.error) return { ok: false, detail: l.error };
  return l.check ? l.check() : { ok: true, detail: '' };
}

/** Turn on/off. Turning on loads the module and runs the access check; if it fails it stays off (force turns it on anyway). */
export async function setAddon(id, on, { force = false } = {}) {
  const a = findAddon(id);
  if (on && !a) throw fail(404, 'Unknown add-on');
  if (on && a.error) throw fail(400, a.error);
  let access = null;
  if (on) {
    const l = await load(a);
    if (l.error) throw fail(400, `This add-on did not load: ${l.error}`);
    if (!force && l.check) {
      access = await Promise.resolve(l.check()).catch((e) => ({ ok: false, detail: e.message }));
      if (!access.ok) return { addons: addonState(), access };
    }
  } else {
    const l = loaded.get(id);
    if (l?.stop) await Promise.resolve(l.stop()).catch(() => {});
  }
  const next = { ...addonState() };
  if (on) next[id] = true; else delete next[id];
  settingsRepo.set('addons', JSON.stringify(next));
  if (!on) loaded.delete(id); // so start runs again when turned back on (the module stays cached)
  return { addons: next, access };
}

/** Page and style the UI loads (enabled add-ons only) */
export function clientFiles(id) {
  const a = findAddon(id);
  if (!a || !addonOn(id) || a.error) throw fail(404, 'This add-on is turned off');
  const read = (f) => (f ? fs.readFileSync(path.join(a.dir, f), 'utf8') : '');
  return { page: read(a.page), style: read(a.style), version: a.version };
}

// ---------- State sent to the UI ----------
function publicSource(s) {
  return { id: s.id, kind: s.kind, url: s.url || null, path: home(s.path), ref: s.ref || null, sha: s.sha || null, added_at: s.added_at, updated_at: s.updated_at || null };
}
export function publicAddons() {
  const on = addonState();
  const list = [];
  const seen = new Set();
  for (const s of sources()) for (const a of scanSource(s)) {
    const dup = seen.has(a.id); seen.add(a.id);
    const l = loaded.get(a.id);
    list.push({ id: a.id, name: a.name, version: a.version, description: a.description, needs: a.needs, icon: a.icon, source: s.id,
      page: !!a.page, on: on[a.id] === true && !dup, check: !!l?.check, error: dup ? 'Another source already has an add-on with this id' : a.error || l?.error || null });
  }
  return { sources: sources().map(publicSource), addons: list };
}

function fail(status, message) { return Object.assign(new Error(message), { status }); }

/** Endpoints (wired up by index.js). Management needs the main key: an add-on runs code on this Mac. */
export function addonRoutes(app, { wrap }) {
  const macOnly = (req) => { if (req.device) throw fail(403, 'Manage add-ons on the Mac running AI Office'); };
  app.get('/api/addons', wrap(async (req, res) => res.json(publicAddons())));
  app.post('/api/addons/sources', wrap(async (req, res) => { macOnly(req); await addSource(req.body?.source); res.json(publicAddons()); }));
  app.delete('/api/addons/sources/:id', wrap(async (req, res) => { macOnly(req); await removeSource(req.params.id); res.json(publicAddons()); }));
  app.post('/api/addons/sources/:id/check', wrap(async (req, res) => { macOnly(req); res.json(await checkUpdate(req.params.id)); }));
  app.post('/api/addons/sources/:id/update', wrap(async (req, res) => { macOnly(req); const r = await updateSource(req.params.id); res.json({ ...publicAddons(), restart: r.restart }); }));
  app.get('/api/addons/:id/client', wrap(async (req, res) => res.json(clientFiles(req.params.id))));
  app.get('/api/addons/:id/check', wrap(async (req, res) => { macOnly(req); res.json(await checkAddon(req.params.id)); }));
  app.post('/api/addons/:id', wrap(async (req, res) => {
    macOnly(req);
    const r = await setAddon(req.params.id, req.body?.on === true, { force: req.body?.force === true });
    res.json({ ...r, ...publicAddons() });
  }));
}
