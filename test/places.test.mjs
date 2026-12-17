import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

// Fake home folder: tool logs and projects live here; the real ~/.claude and ~/.codex are not read
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'aio-places-test-')));
const home = path.join(root, 'home');
fs.mkdirSync(home, { recursive: true });
process.env.HOME = home;
process.env.USERPROFILE = process.env.HOME; // on Windows os.homedir() reads from here
process.env.AI_OFFICE_HOME = path.join(root, 'data');
const { db, accountsRepo, projectsRepo, sessionsRepo, settingsRepo } = await import('../server/db.js');
const places = await import('../server/places.js');
test.after(() => { places.closeOtherOffices(); db.close(); fs.rmSync(root, { recursive: true, force: true }); }); // Windows does not delete an open database

const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const jsonl = (rows) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
const repo = path.join(home, 'code', 'shop');
const work = path.join(home, 'work');
fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
execFileSync('git', ['init', '-q', repo]);

const claudeRows = (sid, cwd, extra = {}) => [
  { type: 'user', sessionId: sid, cwd, gitBranch: 'feature-x', entrypoint: 'cli', timestamp: '2026-10-20T10:00:00Z', message: { content: 'Fix the checkout bug' }, ...extra },
  { type: 'assistant', sessionId: sid, cwd, timestamp: '2026-10-20T10:01:00Z', message: { content: [
    { type: 'tool_use', name: 'Edit', input: { file_path: path.join(repo, 'src', 'cart.js') } },
    { type: 'text', text: 'Fixed the **cart** total.' },
  ] } },
  { type: 'ai-title', aiTitle: 'Checkout bug fix', sessionId: sid },
];

test('Claude transcript: title, branch, origin, touched files', async () => {
  const m = await places.readClaude(claudeRows('s1', repo).map((r) => JSON.stringify(r)));
  assert.equal(m.sid, 's1');
  assert.equal(m.branch, 'feature-x');
  assert.equal(m.origin, 'terminal');
  assert.equal(places.titleOf(m), 'Checkout bug fix');
  assert.deepEqual([...m.files], [path.join(repo, 'src', 'cart.js')]);
  assert.equal(m.users, 1);
  const sdk = await places.readClaude([JSON.stringify({ ...claudeRows('s2', repo)[0], entrypoint: 'sdk-ts' })]);
  assert.deepEqual([sdk.origin, sdk.app], ['app', null], 'an app through the SDK does not write its name');
  assert.deepEqual(places.claudeSource('local-agent'), { origin: 'app', app: 'Cowork' });
  assert.deepEqual(places.claudeSource(''), { origin: null, app: null }, 'old transcripts without an entrypoint are not listed');
  assert.equal(places.appFromCwd(path.join(home, 'conductor', 'workspaces', 'shop', 'lisbon')), 'Conductor');
  assert.equal(places.appFromCwd(repo), null);
});

test('Codex transcript: meta, provider context skipped, patch files', async () => {
  const rows = [
    { type: 'session_meta', timestamp: '2026-10-21T09:00:00Z', payload: { id: 't1', cwd: repo, git: { branch: 'main' }, originator: 'codex_cli_rs' } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>cwd</environment_context>' }] } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Rename the helper' }] } },
    { type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', input: '*** Begin Patch\n*** Update File: src/util.js\n@@\n*** End Patch' } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Renamed.' }] } },
  ];
  const m = await places.readCodex(rows.map((r) => JSON.stringify(r)));
  assert.equal(m.sid, 't1');
  assert.equal(m.origin, 'terminal');
  assert.equal(m.first, 'Rename the helper');
  assert.equal(m.users, 1);
  assert.deepEqual([...m.files], ['src/util.js']);
  assert.deepEqual(places.codexSource('codex_sdk_ts', 'exec'), { origin: 'app', app: null });
  assert.equal(places.codexSource('codex_work_desktop', 'vscode').origin, 'desktop');
  assert.deepEqual(places.codexSource('ai_office'), { origin: 'app', app: 'AI Office' });
  assert.deepEqual(places.codexSource('some_editor'), { origin: 'app', app: 'Some editor' }, 'an app that names itself is shown by that name');
});

