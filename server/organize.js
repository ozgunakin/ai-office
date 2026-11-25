// "Organize with Claude": projesiz oturumlara proje önerir. Yalnızca kullanıcı isteyince, tek model çağrısı; uygulama kullanıcı onaylayınca.
// Kabuk kararıyla çelişmez: sadece AI Office'in kendi proje etiketlerini değiştirir; klasörlere, hafıza dosyalarına ve oturumlara dokunmaz.
import crypto from 'node:crypto';
import os from 'node:os';

import { query } from '@anthropic-ai/claude-agent-sdk';

import { envFor } from './accounts.js';
import { accountsRepo, eventsRepo, projectsRepo, sessionsRepo } from './db.js';
import { CHAT_DIR } from './runners/claude.js';

export const ORGANIZE_MODEL = 'sonnet';
const MAX_SESSIONS = 150;
const PROJECT_COLORS = ['#253955', '#2f7a86', '#c2456b', '#1d7a54', '#7a52c7', '#4b536c', '#a23f8c', '#3b4fb0'];
const home = (p) => (p || '').replace(os.homedir(), '~');
function pickAccount() {
  const list = accountsRepo.list().filter((a) => a.enabled && a.provider === 'claude');
  return list.find((a) => a.is_default) || list.find((a) => a.auth === 'subscription') || list[0] || null;
}
const clip = (t, n) => String(t || '').replace(/\s+/g, ' ').trim().slice(0, n);

const PROMPT = `You organize a person's AI work sessions into projects.
You get the person's existing projects and a list of sessions that are not in any project yet (title, folder, first message, last reply).
Group the sessions by the real piece of work they belong to (a product, repo, client, topic), not by tool or by date.
- Put a session into an existing project when it clearly belongs there.
- Otherwise propose a new project. A project needs at least 2 sessions, unless one session is clearly its own large piece of work.
- New project names: 1 to 4 words, specific (a product, repo, client or topic name), in the language the session titles are mostly written in.
- For a new project, give "folder" only when its sessions share one specific work folder (not the home folder ~ or a temp folder); otherwise null.
- Leave out sessions that are one-off chats, tests or too vague to place.
Answer with JSON only, no prose, exactly in this shape:
{"projects":[{"existing":"<existing project id or null>","name":"<project name>","folder":"<folder or null>","sessions":["s1","s2"]}],"leave":["s9"]}`;

/** Öneri: projesiz oturumlar için gruplar. Hiçbir şeyi değiştirmez. */
export async function suggestProjects() {
  const unfiled = sessionsRepo.list(1000).filter((s) => !s.archived && !s.project_id).slice(0, MAX_SESSIONS);
  if (!unfiled.length) throw new Error('Every session is already in a project');
  const account = pickAccount();
  if (!account) throw new Error('Add a Claude account first: Organize uses Claude to read the session titles');
  const keys = new Map(unfiled.map((s, i) => [`s${i + 1}`, s]));
  const projects = projectsRepo.list();
  const lines = ['Existing projects:', ...(projects.length ? projects.map((p) => `- id=${p.id} | ${p.name}${p.folder ? ` | folder ${home(p.folder)}` : ''}`) : ['(none)']), '', 'Sessions without a project:'];
  for (const [k, s] of keys) {
    lines.push(`${k} | ${clip(s.title, 80)} | folder ${s.cwd ? home(s.cwd) : '-'} | first: ${clip(eventsRepo.firstUserText(s.id), 160)} | last: ${clip(s.last, 120)}`);
  }
  const q = query({
    prompt: lines.join('\n'),
    options: { cwd: CHAT_DIR, env: await envFor(account), model: ORGANIZE_MODEL, tools: [], settingSources: [], maxTurns: 1, persistSession: false, systemPrompt: PROMPT },
  });
  let out = '';
  let cost = 0;
  for await (const msg of q) {
    if (msg.type === 'result') { out = msg.result || out; cost = msg.total_cost_usd || 0; }
    else if (msg.type === 'assistant') out = (msg.message?.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('') || out;
  }
  const json = out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1);
  let data;
  try { data = JSON.parse(json); } catch { throw new Error('Claude did not return a usable suggestion; try again'); }
  // Doğrula: bilinmeyen anahtarları at, her oturum en fazla bir grupta, var olan proje id'si gerçek olsun
  const used = new Set();
  const groups = [];
  for (const g of Array.isArray(data.projects) ? data.projects : []) {
    const existing = g.existing && projectsRepo.get(String(g.existing)) ? String(g.existing) : null;
    const sessions = (Array.isArray(g.sessions) ? g.sessions : []).map(String).filter((k) => keys.has(k) && !used.has(k));
    sessions.forEach((k) => used.add(k));
    if (!sessions.length) continue;
    const name = existing ? projectsRepo.get(existing).name : clip(g.name, 60) || 'New project';
    const folder = !existing && typeof g.folder === 'string' && g.folder.trim() && !/^~\/?$/.test(g.folder.trim()) ? g.folder.trim() : null;
    groups.push({ existing, name, folder, sessions: sessions.map((k) => ({ id: keys.get(k).id, title: keys.get(k).title, provider: keys.get(k).provider })) });
  }
  const leave = [...keys].filter(([k]) => !used.has(k)).map(([, s]) => ({ id: s.id, title: s.title, provider: s.provider }));
  return { groups, leave, total: unfiled.length, account: account.label, auth: account.auth, cost };
}

