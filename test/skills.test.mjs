// Skills: read from the tools' own folders (fake HOME), the same skill is one row across tools, call syntax, enable (link) / disable + Undo, usage count
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { trashDir } from '../server/platform.js';
import { disableSkill, enableSkill, enableTarget, importSkill, inSkill, listSkills, parseClaudeUsage, parseCodexUsage, parseFrontmatter, restoreSkill, skillFiles, skillUsage, stripFrontmatter, toolOnly } from '../server/skills.js';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'aio-skills-'));
const skill = (dir, name, desc, extra = '') => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${desc}\n${extra}---\n\n# ${name}\n\nBody of ${name}.\n`); };
const claude = path.join(HOME, '.claude'), codex = path.join(HOME, '.codex'), gemini = path.join(HOME, '.gemini'), kimi = path.join(HOME, '.kimi-code'), proj = path.join(HOME, 'work', 'app');
skill(path.join(claude, 'skills', 'insights-usage'), 'insights-usage', 'Weekly usage analysis');
skill(path.join(codex, 'skills', 'insights-usage'), 'insights-usage', 'Weekly usage analysis');
skill(path.join(codex, 'skills', 'release-notes'), 'release-notes', '"Turn commits into notes"');
skill(path.join(codex, 'skills', '.system', 'imagegen'), 'imagegen', 'Built in');
skill(path.join(claude, 'skills', 'synced', 'org1', 'pdf'), 'pdf', 'PDF work');
skill(path.join(claude, 'skills', 'synced', 'org1', 'chrome-browser'), 'chrome-browser', 'Drive Chrome', 'x: 1\n');
fs.appendFileSync(path.join(claude, 'skills', 'synced', 'org1', 'chrome-browser', 'SKILL.md'), 'Use the mcp__claude-in-chrome__ tools.\n');
skill(path.join(gemini, 'skills', 'g-notes'), 'g-notes', 'Gemini notes');
skill(path.join(claude, 'plugins', 'synced', 'org1', 'design', 'skills', 'ux-copy'), 'ux-copy', 'Write UX copy');
skill(path.join(proj, '.claude', 'skills', 'etl-fix'), 'etl-fix', '>\n  Read the failed log\n  and propose a fix\n');
fs.writeFileSync(path.join(proj, '.claude', 'skills', 'etl-fix', 'notes.md'), 'extra');
fs.mkdirSync(path.join(claude, 'skills', 'not-a-skill'), { recursive: true }); // no SKILL.md: not counted
const opts = { home: HOME, claudeDirs: [claude], codexDirs: [codex], geminiDirs: [gemini], kimiDirs: [kimi], projects: [{ id: 'p1', name: 'App', folders: [proj] }] };
const homes = { claude: path.join(claude, 'skills'), openai: path.join(codex, 'skills'), gemini: path.join(gemini, 'skills'), kimi: path.join(kimi, 'skills') };

test('frontmatter: quoted, folded and missing', () => {
  assert.deepEqual(parseFrontmatter('---\nname: "a b"\ndescription: >\n  one\n  two\n---\nx'), { name: 'a b', description: 'one two' });
  assert.deepEqual(parseFrontmatter('# no front'), {});
  assert.equal(stripFrontmatter('---\nname: a\n---\n# A\n'), '# A\n');
});

test('lists every source; same skill in several tools is one row', () => {
  const items = listSkills(opts);
  const by = Object.fromEntries(items.map((i) => [i.qname, i]));
  assert.deepEqual(Object.keys(by).sort(), ['anthropic-skills:chrome-browser', 'anthropic-skills:pdf', 'design:ux-copy', 'etl-fix', 'g-notes', 'imagegen', 'insights-usage', 'release-notes']);
  assert.deepEqual(by['insights-usage'].tools, ['claude', 'openai']);
  assert.deepEqual([by['insights-usage'].avail.claude.kind, by['insights-usage'].avail.openai.kind], ['original', 'same']); // same content
  assert.deepEqual([by['insights-usage'].avail.claude.call, by['insights-usage'].avail.openai.call], ['/insights-usage', '$insights-usage']);
  assert.equal(by['design:ux-copy'].avail.claude.call, '/design:ux-copy');
  assert.deepEqual(by['g-notes'].tools, ['gemini']);
  assert.deepEqual([by['anthropic-skills:pdf'].source, by['design:ux-copy'].source, by.imagegen.source, by['etl-fix'].source, by['release-notes'].source], ['claudeai', 'plugin', 'builtin', 'project', 'mine']);
  assert.deepEqual(by['anthropic-skills:chrome-browser'].toolOnly, ['Claude in Chrome']);
  assert.deepEqual(by['anthropic-skills:pdf'].toolOnly, []);
  assert.equal(by['release-notes'].description, 'Turn commits into notes');
  assert.equal(by['etl-fix'].scope, 'p1');
  assert.equal(by['etl-fix'].description, 'Read the failed log and propose a fix');
  assert.equal(by['etl-fix'].copies[0].root, proj);
  assert.equal(by.imagegen.readonly, true);
  assert.equal(by['anthropic-skills:pdf'].readonly, true);
  assert.equal(by['insights-usage'].readonly, false);
});

