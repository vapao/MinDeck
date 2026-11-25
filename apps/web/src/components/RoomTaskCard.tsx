import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ArrowUpRight, FileDiff, Search, Terminal } from 'lucide-react'
import type { RoomEntry, Session } from '@mindeck/shared'
import { formatTime } from '../format'
import { api } from '../api'
import { navigate } from '../router'
import { useDiscardChange } from './ChangesPanel'
import { showDiff } from './FilePreview'
import { ContentDialog } from './Dialog'
import { AssistantMessage } from './AssistantMessage'
import { LiveElapsed } from './TurnRow'
import { formatElapsed } from './useElapsed'
import { roomBusy } from '../session/useRoomStream'
import styles from '../pages/RoomPage.module.css'

type Props = { draftKey: string; start?: RoomEntry<'task.started'>; end?: RoomEntry<'task.completed'>; worker?: Session; pending: boolean; sidebar?: boolean; sessionAvailable?: boolean }

export function RoomTaskCard({ draftKey, start, end, worker, pending, sidebar = false, sessionAvailable = true }: Props) {
  const entry = start ?? end!
  const id = entry.sessionId!
  const scout = entry.payload.mode === 'scout'
  const [open, setOpen] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const target = { sessionId: id }
  const changesEnabled = !scout && sessionAvailable && (!sidebar || open)
  const changes = useQuery({ enabled: changesEnabled, queryKey: ['changes', target], queryFn: () => api.listChanges(target), refetchInterval: roomBusy(worker) ? 10_000 : false })
  const { refetch } = changes
  useEffect(() => { if (end && !sidebar && changesEnabled) void refetch() }, [end, sidebar, changesEnabled, refetch])
  const files = changes.data?.files ?? []
  const discard = useDiscardChange(target, files, roomBusy(worker))
  const status = end?.payload.outcome ?? (pending || worker?.status === 'waiting_user' ? 'waiting' : 'running')
  const label = { completed: 'Completed', failed: 'Failed', interrupted: 'Interrupted', waiting: 'Waiting for you', running: 'Running' }[status]
  const durationMs = start && end ? Date.parse(end.createdAt) - Date.parse(start.createdAt) : 0
  const title = start?.payload.title
  const goal = start?.payload.goal
  const summary = end?.payload.summary
  const detailGoal = goal !== title ? goal : undefined
  const reason = status === 'failed' || status === 'interrupted' ? summary?.trim().split('\n', 1)[0] : undefined
  return <article className={styles.task} data-status={status}>
    <header className={styles.cardHead}>
      {scout ? <Search size={14} /> : <Terminal size={14} />}
      <strong>{scout ? 'Scout' : 'Execute'}</strong><span className={styles.alias}>{entry.payload.alias}</span>
      <code className={styles.identity}>{entry.provider}</code>
      <span className={styles.status} data-status={status}>
        <span className={status === 'running' ? styles.shimmer : undefined}>
          {label}{status === 'running' && start && <LiveElapsed since={start.createdAt} />}
          {durationMs > 0 && <><span className={styles.separator} aria-hidden="true">·</span>{formatElapsed(Math.round(durationMs / 1000))}</>}
        </span>
      </span>
    </header>
    <div className={styles.taskBody}>
      {title && <strong>{title}</strong>}
      {!title && !expanded && goal && <strong className={styles.goalPreview}>{goal}</strong>}
      {!expanded && reason && <p className={styles.failurePreview}>{reason}</p>}
      {expanded && detailGoal && <p>{detailGoal}</p>}
      {expanded && summary && <AssistantMessage sessionId={id} draftKey={draftKey} text={summary} streaming={false} />}
    </div>
    {sidebar && <time className={styles.taskTime} dateTime={(end ?? entry).createdAt} title={(end ?? entry).createdAt}>{formatTime((end ?? entry).createdAt)}</time>}
    <div className={styles.actions}>
      {(summary || detailGoal) && <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {summary ? (expanded ? 'Hide report' : 'Report') : (expanded ? 'Hide details' : 'Details')}
      </button>}
      {!scout && (sidebar || files.length > 0) && <button disabled={!sessionAvailable} onClick={() => setOpen(true)}><FileDiff size={14} />Changes{!sidebar && ` (${files.length})`}</button>}
      <button disabled={!sessionAvailable} title={sessionAvailable ? undefined : 'Session deleted'} onClick={() => navigate('/s/' + id)}>Open session <ArrowUpRight size={14} /></button>
    </div>
    {open && <ContentDialog title={`Changes · ${entry.payload.alias}`} onClose={() => setOpen(false)}>
      <div className={styles.changedFiles}>
        {changes.error ? changes.error.message : !changes.data ? 'Loading changes…' : !changes.data.git ? 'Not a Git repository' : !files.length ? 'Working tree clean' :
          files.map((f) => <button key={f.path} onClick={() => showDiff(target, f.path, discard)}><code>{f.path}</code><small>{f.status}</small></button>)}
      </div>
    </ContentDialog>}
  </article>
}
