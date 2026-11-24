import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { coordinateRoles, maxCoordinateConstraints, providerIds, type CoordinateGitPolicy, type CoordinateRole, type CoordinateStopAt, type SendMessageBody } from '@mindeck/shared'
import { api } from '../api'
import { coordinateGitLabels, coordinateStopLabels, providerName } from '../format'
import modal from './Dialog.module.css'
import styles from './ReviewPanel.module.css'

type Props = {
  empty: boolean
  spawnGranted: boolean
  pending: boolean
  disabledReason: string
  error?: string
  onStart: (message: SendMessageBody) => void
}

function Choice({ name, label, checked, onChange, multiple }: {
  name: string; label: string; checked: boolean; onChange: () => void; multiple?: boolean
}) {
  return <label className={styles.chip}>
    <input type={multiple ? 'checkbox' : 'radio'} name={name} checked={checked} onChange={onChange} />
    <span>{label}</span>
  </label>
}

export function CoordinateForm({ empty, spawnGranted, pending, disabledReason, error, onStart }: Props) {
  const settings = useQuery({ queryKey: ['settings'], queryFn: api.getSettings })
  const [newGoal, setNewGoal] = useState(empty)
  const [goal, setGoal] = useState('')
  const [stopAt, setStopAt] = useState<CoordinateStopAt>('execute')
  const [gitPolicy, setGitPolicy] = useState<CoordinateGitPolicy>('keep')
  const [customize, setCustomize] = useState(false)
  const [roles, setRoles] = useState<CoordinateRole[]>([])
  const [constraints, setConstraints] = useState('')
  const needsGoal = empty || newGoal
  const missingRoles = customize && !roles.length
  const defaults = settings.data
  const disabled = pending || !!disabledReason || !defaults || settings.isError || (needsGoal && !goal.trim()) || missingRoles

  return <form className={styles.coordinate} onSubmit={(event) => {
    event.preventDefault()
    if (disabled) return
    onStart({ text: needsGoal ? goal.trim() : '', workflow: { kind: 'coordinate', config: {
      stopAt, ...(stopAt === 'execute' && { gitPolicy }), ...(customize && { roles }),
      ...(constraints.trim() && { constraints: constraints.trim() }),
    } } })
  }}>
    <fieldset className={styles.body} disabled={pending}>
      <div className={styles.configRow} role="group" aria-label="Goal">
        <span>Goal</span>
        <div className={styles.field}>
          {!empty && <div className={styles.options}>
            <Choice name="goal-source" label="Current discussion" checked={!newGoal} onChange={() => setNewGoal(false)} />
            <Choice name="goal-source" label="New goal" checked={newGoal} onChange={() => setNewGoal(true)} />
          </div>}
          {needsGoal && <input className={styles.input} aria-label="Goal" autoFocus required value={goal} onChange={(e) => setGoal(e.target.value)} placeholder="What should this session coordinate?" />}
        </div>
      </div>
      <div className={styles.configRow} role="group" aria-label="Stop at">
        <span>Stop at</span>
        <div className={styles.options}>{(['plan', 'execute'] as const).map((value) =>
          <Choice key={value} name="stop-at" label={coordinateStopLabels[value]} checked={stopAt === value} onChange={() => setStopAt(value)} />)}</div>
      </div>
      {stopAt === 'execute' && <div className={styles.configRow} role="group" aria-label="Git changes">
        <span>Git changes</span>
        <div className={styles.options}>{(['keep', 'local_commits'] as const).map((value) =>
          <Choice key={value} name="git-policy" label={coordinateGitLabels[value]} checked={gitPolicy === value} onChange={() => setGitPolicy(value)} />)}</div>
      </div>}
      <div className={styles.configRow} role="group" aria-label="Roles">
        <span>Roles</span>
        <div className={styles.field}>
          <div className={styles.roleMode}>
            {!customize && 'Auto (coordinator decides)'}
            <button type="button" aria-expanded={customize} onClick={() => setCustomize(!customize)}>{customize ? 'Use auto' : 'Customize'}</button>
          </div>
          {customize && <div className={styles.options}>{coordinateRoles.map((role) =>
            <Choice key={role} name="roles" label={role === 'ui' ? 'UI' : role[0].toUpperCase() + role.slice(1)} multiple checked={roles.includes(role)}
              onChange={() => setRoles(roles.includes(role) ? roles.filter((r) => r !== role) : [...roles, role])} />)}</div>}
          {missingRoles && <span className={styles.note}>Choose at least one role or use auto.</span>}
        </div>
      </div>
      <label className={styles.configRow}>
        <span>Constraints <small>(optional)</small></span>
        <textarea className={styles.input} rows={2} maxLength={maxCoordinateConstraints} value={constraints}
          onChange={(e) => setConstraints(e.target.value)} placeholder="e.g. Release simulator when done" />
      </label>
      <div className={styles.permissions}>
        <p>{spawnGranted ? 'Automatic child sessions and unlimited result callbacks are enabled.' : 'Allow this session to start child sessions automatically and receive unlimited result callbacks.'}</p>
        {settings.isError ? <p role="alert">Could not load child permissions. <button type="button" onClick={() => settings.refetch()}>Retry</button></p>
          : defaults ? <>
            <p>Child defaults · {providerIds.map((id) => `${providerName[id]} (${defaults[id].permissionMode})`).join(' · ')}</p>
            {providerIds.some((id) => defaults[id].permissionMode === 'approval') && <p>Some commands may pause for approval.</p>}
          </> : <p>Loading child permissions…</p>}
      </div>
      {error && <div className={styles.error} role="alert">{error}</div>}
      {disabledReason && <div className={styles.note}>{disabledReason}</div>}
    </fieldset>
    <div className={modal.actions}>
      <button type="submit" className={modal.primary} disabled={disabled}>{pending ? 'Starting…' : spawnGranted ? 'Start coordinating' : 'Start & allow'}</button>
    </div>
  </form>
}