test('files and the read/edit check stay inside skill folders', () => {
  const items = listSkills(opts);
  const etl = items.find((i) => i.name === 'etl-fix');
  assert.deepEqual(skillFiles(etl.copies[0].dir).map((f) => f.rel), ['notes.md', 'SKILL.md']);
  assert.equal(inSkill(path.join(etl.copies[0].dir, 'SKILL.md'), items), true);
  assert.equal(inSkill(path.join(proj, 'package.json'), items), false);
  assert.equal(inSkill(path.join(etl.copies[0].dir, '..', '..', 'settings.json'), items), false);
});

test('turning a tool on links the original (no copy); off removes the link, an own version goes to the Trash and Undo brings it back', () => {
  let items = listSkills(opts);
  const pdf = items.find((i) => i.name === 'pdf');
  assert.equal(enableTarget(pdf, 'openai', { home: HOME, homes }), path.join(codex, 'skills', 'pdf'));
  assert.equal(enableTarget(pdf, 'claude', { home: HOME, homes }), null); // original is there
  assert.equal(enableTarget(items.find((i) => i.name === 'etl-fix'), 'openai', { home: HOME, homes }), path.join(proj, '.agents', 'skills', 'etl-fix'));
  const r = enableSkill(pdf, 'openai', { home: HOME, homes });
  assert.equal(fs.realpathSync(r.to), fs.realpathSync(pdf.origin.dir));
  items = listSkills(opts);
  const pdf2 = items.find((i) => i.name === 'pdf');
  assert.equal(items.filter((i) => i.name === 'pdf').length, 1); // the link joined the original's row
  assert.deepEqual([pdf2.avail.openai.kind, pdf2.avail.openai.call], ['same', '$pdf']);
  assert.throws(() => enableSkill(pdf2, 'openai', { home: HOME, homes }), /Already there/);
  assert.throws(() => disableSkill(pdf2, 'claude', { home: HOME }), /comes from/);
  disableSkill(pdf2, 'openai', { home: HOME });
  assert.equal(fs.existsSync(r.to), false);
  assert.ok(fs.existsSync(path.join(pdf.origin.dir, 'SKILL.md'))); // original still in place
  // Project: empty folders created when enabling go away when disabling
  const etl = items.find((i) => i.name === 'etl-fix');
  enableSkill(etl, 'openai', { home: HOME, homes });
  disableSkill(listSkills(opts).find((i) => i.name === 'etl-fix'), 'openai', { home: HOME });
  assert.equal(fs.existsSync(path.join(proj, '.agents')), false);
  // The tool's own version (different content, not a link): "own"; disabling moves it to the Trash, Undo brings it back
  skill(path.join(codex, 'skills', 'chrome-browser'), 'chrome-browser', 'Drive the browser with Codex tools');
  items = listSkills(opts);
  const cb = items.find((i) => i.name === 'chrome-browser');
  assert.equal(items.filter((i) => i.name === 'chrome-browser').length, 1);
  assert.equal(cb.avail.openai.kind, 'own');
  const off = disableSkill(cb, 'openai', { home: HOME });
  assert.ok(off.trashed.startsWith(trashDir(HOME))); // The Trash on Mac, AI Office's trash folder on Windows
  assert.equal(fs.existsSync(path.join(codex, 'skills', 'chrome-browser')), false);
  restoreSkill(off.trashed);
  assert.ok(fs.existsSync(path.join(codex, 'skills', 'chrome-browser', 'SKILL.md')));
  assert.throws(() => restoreSkill(off.trashed), /Only a skill/);
  // Your own ~/.claude/skills/pdf in the same tool as claude.ai's pdf: stays a separate skill
  skill(path.join(claude, 'skills', 'pdf'), 'pdf', 'My own pdf');
  assert.equal(listSkills(opts).filter((i) => i.name === 'pdf').length, 2);
  fs.rmSync(path.join(claude, 'skills', 'pdf'), { recursive: true });
  fs.rmSync(path.join(codex, 'skills', 'chrome-browser'), { recursive: true });
});