test('Codex transcript: turns another tool imported do not count as messages written here', async () => {
  const line = (o) => JSON.stringify(o);
  const meta = line({ type: 'session_meta', timestamp: '2026-11-12T08:00:00Z', payload: { id: 'imp', cwd: repo, originator: 'codex_cli_rs' } });
  const start = (turnId) => line({ type: 'event_msg', payload: { type: 'task_started', turn_id: turnId } });
  const user = (text) => line({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } });
  const reply = (text) => line({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] } });
  const importedOnly = [meta, start('external-import-turn-1'), user('Summarize the migration plan'), reply('Three steps.'), start('external-import-turn-2'), user('And the rollback?')];
  const a = await places.readCodex(importedOnly);
  assert.equal(a.users, 0);
  assert.equal(a.first, 'Summarize the migration plan', 'the title still comes from the first message');
  const b = await places.readCodex([...importedOnly, start('turn-7f3'), user('Write the rollback script')]);
  assert.equal(b.users, 1, 'only the message typed after the import counts');
});

test('project matching: places, branches, projects folder, touched files', () => {
  const ctx = { projects: [{ id: 'web', name: 'Web Shop', folder: null }, { id: 'ops', name: 'Ops', folder: null }], root: work, rules: [
    { project_id: 'web', path: repo, branch: '' },
    { project_id: 'ops', path: repo, branch: 'ops-' },
  ] };
  assert.equal(places.matchPath(path.join(repo, 'src'), 'feature-x', ctx), 'web');
  assert.equal(places.matchPath(repo, 'ops-deploy', ctx), 'ops', 'a branch rule is more specific than the folder');
  assert.equal(places.matchPath(path.join(work, 'web-shop', 'notes'), null, ctx), 'web', 'folders inside the projects folder match the project name');
  assert.equal(places.matchPath(path.join(work, 'other'), null, ctx), null);
  assert.deepEqual(places.resolveProject({ cwd: home, touched: [path.join(repo, 'a.js'), path.join(repo, 'b.js'), '/elsewhere/c.js'] }, ctx), { id: 'web', why: 'files' });
  assert.equal(places.resolveProject({ cwd: home, touched: [] }, ctx), null, 'the home folder alone says nothing about the project');
  const tie = { ...ctx, rules: [{ project_id: 'web', path: repo, branch: '' }, { project_id: 'ops', path: repo, branch: '' }] };
  assert.equal(places.matchPath(repo, null, tie), null, 'two projects claiming the same place is ambiguous');
});

test('scan adds sessions opened elsewhere, assigns projects and never overrides a manual choice', async () => {
  accountsRepo.insert({ id: 'claude-main', provider: 'claude', auth: 'subscription', label: 'Claude', is_default: true });
  const dir = path.join(home, '.claude', 'projects', 'shop');
  write(path.join(dir, 's1.jsonl'), jsonl(claudeRows('s1', repo)));
  write(path.join(dir, 'app.jsonl'), jsonl(claudeRows('app', repo, { entrypoint: 'sdk-ts' })));
  write(path.join(dir, 'home.jsonl'), jsonl(claudeRows('home1', home)));
  write(path.join(dir, 'helper.jsonl'), jsonl(claudeRows('helper', '/private/tmp/aio-title', { entrypoint: 'sdk-ts' })));
  const cond = path.join(home, 'conductor', 'workspaces', 'shop', 'lisbon');
  write(path.join(dir, 'cond.jsonl'), jsonl(claudeRows('cond', cond, { entrypoint: 'sdk-ts' })));
  // A session opened by another AI Office on the same Mac: present in its records (read only)
  fs.mkdirSync(path.join(home, '.ai-office'), { recursive: true });
  const other = new DatabaseSync(path.join(home, '.ai-office', 'office.db'));
  other.exec("CREATE TABLE sessions (provider TEXT, provider_sid TEXT, origin TEXT); INSERT INTO sessions VALUES ('claude', 'app', 'office')");
  other.close();
  projectsRepo.insert({ id: 'web', name: 'Web Shop', color: '#000', folder: null });
  places.placesRepo.add('web', repo);

  assert.equal(await places.scanSessions(), 4, 'an app\'s quick call in a temporary folder is skipped');
  assert.deepEqual(['app', 'cond'].map((sid) => sessionsRepo.byProviderSid('claude', sid)).map((s) => [s.origin, s.app]), [['app', 'AI Office'], ['app', 'Conductor']]);
  assert.equal(sessionsRepo.byProviderSid('claude', 'helper'), null);
  assert.equal(await places.scanSessions(), 0, 'unchanged files are not read again');
  places.assignProjects();
  const s1 = sessionsRepo.byProviderSid('claude', 's1');
  assert.equal(s1.origin, 'terminal');
  assert.equal(s1.branch, 'feature-x');
  assert.equal(s1.title, 'Checkout bug fix');
  assert.equal(s1.project_id, 'web');
  assert.equal(sessionsRepo.byProviderSid('claude', 'home1').project_id, 'web', 'a home-folder session belongs where it edited files');

  assert.equal(places.ruleSuggestion({ cwd: home, touched: JSON.stringify(['/tmp/scripts/run.sh']) }, 'web'), null, 'temporary folders are never suggested as a place');
  assert.deepEqual(places.ruleSuggestion({ cwd: work, touched: '[]' }, 'web'), { path: work }, 'a folder outside every project is suggested after a manual move');
  sessionsRepo.setFlags(s1.id, { project_id: null, project_auto: -1 });
  places.assignProjects();
  assert.equal(sessionsRepo.get(s1.id).project_id, null, 'removed by hand stays removed');
});

