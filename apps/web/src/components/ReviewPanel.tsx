import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowLeft, ChevronRight, X } from 'lucide-react'
import { availableProviders, defaultReviewer, type ProviderId, type SendMessageBody } from '@mindeck/shared'
import { CoordinateForm } from './CoordinateForm'
import { api } from '../api'
import { providerName } from '../format'
import modal from './Dialog.module.css'
import styles from './ReviewPanel.module.css'

export const scenarios = {
  plan: { label: 'Review plan', chips: ['Simpler alternatives', 'Critical assumptions', 'Counterexamples'] },
  code: { label: 'Review changes', chips: ['Regression risks', 'Data boundaries', 'Requirement gaps'] },
  simplify: { label: 'Simplify project', chips: ['Duplicate paths', 'Unused abstractions', 'Recent milestone'] },
}
export type ReviewPage = 'menu' | keyof typeof scenarios | 'inline-simplify' | 'coordinate'

type Props = {
  page: ReviewPage
  sessionId: string
  provider: ProviderId
  empty: boolean
  spawnGranted: boolean
  disabledReason: string
  onSelect: (page: ReviewPage | 'clarify') => void
  onClose: () => void
  onStarted: () => void
}

export function ReviewPanel({ page, sessionId, provider, empty, spawnGranted, disabledReason, onSelect, onClose, onStarted }: Props) {
  const client = useQueryClient()
  const changes = useQuery({ queryKey: ['changes', { sessionId }], queryFn: () => api.listChanges({ sessionId }), enabled: page === 'menu' })
  const count = changes.data?.files.length ?? 0
  const inline = page === 'inline-simplify'
  const kind = page === 'inline-simplify' ? 'simplify' : page
  const preference = `workflow:reviewer:${provider}`
  const settings = useQuery({ queryKey: ['settings'], queryFn: api.getSettings })
  const available = availableProviders(settings.data)
  const [preferred, setReviewer] = useState<string | null>(() => localStorage.getItem(preference))
  const recommended = defaultReviewer(provider, settings.data?.reviewer.provider)
  const reviewer = available.find((p) => p === preferred) ?? available.find((p) => p === recommended) ?? available[0]
  const [focus, setFocus] = useState('')
  const [autoNotify, setAutoNotify] = useState(kind !== 'simplify')
  const [includeContext, setIncludeContext] = useState(true)
  const start = useMutation({
    mutationFn: async (message?: SendMessageBody) => {
      if (message) return api.sendMessage(sessionId, message)
      if (kind === 'menu' || kind === 'coordinate') throw new Error('Select a workflow')
      if (inline) {
        await api.sendMessage(sessionId, { text: focus.trim(), workflow: { kind: 'simplify' } })
        return
      }
      return api.startReview(sessionId, { kind, focus: focus.trim(), provider: reviewer, autoNotify, ...(kind === 'simplify' && { includeContext }) })
    },
    onSuccess: () => {
      client.invalidateQueries({ queryKey: ['sessions'] })
      onStarted()
    },
  })
  const chooseReviewer = (p: ProviderId) => {
    setReviewer(p)
    if (p !== provider) localStorage.setItem(preference, p)
  }
  const choice = (value: keyof typeof scenarios | 'clarify' | 'coordinate', label: string, files?: number) => (
    <button type="button" className={styles.choice} disabled={!!disabledReason} onClick={() => onSelect(value)}>
      {label}{!!files && <span className={styles.count}>{files}</span>}<ChevronRight size={14} />
    </button>
  )
  return (
    <section className={styles.panel} role="dialog" aria-label="Workflows">
      <div className={modal.head}>
        {kind !== 'menu' && <button type="button" className={modal.close} disabled={start.isPending} onClick={() => onSelect('menu')} aria-label="Back to workflows"><ArrowLeft size={16} /></button>}
        <div className={modal.title}>{kind === 'menu' ? 'Workflows' : kind === 'coordinate' ? 'Coordinate a task' : scenarios[kind].label}</div>
        <button type="button" className={modal.close} onClick={onClose} aria-label="Close workflows"><X size={16} /></button>
      </div>
      {kind === 'menu' ? (
        <div className={styles.body}>
          {(!empty || count > 0) && <div role="group" aria-label="Second opinion">
            <h3>Second opinion</h3>
            {!empty && choice('plan', scenarios.plan.label)}
            {choice('code', scenarios.code.label, count)}
            {!empty && choice('simplify', scenarios.simplify.label)}
          </div>}
          <div role="group" aria-label="This session">
            <h3>This session</h3>
            {choice('clarify', 'Clarify')}
            {choice('coordinate', 'Coordinate')}
            {empty && choice('simplify', scenarios.simplify.label)}
          </div>
        </div>
      ) : kind === 'coordinate' ? (
        <CoordinateForm empty={empty} spawnGranted={spawnGranted} disabledReason={disabledReason}
          pending={start.isPending} error={start.error?.message} onStart={(message) => start.mutate(message)} />
      ) : (
        <form onSubmit={(e) => { e.preventDefault(); if ((inline || reviewer) && !disabledReason && !start.isPending) start.mutate() }}>
          <fieldset className={styles.body} disabled={start.isPending}>
            {!inline && <div className={styles.field}>
              <span id="workflow-reviewer">Reviewer</span>
              <div className={styles.options} role="group" aria-labelledby="workflow-reviewer">
                {available.map((p) => <button key={p} type="button" aria-pressed={p === reviewer} onClick={() => chooseReviewer(p)}>{providerName[p]}</button>)}
              </div>
            </div>}
            <label className={styles.field}>
              <span>Focus <span className={styles.note}>(optional)</span></span>
              <textarea className={styles.input} value={focus} onChange={(e) => setFocus(e.target.value)} maxLength={4000} rows={2} placeholder={kind === 'simplify' ? 'A directory, milestone or area to simplify' : 'What should the reviewer look for?'} />
            </label>
            <div className={styles.options}>{scenarios[kind].chips.map((chip) => <button key={chip} type="button" onClick={() => setFocus(chip)}>{chip}</button>)}</div>
            {!inline && kind === 'simplify' && <label><input type="checkbox" checked={includeContext} onChange={(e) => setIncludeContext(e.target.checked)} /> Include this conversation</label>}
            {!inline && <label><input type="checkbox" checked={autoNotify} onChange={(e) => setAutoNotify(e.target.checked)} /> Auto-calibrate in this session</label>}
            {start.error && <div className={styles.error} role="alert">{start.error.message}</div>}
            {disabledReason && <p className={styles.note}>{disabledReason}</p>}
          </fieldset>
          <div className={modal.actions}>
            <button type="submit" className={modal.primary} disabled={(!inline && !reviewer) || !!disabledReason || start.isPending}>{start.isPending ? 'Starting…' : 'Start workflow'}</button>
          </div>
        </form>
      )}
    </section>
  )
}
