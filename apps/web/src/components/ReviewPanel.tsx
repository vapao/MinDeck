import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { X } from 'lucide-react'
import type { Session, StartReviewBody } from '@mindeck/shared'
import { api } from '../api'
import { providerName } from '../format'
import { Select } from './Select'
import modal from './Dialog.module.css'
import styles from './ReviewPanel.module.css'

const scenarios: Record<StartReviewBody['kind'], { label: string; note: string; placeholder: string }> = {
  clarify: { label: 'Clarify the problem', note: 'Work through your goals and key questions before choosing a direction.', placeholder: 'e.g. I am unsure whether we need a new feature or a simpler process.' },
  plan: { label: 'Review a plan', note: 'Challenge the current direction or proposal, including documents discussed here.', placeholder: 'e.g. Is the recovery mechanism necessary?' },
  code: { label: 'Review code changes', note: 'Review current uncommitted changes, including new files.', placeholder: 'e.g. Check whether the changes preserve the agreed behavior.' },
  simplify: { label: 'Simplify the project', note: 'Survey the whole project, investigate promising areas and relevant history, then propose simplifications for you to choose.', placeholder: 'Optional: a milestone, directories, commits or related conversations to focus on.' },
}

export function ReviewPanel({ sessionId, disabled, onClose, onStarted }: { sessionId: string; disabled: boolean; onClose: () => void; onStarted: (session: Session) => void }) {
  const [kind, setKind] = useState<StartReviewBody['kind']>('plan')
  const [focus, setFocus] = useState('')
  const settings = useQuery({ queryKey: ['settings'], queryFn: api.getSettings })
  const client = useQueryClient()
  const start = useMutation({
    mutationFn: () => api.startReview(sessionId, { kind, focus: focus.trim() }),
    onSuccess: (session) => {
      client.invalidateQueries({ queryKey: ['sessions'] })
      onStarted(session)
    },
  })
  return (
    <section className={styles.panel} role="dialog" aria-label="Workflows">
      <div className={modal.head}>
        <div className={modal.title}>Workflows{settings.data ? ` · ${providerName[settings.data.reviewer.provider]}` : ''}</div>
        <button type="button" className={modal.close} onClick={onClose} aria-label="Close workflows"><X size={16} /></button>
      </div>
      <div className={styles.body}>
        <div className={styles.field}>
          <span>Scenario</span>
          <Select ariaLabel="Scenario" value={kind} disabled={start.isPending} onChange={(v) => setKind(v as StartReviewBody['kind'])} options={Object.entries(scenarios).map(([value, { label }]) => ({ value, label }))} />
          <p className={styles.note}>{scenarios[kind].note}</p>
        </div>
        <div className={styles.field}>
          <span>Context</span>
          <div className={styles.value}>This conversation up to the start</div>
          <p className={styles.note}>Includes agreed trade-offs. Answer questions in the child conversation or Inbox; conclusions return here.</p>
        </div>
        <label className={styles.field}>
          <span>Focus <span className={styles.note}>(optional)</span></span>
          <textarea className={styles.input} value={focus} onChange={(e) => setFocus(e.target.value)} maxLength={4000} rows={3} disabled={start.isPending} placeholder={scenarios[kind].placeholder} />
        </label>
        {(start.error || settings.error) && <div className={styles.error} role="alert">{(start.error ?? settings.error)!.message}</div>}
        {disabled && <p className={styles.note}>Wait for this session to finish before starting a workflow.</p>}
      </div>
      <div className={modal.actions}>
        <button type="button" className={modal.secondary} onClick={onClose}>Cancel</button>
        <button type="button" className={modal.primary} disabled={disabled || start.isPending || !settings.data} onClick={() => start.mutate()}>{start.isPending ? 'Starting…' : 'Start workflow'}</button>
      </div>
    </section>
  )
}