test('instruction files: which tool sees the shared AGENTS.md', () => {
  const p = path.join(work, 'proj');
  write(path.join(p, 'AGENTS.md'), '# Rules');
  assert.deepEqual(places.instructionHealth(p).sees, { claude: true, codex: true, gemini: false });
  write(path.join(p, 'CLAUDE.md'), '# Claude notes');
  const h = places.instructionHealth(p);
  assert.equal(h.sees.claude, false, 'a CLAUDE.md hides AGENTS.md from Claude');
  settingsRepo.set('work_dir', work);
  projectsRepo.insert({ id: 'proj', name: 'Proj', color: '#000', folder: p });
  write(path.join(p, 'CLAUDE.md'), '@AGENTS.md\n\n# Claude notes');
  assert.equal(places.instructionHealth(p).sees.claude, true, 'an @AGENTS.md line lets Claude read it');
  write(path.join(home, '.gemini', 'settings.json'), JSON.stringify({ context: { fileName: ['AGENTS.md', 'GEMINI.md'] } }));
  assert.equal(places.instructionHealth(p).sees.gemini, true);
});

test('a forked or resumed Claude conversation stays one session and follows the newest file; symlinked folders are read once', async () => {
  const dir = path.join(home, '.claude', 'projects', 'fork');
  const rows = (sid, last, at) => [
    { type: 'user', sessionId: sid, uuid: 'root-1', parentUuid: null, cwd: repo, entrypoint: 'cli', timestamp: '2026-10-10T10:00:00Z', message: { content: 'Plan the release' } },
    { type: 'assistant', sessionId: sid, uuid: `a-${sid}`, parentUuid: 'root-1', cwd: repo, timestamp: at, message: { content: [{ type: 'text', text: last }] } },
  ];
  write(path.join(dir, 'old.jsonl'), jsonl(rows('old', 'First plan', '2026-10-10T10:01:00Z')));
  await places.scanSessions();
  const s = sessionsRepo.byProviderSid('claude', 'old');
  write(path.join(dir, 'new.jsonl'), jsonl(rows('new', 'Plan with the review notes', '2026-10-12T09:00:00Z')));
  fs.mkdirSync(path.join(home, '.claude-api'), { recursive: true });
  fs.symlinkSync(path.join(home, '.claude', 'projects'), path.join(home, '.claude-api', 'projects'), 'dir');
  assert.equal(await places.scanSessions(), 0, 'the fork is not a new session, and the symlinked folder adds nothing');
  const after = sessionsRepo.get(s.id);
  assert.equal(after.provider_sid, 'new', 'continuing resumes from the newest file, which holds the whole history');
  assert.equal(after.last, 'Plan with the review notes');
  assert.equal(db.prepare("SELECT COUNT(*) c FROM found_files WHERE file LIKE '%.claude-api%'").get().c, 0);
});

test('a project without a folder gets folder suggestions, never an automatic home', () => {
  const pid = 'usual-proj';
  projectsRepo.insert({ id: pid, name: 'Usual', color: '#000', folder: null });
  settingsRepo.set('work_dir', '');
  const a = path.join(home, 'usual-a'), b = path.join(home, 'usual-b');
  fs.mkdirSync(a, { recursive: true }); fs.mkdirSync(b, { recursive: true });
  const add = (cwd, t, proj = pid) => sessionsRepo.insert({ id: `u-${Math.random()}`, provider: 'claude', account_id: 'claude-main', mode: 'agent', cwd, title: 't', project_id: proj, updated_at: t });
  add(a, 1); add(a, 2); add(b, 3); add(home, 4); add(home, 5); add(home, 6);
  assert.deepEqual(places.folderSuggestions(pid).map((x) => x.path), [a, b], 'most used first; the home folder is never suggested');
  projectsRepo.insert({ id: 'owner-proj', name: 'Owner', color: '#000', folder: null });
  for (let i = 0; i < 3; i++) add(a, 10 + i, 'owner-proj');
  const s = places.folderSuggestions(pid);
  assert.deepEqual(s.map((x) => [x.path, x.owned]), [[b, true], [a, false]], 'folders mostly used by another project go last and are marked');
});
