import { useRef } from 'react'
import { Plus } from 'lucide-react'
import { useAutoHideScrollbar } from '../session/useAutoHideScrollbar'
import { useSessions } from '../session/useSessions'
import { SessionTabs } from '../components/SessionList'
import { openNewSession } from '../components/NewSessionDialog'
import { Loading } from '../components/Loading'
import { NavigationTitle } from '../components/MobileNavigation'
import styles from './SessionListPage.module.css'

// 移动端会话列表（UI 规范 §4 移动），Sessions 顶层页；等你处理的事在 Inbox 页
export function SessionListPage() {
  const list = useRef<HTMLElement>(null)
  useAutoHideScrollbar(list)
  const sessions = useSessions()

  return (
    <div className={styles.page}>
      <header className={styles.brand}>
        <NavigationTitle>Sessions</NavigationTitle>
        <button type="button" className={styles.navButton} onClick={() => openNewSession()} aria-label="New session">
          <Plus size={24} />
        </button>
      </header>
      <main ref={list} className={styles.list}>
        {sessions.isPending ? <Loading label="Loading sessions…" /> : sessions.error ? <div className={styles.error}>{sessions.error.message}</div> : <SessionTabs sessions={sessions.data ?? []} />}
      </main>
    </div>
  )
}
