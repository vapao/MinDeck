import { randomUUID } from 'node:crypto';
import { scheduleKinds, type Schedule, type ScheduleConfig, type ScheduleInput } from '@mindeck/shared';
import { scheduleConfig, type Store } from './store/db';
import { HubError, type createHub } from './hub';

type Hub = ReturnType<typeof createHub>;
type ScheduleTiming = Pick<ScheduleConfig, 'kind' | 'time' | 'interval' | 'anchorDate'>;

// 停机（重启、断电）错过的执行：1 小时内的启动后补跑一次，更早的只记一条错过，不逐次补跑
const catchUpMs = 60 * 60 * 1000;
const tickMs = 30 * 1000;

const pad = (n: number) => String(n).padStart(2, '0');
const localDate = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const localTime = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;

// 用 UTC 午夜表示日历日序号，再用本地日期与时刻构造到期点。
function calendarDay(date: string): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new HubError(400, 'Anchor date must be YYYY-MM-DD');
  const stamp = Date.parse(date + 'T00:00:00Z');
  if (!Number.isFinite(stamp) || new Date(stamp).toISOString().slice(0, 10) !== date) throw new HubError(400, 'Invalid anchor date');
  return stamp;
}

function nextInterval(config: ScheduleTiming, after: Date): Date {
  const { kind, interval, time } = config;
  const days = kind === 'interval_days';
  const max = days ? 365 : 168;
  if (interval === undefined || !Number.isInteger(interval) || interval < 1 || interval > max) throw new HubError(400, `Interval must be an integer from 1 to ${max}`);
  if (!days) {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(time)) throw new HubError(400, 'Start time must be YYYY-MM-DDTHH:mm');
    const anchor = new Date(time);
    if (`${localDate(anchor)}T${localTime(anchor)}` !== time) throw new HubError(400, 'Invalid local start time');
    const period = interval * 3_600_000;
    const steps = Math.max(0, Math.floor((after.getTime() - anchor.getTime()) / period) + 1);
    return new Date(anchor.getTime() + steps * period);
  }
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new HubError(400, 'Time must be HH:mm');
  const anchorDay = calendarDay(config.anchorDate ?? '');
  const today = Date.UTC(after.getFullYear(), after.getMonth(), after.getDate());
  const period = interval * 86_400_000;
  const day = anchorDay + Math.max(0, Math.floor((today - anchorDay) / period)) * period;
  const at = (day: number) => new Date(new Date(day).toISOString().slice(0, 10) + 'T' + time);
  const candidate = at(day);
  return candidate > after ? candidate : at(day + period);
}

/** 严格晚于 after 的下一次执行时间，按本机时区；once 不看 after，直接返回它的时间 */
export function nextRun(config: ScheduleTiming, after: Date): Date {
  const { kind, time } = config;
  if (kind === 'interval_days' || kind === 'interval_hours') return nextInterval(config, after);
  if (kind === 'once') {
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(time);
    if (!m) throw new HubError(400, 'Time must be YYYY-MM-DDTHH:mm');
    return new Date(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!);
  }
  const m = /^(\d{2}):(\d{2})$/.exec(time);
  if (!m || +m[1]! > 23 || +m[2]! > 59) throw new HubError(400, 'Time must be HH:mm');
  const at = new Date(after.getFullYear(), after.getMonth(), after.getDate(), +m[1]!, +m[2]!);
  while (at <= after || (kind === 'weekdays' && (at.getDay() === 0 || at.getDay() === 6))) at.setDate(at.getDate() + 1);
  return at;
}

