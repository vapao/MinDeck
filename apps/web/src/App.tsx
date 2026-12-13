import { RoomDraftBadge } from './components/RoomDraftBadge'
import { lazy, Suspense, useEffect, useState, type ReactNode } from 'react'
import { globalRoomId, type RoomSummary, type Workspace } from '@mindeck/shared'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Bell, CalendarClock, LockKeyhole, FolderOpen, Inbox, ListTodo, Loader2, MessageSquare, Settings, TriangleAlert } from 'lucide-react'
import { api, readRetry } from './api'
import { formatTime, providerName } from './format'
import { isTabPath, navigate, roomIdFromPath, roomPath, usePathname } from './router'
import { useMediaQuery } from './session/useMediaQuery'
import { useSessions } from './session/useSessions'
import { inboxCount, useInbox } from './session/useInbox'
import { notificationsSupported, useNotificationPermission, useNotifications, useScreenLock } from './session/useNotifications'
import { SessionNotifications } from './components/SessionNotifications'
import { UpdateNotice } from './components/UpdateNotice'
import { useMarkSeen } from './session/seen'
import { MobileNavigation } from './components/MobileNavigation'
import { RateMeter } from './components/RateMeter'
import { useResizable } from './components/Resizer'
import { TerminalContext, type TerminalWorkspace } from './components/TerminalButton'
import { NewSessionHost } from './components/NewSessionDialog'
import { SessionListPage } from './pages/SessionListPage'
import { RoomPage } from './pages/RoomPage'
import { SessionPage } from './pages/SessionPage'
import { WorkspacesPage } from './pages/WorkspacesPage'
import { SettingsPage } from './pages/SettingsPage'
import { SchedulesPage } from './pages/SchedulesPage'
import { InboxPage } from './pages/InboxPage'
import { TodosPage, useTodos } from './pages/TodosPage'
import { TodoHost } from './components/TodoDialog'
import styles from './App.module.css'

const TerminalPanel = lazy(() => import('./components/TerminalPanel'))

// 新建会话是全局弹窗，不占路由。路由：/ 与 /inbox/:kind/:id Inbox、/sessions 会话列表、/todos 待办、/s/:id 会话页、/workspaces 项目、/schedules 定时任务、/settings 设置
export default function App() {
  const pathname = usePathname()
  const desktop = useMediaQuery('(min-width: 1024px)')
  const sessionId = pathname.match(/^\/s\/([^/]+)$/)?.[1]
  const sessions = useSessions()
  const roomId = roomIdFromPath(pathname)
  const topLevel = isTabPath(pathname)
  const inbox = useInbox(desktop || topLevel || !!sessionId)
  useMarkSeen(sessions.data, sessionId)
  const screenLock = useScreenLock()
  const notifications = useNotifications(screenLock.locked)

  const rooms = useQuery({ queryKey: ['rooms'], queryFn: api.listRooms, ...readRetry, refetchInterval: 10_000 })
  const projectsPage = pathname === '/workspaces'
  const projectRoomId = roomId === globalRoomId ? undefined : roomId
  const workspaces = useQuery({ queryKey: ['workspaces'], queryFn: api.listWorkspaces, enabled: desktop && (!!sessionId || !!projectRoomId || projectsPage) })
  const sessionCwd = sessionId && sessions.data?.find(s => s.id === sessionId)?.cwd
  const pageWorkspace = sessionId
    ? workspaces.data?.find(w => w.path === sessionCwd)
    : workspaces.data?.find(w => w.id === projectRoomId)
  const pending = inboxCount(inbox.data)
  const primary = <PrimaryNavigation pathname={pathname} mobile={!desktop} pending={pending} rooms={rooms.data} now={rooms.dataUpdatedAt} />
  const page = sessionId ? <SessionPage sessionId={sessionId} requests={inbox.data?.requests} terminalWorkspace={desktop ? pageWorkspace : undefined} /> : roomId ? <RoomPage key={roomId} roomId={roomId} rooms={rooms} sessions={sessions.data} requests={inbox.data?.requests} /> : projectsPage ? <WorkspacesPage /> : pathname === '/schedules' ? <SchedulesPage /> : pathname === '/todos' ? <TodosPage /> : pathname === '/settings' ? <SettingsPage desktop={desktop} /> : pathname === '/sessions' ? <SessionListPage /> : <InboxPage />

  return (
    <>
      {/* 设置页跨断点保持挂载，保留输入草稿与保存队列。 */}
      {desktop || pathname === '/settings' ? (
        <DesktopLayout sidebar={desktop && <Sidebar primary={primary} screenLock={screenLock} />} chat={!!(sessionId || roomId)}
          pageWorkspace={pageWorkspace} projects={projectsPage ? workspaces.data ?? [] : undefined}>
          {page}
        </DesktopLayout>
      ) : (
        <MobileNavigation pending={pending > 0 || !!rooms.data?.some((r) => r.pendingCount > 0)} menu={topLevel && <>{primary}<NavigationFooter /></>}>
          {page}
        </MobileNavigation>
      )}
      <UpdateNotice />
      <NewSessionHost />
      <TodoHost />
      <SessionNotifications {...notifications} />
    </>
  )
}

