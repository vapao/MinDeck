import { TerminalButton } from './TerminalButton'
import { useOverlay } from './useOverlay'
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ArrowUp, File, Folder, LoaderCircle, MessageSquarePlus, Paperclip, Square, Sparkles, Star, Users, X } from 'lucide-react'
import { maxAttachmentBytes, maxAttachmentsPerMessage, roomMention, isAcpProvider, roomSpeakers, type Attachment, type RoomConfig, type RoomProvider, type RoomReviewBody, type RoomState, type SkillSummary, type Settings } from '@mindeck/shared'
import { api } from '../api'
import { providerName } from '../format'
import { readDraft, saveDraft, saveDraftAttachments } from '../session/drafts'
import { shownTypes, weekPace } from './RateMeter'
import { RoomWorkflows } from './RoomWorkflows'
import { showAttachment, useRoomImageUpload } from './FilePreview'
import modal from './Dialog.module.css'
import review from './ReviewPanel.module.css'
import composer from './Composer.module.css'
import styles from '../pages/RoomPage.module.css'

type Choice =
  | { kind: 'member' | 'file' | 'directory'; name: string }
  | { kind: 'skill'; name: string; description: string; trigger: SkillSummary['trigger'] }

type DraftFile = { key: string; name: string; mimeType: string; attachment?: Attachment; error?: string }
function savedFiles(filesKey: string): DraftFile[] {
  const files: Attachment[] = JSON.parse(localStorage.getItem(filesKey) ?? '[]')
  return files.map((a) => ({ key: a.id, name: a.name, mimeType: a.mimeType, attachment: a }))
}

