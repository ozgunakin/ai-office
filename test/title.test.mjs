import test from 'node:test';
import assert from 'node:assert/strict';
import { titleFrom } from '../server/text.js';

test('short message stays as is, first letter capitalized', () => {
  assert.equal(titleFrom('naber'), 'Naber');
  assert.equal(titleFrom('Gemini integration'), 'Gemini integration');
});

test('first sentence only, trailing punctuation dropped', () => {
  assert.equal(titleFrom('Home görünümü bozuluyor. Modeller eklendikçe kartlar taşıyor, çöz.'), 'Home görünümü bozuluyor');
  assert.equal(titleFrom('Bu repoda çalışabilir misin?'), 'Bu repoda çalışabilir misin');
});

test('long text is cut at a word boundary with an ellipsis', () => {
  const t = titleFrom('new sessionda isterse kullanıcı başlık ekleyebilsin opsiyonel, başlık vermesse de biz kısa bişey yaratalım');
  assert.ok(t.length <= 48, t);
  assert.ok(t.endsWith('…'), t);
  assert.equal(t, 'New sessionda isterse kullanıcı başlık…');
});

test('greetings and polite openers are dropped', () => {
  assert.equal(titleFrom('Merhaba, lütfen lambda loglarını kontrol et'), 'Lambda loglarını kontrol et');
  assert.equal(titleFrom('hi! can you fix the login bug'), 'Fix the login bug');
  assert.equal(titleFrom('selam'), 'Selam');
});

test('only the first line, markdown and code fences ignored', () => {
  assert.equal(titleFrom('```js\nconst x = 1\n```\nfix this'), 'Fix this');
  assert.equal(titleFrom('## Deploy plan\nstep one'), 'Deploy plan');
  assert.equal(titleFrom('\n\n  app.js hatası\nayrıntı'), 'App.js hatası');
});

test('dotted names do not end the sentence; lowercase i stays', () => {
  assert.equal(titleFrom('server/index.js içinde hata var'), 'Server/index.js içinde hata var');
  assert.equal(titleFrom('iyileştir bunu'), 'iyileştir bunu');
});
