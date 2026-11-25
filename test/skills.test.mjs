// Skills: araçların kendi klasörlerinden okunur (sahte HOME), aynı skill iki araçta tek satır, çağrı sözdizimi, kopya + Undo, kullanım sayısı
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { copySkill, copyTarget, inSkill, listSkills, parseClaudeUsage, parseCodexUsage, parseFrontmatter, removeCopy, skillFiles, skillUsage, stripFrontmatter } from '../server/skills.js';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'aio-skills-'));
const skill = (dir, name, desc, extra = '') => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${desc}\n${extra}---\n\n# ${name}\n\nBody of ${name}.\n`); };
const claude = path.join(HOME, '.claude'), codex = path.join(HOME, '.codex'), proj = path.join(HOME, 'work', 'app');
skill(path.join(claude, 'skills', 'insights-usage'), 'insights-usage', 'Weekly usage analysis');
skill(path.join(codex, 'skills', 'insights-usage'), 'insights-usage', 'Weekly usage analysis');
skill(path.join(codex, 'skills', 'release-notes'), 'release-notes', '"Turn commits into notes"');
skill(path.join(codex, 'skills', '.system', 'imagegen'), 'imagegen', 'Built in');
skill(path.join(claude, 'skills', 'synced', 'org1', 'pdf'), 'pdf', 'PDF work');
skill(path.join(claude, 'plugins', 'synced', 'org1', 'design', 'skills', 'ux-copy'), 'ux-copy', 'Write UX copy');
skill(path.join(proj, '.claude', 'skills', 'etl-fix'), 'etl-fix', '>\n  Read the failed log\n  and propose a fix\n');
fs.writeFileSync(path.join(proj, '.claude', 'skills', 'etl-fix', 'notes.md'), 'extra');
fs.mkdirSync(path.join(claude, 'skills', 'not-a-skill'), { recursive: true }); // SKILL.md yok: sayılmaz
const opts = { home: HOME, claudeDirs: [claude], codexDirs: [codex], projects: [{ id: 'p1', name: 'App', folders: [proj] }] };

test('frontmatter: quoted, folded and missing', () => {
  assert.deepEqual(parseFrontmatter('---\nname: "a b"\ndescription: >\n  one\n  two\n---\nx'), { name: 'a b', description: 'one two' });
  assert.deepEqual(parseFrontmatter('# no front'), {});
  assert.equal(stripFrontmatter('---\nname: a\n---\n# A\n'), '# A\n');
});

test('lists every source; same skill in both tools is one row with both tools', () => {
  const items = listSkills(opts);
  const by = Object.fromEntries(items.map((i) => [i.qname, i]));
  assert.deepEqual(Object.keys(by).sort(), ['anthropic-skills:pdf', 'design:ux-copy', 'etl-fix', 'imagegen', 'insights-usage', 'release-notes']);
  assert.deepEqual(by['insights-usage'].tools, ['claude', 'openai']);
  assert.deepEqual(by['insights-usage'].copies.map((c) => c.invoke), ['/insights-usage', '$insights-usage']);
  assert.equal(by['design:ux-copy'].copies[0].invoke, '/design:ux-copy');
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

test('copy goes to the other tool (project skill stays in the project), refuses to overwrite, Undo removes it', () => {
  const items = listSkills(opts);
  const rn = items.find((i) => i.name === 'release-notes');
  const homes = { home: HOME, claudeHome: claude, codexHome: codex };
  assert.equal(copyTarget(rn, 'claude', homes), path.join(claude, 'skills', 'release-notes'));
  assert.equal(copyTarget(rn, 'openai', homes), null); // zaten orada
  assert.equal(copyTarget(items.find((i) => i.name === 'etl-fix'), 'openai', homes), path.join(proj, '.agents', 'skills', 'etl-fix'));
  const pc = copySkill(items.find((i) => i.name === 'etl-fix'), 'openai', homes);
  removeCopy(pc.to);
  assert.equal(fs.existsSync(path.join(proj, '.agents')), false); // kopya için açılan boş klasörler de gider
  const r = copySkill(rn, 'claude', homes);
  assert.ok(fs.existsSync(path.join(r.to, 'SKILL.md')));
  assert.throws(() => copySkill(rn, 'claude', homes), /already exists/);
  assert.equal(listSkills(opts).find((i) => i.name === 'release-notes').tools.length, 2);
  removeCopy(r.to);
  assert.equal(fs.existsSync(r.to), false);
  assert.throws(() => removeCopy(path.join(claude, 'skills', 'insights-usage')), /Only a copy/); // elle oluşturulanı silmez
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
  assert.equal(u.claude['design:ux-copy'].n, 1); // aynı klasör iki kez verilse de bir kez sayılır
  assert.equal(u.claude['insights-usage'].n, 1);
  assert.equal(u.openai['release-notes'].n, 1);
});

test.after(() => fs.rmSync(HOME, { recursive: true, force: true }));
