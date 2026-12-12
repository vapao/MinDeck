import { resolvePending } from '../session/useInbox'
import { useChatViewport } from '../session/useChatViewport'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { useIsFetching, useMutation, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query'
import { ChevronDown, GitBranch, History, Plus, X, MessagesSquare, PanelRight, Square } from 'lucide-react'
import { globalRoomId, skillToken, roomProviders, type ClosedRoomTopic, type PendingRequest, type Resolution, type RoomEntry, type RoomProvider, type RoomState, type RoomSummary, type UpdateRoomConfigBody, type Session, type Workspace } from '@mindeck/shared'
import { api } from '../api'
import { navigate, roomPath, useSearchParams } from '../router'
import { formatRoomModel, formatTime, providerName } from '../format'
import { ApprovalCard } from '../components/ApprovalCard'
import { AssistantMessage, CopyMessage } from '../components/AssistantMessage'
import { QuestionCard } from '../components/QuestionCard'
import { UserMessage } from '../components/UserMessage'
import { ConnectionBanner } from '../components/ConnectionBanner'
import { ErrorCard } from '../components/ErrorCard'
import { Loading } from '../components/Loading'
import { ChangesDialog, ChangesPanel } from '../components/ChangesPanel'
import { useSidebarToggle } from '../components/ProjectSidebar'
import { ContentDialog } from '../components/Dialog'
import modal from '../components/Dialog.module.css'
import { useModal } from '../components/useOverlay'
import drawer from '../components/MobileNavigation.module.css'
import icons from '../styles/IconButton.module.css'
import { RoomTaskCard } from '../components/RoomTaskCard'
import { LiveElapsed } from '../components/TurnRow'
import { roomDraftKey } from '../session/drafts'
import { ReadAloudButton, ReadAloudBar } from '../components/ReadAloud'
import { RoomComposer } from '../components/RoomComposer'
import { Select } from '../components/Select'
import { NavigationTitle, trapDrawerTab } from '../components/MobileNavigation'
import { formatElapsed, useElapsed } from '../components/useElapsed'
import { useAutoHideScrollbar } from '../session/useAutoHideScrollbar'
import { roomBusy, useRoomStream, type RoomReply } from '../session/useRoomStream'
import { useMediaQuery } from '../session/useMediaQuery'
import styles from './RoomPage.module.css'

function RoomReplyRow({ reply, roomId, topicId, draftKey, progress, action }: {
  reply: RoomReply; roomId: string; topicId: string; draftKey: string; progress: ReactNode; action: ReactNode
}) {
  const model = formatRoomModel(reply.provider, reply.model)
  return <article className={styles.reply}>
    <header className={styles.replyMeta}>
      <span className={styles.replySender}>{providerName[reply.provider]}</span>
      {model && <span className={styles.replyModel}><span className={styles.separator} aria-hidden="true">·</span>{model}</span>}
      {reply.done ? <>
        {reply.createdAt && <span className={styles.replyTime}><span className={styles.separator} aria-hidden="true">·</span>{formatTime(reply.createdAt)}</span>}
        {reply.durationMs != null && reply.durationMs > 0 && <span className={styles.replyDuration}><span className={styles.separator} aria-hidden="true">·</span>{formatElapsed(Math.round(reply.durationMs / 1000))}</span>}
        {reply.text && <CopyMessage text={reply.text} className={styles.replyAction} />}
        {reply.text && reply.seq && <ReadAloudButton reference={{ source: 'room', roomId, topicId, entrySeq: reply.seq }} text={reply.text} className={styles.replyAction} />}
      </> : progress}
      {action}
    </header>
    {reply.text && <AssistantMessage sessionId={reply.sessionId} draftKey={draftKey} streaming={!!progress} text={reply.text} />}
  </article>
}

function PendingCard({ request, session, alias }: { request: PendingRequest; session: Session; alias?: string }) {
  const resolve = useMutation({ mutationFn: (resolution: Resolution) => resolvePending(request.id, resolution) })
  const props = { state: 'pending' as const, busy: resolve.isPending || resolve.isSuccess, error: resolve.error?.message ?? null, resolvedAt: null }
  return <section className={styles.pendingItem}>
    <div className={styles.pendingLabel}>{alias || providerName[session.provider]} · {session.title ?? 'Room task'}</div>
    {request.kind === 'approval' ? <ApprovalCard {...props} request={request} cwd={session.cwd} decision={null}
      onResolve={(decision) => resolve.mutate({ kind: 'approval', decision })} /> :
      <QuestionCard {...props} request={request} provider={session.provider} answers={null} response={null}
        onSubmit={(answers, response) => resolve.mutate({ kind: 'question', answers, response })} />}
  </section>
}

function ActiveTaskRow({ worker, waiting, connected }: { worker: RoomState['tasks'][number]; waiting: boolean; connected: boolean }) {
  const seconds = useElapsed(worker.taskStartedAt, true)
  const title = worker.title || 'Room task'
  return <button type="button" className={styles.activeTask} data-waiting={waiting || undefined}
    title={title} disabled={!connected || !worker.id} onClick={() => navigate('/s/' + worker.id)}>
    <span className={styles.taskDot} role="img" aria-label={waiting ? 'Waiting for you' : 'Running'} />
    <code>{worker.taskMode}</code><span className={styles.taskTitle}>{title}</span>
    <span className={styles.taskElapsed}>{formatElapsed(seconds)}</span>
  </button>
}

type TopicPending = Map<string, { count: number; approvals: number }>

function topicPending(roomId: string, sessions: Session[], requests: PendingRequest[]) {
  const topics = new Map(sessions.filter(s => s.roomId === roomId).map(s => [s.id, s.topicId]))
  const pending: TopicPending = new Map()
  for (const request of requests) {
    const id = topics.get(request.sessionId)
    if (!id) continue
    const item = pending.get(id) ?? { count: 0, approvals: 0 }
    item.count++
    if (request.kind === 'approval') item.approvals++
    pending.set(id, item)
  }
  return pending
}

export function RoomPage({ roomId, rooms, sessions, requests }: {
  roomId: string; rooms: UseQueryResult<RoomSummary[]>; sessions?: Session[]; requests?: PendingRequest[]
}) {
  const key = 'mindeck.activeTopic:' + roomId
  const params = useSearchParams()
  const linkedTopic = params.get('topic')
  const fromPending = !linkedTopic && params.get('pending') === '1'
  const locating = useIsFetching({
    predicate: ({ queryKey: [key, done] }) => fromPending && (key === 'sessions' || (key === 'inbox' && done === false)),
  }) > 0
  const [createdTopic, setCreatedTopic] = useState<string | null>(null)
  const topics = rooms.data?.find(r => r.roomId === roomId)?.topics
  const pending = topicPending(roomId, sessions ?? [], requests ?? [])
  // 只在点击待处理入口时定位一次。多个话题都有审批时保留上次选择。
  const waiting = fromPending ? topics?.filter(t => pending.has(t.id)) ?? [] : []
  const approvals = waiting.filter(t => pending.get(t.id)?.approvals)
  const candidates = approvals.length ? approvals : waiting
  const preferred = linkedTopic ?? (candidates.length === 1 ? candidates[0].id : localStorage.getItem(key))
  const target = createdTopic ? topics?.find(t => t.id === createdTopic) : undefined
  const selected = locating ? undefined : target ?? topics?.find(t => t.id === preferred) ?? topics?.at(-1)
  const selectedId = selected?.id
  useEffect(() => {
    if (!selectedId || (createdTopic && !target)) return
    localStorage.setItem(key, selectedId)
    if ((createdTopic || linkedTopic || fromPending) && linkedTopic !== selectedId) navigate(roomPath(roomId, selectedId), { replace: true })
    if (createdTopic) setCreatedTopic(null)
  }, [key, roomId, linkedTopic, fromPending, selectedId, createdTopic, target])
  const select = (id: string) => {
    setCreatedTopic(null)
    navigate(roomPath(roomId, id), { replace: true })
  }
  if (!selected) return <div className={styles.page}>
    <header className={styles.topbar}><h1><NavigationTitle>Room</NavigationTitle></h1></header>
    <div className={styles.stream}>{rooms.error ? <>
      <ErrorCard message={rooms.error.message} />
      <button className={styles.control} onClick={() => void rooms.refetch()}>Retry Room list</button>
    </> : rooms.isPending || locating ? <Loading label="Loading Room…" /> : <div className={styles.empty}>
      <h2>Room not found</h2>
      <button className={styles.control} onClick={() => navigate('/room', { replace: true })}>Back to Global Room</button>
    </div>}</div>
  </div>
  return <TopicPage key={selected.id} roomId={roomId} rooms={rooms} pending={pending} topicId={selected.id} select={select} onCreated={setCreatedTopic} />
}

function RecentlyClosed({ roomId, desktop, onRestored }: { roomId: string; desktop: boolean; onRestored: (id: string) => void }) {
  const [open, setOpen] = useState(false)
  const client = useQueryClient()
  const queryKey = ['closedTopics', roomId]
  const topics = useQuery({ queryKey, queryFn: ({ signal }) => api.getClosedTopics(roomId, { signal }), enabled: open })
  const restore = useMutation({
    mutationFn: (id: string) => api.restoreTopic(roomId, id),
    onSuccess: ({ id }) => {
      setOpen(false)
      onRestored(id)
      void client.invalidateQueries({ queryKey })
      void client.invalidateQueries({ queryKey: ['rooms'] })
    },
  })
  function toggle() {
    restore.reset()
    setOpen(!open)
  }
  function renderRow(topic: ClosedRoomTopic) {
    const title = topic.title || 'Untitled topic'
    return <button key={topic.id} type="button" className={styles.closedRow} disabled={restore.isPending} onClick={() => restore.mutate(topic.id)}>
      <span title={desktop ? title : undefined}>{title}</span>
      <time dateTime={topic.closedAt}>{formatTime(topic.closedAt, !desktop)}</time>
    </button>
  }
  function renderRows(items: ClosedRoomTopic[]) {
    if (!desktop) return items.map(renderRow)
    const today = new Date().toDateString()
    const groups: Record<'Today' | 'Earlier', ClosedRoomTopic[]> = { Today: [], Earlier: [] }
    for (const topic of items) {
      const group = new Date(topic.closedAt).toDateString() === today ? 'Today' : 'Earlier'
      groups[group].push(topic)
    }
    return Object.entries(groups).map(([label, group]) => group.length > 0 && <section key={label}>
      <h3 className={styles.closedGroupTitle}>{label}</h3>
      {group.map(renderRow)}
    </section>)
  }
  const list = open && <div className={styles.closedList}>
    {topics.isPending && <Loading label="Loading topics…" />}
    {topics.error && <div role="alert">{topics.error.message} <button type="button" className={styles.control} onClick={() => void topics.refetch()}>Retry</button></div>}
    {topics.isSuccess && !topics.data.length && <p>No topics closed in the last 7 days.</p>}
    {topics.data && renderRows(topics.data)}
    {restore.error && <div role="alert">{restore.error.message}</div>}
  </div>
  if (desktop) return <>
    <button type="button" className={icons.button} title="Recently closed" aria-label="Recently closed" aria-haspopup="dialog" onClick={toggle}><History size={16} /></button>
    {open && <ContentDialog title="Recently closed" className={styles.closedDialog} onClose={toggle}>{list}</ContentDialog>}
  </>
  return <div className={styles.closedTopics}>
    <button type="button" className={styles.closedToggle} aria-expanded={open} onClick={toggle}>
      <History size={14} />Recently closed<ChevronDown size={12} />
    </button>
    {list}
  </div>
}

function TopicDrawer({ children, recentlyClosed, onClose, onCreate, pending }: { children: ReactNode; recentlyClosed: ReactNode; onClose: () => void; onCreate: () => void; pending: boolean }) {
  const ref = useModal(onClose)
  const titleRef = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => { titleRef.current!.focus({ preventScroll: true }) }, [])
  return <dialog ref={ref} className={`${drawer.drawer} ${styles.topicDrawer}`} aria-labelledby="topics-heading"
    onClick={e => e.target === ref.current && onClose()} onKeyDown={e => trapDrawerTab(e, titleRef.current)}>
    <div className={styles.topicPanel}>
      <div className={drawer.brand}>
        <span id="topics-heading" ref={titleRef} tabIndex={-1} className={drawer.drawerTitle}>Topics</span>
        <button className={drawer.close} aria-label="Close topic drawer" onClick={onClose}><X size={20} /></button>
      </div>
      <div className={styles.topicList}>{children}</div>
      <div className={styles.topicFooter}>
        {recentlyClosed}
        <button className={styles.createTopic} disabled={pending} onClick={onCreate}><Plus size={16} />New topic</button>
      </div>
    </div>
  </dialog>
}

