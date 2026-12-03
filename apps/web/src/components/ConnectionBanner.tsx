import { useEffect, useState } from 'react'
import { retryStreams } from '../session/streamConnection'
import type { StreamState } from '../session/useSessionStream'
import styles from './ConnectionBanner.module.css'

export function ConnectionBanner({ connection, replayed }: Pick<StreamState, 'connection' | 'replayed'>) {
  if (connection === 'reconnecting') return <ConnectionPill key="offline" replayed={0} />
  if (connection === 'open' && replayed) return <ConnectionPill key="replayed" replayed={replayed} />
  return null
}

function ConnectionPill({ replayed }: { replayed: number }) {
  const reconnecting = replayed === 0
  const [visible, setVisible] = useState(!reconnecting)
  useEffect(() => {
    const timer = setTimeout(() => setVisible(reconnecting), reconnecting ? 1500 : 2000)
    return () => clearTimeout(timer)
  }, [reconnecting])

  if (!visible) return null
  return (
    <div className={styles.pill}>
      <span className={styles.label} role="status">
        {reconnecting ? 'Reconnecting…' : `Replayed ${replayed} ${replayed === 1 ? 'event' : 'events'}`}
      </span>
      {reconnecting && <button type="button" className={styles.retry} onClick={retryStreams}>Retry</button>}
    </div>
  )
}
