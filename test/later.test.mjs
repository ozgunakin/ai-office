import test from 'node:test';
import assert from 'node:assert/strict';
import { parseLater, addLater, removeLater, hasRule, ruleCurrent, addRule, removeRule } from '../server/later.js';

// Later: the list is the "## Later" section of the project's notes file; adds/removes touch only that section, not other lines
const notes = '# Proj\n\nSome notes.\n\n## Later\n\n- Google sign-in for Gemini\n- [ ] Try Kimi tools with a real model\n\n## Decisions\n\n- keep it simple\n';

test('reads only the Later section', () => {
  assert.deepEqual(parseLater(notes), ['Google sign-in for Gemini', 'Try Kimi tools with a real model']);
  assert.deepEqual(parseLater('# x\n- not later\n'), []);
  assert.deepEqual(parseLater('### later\n* one\n'), ['one']);
});

test('adds to the section, or opens one at the end', () => {
  const a = addLater(notes, 'Days view');
  assert.deepEqual(parseLater(a), ['Google sign-in for Gemini', 'Try Kimi tools with a real model', 'Days view']);
  assert.ok(a.includes('## Decisions\n\n- keep it simple'));
  const b = addLater('# Proj\n\nText.\n', '  two   spaces ');
  assert.equal(b, '# Proj\n\nText.\n\n## Later\n\n- two spaces\n');
  assert.equal(addLater('', 'first'), '## Later\n\n- first\n');
  assert.deepEqual(parseLater(addLater('## Later\n\n## Next\n', 'x')), ['x']);
});

test('removes one item and leaves the rest', () => {
  const r = removeLater(notes, 'Try Kimi tools with a real model');
  assert.deepEqual(parseLater(r), ['Google sign-in for Gemini']);
  assert.ok(r.includes('- keep it simple'));
  assert.equal(removeLater(notes, 'keep it simple'), null); // a line in another section is not removed
  assert.equal(removeLater('# x\n', 'a'), null);
});

test('rule block goes in once and comes out cleanly', () => {
  const g = '# My rules\n\n- Reply in Turkish.\n';
  const on = addRule(g);
  assert.ok(hasRule(on));
  assert.equal(addRule(on), on);
  assert.equal(removeRule(on), g);
  assert.equal(removeRule(addRule('')), '');
  assert.equal(removeRule(g), g);
  // block with old text: replaced by the current one instead of Turn on, rest of the file unchanged
  const old = `${g}\n<!-- ai-office:later -->\nold text\n<!-- /ai-office:later -->\n`;
  assert.ok(hasRule(old) && !ruleCurrent(old));
  const up = addRule(old);
  assert.ok(ruleCurrent(up) && !up.includes('old text') && up.startsWith('# My rules'));
});

