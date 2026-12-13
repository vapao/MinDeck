import { Switch } from '../components/Switch'
import { useModal } from '../components/useOverlay'
import { Loading } from '../components/Loading'
import { useLayoutEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Pencil, Play, Plus, Trash2, X } from 'lucide-react'
import { scheduleRunStatus, describeSchedule, availableProviders, getEffortOptions, modelOptions, permissionModeOptions, type PermissionMode, type ProviderId, type Schedule, type ScheduleConfig, type ScheduleKind } from '@mindeck/shared'
import { api } from '../api'
import { formatModel, providerName } from '../format'
import { navigate, useSearchParams } from '../router'
import { dialog } from '../components/Dialog'
import { NavigationTitle } from '../components/MobileNavigation'
import { useSessions } from '../session/useSessions'
import { useInbox } from '../session/useInbox'
import { Select } from '../components/Select'
import modal from '../components/Dialog.module.css'
import form from '../components/NewSessionDialog.module.css'
import styles from './Manage.module.css'
import own from './SchedulesPage.module.css'

const kindOptions: { value: ScheduleKind; label: string }[] = [
  { value: 'once', label: 'Once' },
  { value: 'daily', label: 'Every day' },
  { value: 'weekdays', label: 'Weekdays (Mon–Fri)' },
  { value: 'interval_days', label: 'Every N days' },
  { value: 'interval_hours', label: 'Every N hours' },
]

const formatDateTime = (iso: string) => new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', weekday: 'short', hour: '2-digit', minute: '2-digit' })

