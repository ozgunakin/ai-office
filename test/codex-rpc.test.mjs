import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { CodexRpc } from '../server/runners/codex-rpc.js';
function setup() {
  const child = new EventEmitter();
  child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.kill = () => child.emit('exit', 0);
  const sent = [], requests = [], notifications = [], errors = [];
  child.stdin.on('data', b => sent.push(JSON.parse(b.toString())));
  const rpc = new CodexRpc('fake', {}, { onRequest:r=>requests.push(r), onNotification:(m,p)=>notifications.push([m,p]), onClose:e=>errors.push(e) }, () => child);
  return { rpc, child, sent, requests, notifications, errors };
}
test('stdio separates response ids from approval requests and handles split lines', async () => {
  const s = setup(); const pending = s.rpc.request('initialize', {});
  s.child.stdout.write('{"id":1,"result":'); s.child.stdout.write('{"ok":true}}\n');
  assert.deepEqual(await pending, { ok:true });
  s.child.stdout.write('{"id":1,"method":"item/commandExecution/requestApproval","params":{"command":"test"}}\n');
  assert.equal(s.requests.length, 1); assert.equal(s.sent.length, 1);
  s.rpc.respond(1, { decision:'decline' }); assert.deepEqual(s.sent.at(-1), {id:1,result:{decision:'decline'}});
  s.rpc.dispose();
});
test('connection loss rejects pending calls and never retries a command', async () => {
  const s = setup(); const pending = s.rpc.request('turn/start', {});
  s.child.emit('exit', 1);
  await assert.rejects(pending, /connection closed/);
  await assert.rejects(s.rpc.request('turn/start', {}), /connection is closed/);
  assert.equal(s.sent.length, 1); assert.equal(s.errors.length, 1); assert.equal(s.rpc.pending.size, 0);
});
