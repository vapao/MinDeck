import { useChatViewport } from '../session/useChatViewport'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query'
import { BookOpen, MessagesSquare, PanelRight, Square } from 'lucide-react'
import { globalRoomId, skillToken, roomProviders, type PendingRequest, type Resolution, type RoomEntry, type RoomProvider, type RoomState, type RoomSummary, type UpdateRoomConfigBody, type Session } from '@mindeck/shared'
import { api } from '../api'
import { navigate } from '../router'
import { formatModel, formatTime, providerName } from '../format'
import { ApprovalCard } from '../components/ApprovalCard'
import { AssistantMessage, CopyMessage } from '../components/AssistantMessage'
import { QuestionCard } from '../components/QuestionCard'
import { UserMessage } from '../components/UserMessage'
import { ConnectionBanner } from '../components/ConnectionBanner'
import { ErrorCard } from '../components/ErrorCard'
import { Loading } from '../components/Loading'
import { ChangesPanel } from '../components/ChangesPanel'
import { ContentDialog } from '../components/Dialog'
import { useSidebarToggle } from '../components/ProjectSidebar'
import { RoomMemoryDialog } from '../components/RoomMemoryDialog'
import modal from '../components/Dialog.module.css'
import icons from '../styles/IconButton.module.css'
import { RoomTaskCard } from '../components/RoomTaskCard'
import { LiveElapsed } from '../components/TurnRow'
import { roomDraftKey } from '../session/drafts'
import { AutoReadAloudButton, ReadAloudButton, ReadAloudBar } from '../components/ReadAloud'
import { RoomComposer } from '../components/RoomComposer'
import { Select } from '../components/Select'
import { NavigationTitle } from '../components/MobileNavigation'
import { formatElapsed, useElapsed } from '../components/useElapsed'
import { useAutoHideScrollbar } from '../session/useAutoHideScrollbar'
import { roomBusy, useRoomStream, type RoomReply } from '../session/useRoomStream'
import { useMediaQuery } from '../session/useMediaQuery'
import styles from './RoomPage.module.css'

function replyModelLabel(provider: RoomReply['provider'], model: string | null) {
  const label = formatModel(provider, model)
  if (!label) return ''
  const prefix = providerName[provider] + ' '
  return label.startsWith(prefix) ? label.slice(prefix.length) : label
}

function RoomReplyRow({ reply, roomId, draftKey, member, onStop, disabled }: { reply: RoomReply; roomId: string; draftKey: string; member: RoomState['members'][RoomProvider]; onStop: () => void; disabled: boolean }) {
  const model = replyModelLabel(reply.provider, reply.model)
  const running = member?.status === 'running'
  return <article className={styles.reply}>
    <header className={styles.replyMeta}>
      <span className={styles.replySender}>{providerName[reply.provider]}</span>
      {model && <span className={styles.replyModel}><span className={styles.separator} aria-hidden="true">·</span>{model}</span>}
      {reply.done ? <>
        {reply.createdAt && <span className={styles.replyTime}><span className={styles.separator} aria-hidden="true">·</span>{formatTime(reply.createdAt)}</span>}
        {reply.durationMs != null && reply.durationMs > 0 && <span className={styles.replyDuration}><span className={styles.separator} aria-hidden="true">·</span>{formatElapsed(Math.round(reply.durationMs / 1000))}</span>}
        {reply.text && <CopyMessage text={reply.text} className={styles.replyCopy} />}
        {reply.text && reply.seq && <ReadAloudButton reference={{ source: 'room', roomId, entrySeq: reply.seq }} text={reply.text} className={styles.replyCopy} />}
      </> : <>
        <span className={styles.separator} aria-hidden="true">·</span>
        <span className={styles.replyStatus} data-running={running || undefined}>
          <span className={running ? styles.shimmer : undefined}>Replying…{member?.turnStartedAt && <LiveElapsed since={member.turnStartedAt} />}</span>
        </span>
        <button type="button" className={styles.replyStop} aria-label={`Stop ${providerName[reply.provider]}`} disabled={disabled} onClick={onStop}><Square size={10} />Stop</button>
      </>}
    </header>
    {reply.text && <AssistantMessage sessionId={reply.sessionId} draftKey={draftKey} streaming={!reply.done} text={reply.text} />}
  </article>
}

