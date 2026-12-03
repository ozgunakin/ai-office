// Eklentiler: kişinin ya da şirketin kendi yazdığı sayfalar. Kod AI Office'te durmaz, bir kaynakta durur:
// bir git reposu (AI Office kişinin kendi git yetkisiyle klonlar) ya da bu Mac'te bir klasör.
// Kaynaktaki her klasör (ya da kaynağın kendisi) içinde addon.json varsa bir eklentidir. Eklenti varsayılan kapalı gelir;
// açılınca sunucu modülü yüklenir ve uç noktaları /api/addon/<id>/ altında çalışır, sayfası arayüze yüklenir.
// Eklenti bu Mac'te kod çalıştırır: kaynak eklemek, açmak ve güncellemek sadece ana anahtarla (bağlı cihazdan değil).
// Güncelleme kendiliğinden olmaz: kaynakta yeni sürüm varsa gösterilir, kişi onaylayınca alınır (tag varsa en yeni tag).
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
// Arayüzdeki sayfa adlarıyla çakışmasın (eklentinin sayfası #<id> adresinde açılır)
const RESERVED = new Set(['home', 'project', 'projects', 'plan', 'grid', 'warroom', 'war', 'memory', 'artifacts', 'skills', 'connections', 'settings',
  'guide', 'session', 'compare', 'addons', 'addon', 'todo', 'days', 'search', 'new', 'more']);
const CLONES = path.join(DATA_DIR, 'addons');

// ---------- Kaynaklar ----------
const sources = () => { const v = json(settingsRepo.all().addon_sources || '[]', []); return Array.isArray(v) ? v : []; };
const saveSources = (list) => settingsRepo.set('addon_sources', JSON.stringify(list));
const home = (p) => p.replace(os.homedir(), '~');

/** Git adresi mi? ssh / https / git@host:yol ve codecommit:: (git-remote-codecommit). file://, ext:: gibi yerel ve komut çalıştıran biçimler yok. */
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

/** SSH adresinin sunucusu (ssh://[kullanıcı@]sunucu/… ya da kullanıcı@sunucu:yol) */
const sshHost = (url) => (url.match(/^ssh:\/\/(?:[^@/]+@)?([^/:]+)/i) || url.match(/^[\w.-]+@([\w.-]+):/) || [])[1] || null;
/** Bu sunucu için ssh'ın kullanacağı anahtar (~/.ssh/config'ten, `ssh -G`); bulunamazsa null */
async function sshKeyFor(host) {
  if (!host) return null;
  try {
    const out = (await execFileP('ssh', ['-G', host], { timeout: 5000 })).stdout;
    const keys = out.split('\n').filter((l) => l.startsWith('identityfile ')).map((l) => l.slice(13).trim());
    return keys.find((k) => fs.existsSync(k.replace(/^~(?=\/)/, os.homedir()))) || null;
  } catch { return null; }
}
/**
 * Git'in giriş isteyip AI Office'in soramadığı durumlar (servis arka planda çalışır, passphrase ya da şifre yazacak pencere yok).
 * Ham git hatası yerine ne yapılacağını ve çalıştırılacak komutu söyler; hata değilse null.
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
/** Git hatasını kullanıcıya: giriş sorunuysa ne yapılacağıyla (hint, cmd), değilse ham hatanın son satırlarıyla */
async function gitFail(prefix, url, e) {
  const help = await gitAccessHelp(url, e?.stderr || e?.message || e);
  if (help) return Object.assign(fail(400, help.message), { hint: help.hint, cmd: help.cmd });
  return fail(400, `${prefix}: ${gitErr(e)}`);
}

/** Tag'ler sürüm sırasıyla (en yeni önce); yoksa boş */
async function tags(dir) { return (await git(dir, ['tag', '--sort=-v:refname']).catch(() => '')).split('\n').filter(Boolean); }
/** Kaynağın alınacak hali: tag varsa en yeni tag, yoksa uzak varsayılan dalın ucu */
async function latestRef(dir) {
  const t = await tags(dir);
  if (t.length) return { ref: t[0], tag: true };
  const head = await git(dir, ['rev-parse', '--abbrev-ref', 'origin/HEAD']).catch(() => 'origin/main');
  return { ref: head, tag: false };
}
const shortSha = (dir, ref) => git(dir, ['rev-parse', '--short', `${ref}^{commit}`]).catch(() => '');

/** Kaynak ekle: git adresi klonlanır, klasör yerinde okunur. İçinde en az bir eklenti olmalı. */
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
  // Önceden açık olanlar (ADIN sürümünden geçiş ya da kaldırılıp yeniden eklenen kaynak) hemen yüklensin
  for (const a of found) if (addonOn(a.id) && !a.error) await load(a);
  return src;
}

