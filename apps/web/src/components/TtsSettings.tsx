import { useState } from 'react'
import { Eye, EyeOff } from 'lucide-react'
import { defaultTts, ttsModels, type Settings, type TtsPreferences } from '@mindeck/shared'
import { api } from '../api'
import { dialog } from './Dialog'
import { Select } from './Select'
import styles from '../pages/Manage.module.css'
import layout from '../pages/SettingsPage.module.css'

const voices = [
  { value: defaultTts.voiceId, label: 'Warm Bestie · Mandarin' },
  { value: 'Chinese (Mandarin)_Gentleman', label: 'Gentleman · Mandarin' },
  { value: 'Chinese (Mandarin)_News_Anchor', label: 'News Anchor · Mandarin' },
]
export function TtsSettings({ settings, save, error }: {
  settings: Settings['tts']; save: (patch: Partial<TtsPreferences> & { apiKey?: string }) => Promise<boolean>; error?: string
}) {
  const [custom, setCustom] = useState(false)
  const [voice, setVoice] = useState<string>()
  const [draft, setDraft] = useState('')
  const [revealed, setRevealed] = useState('')
  const [visible, setVisible] = useState(false)
  const [busy, setBusy] = useState(false)
  const [revealError, setRevealError] = useState('')
  const preset = voices.find(v => v.value === settings.voiceId)
  const field = styles.field + ' ' + layout.field
  async function saveKey(value: string) {
    if (!value && !await dialog.confirm({ title: 'Clear MiniMax API key?', message: 'Read aloud will be unavailable until you save a key.', ok: 'Clear', danger: true })) return
    setBusy(true)
    if (await save({ apiKey: value })) { setDraft(''); setVisible(false); setRevealed(''); setRevealError('') }
    setBusy(false)
  }
  async function toggleKey() {
    if (visible) { setRevealed(''); setVisible(false); return }
    setRevealError('')
    if (settings.apiKeyConfigured && !draft) {
      setBusy(true)
      try { setRevealed((await api.revealTtsKey()).apiKey) }
      catch (e) { setRevealError((e as Error).message); return }
      finally { setBusy(false) }
    }
    setVisible(true)
  }
  return <section id="read-aloud" className={layout.section} aria-labelledby="read-aloud-heading">
    <div className={layout.sectionHead}><h2 id="read-aloud-heading">Read aloud</h2></div>
    <div className={field}><span>Default mode</span><Select ariaLabel="Default mode" value={settings.mode}
      options={[{ value: 'summary', label: 'Summary' }, { value: 'full', label: 'Full text' }]}
      onChange={v => void save({ mode: v as TtsPreferences['mode'] })} />
      <small className={layout.keyMeta}>Summary turns long replies into spoken summaries. Short replies are always read in full.</small></div>
    <div className={field}><span>MiniMax region</span><Select ariaLabel="MiniMax region" value={settings.region}
      options={[{ value: 'cn', label: 'China · api.minimax.cn' }, { value: 'global', label: 'Global · api.minimax.io' }]}
      onChange={v => void save({ region: v as TtsPreferences['region'] })} /></div>
    <div className={field}><label htmlFor="tts-key">API Key</label><div className={styles.secret}>
      <input id="tts-key" className={styles.input} type={visible ? 'text' : 'password'} autoComplete="off" spellCheck={false}
        placeholder={settings.apiKeyConfigured ? '••••••••••••••••' : 'Enter MiniMax API key'} disabled={busy}
        value={draft || revealed} onChange={e => { setRevealed(''); setDraft(e.target.value) }}
        onKeyDown={e => { if (e.key === 'Enter' && draft.trim()) void saveKey(draft.trim()) }} />
      <button type="button" className={styles.compactRowButton} disabled={busy} onClick={() => void toggleKey()} aria-label={visible ? 'Hide API key' : 'Show API key'} aria-pressed={visible}>
        {visible ? <EyeOff size={16} /> : <Eye size={16} />}</button>
      <button type="button" className={styles.secondary + ' ' + layout.inlineSave} disabled={!draft.trim() || busy} onClick={() => void saveKey(draft.trim())}>Save</button>
    </div><div className={layout.keyMeta}><span>{settings.apiKeyConfigured ? 'Saved. Enter a new key to replace.' : 'Stored on this Hub.'}</span>
      {settings.apiKeyConfigured && <button type="button" disabled={busy} className={layout.clearKey} onClick={() => void saveKey('')}>Clear</button>}</div></div>
    <div className={field}><span>Model</span><Select ariaLabel="Read aloud model" value={settings.model} options={ttsModels.map(value => ({ value, label: value }))}
      onChange={v => void save({ model: v as TtsPreferences['model'] })} /></div>
    <div className={field}><span>Voice</span><Select ariaLabel="Read aloud voice" value={custom || !preset ? 'custom' : preset.value}
      options={[...voices, { value: 'custom', label: 'Custom voice ID' }]} onChange={v => {
        setCustom(v === 'custom'); setVoice(undefined)
        if (v !== 'custom') void save({ voiceId: v })
      }} /></div>
    {(custom || !preset) && <div className={field}><label htmlFor="tts-voice">Custom voice ID</label>
      <input id="tts-voice" className={styles.input} value={voice ?? (preset ? '' : settings.voiceId)} spellCheck={false}
        onChange={e => setVoice(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur() }}
        onBlur={() => { if (voice?.trim() && voice.trim() !== settings.voiceId) void save({ voiceId: voice.trim() }) }} /></div>}
    {(error || revealError) && <div role="alert" className={styles.error}>{error || revealError}</div>}
  </section>
}
