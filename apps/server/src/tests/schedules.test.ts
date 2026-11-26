import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ScheduleConfig } from '@mindeck/shared';
import { openStore } from '../store/db';
import { createScheduler, nextRun } from '../schedules';

// 规则：下一次执行严格晚于当前时间；工作日跳过周六周日
test('nextRun is strictly later and weekdays skip the weekend', () => {
  const fri = new Date(2026, 10, 6, 9, 0); // 2026-11-06 周五 09:00
  assert.deepEqual(nextRun({ kind: 'daily', time: '09:00' }, fri), new Date(2026, 10, 7, 9, 0));
  assert.deepEqual(nextRun({ kind: 'daily', time: '09:01' }, fri), new Date(2026, 10, 6, 9, 1));
  assert.deepEqual(nextRun({ kind: 'weekdays', time: '09:00' }, fri), new Date(2026, 10, 9, 9, 0));
  assert.deepEqual(nextRun({ kind: 'weekdays', time: '08:00' }, new Date(2026, 10, 7, 12, 0)), new Date(2026, 10, 9, 8, 0));
});

function setup(start: Date) {
  const store = openStore(':memory:');
  store.createWorkspace({ id: 'w', path: '/tmp/w', alias: 'w', createdAt: start.toISOString() });
  const runs: string[] = [];
  let seq = 0;
  const hub = {
    resolveSessionConfig: () => ({}),
    createSession: () => ({ id: `s${++seq}` }),
    sendMessage: (id: string) => void runs.push(id),
    lastSeq: () => 1,
    deleteSession: () => {},
    fireDueWakeups: () => {},
  };
  let t = start;
  const scheduler = createScheduler(store, hub as never, () => t);
  return { store, runs, scheduler, at: (d: Date) => { t = d; } };
}

const config = (kind: ScheduleConfig['kind'], time: string): ScheduleConfig => ({ name: 'n', provider: 'claude', workspaceId: 'w', model: '', effort: '', permissionMode: 'approval', prompt: 'p', kind, time, enabled: true });

// 规则：一次到期只执行一次；一次性任务执行后停用
test('a due run executes once and a one-off task disables itself', () => {
  const { runs, scheduler, at } = setup(new Date(2026, 10, 2, 8, 0));
  const s = scheduler.create(config('once', '2026-11-02T09:00'));
  at(new Date(2026, 10, 2, 9, 0, 10));
  scheduler.tick();
  scheduler.tick();
  assert.equal(runs.length, 1);
  assert.equal(scheduler.list()[0]!.enabled, false);
  assert.equal(scheduler.list()[0]!.nextRunAt, null);
  assert.equal(scheduler.list()[0]!.id, s.id);
});

// 规则：停机错过多次也不逐次补跑；超过 1 小时的只记错过，不执行
test('missed runs are not backfilled, and runs over an hour late are skipped', () => {
  const { runs, scheduler, at } = setup(new Date(2026, 10, 2, 8, 0));
  scheduler.create(config('daily', '09:00'));
  at(new Date(2026, 10, 5, 9, 30)); // 停机三天，09:30 回来
  scheduler.tick();
  assert.equal(runs.length, 0);
  assert.match(scheduler.list()[0]!.lastError!, /Missed/);
  assert.equal(scheduler.list()[0]!.nextRunAt, new Date(2026, 10, 6, 9, 0).toISOString());

  at(new Date(2026, 10, 6, 9, 40)); // 晚 40 分钟：补跑一次
  scheduler.tick();
  scheduler.tick();
  assert.equal(runs.length, 1);
  assert.equal(scheduler.list()[0]!.lastError, null);
});

test('day intervals keep their calendar phase across month ends and leap day', () => {
  const timing = { kind: 'interval_days', time: '09:00', interval: 2, anchorDate: '2024-01-31' } as const;
  const cases = [
    ['2024-01-20T12:00', '2024-01-31T09:00'],
    ['2024-01-31T09:00', '2024-02-02T09:00'],
    ['2024-02-29T08:59', '2024-03-01T09:00'],
    ['2024-03-01T08:59', '2024-03-01T09:00'],
  ];
  for (const [from, expected] of cases) assert.deepEqual(nextRun(timing, new Date(from)), new Date(expected));
  assert.deepEqual(nextRun({ ...timing, anchorDate: '2024-02-27' }, new Date('2024-02-28T09:00')), new Date('2024-02-29T09:00'));
});