test('shared folder (~/.agents/skills): ChatGPT, Gemini and Kimi all see it, the original is never removed; toolOnly from content', () => {
  skill(path.join(HOME, '.agents', 'skills', 'shared-one'), 'shared-one', 'Shared');
  const it = listSkills(opts).find((i) => i.name === 'shared-one');
  assert.deepEqual(it.tools, ['openai', 'gemini', 'kimi']);
  assert.deepEqual([it.avail.openai.kind, it.avail.gemini.kind, it.avail.kimi.call], ['original', 'same', '/skill:shared-one']);
  assert.throws(() => disableSkill(it, 'gemini', { home: HOME }), /all read/); // a shared original is not deleted for a single tool
  assert.ok(fs.existsSync(path.join(HOME, '.agents', 'skills', 'shared-one', 'SKILL.md')));
  fs.rmSync(path.join(HOME, '.agents'), { recursive: true });
  assert.deepEqual(toolOnly('Take a screenshot with computer use', 'claude'), ['computer use']);
  assert.deepEqual(toolOnly('Plain instructions for spreadsheets', 'claude'), []);
  assert.deepEqual(toolOnly('Call image_gen to draw', 'openai'), ['Codex’s own tools']);
});

test('adding skills from a folder: one skill or a folder of skills; copy into a project, link into the library; clashes skipped', () => {
  const ext = path.join(HOME, 'Downloads', 'shared-skill');
  skill(ext, 'weekly-report', 'Weekly report');
  fs.mkdirSync(path.join(ext, '.git'), { recursive: true });
  const pdir = path.join(proj, '.claude', 'skills');
  const r = importSkill(ext, pdir, { home: HOME });
  assert.deepEqual(r.added.map((x) => x.to), [path.join(pdir, 'weekly-report')]);
  assert.equal(fs.lstatSync(r.added[0].to).isSymbolicLink(), false); // copy into project
  assert.equal(fs.existsSync(path.join(r.added[0].to, '.git')), false);
  assert.equal(listSkills(opts).find((i) => i.name === 'weekly-report').scope, 'p1');
  assert.throws(() => importSkill(ext, pdir, { home: HOME }), /already there/);
  assert.throws(() => importSkill(path.join(HOME, 'work'), pdir, { home: HOME }), /No skill there/);
  // A folder full of skills, linked into the library
  const lib = path.join(HOME, 'repos', 'team-skills');
  skill(path.join(lib, 'a-skill'), 'a-skill', 'A'); skill(path.join(lib, 'b-skill'), 'b-skill', 'B');
  const r2 = importSkill(lib, path.join(claude, 'skills'), { home: HOME, link: true });
  assert.deepEqual(r2.added.map((x) => x.name).sort(), ['a-skill', 'b-skill']);
  assert.ok(fs.lstatSync(r2.added[0].to).isSymbolicLink());
  assert.ok(listSkills(opts).some((i) => i.name === 'a-skill' && i.scope === 'general' && i.avail.claude));
  fs.rmSync(r.added[0].to, { recursive: true });
  r2.added.forEach((x) => fs.unlinkSync(x.to));
});

const iso = (ms) => new Date(ms).toISOString();
test('usage: Claude Skill tool and /command; Codex only tool calls that read SKILL.md, once per session', async () => {
  const now = Date.now();
  const cl = [
    JSON.stringify({ type: 'assistant', timestamp: iso(now), message: { content: [{ type: 'tool_use', name: 'Skill', input: { skill: 'design:ux-copy' } }] } }),
    JSON.stringify({ type: 'user', timestamp: iso(now), message: { content: '<command-name>/insights-usage</command-name>' } }),
    JSON.stringify({ type: 'assistant', timestamp: iso(now), message: { content: [{ type: 'text', text: 'nothing' }] } }),
  ].join('\n');
  assert.deepEqual(parseClaudeUsage(cl).map((h) => h.name), ['design:ux-copy', 'insights-usage']);
  const cx = [
    JSON.stringify({ timestamp: iso(now), type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'skills/imagegen/SKILL.md skills/release-notes/SKILL.md' }] } }),
    JSON.stringify({ timestamp: iso(now), type: 'response_item', payload: { type: 'function_call', name: 'exec', arguments: '{"cmd":"cat ~/.codex/skills/release-notes/SKILL.md"}' } }),
    JSON.stringify({ timestamp: iso(now), type: 'response_item', payload: { type: 'function_call', name: 'exec', arguments: '{"cmd":"sed -n 1,40p ~/.codex/skills/release-notes/SKILL.md"}' } }),
  ].join('\n');
  assert.deepEqual(parseCodexUsage(cx).map((h) => h.name), ['release-notes']);
  fs.mkdirSync(path.join(claude, 'projects', 'x'), { recursive: true });
  fs.writeFileSync(path.join(claude, 'projects', 'x', 's.jsonl'), cl);
  fs.mkdirSync(path.join(codex, 'sessions', '2026'), { recursive: true });
  fs.writeFileSync(path.join(codex, 'sessions', '2026', 'r.jsonl'), cx);
  const u = await skillUsage({ claudeDirs: [claude, claude], codexDirs: [codex], now });
  assert.equal(u.claude['design:ux-copy'].n, 1); // the same folder given twice is counted once
  assert.equal(u.claude['insights-usage'].n, 1);
  assert.equal(u.openai['release-notes'].n, 1);
});

test.after(() => fs.rmSync(HOME, { recursive: true, force: true }));