function DesktopLayout({ sidebar, chat, children, pageWorkspace, projects }: {
  sidebar: ReactNode; chat: boolean; children: ReactNode; pageWorkspace?: Workspace; projects?: Workspace[]
}) {
  const [expanded, setExpanded] = useState(() => new Set<string>())
  const [previewId, setPreviewId] = useState<string | null>(null)
  const hasSidebar = !!sidebar
  const { data: terminals, refetch: refreshTerminals } = useQuery({
    queryKey: ['terminals'], queryFn: api.listTerminals, enabled: hasSidebar, initialData: { workspaceIds: [] },
    refetchOnWindowFocus: 'always', refetchInterval: 15_000, ...readRetry,
  })
  useEffect(() => {
    if (!hasSidebar) return
    const refresh = () => { void refreshTerminals() }
    window.addEventListener('mindeck:navigation', refresh)
    return () => window.removeEventListener('mindeck:navigation', refresh)
  }, [refreshTerminals, hasSidebar])
  if (!projects && previewId !== null) setPreviewId(null)
  const workspace = projects ? projects.find(w => w.id === previewId)
    : pageWorkspace && expanded.has(pageWorkspace.id) ? pageWorkspace : undefined
  function toggle(target: TerminalWorkspace) {
    if (projects) {
      setPreviewId(current => current === target.id ? null : target.id)
    } else {
      setExpanded(current => {
        const next = new Set(current)
        if (next.has(target.id)) next.delete(target.id)
        else next.add(target.id)
        return next
      })
    }
  }
  function collapseEnded(id: string) {
    setPreviewId(current => current === id ? null : current)
    setExpanded(current => {
      const next = new Set(current)
      next.delete(id)
      return next
    })
  }
  return <div className={styles.shell}>
    {sidebar}
    <main className={styles.main} data-chat={chat ? '' : undefined}>
      <TerminalContext.Provider value={{ visibleWorkspaceId: workspace?.id, runningWorkspaceIds: terminals.workspaceIds, toggle }}>
        <div className={styles.page}>{children}</div>
      </TerminalContext.Provider>
      {workspace && <Suspense fallback={null}>
        <TerminalPanel key={workspace.id} workspace={workspace} onHide={() => toggle(workspace)}
          onEnd={() => collapseEnded(workspace.id)} />
      </Suspense>}
    </main>
  </div>
}

