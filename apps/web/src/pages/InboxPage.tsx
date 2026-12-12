import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useMutation, useMutationState, useQuery, useQueryClient } from '@tanstack/react-query'
import { AlarmClock, ArrowUpRight, ChevronLeft, CircleHelp, FileText, Folder, Inbox, Plus, ShieldAlert } from 'lucide-react'
import type { InboxResponse, PendingRequest, Report, Resolution, Session, Todo } from '@mindeck/shared'
import { api, readRetry } from '../api'
import { formatModel } from '../format'
import { goBack, navigate, usePathname } from '../router'
import { useSessions } from '../session/useSessions'
import { useInbox } from '../session/useInbox'
import { useMediaQuery } from '../session/useMediaQuery'
import { useAutoHideScrollbar } from '../session/useAutoHideScrollbar'
import { ApprovalCard } from '../components/ApprovalCard'
import { QuestionCard } from '../components/QuestionCard'
import { AssistantMessage, CopyMessage } from '../components/AssistantMessage'
import { dialog } from '../components/Dialog'
import { Loading } from '../components/Loading'
import { NavigationTitle } from '../components/MobileNavigation'
import { openNewSession } from '../components/NewSessionDialog'
import { localDay, openTodo } from '../components/TodoDialog'
import { formatDay } from './TodosPage'
import { DirPicker } from './WorkspacesPage'
import styles from './InboxPage.module.css'

type Request = PendingRequest & { resolution?: Resolution | null }
type Item =
  | { key: string; type: 'blocking' | 'decide'; createdAt: string; request: Request }
  | { key: string; type: 'report'; createdAt: string; report: Report }
  | { key: string; type: 'todo'; createdAt: string; todo: Todo }
type Filter = 'all' | 'blocking' | 'decide' | 'report' | 'todo' | 'done'

const sections: { type: Item['type']; label: string }[] = [
  { type: 'blocking', label: 'Blocking a running turn' },
  { type: 'decide', label: 'Needs your decision' },
  { type: 'report', label: 'Reports' },
  { type: 'todo', label: 'Reminders' },
]

// 卡着一轮的审批 / 同步提问在前；异步提问（Agent 提交的待决定事项、Codex 非阻塞提问）不卡任何东西。
function toItems(data: InboxResponse | undefined): Item[] {
  if (!data) return []
  return [
    ...data.requests.map((request): Item => ({
      key: `request/${request.id}`,
      type: request.kind === 'question' && request.delivery === 'async' ? 'decide' : 'blocking',
      createdAt: request.createdAt,
      request,
    })),
    ...data.reports.map((report): Item => ({ key: `report/${report.id}`, type: 'report', createdAt: report.createdAt, report })),
    ...data.todos.map((todo): Item => ({ key: `todo/${todo.id}`, type: 'todo', createdAt: `${todo.remindOn}T00:00:00`, todo })),
  ]
}

