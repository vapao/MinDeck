import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ArrowUp, File, FolderOpen, SquareTerminal, LoaderCircle, MessageSquarePlus, Paperclip, Square, Sparkles, Star, X } from 'lucide-react'
import { maxAttachmentBytes, maxAttachmentsPerMessage, roomMention, isAcpProvider, roomSpeakers, type Attachment, type RoomConfig, type RoomProvider, type RoomState, type SkillSummary, type Settings } from '@mindeck/shared'
import { api } from '../api'
import { providerName } from '../format'
import { readDraft, saveDraft, saveDraftAttachments } from '../session/drafts'
import { shownTypes, weekPace } from './RateMeter'
import { RoomWorkflows } from './RoomWorkflows'
import { openProjectFinder, openProjectTerminal, showAttachment } from './FilePreview'
import composer from './Composer.module.css'
import styles from '../pages/RoomPage.module.css'

type DraftFile = { key: string; name: string; mimeType: string; attachment?: Attachment; error?: string }
function savedFiles(filesKey: string): DraftFile[] {
  const files: Attachment[] = JSON.parse(localStorage.getItem(filesKey) ?? '[]')
  return files.map((a) => ({ key: a.id, name: a.name, mimeType: a.mimeType, attachment: a }))
}

export function RoomComposer({ roomId, workspace, desktop, hasConversation, roomName, draftKey, config, available, skills, members, deepseek, configuring, onToggle, connected, running, onStop, stopping, onNewTopic, resetting, onSent }: {
  skills: SkillSummary[]; workspace?: string; desktop: boolean; hasConversation: boolean
  roomId: string; roomName: string; draftKey: string; config: RoomConfig; available: RoomProvider[]; members: RoomState['members']; deepseek?: Settings['deepseek']; configuring: boolean; onToggle: (p: RoomProvider) => void
  connected: boolean; running: boolean; onStop: () => void; stopping: boolean; onNewTopic: () => void; resetting: boolean; onSent: () => void
}) {
  const filesKey = `draft:${draftKey}:attachments`
  const [text, setText] = useState(() => readDraft(draftKey))
  const [files, setFiles] = useState(() => savedFiles(filesKey))
  const [error, setError] = useState('')
  const [clarifying, setClarifying] = useState(false)
  const [sending, setSending] = useState(false)
  const locked = useRef(false)
  const input = useRef<HTMLTextAreaElement>(null)
  const picker = useRef<HTMLInputElement>(null)
  const [dragging, setDragging] = useState(false)
  const [mention, setMention] = useState<{ kind: '$' | '@'; start: number; end: number; query: string } | null>(null)
  const [index, setIndex] = useState(0)
  const options = mention?.kind === '$'
    ? skills.filter((s) => s.name.includes(mention.query.toLowerCase())).map((s) => ({ name: s.name, description: s.description, trigger: s.trigger }))
    : mention && available.length ? [...available, 'all'].filter((p) => p.startsWith(mention.query.toLowerCase())).map((name) => ({ name, description: '', trigger: '' })) : []
  const selectedIndex = Math.min(index, Math.max(0, options.length - 1))
  const list = useRef<HTMLDivElement>(null)
  useEffect(() => { list.current?.children[selectedIndex]?.scrollIntoView({ block: 'nearest' }) }, [selectedIndex])
  const enabled = config.enabled
  const usage = useQuery({ queryKey: ['usage'], queryFn: api.getUsage, refetchInterval: 5000 })
  useEffect(() => { saveDraft(draftKey, text) }, [draftKey, text])
  useEffect(() => {
    const uploaded = files.flatMap((f) => f.attachment ? [f.attachment] : [])
    saveDraftAttachments(filesKey, uploaded)
  }, [files, filesKey])
  useEffect(() => {
    const fill = (e: Event) => {
      const d = (e as CustomEvent<{ sessionId: string; text: string }>).detail
      if (d.sessionId !== draftKey || locked.current) return
      setText((prev) => prev ? prev + '\n' + d.text : d.text)
      input.current?.focus()
    }
    window.addEventListener('mindeck:fill-composer', fill)
    return () => window.removeEventListener('mindeck:fill-composer', fill)
  }, [draftKey])
  const addFiles = (added: FileList) => {
    if (locked.current) return
    setError('')
    let count = files.length
    for (const file of Array.from(added)) {
      if (count >= maxAttachmentsPerMessage) { setError('Attach up to 5 files per message.'); break }
      if (file.size > maxAttachmentBytes) { setError(`50 MiB limit exceeded: ${file.name}`); continue }
      count++
      const key = crypto.randomUUID()
      setFiles((current) => [...current, { key, name: file.name, mimeType: file.type }])
      api.uploadRoomAttachment(file).then(
        (attachment) => setFiles((current) => current.map((f) => f.key === key ? { ...f, attachment } : f)),
        (err: Error) => setFiles((current) => current.map((f) => f.key === key ? { ...f, error: err.message } : f)),
      )
    }
  }
  const mentions = text.match(roomMention) ?? []
  const speakers = roomSpeakers(mentions, enabled, available)
  const hasImage = files.some((f) => (f.attachment?.mimeType ?? f.mimeType).startsWith('image/'))
  const imageConflict = speakers.has('deepseek') && hasImage && deepseek?.model === 'deepseek-v4-pro'
  const unavailable = [...speakers].find((p) => !available.includes(p))
  const preflight = unavailable ? providerName[unavailable] + ' is unavailable in Settings.' : imageConflict ? 'DeepSeek Pro does not accept images. Remove the image or deselect DeepSeek.' : ''
  const waitingForSettings = !deepseek && (speakers.has('deepseek') || mentions.some((m) => m.toLowerCase() === '@all'))
  const hasDraft = text.trim() !== '' || files.length > 0
  const eligible = !!config.lead && connected && !sending && !configuring && !preflight && !waitingForSettings && speakers.size > 0 &&
    files.every((f) => f.attachment) && (hasDraft || (clarifying && hasConversation))
  async function send() {
    if (!eligible || locked.current) return
    locked.current = true
    setSending(true)
    setError('')
    setMention(null)
    try {
      await api.roomMessage(roomId, { text: text.trim(), ...(clarifying && { workflow: 'clarify' }), attachmentIds: files.map((f) => f.attachment!.id) })
      // 离开页面期间也可能收到回执。只清除仍属于这次提交的草稿。
      if (readDraft(draftKey) === text) saveDraft(draftKey, '')
      if (localStorage.getItem(filesKey) === JSON.stringify(files.map((f) => f.attachment))) saveDraftAttachments(filesKey, [])
      setText(readDraft(draftKey))
      setFiles(savedFiles(filesKey))
      setClarifying(false)
      onSent()
    } catch (err) { setError((err as Error).message) }
    finally { locked.current = false; setSending(false) }
  }
  function syncMention(el: HTMLTextAreaElement) {
    const end = el.selectionStart
    const before = el.value.slice(0, end)
    const skill = before.match(/^\$([a-z0-9_-]*)$/i)
    const member = before.match(/(?:^|\s)@([a-z-]*)$/i)
    if (skill) setMention({ kind: '$', start: 0, end: el.value.match(/^\$[a-z0-9_-]*/i)![0].length, query: skill[1] })
    else setMention(member ? { kind: '@', start: end - member[1].length - 1, end, query: member[1] } : null)
    setIndex(0)
  }
  function openSkills() {
    const rest = text.replace(/^\$\S*\s*/, '')
    setText(rest ? '$ ' + rest : '$')
    setMention({ kind: '$', start: 0, end: 1, query: '' })
    setIndex(0)
    requestAnimationFrame(() => { input.current?.focus(); input.current?.setSelectionRange(1, 1) })
  }
  function pick(name: string) {
    if (!mention) return
    const insert = mention.kind + name + ' '
    setText(text.slice(0, mention.start) + insert + text.slice(mention.end).trimStart())
    const caret = mention.start + insert.length
    setMention(null)
    requestAnimationFrame(() => { input.current?.focus(); input.current?.setSelectionRange(caret, caret) })
  }
  function keyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.nativeEvent.isComposing || sending) return
    if (options.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault(); setIndex((i) => (i + (e.key === 'ArrowDown' ? 1 : options.length - 1)) % options.length)
    } else if (options.length && !e.shiftKey && (e.key === 'Tab' || e.key === 'Enter')) {
      e.preventDefault(); pick(options[selectedIndex].name)
    } else if (e.key === 'Escape') setMention(null)
    else if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void send() }
  }
  const hint = preflight || error || files.find((f) => f.error)?.error
  return <div className={styles.composer}>
    <div className={styles.members} aria-label="Room members">{available.map((p) => {
      const windows = Object.values(usage.data ?? {}).filter((u) => u.provider === p && (isAcpProvider(p) || shownTypes.includes(u.rateLimitType)))
      const meter = windows.sort((a, b) => b.utilization - a.utilization || Number(weekPace(b) !== null) - Number(weekPace(a) !== null))[0]
      const danger = windows.some((u) => {
        const pace = weekPace(u)
        return u.utilization >= .9 || (pace !== null && u.utilization > pace)
      })
      return <button key={p} type="button" aria-pressed={enabled.includes(p)} disabled={!connected || configuring || sending} onClick={() => onToggle(p)}
        title={`Toggle ${providerName[p]} for future messages${meter ? ' · ' + meter.rateLimitType : ''}`}>
        {p === config.lead && <Star size={11} className={styles.leadStar} />}
        <span className={members[p]?.status === 'running' ? styles.shimmer : undefined}>{providerName[p]}</span>
        {meter && <code data-danger={danger || undefined}>{Math.round(meter.utilization * 100)}%</code>}
      </button>
    })}</div>
    {clarifying && <button type="button" className={composer.mode} disabled={sending} aria-label="Cancel Clarify mode"
      onClick={() => { setClarifying(false); input.current?.focus() }}>Mode: Clarify <X size={12} /></button>}
    {files.length > 0 && <div className={composer.chips}>{files.map((f) => <div key={f.key} className={composer.chip} data-status={f.error ? 'error' : undefined}>
      <button className={composer.chipOpen} disabled={!f.attachment} onClick={() => f.attachment && showAttachment(f.attachment.id, f.name)}>
        {f.attachment || f.error ? <File size={14} /> : <LoaderCircle size={14} className={composer.spinner} />}<code className={composer.chipName}>{f.name}</code>
      </button><button className={composer.chipRemove} aria-label={`Remove ${f.name}`} disabled={sending} onClick={() => setFiles((current) => current.filter((x) => x.key !== f.key))}><X size={14} /></button>
    </div>)}</div>}
    <div className={composer.boxWrap}>
      {mention && (options.length > 0 || mention.kind === '$') && <div ref={list} className={composer.mentions} role="listbox" id="room-mentions" aria-label={mention.kind === '$' ? 'Skills' : 'Room members'}>
        {options.length === 0 && <div className={composer.mentionEmpty}>No matching skills</div>}
        {options.map((option, i) => <button key={option.name} role="option" id={`room-choice-${i}`} aria-selected={i === selectedIndex}
          className={composer.mention} data-active={i === selectedIndex || undefined} onMouseDown={(e) => e.preventDefault()} onMouseEnter={() => setIndex(i)} onClick={() => pick(option.name)}>
          <code className={composer.mentionName}>{mention.kind}{option.name}</code>
          {option.description && <span className={composer.mentionDesc} title={option.description}>{option.description}</span>}
          {option.trigger && <small className={composer.trigger}>{option.trigger === 'auto' ? 'Auto' : 'Manual'}</small>}
        </button>)}</div>}
      <div className={composer.box} data-dragging={dragging || undefined}
        onDragOver={(e) => { e.preventDefault(); setDragging(e.dataTransfer.types.includes('Files')) }}
        onDragLeave={() => setDragging(false)} onDrop={(e) => { e.preventDefault(); setDragging(false); addFiles(e.dataTransfer.files) }}>
        <textarea ref={input} className={composer.input} rows={1} value={text} readOnly={sending} placeholder="Message Room or @mention…" aria-label={`Message ${roomName} Room`}
          aria-controls={options.length ? 'room-mentions' : undefined} aria-activedescendant={options.length ? 'room-choice-' + selectedIndex : undefined}
          onChange={(e) => { setText(e.target.value); syncMention(e.target) }} onKeyDown={keyDown} onBlur={() => setMention(null)}
          onClick={(e) => syncMention(e.currentTarget)} onKeyUp={(e) => { if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) syncMention(e.currentTarget) }}
          onPaste={(e) => { if (e.clipboardData.files.length) { e.preventDefault(); addFiles(e.clipboardData.files) } }} />
        <div className={`${composer.bar} ${styles.composeBar}`}>
          <input ref={picker} type="file" multiple hidden onChange={(e) => { if (e.target.files) addFiles(e.target.files); e.target.value = '' }} />
          <button className={composer.attach} title="Attach files" aria-label="Attach files" disabled={sending || files.length >= maxAttachmentsPerMessage} onClick={() => picker.current?.click()}><Paperclip size={15} /></button>
          <button type="button" className={composer.attach} title="Use a skill" aria-label="Use a skill" disabled={sending} onClick={openSkills}><Sparkles size={15} /></button>
          <RoomWorkflows running={running} roomId={roomId} project={!!workspace} available={available} config={config} hasConversation={hasConversation}
            disabled={!connected || !config.lead || sending || configuring || resetting}
            onClarify={() => { setClarifying(true); input.current?.focus() }} onStarted={() => { setClarifying(false); onSent() }} />
          {desktop && workspace && <>
            <button type="button" className={composer.fresh} onClick={() => openProjectFinder(workspace)} aria-label="Open in Finder" title="Open this project folder in Finder"><FolderOpen size={16} /></button>
            <button type="button" className={composer.fresh} onClick={() => openProjectTerminal(workspace)} aria-label="Open in Terminal" title="Open a terminal in this project"><SquareTerminal size={16} /></button>
          </>}
          <button type="button" className={composer.fresh} aria-label="New topic"
            title={running ? 'Wait for Room members to finish' : 'Start a new topic in this Room'} disabled={!connected || running || resetting}
            onClick={onNewTopic}><MessageSquarePlus size={16} /></button>
          {running && !hasDraft && !clarifying ? (
            <button className={composer.stop} aria-label="Stop all replies" title="Stop all replies" disabled={!connected || stopping} onClick={onStop}><Square size={12} /></button>
          ) : (
            <button className={composer.send} aria-label="Send" title="Send" disabled={!eligible} onClick={() => void send()}>{sending ? <LoaderCircle size={16} className={composer.spinner} /> : <ArrowUp size={16} />}</button>
          )}
        </div>
      </div>
    </div>
    {hint && <div role="alert" className={styles.error}>{hint}</div>}
  </div>
}