/**
 * Kullanıcının onayladığı grupları uygular: yeni projeleri oluşturur, oturumları projelere koyar.
 * Sadece hâlâ projesiz olan oturumlar taşınır (elle bir projeye konmuş oturum asla kaymaz). Klasör sadece kullanıcı işaretlediyse kaydedilir.
 * Dönen `undo` geri alma için: hangi oturum hangi projeye kondu, hangi projeler bu turda açıldı.
 */
export function applyProjects(groups) {
  let created = 0;
  const undo = { sessions: [], projects: [] };
  for (const g of Array.isArray(groups) ? groups : []) {
    const ids = (Array.isArray(g.session_ids) ? g.session_ids : []).map(String).filter((id) => { const s = sessionsRepo.get(id); return s && !s.project_id; });
    if (!ids.length) continue;
    let pid = g.existing && projectsRepo.get(String(g.existing)) ? String(g.existing) : null;
    if (!pid) {
      const name = clip(g.name, 60);
      if (!name) continue;
      const same = projectsRepo.list().find((p) => p.name.toLocaleLowerCase() === name.toLocaleLowerCase());
      if (same) pid = same.id;
      else {
        pid = crypto.randomUUID();
        const folder = typeof g.folder === 'string' && g.folder.trim() ? g.folder.trim().replace(/^~(?=\/|$)/, os.homedir()) : null;
        projectsRepo.insert({ id: pid, name, color: PROJECT_COLORS[projectsRepo.list().length % PROJECT_COLORS.length], folder });
        undo.projects.push(pid);
        created++;
      }
    }
    // project_auto 0 = elle atanmış gibi: klasör kuralları bunu yeniden hesaplamaz
    for (const id of ids) { sessionsRepo.setFlags(id, { project_id: pid, project_auto: 0 }); undo.sessions.push([id, pid]); }
  }
  return { created, moved: undo.sessions.length, undo };
}

/** Geri al: oturum hâlâ Organize'ın koyduğu projedeyse projesiz olur; bu turda açılan proje boş kaldıysa silinir. */
export function undoProjects(undo) {
  let restored = 0;
  for (const [id, pid] of Array.isArray(undo?.sessions) ? undo.sessions : []) {
    const s = sessionsRepo.get(String(id));
    if (!s || s.project_id !== pid) continue;
    sessionsRepo.setFlags(s.id, { project_id: null, project_auto: 0 });
    restored++;
  }
  let removed = 0;
  for (const pid of Array.isArray(undo?.projects) ? undo.projects : []) {
    if (!projectsRepo.get(String(pid))) continue;
    if (sessionsRepo.byProject(String(pid)).length) continue;
    projectsRepo.remove(String(pid)); removed++;
  }
  return { restored, removed };
}
