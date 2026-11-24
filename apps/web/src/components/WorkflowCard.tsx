import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import type { PendingRequest, ProviderId, Resolution, Session } from '@mindeck/shared'
import { api } from '../api'
import { providerName } from '../format'
import { navigate } from '../router'
import type { StreamItem } from '../session/useSessionStream'
import { QuestionCard } from './QuestionCard'
import { scenarios } from './ReviewPanel'
import { formatElapsed, useElapsed } from './useElapsed'
import buttons from './Dialog.module.css'
import styles from './WorkflowCard.module.css'

type Props = {
  item: Extract<StreamItem, { kind: 'workflow' }>
  sessionId: string
  provider: ProviderId
  child?: Session
  requests?: PendingRequest[]
  sendDisabled: boolean
}

export function WorkflowCard({ item: { started, completed, at }, sessionId, provider, child, requests, sendDisabled }: Props) {
  const client = useQueryClient()
  const { childSessionId, autoNotify } = started
  const title = scenarios[started.kind].label
  const questions = requests?.filter((p): p is Extract<PendingRequest, { kind: 'question' }> =>
    p.sessionId === childSessionId && p.kind === 'question' && !!p.filed && !p.secret) ?? []
  const status = completed?.outcome ?? (questions.length ? 'waiting' : child?.status === 'error' ? 'failed'
    : requests && child?.status === 'idle' ? 'interrupted' : 'running')
  const elapsed = useElapsed(at, status === 'running')
  const open = () => navigate(`/s/${childSessionId}`)
  const [dismissed, setDismissed] = useState(false)
  const [overrides, setOverrides] = useState(new Map<string, boolean>())
  const { summary, items, fallbackReply } = completed ?? {}
  const selected = items?.filter((i) => overrides.get(i.id) ?? i.selected ?? (i.severity === 'high' || i.severity === 'medium')) ?? []
  const resolve = useMutation({
    mutationFn: ({ id, body }: { id: string; body: Resolution }) => api.resolvePending(id, body),
    onSettled: () => Promise.all(['sessions', 'inbox'].map((key) => client.invalidateQueries({ queryKey: [key] }))),
  })
  const send = useMutation({
    mutationFn: () => {
      const body = items ? selected.map((i) => `- [${i.severity}] ${i.title}: ${i.details}`).join('\n') : fallbackReply
      return api.sendMessage(sessionId, { text: `Adopt ${items ? 'these findings' : 'this review'} from #[${title}](session:${childSessionId}):\n${body}` })
    },
    onSuccess: () => client.invalidateQueries({ queryKey: ['sessions'] }),
  })
  const label = { completed: 'Completed', running: 'Running', interrupted: 'Interrupted', failed: 'Failed', waiting: 'Waiting for you' }[status]

  return <section className={styles.card} data-state={status} aria-label={`${title} · ${label}`}>
    <header className={styles.head}>
      <span className={styles.dot} />
      <strong>{title}</strong><span>{providerName[started.provider]}</span>
      <span>{label}{status === 'running' && ` · ${formatElapsed(elapsed)}`}</span>
      {status !== 'completed' && <button type="button" className={styles.link} onClick={open}>Open</button>}
      {status === 'completed' && dismissed && <button type="button" className={styles.link} onClick={() => setDismissed(false)}>Expand</button>}
    </header>
    {autoNotify && !dismissed && <small className={styles.meta}>Auto-calibration enabled</small>}
    {status === 'waiting' && questions.map((request) =>
      <QuestionCard key={request.id} request={request} provider={started.provider} state="pending" answers={null} response={null} resolvedAt={null}
        busy={resolve.isPending} error={resolve.variables?.id === request.id ? resolve.error?.message ?? null : null}
        onSubmit={(answers, response) => resolve.mutate({ id: request.id, body: { kind: 'question', answers, response } })} />)}
    {status === 'completed' && !dismissed && <>
      {summary && <p>{summary}</p>}
      {items?.length === 0 && <p>No issues found</p>}
      {items && items.length > 0 && <ul className={styles.list}>{items.map((i) =>
        <li key={i.id}>
          <input type="checkbox" aria-label={`Select ${i.title}`} checked={selected.includes(i)}
            onChange={(e) => setOverrides(new Map(overrides).set(i.id, e.target.checked))} />
          <details><summary><span className={styles.chip} data-severity={i.severity}>{i.severity}</span> {i.title}</summary><p>{i.details}</p></details>
        </li>)}</ul>}
      {!items && (fallbackReply ? <details><summary>Review summary</summary><p>{fallbackReply}</p></details> : <p>No review text returned.</p>)}
      <footer className={styles.actions}>
        <button type="button" className={buttons.primary} disabled={sendDisabled || send.isPending || (items ? !selected.length : !fallbackReply)}
          onClick={() => send.mutate()}>{items ? `Send selected (${selected.length})` : 'Send'} to {providerName[provider]}</button>
        <button type="button" className={buttons.secondary} onClick={open}>Open full review</button>
        <button type="button" className={styles.link} onClick={() => setDismissed(true)}>Dismiss</button>
      </footer>
      {send.error && <span role="alert" className={styles.error}>{send.error.message}</span>}
    </>}
  </section>
}
