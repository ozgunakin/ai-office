// Oturumların ürettiği dosyaları (HTML, resim, PDF…) tarayıcıda açmak.
// Link sunucunun imzaladığı süreli bir anahtar ve bir kök klasör taşır; o kökün dışı, gizli dosyalar (.env, .git, .ssh…) açılmaz, salt okunur.
// Kök: dosya oturum klasöründeyse oturum klasörü (HTML'in göreli css/js/resimleri çalışsın); değilse ev klasöründe (~/Library ve gizli
// klasörler hariç) ya da geçici klasörlerde (/tmp, $TMPDIR) olan dosyanın kendi klasörü. Model ekran görüntüsünü, PDF'i çoğu zaman oraya yazıyor.
// HTML ve SVG yalıtılmış (sandbox) açılır: içindeki kod çalışır ama uygulamanın kaynağına, giriş anahtarına ve verilerine erişemez.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const FILE_LINK_TTL = 2 * 60 * 60 * 1000;
export const VIEWABLE = /\.(html?|svg|png|jpe?g|gif|webp|avif|pdf|md|markdown|txt|csv|tsv|json|log)$/i;
const AS_TEXT = /\.(md|markdown|txt|csv|tsv|log)$/i;
const INERT = /\.(png|jpe?g|gif|webp|avif|pdf)$/i; // tarayıcıda kod çalıştıramayan türler

const fail = (status, message) => Object.assign(new Error(message), { status });
const real = (p) => { try { return fs.realpathSync(p); } catch { return null; } };
const real_ = real; // resolveInside içinde yerel `real` değişkeni bunu gölgeliyor
const inside = (p, root) => p === root || p.startsWith(root + path.sep);
const hidden = (rel) => rel.split(path.sep).some((seg) => seg.startsWith('.'));

/** Oturum klasörü dışında açılabilen yerler: ev klasörü (~/Library ve gizli klasörler hariç) ve geçici klasörler */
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

  /** Oturum klasörünün içindeki gerçek dosya (sembolik linkle dışarı kaçış yok); yoksa hata. */
  function resolveInside(cwd, p) {
    const root = fs.realpathSync(cwd);
    const abs = path.resolve(root, p);
    let real;
    try { real = fs.realpathSync(abs); } catch { throw fail(404, 'File not found'); }
    if (real !== root && !real.startsWith(root + path.sep)) throw fail(403, 'Only files inside the session folder can be opened');
    const rel = path.relative(root, real);
    if (rel.split(path.sep).some((seg) => seg.startsWith('.'))) throw fail(403, 'Hidden files cannot be opened');
    // ~/Library (mesajlar, tarayıcı verileri, anahtarlıklar) hiçbir kökten açılmaz
    const h = real_(os.homedir());
    if (h && inside(real, h) && path.relative(h, real).split(path.sep)[0] === 'Library') throw fail(403, 'Files in ~/Library cannot be opened');
    if (!fs.statSync(real).isFile()) throw fail(404, 'Not a file');
    return { real, rel };
  }

  /**
   * Oturum için dosya linki: /files/<oturum>.<bitiş>.<kök>.<imza>/<köke göre yol>. Yol mutlak, ~/… ya da (klasörlü oturumda) oturum klasörüne göre.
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
    // Oturum klasörü dışında: dosyanın klasörü (HTML'in göreli dosyaları çalışsın); klasör ev klasörünün kendisiyse sadece o dosya
    // (yoksa link 2 saat boyunca bütün ev klasörünü okuturdu)
    else if (openableOutside(file, home)) root = path.dirname(file) === real(home) ? file : path.dirname(file);
    else throw fail(403, 'Only files in the session folder, your home folder or a temporary folder can be opened');
    const { rel } = resolveInside(root, file);
    const exp = Date.now() + FILE_LINK_TTL;
    const r64 = Buffer.from(root).toString('base64url');
    const token = `${session.id}.${exp}.${r64}.${sign(`${session.id}.${exp}.${r64}`)}`;
    return `/files/${token}/${rel.split(path.sep).map(encodeURIComponent).join('/')}`;
  }

  /** GET /files/:token/* — HTML'in göreli bağlantıları (css, js, resim) aynı anahtarla çalışır. */
  function serve(getSession) {
    return (req, res) => {
      const page = (status, msg) => res.status(status).set({ 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }).send(msg);
      // Eski biçim (kök yok = oturum klasörü) 2 saat içinde açılmış linkler için duruyor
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
      // req.params[0] Express'te zaten çözülmüş geliyor (tekrar decode etme)
      try { file = resolveInside(root, req.params[0] || ''); } catch (e) { return page(e.status || 400, e.message); }
      const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
      // Yalıtılmış köken: sayfadaki kod ofisin localStorage'ına, çerezlerine ve API'sine erişemez
      // Resim ve PDF dışındaki her dosya yalıtılmış kökende açılır (sadece .html/.svg değil: .shtml, .xht gibi türler de sayfa olarak çalışabilir).
      // PDF'e sandbox verilmez: tarayıcının PDF görüntüleyicisi sandbox'ta açılmıyor, PDF de uygulamanın kökeninde kod çalıştıramaz.
      if (!INERT.test(file.real)) headers['Content-Security-Policy'] = 'sandbox allow-scripts allow-popups allow-forms allow-modals allow-downloads';
      if (AS_TEXT.test(file.real)) headers['Content-Type'] = 'text/plain; charset=utf-8';
      res.set(headers);
      // Gizli dosya kontrolü resolveInside'da (klasörün kendisi gizli bir yerde olabilir)
      res.sendFile(file.real, { dotfiles: 'allow' }, (e) => { if (e && !res.headersSent) page(404, 'File not found'); });
    };
  }

  return { link, serve };
}