// Automations：定时任务（到点在指定项目新建会话并发出 prompt；错过 1 小时内的执行会在 Hub 启动后补跑一次，更早的只记错过）、各任务最近的运行记录、Agent 预约的唤醒
export function SchedulesPage() {
  const queryClient = useQueryClient()
  const schedules = useQuery({ queryKey: ['schedules'], queryFn: api.listSchedules, refetchInterval: 30_000 })
  const issue = useSearchParams().get('issue')
  const target = useRef<HTMLDivElement>(null)
  // 只消费本次导航的定位请求，轮询不改变焦点或滚动位置。
  useLayoutEffect(() => {
    if (!issue || schedules.isPending) return
    target.current?.focus({ preventScroll: true })
    target.current?.scrollIntoView({ block: 'center' })
    navigate('/schedules', { replace: true })
  }, [issue, schedules.isPending])
  const workspaces = useQuery({ queryKey: ['workspaces'], queryFn: api.listWorkspaces })
  const invalidate = () => queryClient.invalidateQueries({ queryKey: ['schedules'] })
  const remove = useMutation({ mutationFn: api.deleteSchedule, onSuccess: invalidate })
  const toggle = useMutation({ mutationFn: (s: Schedule) => api.updateSchedule(s.id, { ...config(s), enabled: !s.enabled }), onSuccess: invalidate })
  const run = useMutation({
    mutationFn: api.runSchedule,
    onSuccess: ({ sessionId }) => {
      invalidate()
      queryClient.invalidateQueries({ queryKey: ['sessions'] })
      navigate(`/s/${sessionId}`)
    },
  })
  const [editing, setEditing] = useState<Schedule | 'new' | null>(null)
  const sessions = useSessions()
  const inbox = useInbox()
  const wakeups = useQuery({ queryKey: ['wakeups'], queryFn: api.listWakeups, refetchInterval: 30_000 })
  const cancelWakeup = useMutation({ mutationFn: api.cancelWakeup, onSuccess: () => queryClient.invalidateQueries({ queryKey: ['wakeups'] }) })
  const alias = (id: string) => workspaces.data?.find((w) => w.id === id)?.alias ?? 'Removed project'
  const openItems = (sessionId: string) => [...(inbox.data?.requests ?? []), ...(inbox.data?.reports ?? [])].filter((item) => item.sessionId === sessionId).length
  // sessions 按 updatedAt 倒序，运行记录要按执行先后
  const runsOf = (id: string) => (sessions.data ?? []).filter((x) => x.scheduleId === id).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 6)

  const onRemove = async (s: Schedule) => {
    if (await dialog.confirm({ title: `Delete "${s.name}"?`, message: 'Sessions it already created are not affected.', ok: 'Delete', danger: true })) remove.mutate(s.id)
  }
  const error = schedules.error ?? remove.error ?? toggle.error ?? run.error ?? cancelWakeup.error

  return (
    <div className={own.page}>
      <header className={own.top}>
        <h1 className={own.title}><NavigationTitle>Automations</NavigationTitle></h1>
        <button type="button" className={own.newTask} onClick={() => setEditing('new')}>
          <Plus size={14} />
          New task
        </button>
      </header>
      <div className={own.scroll}>
        <div className={own.column}>
          {error && <div className={styles.error}>{error.message}</div>}
          <div className={own.sectionHead}>
            <h2>Scheduled tasks</h2>
            <span>Each run starts a new session; runs stay out of the sidebar unless they need you.</span>
          </div>
          {schedules.isPending && <Loading label="Loading scheduled tasks…" />}
          {schedules.isSuccess && schedules.data.length === 0 && <div className={own.none}>No scheduled tasks yet</div>}
          {schedules.data?.map((s) => {
            const runs = runsOf(s.id)
            const missed = s.lastError?.startsWith('Missed the run at ')
            return (
              <div key={s.id} className={own.task} data-disabled={s.enabled ? undefined : ''}
                ref={s.lastError && issue === s.id ? target : null} tabIndex={s.lastError ? -1 : undefined}
                role="group" aria-label={s.name} aria-describedby={s.lastError ? `start-error-${s.id}` : undefined}>
                <div className={own.taskHead}>
                  <span className={own.name} title={s.name}>{s.name}</span>
                  <Switch checked={s.enabled} onChange={() => toggle.mutate(s)} disabled={toggle.isPending}
                    aria-label={s.name + ' enabled'} title={s.enabled ? 'Turn off' : 'Turn on'} />
                  <span className={own.taskActions}>
                    <button type="button" className={styles.rowButton} onClick={() => run.mutate(s.id)} disabled={run.isPending} aria-label="Run now" title="Run now (does not change the next run)">
                      <Play size={14} />
                    </button>
                    <button type="button" className={styles.rowButton} onClick={() => setEditing(s)} aria-label="Edit" title="Edit">
                      <Pencil size={14} />
                    </button>
                    <button type="button" className={styles.rowButton} data-danger onClick={() => onRemove(s)} disabled={remove.isPending} aria-label="Delete" title="Delete">
                      <Trash2 size={14} />
                    </button>
                  </span>
                </div>
                <div className={own.meta}>
                  <span>{alias(s.workspaceId)}</span>
                  <code>{s.provider}{s.model ? ` · ${formatModel(s.provider, s.model)}` : ''}</code>
                  <span>{describeSchedule(s)}</span>
                  <span>{s.permissionMode}</span>
                  {s.allowChildSessions && <span>Child sessions auto-approved</span>}
                </div>
                <div className={own.meta}>
                  <code>{s.enabled && s.nextRunAt ? `Next ${formatDateTime(s.nextRunAt)}` : 'Off'}</code>
                  {!s.lastError && s.lastRunAt && <code>Last {formatDateTime(s.lastRunAt)}</code>}
                </div>
                {s.lastError && <div id={`start-error-${s.id}`} className={`${styles.error} ${own.startError}`}>
                  {missed ? s.lastError.replace('Missed the run at ', 'Last scheduled start missed at ') : 'Last start failed'}
                  {s.lastRunAt && <code> · {missed && 'Recorded '}{formatDateTime(s.lastRunAt)}</code>}
                  {!missed && ` — ${s.lastError}`}
                </div>}
                <div className={own.runs}>
                  <span className={own.runsLabel}>Recent runs</span>
                  {sessions.isPending && <span role="status" className={own.runsNone}>Loading runs…</span>}
                  {sessions.error && <span className={styles.error}>{sessions.error.message}</span>}
                  {sessions.isSuccess && runs.length === 0 && <span className={own.runsNone}>None yet</span>}
                  {runs.map((x) => {
                    const items = openItems(x.id)
                    const { state, label } = scheduleRunStatus(x, items > 0)
                    return (
                      <button key={x.id} type="button" className={own.run} data-state={state} onClick={() => navigate(`/s/${x.id}`)} title={[x.title, label].filter(Boolean).join(' · ')}>
                        <i />
                        {new Date(x.createdAt).toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit' })}
                        {state === 'error' && ` · ${label}`}
                        {items > 0 && ` · ${items} item${items > 1 ? 's' : ''}`}
                      </button>
                    )
                  })}
                </div>
              </div>
            )
          })}

          <div className={own.sectionHead}>
            <h2>Upcoming wake-ups</h2>
            <span>Set by agents with wake_later; the same session resumes with the note.</span>
          </div>
          {wakeups.error && <div className={styles.error}>{wakeups.error.message}</div>}
          {wakeups.isPending && <Loading label="Loading wake-ups…" />}
          {wakeups.isSuccess && wakeups.data.length === 0 && <div className={own.none}>No pending wake-ups</div>}
          {wakeups.data?.map((w) => {
            const session = sessions.data?.find((x) => x.id === w.sessionId)
            return (
              <div key={w.id} className={own.wakeup}>
                <code className={own.when}>{formatDateTime(w.at)}</code>
                <span className={own.note}>{w.note}</span>
                <button type="button" className={own.wakeSession} onClick={() => navigate(`/s/${w.sessionId}`)}>{session?.title ?? 'Session'}</button>
                <button type="button" className={styles.rowButton} onClick={() => cancelWakeup.mutate(w.id)} disabled={cancelWakeup.isPending} aria-label="Cancel wake-up" title="Cancel">
                  <X size={14} />
                </button>
              </div>
            )
          })}
        </div>
      </div>
      {editing && <ScheduleDialog schedule={editing === 'new' ? undefined : editing} onClose={() => setEditing(null)} />}
    </div>
  )
}

