import { useState } from 'react'
import { projectFlags, type RoomDecision, type RoomNewProject, type RoomProvider } from '@mindeck/shared'
import { providerName } from '../format'
import { ContentDialog } from './Dialog'
import modal from './Dialog.module.css'
import styles from './ReviewPanel.module.css'

const flagLabels = { 'multi-user': 'Multi-user / open signup', permissions: 'Permissions & ownership', payments: 'Money / payments', 'external-integrations': 'External integrations' }
type Workflow = RoomDecision | RoomNewProject

export function RoomWorkflowDialog({ kind, advisors, busy, pending, error, close, start }: {
  kind: Workflow['kind']; advisors: RoomProvider[]; busy?: string; pending: boolean; error?: string
  close: () => void; start: (body: Workflow) => void
}) {
  const decision = kind === 'decision'
  const [step, setStep] = useState(1)
  const [goal, setGoal] = useState('')
  const [depth, setDepth] = useState<NonNullable<RoomDecision['depth']>>('standard')
  const [provider, setProvider] = useState<RoomProvider | ''>(decision ? advisors[0] ?? '' : '')
  const [existing, setExisting] = useState(false)
  const [flags, setFlags] = useState<NonNullable<RoomNewProject['flags']>>([])
  const [details, setDetails] = useState({ options: '', constraints: '', mustHaves: '', nonGoals: '', platforms: '' })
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
    if (decision) start({ kind, question: goal.trim(), options: details.options, constraints: details.constraints, depth, challenger: depth === 'explore' ? undefined : selected })
    else start({ kind, summary: goal.trim(), mustHaves: details.mustHaves, nonGoals: details.nonGoals, hasExistingDocs: existing,
      ...(step === 2 && { flags, platforms: details.platforms, constraints: details.constraints, reviewer: selected }) })
  }
  return <ContentDialog title={decision ? 'Make a decision' : 'New project'} onClose={close}>
    <form onSubmit={e => { e.preventDefault(); submit() }}>
      <fieldset className={styles.body} disabled={pending}>
        {!decision && <h3>{step === 1 ? '1 / 2 · What & Scope' : '2 / 2 · Boundaries & Review'}</h3>}
        {(decision || step === 1) && <label className={styles.field}>{decision ? 'Decision question' : 'Project summary'}
          <textarea className={styles.input} autoFocus required rows={2} maxLength={4000} value={goal} onChange={e => setGoal(e.target.value)}
            placeholder={decision ? 'What choice do you need to make?' : 'What are you building, and for whom?'} /></label>}
        {decision ? <>
          {field('options', 'Options to compare', 'We’ll also consider doing nothing, deferring, or running a small experiment.')}
          {field('constraints', 'Constraints & success criteria')}
          <label className={styles.field}>Review depth<select className={styles.input} value={depth} onChange={e => setDepth(e.target.value as typeof depth)}>
            <option value="explore">Quick explore</option><option value="standard">Standard</option><option value="high-stakes">High-stakes</option>
          </select></label>
          {depth !== 'explore' && model('Independent challenger')}
        </> : step === 1 ? <>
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
        {!decision && step === 2 && <button type="button" className={modal.secondary} disabled={pending} onClick={() => setStep(1)}>Back</button>}
        <button type="submit" className={!decision && step === 1 ? modal.secondary : modal.primary} disabled={blocked}>
          {pending ? 'Starting…' : decision ? 'Start decision review' : step === 1 ? 'Skip details & Start' : 'Start New project'}</button>
        {!decision && step === 1 && <button type="button" className={modal.primary} disabled={!goal.trim() || pending} onClick={() => setStep(2)}>Next: Boundaries</button>}
      </div>
    </form>
  </ContentDialog>
}
