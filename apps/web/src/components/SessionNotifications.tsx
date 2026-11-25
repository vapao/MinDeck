import { CheckCircle2, ClipboardList, Hourglass, CircleAlert, X } from 'lucide-react'
import type { Notice as SessionNotice } from '@mindeck/shared'
import { navigate } from '../router'
import styles from './SessionNotifications.module.css'

export function SessionNotifications({ notices, dismiss }: { notices: SessionNotice[]; dismiss: (id: string) => void }) {
  return (
    <div className={styles.stack} aria-label="Notifications" aria-live="polite" aria-relevant="additions text">
      {notices.map((notice) => <Notice key={notice.key} notice={notice} dismiss={dismiss} />)}
    </div>
  )
}

function Notice({ notice, dismiss }: { notice: SessionNotice; dismiss: (id: string) => void }) {
  const Icon = { waiting: Hourglass, completed: CheckCircle2, error: CircleAlert, report: ClipboardList }[notice.kind]
  const title = notice.title.replace(/^(?:✅|⏳|❓|❌|📋|⚠️?)\s+/u, '')
  return (
    <div className={styles.notice}>
      <button type="button" className={styles.open} aria-label={notice.title} onClick={() => { dismiss(notice.key); navigate(notice.path) }}>
        <Icon size={16} aria-hidden="true" />
        <span className={styles.title}>{title}</span>
      </button>
      <button type="button" className={styles.close} aria-label={`Dismiss notification for ${title}`} onClick={(e) => { e.stopPropagation(); dismiss(notice.key) }}><X size={14} /></button>
      <span className={styles.detail}>{notice.body}</span>
    </div>
  )
}