const config = ({ name, provider, workspaceId, model, effort, permissionMode, prompt, kind, time, interval, anchorDate, enabled }: Schedule): ScheduleConfig =>
  ({ name, provider, workspaceId, model, effort, permissionMode, prompt, kind, time, interval, anchorDate, enabled })

function localMinute(d: Date) {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function ScheduleDialog({ schedule, onClose }: { schedule?: Schedule; onClose: () => void }) {
  const el = useModal(onClose)
  const workspaces = useQuery({ queryKey: ['workspaces'], queryFn: api.listWorkspaces })
  const settings = useQuery({ queryKey: ['settings'], queryFn: api.getSettings })
  const [input, setDraft] = useState<Omit<ScheduleConfig, 'model' | 'effort'> & { model?: string; effort?: string }>(() => schedule ? { ...config(schedule), allowChildSessions: schedule.allowChildSessions } : {
    name: '', provider: 'claude', workspaceId: '', permissionMode: 'approval', prompt: '', kind: 'weekdays', time: '09:00', enabled: true, allowChildSessions: false,
  })
  // 新建时模型 / 思考等级跟设置走，和新建会话一样；保存的是具体值
  const available = availableProviders(settings.data)
  const draft = !schedule && available.length && !available.includes(input.provider) ? { ...input, provider: available[0] } : input
  const defaults = settings.data?.[draft.provider]
  const model = draft.model ?? defaults?.model ?? ''
  const effort = draft.effort ?? defaults?.effort ?? ''
  const workspaceId = (workspaces.data?.some((w) => w.id === draft.workspaceId) ? draft.workspaceId : workspaces.data?.[0]?.id) ?? ''
  const queryClient = useQueryClient()
  const save = useMutation({
    mutationFn: (body: ScheduleConfig) => (schedule ? api.updateSchedule(schedule.id, body) : api.createSchedule(body)),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['schedules'] })
      onClose()
    },
  })
  const set = (patch: Partial<typeof draft>) => setDraft((d) => ({ ...d, ...patch }))

  const days = draft.kind === 'interval_days'
  const hours = draft.kind === 'interval_hours'
  const intervalMax = days ? 365 : 168
  const validInterval = !(days || hours) || (Number.isInteger(draft.interval) && draft.interval! >= 1 && draft.interval! <= intervalMax && (!days || !!draft.anchorDate))
  function changeKind(kind: ScheduleKind) {
    if (kind === draft.kind) return
    const now = new Date()
    const today = localMinute(now)
    now.setDate(now.getDate() + 1)
    const clock = draft.time.length === 5 ? draft.time : '09:00'
    set({
      kind, time: kind === 'once' ? localMinute(now).slice(0, 10) + 'T09:00' : kind === 'interval_hours' ? today : clock,
      interval: kind === 'interval_days' ? 2 : kind === 'interval_hours' ? 4 : undefined,
      anchorDate: kind === 'interval_days' ? today.slice(0, 10) : undefined,
    })
  }

  return (
    <dialog data-form-sheet ref={el} className={`${modal.dialog} ${own.dialog}`} onClick={(e) => e.target === el.current && onClose()}>
      <div className={`${modal.box} ${own.dialogBox}`}>
        <div className={modal.head}>
          <div className={modal.title}>{schedule ? 'Edit scheduled task' : 'New scheduled task'}</div>
          <button type="button" className={modal.close} onClick={onClose} aria-label="Close">
            <X size={16} />
          </button>
        </div>
        <div data-sheet-body className={`${form.body} ${own.dialogBody}`}>
          <label className={form.field}>
            <span>Name</span>
            <input className={styles.input} value={draft.name} placeholder="Daily report" onChange={(e) => set({ name: e.target.value })} />
          </label>
          <div className={own.timing}>
            <div className={form.field}>
              <span>Repeat</span>
              <Select ariaLabel="Repeat" value={draft.kind} options={kindOptions} onChange={(v) => changeKind(v as ScheduleKind)} />
            </div>
            {(days || hours) && <label className={form.field}>
              <span>{days ? 'Days between runs' : 'Hours between runs'}</span>
              <input className={styles.input} type="number" min={1} max={intervalMax} step={1} value={draft.interval ?? ''} onChange={(e) => set({ interval: e.target.value === '' ? undefined : e.target.valueAsNumber })} />
            </label>}
            {days && <label className={form.field}>
              <span>Start date</span>
              <input className={styles.input} type="date" value={draft.anchorDate ?? ''} onChange={(e) => set({ anchorDate: e.target.value })} />
            </label>}
            <label className={`${form.field} ${hours ? own.fullRow : ''}`}>
              <span>{hours ? 'Start date and time' : draft.kind === 'once' ? 'Date and time' : 'Time'}</span>
              <input className={styles.input} type={draft.kind === 'once' || hours ? 'datetime-local' : 'time'} value={draft.time} onChange={(e) => set({ time: e.target.value })} />
            </label>
          </div>
          <div className={form.field}>
            <span>Project</span>
            <Select ariaLabel="Project" searchable value={workspaceId} onChange={(v) => set({ workspaceId: v })} disabled={!workspaces.data} placeholder="No projects yet" options={(workspaces.data ?? []).map((w) => ({ value: w.id, label: w.alias, hint: w.path }))} />
          </div>
          <div className={form.field}>
            <span>Agent</span>
            <Select ariaLabel="Agent" value={draft.provider} onChange={(v) => set({ provider: v as ProviderId, model: undefined, effort: undefined })} options={available.map((p) => ({ value: p, label: providerName[p] }))} />
          </div>
          <div className={form.pair}>
            <div className={form.field}>
              <span>Model</span>
              <Select ariaLabel="Model" value={model} onChange={(v) => set({ model: v, ...(!getEffortOptions(draft.provider, v).some((o) => o.value === effort) ? { effort: '' } : {}) })} options={[{ value: '', label: 'Default' }, ...modelOptions[draft.provider]]} />
            </div>
            {draft.provider !== 'deepseek' && <div className={form.field}>
              <span>Effort</span>
              <Select ariaLabel="Effort" value={effort} onChange={(v) => set({ effort: v })} options={[{ value: '', label: 'Default' }, ...getEffortOptions(draft.provider, model)]} />
            </div>}
          </div>
          <div className={form.field}>
            <span>Permission mode</span>
            <Select ariaLabel="Permission mode" value={draft.permissionMode} onChange={(v) => set({ permissionMode: v as PermissionMode })} options={[...permissionModeOptions]} />
            {draft.permissionMode === 'approval' && <div className={own.hint}>Runs unattended: it waits for you at the first approval.</div>}
            {draft.permissionMode === 'bypass' && <div className={form.error}>Runs any command without approval, with nobody watching. Use at your own risk.</div>}
          </div>
          <label className={own.childSessions}>
            <Switch checked={!!draft.allowChildSessions} onChange={allowChildSessions => set({ allowChildSessions })} />
            Auto-approve child sessions for future runs
          </label>
          <label className={form.field}>
            <span>Prompt</span>
            <textarea className={`${styles.input} ${own.prompt}`} value={draft.prompt} rows={5} onChange={(e) => set({ prompt: e.target.value })} />
          </label>
          {save.error && <div className={form.error}>{save.error.message}</div>}
        </div>
        <div className={modal.actions}>
          <button type="button" className={modal.secondary} onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className={modal.primary}
            disabled={!available.includes(draft.provider) || !workspaceId || !draft.name.trim() || !draft.prompt.trim() || !draft.time || !validInterval || save.isPending}
            onClick={async () => {
              if (
                draft.permissionMode === 'bypass' && schedule?.permissionMode !== 'bypass' &&
                !(await dialog.confirm({
                  title: 'Schedule a task that bypasses approval?',
                  message: 'Every run will skip approval entirely and run any command without confirmation, while nobody is watching. Use at your own risk.',
                  ok: 'Save anyway',
                  danger: true,
                }))
              )
                return
              if (draft.allowChildSessions && !schedule?.allowChildSessions && !(await dialog.confirm({
                title: 'Auto-approve child sessions for this task?',
                message: 'Each future run can start MinDeck sessions without asking and receive unlimited automatic result callbacks. Child sessions use the permission mode in Settings and need approval to start sessions of their own.',
                ok: 'Auto-approve',
              }))) return
              save.mutate({ ...draft, workspaceId, model, effort, name: draft.name.trim(),
                allowChildSessions: draft.allowChildSessions === schedule?.allowChildSessions ? undefined : draft.allowChildSessions,
              })
            }}
          >
            {schedule ? 'Save' : 'Create'}
          </button>
        </div>
      </div>
    </dialog>
  )
}
