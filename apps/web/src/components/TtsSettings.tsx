import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from 'react'
import { defaultTts, ttsModels, type Settings, type TtsPreferences } from '@mindeck/shared'
import { api } from '../api'
import { Select } from './Select'
import { useSettingsKey } from './SettingsKey'
import styles from '../pages/Manage.module.css'
import layout from '../pages/SettingsPage.module.css'

const voices = [
  { value: defaultTts.voiceId, label: 'Warm Bestie · Mandarin' },
  { value: 'Chinese (Mandarin)_Gentleman', label: 'Gentleman · Mandarin' },
  { value: 'Chinese (Mandarin)_News_Anchor', label: 'News Anchor · Mandarin' },
]
export function TtsSettings({ active, settings, save, error, keyError }: {
  active: boolean; settings: Settings['tts']; save: (patch: Partial<TtsPreferences> & { apiKey?: string }) => Promise<boolean>
  error: ReactNode; keyError: ReactNode
}) {
  const [custom, setCustom] = useState(false)
  const [voice, setVoice] = useState<string>()
  const editingVoice = useRef(false)
  const saveVoice = () => {
    if (!editingVoice.current) return
    editingVoice.current = false
    const voiceId = voice?.trim()
    if (voiceId && voiceId !== settings.voiceId) void save({ voiceId })
  }
  // 系统返回移除输入框时，浏览器不一定派发 blur。
  const flushVoice = useEffectEvent(saveVoice)
  useEffect(() => () => flushVoice(), [active])

  const preset = voices.find(v => v.value === settings.voiceId)
  const key = useSettingsKey('MiniMax', settings.apiKeyConfigured, api.revealTtsKey,
    apiKey => save({ apiKey }), 'Read aloud will be unavailable until you save a key.')
  if (!active) return null
  return <section aria-labelledby="read-aloud-heading">
    <div className={layout.sectionHead}><h2 id="read-aloud-heading">Read aloud</h2></div>
    <div className={layout.group}>
      <div className={layout.field}>
        <span>Default mode<small>Summary shortens long replies and reads short ones in full.</small></span>
        <Select ariaLabel="Default mode" value={settings.mode}
          options={[{ value: 'summary', label: 'Summary' }, { value: 'full', label: 'Full text' }]}
          onChange={v => void save({ mode: v as TtsPreferences['mode'] })} />
      </div>
      <div className={layout.field}><span>Voice</span>
        <Select ariaLabel="Read aloud voice" value={custom || !preset ? 'custom' : preset.value}
          options={[...voices, { value: 'custom', label: 'Custom voice ID' }]} onChange={v => {
            setCustom(v === 'custom'); setVoice(undefined)
            if (v !== 'custom') void save({ voiceId: v })
          }} />
      </div>
      {(custom || !preset) && <div className={layout.field}><label htmlFor="tts-voice">Custom voice ID</label>
        <input id="tts-voice" className={styles.input} value={voice ?? (preset ? '' : settings.voiceId)} spellCheck={false}
          onFocus={() => { editingVoice.current = true }} onChange={e => setVoice(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur() }}
          onBlur={saveVoice} /></div>}
      <div className={layout.field}><span>Model</span>
        <Select ariaLabel="Read aloud model" value={settings.model} options={ttsModels.map(value => ({ value, label: value }))}
          onChange={v => void save({ model: v as TtsPreferences['model'] })} />
      </div>
      {error}
    </div>
    <div className={layout.group}>
      <h3>MiniMax</h3>
      <div className={layout.field}><span>Region</span>
        <Select ariaLabel="MiniMax region" value={settings.region}
          options={[{ value: 'cn', label: 'China', hint: 'api.minimax.cn' }, { value: 'global', label: 'Global', hint: 'api.minimax.io' }]}
          onChange={v => void save({ region: v as TtsPreferences['region'] })} />
      </div>
      {key.field}
      {keyError}
    </div>
  </section>
}
