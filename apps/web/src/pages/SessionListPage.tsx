import { useRef } from 'react'
import { Plus } from 'lucide-react'
import { useAutoHideScrollbar } from '../session/useAutoHideScrollbar'
import { useSessions } from '../session/useSessions'
import { SessionTabs } from '../components/SessionList'
import { openNewSession } from '../components/NewSessionDialog'
import { Loading } from '../components/Loading'
import { NavigationTitle } from '../components/MobileNavigation'
import styles from './SessionListPage.module.css'

export function SessionListPage() {
  const list = useRef<HTMLDivElement>(null)
  useAutoHideScrollbar(list)
  const sessions = useSessions()

  return (
    <div className={styles.page}>
      <header className={styles.brand}>
        <h1 className={styles.title}><NavigationTitle>Sessions</NavigationTitle></h1>
        <button type="button" className={styles.navButton} onClick={() => openNewSession()} aria-label="New session">
          <Plus size={24} /><span>New session</span>
        </button>
      </header>
      <div ref={list} className={styles.list}>
        {sessions.isPending ? <Loading label="Loading sessions…" /> : sessions.error ? <div className={styles.error}>{sessions.error.message}</div> : <SessionTabs sessions={sessions.data ?? []} />}
      </div>
    </div>
  )
}
