import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import { ArrowUp, File, LoaderCircle, Paperclip, Square, Star, X } from 'lucide-react'
import { maxAttachmentBytes, maxAttachmentsPerMessage, roomProviders, type Attachment, type RoomConfig, type RoomProvider } from '@mindeck/shared'
import { api } from '../api'
import { providerName } from '../format'
import { readDraft, saveDraft } from '../session/drafts'
import { shownTypes, weekPace } from './RateMeter'
import { showAttachment } from './FilePreview'
import composer from './Composer.module.css'
import styles from '../pages/RoomPage.module.css'

const filesKey = 'draft:room:attachments'
type DraftFile = { key: string; name: string; attachment?: Attachment; error?: string }
function savedFiles(): DraftFile[] {
  const files: Attachment[] = JSON.parse(localStorage.getItem(filesKey) ?? '[]')
  return files.map((a) => ({ key: a.id, name: a.name, attachment: a }))
}

export function RoomComposer({ config, connected, running, onStop, stopping, onSent }: {
  config: RoomConfig; connected: boolean; running: boolean; onStop: () => void; stopping: boolean; onSent: () => void
}) {
  const [text, setText] = useState(() => readDraft('room'))
  const [files, setFiles] = useState(savedFiles)
  const [error, setError] = useState('')
  const [sending, setSending] = useState(false)
  const locked = useRef(false)
  const input = useRef<HTMLTextAreaElement>(null)
  const picker = useRef<HTMLInputElement>(null)
  const [dragging, setDragging] = useState(false)
  const [mention, setMention] = useState<{ start: number; end: number; query: string } | null>(null)
  const [index, setIndex] = useState(0)
  const options = mention ? roomProviders.filter((p) => p.startsWith(mention.query.toLowerCase())) : []
  const enabled = config.enabled
  const toggle = useMutation({ mutationFn: (p: RoomProvider) => api.configureRoom(enabled.includes(p) ? enabled.filter((x) => x !== p) : [...enabled, p]) })
  const usage = useQuery({ queryKey: ['usage'], queryFn: api.getUsage, refetchInterval: 5000 })
  useEffect(() => { saveDraft('room', text) }, [text])
  useEffect(() => {
    const uploaded = files.flatMap((f) => f.attachment ? [f.attachment] : [])
    if (uploaded.length) localStorage.setItem(filesKey, JSON.stringify(uploaded))
    else localStorage.removeItem(filesKey)
  }, [files])
  useEffect(() => {
    const fill = (e: Event) => {
      const d = (e as CustomEvent<{ sessionId: string; text: string }>).detail
      if (d.sessionId !== 'room' || locked.current) return
      setText((prev) => prev ? prev + '\n' + d.text : d.text)
      input.current?.focus()
    }
    window.addEventListener('mindeck:fill-composer', fill)
    return () => window.removeEventListener('mindeck:fill-composer', fill)
  }, [])
  const addFiles = (added: FileList) => {
    if (locked.current) return
    setError('')
    let count = files.length
    for (const file of Array.from(added)) {
      if (count >= maxAttachmentsPerMessage) { setError('Attach up to 5 files per message.'); break }
      if (file.size > maxAttachmentBytes) { setError(`50 MiB limit exceeded: ${file.name}`); continue }
      count++
      const key = crypto.randomUUID()
      setFiles((current) => [...current, { key, name: file.name }])
      api.uploadRoomAttachment(file).then(
        (attachment) => setFiles((current) => current.map((f) => f.key === key ? { ...f, attachment } : f)),
        (err: Error) => setFiles((current) => current.map((f) => f.key === key ? { ...f, error: err.message } : f)),
      )
    }
  }
  const eligible = connected && !sending && !toggle.isPending && files.every((f) => f.attachment) && (!!text.trim() || files.length > 0) &&
    (enabled.length > 0 || /(?:^|\s)@(codex|claude)(?![a-z0-9_-])/i.test(text))
  async function send() {
    if (!eligible || locked.current) return
    locked.current = true
    setSending(true)
    setError('')
    setMention(null)
    try {
      await api.roomMessage({ text: text.trim(), attachmentIds: files.map((f) => f.attachment!.id) })
      // 离开页面期间也可能收到回执。只清除仍属于这次提交的草稿。
      if (readDraft('room') === text) saveDraft('room', '')
      if (localStorage.getItem(filesKey) === JSON.stringify(files.map((f) => f.attachment))) localStorage.removeItem(filesKey)
      setText('')
      setFiles([])
      onSent()
    } catch (err) { setError((err as Error).message) }
    finally { locked.current = false; setSending(false) }
  }
  function syncMention(el: HTMLTextAreaElement) {
    const end = el.selectionStart
    const match = el.value.slice(0, end).match(/(?:^|\s)@([a-z]*)$/i)
    setMention(match ? { start: end - match[1].length - 1, end, query: match[1] } : null)
    setIndex(0)
  }
  function pick(p: RoomProvider) {
    if (!mention) return
    const insert = '@' + p + ' '
    setText(text.slice(0, mention.start) + insert + text.slice(mention.end))
    const caret = mention.start + insert.length
    setMention(null)
    requestAnimationFrame(() => { input.current?.focus(); input.current?.setSelectionRange(caret, caret) })
  }
  function keyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.nativeEvent.isComposing || sending) return
    if (options.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault(); setIndex((i) => (i + (e.key === 'ArrowDown' ? 1 : options.length - 1)) % options.length)
    } else if (options.length && !e.shiftKey && (e.key === 'Tab' || e.key === 'Enter')) {
      e.preventDefault(); pick(options[index] ?? options[0])
    } else if (e.key === 'Escape') setMention(null)
    else if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void send() }
  }
  const hint = error || toggle.error?.message || files.find((f) => f.error)?.error
  return <div className={styles.composer}>
    <div className={styles.members} aria-label="Room members">{roomProviders.map((p) => {
      const windows = Object.values(usage.data ?? {}).filter((u) => u.provider === p && shownTypes.includes(u.rateLimitType))
      const meter = windows.sort((a, b) => b.utilization - a.utilization || Number(weekPace(b) !== null) - Number(weekPace(a) !== null))[0]
      const danger = windows.some((u) => {
        const pace = weekPace(u)
        return u.utilization >= .9 || (pace !== null && u.utilization > pace)
      })
      return <button key={p} type="button" aria-pressed={enabled.includes(p)} disabled={!connected || toggle.isPending || sending} onClick={() => toggle.mutate(p)}
        title={`Toggle ${providerName[p]} for future messages${meter ? ' · ' + meter.rateLimitType : ''}`}>
        {p === config.lead && <Star size={12} />} {providerName[p]} <code data-danger={danger || undefined}>· {meter ? Math.round(meter.utilization * 100) + '%' : '—'}</code>
      </button>
    })}</div>
    {files.length > 0 && <div className={composer.chips}>{files.map((f) => <div key={f.key} className={composer.chip} data-status={f.error ? 'error' : undefined}>
      <button className={composer.chipOpen} disabled={!f.attachment} onClick={() => f.attachment && showAttachment(f.attachment.id, f.name)}>
        {f.attachment || f.error ? <File size={14} /> : <LoaderCircle size={14} className={composer.spinner} />}<code className={composer.chipName}>{f.name}</code>
      </button><button className={composer.chipRemove} aria-label={`Remove ${f.name}`} disabled={sending} onClick={() => setFiles((current) => current.filter((x) => x.key !== f.key))}><X size={14} /></button>
    </div>)}</div>}
    <div className={composer.boxWrap}>
      {options.length > 0 && <div className={composer.mentions} role="listbox" id="room-mentions">{options.map((p, i) =>
        <button key={p} role="option" id={`mention-${p}`} aria-selected={i === index} className={composer.mention} data-active={i === index || undefined} onMouseDown={(e) => e.preventDefault()} onClick={() => pick(p)}>@{p}</button>)}</div>}
      <div className={composer.box} data-dragging={dragging || undefined}
        onDragOver={(e) => { e.preventDefault(); setDragging(e.dataTransfer.types.includes('Files')) }}
        onDragLeave={() => setDragging(false)} onDrop={(e) => { e.preventDefault(); setDragging(false); addFiles(e.dataTransfer.files) }}>
        <textarea ref={input} className={composer.input} rows={2} value={text} readOnly={sending} placeholder="Message Room or @mention a member…" aria-label="Message Room"
          aria-controls={options.length ? 'room-mentions' : undefined} aria-activedescendant={options.length ? 'mention-' + options[index] : undefined}
          onChange={(e) => { setText(e.target.value); syncMention(e.target) }} onKeyDown={keyDown} onBlur={() => setMention(null)}
          onClick={(e) => syncMention(e.currentTarget)} onKeyUp={(e) => { if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) syncMention(e.currentTarget) }}
          onPaste={(e) => { if (e.clipboardData.files.length) { e.preventDefault(); addFiles(e.clipboardData.files) } }} />
        <div className={`${composer.bar} ${styles.composeBar}`}>
          <input ref={picker} type="file" multiple hidden onChange={(e) => { if (e.target.files) addFiles(e.target.files); e.target.value = '' }} />
          <button className={composer.attach} title="Attach files" aria-label="Attach files" disabled={sending || files.length >= maxAttachmentsPerMessage} onClick={() => picker.current?.click()}><Paperclip size={16} /></button>
          <span className={styles.grow} />
          {running && <button className={composer.stop} aria-label="Stop all replies" title="Stop all replies" disabled={!connected || stopping} onClick={onStop}><Square size={12} /></button>}
          <button className={composer.send} aria-label="Send" title="Send" disabled={!eligible} onClick={() => void send()}>{sending ? <LoaderCircle size={16} className={composer.spinner} /> : <ArrowUp size={16} />}</button>
        </div>
      </div>
    </div>
    {hint && <div role="alert" className={styles.error}>{hint}</div>}
  </div>
}