export function createScheduler(store: Store, hub: Hub, now = () => new Date()) {
  function prepare(input: ScheduleInput, current?: Schedule) {
    const t = now();
    if (!input.name.trim() || !input.prompt.trim()) throw new HubError(400, 'Name and prompt are required');
    if (!scheduleKinds.includes(input.kind)) throw new HubError(400, `Unknown schedule kind ${input.kind}`);
    if (!store.getWorkspace(input.workspaceId)) throw new HubError(400, 'Project not found');
    hub.resolveSessionConfig(input.provider, input);
    const previous = input.kind === current?.kind ? current : undefined;
    const time = input.kind === 'interval_hours' ? input.time ?? previous?.time ?? `${localDate(t)}T${localTime(t)}` : input.time;
    if (time === undefined) throw new HubError(400, 'Time is required');
    const config = scheduleConfig({
      ...input, time,
      anchorDate: input.anchorDate ?? previous?.anchorDate ?? localDate(t),
      allowChildSessions: input.allowChildSessions ?? current?.allowChildSessions,
    });
    const at = nextRun(config, t);
    if (config.enabled && at <= t) throw new HubError(400, 'This time has already passed');
    return { config, nextRunAt: config.enabled ? at.toISOString() : null };
  }

  function get(id: string): Schedule {
    const schedule = store.getSchedule(id);
    if (!schedule) throw new HubError(404, 'Scheduled task not found');
    return schedule;
  }

  function execute(s: Schedule): string {
    const workspace = store.getWorkspace(s.workspaceId);
    if (!workspace) throw new HubError(400, 'Project was removed');
    const session = hub.createSession(s.provider, workspace.path, { model: s.model, effort: s.effort, permissionMode: s.permissionMode, scheduleId: s.id });
    // 标题带运行日期，便于区分同一个定时任务的多次运行
    store.setSessionTitle(session.id, `${s.name} · ${localDate(now())}`);
    try {
      if (s.allowChildSessions) hub.setSpawnGranted(session.id, true);
      hub.sendMessage(session.id, s.prompt, []);
    } catch (error) {
      if (hub.lastSeq(session.id) === 0) hub.deleteSession(session.id);
      throw error;
    }
    return session.id;
  }

  function run(s: Schedule) {
    const at = now().toISOString();
    try {
      store.recordScheduleRun(s.id, at, execute(s), null);
    } catch (error) {
      store.recordScheduleRun(s.id, at, null, (error as Error).message);
    }
  }

  function tick() {
    const t = now();
    hub.fireDueWakeups(t);
    for (const s of store.listSchedules()) {
      if (!s.enabled || !s.nextRunAt || new Date(s.nextRunAt) > t) continue;
      // 下一次从现在算而不是从这次的到期时间算：停机多天回来不会连跑多次
      const next = s.kind === 'once' ? null : nextRun(s, t).toISOString();
      if (!store.claimScheduleRun(s.id, s.nextRunAt, next, s.kind !== 'once')) continue;
      if (t.getTime() - new Date(s.nextRunAt).getTime() > catchUpMs) {
        const due = new Date(s.nextRunAt);
        store.recordScheduleRun(s.id, t.toISOString(), null, `Missed the run at ${localDate(due)} ${localTime(due)}: MinDeck was not running`);
      } else run(s);
    }
  }

  return {
    list: () => store.listSchedules(),
    validate: (input: ScheduleInput, current?: Schedule) => prepare(input, current).config,
    create(input: ScheduleInput): Schedule {
      const { config, nextRunAt } = prepare(input);
      const schedule = { ...config, id: randomUUID(), nextRunAt, lastRunAt: null, lastSessionId: null, lastError: null, createdAt: now().toISOString() };
      store.createSchedule(schedule);
      return get(schedule.id);
    },
    update(id: string, input: ScheduleInput): Schedule {
      const { config, nextRunAt } = prepare(input, get(id));
      store.updateSchedule(id, config, nextRunAt);
      return get(id);
    },
    remove(id: string) {
      if (!store.deleteSchedule(id)) throw new HubError(404, 'Scheduled task not found');
    },
    /** 手动执行一次：不动下次执行时间，失败直接报给调用方 */
    runNow(id: string): string {
      const s = get(id);
      const sessionId = execute(s);
      store.recordScheduleRun(id, now().toISOString(), sessionId, null);
      return sessionId;
    },
    tick,
    start() {
      tick();
      const timer = setInterval(tick, tickMs);
      return () => clearInterval(timer);
    },
  };
}
