// Telefon genişliğinde (375px) her sayfada yatay taşmaları ölçer. Kullanım: node tools/mobile-overflow.mjs
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BASE = process.env.AI_OFFICE_URL || 'http://127.0.0.1:4320'; // başka bir sunucuyu denemek için: AI_OFFICE_URL + AI_OFFICE_HOME
const TOKEN = fs.readFileSync(path.join(process.env.AI_OFFICE_HOME || path.join(os.homedir(), '.ai-office'), 'token'), 'utf8').trim();
const PORT = 9333;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ocs-mobile-'));
const chrome = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ['--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, '--no-first-run', 'about:blank'], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  let target;
  for (let i = 0; i < 40 && !target; i++) {
    await sleep(250);
    try { target = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).find((t) => t.type === 'page'); } catch { /* bekle */ }
  }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r, { once: true }));
  let id = 0; const pending = new Map();
  ws.addEventListener('message', (m) => { const d = JSON.parse(m.data); if (d.id && pending.has(d.id)) { pending.get(d.id)(d); pending.delete(d.id); } });
  const send = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  const evaluate = async (expr) => (await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })).result?.result?.value;

  await send('Emulation.setDeviceMetricsOverride', { width: 375, height: 812, deviceScaleFactor: 2, mobile: true });
  await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await send('Page.navigate', { url: `${BASE}/` });
  await sleep(1500);
  await evaluate(`localStorage.setItem('aio-token', ${JSON.stringify(TOKEN)})`);

  const sessions = await (await fetch(`${BASE}/api/sessions`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
  const projects = (await (await fetch(`${BASE}/api/overview`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json()).projects;
  // Office'in iki görünümü (By project / By session), açık proje kartı (eski #project-<id> adresiyle), diğer sayfalar ve sohbetler
  const view = (v) => `localStorage.setItem('aio-office-view', '${v}');`;
  const routes = [
    { name: 'office · by project', hash: 'office', prep: view('project') },
    projects[0] && { name: 'office · project open', hash: `project-${projects[0].id}`, prep: view('project') },
    { name: 'office · by session', hash: 'office', prep: view('session') },
    { name: 'warroom · to-do', hash: 'warroom', prep: "localStorage.setItem('aio-wr-sel', 'todo');" },
    { name: 'to-do', hash: 'todo' },
    { name: 'connections', hash: 'connections' },
    { name: 'memory', hash: 'memory' },
    { name: 'skills', hash: 'skills' },
    { name: 'settings', hash: 'settings' },
    { name: 'settings · security', hash: 'connections', after: "document.querySelector('[data-ctab=security]').click()" },
    { name: 'guide', hash: 'guide' },
    // En son 6 oturum (kimin kurulumu olursa olsun çalışır)
    ...sessions.filter((x) => !x.archived).slice(0, 6).map((x) => ({ name: x.title.slice(0, 30), hash: `session-${x.id}` })),
  ].filter(Boolean);
  const SHOTS = process.env.SHOTS; // ekran görüntüsü klasörü (isteğe bağlı)

  const MEASURE = `(() => {
    const vw = document.documentElement.clientWidth;
    const scrollable = (el) => { const cs = getComputedStyle(el); return ['auto','scroll','hidden','clip'].includes(cs.overflowX) && el.id !== 'view'; };
    const off = [];
    for (const el of document.querySelectorAll('#app *, #sheet-root *')) {
      const r = el.getBoundingClientRect();
      if (!r.width || r.right <= vw + 1) continue;
      let p = el.parentElement, clipped = false;
      while (p && p !== document.body) { if (scrollable(p)) { clipped = true; break; } p = p.parentElement; }
      if (!clipped) off.push({ el: el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (typeof el.className === 'string' && el.className ? '.' + el.className.trim().split(/\\s+/).slice(0,3).join('.') : ''), right: Math.round(r.right), text: (el.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 50) });
    }
    const th = document.querySelector('#thread');
    const inThread = [];
    if (th) { const tr = th.getBoundingClientRect().right; for (const el of th.querySelectorAll('*')) { const r = el.getBoundingClientRect(); if (r.width && r.right > tr + 1) { let p = el.parentElement, clipped = false; while (p && p !== th) { if (scrollable(p)) { clipped = true; break; } p = p.parentElement; } if (!clipped) inThread.push({ el: el.tagName.toLowerCase() + (typeof el.className === 'string' && el.className ? '.' + el.className.trim().split(/\s+/).slice(0,2).join('.') : ''), right: Math.round(r.right), text: (el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 60) }); } } }
    off.push(...inThread.slice(0, 8));
    const v = document.querySelector('#view');
    return { vw, doc: document.documentElement.scrollWidth, view: v ? v.scrollWidth + '/' + v.clientWidth : '-', thread: (document.querySelector('#thread')||{}).scrollWidth + '/' + (document.querySelector('#thread')||{}).clientWidth, off: off.slice(0, 8), offCount: off.length };
  })()`;

  for (const r of routes) {
    await evaluate(`${r.prep || ''} location.hash = '#${r.hash}'; location.reload()`);
    await sleep(r.hash.startsWith('session-') ? 3500 : 2200);
    if (r.after) { await evaluate(r.after); await sleep(600); }
    const m = await evaluate(MEASURE);
    if (SHOTS) fs.writeFileSync(path.join(SHOTS, `${r.name.replace(/\W+/g, '-')}.png`), Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).result.data, 'base64'));
    await send('Input.synthesizeScrollGesture', { x: 190, y: 450, xDistance: -260, yDistance: 0, gestureSourceType: 'touch', speed: 1200 });
    await sleep(500);
    m.swipe = await evaluate(`[window.scrollX, (document.querySelector('#view')||{}).scrollLeft||0, (document.querySelector('#thread')||{}).scrollLeft||0].join('/')`);
    const moved = m.swipe !== '0/0/0';
    const bad = moved || m.offCount;
    console.log(`${bad ? '✗' : '✓'} ${r.name.slice(0, 30).padEnd(30)} swipe moved page/view/chat: ${m.swipe}   overflowing elements: ${m.offCount}`);
    for (const o of m.off) console.log(`     → ${o.el}  right=${o.right}  "${o.text}"`);
  }
  // Yeni oturum penceresi
  await evaluate(`localStorage.setItem('aio-office-view', 'project'); location.hash = '#office'; location.reload()`); await sleep(2000);
  await evaluate(`document.querySelector('[data-act="new-task"]').click()`); await sleep(1500);
  const m = await evaluate(MEASURE);
  console.log(`${m.offCount ? '✗' : '✓'} sheet: new session              overflowing: ${m.offCount}`);
  for (const o of m.off) console.log(`     → ${o.el}  right=${o.right}  "${o.text}"`);
  ws.close();
}
main().catch((e) => console.error(e)).finally(async () => { chrome.kill(); await sleep(800); try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 }); } catch { /* geçici klasör */ } });
