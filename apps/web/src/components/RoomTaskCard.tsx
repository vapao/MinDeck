import { useState } from 'react'
import { ArrowUpRight, FileDiff, Search, Terminal } from 'lucide-react'
import { getEffortOptions, type RoomEntry, type Session, type Workspace } from '@mindeck/shared'
import { formatRoomModel, providerName } from '../format'
import { navigate } from '../router'
import { MessageAttachments } from './UserMessage'
import { AssistantMessage } from './AssistantMessage'
import { LiveElapsed } from './TurnRow'
import { formatElapsed } from './useElapsed'
import styles from '../pages/RoomPage.module.css'

type Props = { draftKey: string; start?: RoomEntry<'task.started'>; end?: RoomEntry<'task.completed'>; worker?: Session; pending: boolean; project?: Workspace | null; showProject: boolean; onChanges: (project: Workspace) => void }

export function RoomTaskCard({ draftKey, start, end, worker, pending, project, showProject, onChanges }: Props) {
  const entry = start ?? end!
  const { provider } = entry
  const model = end?.model ?? start?.model ?? null
  const modelLabel = provider && formatRoomModel(provider, model)
  const effort = end?.payload.effort ?? start?.payload.effort
  const effortLabel = provider && effort && getEffortOptions(provider, model).find(o => o.value === effort)?.label
  const description = [provider && providerName[provider], model, effortLabel && `Configured effort: ${effortLabel}`].filter(Boolean).join(' · ')
  const id = entry.sessionId!
  const execute = entry.payload.mode === 'execute'
  const alias = project?.alias ?? entry.payload.alias
  const changesLabel = `View all current changes in ${alias}`
  const [expanded, setExpanded] = useState(false)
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
      {execute ? <Terminal size={14} /> : <Search size={14} />}
      <strong>{{ scout: 'Scout', execute: 'Execute', review: 'Review' }[entry.payload.mode]}</strong>
      {showProject && <span className={styles.alias} title={alias}>{alias}</span>}
      {provider && <code className={styles.identity} title={description} aria-label={description}>
        {providerName[provider]}
        {modelLabel && <span className={styles.replyModel}>{modelLabel.startsWith('GPT-')
          ? <><span className={styles.modelPrefix}>GPT-</span>{modelLabel.slice(4)}</> : modelLabel}</span>}
        {effortLabel && <span>{effortLabel}</span>}
      </code>}
      <span className={styles.status} data-status={status}>
        <span className={status === 'running' ? styles.shimmer : undefined}>
          {label}{status === 'running' && start && <LiveElapsed since={start.createdAt} />}
          {durationMs > 0 && <><span className={styles.separator} aria-hidden="true">·</span>{formatElapsed(Math.round(durationMs / 1000))}</>}
        </span>
      </span>
    </header>
    {title && <strong className={styles.taskHeading}>{title}</strong>}
    {!title && !expanded && goal && <strong className={styles.goalPreview}>{goal}</strong>}
    {!expanded && reason && <p className={styles.failurePreview}>{reason}</p>}
    {end?.payload.attachments && <MessageAttachments attachments={end.payload.attachments} />}
    {expanded && <div className={styles.taskBody}>
      {summary && <AssistantMessage sessionId={id} draftKey={draftKey} text={summary} streaming={false} />}
      {detailGoal && (summary ? <details><summary>Task instructions</summary><p>{detailGoal}</p></details> : <p>{detailGoal}</p>)}
    </div>}
    <div className={styles.actions}>
      {execute && project && <button type="button" onClick={() => onChanges(project)}
        title={changesLabel} aria-label={changesLabel}><FileDiff size={14} />Changes</button>}
      {(summary || detailGoal) && <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {summary ? (expanded ? 'Hide report' : 'Report') : (expanded ? 'Hide details' : 'Details')}
      </button>}
      <button type="button" className={styles.openSession} aria-label="Open session" title="Open session" onClick={() => navigate('/s/' + id)}><span>Open session</span> <ArrowUpRight size={14} /></button>
    </div>
    {execute && !project && <div className={styles.changesHint}>This project is no longer available.</div>}
  </article>
}
