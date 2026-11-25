import { RoomDraftBadge } from './components/RoomDraftBadge'
import { useRef, type ReactNode } from 'react'
import { globalRoomId, type RoomSummary } from '@mindeck/shared'
import { useQuery } from '@tanstack/react-query'
import { Bell, CalendarClock, LockKeyhole, ConciergeBell, FolderOpen, Inbox, ListTodo, MessageSquare, MessagesSquare, Plus, Settings } from 'lucide-react'
import { api, readRetry } from './api'
import { formatTime } from './format'
import { useAutoHideScrollbar } from './session/useAutoHideScrollbar'
import { isTabPath, navigate, roomIdFromPath, roomPath, usePathname } from './router'
import { useMediaQuery } from './session/useMediaQuery'
import { useSessions } from './session/useSessions'
import { inboxCount, useInbox } from './session/useInbox'
import { notificationsSupported, useNotificationPermission, useNotifications, useScreenLock } from './session/useNotifications'
import { SessionTabs } from './components/SessionList'
import { SessionNotifications } from './components/SessionNotifications'
import { UpdateNotice } from './components/UpdateNotice'
import { Loading } from './components/Loading'
import { useMarkSeen } from './session/seen'
import { MobileNavigation } from './components/MobileNavigation'
import { RateMeter } from './components/RateMeter'
import { useResizable } from './components/Resizer'
import { NewSessionHost, openNewSession } from './components/NewSessionDialog'
import { SessionListPage } from './pages/SessionListPage'
import { RoomPage } from './pages/RoomPage'
import { SessionPage } from './pages/SessionPage'
import { WorkspacesPage } from './pages/WorkspacesPage'
import { SettingsPage } from './pages/SettingsPage'
import { SchedulesPage } from './pages/SchedulesPage'
import { InboxPage } from './pages/InboxPage'
import { hasUnseenBrief, StewardPage, useSteward } from './pages/StewardPage'
import { TodosPage, useTodos } from './pages/TodosPage'
import { TodoHost } from './components/TodoDialog'
import styles from './App.module.css'

// 新建会话是全局弹窗，不占路由。路由：/steward 管家、/ 与 /inbox/:kind/:id Inbox、/sessions 会话列表（手机；桌面在侧栏）、/todos 待办、/s/:id 会话页、/workspaces 项目、/schedules 定时任务、/settings 设置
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
  const pending = inboxCount(inbox.data)
  const primary = <PrimaryNavigation pathname={pathname} mobile={!desktop} pending={pending} rooms={rooms.data} />
  const page = sessionId ? <SessionPage sessionId={sessionId} requests={inbox.data?.requests} /> : roomId ? <RoomPage key={roomId} roomId={roomId} rooms={rooms} /> : pathname === '/workspaces' ? <WorkspacesPage /> : pathname === '/schedules' ? <SchedulesPage /> : pathname === '/todos' ? <TodosPage /> : pathname === '/settings' ? <SettingsPage /> : pathname === '/steward' ? <StewardPage /> : pathname === '/sessions' && !desktop ? <SessionListPage /> : <InboxPage />

  return (
    <>
      {desktop ? (
        <div className={styles.shell}>
          <Sidebar primary={primary} activeId={sessionId} screenLock={screenLock} />
          <main className={styles.main} data-chat={sessionId || roomId ? '' : undefined}>{page}</main>
        </div>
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

function Sidebar({ activeId, screenLock, primary }: { activeId?: string; screenLock: ReturnType<typeof useScreenLock>; primary: ReactNode }) {
  const list = useRef<HTMLDivElement>(null)
  useAutoHideScrollbar(list)
  const sessions = useSessions()
  const notify = useNotificationPermission()
  const { width, handle } = useResizable('sidebar', 280, 220, 480, 'left')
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
      <div ref={list} className={styles.sidebarList}>
        {sessions.isPending ? <Loading label="Loading sessions…" /> : <SessionTabs sessions={sessions.data ?? []} activeId={activeId} />}
      </div>
      {/* 正在看某个会话时，新建默认落在同一项目 */}
      <button type="button" className={styles.newButton} onClick={() => openNewSession(sessions.data?.find((s) => s.id === activeId)?.cwd)}>
        <Plus size={16} />
        New session
      </button>
      <NavigationFooter />
    </aside>
  )
}

function PrimaryNavigation({ pathname, mobile, pending, rooms }: {
  pathname: string; mobile: boolean; pending: number; rooms?: RoomSummary[]
}) {
  const unseenBrief = hasUnseenBrief(useSteward().data)
  const todos = useTodos(false).data?.length ?? 0
  const schedules = useQuery({ queryKey: ['schedules'], queryFn: api.listSchedules, refetchInterval: 30_000 })
  const nextRun = schedules.data?.map((s) => (s.enabled ? s.nextRunAt : null)).filter((at): at is string => !!at).sort()[0]
  const items = [
    { path: '/steward', label: 'Steward', Icon: ConciergeBell, status: unseenBrief && pathname !== '/steward' && <span className={styles.dot} title="New brief" /> },
    { path: '/', label: 'Inbox', Icon: Inbox, status: pending > 0 && <span className={styles.badge}>{pending}</span> },
    { path: '/todos', label: 'Todos', Icon: ListTodo, status: todos > 0 && <span className={styles.hint}>{todos} open</span> },
    ...(mobile ? [{ path: '/sessions', label: 'Sessions', Icon: MessageSquare, status: null }] : []),
    { path: '/schedules', label: 'Automations', Icon: CalendarClock, status: nextRun && <span className={styles.hint} title={new Date(nextRun).toLocaleString('en-GB')}>next {new Date(nextRun).toDateString() === new Date().toDateString() ? formatTime(nextRun) : new Date(nextRun).toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit' })}</span> },
  ]
  function roomLink(id: string, label: string, summary?: RoomSummary) {
    const path = roomPath(id)
    const current = pathname === path
    return <a key={id} href={path} className={styles.primaryItem} data-project={id !== globalRoomId || undefined}
      data-on={current || undefined} aria-current={current ? 'page' : undefined} onClick={(e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
        e.preventDefault()
        navigate(path, { replace: mobile })
      }}>
      {id === globalRoomId && <MessagesSquare size={mobile ? 18 : 14} />}
      <span className={styles.primaryLabel} title={label}>{label}</span>
      <RoomDraftBadge roomId={id} />
      {summary && (summary.pendingCount > 0 ? <span className={styles.badge}>{summary.pendingCount}</span> :
        summary.running && <span className={styles.roomRunning} title="Room active" />)}
    </a>
  }
  return (
    <nav className={styles.primary} aria-label="Main navigation">
      {items.map(({ path, label, Icon, status }) => {
        const current = pathname === path || (path === '/' && pathname.startsWith('/inbox/'))
        return <button key={path} type="button" className={styles.primaryItem} data-on={current || undefined} aria-current={current ? 'page' : undefined}
          onClick={() => navigate(path, { replace: mobile })}>
          <Icon size={mobile ? 18 : 14} /><span className={styles.primaryLabel}>{label}</span>{status}
        </button>
      })}
      {roomLink(globalRoomId, 'Room', rooms?.find((r) => r.roomId === globalRoomId))}
      {rooms?.map((r) => r.workspace && roomLink(r.roomId, r.workspace.alias, r))}
    </nav>
  )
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
