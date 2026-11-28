// Cihaz bağlama: kod bir kez ve süresi içinde kullanılır, cihaz anahtarı saklanmaz, kaldırılınca geçersiz; bu Mac anahtarsız girer
import test from 'node:test';
import net from 'node:net';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aio-devices-'));
process.env.AI_OFFICE_HOME = root;
const { db } = await import('../server/db.js');
const { completePairing, deviceFor, deviceName, devicesRepo, localSignInGuard, normalizeCode, pairingState, samePeerUser, startPairing, PAIR_TTL } = await import('../server/devices.js');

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

test('codes are short enough to type, and typing is forgiving', () => {
  const { code } = startPairing({ by: 'mac' });
  assert.match(code, /^[A-HJ-NP-Z2-9]{8}$/, '8 characters without 0/O or 1/I');
  const typed = `${code.slice(0, 4).toLowerCase()} - ${code.slice(4)}`;
  assert.equal(normalizeCode(typed), code);
  assert.equal(pairingState(typed).status, 'waiting');
  const r = completePairing(typed, IPHONE);
  assert.ok(r?.token);
  assert.equal(devicesRepo.list().find((d) => d.id === r.id).added_by, 'mac');
  assert.equal(normalizeCode(undefined), '');
  devicesRepo.remove(r.id);
});

test('a connected device can connect another one, and the new one shows who added it', () => {
  const { code } = startPairing({ by: 'iPhone · Safari' });
  const r = completePairing(code, 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0 Safari/537.36');
  const d = devicesRepo.list().find((x) => x.id === r.id);
  assert.equal(d.name, 'Windows · Chrome');
  assert.equal(d.added_by, 'iPhone · Safari');
  devicesRepo.remove(r.id);
});

test('an iPad that says it is a Mac is named iPad when it has a touch screen', () => {
  const ua = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
  assert.equal(deviceName(ua, { touch: true }), 'iPad · Safari');
  assert.equal(deviceName(ua), 'Mac · Safari');
  assert.equal(deviceName('Mozilla/5.0 (Linux; Android 14; SM-X710) AppleWebKit/537.36 Chrome/130.0 Safari/537.36'), 'Android tablet · Chrome');
});

test('sign-in without a key only for AI Office\'s own page on this Mac', () => {
  const ok = { local: true, host: 'localhost:4320', origin: 'http://localhost:4320', contentType: 'application/json', headers: {} };
  assert.equal(localSignInGuard(ok), null);
  assert.equal(localSignInGuard({ ...ok, host: 'zgns-macbook-pro:4320', origin: 'http://zgns-macbook-pro:4320' }), null);
  assert.equal(localSignInGuard({ ...ok, local: false })[0], 403, 'another device on the tailnet');
  assert.equal(localSignInGuard({ ...ok, origin: 'https://evil.example' })[0], 403, 'another website');
  assert.equal(localSignInGuard({ ...ok, origin: undefined })[0], 403, 'not a browser page');
  assert.equal(localSignInGuard({ ...ok, headers: { 'x-forwarded-for': '1.2.3.4' } })[0], 403, 'a local tunnel');
  assert.equal(localSignInGuard({ ...ok, headers: { 'tailscale-user-login': 'a@b.c' } })[0], 403, 'Tailscale Serve');
  assert.equal(localSignInGuard({ ...ok, contentType: 'text/plain' })[0], 415);
});

test('the peer check accepts a program of this macOS user and nothing unknown', { skip: process.platform !== 'darwin' }, async () => {
  assert.equal(await samePeerUser('127.0.0.1', 1), false, 'no such connection');
  assert.equal(await samePeerUser('', 0), false);
  const server = net.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const seen = new Promise((r) => server.once('connection', r));
  const child = spawn(process.execPath, ['-e', `require('net').connect(${server.address().port}, '127.0.0.1'); setTimeout(() => {}, 10000)`]);
  try {
    const sock = await seen;
    assert.equal(await samePeerUser(sock.remoteAddress, sock.remotePort), true);
    sock.destroy();
  } finally { child.kill(); server.close(); }
});
