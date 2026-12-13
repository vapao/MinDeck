import { useState } from 'react'
import { Eye, EyeOff } from 'lucide-react'
import { dialog } from './Dialog'
import styles from '../pages/Manage.module.css'
import layout from '../pages/SettingsPage.module.css'

// 离开详情只保留手动输入的草稿，已读取的密钥和迟到的显隐请求都不能再次显示。
export function useSettingsKey(name: string, configured: boolean,
  reveal: () => Promise<{ apiKey: string }>, save: (key: string) => Promise<boolean>, clearMessage: string) {
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const dirty = Boolean(draft.trim())
  async function submit(value: string) {
    if (!value && !await dialog.confirm({ title: `Clear ${name} API key?`, message: clearMessage, ok: 'Clear', danger: true })) return false
    setSaving(true)
    const ok = await save(value)
    if (ok) setDraft('')
    setSaving(false)
    return ok
  }
  return { dirty, field: <KeyField name={name} configured={configured} reveal={reveal} draft={draft} setDraft={setDraft}
    saving={saving} submit={submit} /> }
}

function KeyField({ name, configured, reveal, draft, setDraft, saving, submit }: {
  name: string; configured: boolean; reveal: () => Promise<{ apiKey: string }>
  draft: string; setDraft: (value: string) => void; saving: boolean; submit: (value: string) => Promise<boolean>
}) {
  const [revealed, setRevealed] = useState('')
  const [visible, setVisible] = useState(false)
  const [revealing, setRevealing] = useState(false)
  const [error, setError] = useState('')
  const busy = saving || revealing

  async function toggle() {
    if (visible) { setRevealed(''); setVisible(false); return }
    setError('')
    if (configured && !draft) {
      setRevealing(true)
      try {
        const result = await reveal()
        setRevealed(result.apiKey)
      } catch {
        setError('Couldn’t show the key. Check your connection and try again.')
        return
      } finally {
        setRevealing(false)
      }
    }
    setVisible(true)
  }

  async function save(value: string) {
    if (await submit(value)) {
      setRevealed('')
      setVisible(false)
      setError('')
    }
  }

  const dirty = Boolean(draft.trim())
  const id = name + '-api-key'
  return <div className={layout.field}>
    <label htmlFor={id}>API key</label>
    <div className={styles.secret}>
      <input id={id} className={styles.input} type={visible ? 'text' : 'password'} autoComplete="off" spellCheck={false}
        placeholder={configured ? '••••••••••••••••' : `Enter ${name} API key`} disabled={busy}
        value={draft || revealed} onChange={e => { setRevealed(''); setDraft(e.target.value) }}
        onKeyDown={e => { if (e.key === 'Enter' && dirty) void save(draft.trim()) }} />
      <button type="button" className={styles.compactRowButton} disabled={busy} onClick={() => void toggle()}
        aria-label={visible ? 'Hide API key' : 'Show API key'} aria-pressed={visible} title={visible ? 'Hide API key' : 'Show API key'}>
        {visible ? <EyeOff size={16} /> : <Eye size={16} />}
      </button>
      <button type="button" className={(dirty ? styles.primary : styles.secondary) + ' ' + layout.inlineSave}
        disabled={!dirty || busy} onClick={() => void save(draft.trim())}>{saving ? 'Saving…' : 'Save'}</button>
    </div>
    <div className={layout.keyMeta}>
      <span>{configured ? 'Saved. Enter a new key to replace it.' : 'Your key will be stored on this Hub.'}</span>
      {configured && <button type="button" disabled={busy} className={layout.clearKey} onClick={() => void save('')}>Clear</button>}
    </div>
    {error && <div role="alert" className={styles.error}>{error}</div>}
  </div>
}