export function RoomComposer({ roomId, topicId, workspace, desktop, hasConversation, lastResponder, roomName, draftKey, config, available, skills, members, settings, configuring, onToggle, connected, running, tasksRunning, onStop, stopping, onNewTopic, topicBusy, resetting, onSent }: {
  skills: SkillSummary[]; workspace: RoomState['workspace']; desktop: boolean; hasConversation: boolean; lastResponder?: RoomProvider
  topicId: string; roomId: string; roomName: string; draftKey: string; config: RoomConfig; available: RoomProvider[]; members: RoomState['members']; settings?: Settings; configuring: boolean; onToggle: (p: RoomProvider) => void
  tasksRunning: boolean; connected: boolean; running: boolean; onStop: () => void; stopping: boolean; onNewTopic: () => void; topicBusy: boolean; resetting: boolean; onSent: () => void
}) {
  const filesKey = `draft:${draftKey}:attachments`
  const [text, setText] = useState(() => readDraft(draftKey))
  const [files, setFiles] = useState(() => savedFiles(filesKey))
  const filesRef = useRef(files)
  const [error, setError] = useState('')
  const [clarifying, setClarifying] = useState(false)
  const [sending, setSending] = useState(false)
  const locked = useRef(false)
  const input = useRef<HTMLTextAreaElement>(null)
  const picker = useRef<HTMLInputElement>(null)
  const [dragging, setDragging] = useState(false)
  const [mention, setMention] = useState<{ kind: '$' | '@'; start: number; end: number; query: string } | null>(null)
  const [panel, setPanel] = useState<RoomReviewBody['kind'] | 'menu' | 'members' | null>(null)
  const membersPanel = useRef<HTMLElement>(null)
  const membersButton = useRef<HTMLButtonElement>(null)
  const boxWrap = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (panel !== 'members') return
    const menu = membersPanel.current!
    const box = boxWrap.current!
    const viewport = window.visualViewport
    const fit = () => {
      const space = box.getBoundingClientRect().top - (viewport?.offsetTop ?? 0)
      menu.style.maxHeight = `${Math.max(0, space - 12)}px`
    }
    fit()
    const observer = new ResizeObserver(fit)
    observer.observe(box.closest('footer')!)
    observer.observe(box)
    viewport?.addEventListener('resize', fit)
    viewport?.addEventListener('scroll', fit)
    menu.querySelector<HTMLButtonElement>('button[aria-pressed]:enabled')?.focus({ preventScroll: true })
    function outside(event: PointerEvent) {
      if (!menu.contains(event.target as Node) && !membersButton.current?.contains(event.target as Node)) setPanel(null)
    }
    function escape(event: globalThis.KeyboardEvent) {
      if (event.key === 'Escape') { setPanel(null); membersButton.current?.focus() }
    }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('keydown', escape)
    return () => {
      observer.disconnect()
      viewport?.removeEventListener('resize', fit)
      viewport?.removeEventListener('scroll', fit)
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('keydown', escape)
    }
  }, [panel])
  const [index, setIndex] = useState(0)
  const projectMention = !!workspace && mention?.kind === '@'
  const query = projectMention ? mention.query : ''
  const entries = useQuery({
    queryKey: ['projectEntries', roomId, query],
    queryFn: ({ signal }) => api.listEntries({ workspaceId: roomId }, query, signal),
    enabled: projectMention,
    retry: false,
  })
  const memberOptions: Choice[] = mention?.kind === '@' && available.length
    ? [...available, 'all'].filter((name) => name.startsWith(mention.query.toLowerCase())).map((name) => ({ kind: 'member', name }))
    : []
  const fileOptions: Choice[] = projectMention ? (entries.data?.entries ?? []).map((entry) => ({
    kind: entry.dir ? 'directory' : 'file', name: entry.path,
  })) : []
  const options: Choice[] = mention?.kind === '$'
    ? skills.filter((s) => s.name.includes(mention.query.toLowerCase())).map((s) => ({ kind: 'skill', ...s }))
    : [...memberOptions, ...fileOptions]
  const loading = projectMention && entries.isPending
  useOverlay(!!panel && panel !== 'review-decide' && panel !== 'new-project', () => setPanel(null))
  useOverlay(!!mention, () => setMention(null))
  const selectedIndex = Math.min(index, Math.max(0, options.length - 1))
  const list = useRef<HTMLDivElement>(null)
  useEffect(() => {
    list.current?.querySelector('[data-active]')?.scrollIntoView({ block: 'nearest' })
  }, [selectedIndex, query])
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
  const changeFiles = (change: (current: DraftFile[]) => DraftFile[]) => {
    filesRef.current = change(filesRef.current)
    setFiles(filesRef.current)
  }
  const addFiles = async (added: Iterable<File>, fromPreview = false) => {
    if (locked.current) {
      if (fromPreview) throw new Error('Wait for the current Room message to send, then try again.')
      return
    }
    setError('')
    const uploads: Promise<void>[] = []
    for (const file of added) {
      if (filesRef.current.length >= maxAttachmentsPerMessage) {
        const message = 'Attach up to 5 files per message.'
        if (fromPreview) throw new Error(message)
        setError(message)
        break
      }
      if (file.size > maxAttachmentBytes) {
        const message = `50 MiB limit exceeded: ${file.name}`
        if (fromPreview) throw new Error(message)
        setError(message)
        continue
      }
      const key = crypto.randomUUID()
      changeFiles((current) => [...current, { key, name: file.name, mimeType: file.type }])
      uploads.push(api.uploadRoomAttachment(file).then(
        (attachment) => {
          if (fromPreview && !filesRef.current.some((f) => f.key === key)) throw new Error('The image was removed from the draft.')
          changeFiles((current) => current.map((f) => f.key === key ? { ...f, attachment } : f))
        },
        (err: Error) => {
          if (fromPreview) {
            changeFiles((current) => current.filter((f) => f.key !== key))
            throw err
          }
          changeFiles((current) => current.map((f) => f.key === key ? { ...f, error: err.message } : f))
        },
      ))
    }
    await Promise.all(uploads)
  }
  useRoomImageUpload((file) => addFiles([file], true))
  const mentions = text.match(roomMention) ?? []
  const speakers = roomSpeakers(mentions, enabled, available)
  const hasImage = files.some((f) => (f.attachment?.mimeType ?? f.mimeType).startsWith('image/'))
  const deepseekModel = config.lead === 'deepseek' && settings?.room.defaultLead === 'deepseek'
    ? settings.room.leadModel ?? settings.deepseek.model : settings?.deepseek.model
  const imageConflict = speakers.has('deepseek') && hasImage && deepseekModel === 'deepseek-v4-pro'
  const unavailable = [...speakers].find((p) => !available.includes(p))
  const preflight = unavailable ? providerName[unavailable] + ' is unavailable in Settings.' : imageConflict ? 'DeepSeek Pro does not accept images. Remove the image or deselect DeepSeek.' : ''
  const waitingForSettings = !settings && (speakers.has('deepseek') || mentions.some((m) => m.toLowerCase() === '@all'))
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
      await api.roomMessage(roomId, topicId, { text: text.trim(), ...(clarifying && { workflow: 'clarify' }), attachmentIds: files.map((f) => f.attachment!.id) })
      // 离开页面期间也可能收到回执。只清除仍属于这次提交的草稿。
      if (readDraft(draftKey) === text) saveDraft(draftKey, '')
      if (localStorage.getItem(filesKey) === JSON.stringify(files.map((f) => f.attachment))) saveDraftAttachments(filesKey, [])
      setText(readDraft(draftKey))
      changeFiles(() => savedFiles(filesKey))
      setClarifying(false)
      onSent()
    } catch (err) { setError((err as Error).message) }
    finally { locked.current = false; setSending(false) }
  }
  function syncMention(el: HTMLTextAreaElement) {
    setPanel(null)
    const end = el.selectionStart
    const before = el.value.slice(0, end)
    const skill = before.match(/^\$([a-z0-9_-]*)$/i)
    const quoted = workspace && before.match(/(?:^|\s)@"((?:\\.|[^"\\\r\n])*)$/)
    const member = before.match(workspace ? /(?:^|\s)@(\S*)$/ : /(?:^|\s)@([a-z-]*)$/i)
    if (skill) setMention({ kind: '$', start: 0, end: el.value.match(/^\$[a-z0-9_-]*/i)![0].length, query: skill[1] })
    else if (quoted) {
      const tail = el.value.slice(end).match(/^(?:(?:\\.|[^"\\\r\n])*"|\S*)/)![0]
      setMention({ kind: '@', start: end - quoted[1].length - 2, end: end + tail.length, query: quoted[1].replace(/\\(["\\])/g, '$1') })
    } else {
      const tail = workspace ? el.value.slice(end).match(/^\S*/)![0] : ''
      setMention(member ? { kind: '@', start: end - member[1].length - 1, end: end + tail.length, query: member[1] } : null)
    }
    setIndex(0)
  }
  function openSkills() {
    setPanel(null)
    const rest = text.replace(/^\$\S*\s*/, '')
    setText(rest ? '$ ' + rest : '$')
    setMention({ kind: '$', start: 0, end: 1, query: '' })
    setIndex(0)
    requestAnimationFrame(() => { input.current?.focus(); input.current?.setSelectionRange(1, 1) })
  }
  function pick(choice: Choice) {
    if (!mention) return
    const dir = choice.kind === 'directory'
    let insert: string
    if (dir) {
      insert = '@' + (/\s/.test(choice.name) ? JSON.stringify(choice.name).slice(0, -1) : choice.name)
    } else if (choice.kind === 'file') {
      insert = (/\s/.test(choice.name) ? JSON.stringify(choice.name) : choice.name) + ' '
    } else {
      insert = mention.kind + choice.name + ' '
    }
    const rest = text.slice(mention.end)
    setText(text.slice(0, mention.start) + insert + (dir ? rest : rest.replace(/^ /, '')))
    const caret = mention.start + insert.length
    setMention(dir ? { kind: '@', start: mention.start, end: caret, query: choice.name } : null)
    setIndex(0)
    requestAnimationFrame(() => { input.current?.focus(); input.current?.setSelectionRange(caret, caret) })
  }
  function keyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229 || sending) return
    if (options.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault(); setIndex((selectedIndex + (e.key === 'ArrowDown' ? 1 : options.length - 1)) % options.length)
    } else if (options.length && !e.shiftKey && (e.key === 'Tab' || e.key === 'Enter')) {
      e.preventDefault(); pick(options[selectedIndex])
    } else if (loading && !e.shiftKey && (e.key === 'Tab' || e.key === 'Enter')) {
      e.preventDefault()
    } else if (e.key === 'Escape') setMention(null)
    else if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void send() }
  }
  function renderChoice(option: Choice, i: number) {
    const isPath = option.kind === 'directory' || option.kind === 'file'
    return <button key={option.kind + ':' + option.name} role="option" id={`room-choice-${i}`} aria-selected={i === selectedIndex}
      className={composer.mention} data-active={i === selectedIndex || undefined} onMouseDown={(e) => e.preventDefault()} onMouseEnter={() => setIndex(i)} onClick={() => pick(option)}>
      {isPath && (option.kind === 'directory' ? <Folder size={14} /> : <File size={14} />)}
      <code className={isPath ? composer.mentionPath : composer.mentionName}>{!isPath && mention?.kind}{option.name}</code>
      {option.kind === 'skill' && <>
        <span className={composer.mentionDesc} title={option.description}>{option.description}</span>
        <small className={composer.trigger}>{option.trigger === 'auto' ? 'Auto' : 'Manual'}</small>
      </>}
    </button>
  }
  const hint = preflight || error || files.find((f) => f.error)?.error
  return <div className={styles.composer}>
    {clarifying && <button type="button" className={composer.mode} disabled={sending} aria-label="Cancel Clarify mode"
      onClick={() => { setClarifying(false); input.current?.focus() }}>Mode: Clarify <X size={12} /></button>}
    {files.length > 0 && <div className={composer.chips}>{files.map((f) => <div key={f.key} className={composer.chip} data-status={f.error ? 'error' : undefined}>
      <button className={composer.chipOpen} disabled={!f.attachment} onClick={() => f.attachment && showAttachment(f.attachment.id, f.name, true)}>
        {f.attachment || f.error ? <File size={14} /> : <LoaderCircle size={14} className={composer.spinner} />}<code className={composer.chipName}>{f.name}</code>
      </button><button className={composer.chipRemove} aria-label={`Remove ${f.name}`} disabled={sending} onClick={() => changeFiles((current) => current.filter((x) => x.key !== f.key))}><X size={14} /></button>
    </div>)}</div>}
    <div ref={boxWrap} className={composer.boxWrap}>
      {mention && <div ref={list} className={composer.mentions} role="listbox" id="room-mentions" aria-label={mention.kind === '$' ? 'Skills' : projectMention ? 'Room members and files' : 'Room members'}>
        {projectMention ? <>
          {memberOptions.length > 0 && <div role="group" aria-label="Members">
            <div className={styles.mentionHeading} aria-hidden="true">Members</div>
            {memberOptions.map(renderChoice)}
          </div>}
          {fileOptions.length > 0 && <div role="group" aria-label="Files">
            <div className={styles.mentionHeading} aria-hidden="true">Files</div>
            {fileOptions.map((option, i) => renderChoice(option, memberOptions.length + i))}
          </div>}
        </> : options.map(renderChoice)}
        {!options.length && <div className={composer.mentionEmpty}>{loading ? 'Loading files…' : mention.kind === '$' ? 'No matching skills' : 'No matches'}</div>}
      </div>}
      <div className={composer.box} data-dragging={dragging || undefined}
        onDragOver={(e) => { e.preventDefault(); setDragging(e.dataTransfer.types.includes('Files')) }}
        onDragLeave={() => setDragging(false)} onDrop={(e) => { e.preventDefault(); setDragging(false); addFiles(e.dataTransfer.files) }}>
        <textarea ref={input} className={composer.input} rows={1} value={text} readOnly={sending} placeholder="Message Room or @mention…" aria-label={`Message ${roomName} Room`}
          aria-controls={mention ? 'room-mentions' : undefined} aria-activedescendant={options.length ? 'room-choice-' + selectedIndex : undefined}
          onChange={(e) => { setText(e.target.value); syncMention(e.target) }} onKeyDown={keyDown} onBlur={() => setMention(null)}
          onClick={(e) => syncMention(e.currentTarget)} onKeyUp={(e) => { if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) syncMention(e.currentTarget) }}
          onPaste={(e) => { if (e.clipboardData.files.length) { e.preventDefault(); addFiles(e.clipboardData.files) } }} />
        <div className={`${composer.bar} ${styles.composeBar}`}>
          <input ref={picker} type="file" multiple hidden onChange={(e) => { if (e.target.files) addFiles(e.target.files); e.target.value = '' }} />
          <button className={composer.attach} title="Attach files" aria-label="Attach files" disabled={sending || files.length >= maxAttachmentsPerMessage} onClick={() => picker.current?.click()}><Paperclip size={15} /></button>
          <button type="button" className={composer.attach} title="Use a skill" aria-label="Use a skill" disabled={sending} onClick={openSkills}><Sparkles size={15} /></button>
          <button ref={membersButton} type="button" className={styles.composerToggle} title="Members" aria-label="Members"
            aria-haspopup="dialog" aria-expanded={panel === 'members'} data-active={enabled.length > 1 || panel === 'members' || undefined}
            onClick={() => { setMention(null); setPanel(panel === 'members' ? null : 'members') }}><Users size={16} /></button>
          {panel === 'members' && <section ref={membersPanel} className={`${review.panel} ${styles.membersPanel}`} role="dialog" aria-label="Members">
            <div className={modal.head}><div className={modal.title}>Members</div>
              <button type="button" className={modal.close} aria-label="Close members" onClick={() => { setPanel(null); membersButton.current?.focus() }}><X size={16} /></button>
            </div>
            <div className={styles.members}>{available.map((p) => {
              const windows = Object.values(usage.data ?? {}).filter((u) => u.provider === p && (isAcpProvider(p) || shownTypes.includes(u.rateLimitType)))
              const meter = windows.sort((a, b) => b.utilization - a.utilization || Number(weekPace(b) !== null) - Number(weekPace(a) !== null))[0]
              const danger = windows.some((u) => {
                const pace = weekPace(u)
                return u.utilization >= .9 || (pace !== null && u.utilization > pace)
              })
              return <button key={p} type="button" aria-pressed={enabled.includes(p)} disabled={!connected || configuring || sending} onClick={() => onToggle(p)}
                title={`Toggle ${providerName[p]} for future messages${meter ? ' · ' + meter.rateLimitType : ''}`}>
                {p === config.lead && <Star aria-label="Lead" size={12} className={styles.leadStar} />}
                <span className={members[p]?.status === 'running' ? styles.shimmer : undefined}>{providerName[p]}</span>
                {meter && <code data-danger={danger || undefined}>{Math.round(meter.utilization * 100)}%</code>}
              </button>
            })}</div>
          </section>}
          <RoomWorkflows page={panel === 'members' ? null : panel} setPage={setPanel} tasksRunning={tasksRunning} running={running} roomId={roomId} topicId={topicId} project={!!workspace} available={available} config={config} reviewer={settings?.reviewer.provider} hasConversation={hasConversation} lastResponder={lastResponder}
            disabled={!connected || !config.lead || sending || configuring || resetting}
            onClarify={() => { setClarifying(true); input.current?.focus() }} onStarted={() => { setClarifying(false); onSent() }} />
          {desktop && workspace && <TerminalButton workspace={workspace} className={composer.fresh} />}
          <button type="button" className={composer.fresh} aria-label="New topic" aria-haspopup="dialog"
            title={topicBusy ? 'Wait for members and tasks to finish' : 'Start a new topic in this Room'} disabled={topicBusy}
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
