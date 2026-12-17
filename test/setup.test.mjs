import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { detectSetup, findBin, searchDirs, setupPrompt, SETUP } from '../server/setup.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'aio-setup-'));
// On Windows a program is found by extension (.cmd), on Mac by execute permission
const EXT = process.platform === 'win32' ? '.cmd' : '';
const exe = (dir, name) => { fs.mkdirSync(dir, { recursive: true }); const p = path.join(dir, name + EXT); fs.writeFileSync(p, '#!/bin/sh\n'); fs.chmodSync(p, 0o755); return p; };

test('every provider has ways to connect and install commands', () => {
  for (const [k, p] of Object.entries(SETUP)) {
    assert.ok(p.ways.length, k);
    for (const w of p.ways) { assert.ok(['subscription', 'api'].includes(w.auth), k); assert.match(w.where, /^https:\/\//); }
    assert.ok(p.install.length, k);
  }
});

test('search dirs include PATH, ~/.local/bin and every nvm node, newest first', () => {
  const home = tmp();
  fs.mkdirSync(path.join(home, '.nvm/versions/node/v20.1.0/bin'), { recursive: true });
  fs.mkdirSync(path.join(home, '.nvm/versions/node/v22.3.0/bin'), { recursive: true });
  const dirs = searchDirs({ PATH: ['/usr/bin', '/bin'].join(path.delimiter) }, home);
  assert.equal(dirs[0], '/usr/bin');
  assert.ok(dirs.includes(path.join(home, '.local/bin')));
  if (process.platform !== 'win32') assert.ok(dirs.indexOf(path.join(home, '.nvm/versions/node/v22.3.0/bin')) < dirs.indexOf(path.join(home, '.nvm/versions/node/v20.1.0/bin')));
});

test('finds only executable files', () => {
  const d = tmp();
  exe(d, 'gemini');
  fs.writeFileSync(path.join(d, 'kimi'), 'not executable');
  fs.mkdirSync(path.join(d, 'codex'));
  assert.equal(findBin('gemini', [d]), path.join(d, 'gemini' + EXT));
  assert.equal(findBin('kimi', [d]), null);
  assert.equal(findBin('codex', [d]), null);
});

test('detects Terminal programs from PATH and nvm', () => {
  const home = tmp(), bin = path.join(home, 'bin');
  exe(bin, 'codex'); exe(bin, 'npm');
  exe(path.join(home, '.nvm/versions/node/v22.3.0/bin'), 'gemini');
  const r = detectSetup({ env: { PATH: bin }, home });
  assert.equal(r.providers.openai.terminal, path.join(bin, 'codex' + EXT));
  if (process.platform !== 'win32') assert.equal(r.providers.gemini.terminal, path.join(home, '.nvm/versions/node/v22.3.0/bin/gemini')); // this nvm layout is on Mac/Linux
  assert.equal(r.tools.npm, path.join(bin, 'npm' + EXT));
  assert.equal(r.providers.openai.builtIn, true);
  assert.ok(!r.providers.claude.builtIn);
});

test('setup prompt names the facts and keeps keys out of the chat', () => {
  const home = tmp();
  const info = detectSetup({ env: { PATH: '' }, home });
  info.providers.gemini.terminal = null; info.tools = { npm: '~/.nvm/x/npm', brew: null };
  const t = setupPrompt('gemini', info);
  assert.match(t, /set up Gemini/);
  assert.match(t, /already includes the Gemini program/);
  assert.match(t, /`gemini` in Terminal: not found/);
  assert.match(t, /aistudio\.google\.com\/apikey/);
  assert.match(t, /npm install -g @google\/gemini-cli/);
  assert.match(t, /Never ask me to paste an API key/);
  assert.match(t, /Do not use sudo/);
  assert.match(t, /Ask before running anything/);
  assert.match(setupPrompt('claude', info), /needs the `claude` program/);
});
