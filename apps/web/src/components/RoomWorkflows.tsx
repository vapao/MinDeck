import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import { ArrowLeft, ChevronRight, Workflow, X } from 'lucide-react'
import { defaultRoomReviewer, type RoomConfig, type RoomProvider, type RoomReviewBody } from '@mindeck/shared'
import { api } from '../api'
import { providerName } from '../format'
import composer from './Composer.module.css'
import modal from './Dialog.module.css'
import styles from './ReviewPanel.module.css'

const labels = { plan: 'Plan review', code: 'Review changes', simplify: 'Simplify' }
type Kind = RoomReviewBody['kind']

export function RoomWorkflows({ roomId, project, config, available, hasConversation, disabled, onClarify, onStarted }: {
  roomId: string; project: boolean; config: RoomConfig; available: RoomProvider[]; hasConversation: boolean
  disabled: boolean; onClarify: () => void; onStarted: () => void
}) {
  const [page, setPage] = useState<Kind | 'menu' | null>(null)
  const [selected, setSelected] = useState<RoomProvider>()
  const [focus, setFocus] = useState('')
  const panel = useRef<HTMLElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const status = useQuery({ queryKey: ['roomReviewStatus', roomId], queryFn: () => api.roomReviewStatus(roomId),
    enabled: project && !!page && page !== 'plan', refetchInterval: 5000 })
  const provider = selected && available.includes(selected) ? selected : defaultRoomReviewer(page === 'plan' ? 'plan' : 'code', config, available)
  const start = useMutation({
    mutationFn: (body: RoomReviewBody) => api.startRoomReview(roomId, body),
    onSuccess: () => { setPage(null); onStarted() },
    onError: () => { if (project) void status.refetch() },
  })
  useEffect(() => {
    if (!page || start.isPending) return
    function outside(event: PointerEvent) {
      if (!panel.current?.contains(event.target as Node) && !trigger.current?.contains(event.target as Node)) setPage(null)
    }
    function escape(event: KeyboardEvent) {
      if (event.key === 'Escape') { setPage(null); trigger.current?.focus() }
    }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('keydown', escape)
    return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', escape) }
  }, [page, start.isPending])
  const busy = project && page !== 'plan' && status.data?.busy
  const blocked = disabled || !provider || start.isPending || (page === 'plan' ? !hasConversation : busy)
  const choice = (kind: Kind) => <button type="button" className={styles.choice} disabled={kind === 'plan' && !hasConversation}
    title={kind === 'plan' && !hasConversation ? 'Start a discussion in this topic first' : undefined}
    onClick={() => { setPage(kind); setFocus(''); setSelected(undefined); start.reset() }}>
    {labels[kind]}{kind === 'code' && status.data && <span className={styles.count}>{status.data.files}</span>}<ChevronRight size={14} />
  </button>
  return <>
    <button ref={trigger} type="button" className={`${composer.fresh} ${composer.review}`} disabled={disabled || start.isPending} aria-label="Workflows"
      title="Workflows" aria-expanded={!!page} onClick={() => setPage(page ? null : 'menu')}><Workflow size={16} /></button>
    {page && <section ref={panel} className={styles.panel} role="dialog" aria-label="Workflows">
      <div className={modal.head}>
        {page !== 'menu' && <button type="button" className={modal.close} disabled={start.isPending} aria-label="Back to workflows" onClick={() => setPage('menu')}><ArrowLeft size={16} /></button>}
        <div className={modal.title}>{page === 'menu' ? 'Workflows' : labels[page]}</div>
        <button type="button" className={modal.close} disabled={start.isPending} aria-label="Close workflows" onClick={() => setPage(null)}><X size={16} /></button>
      </div>
      {page === 'menu' ? <div className={styles.body}>
        <div><h3>This Room</h3>
          <button type="button" className={styles.choice} onClick={() => { setPage(null); onClarify() }}>Clarify<ChevronRight size={14} /></button>
          {choice('plan')}
        </div>
        {project && <div><h3>Project tasks</h3>{choice('code')}{choice('simplify')}</div>}
        {busy && <p className={styles.note}>Workspace busy. Wait for project tasks to finish.</p>}
        {project && status.error && <div role="alert" className={styles.error}>{status.error.message}</div>}
      </div> : <form onSubmit={(e) => { e.preventDefault(); if (!blocked && provider) start.mutate({ kind: page, provider, focus: focus.trim() }) }}>
        <fieldset className={styles.body} disabled={start.isPending}>
          <div className={styles.field}><span>{page === 'plan' ? 'Advisor' : 'Reviewer'}</span>
            <div className={styles.options}>{available.map((p) => <button type="button" key={p} aria-pressed={provider === p} onClick={() => setSelected(p)}>{providerName[p]}</button>)}</div>
          </div>
          <label className={styles.field}><span>{page === 'simplify' ? 'Scope' : 'Focus'} <span className={styles.note}>(optional)</span></span>
            <textarea className={styles.input} value={focus} onChange={(e) => setFocus(e.target.value)} maxLength={4000} rows={2}
              placeholder={page === 'simplify' ? 'Directory, module or milestone' : 'What should the reviewer look for?'} />
          </label>
          {busy && <p className={styles.note}>Workspace busy. Wait for project tasks to finish.</p>}
          {start.error && <div role="alert" className={styles.error}>{start.error.message}</div>}
        </fieldset>
        <div className={modal.actions}><button type="submit" className={modal.primary} disabled={blocked}>{start.isPending ? 'Starting…' : 'Start workflow'}</button></div>
      </form>}
    </section>}
  </>
}
