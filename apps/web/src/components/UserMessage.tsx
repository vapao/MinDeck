import type { Attachment, MessageSource } from '@mindeck/shared'
import { GitBranch } from 'lucide-react'
import { api } from '../api'
import { showImage } from './FilePreview'
import { CopyMessage } from './AssistantMessage'
import { formatTime, providerName } from '../format'
import { splitRefs } from '../refs'
import { navigate } from '../router'
import styles from './UserMessage.module.css'

/** skill：开头 $name 已确认是 skill 时传入，渲染成标签 */
export function UserMessage({ text, attachments, source, at, skill, onRewind }: { text: string; attachments: Attachment[]; source?: MessageSource; at: string; skill?: string; onRewind?: () => void }) {
  return (
    <div className={styles.row}>
      <div className={styles.meta}>
        {text && <CopyMessage text={text} className={styles.rewind} />}
        {onRewind && (
          <button type="button" className={styles.rewind} onClick={onRewind} title="Fork or rewind to before this message">
            <GitBranch size={12} /> Rewind
          </button>
        )}
        {source?.kind === 'session' ? (
          <span className={styles.sender}>
            From {providerName[source.provider]} ·{' '}
            <a
              className={styles.sourceLink}
              href={`/s/${source.sessionId}`}
              title={`Session ${source.sessionId} · ${source.title ?? 'Untitled session'}`}
              onClick={(e) => {
                if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
                e.preventDefault()
                navigate(`/s/${source.sessionId}`)
              }}
            >#{source.title ?? source.sessionId.slice(0, 8)}</a>
          </span>
        ) : <span>{source?.kind === 'user' ? 'You' : source?.kind === 'system' ? 'MinDeck' : 'Message'}</span>}
        <span>· {formatTime(at)}</span>
      </div>
      <div className={styles.bubble}>
        {attachments.length > 0 && (
          <div className={styles.images}>
            {attachments.map((a) => (
              <button key={a.id} type="button" className={styles.thumb} title={a.name} onClick={() => showImage(api.attachmentUrl(a.id), a.name)}>
                <img src={api.attachmentUrl(a.id)} alt={a.name} loading="lazy" />
              </button>
            ))}
          </div>
        )}
        {text && (
          <div className={styles.text}>
            {splitRefs(text, skill).map((s, i) => {
              if (s.kind === 'text') return s.text
              if (s.kind === 'session') return (
                <a
                  key={i}
                  className={styles.file}
                  href={`/s/${s.id}`}
                  title={`Session ${s.id}`}
                  onClick={(e) => {
                    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
                    e.preventDefault()
                    navigate(`/s/${s.id}`)
                  }}
                >#{s.title}</a>
              )
              return <span key={i} className={s.kind === 'skill' ? styles.skill : styles.file}>{s.text}</span>
            })}
          </div>
        )}
      </div>
    </div>
  )
}
