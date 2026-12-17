// Message queue: the next one goes when the turn ends; error/limit/Stop pauses; resuming continues; "send now" cuts the turn
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aio-queue-'));
process.env.AI_OFFICE_HOME = root;
const { accountsRepo, sessionsRepo } = await import('../server/db.js');
const { LiveSession, live } = await import('../server/live.js');
const Q = await import('../server/queue.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tick = () => sleep(20);

// Fake session: send writes the user message and becomes "running"; the test ends the turn by hand
class FakeLive extends LiveSession {
  constructor(s) { super(s, { id: 'x' }); this.sent = []; this.interrupted = 0; }
  send(text) { this.sent.push(text); return this.userMessage(text); }
  pendingPermissions() { return []; }
  async interrupt() { this.interrupted++; setTimeout(() => this.setStatus('idle'), 30); }
}
const sent = [];
const app = { get() {}, post() {}, patch() {}, delete() {} };
Q.queueRoutes(app, {
  wrap: (f) => f, fail: (st, m) => Object.assign(new Error(m), { status: st }), takeUploads: () => [],
  send: async (id, text) => { sent.push([id, text]); return live.get(id).send(text); },
});

accountsRepo.insert({ id: 'x', provider: 'claude', auth: 'subscription', label: 'Test' });
function session() {
  const s = sessionsRepo.insert({ id: crypto.randomUUID(), provider: 'claude', account_id: 'x', mode: 'chat', title: 't' });
  return new FakeLive(s);
}

test('queued messages go one by one when each turn ends', async () => {
  const l = session();
  l.send('first');
  Q.enqueue(l.id, 'second');
  Q.enqueue(l.id, 'third');
  await tick();
  assert.deepEqual(l.sent, ['first'], 'nothing goes while the agent works');
  assert.deepEqual(Q.queueInfo(l.id), { queued: 2, queue_paused: null });
  l.setStatus('waiting'); await tick();
  assert.deepEqual(l.sent, ['first'], 'nothing goes while waiting for approval');
  l.setStatus('running'); l.setStatus('idle'); await tick();
  assert.deepEqual(l.sent, ['first', 'second']);
  assert.equal(l.status, 'running');
  l.setStatus('idle'); await tick();
  assert.deepEqual(l.sent, ['first', 'second', 'third']);
  l.setStatus('idle'); await tick();
  assert.equal(Q.queueInfo(l.id).queued, 0);
  l.close();
});

test('an error, a limit or Stop pauses the queue; resume sends the next', async () => {
  const l = session();
  l.send('go');
  Q.enqueue(l.id, 'after error');
  l.setStatus('error'); await tick();
  assert.equal(Q.queueInfo(l.id).queue_paused, 'error');
  assert.deepEqual(l.sent, ['go']);
  Q.resumeQueue(l.id); await tick();
  assert.deepEqual(l.sent, ['go', 'after error']);
  assert.equal(Q.queueInfo(l.id).queue_paused, null, 'an empty queue is not paused');

  Q.enqueue(l.id, 'after stop');
  Q.queueStopped(l.id);
  l.setStatus('idle'); await tick();
  assert.deepEqual(l.sent, ['go', 'after error'], 'Stop keeps the next one from going');
  assert.equal(Q.queueInfo(l.id).queue_paused, 'stopped');
  l.close();
});

test('adding while the session is idle sends right away; a paused queue waits', async () => {
  const l = session();
  Q.enqueue(l.id, 'now');
  await tick();
  assert.deepEqual(l.sent, ['now']);
  l.setStatus('error');
  Q.enqueue(l.id, 'later'); // added to an empty queue after an error: the session is not idle (error) but not paused either
  await tick();
  assert.deepEqual(l.sent, ['now', 'later'], 'error with an empty queue does not pause it');
  l.close();
});

test('send now stops the turn and sends; the rest goes after it', async () => {
  const l = session();
  l.send('long task');
  Q.enqueue(l.id, 'queued one');
  await Q.sendNow(l.id, 'urgent');
  assert.equal(l.interrupted, 1);
  assert.deepEqual(l.sent, ['long task', 'urgent'], 'the interrupt did not release the queue first');
  l.setStatus('idle'); await tick();
  assert.deepEqual(l.sent, ['long task', 'urgent', 'queued one']);
  l.close();
});

test('order, edit, remove and restore', () => {
  const s = sessionsRepo.insert({ id: crypto.randomUUID(), provider: 'claude', account_id: 'x', mode: 'chat', title: 't' });
  Q.queueRepo.pause(s.id, 'restart'); // must not be sent
  const a = Q.queueRepo.add(s.id, 'a'), b = Q.queueRepo.add(s.id, 'b'), c = Q.queueRepo.add(s.id, 'c');
  Q.queueRepo.reorder(s.id, [c.id, a.id]);
  assert.deepEqual(Q.queueRepo.list(s.id).map((r) => r.text), ['c', 'a', 'b']);
  Q.queueRepo.setText(b.id, 'b2');
  const removed = Q.queueRepo.get(a.id);
  Q.queueRepo.remove(a.id);
  assert.deepEqual(Q.queueRepo.list(s.id).map((r) => r.text), ['c', 'b2']);
  Q.queueRepo.restore(removed);
  assert.deepEqual(Q.queueRepo.list(s.id).map((r) => r.text), ['c', 'a', 'b2'], 'restored in its place');
  assert.throws(() => Q.enqueue(s.id, '   '), /Empty/);
});

test('a session moved to a new version does not send its queue', async () => {
  const l = session();
  l.send('x');
  Q.enqueue(l.id, 'stay');
  sessionsRepo.update(l.id, { moved_to: 'other' });
  l.setStatus('idle'); await tick();
  assert.deepEqual(l.sent, ['x']);
  assert.equal(Q.queueInfo(l.id).queue_paused, 'moved');
  l.close();
});
