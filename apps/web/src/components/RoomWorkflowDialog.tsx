import { useState } from 'react'
import { projectFlags, type RoomDiscussionReview, type RoomNewProject, type RoomProvider } from '@mindeck/shared'
import { providerName } from '../format'
import { ContentDialog } from './Dialog'
import modal from './Dialog.module.css'
import styles from './ReviewPanel.module.css'

const flagLabels = { 'multi-user': 'Multi-user / open signup', permissions: 'Permissions & ownership', payments: 'Money / payments', 'external-integrations': 'External integrations' }
type DialogProps<T> = {
  busy?: string; pending: boolean; error?: string; close: () => void; start: (body: T) => void
}

export function DiscussionReviewDialog({ available, lead, lastResponder, hasConversation, busy, pending, error, close, start }:
  DialogProps<RoomDiscussionReview> & { available: RoomProvider[]; lead: RoomProvider | null; lastResponder?: RoomProvider; hasConversation: boolean }) {
  const [reviewers, setReviewers] = useState(() => {
    const others = available.filter(p => p !== (lastResponder ?? lead))
    return others.length ? others : available
  })
  const [text, setText] = useState('')
  const [blind, setBlind] = useState(false)
  const selected = reviewers.filter(p => available.includes(p))
  const blocked = !!busy || pending || !selected.length || (!hasConversation && !text.trim())
  return <ContentDialog formSheet title="Review & decide" onClose={close}>
    <form onSubmit={e => {
      e.preventDefault()
      if (!blocked) start({ kind: 'review-decide', reviewers: selected,
        ...(hasConversation ? { focus: text.trim(), blind: !!lastResponder && blind } : { question: text.trim() }) })
    }}>
      <fieldset data-sheet-body className={styles.body} disabled={pending}>
        {!hasConversation && <label className={styles.field}>Question / topic<textarea className={styles.input} rows={2}
          autoFocus required value={text} maxLength={4000} onChange={e => setText(e.target.value)} /></label>}
        <div className={styles.field}><span>Reviewers</span><div className={styles.options}>{available.map(p =>
          <label key={p} className={styles.chip}><input type="checkbox" checked={selected.includes(p)}
            onChange={e => setReviewers(e.target.checked ? [...selected, p] : selected.filter(r => r !== p))} /><span>{providerName[p]}</span></label>
        )}</div></div>
        {lastResponder && <label><input type="checkbox" checked={blind} onChange={e => setBlind(e.target.checked)} /> Blind review</label>}
        {hasConversation && <label className={styles.field}>Focus (optional)<input className={styles.input}
          value={text} maxLength={4000} onChange={e => setText(e.target.value)} /></label>}
        {busy && <p className={styles.note}>{busy}</p>}
        {error && <div role="alert" className={styles.error}>{error}</div>}
      </fieldset>
      <div className={modal.actions}><button className={modal.primary} disabled={blocked}>{pending ? 'Starting…' : 'Start review'}</button></div>
    </form>
  </ContentDialog>
}

export function RoomWorkflowDialog({ advisors, busy, pending, error, close, start }: DialogProps<RoomNewProject> & { advisors: RoomProvider[] }) {
  const [step, setStep] = useState(1)
  const [goal, setGoal] = useState('')
  const [provider, setProvider] = useState<RoomProvider | ''>('')
  const [existing, setExisting] = useState(false)
  const [flags, setFlags] = useState<NonNullable<RoomNewProject['flags']>>([])
  const [details, setDetails] = useState({ constraints: '', mustHaves: '', nonGoals: '', platforms: '' })
  const selected = provider && advisors.includes(provider) ? provider : undefined
  const blocked = !goal.trim() || !!busy || pending
  const field = (key: keyof typeof details, label: string, placeholder?: string) =>
    <label className={styles.field}>{label}<textarea className={styles.input} rows={2} maxLength={4000}
      placeholder={placeholder} value={details[key]} onChange={e => setDetails({ ...details, [key]: e.target.value })} /></label>
  const model = (label: string) => <label className={styles.field}>{label}
    <select className={styles.input} value={selected ?? ''} onChange={e => setProvider(e.target.value as RoomProvider | '')}>
      <option value="">None</option>{advisors.map(p => <option key={p} value={p}>{providerName[p]}</option>)}
    </select></label>
  function submit() {
    if (blocked) return
    start({ kind: 'new-project', summary: goal.trim(), mustHaves: details.mustHaves, nonGoals: details.nonGoals, hasExistingDocs: existing,
      ...(step === 2 && { flags, platforms: details.platforms, constraints: details.constraints, reviewer: selected }) })
  }
  return <ContentDialog formSheet title="New project" onClose={close}>
    <form onSubmit={e => { e.preventDefault(); submit() }}>
      <fieldset data-sheet-body className={styles.body} disabled={pending}>
        <h3>{step === 1 ? '1 / 2 · What & Scope' : '2 / 2 · Boundaries & Review'}</h3>
        {step === 1 && <label className={styles.field}>Project summary
          <textarea className={styles.input} autoFocus required rows={2} maxLength={4000} value={goal} onChange={e => setGoal(e.target.value)}
            placeholder="What are you building, and for whom?" /></label>}
        {step === 1 ? <>
          {field('mustHaves', 'Must-haves for v1', 'List 3–8 items')}
          {field('nonGoals', 'Out of scope (optional)')}
          <label><input type="checkbox" checked={existing} onChange={e => setExisting(e.target.checked)} /> Continue from existing docs / PRD</label>
        </> : <>
          <div className={styles.field}><span>Project boundaries</span><div className={styles.options}>{projectFlags.map(flag =>
            <label className={styles.chip} key={flag}><input type="checkbox" checked={flags.includes(flag)}
              onChange={e => setFlags(e.target.checked ? [...flags, flag] : flags.filter(f => f !== flag))} /><span>{flagLabels[flag]}</span></label>
          )}</div></div>
          {field('platforms', 'Platforms & references')}
          {field('constraints', 'Tech stack / deployment constraints')}
          {model('Reviewer model')}
        </>}
        {busy && <p className={styles.note}>{busy}</p>}
        {error && <div role="alert" className={styles.error}>{error}</div>}
      </fieldset>
      <div className={modal.actions}>
        {step === 2 && <button type="button" className={modal.secondary} disabled={pending} onClick={() => setStep(1)}>Back</button>}
        <button type="submit" className={step === 1 ? modal.secondary : modal.primary} disabled={blocked}>
          {pending ? 'Starting…' : step === 1 ? 'Skip details & Start' : 'Start New project'}</button>
        {step === 1 && <button type="button" className={modal.primary} disabled={!goal.trim() || pending} onClick={() => setStep(2)}>Next: Boundaries</button>}
      </div>
    </form>
  </ContentDialog>
}