function Sidebar({ screenLock, primary }: { screenLock: ReturnType<typeof useScreenLock>; primary: ReactNode }) {
  const notify = useNotificationPermission()
  const { size: width, handle } = useResizable('sidebar', 280, 220, 480, 'left')
  return (
    <aside className={styles.sidebar} style={{ width }}>
      <div {...handle} />
      <div className={styles.brand}>
        <span className={styles.brandName}>
          <img className={styles.mark} src="/favicon.svg" alt="" />
          MinDeck
        </span>
        {notificationsSupported && notify.permission === 'default' && (
          <button type="button" className={styles.bell} onClick={notify.request} aria-label="Enable notifications" title="System notification when a session needs approval or finishes">
            <Bell size={14} />
            <span className={styles.bellLabel}>Enable notifications</span>
          </button>
        )}
        {/* 两个授权一次只提示一个，免得挤 */}
        {!(notificationsSupported && notify.permission === 'default') && screenLock.permission === 'prompt' && (
          <button type="button" className={styles.bell} onClick={screenLock.request} aria-label="Detect screen lock" title="Push to your phone while this Mac is locked, not while you are just in another app">
            <LockKeyhole size={14} />
            <span className={styles.bellLabel}>Detect screen lock</span>
          </button>
        )}
      </div>
      {primary}
      <NavigationFooter />
    </aside>
  )
}