function PendingCard({ request, session, alias }: { request: PendingRequest; session: Session; alias?: string }) {
  const resolve = useMutation({ mutationFn: (resolution: Resolution) => api.resolvePending(request.id, resolution) })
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
  const seconds = useElapsed(worker.createdAt, true)
  const title = worker.title || 'Room task'
  return <button type="button" className={styles.activeTask} data-waiting={waiting || undefined}
    title={title} disabled={!connected || !worker.id} onClick={() => navigate('/s/' + worker.id)}>
    <span className={styles.taskDot} role="img" aria-label={waiting ? 'Waiting for you' : 'Running'} />
    <code>{worker.taskMode}</code><span className={styles.taskTitle}>{title}</span>
    <span className={styles.taskElapsed}>{formatElapsed(seconds)}</span>
  </button>
}

export function RoomPage({ roomId, rooms }: { roomId: string; rooms: UseQueryResult<RoomSummary[]> }) {
  const [memoryOpen, setMemoryOpen] = useState(false)
  const [newTopicOpen, setNewTopicOpen] = useState(false)
  const resetInFlight = useRef(false)
  const client = useQueryClient()
  const { state, snapshot, prepend, notFound } = useRoomStream(roomId)
  const listed = rooms.data?.some((r) => r.roomId === roomId)
  const { data: initialRoom, refetch } = snapshot
  useEffect(() => {
    // 其他设备移除项目时，已打开的订阅可能仍然在线。以快照的 404 确认。
    if (listed === false && initialRoom && !notFound) void refetch()
  }, [listed, initialRoom, notFound, refetch])
  const draftKey = roomDraftKey(roomId)
  const { room, items } = state
  const connected = state.connection === 'open'
  const workspaces = useQuery({ queryKey: ['workspaces'], queryFn: api.listWorkspaces, enabled: !!room?.pendingRequests.length })
  const desktop = useMediaQuery('(min-width: 1024px)')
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
  const configure = useMutation({ mutationFn: (body: UpdateRoomConfigBody) => api.configureRoom(roomId, body) })
  function changeLead(next: RoomProvider) {
    if (!room || next === room.config.lead || !available.includes(next)) return
    const { lead, enabled } = room.config
    const members = enabled.length === 1 && enabled[0] === lead ? [next] : [...new Set([...enabled, next])]
    configure.mutate({ lead: next, enabled: members })
  }
  const stop = useMutation({ mutationFn: (provider?: RoomProvider) => api.interruptRoom(roomId, provider) })
  useAutoHideScrollbar(viewport)
  async function older() {
    if (!state.hasMore || loading.current) return
    loading.current = true
    setPaging(true)
    setPageError('')
    try {
      const page = await api.roomEntries(roomId, state.first)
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
  const status = [active.length && active.map((p) => providerName[p]).join(', ') + ' replying…', taskCount && `${taskCount} task${taskCount === 1 ? '' : 's'} running`].filter(Boolean).join(' · ')
  const starts = new Map<number, RoomEntry<'task.started'>>()
  const ends = new Map<number, RoomEntry<'task.completed'>>()
  for (const it of items) {
    if (it.kind === 'task.started') starts.set(it.seq, it)
    if (it.kind === 'task.completed') ends.set(it.payload.startedSeq, it)
  }
  const refreshRooms = () => { void client.invalidateQueries({ queryKey: ['rooms'] }) }
  const reset = useMutation({
    mutationFn: () => api.resetRoom(roomId),
    onSuccess: () => { setNewTopicOpen(false); refreshRooms() },
    onSettled: () => { resetInFlight.current = false },
  })
  const newTopicDisabled = !connected || active.length > 0 || reset.isPending
  const roomName = roomId === globalRoomId ? 'Global' : rooms.data?.find((r) => r.roomId === roomId)?.workspace?.alias ?? room?.workspace?.alias
  return <div ref={pageRef} className={styles.page}>
    <header className={styles.topbar}>
      {desktop && <MessagesSquare size={18} />}<h1><NavigationTitle>{roomName ?? 'Room'}</NavigationTitle></h1>
      {desktop && status && <span className={styles.activity}>{status}</span>}
      <div className={icons.topbarActions}>
        {room && <div className={styles.lead}>Lead
          <Select variant="ghost" ariaLabel="Room lead" value={room.config.lead ?? ''} placeholder="No available lead"
            options={available.map((p) => ({ value: p, label: providerName[p] }))}
            disabled={!available.length || !connected || configure.isPending} onChange={(p) => changeLead(p as RoomProvider)} />
        </div>}
        <AutoReadAloudButton />
        {room?.workspace && <button type="button" className={icons.button} aria-label="Project memory" title="Project memory" onClick={() => setMemoryOpen(true)}><BookOpen size={16} /></button>}
        {desktop && room?.workspace && <button type="button" className={icons.button} data-active={showPanel || undefined} aria-label="Room panel" aria-expanded={showPanel} onClick={togglePanel} title="Show / hide Room panel"><PanelRight size={16} /></button>}
      </div>
    </header>
    {room?.workspace && memoryOpen && <RoomMemoryDialog roomId={roomId} onClose={() => setMemoryOpen(false)} />}
    {newTopicOpen && <ContentDialog title="Start a new topic?" onClose={() => setNewTopicOpen(false)}>
      <form onSubmit={(e) => {
        e.preventDefault()
        if (newTopicDisabled || resetInFlight.current) return
        resetInFlight.current = true
        reset.mutate()
      }}>
        <div className={modal.message}>Room members will start with fresh conversation context. Your history and draft stay here, and existing tasks continue in the background.</div>
        {reset.error && <div className={modal.message}><div role="alert" className={styles.error}>{reset.error.message}</div></div>}
        <div className={modal.actions}>
          <button type="button" className={modal.secondary} autoFocus disabled={reset.isPending} onClick={() => setNewTopicOpen(false)}>Cancel</button>
          <button type="submit" className={modal.primary} disabled={newTopicDisabled}>{reset.isPending ? 'Starting…' : 'Start new topic'}</button>
        </div>
      </form>
    </ContentDialog>}
    <div className={styles.body}><div className={styles.chat}>
    <ConnectionBanner connection={state.connection} replay={state.replay} />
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
          if (it.kind === 'reply') return <div key={it.key} data-row={it.key} className={styles.row}><RoomReplyRow reply={it} roomId={roomId} draftKey={draftKey} member={room?.members[it.provider]}
            onStop={() => stop.mutate(it.provider as RoomProvider)} disabled={!connected || stop.isPending} /></div>
          if (it.kind === 'task.started' || it.kind === 'task.completed') {
            const seq = it.kind === 'task.started' ? it.seq : it.payload.startedSeq
            if (it.kind === 'task.completed' && starts.has(seq)) return null
            return <div key={'task-' + seq} data-row={'task-' + seq} className={styles.row}><RoomTaskCard draftKey={draftKey} start={starts.get(seq)} end={ends.get(seq)} worker={room?.tasks.find((s) => s.id === it.sessionId)}
              pending={!!room?.pendingRequests.some((r) => r.sessionId === it.sessionId)} /></div>
          }
          if (it.kind === 'topic.reset') return <div key={it.seq} data-row={it.seq} className={styles.topic}>
            New topic <time dateTime={it.createdAt}>{formatTime(it.createdAt)}</time>
          </div>
          return <div key={it.seq} data-row={it.seq} className={styles.row}>{it.kind === 'user' ?
            <UserMessage room skill={skills.data?.skills.find((s) => s.name === skillToken(it.payload.text))?.name} {...it.payload} workflow={it.payload.workflow === 'clarify' ? { kind: 'clarify' } : undefined} at={it.createdAt} source={{ kind: 'user' }} /> : <ErrorCard message={[it.provider, it.payload.message].filter(Boolean).join(' · ')} />}</div>
        })}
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
      {!newTopicOpen && reset.error && <div role="alert" className={styles.error}>{reset.error.message}</div>}
      {stop.error && <div className={styles.error}>{stop.error.message}</div>}
      {configure.error && <div role="alert" className={styles.error}>{configure.error.message}</div>}
      {settings.error && <div role="alert" className={styles.error}>{settings.error.message}</div>}
      <ReadAloudBar />
      <RoomComposer skills={skills.data?.skills ?? []} workspace={room.workspace} desktop={desktop} hasConversation={room.hasConversation} roomId={roomId} roomName={roomName ?? 'Project'} draftKey={draftKey} config={room.config} available={available} members={room.members} settings={settings.data} configuring={configure.isPending}
        onToggle={(p) => configure.mutate({ enabled: room.config.enabled.includes(p) ? room.config.enabled.filter((m) => m !== p) : [...room.config.enabled, p] })}
        connected={connected} running={!!active.length} onStop={() => stop.mutate(undefined)} stopping={stop.isPending}
        onNewTopic={() => { reset.reset(); setNewTopicOpen(true) }} resetting={reset.isPending}
        onSent={() => { refreshRooms(); pinned.current = true; if (viewport.current) viewport.current.scrollTop = viewport.current.scrollHeight }} />
    </div></footer>}
    </div>
    {desktop && showPanel && room?.workspace && <ChangesPanel target={{ workspaceId: room.workspace.id }} cwd={room.workspace.path} />}
    </div>
  </div>
}
