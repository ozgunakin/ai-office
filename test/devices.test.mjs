// Telefonu QR ile bağlama: kod bir kez ve süresi içinde kullanılır, cihaz anahtarı saklanmaz, kaldırılınca geçersiz
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aio-devices-'));
process.env.AI_OFFICE_HOME = root;
const { db } = await import('../server/db.js');
const { completePairing, deviceFor, deviceName, devicesRepo, pairingState, startPairing, PAIR_TTL } = await import('../server/devices.js');

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';

test('a code pairs one device once, and the key works until the device is removed', () => {
  const { code } = startPairing();
  assert.equal(pairingState(code).status, 'waiting');
  const r = completePairing(code, IPHONE);
  assert.ok(r?.token);
  assert.equal(completePairing(code, IPHONE), null, 'a code works only once');
  const st = pairingState(code);
  assert.equal(st.status, 'paired');
  assert.equal(st.device.name, 'iPhone · Safari');

  assert.equal(deviceFor(r.token), r.id);
  assert.equal(deviceFor('nope'), null);
  assert.equal(deviceFor(''), null);
  const row = db.prepare('SELECT * FROM devices WHERE id = ?').get(r.id);
  assert.ok(!JSON.stringify(row).includes(r.token), 'only a hash of the key is stored');

  assert.equal(devicesRepo.list().length, 1);
  assert.ok(devicesRepo.remove(r.id));
  assert.equal(deviceFor(r.token), null);
});

test('an expired or unknown code does not pair', (t) => {
  const { code } = startPairing();
  const real = Date.now;
  t.after(() => { Date.now = real; });
  Date.now = () => real() + PAIR_TTL + 1000;
  assert.equal(pairingState(code).status, 'expired');
  assert.equal(completePairing(code, IPHONE), null);
  assert.equal(completePairing('made-up', IPHONE), null);
  assert.equal(completePairing(undefined, IPHONE), null);
});

test('device names come from the browser', () => {
  assert.equal(deviceName(IPHONE), 'iPhone · Safari');
  assert.equal(deviceName('Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/130.0 Mobile Safari/537.36'), 'Android · Chrome');
  assert.equal(deviceName('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15'), 'Mac · Safari');
  assert.equal(deviceName(''), 'Device');
});