function PrimaryNavigation({ pathname, mobile, pending, rooms, now }: {
  pathname: string; mobile: boolean; pending: number; rooms?: RoomSummary[]; now: number
}) {
  const todos = useTodos(false).data?.length ?? 0
  const schedules = useQuery({ queryKey: ['schedules'], queryFn: api.listSchedules, refetchInterval: 30_000 })
  const nextRun = schedules.data?.map((s) => (s.enabled ? s.nextRunAt : null)).filter((at): at is string => !!at).sort()[0]
  const issues = schedules.data?.filter(s => s.lastError && (s.enabled || s.kind === 'once')) ?? []
  const issueHint = `Last scheduled start missed or failed for ${issues.length} ${issues.length === 1 ? 'task' : 'tasks'}`
  const items = [
    { path: '/', label: 'Inbox', Icon: Inbox, status: pending > 0 && <span className={styles.badge}>{pending}</span> },
    { path: '/todos', label: 'Todos', Icon: ListTodo, status: todos > 0 && <span className={styles.hint}>{todos} open</span> },
    { path: '/sessions', label: 'Sessions', Icon: MessageSquare, status: null },
    { path: '/schedules', label: 'Automations', Icon: CalendarClock, status: <span className={styles.scheduleStatus}>
      {issues.length > 0 && <span className={styles.startIssues} role="img" aria-label={issueHint} title={issueHint}>
        <TriangleAlert size={14} />{issues.length}
      </span>}
      {nextRun && <span className={styles.hint} title={new Date(nextRun).toLocaleString('en-GB')}>next {new Date(nextRun).toDateString() === new Date().toDateString() ? formatTime(nextRun) : new Date(nextRun).toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit' })}</span>}
    </span> },
  ]
  return (
    <nav className={styles.primary} aria-label="Main navigation">
      {items.map(({ path, label, Icon, status }) => {
        const current = pathname === path || (path === '/' && pathname.startsWith('/inbox/')) || (path === '/sessions' && pathname.startsWith('/s/'))
        return <button key={path} type="button" className={styles.primaryItem} data-on={current || undefined} aria-current={current ? 'page' : undefined}
          onClick={() => {
            if (path === '/schedules' && issues.length) navigate(`/schedules?issue=${encodeURIComponent(issues[0].id)}`, { replace: mobile || current })
            else navigate(path, { replace: mobile })
          }}>
          <Icon size={mobile ? 18 : 14} /><span className={styles.primaryLabel}>{label}</span>{status}
        </button>
      })}
      <h2 className={styles.roomHeading}>Rooms</h2>
      {(rooms ?? [undefined]).map((room) => {
        const id = room?.roomId ?? globalRoomId
        return <RoomLink key={id} room={room} current={id === roomIdFromPath(pathname)} mobile={mobile} now={now} />
      })}
    </nav>
  )
}

function roomDetail(room: RoomSummary | undefined) {
  if (room?.pendingCount) {
    if (room.pendingCount === 1 && room.pendingTaskTitle) {
      return (room.approvals ? 'Needs approval · ' : 'Question · ') + room.pendingTaskTitle
    }
    const counts = [[room.approvals, 'approval'], [room.questions, 'question']] as const
    return 'Waiting · ' + counts.filter(([n]) => n).map(([n, label]) => n + ' ' + label + (n > 1 ? 's' : '')).join(', ')
  }
  if (room?.firstTask) {
    const { mode, title } = room.firstTask
    return ({ scout: 'Scout', review: 'Review', execute: 'Execute' }[mode]) + (title ? ' · ' + title : '') + (room.taskCount > 1 ? ' +' + (room.taskCount - 1) : '')
  }
  if (room?.leadReplying && room.lead) return providerName[room.lead] + ' replying…'
  return room?.lastPreview ?? (room?.lastSeq ? 'New topic' : 'No activity yet')
}

function roomAge(iso: string, now: number) {
  const minutes = Math.floor((now - Date.parse(iso)) / 60000)
  if (minutes < 1) return 'now'
  if (minutes < 60) return minutes + 'm'
  if (minutes < 1440) return Math.floor(minutes / 60) + 'h'
  return Math.floor(minutes / 1440) + 'd'
}

function RoomLink({ room, current, mobile, now }: { room?: RoomSummary; current: boolean; mobile: boolean; now: number }) {
  const id = room?.roomId ?? globalRoomId
  const client = useQueryClient()
  const path = roomPath(id) + (room?.pendingCount ? '?pending=1' : '')
  const label = room?.workspace?.alias ?? 'Global'
  const detail = roomDetail(room)
  const unread = (room?.unread ?? 0) > 0
  return <a href={path} className={`${styles.primaryItem} ${styles.roomItem}`} data-on={current || undefined}
    aria-current={current ? 'page' : undefined} onClick={(e) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
      e.preventDefault()
      // Room 角标可能比 5 秒轮询更早更新，点入时先刷新话题归属和待处理项。
      if (room?.pendingCount) {
        void client.invalidateQueries({ queryKey: ['sessions'] })
        void client.invalidateQueries({ queryKey: ['inbox', false] })
      }
      navigate(path, { replace: mobile })
    }}>
    <span className={styles.roomTop}>
      <span className={styles.roomName}>
        <span className={styles.primaryLabel} title={label}>{label}</span>
        <RoomDraftBadge roomId={id} />
      </span>
      {room && (room.pendingCount > 0 ? <span className={styles.badge} aria-label={room.pendingCount + ' pending'}>{room.pendingCount}</span>
        : room.running ? <Loader2 className={styles.roomSpinner} size={12} role="img" aria-label="Running" aria-hidden={false}><title>Running</title></Loader2>
        : unread ? <span className={styles.roomDot} role="img" aria-label="Unread progress" title="Unread progress" />
        : room.lastEntryAt && <time className={styles.roomTime} dateTime={room.lastEntryAt} title={new Date(room.lastEntryAt).toLocaleString()}>{roomAge(room.lastEntryAt, now)}</time>)}
    </span>
    <span className={styles.roomDetail} data-waiting={!!room?.pendingCount || undefined} title={detail}>{detail}</span>
  </a>
}

function NavigationFooter() {
  return (
    <>
      <RateMeter />
      <nav className={styles.nav}>
        <button type="button" className={styles.navButton} onClick={() => navigate('/workspaces')}>
          <FolderOpen size={14} />
          Projects
        </button>
        <button type="button" className={styles.navButton} onClick={() => navigate('/settings')}>
          <Settings size={14} />
          Settings
        </button>
      </nav>
    </>
  )
}