function ago(iso: string) {
  const minutes = Math.floor((Date.now() - new Date(iso).getTime()) / 60_000)
  if (minutes < 60) return `${Math.max(minutes, 1)}m`
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)}h`
  return new Date(iso).toLocaleDateString('en-GB', minutes < 7 * 24 * 60 ? { weekday: 'short' } : { day: '2-digit', month: '2-digit' })
}

function headline(item: Item): { kind: string; title: string; line: string } {
  if (item.type === 'report') return { kind: 'Report', title: item.report.title, line: item.report.summary }
  if (item.type === 'todo') return { kind: 'Reminder', title: item.todo.title, line: item.todo.note.split('\n')[0] ?? '' }
  const r = item.request
  if (r.kind === 'question') {
    const q = r.questions[0]
    return { kind: item.type === 'decide' ? 'Decide' : 'Answer', title: q?.question ?? 'Question', line: r.details?.trim().split('\n')[0] ?? q?.options.map((o) => o.label).join(' · ') ?? '' }
  }
  const input = r.input as Record<string, unknown>
  const line = typeof input.command === 'string' ? input.command : typeof input.file_path === 'string' ? input.file_path : ''
  return { kind: 'Approve', title: r.title ?? r.toolName, line }
}

// Inbox（首页 /）：所有需要用户处理的事。桌面左列表右详情；手机列表与详情分两页，详情路由 /inbox/:kind/:id
export function InboxPage() {
  const pathname = usePathname()
  const desktop = useMediaQuery('(min-width: 1024px)')
  const routeKey = pathname.match(/^\/inbox\/((?:request|report|todo)\/[^/]+)$/)?.[1]
  const client = useQueryClient()
  const [selection, select] = useState<{ path: string; filter: Filter; key?: string }>(() => ({
    path: pathname, key: routeKey,
    filter: routeKey && toItems(client.getQueryData<InboxResponse>(['inbox', true])).some(item => item.key === routeKey) ? 'done' : 'all',
  }))
  const { filter, key: selectedKey } = selection
  const inbox = useInbox()
  const open = toItems(inbox.data)
  const pending = open.find(item => item.key === selectedKey)
  const pendingActions = useMutationState({
    filters: { mutationKey: ['inboxAction'], status: 'pending' },
    select: mutation => mutation.options.mutationKey![1],
  })
  const submitting = pendingActions.includes(selectedKey)
  const findHandled = !!selectedKey && !pending && !submitting && inbox.isSuccess
  const done = useQuery({ queryKey: ['inbox', true], queryFn: ({ signal }) => api.inbox(true, { signal }), ...readRetry, enabled: filter === 'done' || findHandled })
  const sessions = useSessions()
  const list = useRef<HTMLDivElement>(null)
  useAutoHideScrollbar(list)

  const counts = { blocking: 0, decide: 0, report: 0, todo: 0 }
  for (const item of open) counts[item.type]++
  const handled = toItems(done.data)
  const ordered = filter === 'done'
    ? handled.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    : sections.flatMap(s => filter === 'all' || filter === s.type ? open.filter(item => item.type === s.type) : [])

  // 默认第一条也只选一次。通知可以跨筛选，轮询只能更新当前项，不能代替用户改选。
  if (pathname !== selection.path) {
    const outside = routeKey && !ordered.some(item => item.key === routeKey)
    select({ path: pathname, filter: outside ? 'all' : filter, key: routeKey })
  } else if (desktop && !selectedKey && ordered.length) {
    select({ ...selection, key: ordered[0].key })
  }
  const selected = filter === 'done' || findHandled ? handled.find(item => item.key === selectedKey) : pending
  const current = useRef<typeof selection | null>(null)
  useLayoutEffect(() => {
    current.current = selection
    return () => { current.current = null }
  }, [selection])

  const backToList = (target: Filter) => {
    // 手机返回要等历史栈回退完成，期间仍由当前路径持有详情。
    if (desktop || !routeKey) select({ path: '/', filter: target })
    navigate('/', { replace: true })
  }
  const [feedback, setFeedback] = useState<{ message: string }>()
  const [adding, setAdding] = useState(false)
  // 下一项不继承焦点。连点期间延长保护，按住回车也不能代替下一次明确操作。
  const [guard, setGuard] = useState(0)
  useEffect(() => {
    if (!guard) return
    const unlock = setTimeout(() => setGuard(0), 650)
    return () => clearTimeout(unlock)
  }, [guard])
  const protectActions = {
    onPointerDownCapture: () => { if (guard) setGuard(guard + 1) },
    onKeyDownCapture: (e: React.KeyboardEvent) => { if (e.repeat && e.key === 'Enter') e.preventDefault() },
  }
  useEffect(() => {
    if (!feedback) return
    const hide = setTimeout(() => setFeedback(undefined), 2000)
    return () => clearTimeout(hide)
  }, [feedback])
  const toast = feedback && <div role="status" className={styles.toast}>{feedback.message}</div>
  const next = (message: string) => {
    // 即使切走又切回同一个 URL，旧操作也不能接管这次选择。
    if (current.current !== selection || location.pathname !== pathname) return
    const remaining = new Set(toItems(client.getQueryData<InboxResponse>(['inbox', false])).map(item => item.key))
    const i = ordered.findIndex(item => item.key === selectedKey)
    const neighbors = [...ordered.slice(i + 1), ...ordered.slice(0, i).reverse()]
    const after = neighbors.find(item => remaining.has(item.key))
    setFeedback({ message })
    setGuard(1)
    if (after) navigate(`/inbox/${after.key}`, { replace: true })
    else backToList(filter)
  }
  const sessionOf = (id: string | null) => (id ? sessions.data?.find((s) => s.id === id) : undefined)

  const chips: { filter: Filter; label: string; count?: number }[] = [
    { filter: 'all', label: 'All', count: open.length },
    { filter: 'blocking', label: 'Blocking', count: counts.blocking },
    { filter: 'decide', label: 'Decide', count: counts.decide },
    { filter: 'report', label: 'Reports', count: counts.report },
    { filter: 'todo', label: 'Reminders', count: counts.todo },
    { filter: 'done', label: 'Done' },
  ]
  const filters = (
    <div className={styles.filters}>
      {chips.map((c) => (
        <button key={c.filter} type="button" className={styles.chip} data-on={filter === c.filter || undefined} onClick={() => { if (filter !== c.filter) backToList(c.filter) }}>
          {c.label}
          {c.count !== undefined && <b>{c.count}</b>}
        </button>
      ))}
    </div>
  )

  const query = filter === 'done' ? done : inbox
  const retry = (reload: () => void) => (
    <div className={styles.empty} role="alert">
      <span>Couldn't load {selectedKey ? 'this request' : 'Inbox'}.</span>
      <button type="button" className={styles.ghost} onClick={reload}>Try again</button>
    </div>
  )
  function renderDetail() {
    if (!selectedKey) return null
    if (selected) return <Detail item={selected} session={sessionOf(sessionIdOf(selected))} onHandled={next} busy={submitting || !!guard} />
    if (submitting) return <Loading label="Saving…" />
    const lookup = findHandled ? done : query
    if (lookup.isPending || lookup.isFetching || (findHandled && inbox.isFetching)) return <Loading label="Loading item…" />
    if (lookup.isError) return retry(() => void lookup.refetch())
    return (
      <div className={styles.empty} role="status">
        <span>This request is no longer available.</span>
        <button type="button" className={styles.ghost} onClick={() => backToList('all')}>Back to Inbox</button>
      </div>
    )
  }

  const emptyHome = pathname === '/' && filter === 'all' && !selectedKey && !feedback && !pendingActions.length
    && inbox.isSuccess && inbox.isFetchedAfterMount && !open.length
  const listBody = query.isPending ? <Loading label="Loading inbox…" />
    : query.isError && !ordered.length ? !selectedKey && retry(() => void query.refetch())
    : ordered.length === 0 ? (
    <div className={styles.empty}>
      <Inbox size={24} strokeWidth={1.5} />
      {filter === 'done' ? 'Nothing handled yet' : "You're all caught up."}
      {emptyHome && <AddProjectButton onClick={() => setAdding(true)} />}
    </div>
  ) : (
    (filter === 'done' ? [{ type: null, label: '' }] : sections).map((s) => {
      const group = ordered.filter((item) => s.type === null || item.type === s.type)
      if (!group.length) return null
      return (
        <div key={s.label}>
          {s.label && filter === 'all' && <div className={styles.section}>{s.label}</div>}
          {group.map((item) => <Row key={item.key} item={item} session={sessionOf(sessionIdOf(item))} active={item.key === selected?.key} done={filter === 'done'} />)}
        </div>
      )
    })
  )

  if (!desktop && selectedKey) {
    return (
      <div className={styles.mobileDetail}>
        <header className={styles.mobileTop}>
          <button type="button" className={styles.back} onClick={() => goBack('/')} aria-label="Back">
            <ChevronLeft size={30} />
          </button>
          <span className={styles.mobileTitle}>{selected ? headline(selected).kind : 'Inbox'}</span>
          {selected && sessionIdOf(selected) && <OpenSession id={sessionIdOf(selected)!} />}
        </header>
        <div key={selectedKey} className={styles.mobileBody} {...protectActions}>{renderDetail()}</div>
        {toast}
      </div>
    )
  }

  if (!desktop) {
    return (
      <div className={styles.mobile}>
        <header className={styles.mobileBrand}>
          <NavigationTitle>Inbox</NavigationTitle>
          <button type="button" className={styles.iconButton} onClick={() => openNewSession()} aria-label="New session">
            <Plus size={24} />
          </button>
        </header>
        {filters}
        <div ref={list} className={styles.mobileList}>{listBody}</div>
        {adding && <DirPicker onClose={() => setAdding(false)} />}
        {toast}
      </div>
    )
  }

  return (
    <div className={styles.page}>
      <header className={styles.top}>
        <h1>Inbox</h1>
        {filters}
      </header>
      <div className={styles.split}>
        <div ref={list} className={styles.list}>{listBody}</div>
        <div key={selectedKey} className={styles.detail} {...protectActions}>
          <div className={styles.column}>{renderDetail()}</div>
        </div>
        {adding && <DirPicker onClose={() => setAdding(false)} />}
        {toast}
      </div>
    </div>
  )
}

function AddProjectButton({ onClick }: { onClick: () => void }) {
  const projects = useQuery({ queryKey: ['workspaces'], queryFn: api.listWorkspaces })
  const noProjects = projects.isSuccess && projects.isFetchedAfterMount && projects.data.length === 0
  const todos = useQuery({ queryKey: ['todos', false], queryFn: () => api.listTodos(false), enabled: noProjects })
  if (!noProjects || !todos.isSuccess || !todos.isFetchedAfterMount || todos.data.length) return null
  return <button type="button" className={styles.ghost} onClick={onClick}>Add project</button>
}

const sessionIdOf = (item: Item): string | null =>
  item.type === 'report' ? item.report.sessionId : item.type === 'todo' ? item.todo.sessionId : item.request.sessionId

function Row({ item, session, active, done }: { item: Item; session: Session | undefined; active: boolean; done: boolean }) {
  const { kind, title, line } = headline(item)
  const Icon = { report: FileText, decide: CircleHelp, blocking: ShieldAlert, todo: AlarmClock }[item.type]
  return (
    <button type="button" className={styles.row} data-active={active || undefined} onClick={() => navigate(`/inbox/${item.key}`)}>
      <span className={styles.rowIcon} data-type={item.type}><Icon size={14} /></span>
      <span className={styles.rowBody}>
        <span className={styles.rowMeta}>
          <b>{kind}</b>
          {item.type === 'blocking' && <span className={styles.blocking}>Blocking</span>}
          {session?.title && <span className={styles.rowSource}>{session.title}</span>}
          <span className={styles.ago}>{item.type === 'todo' ? item.todo.remindOn && formatDay(item.todo.remindOn) : ago(item.createdAt)}</span>
        </span>
        <span className={styles.rowTitle} data-unread={!done || undefined}>{title}</span>
        {line && <span className={styles.rowLine}>{line}</span>}
      </span>
    </button>
  )
}

function OpenSession({ id }: { id: string }) {
  return (
    <button type="button" className={styles.openSession} onClick={() => navigate(`/s/${id}`)}>
      Open session
      <ArrowUpRight size={14} />
    </button>
  )
}

function joinParts(parts: (string | null | undefined)[], separator = '\n\n') {
  return parts.filter(part => part?.trim()).join(separator)
}

function copyText(item: Item, cwd: string | undefined, projectName: (cwd: string) => string) {
  if (item.type === 'report') return joinParts([item.report.title, item.report.body])
  if (item.type === 'todo') {
    const { title, note, cwd, remindOn } = item.todo
    return joinParts([title, note, cwd && projectName(cwd), remindOn])
  }

  const r = item.request
  if (r.kind === 'question') {
    if (r.secret) return joinParts([r.secret.name, r.details, r.secret.shared ? 'Shared' : 'Private to this project'])
    const questions = r.questions.map(q => joinParts([
      q.header, q.question, ...q.options.map(o => joinParts([o.label, o.description], ' — ')),
    ], '\n'))
    return joinParts([...questions, r.details])
  }

  const input = r.input as Record<string, unknown>
  const params = typeof input.command === 'string' ? input.command
    : typeof input.file_path === 'string' ? input.file_path : JSON.stringify(r.input, null, 2)
  const context = r.status === 'pending' ? [cwd, r.description ?? r.decisionReason] : []
  return joinParts([r.toolName, r.title, params, ...context])
}

function Detail({ item, session, onHandled, busy }: {
  item: Item; session: Session | undefined; onHandled: (message: string) => void; busy: boolean
}) {
  const client = useQueryClient()
  const desktop = useMediaQuery('(min-width: 1024px)')
  const projectName = useProjectName()
  const sessionId = sessionIdOf(item)
  const mutationKey = ['inboxAction', item.key]
  const [error, setError] = useState<string | null>(null)

  // 先撤掉提交前的轮询和已结算的待办，避免旧数据重新挂载可操作的卡片。
  const removePending = () => {
    void client.cancelQueries({ queryKey: ['inbox'] })
    client.setQueryData<InboxResponse>(['inbox', false], data => data && ({
      requests: data.requests.filter(r => item.key !== `request/${r.id}`),
      reports: data.reports.filter(r => item.key !== `report/${r.id}`),
      todos: data.todos.filter(t => item.key !== `todo/${t.id}`),
    }))
    void client.invalidateQueries({ queryKey: ['inbox'] })
    if (item.type === 'todo') void client.invalidateQueries({ queryKey: ['todos'] })
  }
  const action = useMutation({
    mutationKey, networkMode: 'always', gcTime: 0,
    mutationFn: async ({ send, message }: { send: () => Promise<object>; message: string }) => {
      const result = await send()
      removePending()
      if ('warning' in result && result.warning) {
        void dialog.confirm({
          title: "Secret saved. Agent couldn't resume.", message: 'Send a message in the session to continue.', ok: 'Open session', cancel: 'Close',
        }).then(open => { if (open) navigate(`/s/${sessionId}`) })
        return
      }
      onHandled(message)
    },
    onError: (reason) => {
      const status = 'status' in reason ? reason.status : null
      if (status === 404 || (status === 409 && reason.message === 'Already handled elsewhere')) {
        removePending()
        return
      }
      setError(status === 409 ? 'The session is busy. Try again shortly.' : "Couldn't complete this action. Please try again.")
    },
    onSettled: (): void => action.reset(),
  })
  const submit = (send: () => Promise<object>, message: string) => {
    if (busy || client.isMutating({ mutationKey })) return
    setError(null)
    action.mutate({ send, message })
  }
  const pendingProps = { busy, error }

  const source = (
    <div className={styles.source}>
      {session && <span className={styles.project}><Folder size={13} />{projectName(session.cwd)}</span>}
      <span className={styles.sourceTitle}>{session?.title ?? 'Session'}</span>
      {session && <span className={styles.providerChip}>{session.provider}{session.model ? ` · ${formatModel(session.provider, session.model)}` : ''}</span>}
      {desktop && sessionId && <OpenSession id={sessionId} />}
    </div>
  )

  const copy = <CopyMessage key={item.key} text={copyText(item, session?.cwd, projectName)} className={styles.copy} />

  if (item.type === 'todo') {
    const t = item.todo
    return (
      <>
        {session && source}
        <h2 className={styles.heading}>{t.title}</h2>
        {t.note && <div className={styles.todoNote}>{t.note}</div>}
        <div className={styles.meta}>
          <span>{joinParts([t.cwd && projectName(t.cwd), t.remindOn && `reminder for ${formatDay(t.remindOn)}`], ' · ')}</span>
          {copy}
        </div>
        <div className={styles.actions}>
          <button type="button" className={styles.primary} disabled={busy} onClick={() => submit(() => api.updateTodo(t.id, { done: true }), 'Done')}>Done</button>
          <button type="button" className={styles.compactGhost} disabled={busy} onClick={() => submit(() => api.updateTodo(t.id, { remindOn: localDay(1) }), 'Moved to tomorrow')}>Tomorrow</button>
          <button type="button" className={styles.compactGhost} disabled={busy} onClick={() => submit(() => api.updateTodo(t.id, { remindOn: localDay(7) }), 'Moved to next week')}>Next week</button>
          <button type="button" className={styles.compactGhost} disabled={busy} onClick={() => openTodo({ todo: t })}>Edit…</button>
          {error && <span className={styles.errorText}>{error}</span>}
        </div>
      </>
    )
  }

  if (item.type === 'report') {
    const r = item.report
    return (
      <>
        {source}
        <h2 className={styles.heading}>{r.title}</h2>
        <AssistantMessage sessionId={sessionId!} text={r.body} streaming={false} />
        <div className={styles.reportFooter}>
          {r.readAt ? <span className={styles.note}>Read {new Date(r.readAt).toLocaleString('en-GB')}</span> : (
            <button type="button" className={styles.primary} disabled={busy} onClick={() => submit(() => api.markReportRead(r.id), 'Marked as read')}>Mark as read</button>
          )}
          {copy}
        </div>
        {error && <span className={styles.errorText}>{error}</span>}
      </>
    )
  }

  const r = item.request
  const state = r.status
  if (r.kind === 'approval') {
    return (
      <>
        {source}
        <ApprovalCard request={r} cwd={session?.cwd ?? ''} state={state} decision={null} resolvedAt={r.resolvedAt} {...pendingProps}
          onResolve={(decision) => submit(() => api.resolvePending(r.id, { kind: 'approval', decision }), decision === 'deny' ? 'Rejected' : 'Approved')} />
        {copy}
      </>
    )
  }
  const resolution = r.resolution?.kind === 'question' ? r.resolution : null
  return (
    <>
      {source}
      {r.filed && (
        <>
          <h2 className={styles.heading}>{r.questions[0]?.question}</h2>
          {r.details && <AssistantMessage sessionId={sessionId!} text={r.details} streaming={false} />}
        </>
      )}
      <fieldset key={state} className={styles.question} disabled={busy}>
        <QuestionCard bare={!!r.filed} request={r} provider={session?.provider ?? 'claude'} state={state} answers={resolution?.answers ?? null} response={resolution?.response ?? null} resolvedAt={r.resolvedAt} {...pendingProps}
          onSubmit={(answers, response) => submit(() => api.resolvePending(r.id, { kind: 'question', answers, response }), r.secret ? 'Secret saved' : 'Answer sent')} />
      </fieldset>
      {state === 'pending' && item.type === 'decide' && (
        <div className={styles.actions}>
          <span className={styles.note}>{r.secret ? 'The value is saved to Secrets in Settings; the session only gets its name.' : 'The answer goes back to the session as a new message and resumes it.'}</span>
          <button type="button" className={styles.ghost} disabled={busy} onClick={() => submit(() => api.dismissPending(r.id), 'Dismissed')}>Dismiss</button>
        </div>
      )}
      {copy}
    </>
  )
}

// 显示项目别名；项目已被移除时退回目录名
function useProjectName() {
  const workspaces = useQuery({ queryKey: ['workspaces'], queryFn: api.listWorkspaces })
  return (cwd: string | undefined | null) => (cwd && workspaces.data?.find((w) => w.path === cwd)?.alias) || cwd?.split('/').pop() || 'Project'
}
