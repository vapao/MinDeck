import { Check, GitBranch, Square } from 'lucide-react'
import type { TurnEndReason } from '@mindeck/shared'
import { formatTime } from '../format'
import { ReadAloudButton } from './ReadAloud'
import { CopyMessage } from './AssistantMessage'
import { formatElapsed, useElapsed } from './useElapsed'
import styles from './TurnRow.module.css'

export function LiveElapsed({ since }: { since: string }) {
  const sec = useElapsed(since, true)
  return <><span className={styles.separator} aria-hidden="true">·</span>{formatElapsed(sec)}</>
}

/** 一轮进行中：贴在消息流底部的扫光计时 */
export function WorkingRow({ since }: { since: string }) {
  return (
    <div className={styles.row}>
      <span className={styles.shimmer}>Working<LiveElapsed since={since} /></span>
    </div>
  )
}

/** 一轮结束的落款；Hub 重启补记的中断没有用时（durationMs = 0）。reply 是这轮最后一段回复，右侧给复制。 */
export function TurnRow({ reason, durationMs, at, sessionId, reply, onHistory }: { reason: TurnEndReason; durationMs: number; at: string; sessionId: string; reply?: { text: string; seq?: number }; onHistory?: () => void }) {
  const Icon = reason === 'completed' ? Check : Square
  return (
    <div className={styles.row} data-reason={reason}>
      <Icon size={12} />
      <span>
        {reason === 'completed' ? 'Completed' : 'Stopped'}
        {durationMs > 0 && <><span className={styles.separator} aria-hidden="true">·</span>{formatElapsed(Math.round(durationMs / 1000))}</>}
        <span className={styles.separator} aria-hidden="true">·</span>{formatTime(at)}
      </span>
      {reply?.text && <CopyMessage text={reply.text} className={styles.copy} />}
      {reply?.text && reply.seq && <ReadAloudButton reference={{ source: 'session', sessionId, eventSeq: reply.seq }} text={reply.text} className={styles.copy} />}
      {onHistory && <TurnHistoryButton onClick={onHistory} />}
    </div>
  )
}

export function TurnHistoryButton({ onClick }: { onClick: () => void }) {
  return (
    <button type="button" className={styles.copy} onClick={onClick} title="Fork or rewind to the end of this turn">
      <GitBranch size={12} /> Fork / Rewind
    </button>
  )
}

/** 分叉点上的分支链接：源会话里列出从这里分出去的会话，分叉会话里指回来源 */
export function ForkLinks({ label, sessions, onOpen }: { label: string; sessions: { id: string; title: string | null }[]; onOpen: (id: string) => void }) {
  return (
    <div className={`${styles.row} ${styles.wrap}`}>
      <GitBranch size={12} />
      <span>{label}</span>
      {sessions.map((s) => (
        <button key={s.id} type="button" className={styles.link} onClick={() => onOpen(s.id)}>
          {s.title ?? 'New session'}
        </button>
      ))}
    </div>
  )
}
