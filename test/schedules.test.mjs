// Scheduled tasks: next run (daily, weekdays, weekly, hourly, cron; DST), missed run rule, postponing at the limit,
// task → session (fake createSession), read mark with "Only if it needs me"
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.TZ = 'Europe/Berlin'; // a time zone with daylight saving time (Turkey no longer has it)
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aio-schedules-'));
process.env.AI_OFFICE_HOME = root;
const { db, accountsRepo, sessionsRepo } = await import('../server/db.js');
const S = await import('../server/schedules.js');
const { nextRun, parseCron, cleanSpec, describeWhen, limitHold, permissionFor, createSchedule, updateSchedule, restoreSchedule, schedulesRepo, tick, runSchedule, settle } = S;

const at = (y, mo, d, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi).getTime();
const fmt = (t) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${d.toTimeString().slice(0, 5)}`; };

test('every day, weekdays and weekly', () => {
  // 2026-11-20 Friday
  assert.equal(fmt(nextRun({ kind: 'daily', time: '08:30' }, at(2026, 11, 20, 8, 0))), '2026-11-20 08:30');
  assert.equal(fmt(nextRun({ kind: 'daily', time: '08:30' }, at(2026, 11, 20, 8, 30))), '2026-11-21 08:30', 'strictly after');
  assert.equal(fmt(nextRun({ kind: 'weekdays', time: '08:30' }, at(2026, 11, 20, 9, 0))), '2026-11-23 08:30', 'Friday after → Monday');
  assert.equal(fmt(nextRun({ kind: 'weekly', time: '17:00', days: [5] }, at(2026, 11, 20, 18, 0))), '2026-11-27 17:00');
  assert.equal(fmt(nextRun({ kind: 'weekly', time: '09:00', days: [1, 3] }, at(2026, 11, 23, 10, 0))), '2026-11-25 09:00');
});

test('every N hours from a start time', () => {
  const spec = { kind: 'hours', time: '08:00', every: 6 };
  assert.equal(fmt(nextRun(spec, at(2026, 11, 20, 9, 0))), '2026-11-20 14:00');
  assert.equal(fmt(nextRun(spec, at(2026, 11, 20, 7, 0))), '2026-11-20 08:00', 'before the start time: runs at it');
  assert.equal(fmt(nextRun(spec, at(2026, 11, 20, 21, 0))), '2026-11-21 02:00');
  assert.equal(fmt(nextRun({ kind: 'hours', time: '00:15', every: 1 }, at(2026, 11, 20, 10, 15))), '2026-11-20 11:15');
});

test('cron with lists, ranges, steps and names', () => {
  assert.equal(fmt(nextRun({ kind: 'cron', cron: '0 9 * * 1-5' }, at(2026, 11, 21, 12))), '2026-11-23 09:00');
  assert.equal(fmt(nextRun({ kind: 'cron', cron: '*/15 9-10 * * *' }, at(2026, 11, 20, 9, 50))), '2026-11-20 10:00');
  assert.equal(fmt(nextRun({ kind: 'cron', cron: '*/15 9-10 * * *' }, at(2026, 11, 20, 10, 45))), '2026-11-21 09:00');
  assert.equal(fmt(nextRun({ kind: 'cron', cron: '30 8 1,15 * *' }, at(2026, 11, 2))), '2026-11-15 08:30');
  assert.equal(fmt(nextRun({ kind: 'cron', cron: '0 0 * jan sun' }, at(2026, 11, 20))), '2027-01-03 00:00');
  // Both day of month and weekday restricted: either one matches (the 13th or a Friday)
  assert.equal(fmt(nextRun({ kind: 'cron', cron: '0 12 13 * 5' }, at(2026, 11, 21))), '2026-11-27 12:00');
  assert.equal(fmt(nextRun({ kind: 'cron', cron: '0 6 * * 7' }, at(2026, 11, 20))), '2026-11-22 06:00', '7 is Sunday too');
  assert.equal(fmt(nextRun({ kind: 'cron', cron: '0 0 29 2 *' }, at(2026, 3, 1))), '2028-02-29 00:00');
  for (const badCron of ['', '0 9 * *', '60 * * * *', '0 25 * * *', '*/0 * * * *', '5-1 * * * *', 'x * * * *']) assert.throws(() => parseCron(badCron), badCron);
});

test('daylight saving time: once a day, local time', () => {
  // Berlin: 29 March 2026 02:00 → 03:00 (forward), 25 October 2026 03:00 → 02:00 (back)
  const spring = nextRun({ kind: 'daily', time: '02:30' }, at(2026, 3, 29, 0, 0));
  assert.equal(new Date(spring).getDate(), 29, 'the missing hour still runs that day');
  assert.equal(fmt(nextRun({ kind: 'daily', time: '02:30' }, spring)), '2026-03-30 02:30', 'and only once');
  assert.equal(fmt(nextRun({ kind: 'daily', time: '08:30' }, at(2026, 3, 28, 9))), '2026-03-29 08:30', 'wall clock time kept across the change');
  const fall = nextRun({ kind: 'daily', time: '02:30' }, at(2026, 10, 25, 0, 0));
  assert.equal(fmt(fall), '2026-10-25 02:30');
  assert.equal(fmt(nextRun({ kind: 'daily', time: '02:30' }, fall)), '2026-10-26 02:30', 'the repeated hour runs once');
  assert.equal(fmt(nextRun({ kind: 'weekdays', time: '09:00' }, at(2026, 10, 23, 10))), '2026-10-26 09:00');
});

test('spec cleaning and text', () => {
  assert.deepEqual(cleanSpec({ kind: 'weekly', time: '9:05', days: [5, '1', 9, 1] }), { kind: 'weekly', time: '09:05', days: [1, 5] });
  assert.throws(() => cleanSpec({ kind: 'weekly', time: '09:00', days: [] }), /day/);
  assert.throws(() => cleanSpec({ kind: 'daily', time: '25:00' }), /time/);
  assert.throws(() => cleanSpec({ kind: 'hours', time: '08:00', every: 0 }), /hours/);
  assert.throws(() => cleanSpec({ kind: 'nope' }));
  assert.equal(describeWhen(cleanSpec({ kind: 'weekdays', time: '08:30' })), 'Weekdays 08:30');
  assert.equal(describeWhen(cleanSpec({ kind: 'weekly', time: '09:00', days: [1] })), 'Mondays 09:00');
  assert.equal(describeWhen(cleanSpec({ kind: 'hours', time: '08:00', every: 6 })), 'Every 6 hours from 08:00');
});

test('permissions map to each provider', () => {
  assert.equal(permissionFor('claude', 'readonly'), 'plan');
  assert.equal(permissionFor('openai', 'readonly'), 'read-only');
  assert.equal(permissionFor('openai', 'edit'), 'workspace-write');
  assert.equal(permissionFor('gemini', 'ask'), 'default');
  assert.equal(permissionFor('kimi', 'edit'), 'auto');
  assert.equal(permissionFor('claude', 'anything'), 'plan', 'unknown → read-only');
});

test('usage limit holds the run', () => {
  const t = Date.now();
  const sub = (limits) => ({ provider: 'claude', auth: 'subscription', meta: { limits } });
  assert.equal(limitHold({ provider: 'claude', auth: 'api', meta: {} }, t), null, 'API keys have no limit');
  assert.equal(limitHold(sub({ five_hour: { utilization: 0.5, resetsAt: (t + 3600e3) / 1000 } }), t), null);
  const h = limitHold(sub({ five_hour: { utilization: 0.93, resetsAt: (t + 3600e3) / 1000 } }), t);
  assert.match(h.reason, /5-hour limit at 93%/);
  assert.ok(h.until > t + 3600e3, 'until the window resets');
  assert.equal(limitHold(sub({ five_hour: { utilization: 0.99, resetsAt: (t - 1000) / 1000 } }), t), null, 'window already reset');
  assert.match(limitHold(sub({ seven_day: { status: 'rejected', at: t } }), t).reason, /weekly limit reached/);
  assert.equal(limitHold(sub({ seven_day: { status: 'rejected', at: t - 6 * 3600e3 } }), t), null, 'old reading without reset time');
  // Codex: the limit is read from its own log
  const codex = limitHold({ provider: 'openai', auth: 'subscription', meta: {} }, t, () => ({ five_hour: { utilization: 0.95, resetsAt: Math.round((t + 600e3) / 1000) } }));
  assert.match(codex.reason, /ChatGPT 5-hour limit at 95%/);
});

// ---------- Task → session ----------
accountsRepo.insert({ id: 'acc-claude', provider: 'claude', auth: 'subscription', label: 'Claude', meta: {} });
const runs = [];
let seq = 0;
const deps = {
  createSession: async (body, extra) => {
    if (body.cwd === '/missing') throw new Error('Folder not found: /missing');
    const id = `sess-${++seq}`;
    sessionsRepo.insert({ id, provider: 'claude', account_id: body.account_id, mode: body.mode, cwd: body.cwd, title: body.title, status: 'running', permission: body.permission, project_id: body.project_id, model: body.model });
    if (extra?.schedule_id) sessionsRepo.update(id, { schedule_id: extra.schedule_id }, { touch: false });
    runs.push({ id, body, extra });
    return { id, seq: 1 };
  },
};
const base = { name: 'Pipelines sabah özeti', prompt: 'List failed runs since yesterday. Do not fix anything.', account_id: 'acc-claude', mode: 'agent', cwd: '/tmp', spec: { kind: 'weekdays', time: '08:30' } };

test('create, edit, delete and restore', () => {
  const t = at(2026, 11, 20, 7);
  const s = createSchedule(base, t);
  assert.equal(fmt(s.next_run_at), '2026-11-20 08:30');
  assert.equal(s.perm, 'readonly', 'read-only by default');
  assert.equal(s.notify, 'needs');
  assert.throws(() => createSchedule({ ...base, name: ' ' }), /name/);
  assert.throws(() => createSchedule({ ...base, cwd: '' }), /folder/);
  assert.equal(createSchedule({ ...base, mode: 'chat', cwd: '' }, t).cwd, null, 'chat needs no folder');
  const off = updateSchedule(s.id, { enabled: false }, t);
  assert.equal(off.next_run_at, null);
  const on = updateSchedule(s.id, { enabled: true, spec: { kind: 'daily', time: '06:00' } }, t);
  assert.equal(fmt(on.next_run_at), '2026-11-21 06:00');
  const gone = schedulesRepo.remove(s.id);
  assert.equal(schedulesRepo.get(s.id), null);
  assert.equal(restoreSchedule(gone, t).id, s.id);
  assert.equal(restoreSchedule(gone, t), null, 'not twice');
  db.exec('DELETE FROM schedules');
});

test('a due task opens a normal session linked to it, with the mapped permission', async () => {
  const s = createSchedule(base, at(2026, 11, 20, 7));
  const out = await tick(deps, at(2026, 11, 20, 8, 30, 10));
  assert.equal(out.length, 1);
  const r = runs.at(-1);
  assert.equal(r.extra.schedule_id, s.id);
  assert.equal(r.body.permission, 'plan');
  assert.equal(r.body.text, base.prompt);
  assert.match(r.body.title, /^Pipelines sabah özeti · 20 Nov/);
  assert.equal(sessionsRepo.get(r.id).schedule_id, s.id);
  const after = schedulesRepo.get(s.id);
  assert.equal(after.last_session_id, r.id);
  assert.equal(after.last_status, 'running');
  assert.equal(fmt(after.next_run_at), '2026-11-23 08:30');
  assert.equal((await tick(deps, at(2026, 11, 20, 8, 31))).length, 0, 'does not run twice');
  db.exec('DELETE FROM schedules');
});

test('missed runs: run once when the Mac wakes, or skip', async () => {
  const runOnce = createSchedule({ ...base, spec: { kind: 'daily', time: '08:30' } }, at(2026, 11, 17, 7));
  const skip = createSchedule({ ...base, name: 'Skip me', missed: 'skip', spec: { kind: 'daily', time: '08:30' } }, at(2026, 11, 17, 7));
  const before = runs.length;
  // Mac was asleep for three days: 17, 18, 19, 20 November 08:30 were missed
  const out = await tick(deps, at(2026, 11, 20, 12));
  assert.equal(runs.length - before, 1, 'only one catch-up run');
  assert.equal(out.find((x) => x.id === runOnce.id).ran, true);
  assert.match(schedulesRepo.get(runOnce.id).last_note, /Ran late/);
  const sk = schedulesRepo.get(skip.id);
  assert.equal(sk.last_status, 'skipped');
  assert.match(sk.last_note, /Missed/);
  assert.equal(fmt(sk.next_run_at), '2026-11-21 08:30');
  assert.equal(fmt(schedulesRepo.get(runOnce.id).next_run_at), '2026-11-21 08:30');
  db.exec('DELETE FROM schedules');
});

test('usage limit postpones the run and retries after the reset', async () => {
  const t = at(2026, 11, 20, 8, 31);
  accountsRepo.update('acc-claude', { meta: { limits: { five_hour: { utilization: 0.95, resetsAt: (t + 3600e3) / 1000, at: t } } } });
  const s = createSchedule(base, at(2026, 11, 20, 7));
  const before = runs.length;
  await tick(deps, t);
  let row = schedulesRepo.get(s.id);
  assert.equal(runs.length, before, 'not run');
  assert.match(row.hold_reason, /5-hour limit at 95%, waiting until it resets/);
  assert.ok(row.hold_until > t);
  await tick(deps, t + 600e3);
  assert.equal(runs.length, before, 'still waiting');
  // Window reset (reading stale): runs right away, not counted as "late"
  await tick(deps, row.hold_until + 1000);
  row = schedulesRepo.get(s.id);
  assert.equal(runs.length, before + 1);
  assert.equal(row.hold_reason, null);
  assert.equal(row.last_status, 'running');
  assert.equal(fmt(row.next_run_at), '2026-11-23 08:30');
  accountsRepo.update('acc-claude', { meta: { limits: {} } });
  db.exec('DELETE FROM schedules');
});

test('a failing start is recorded and does not repeat; Run now does not move the next time', async () => {
  const s = createSchedule({ ...base, cwd: '/missing' }, at(2026, 11, 20, 7));
  await tick(deps, at(2026, 11, 20, 8, 30, 5));
  const row = schedulesRepo.get(s.id);
  assert.equal(row.last_status, 'error');
  assert.match(row.last_note, /Folder not found/);
  assert.equal(fmt(row.next_run_at), '2026-11-23 08:30');
  await assert.rejects(runSchedule(s.id, deps, { manual: true }), /Folder not found/);
  updateSchedule(s.id, { cwd: '/tmp' });
  const next = schedulesRepo.get(s.id).next_run_at;
  const r = await runSchedule(s.id, deps, { manual: true });
  assert.ok(r.id);
  assert.equal(schedulesRepo.get(s.id).next_run_at, next);
  assert.equal(schedulesRepo.get(s.id).last_note, 'Run by hand');
  db.exec('DELETE FROM schedules');
});

test('"Only if it needs me": a finished run counts as read; "Always" leaves it unread; errors are marked', async () => {
  const quiet = createSchedule(base, at(2026, 11, 20, 7));
  const loud = createSchedule({ ...base, name: 'Loud', notify: 'always' }, at(2026, 11, 20, 7));
  const r1 = await runSchedule(quiet.id, deps, { manual: true });
  const r2 = await runSchedule(loud.id, deps, { manual: true });
  sessionsRepo.update(r1.id, { status: 'idle', last: 'All good' });
  sessionsRepo.update(r2.id, { status: 'idle', last: 'All good' });
  settle(quiet.id, r1.id); settle(loud.id, r2.id);
  assert.equal(schedulesRepo.get(quiet.id).last_status, 'done');
  assert.equal(sessionsRepo.get(r1.id).seen_at, sessionsRepo.get(r1.id).updated_at);
  assert.equal(sessionsRepo.get(r2.id).seen_at, null);
  const r3 = await runSchedule(quiet.id, deps, { manual: true });
  sessionsRepo.update(r3.id, { status: 'error' });
  settle(quiet.id, r3.id);
  assert.equal(schedulesRepo.get(quiet.id).last_status, 'error');
  assert.equal(sessionsRepo.get(r3.id).seen_at, null, 'errors still show');
});

test('publicSchedule lists the runs from now to the end of the 7th day (Plan → Coming up)', () => {
  const t = new Date(2026, 11, 1, 10, 0).getTime(); // Tuesday 10:00
  const pub = (spec, enabled = 1) => S.publicSchedule({ id: 'x', name: 'n', enabled, spec }, t);
  const daily = pub({ kind: 'daily', time: '09:00' }).week;
  assert.equal(daily.length, 6, 'today 09:00 has passed; the next six days');
  assert.equal(new Date(daily[0]).getDate(), 2);
  const end = new Date(t); end.setHours(0, 0, 0, 0); end.setDate(end.getDate() + 7);
  assert.ok(daily.every((x) => x > t && x < end.getTime()));
  assert.equal(pub({ kind: 'hours', every: 1, time: '00:00' }).week.length, 60, 'capped');
  assert.deepEqual(pub({ kind: 'daily', time: '09:00' }, 0).week, [], 'paused: nothing');
});