function TopicPage({ roomId, rooms, pending, topicId, select, onCreated }: { roomId: string; pending: TopicPending; rooms: UseQueryResult<RoomSummary[]>; topicId: string; select: (id: string) => void; onCreated: (id: string) => void }) {
  const topics = rooms.data!.find(r => r.roomId === roomId)!.topics
  const [pickerOpen, setPickerOpen] = useState(false)
  const [newTopicOpen, setNewTopicOpen] = useState(false)
  const client = useQueryClient()
  const { state, snapshot, prepend, notFound } = useRoomStream(roomId, topicId)
  const draftKey = roomDraftKey(topicId)
  const { room, items } = state
  const connected = state.connection === 'open'
  const workspaces = useQuery({ queryKey: ['workspaces'], queryFn: api.listWorkspaces, enabled: !!room?.pendingRequests.length })
  const desktop = useMediaQuery('(min-width: 1024px)')
  const [changesProject, setChangesProject] = useState<Workspace>()
  const [showPanel, togglePanel] = useSidebarToggle('roomPanel')
  const pageRef = useChatViewport(desktop)
  const viewport = useRef<HTMLDivElement>(null)
  const column = useRef<HTMLDivElement>(null)
  const pinned = useRef(true)
  const anchor = useRef<{ key: string; top: number } | null>(null)
  const loading = useRef(false)
  const [paging, setPaging] = useState(false)
  const [pageError, setPageError] = useState('')
  const skills = useQuery({ queryKey: ['skills', 'managed'], queryFn: api.skills })
  const settings = useQuery({ queryKey: ['settings'], queryFn: api.getSettings })
  const available = room?.available ?? []
  const configure = useMutation({ mutationFn: (body: UpdateRoomConfigBody) => api.configureRoom(roomId, topicId, body) })
  function changeLead(next: RoomProvider) {
    if (!room || next === room.config.lead || !available.includes(next)) return
    const { lead, enabled } = room.config
    const members = enabled.length === 1 && enabled[0] === lead ? [next] : [...new Set([...enabled, next])]
    configure.mutate({ lead: next, enabled: members })
  }
  const stop = useMutation({ mutationFn: (provider?: RoomProvider) => api.interruptRoom(roomId, topicId, provider) })
  useAutoHideScrollbar(viewport)
  async function older() {
    if (!state.hasMore || loading.current) return
    loading.current = true
    setPaging(true)
    setPageError('')
    try {
      const page = await api.roomEntries(roomId, topicId, state.first)
      const top = viewport.current?.getBoundingClientRect().top ?? 0
      const first = [...(column.current?.querySelectorAll<HTMLElement>('[data-row]') ?? [])].find((el) => el.getBoundingClientRect().bottom > top)
      if (first) anchor.current = { key: first.dataset.row!, top: first.getBoundingClientRect().top }
      pinned.current = false
      prepend(page)
    } catch (err) { setPageError((err as Error).message) }
    finally { loading.current = false; setPaging(false) }
  }
  useLayoutEffect(() => {
    const el = viewport.current
    if (!el) return
    if (anchor.current) {
      const row = column.current?.querySelector<HTMLElement>(`[data-row="${CSS.escape(anchor.current.key)}"]`)
      if (row) el.scrollTop += row.getBoundingClientRect().top - anchor.current.top
      anchor.current = null
    } else if (pinned.current) el.scrollTop = el.scrollHeight
  }, [items])
  useLayoutEffect(() => {
    const el = viewport.current
    if (!el || !column.current) return
    const observer = new ResizeObserver(() => { if (pinned.current) el.scrollTop = el.scrollHeight })
    observer.observe(column.current)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  const active = roomProviders.filter((p) => roomBusy(room?.members[p]))
  const taskCount = room?.tasks.filter(roomBusy).length ?? 0
  const member = room?.config.lead && room.members[room.config.lead]
  const lead = member?.roomKind === 'lead' ? member : undefined
  const leadRunning = connected && lead?.status === 'running'
  // 首字前有空占位，段落落库后可能没有占位。两者都按本话题 Lead 的当前轮显示。
  const leadReply = lead && items.findLast((it): it is RoomReply =>
    it.kind === 'reply' && !it.done && it.sessionId === lead.id)
  const working = leadRunning && !leadReply?.text.trim()
  const replying = active.filter(p => p !== lead?.provider || (leadRunning && !working))
  const status = [
    working && providerName[lead.provider] + ' working…',
    replying.length && replying.map(p => providerName[p]).join(', ') + ' replying…',
    taskCount && `${taskCount} task${taskCount === 1 ? '' : 's'} running`,
  ].filter(Boolean).join(' · ')
  function progress(provider: RoomProvider, label: 'Working…' | 'Replying…') {
    const session = room?.members[provider]
    const running = session?.status === 'running'
    return <>
      <span className={styles.separator} aria-hidden="true">·</span>
      <span className={styles.replyStatus} data-running={running || undefined}>
        <span className={running ? styles.shimmer : undefined}>{label}{session?.turnStartedAt && <LiveElapsed since={session.turnStartedAt} />}</span>
      </span>
    </>
  }
  const stopButton = (provider: RoomProvider) => <button type="button" className={styles.replyStop} aria-label={`Stop ${providerName[provider]}`} disabled={!connected || stop.isPending} onClick={() => stop.mutate(provider)}><Square size={10} />Stop</button>
  const workingRow = working && <div key={lead.id} className={styles.replyMeta}>
    <span className={styles.replySender}>{providerName[lead.provider]}</span>
    {progress(lead.provider, 'Working…')}
    {stopButton(lead.provider)}
  </div>
  const starts = new Map<number, RoomEntry<'task.started'>>()
  const ends = new Map<number, RoomEntry<'task.completed'>>()
  for (const it of items) {
    if (it.kind === 'task.started') starts.set(it.seq, it)
    if (it.kind === 'task.completed') ends.set(it.payload.startedSeq, it)
  }
  const refreshRooms = () => { void client.invalidateQueries({ queryKey: ['rooms'] }) }
  const changeTopic = useMutation({
    mutationFn: (id?: string) => id ? api.closeTopic(roomId, id) : api.addTopic(roomId),
    onSuccess: async (result, id) => {
      if (!id || id === topicId) onCreated(result.id)
      await client.invalidateQueries({ queryKey: ['rooms'] })
    }
  })
  const fork = useMutation({
    mutationFn: (seq: number) => api.forkTopic(roomId, topicId, { seq }),
    onSuccess: ({ id }) => { onCreated(id); refreshRooms() },
  })
  const forkButton = (seq: number) => <button type="button" className={styles.replyAction} aria-label="Fork" title="Fork a new topic after this message" disabled={fork.isPending} onClick={() => fork.mutate(seq)}><GitBranch size={12} /><span>Fork</span></button>
  const tabBar = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    tabBar.current?.querySelector('[aria-pressed="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [topicId, desktop, topics.length])
  const topicIndex = topics.findIndex(t => t.id === topicId)
  const topicNumber = Math.max(1, topicIndex + 1)
  const otherBusy = topics.some(t => t.id !== topicId && t.busy)
  const otherUnread = topics.some(t => t.id !== topicId && t.unread > 0)
  const pickerLabel = `Switch topic, Topic ${topicNumber} of ${topics.length}${otherBusy ? ', other topic running' : otherUnread ? ', other topic unread' : ''}`
  const topicRows = () => topics.map((t, index) => {
    const current = t.id === topicId
    const title = t.title || 'New topic'
    const count = pending.get(t.id)?.count
    return <div key={t.id} className={styles.topicRow} data-selected={current}>
      <button className={styles.selectTopic} aria-pressed={current} onClick={() => {
        setPickerOpen(false)
        select(t.id)
      }}>
        <span className={styles.topicDot} data-busy={t.busy} data-unread={!!t.unread} role="img" aria-label={t.busy ? 'Running' : t.unread ? 'Unread' : 'Idle'} />
        {!desktop && <span className={styles.topicNumber}>#{index + 1}</span>}
        <span className={styles.topicLabel}>{title}</span>
        {count && <span className={styles.topicPending}>{count} pending</span>}
      </button>
      <button className={styles.archiveTopic} aria-label={(desktop ? 'Close ' : 'Archive ') + title} disabled={t.busy || changeTopic.isPending}
        title={t.busy ? 'Wait for members and tasks to finish' : 'Close topic'} onClick={() => {
          setPickerOpen(false)
          changeTopic.mutate(t.id)
        }}><X size={desktop ? 13 : 16} /></button>
    </div>
  })
  const add = <button className={icons.button} aria-label="Open parallel topic" title="Open parallel topic" disabled={changeTopic.isPending} onClick={() => changeTopic.mutate(undefined)}><Plus size={16} /></button>
  const recentlyClosed = <RecentlyClosed roomId={roomId} desktop={desktop} onRestored={id => {
    setPickerOpen(false)
    onCreated(id)
  }} />
  const reset = useMutation({
    mutationFn: () => api.resetRoom(roomId, topicId),
    onSuccess: async result => {
      onCreated(result.id)
      await client.invalidateQueries({ queryKey: ['rooms'] })
    },
  })
  const newTopicDisabled = !connected || topics[topicIndex]?.busy || !!room?.tasks.length || !!room?.pendingRequests.length || active.length > 0 || reset.isPending
  const roomName = roomId === globalRoomId ? 'Global' : rooms.data?.find((r) => r.roomId === roomId)?.workspace?.alias ?? room?.workspace?.alias
  return <div ref={pageRef} className={styles.page}>
    <header className={styles.topbar}>
      {desktop && <MessagesSquare size={18} />}<h1><NavigationTitle>{roomName ?? 'Room'}</NavigationTitle></h1>
      {desktop && status && <span className={styles.activity}>{status}</span>}
      <div className={icons.topbarActions}>
        {room && <div className={styles.lead}>{desktop && 'Lead'}
          <Select variant="ghost" ariaLabel="Room lead" value={room.config.lead ?? ''} placeholder="No available lead"
            options={available.map((p) => ({ value: p, label: providerName[p] }))}
            disabled={!available.length || !connected || configure.isPending} onChange={(p) => changeLead(p as RoomProvider)} />
        </div>}
        {!desktop ? <button className={icons.button} aria-haspopup="dialog" aria-expanded={pickerOpen} onClick={() => setPickerOpen(true)}
          aria-label={pickerLabel} title={pickerLabel}>
          <span className={styles.topicBadge}>#{topicNumber}
            {(otherBusy || otherUnread) && <span className={styles.topicDot} data-busy={otherBusy} data-unread={otherUnread} />}
          </span>
        </button> : <>{add}{recentlyClosed}</>}
        {desktop && room?.workspace && <button type="button" className={icons.button} data-active={showPanel || undefined} aria-label="Room panel" aria-expanded={showPanel} onClick={togglePanel} title="Show / hide Room panel"><PanelRight size={16} /></button>}
      </div>
    </header>
    {!desktop && pickerOpen && <TopicDrawer recentlyClosed={recentlyClosed} onClose={() => setPickerOpen(false)} pending={changeTopic.isPending} onCreate={() => {
      setPickerOpen(false)
      changeTopic.mutate(undefined)
    }}>{topicRows()}</TopicDrawer>}
    {newTopicOpen && <ContentDialog title="Start a new topic?" onClose={() => setNewTopicOpen(false)}>
      <div className={modal.message}>This will archive the current topic and open a blank topic.</div>
      <div className={modal.actions}>
        <button type="button" className={modal.secondary} autoFocus onClick={() => setNewTopicOpen(false)}>Cancel</button>
        <button type="button" className={modal.primary} disabled={newTopicDisabled} onClick={() => {
          setNewTopicOpen(false)
          reset.mutate()
        }}>Start new topic</button>
      </div>
    </ContentDialog>}
    <div className={styles.body}>
    <div className={styles.chatColumn}>
      {desktop && topics.length > 1 && <nav ref={tabBar} aria-label="Active topics" className={styles.topicBar}>{topicRows()}</nav>}
      {fork.error && <div role="alert" className={styles.topicError}>{fork.error.message}</div>}
      {changeTopic.error && <div role="alert" className={styles.topicError}>{changeTopic.error.message}</div>}
      <div className={styles.chat}>
    <ConnectionBanner connection={state.connection} replayed={state.replayed} />
    <div className={styles.viewport} ref={viewport} onScroll={(e) => {
      const el = e.currentTarget
      pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 64
      if (el.scrollTop < 64 && !pinned.current && !pageError) void older()
    }}>
      <div ref={column} className={styles.stream}>
        {rooms.error && <div><ErrorCard message={rooms.error.message} /><button className={styles.control} onClick={() => void rooms.refetch()}>Retry Room list</button></div>}
        {notFound && <div className={styles.empty}><h2>Room not found</h2><p>This project Room is unavailable.</p>
          <button className={styles.control} onClick={() => navigate('/room', { replace: true })}>Back to Global Room</button></div>}
        {!notFound && snapshot.error && <div><ErrorCard message={snapshot.error.message} /><button className={styles.control} onClick={() => void snapshot.refetch()}>Retry</button></div>}
        {!room && snapshot.isPending && <Loading label="Loading Room…" />}
        {state.hasMore && <button className={styles.earlier} onClick={() => void older()} disabled={paging}>{paging ? 'Loading…' : 'Load earlier messages'}</button>}
        {pageError && <ErrorCard message={pageError} />}
        {room && !items.length && <div className={styles.empty}><MessagesSquare size={28} /><h2>Start a conversation in {roomName} Room</h2>
          <p>{room.config.lead ? <>{providerName[room.config.lead]} is the lead. Mention <code>@all</code> to ask everyone.</> : 'Enable a provider in Settings to send a message.'}</p></div>}
        {items.map((it) => {
          if (it.kind === 'reply') {
            const liveLead = !it.done && it.provider === lead?.provider
            if (liveLead && !it.text.trim() && lead.status !== 'waiting_user') return it === leadReply ? workingRow : null
            const streaming = !it.done && (!liveLead || (leadRunning && it === leadReply))
            return <div key={it.key} data-row={it.key} className={styles.row}>
              <RoomReplyRow reply={it} topicId={topicId} roomId={roomId} draftKey={draftKey}
                progress={streaming && progress(it.provider, 'Replying…')}
                action={it.done ? it.seq && forkButton(it.seq) : stopButton(it.provider)} />
            </div>
          }
          if (it.kind === 'task.started' || it.kind === 'task.completed') {
            const seq = it.kind === 'task.started' ? it.seq : it.payload.startedSeq
            if (it.kind === 'task.completed' && starts.has(seq)) return null
            return <div key={'task-' + seq} data-row={'task-' + seq} className={styles.row}><RoomTaskCard draftKey={draftKey} start={starts.get(seq)} end={ends.get(seq)} worker={room?.tasks.find((s) => s.id === it.sessionId)}
              project={rooms.data!.find(r => r.workspace?.path === it.payload.workspace)?.workspace} showProject={room?.workspace?.path !== it.payload.workspace} onChanges={setChangesProject}
              pending={!!room?.pendingRequests.some((r) => r.sessionId === it.sessionId)} /></div>
          }
          return <div key={it.seq} data-row={it.seq} className={styles.row}>{it.kind === 'user' ?
            <UserMessage room skill={skills.data?.skills.find((s) => s.name === skillToken(it.payload.text))?.name} {...it.payload} workflow={it.payload.workflow === 'clarify' ? { kind: 'clarify' } : undefined} at={it.createdAt} source={{ kind: 'user' }} /> : <ErrorCard message={[it.provider, it.payload.message].filter(Boolean).join(' · ')} />}</div>
        })}
        {!leadReply && workingRow}
      </div>
    </div>
    {!!room?.tasks.length && <section className={styles.activeTasks} aria-label="Active tasks">
      {room.tasks.map((worker) => <ActiveTaskRow key={worker.id} worker={worker} connected={connected}
        waiting={worker.status === 'waiting_user' || room.pendingRequests.some((r) => r.sessionId === worker.id)} />)}
    </section>}
    {room && <footer className={styles.footer}><div className={styles.dock}>
      {room.pendingRequests.length > 0 && <div className={styles.pending}>{room.pendingRequests.map((r) => {
        const session = [...room.tasks, ...Object.values(room.members)].find((s) => s.id === r.sessionId)
        if (!session) return null
        return <PendingCard key={r.id} request={r} session={session} alias={starts.get(session.roomStartedSeq ?? 0)?.payload.alias ?? workspaces.data?.find((w) => w.path === session.cwd)?.alias ?? (session.roomStartedSeq ? session.cwd.split('/').pop() : undefined)} />
      })}</div>}
        {reset.error && <div role="alert" className={styles.error}>{reset.error.message}</div>}
      {stop.error && <div className={styles.error}>{stop.error.message}</div>}
      {configure.error && <div role="alert" className={styles.error}>{configure.error.message}</div>}
      {settings.error && <div role="alert" className={styles.error}>{settings.error.message}</div>}
      <ReadAloudBar />
        <RoomComposer topicId={topicId} skills={skills.data?.skills ?? []} workspace={room.workspace} desktop={desktop} hasConversation={room.hasConversation} lastResponder={room.lastResponder} roomId={roomId} roomName={roomName ?? 'Project'} draftKey={draftKey} config={room.config} available={available} members={room.members} settings={settings.data} configuring={configure.isPending}
        onToggle={(p) => configure.mutate({ enabled: room.config.enabled.includes(p) ? room.config.enabled.filter((m) => m !== p) : [...room.config.enabled, p] })}
        connected={connected} tasksRunning={!!room?.tasks.length} running={!!active.length} onStop={() => stop.mutate(undefined)} stopping={stop.isPending}
          onNewTopic={() => setNewTopicOpen(true)} resetting={reset.isPending} topicBusy={!!newTopicDisabled}
        onSent={() => { refreshRooms(); pinned.current = true; if (viewport.current) viewport.current.scrollTop = viewport.current.scrollHeight }} />
    </div></footer>}
      </div>
    </div>
    {changesProject && <ChangesDialog project={changesProject} busy={room?.tasks.some(t => t.cwd === changesProject.path && roomBusy(t))} onClose={() => setChangesProject(undefined)} />}
    {desktop && showPanel && room?.workspace && <ChangesPanel target={{ workspaceId: room.workspace.id }} cwd={room.workspace.path} />}
    </div>
  </div>
}