/** Kaynağı kaldır: eklentileri kapanır (açık kalan ayarları ve tabloları silinmez; aynı kaynak yeniden eklenirse kaldığı yerden) */
export async function removeSource(id) {
  const list = sources(), src = list.find((s) => s.id === id);
  if (!src) throw fail(404, 'Source not found');
  for (const a of scanSource(src)) await setAddon(a.id, false).catch(() => {});
  saveSources(list.filter((s) => s.id !== id));
  if (src.kind === 'git' && src.path.startsWith(CLONES + path.sep)) fs.rmSync(src.path, { recursive: true, force: true });
  return { ok: true };
}

/** Yeni sürüm var mı (sadece bakar): git fetch, sonra şimdiki hal ile en yeni hal arasındaki değişen dosyalar */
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

/** Güncelle (kişi onaylayınca): en yeni tag ya da dalın ucu. Sunucu tarafı yeniden başlatınca yüklenir, sayfa hemen. */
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

// ---------- Eklentiler ----------
/** Kaynaktaki eklentiler: kaynağın kendisi ya da bir alt klasörü (bir seviye), içinde geçerli addon.json */
export function scanSource(src) {
  const dirs = [src.path];
  try { for (const d of fs.readdirSync(src.path, { withFileTypes: true })) if (d.isDirectory() && !d.name.startsWith('.') && d.name !== 'node_modules') dirs.push(path.join(src.path, d.name)); } catch { return []; }
  return dirs.map((dir) => readManifest(dir, src)).filter(Boolean);
}
/** addon.json'u oku ve doğrula; geçersizse null (hata kaynağın kartında görünür) */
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
/** Bütün kaynaklardaki eklentiler (aynı id ikinci kez görünürse ilki geçer) */
export function discover() {
  const seen = new Set(), out = [];
  for (const src of sources()) for (const a of scanSource(src)) { if (seen.has(a.id)) continue; seen.add(a.id); out.push(a); }
  return out;
}
const findAddon = (id) => discover().find((a) => a.id === id);

/** Açık eklentiler: { id: true } (ADIN sürümündeki ayarla aynı biçim, taşınınca açık olanlar açık kalır) */
export function addonState() {
  const saved = json(settingsRepo.all().addons || '{}', {});
  return Object.fromEntries(Object.entries(saved).filter(([, v]) => v === true));
}
export const addonOn = (id) => addonState()[id] === true;

// ---------- Yükleme (sunucu modülü) ----------
// Eklentinin sunucu modülü: `export default async function setup(ai)`; isterse { check, start, stop } döner.
// ai: id, dir, router (express, /api/addon/<id>/ altında), wrap, fail, db, json, settings, projects, broadcast, startSession, fileLink.
// Aynı araçlar modül yüklenirken de lazım olabilir (tablo oluşturma gibi): globalThis.aioffice.
const loaded = new Map(); // id → { router, check, stop, error }
let hooks = null;

/** index.js'ten bir kez: oturum açma, dosya linki, canlı yayın gibi çekirdek işler */
export function initAddons(app, h) {
  hooks = h;
  globalThis.aioffice = Object.freeze({
    api: ADDON_API, db, json, settings: settingsRepo, projects: projectsRepo, wrap: h.wrap, fail: h.fail,
    broadcast: (id, ev) => h.broadcast({ ...ev, type: 'addon', addon: id }),
    startSession: h.startSession, fileLink: h.fileLink,
  });
  // Açık eklentinin uç noktaları; kapalıysa ya da yüklenemediyse 404
  app.use('/api/addon/:id', (req, res, next) => {
    const id = req.params.id, l = loaded.get(id);
    if (!addonOn(id) || !l?.router) return res.status(404).json({ error: l?.error ? `This add-on did not load: ${l.error}` : 'This add-on is turned off. Turn it on under Add-ons.' });
    l.router(req, res, next);
  });
}

/** Açık eklentileri yükle (sunucu açılışı) */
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

/** Aç/kapa. Açarken modül yüklenir ve erişim kontrolü yapılır; başarısızsa açılmaz (force ile yine de açılır). */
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
  if (!on) loaded.delete(id); // tekrar açılınca start yeniden çalışsın (modül önbellekte kalır)
  return { addons: next, access };
}

/** Arayüzün yükleyeceği sayfa ve stil (sadece açık eklenti) */
export function clientFiles(id) {
  const a = findAddon(id);
  if (!a || !addonOn(id) || a.error) throw fail(404, 'This add-on is turned off');
  const read = (f) => (f ? fs.readFileSync(path.join(a.dir, f), 'utf8') : '');
  return { page: read(a.page), style: read(a.style), version: a.version };
}

// ---------- Arayüze giden hal ----------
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

/** Uç noktalar (index.js bağlar). Yönetim sadece ana anahtarla: eklenti bu Mac'te kod çalıştırır. */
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
