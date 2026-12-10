import { File } from 'lucide-react'
import { baseMimeType, formatAttachmentSize, roomMention, type Attachment, type InlineWorkflow, type MessageSource } from '@mindeck/shared'
import { api } from '../api'
import { isOutputImagePath, showAttachment, showImages } from './FilePreview'
import { CopyMessage } from './AssistantMessage'
import { coordinateGitLabels, coordinateStopLabels, formatTime, providerName } from '../format'
import { splitRefs } from '../refs'
import { navigate } from '../router'
import styles from './UserMessage.module.css'

function isImageAttachment(attachment: Attachment) {
  const mime = baseMimeType(attachment.mimeType)
  return mime.startsWith('image/') || (mime === 'application/octet-stream' && isOutputImagePath(attachment.name))
}

export function MessageAttachments({ attachments }: { attachments: Attachment[] }) {
  if (!attachments.length) return null
  const imageAttachments = attachments.filter(isImageAttachment)
  const images = imageAttachments.map(({ id, name }) => ({ url: api.attachmentUrl(id), name, downloadUrl: api.attachmentUrl(id, true) }))
  return (
    <div className={styles.images}>
      {attachments.map((a) => isImageAttachment(a) ? (
        <button key={a.id} type="button" className={styles.thumb} title={a.name} onClick={() => showImages(images, imageAttachments.indexOf(a))}>
          <img src={api.attachmentUrl(a.id)} alt={a.name} loading="lazy" />
        </button>
      ) : (
        <button key={a.id} type="button" className={styles.attachment} title={a.name} onClick={() => showAttachment(a.id, a.name)}>
          <File size={15} /><code>{a.name}</code><small>{formatAttachmentSize(a.size)}</small>
        </button>
      ))}
    </div>
  )
}

/** skill：开头 $name 已确认是 skill 时传入，渲染成标签 */
export function UserMessage({ text, attachments, source, workflow, at, skill, room }: { text: string; attachments: Attachment[]; source?: MessageSource; workflow?: InlineWorkflow; at: string; skill?: string; room?: boolean }) {
  const config = workflow?.kind === 'coordinate' ? workflow.config : undefined
  const label = config
    ? ['Coordinate', coordinateStopLabels[config.stopAt], config.stopAt === 'execute' && coordinateGitLabels[config.gitPolicy ?? 'keep']].filter(Boolean).join(' · ')
    : workflow?.kind === 'clarify' ? 'Clarify' : 'Simplify project'
  const body = config?.constraints ? `${text}\n\nConstraints: ${config.constraints}` : text
  return (
    <div className={styles.row}>
      <div className={styles.meta}>
        <div className={styles.actions}>
          {body && <CopyMessage text={body} className={styles.copy} />}
        </div>
        {source?.kind === 'session' ? (
          <span className={styles.sender}>
            <span className={styles.from}>From </span>{providerName[source.provider]}<span className={styles.separator} aria-hidden="true">·</span>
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
        ) : <span className={styles.sender}>{source?.kind === 'user' ? 'You' : source?.kind === 'system' ? 'MinDeck' : 'Message'}</span>}
        <span className={styles.time}><span className={styles.separator} aria-hidden="true">·</span>{formatTime(at)}</span>
      </div>
      <div className={styles.bubble}>
        {workflow && <span className={styles.workflow}>{label}</span>}
        <MessageAttachments attachments={attachments} />
        {body && (
          <div className={styles.text}>
            {room && skill && <span className={styles.skill}>${skill}</span>}
            {room ? (skill ? body.slice(skill.length + 1) : body).split(roomMention).map((part, i) =>
              i % 2 ? <span key={i} className={styles.skill}>{part}</span> : part) : splitRefs(body, skill).map((s, i) => {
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