test('calendar days keep wall time and hour intervals keep elapsed time across DST', (t) => {
  const zone = process.env.TZ;
  t.after(() => { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone; });
  process.env.TZ = 'America/New_York';
  for (const [start, expectedDay, expectedHour] of [
    ['2024-03-09', '2024-03-10T09:00', '2024-03-10T10:00'],
    ['2024-11-02', '2024-11-03T09:00', '2024-11-03T08:00'],
  ]) {
    const time = start + 'T09:00';
    assert.deepEqual(nextRun({ kind: 'interval_days', time: '09:00', interval: 1, anchorDate: start }, new Date(time)), new Date(expectedDay));
    assert.deepEqual(nextRun({ kind: 'interval_hours', interval: 24, time }, new Date(time)), new Date(expectedHour));
  }
});

test('default anchors persist through edits, toggles and Run now; switching back removes interval data', () => {
  const { scheduler, at } = setup(new Date('2026-01-31T10:17:34'));
  const days = scheduler.create({ ...config('interval_days', '09:00'), interval: 2 });
  assert.equal(days.anchorDate, '2026-01-31');
  assert.equal(days.nextRunAt, new Date('2026-02-02T09:00').toISOString());
  const hours = scheduler.create({ ...config('interval_hours', ''), time: undefined, interval: 4 });
  assert.equal(hours.time, '2026-01-31T10:17');
  assert.equal(hours.nextRunAt, new Date('2026-01-31T14:17').toISOString());
  at(new Date('2026-02-03T12:07'));
  for (const task of [days, hours]) {
    const update = { ...task, name: 'edited', prompt: 'updated', anchorDate: undefined, time: task.kind === 'interval_hours' ? undefined : task.time };
    assert.equal(scheduler.update(task.id, { ...update, enabled: false }).nextRunAt, null);
    const active = scheduler.update(task.id, update);
    assert.equal(active.anchorDate, task.anchorDate);
    assert.equal(active.time, task.time);
    scheduler.runNow(task.id);
    const saved = scheduler.list().find((s) => s.id === task.id)!;
    assert.equal(saved.anchorDate, active.anchorDate);
    assert.equal(saved.time, active.time);
    assert.equal(saved.nextRunAt, active.nextRunAt);
    const daily = scheduler.update(task.id, { ...saved, kind: 'daily', time: '09:00' });
    assert.ok(!('anchorDate' in daily) && !('interval' in daily));
  }
});

test('intervals skip multi-day downtime and claim a run exactly one hour late only once', () => {
  for (const [task, future, due, following] of [
    [{ ...config('interval_days', '09:00'), interval: 2, anchorDate: '2026-01-31' }, '2026-02-06T09:00', '2026-02-06T10:00', '2026-02-08T09:00'],
    [{ ...config('interval_hours', '2026-01-31T09:15'), interval: 4 }, '2026-02-05T13:15', '2026-02-05T14:15', '2026-02-05T17:15'],
  ] as const) {
    const { scheduler, runs, at } = setup(new Date('2026-01-01T10:00'));
    const created = scheduler.create(task);
    assert.equal(created.nextRunAt, new Date(task.kind === 'interval_hours' ? task.time : '2026-01-31T09:00').toISOString());
    at(new Date('2026-02-05T12:07'));
    scheduler.tick();
    assert.equal(runs.length, 0);
    assert.match(scheduler.list()[0]!.lastError!, /Missed/);
    assert.equal(scheduler.list()[0]!.nextRunAt, new Date(future).toISOString());
    at(new Date(due));
    scheduler.tick();
    scheduler.tick();
    assert.equal(runs.length, 1);
    assert.equal(scheduler.list()[0]!.nextRunAt, new Date(following).toISOString());
  }
});
