import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import { ArrowLeft, ChevronRight, Workflow, X, Scale, FolderPlus, ScanSearch, ListFilter, MessageCircleQuestion } from 'lucide-react'
import { defaultRoomReviewer, type RoomConfig, type RoomProvider, type RoomReviewBody } from '@mindeck/shared'
import { DiscussionReviewDialog, RoomWorkflowDialog } from './RoomWorkflowDialog'
import { api } from '../api'
import { providerName } from '../format'
import roomStyles from '../pages/RoomPage.module.css'
import modal from './Dialog.module.css'
import styles from './ReviewPanel.module.css'

const labels = { clarify: 'Clarify', 'review-decide': 'Review & decide', 'new-project': 'New project', code: 'Review changes', simplify: 'Simplify' }
const choices = {
  clarify: [MessageCircleQuestion, 'Ask questions to pin down the goal'],
  'review-decide': [Scale, 'Compare options & stress-test a choice'],
  'new-project': [FolderPlus, 'Take a new idea from scope to a working project'],
  code: [ScanSearch, 'Check uncommitted changes for problems'],
  simplify: [ListFilter, 'Find places to simplify the code'],
} as const
type Kind = RoomReviewBody['kind']

export function RoomWorkflows({ page, setPage, roomId, topicId, project, config, available, reviewer, hasConversation, lastResponder, disabled, running, tasksRunning, onClarify, onStarted }: {
  page: Kind | 'menu' | null; setPage: (page: Kind | 'menu' | null) => void
  topicId: string; roomId: string; project: boolean; config: RoomConfig; available: RoomProvider[]; reviewer?: RoomProvider; hasConversation: boolean; lastResponder?: RoomProvider
  tasksRunning: boolean; running: boolean; disabled: boolean; onClarify: () => void; onStarted: () => void
}) {
  const [selected, setSelected] = useState<RoomProvider>()
  const [focus, setFocus] = useState('')
  const panel = useRef<HTMLElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const status = useQuery({     queryKey: ['roomReviewStatus', roomId], queryFn: () => api.roomReviewStatus(roomId, topicId),
    enabled: project && !!page && page !== 'review-decide', refetchInterval: 5000 })
  const recommended = page === 'code' ? reviewer : defaultRoomReviewer(available)
  const provider = available.find(p => p === (selected ?? recommended))
  const start = useMutation({
    mutationFn: (body: RoomReviewBody) => api.startRoomReview(roomId, topicId, body),
    onSuccess: () => { setPage(null); onStarted() },
    onError: () => { if (project) void status.refetch() },
  })
  useEffect(() => {
    if (!page || page === 'review-decide' || page === 'new-project' || start.isPending) return
    function outside(event: PointerEvent) {
      if (!panel.current?.contains(event.target as Node) && !trigger.current?.contains(event.target as Node)) setPage(null)
    }
    function escape(event: KeyboardEvent) {
      if (event.key === 'Escape') { setPage(null); trigger.current?.focus() }
    }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('keydown', escape)
    return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', escape) }
  }, [page, start.isPending, setPage])
  const busy = project && page !== 'review-decide' && status.data?.busy
  const blocked = disabled || !provider || start.isPending || busy
  const dialogOpen = page === 'review-decide' || page === 'new-project'
  const choice = (kind: Kind | 'clarify') => {
    const [Icon, subtitle] = choices[kind]
    const reason = (kind === 'review-decide' || kind === 'new-project') && running ? 'Wait for Room members to finish' : kind === 'review-decide' && tasksRunning ? 'Wait for Room tasks to finish' : undefined
    return <button type="button" className={`${styles.choice} ${styles.workflowChoice}`} disabled={!!reason} title={reason} onClick={() => {
      start.reset()
      if (kind === 'clarify') { setPage(null); onClarify() }
      else { setPage(kind); setFocus(''); setSelected(undefined) }
    }}>
      <Icon size={17} /><span><strong>{labels[kind]}</strong><small>{subtitle}</small></span>
      {kind === 'code' && status.data && <span className={styles.count}>{status.data.files}</span>}<ChevronRight size={14} />
    </button>
  }
  return <>
    <button ref={trigger} type="button" className={roomStyles.workflowButton} data-active={!!page || undefined} disabled={disabled || start.isPending} aria-label="Workflows"
      title="Workflows" aria-expanded={!!page} onClick={() => setPage(page ? null : 'menu')}><Workflow size={16} /></button>
    {page === 'review-decide' && <DiscussionReviewDialog available={available} lead={config.lead} lastResponder={lastResponder}
      hasConversation={hasConversation} pending={start.isPending} busy={disabled || running || tasksRunning ? 'Wait for the Room to be ready.' : undefined}
      error={start.error?.message} close={() => setPage(null)} start={body => start.mutate(body)} />}
    {page === 'new-project' && <RoomWorkflowDialog advisors={available.filter(p => p !== config.lead)} pending={start.isPending}
      busy={disabled || running ? 'Wait for the Room to be ready.' : busy ? 'Wait for workspace tasks to finish.' : undefined}
      error={start.error?.message} close={() => setPage(null)} start={body => start.mutate(body)} />}
    {page && !dialogOpen && <section ref={panel} className={styles.panel} role="dialog" aria-label="Workflows">
      <div className={modal.head}>
        {page !== 'menu' && <button type="button" className={modal.close} disabled={start.isPending} aria-label="Back to workflows" onClick={() => setPage('menu')}><ArrowLeft size={16} /></button>}
        <div className={modal.title}>{page === 'menu' ? 'Workflows' : labels[page]}</div>
        <button type="button" className={modal.close} disabled={start.isPending} aria-label="Close workflows" onClick={() => setPage(null)}><X size={16} /></button>
      </div>
      {page === 'menu' ? <div className={styles.body}>
        <div><h3>Think &amp; Decide</h3>
          {choice('clarify')}{choice('review-decide')}{project && choice('new-project')}
        </div>
        {project && <div><h3>Code &amp; Verify</h3>{choice('code')}{choice('simplify')}</div>}
        {running && <p className={styles.note}>Wait for Room members to finish before starting a decision or project.</p>}
        {busy && <p className={styles.note}>{status.data?.busyReason ?? 'Wait for project tasks to finish.'}</p>}
        {project && status.error && <div role="alert" className={styles.error}>{status.error.message}</div>}
      </div> : <form onSubmit={(e) => { e.preventDefault(); if (!blocked && provider) start.mutate({ kind: page, provider, focus: focus.trim() }) }}>
        <fieldset className={styles.body} disabled={start.isPending}>
          <div className={styles.field}><span>Reviewer</span>
            <div className={styles.options}>{available.map((p) => <button type="button" key={p} aria-pressed={provider === p} onClick={() => setSelected(p)}>{providerName[p]}</button>)}</div>
          </div>
          <label className={styles.field}><span>{page === 'simplify' ? 'Scope' : 'Focus'} <span className={styles.note}>(optional)</span></span>
            <textarea className={styles.input} value={focus} onChange={(e) => setFocus(e.target.value)} maxLength={4000} rows={2}
              placeholder={page === 'simplify' ? 'Directory, module or milestone' : 'What should the reviewer look for?'} />
          </label>
          {busy && <p className={styles.note}>{status.data?.busyReason ?? 'Wait for project tasks to finish.'}</p>}
          {start.error && <div role="alert" className={styles.error}>{start.error.message}</div>}
        </fieldset>
        <div className={modal.actions}><button type="submit" className={modal.primary} disabled={blocked}>{start.isPending ? 'Starting…' : 'Start workflow'}</button></div>
      </form>}
    </section>}
  </>
}
