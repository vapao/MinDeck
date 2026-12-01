import { Switch } from '../components/Switch'
import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Check, ChevronLeft, Eye, EyeOff } from 'lucide-react'
import { availableProviders, defaultRoomWorker, mergeSettingsPatch, roomLeadRole, type RoleConfig, providerIds, getEffortOptions, modelOptions, permissionModeOptions, type ProviderId, type PatchSettingsBody, type Settings } from '@mindeck/shared'
import { api } from '../api'
import { providerName } from '../format'
import { goBack } from '../router'
import { isLocalConnection, openProjectFinder, openProjectTerminal, readLocalSettings, saveLocalSettings, type LocalSettings } from '../components/FilePreview'
import { Select } from '../components/Select'
import { TtsSettings } from '../components/TtsSettings'
import { SkillsSection } from '../components/SkillsSection'
import { SecretsSection } from '../components/SecretsSection'
import { dialog } from '../components/Dialog'
import styles from './Manage.module.css'
import layout from './SettingsPage.module.css'

// 应用级默认值：新建会话时用；已有会话不受影响。是否生效看会话头部的模型标签。

type SettingsTab = 'providers' | 'features' | 'mac' | 'secrets' | 'skills'
const instructionFields = [
  {
    key: 'sessionInstructions',
    label: 'Session Instructions',
    help: 'Applies to new sessions, automations, Room workers, and reviews across all providers. Excludes Room leads, advisors, and blind reviewers.',
  },
  {
    key: 'roomInstructions',
    label: 'Room Instructions',
    help: 'Share personal background across projects and set how leads and advisors discuss topics and delegate work in every Room, including Global Room. Changes apply the next time each member speaks, even in active Rooms. Excludes blind reviewers.',
  },
] as const
type InstructionKey = (typeof instructionFields)[number]['key']
type ErrorKey = ProviderId | 'deepseekBaseUrl' | 'deepseekKey' | 'reviewer' | 'room' | 'tts' | InstructionKey

const tabs: readonly { id: SettingsTab; label: string }[] = [
  { id: 'providers', label: 'Providers' },
  { id: 'features', label: 'Features' },
  { id: 'skills', label: 'Skills' },
  { id: 'mac', label: 'This Mac' },
  { id: 'secrets', label: 'Secrets' },
]

function initialTab(): SettingsTab {
  if (location.hash === '#read-aloud') return 'features'
  return location.hash === '#desktop-helper' ? 'mac' : 'providers'
}

function RoleFields({ title, role, settings, onChange }: {
  title: string; role: RoleConfig; settings: Settings; onChange: (patch: NonNullable<PatchSettingsBody['reviewer']>) => void
}) {
  const { provider, model, effort } = role
  const providers = availableProviders(settings)
  const defaultOption = { value: '', label: 'Provider default' }
  const efforts = getEffortOptions(provider, model || settings[provider].model)
  return <div role="group" aria-label={title} className={layout.role}>
    <h3>{title}</h3>
    <div className={`${styles.field} ${layout.field}`}>
      <span>Provider</span>
      <Select ariaLabel={`${title} provider`} value={provider} disabled={!providers.length}
        placeholder={`${providerName[provider]} (unavailable)`}
        options={providers.map(value => ({ value, label: providerName[value] }))}
        onChange={value => { if (value !== provider) onChange({ provider: value as ProviderId }) }} />
    </div>
    <div className={`${styles.field} ${layout.field}`}>
      <span>Model</span>
      <Select ariaLabel={`${title} model`} value={model ?? ''} options={[defaultOption, ...modelOptions[provider]]}
        onChange={value => onChange({ model: value })} />
    </div>
    {provider !== 'deepseek' && <div className={`${styles.field} ${layout.field}`}>
      <span>Reasoning effort</span>
      <Select ariaLabel={`${title} reasoning effort`} value={effort ?? ''} options={[defaultOption, ...efforts]}
        onChange={value => onChange({ effort: value })} />
    </div>}
  </div>
}

export function SettingsPage() {
  const queryClient = useQueryClient()
  const saved = useQuery({ queryKey: ['settings'], queryFn: api.getSettings })
  const testConnection = useMutation({ mutationFn: api.testDeepseek })

  const [tab, setTab] = useState<SettingsTab>(initialTab)
  const scrollRef = useRef<HTMLDivElement>(null)

  const serverRef = useRef<Settings | null>(null)
  const pendingRef = useRef(0)
  const queueRef = useRef<Promise<void>>(Promise.resolve())
  const focusedRef = useRef(new Set<string>())
  const initializedRef = useRef(false)
  const mountedRef = useRef(true)

  const [settings, setSettings] = useState<Settings | null>(null)
  const [sectionErrors, setSectionErrors] = useState<Partial<Record<ErrorKey, string>>>({})
  const [savingCount, setSavingCount] = useState(0)
  const [savedNotice, setSavedNotice] = useState(false)
  const savedTimerRef = useRef<number | null>(null)

  // 文本输入独立维护草稿，避免输入时被服务端 trim 覆盖或某项非法阻塞其它分组保存
  const [instructions, setInstructions] = useState({ sessionInstructions: '', roomInstructions: '' })
  const instructionsValueRef = useRef({ ...instructions })
  const instructionsTimers = useRef<Partial<Record<InstructionKey, number>>>({})
  const [deepseekBaseUrl, setDeepseekBaseUrl] = useState('')

  // DeepSeek API Key 采用行内 Save / Clear，不随 blur 误存
  const [apiKey, setApiKey] = useState<string | undefined>()
  const [revealedKey, setRevealedKey] = useState<string | undefined>()
  const [showKey, setShowKey] = useState(false)
  const [revealing, setRevealing] = useState(false)
  const [savingKey, setSavingKey] = useState(false)

  // 本机浏览器设置（localStorage）
  const [localSettings, setLocalSettings] = useState(readLocalSettings)
  const savedLocalRef = useRef(localSettings)
  const [finderError, setFinderError] = useState('')
  const [sshError, setSshError] = useState('')
  const [copyStatus, setCopyStatus] = useState('')

  const helperCommand = import.meta.env.VITE_HELPER_INSTALL_URL
    ? `curl -fsSL '${import.meta.env.VITE_HELPER_INSTALL_URL}' | sh` : ''

  const flashSaved = () => {
    if (!mountedRef.current) return
    setSavedNotice(true)
    if (savedTimerRef.current !== null) window.clearTimeout(savedTimerRef.current)
    savedTimerRef.current = window.setTimeout(() => {
      savedTimerRef.current = null
      if (mountedRef.current) setSavedNotice(false)
    }, 2000)
  }

  useEffect(() => {
    if (!saved.data || pendingRef.current > 0) return
    serverRef.current = saved.data
    setSettings(saved.data)
    for (const { key } of instructionFields) {
      if (!focusedRef.current.has(key)) instructionsValueRef.current[key] = saved.data[key]
    }
    setInstructions({ ...instructionsValueRef.current })
    if (!initializedRef.current) {
      initializedRef.current = true
      setDeepseekBaseUrl(saved.data.deepseek.baseUrl)
      return
    }
    if (!focusedRef.current.has('deepseekBaseUrl') && !sectionErrors.deepseekBaseUrl) {
      setDeepseekBaseUrl(saved.data.deepseek.baseUrl)
    }
  }, [saved.data, sectionErrors.deepseekBaseUrl])

  useEffect(() => {
    const onLocation = () => {
      if (location.hash === '#desktop-helper') setTab('mac')
      if (location.hash === '#read-aloud') setTab('features')
    }
    window.addEventListener('hashchange', onLocation)
    window.addEventListener('mindeck:navigation', onLocation)
    return () => {
      window.removeEventListener('hashchange', onLocation)
      window.removeEventListener('mindeck:navigation', onLocation)
    }
  }, [])

  const settingsLoaded = settings !== null
  useEffect(() => {
    if (tab === 'mac' && location.hash === '#desktop-helper') {
      document.getElementById('desktop-helper')?.scrollIntoView({ block: 'start' })
    }
    if (tab === 'features' && location.hash === '#read-aloud') document.getElementById('read-aloud')?.scrollIntoView({ block: 'start' })
  }, [tab, settingsLoaded])

  // 串行提交服务端修改：始终基于最新已确认配置合并，避免快速连点竞态或非法草稿跨分组阻塞
  const commitServer = (
    errorKey: ErrorKey,
    patch: PatchSettingsBody,
    opts?: { optimistic?: boolean; onSuccess?: (s: Settings) => void },
  ): Promise<boolean> => {
    if (!serverRef.current) return Promise.resolve(false)
    setSectionErrors((prev) => (prev[errorKey] ? { ...prev, [errorKey]: undefined } : prev))
    if (opts?.optimistic !== false) {
      setSettings(prev => prev && mergeSettingsPatch(prev, patch))
    }
    pendingRef.current += 1
    if (mountedRef.current) setSavingCount((n) => n + 1)

    const run = async (): Promise<boolean> => {
      try {
        const updated = await api.patchSettings(patch)
        serverRef.current = updated
        queryClient.setQueryData(['settings'], updated)
        if (mountedRef.current) {
          setSectionErrors((prev) => (prev[errorKey] ? { ...prev, [errorKey]: undefined } : prev))
          if (errorKey === 'deepseek' || errorKey === 'deepseekBaseUrl' || errorKey === 'deepseekKey') testConnection.reset()
        }
        opts?.onSuccess?.(updated)
        flashSaved()
        return true
      } catch (error) {
        if (mountedRef.current) {
          setSectionErrors((prev) => ({ ...prev, [errorKey]: (error as Error).message }))
          setSavedNotice(false)
        }
        return false
      } finally {
        pendingRef.current -= 1
        if (mountedRef.current) {
          setSavingCount((n) => Math.max(0, n - 1))
          if (pendingRef.current === 0 && serverRef.current) setSettings(serverRef.current)
        }
      }
    }

    const next = queueRef.current.then(run, run)
    queueRef.current = next.then(() => undefined, () => undefined)
    return next
  }

  const setInstructionDraft = (key: InstructionKey, value: string) => {
    instructionsValueRef.current[key] = value
    setInstructions({ ...instructionsValueRef.current })
  }

  const saveInstruction = (key: InstructionKey) => {
    window.clearTimeout(instructionsTimers.current[key])
    delete instructionsTimers.current[key]
    const base = serverRef.current
    if (!base) return
    const raw = instructionsValueRef.current[key]
    const trimmed = raw.trim()
    if (trimmed === base[key] && pendingRef.current === 0) {
      if (!focusedRef.current.has(key) && raw !== trimmed) setInstructionDraft(key, trimmed)
      return
    }
    void commitServer(key, { [key]: trimmed }, {
      optimistic: false,
      onSuccess: (updated) => {
        if (mountedRef.current && instructionsValueRef.current[key] === raw && !focusedRef.current.has(key)) {
          setInstructionDraft(key, updated[key])
        }
      },
    })
  }

  useEffect(() => {
    mountedRef.current = true
    return () => {
      for (const { key } of instructionFields) {
        if (instructionsTimers.current[key] !== undefined) saveInstruction(key)
      }
      if (savedTimerRef.current !== null) window.clearTimeout(savedTimerRef.current)
      mountedRef.current = false
    }
  }, [queryClient])

  const onProviderField = async (p: ProviderId, field: 'model' | 'effort' | 'permissionMode', value: string) => {
    if (!settings) return
    if (field === 'permissionMode' && value === 'bypass' && settings[p].permissionMode !== 'bypass') {
      const ok = await dialog.confirm({
        title: `Set the default permission mode for ${providerName[p]} to bypass approval?`,
        message: 'New sessions will run any command without approval, and any device that can reach this Hub can trigger it. Use at your own risk.',
        ok: 'Bypass approval',
        danger: true,
      })
      if (!ok) return
    }
    void commitServer(p, { [p]: {
      [field]: value,
      ...(field === 'model' && !getEffortOptions(p, value).some(option => option.value === settings[p].effort) && { effort: '' }),
    } })
  }

  const saveDeepseekBaseUrl = async (raw = deepseekBaseUrl): Promise<boolean> => {
    const base = serverRef.current
    if (!base) return false
    const trimmed = raw.trim()
    const normalized = trimmed.replace(/\/+$/, '')
    if (normalized === base.deepseek.baseUrl) {
      setSectionErrors((prev) => (prev.deepseekBaseUrl ? { ...prev, deepseekBaseUrl: undefined } : prev))
      if (raw !== base.deepseek.baseUrl) setDeepseekBaseUrl(base.deepseek.baseUrl)
      return true
    }
    return commitServer(
      'deepseekBaseUrl',
      { deepseek: { baseUrl: trimmed } },
      {
        optimistic: false,
        onSuccess: (updated) => {
          if (mountedRef.current) setDeepseekBaseUrl(updated.deepseek.baseUrl)
        },
      },
    )
  }

  const saveDeepseekKey = async () => {
    const trimmed = apiKey?.trim()
    if (!trimmed || savingKey) return
    setSavingKey(true)
    try {
      await commitServer(
        'deepseekKey',
        { deepseek: { apiKey: trimmed } },
        {
          optimistic: false,
          onSuccess: () => {
            if (!mountedRef.current) return
            setApiKey(undefined)
            setRevealedKey(undefined)
            setShowKey(false)
          },
        },
      )
    } finally {
      if (mountedRef.current) setSavingKey(false)
    }
  }

  const clearDeepseekKey = async () => {
    if (savingKey) return
    const ok = await dialog.confirm({
      title: 'Clear DeepSeek API key?',
      message: 'DeepSeek sessions and connection tests will stop working until you save a new key.',
      ok: 'Clear',
      danger: true,
    })
    if (!ok) return
    setSavingKey(true)
    try {
      await commitServer(
        'deepseekKey',
        { deepseek: { apiKey: '' } },
        {
          optimistic: false,
          onSuccess: () => {
            if (!mountedRef.current) return
            setApiKey(undefined)
            setRevealedKey(undefined)
            setShowKey(false)
          },
        },
      )
    } finally {
      if (mountedRef.current) setSavingKey(false)
    }
  }

  const toggleKey = async () => {
    if (showKey) {
      setShowKey(false)
      setRevealedKey(undefined)
      return
    }
    if (apiKey === undefined && settings?.deepseek.apiKeyConfigured) {
      setRevealing(true)
      setSectionErrors((prev) => (prev.deepseekKey ? { ...prev, deepseekKey: undefined } : prev))
      try {
        const result = await api.revealDeepseekKey()
        setRevealedKey(result.apiKey)
        setShowKey(true)
      } catch (error) {
        setSectionErrors((prev) => ({ ...prev, deepseekKey: (error as Error).message }))
      } finally {
        setRevealing(false)
      }
    } else setShowKey(true)
  }

  const onTestDeepseek = async () => {
    if (await saveDeepseekBaseUrl()) testConnection.mutate()
  }

  const persistLocal = (patch: Partial<LocalSettings>, onError: (msg: string) => void): boolean => {
    const next: LocalSettings = { ...savedLocalRef.current, ...patch }
    try {
      saveLocalSettings(next)
    } catch {
      onError('Could not save settings in this browser. Check browser storage permissions.')
      return false
    }
    savedLocalRef.current = next
    setLocalSettings((cur) => ({ ...cur, ...patch }))
    flashSaved()
    return true
  }

  const onLocalModeChange = (mode: LocalSettings['mode']) => {
    if (isLocalConnection(mode)) {
      setFinderError('')
      setSshError('')
    }
    setLocalSettings((cur) => ({ ...cur, mode }))
    persistLocal({ mode }, setFinderError)
  }

  const saveFinder = (remoteRaw = localSettings.remote, localRaw = localSettings.local): boolean => {
    const remote = remoteRaw.trim()
    const local = localRaw.trim()
    const cur = savedLocalRef.current
    if (!isLocalConnection(cur.mode) && local && (!remote.startsWith('/') || !local.startsWith('/'))) {
      setFinderError('Use absolute paths starting with / for the Finder mapping.')
      return false
    }
    setFinderError('')
    if (remote === cur.remote && local === cur.local) {
      if (remoteRaw !== remote || localRaw !== local) setLocalSettings((s) => ({ ...s, remote, local }))
      return true
    }
    return persistLocal({ remote, local }, setFinderError)
  }

  const saveSsh = (hostRaw = localSettings.sshHost): boolean => {
    const sshHost = hostRaw.trim()
    const cur = savedLocalRef.current
    if (!isLocalConnection(cur.mode) && sshHost && !/^[A-Za-z0-9][A-Za-z0-9._@-]*$/.test(sshHost)) {
      setSshError('Enter an SSH host alias or user@hostname, without spaces or command options.')
      return false
    }
    setSshError('')
    if (sshHost === cur.sshHost) {
      if (hostRaw !== sshHost) setLocalSettings((s) => ({ ...s, sshHost }))
      return true
    }
    return persistLocal({ sshHost }, setSshError)
  }

  const selectTab = (next: SettingsTab) => {
    setTab(next)
    if (next !== 'mac' && location.hash === '#desktop-helper') {
      history.replaceState(history.state, '', location.pathname + location.search)
    }
    scrollRef.current?.scrollTo({ top: 0 })
  }

  const keyDirty = Boolean(apiKey?.trim())

  return (
    <div className={styles.page}>
      <div className={`${styles.card} ${layout.card}`}>
        <div className={layout.top}>
          <div className={styles.head}>
            <button type="button" className={styles.back} onClick={() => goBack('/')} aria-label="Back">
              <ChevronLeft size={18} />
            </button>
            <h1 className={styles.title}>Settings</h1>
            {savingCount > 0 ? (
              <span className={layout.saveStatus} role="status">Saving…</span>
            ) : savedNotice ? (
              <span className={layout.saveStatus} data-state="saved" role="status">
                <Check size={13} /> Saved
              </span>
            ) : null}
          </div>
          <div className={layout.tabs} role="tablist" aria-label="Settings sections">
            {tabs.map((t) => (
              <button
                key={t.id}
                type="button"
                role="tab"
                className={layout.tab}
                aria-selected={tab === t.id}
                onClick={() => selectTab(t.id)}
              >
                {t.label}
              </button>
            ))}
          </div>
        </div>

        <div ref={scrollRef} className={`${styles.scroll} ${layout.body}`} role="tabpanel">
          {saved.error && <div className={styles.error}>{saved.error.message}</div>}

          {tab === 'providers' && settings &&
            providerIds.map((p) => (
              <section key={p} className={layout.section} aria-labelledby={`${p}-heading`}>
                <div className={layout.sectionHead}>
                  <h2 id={`${p}-heading`}>{providerName[p]}</h2>
                  {p === 'deepseek' && settings.deepseek.enabled !== false && settings.deepseek.apiKeyConfigured && (
                    <button
                      type="button"
                      className={styles.compactSecondary}
                      disabled={savingCount > 0 || testConnection.isPending || keyDirty || Boolean(sectionErrors.deepseekBaseUrl)}
                      onClick={() => void onTestDeepseek()}
                    >
                      {testConnection.isPending ? 'Testing…' : 'Test connection'}
                    </button>
                  )}
                </div>
                <label className={`${styles.field} ${layout.field}`}>
                  <span>Enabled</span>
                  <Switch aria-label={providerName[p] + ' enabled'} checked={settings[p].enabled !== false}
                    onChange={enabled => void commitServer(p, { [p]: { enabled } })} />
                </label>
                {settings[p].enabled !== false && <>
                  {p === 'deepseek' && <>
                    <div className={`${styles.field} ${layout.field}`}>
                      <label htmlFor="deepseek-base-url">API endpoint</label>
                      <input
                        id="deepseek-base-url"
                        className={styles.input}
                        type="url"
                        value={deepseekBaseUrl}
                        spellCheck={false}
                        onFocus={() => focusedRef.current.add('deepseekBaseUrl')}
                        onChange={(e) => {
                          setDeepseekBaseUrl(e.target.value)
                          if (sectionErrors.deepseekBaseUrl) setSectionErrors((prev) => ({ ...prev, deepseekBaseUrl: undefined }))
                        }}
                        onBlur={() => {
                          focusedRef.current.delete('deepseekBaseUrl')
                          void saveDeepseekBaseUrl()
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault()
                            void saveDeepseekBaseUrl()
                          }
                        }}
                      />
                      {sectionErrors.deepseekBaseUrl && <div className={styles.error}>{sectionErrors.deepseekBaseUrl}</div>}
                    </div>
                    <div className={`${styles.field} ${layout.field}`}>
                      <label htmlFor="deepseek-api-key">API Key</label>
                      <div className={styles.secret}>
                        <input
                          id="deepseek-api-key"
                          className={styles.input}
                          type={showKey ? 'text' : 'password'}
                          value={apiKey ?? (showKey ? revealedKey ?? '' : '')}
                          placeholder={settings.deepseek.apiKeyConfigured ? '••••••••••••••••' : 'Enter DeepSeek API key'}
                          autoComplete="off"
                          spellCheck={false}
                          disabled={revealing || savingKey}
                          onChange={(e) => {
                            const v = e.target.value
                            if (revealedKey !== undefined) setRevealedKey(undefined)
                            setApiKey(v ? v : undefined)
                            if (sectionErrors.deepseekKey) setSectionErrors((prev) => ({ ...prev, deepseekKey: undefined }))
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' && keyDirty) {
                              e.preventDefault()
                              void saveDeepseekKey()
                            }
                          }}
                        />
                        <button
                          type="button"
                          className={styles.compactRowButton}
                          disabled={revealing}
                          onClick={() => void toggleKey()}
                          aria-label={showKey ? 'Hide API key' : 'Show API key'}
                          aria-pressed={showKey}
                          title={showKey ? 'Hide API key' : 'Show API key'}
                        >
                          {showKey ? <EyeOff size={16} /> : <Eye size={16} />}
                        </button>
                        <button
                          type="button"
                          className={`${keyDirty ? styles.primary : styles.secondary} ${layout.inlineSave}`}
                          disabled={!keyDirty || savingKey}
                          onClick={() => void saveDeepseekKey()}
                        >
                          {savingKey ? 'Saving…' : 'Save'}
                        </button>
                      </div>
                      <div className={layout.keyMeta}>
                        <span>{settings.deepseek.apiKeyConfigured ? 'Saved. Enter a new key to replace.' : 'Stored on this Hub.'}</span>
                        {settings.deepseek.apiKeyConfigured && (
                          <button type="button" className={layout.clearKey} disabled={savingKey} onClick={() => void clearDeepseekKey()}>
                            Clear
                          </button>
                        )}
                      </div>
                      {sectionErrors.deepseekKey && <div className={styles.error}>{sectionErrors.deepseekKey}</div>}
                    </div>
                  </>}
                  <div className={`${styles.field} ${layout.field}`}>
                    <span>Model</span>
                    <Select
                      ariaLabel={`${providerName[p]} model`}
                      value={settings[p].model}
                      onChange={(v) => void onProviderField(p, 'model', v)}
                      options={p === 'deepseek' ? [...modelOptions[p]] : [{ value: '', label: 'Default' }, ...modelOptions[p]]}
                    />
                  </div>
                  {p !== 'deepseek' && (
                    <div className={`${styles.field} ${layout.field}`}>
                      <span>Reasoning effort</span>
                      <Select
                        ariaLabel={`${providerName[p]} reasoning effort`}
                        value={settings[p].effort}
                        onChange={(v) => void onProviderField(p, 'effort', v)}
                        options={[{ value: '', label: 'Default' }, ...getEffortOptions(p, settings[p].model)]}
                      />
                    </div>
                  )}
                  <div className={`${styles.field} ${layout.field}`}>
                    <span>Permissions</span>
                    <Select
                      ariaLabel={`${providerName[p]} permissions`}
                      value={settings[p].permissionMode}
                      onChange={(v) => void onProviderField(p, 'permissionMode', v)}
                      options={[...permissionModeOptions]}
                    />
                    {settings[p].permissionMode === 'bypass' && (
                      <div className={styles.error}>Runs any command without approval; any device that can reach this Hub can trigger it. Use at your own risk.</div>
                    )}
                  </div>
                  {p === 'deepseek' && (testConnection.error || testConnection.data) && (
                    <div className={layout.connectionInfo}>
                      {testConnection.error && <div className={styles.error}>{testConnection.error.message}</div>}
                      {testConnection.data && <div className={styles.ok}>Connected: {testConnection.data.baseUrl} · {testConnection.data.model}</div>}
                    </div>
                  )}
                </>}
                {sectionErrors[p] && <div className={layout.connectionInfo}><div className={styles.error}>{sectionErrors[p]}</div></div>}
              </section>
            ))}

          {tab === 'features' && settings && <>
            <section className={layout.section} aria-labelledby="instructions-heading">
              <div className={layout.sectionHead}><h2 id="instructions-heading">Instructions</h2></div>
              {instructionFields.map(({ key, label, help }) => (
                <div key={key} className={`${styles.field} ${layout.field}`}>
                  <label htmlFor={key}>{label}</label>
                  <textarea
                    id={key}
                    className={`${styles.input} ${layout.instructions}`}
                    rows={5}
                    aria-describedby={`${key}-help`}
                    value={instructions[key]}
                    onFocus={() => focusedRef.current.add(key)}
                    onChange={(e) => {
                      setInstructionDraft(key, e.target.value)
                      window.clearTimeout(instructionsTimers.current[key])
                      instructionsTimers.current[key] = window.setTimeout(() => saveInstruction(key), 700)
                    }}
                    onBlur={() => {
                      focusedRef.current.delete(key)
                      saveInstruction(key)
                    }}
                  />
                  <small id={`${key}-help`} className={layout.keyMeta}>{help}</small>
                  {sectionErrors[key] && <div className={styles.error}>{sectionErrors[key]}</div>}
                </div>
              ))}
            </section>
            <TtsSettings settings={settings.tts} error={sectionErrors.tts} save={patch => commitServer('tts', { tts: patch }, { optimistic: false })} />
            <section className={layout.section} aria-labelledby="reviewer-heading">
              <div className={layout.sectionHead}><h2 id="reviewer-heading">Reviews</h2></div>
              <RoleFields title="Reviewer" settings={settings} role={settings.reviewer}
                onChange={reviewer => void commitServer('reviewer', { reviewer })} />
              <label className={`${styles.field} ${layout.field}`}>
                <span>Auto-review high-risk Room changes</span>
                <Switch checked={settings.reviewer.autoReview ?? true} aria-describedby="auto-review-help"
                  onChange={autoReview => void commitServer('reviewer', { reviewer: { autoReview } })} />
              </label>
              <p id="auto-review-help" className={layout.connectionInfo}>The Room lead sends high-risk changes for an independent, read-only review without asking each time.</p>
              {sectionErrors.reviewer && <div className={styles.error}>{sectionErrors.reviewer}</div>}
            </section>
            {settings.room && (
              <section className={layout.section} aria-labelledby="room-heading">
                <div className={layout.sectionHead}><h2 id="room-heading">Room</h2></div>
                <RoleFields title="Lead" settings={settings} role={roomLeadRole(settings.room)}
                  onChange={({ provider, model, effort }) => void commitServer('room', {
                    room: { defaultLead: provider, leadModel: model, leadEffort: effort },
                  })} />
                <p className={layout.connectionInfo}>Rooms follow this default until you choose a lead in the Room.</p>
                <RoleFields title="Worker (Scout &amp; Execute)" settings={settings} role={settings.room.worker ?? defaultRoomWorker}
                  onChange={worker => void commitServer('room', { room: { worker } })} />
                {sectionErrors.room && <div className={styles.error}>{sectionErrors.room}</div>}
              </section>
            )}
          </>}

          {tab === 'mac' && <>
            <section className={layout.section} aria-labelledby="desktop-heading">
              <div className={layout.sectionHead}><h2 id="desktop-heading">Finder &amp; Terminal</h2></div>
              <div id="desktop-helper" className={layout.helperSetup}>
                <h3>Install desktop helper on this Mac</h3>
                <p className={layout.connectionInfo}>Install MinDeck Finder on the Mac where you use this browser.</p>
                {helperCommand ? <>
                  <p className={layout.connectionInfo}>Paste this command into that Mac’s terminal to install or update the helper. No Xcode or source download needed.</p>
                  <textarea className={`${styles.input} ${layout.installCommand}`} aria-label="Helper install command" readOnly rows={3} value={helperCommand} onFocus={(e) => e.currentTarget.select()} />
                  <button type="button" className={styles.compactSecondary} onClick={async () => {
                    try {
                      await navigator.clipboard.writeText(helperCommand)
                      setCopyStatus('Copied. Run it in the terminal on this Mac.')
                    } catch {
                      setCopyStatus('Could not copy. Select the command above and copy it manually.')
                    }
                  }}>Copy install command</button>
                  {copyStatus && <p className={layout.connectionInfo} role="status">{copyStatus}</p>}
                </> : (
                  <details className={layout.sourceInstall}>
                    <summary>Install from source in the meantime</summary>
                    <p>On the Mac running this browser, download the project source or copy these two files, keeping their folders:</p>
                    <pre>scripts/install-finder-helper.sh{'\n'}scripts/finder-helper/main.swift</pre>
                    <p>With Xcode Command Line Tools installed, run this from the project folder:</p>
                    <pre>bash scripts/install-finder-helper.sh</pre>
                    <p>The helper is installed in ~/Applications/MinDeck Finder.app. Return here to configure your mapping and SSH host, then test again.</p>
                  </details>
                )}
                <details className={layout.sourceInstall}>
                  <summary>Nothing opens?</summary>
                  <p>Install MinDeck Finder on the Mac running this browser. If it is already installed, run the install command again and allow your browser to open the app when prompted.</p>
                  <p>For Finder, check that the folder exists on this Mac; mount remote shares and check the folder mapping below. For remote SSH, install iTerm2, allow MinDeck Finder to control it in System Settings → Privacy &amp; Security → Automation, and check iTerm2 for connection errors or login prompts.</p>
                </details>
              </div>
              <div className={`${styles.field} ${layout.field}`}>
                <span>Hub location</span>
                <Select
                  ariaLabel="Hub location"
                  value={localSettings.mode}
                  onChange={(mode) => onLocalModeChange(mode as LocalSettings['mode'])}
                  options={[
                    { value: 'auto', label: 'Auto' },
                    { value: 'local', label: 'This Mac' },
                    { value: 'remote', label: 'Remote Mac' },
                  ]}
                />
              </div>
              <p className={layout.connectionInfo}>Saved in this browser only. Auto treats localhost and loopback addresses as this Mac. For an SSH tunnel, choose Remote Mac.</p>
              {isLocalConnection(localSettings.mode) && (
                <p className={layout.connectionInfo}>Finder opens local paths directly. Terminal opens a new window in the project folder. If you installed the Hub on this Mac with the installer, the helper is already included.</p>
              )}
            </section>

            {!isLocalConnection(localSettings.mode) && <>
              <section className={layout.section} aria-labelledby="finder-heading">
                <div className={layout.sectionHead}>
                  <h2 id="finder-heading">Finder on this Mac</h2>
                  <button
                    type="button"
                    className={styles.compactSecondary}
                    disabled={!localSettings.remote.trim() || !localSettings.local.trim() || Boolean(finderError)}
                    onClick={() => {
                      if (saveFinder()) openProjectFinder(savedLocalRef.current.remote)
                    }}
                  >
                    Test Finder
                  </button>
                </div>
                <label className={`${styles.field} ${layout.field}`}>
                  <span>Hub folder</span>
                  <input
                    className={styles.input}
                    value={localSettings.remote}
                    placeholder="/Users/you"
                    onChange={(e) => {
                      setLocalSettings((s) => ({ ...s, remote: e.target.value }))
                      setFinderError('')
                    }}
                    onBlur={() => saveFinder()}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault()
                        saveFinder()
                      }
                    }}
                  />
                </label>
                <label className={`${styles.field} ${layout.field}`}>
                  <span>Mounted folder on this Mac</span>
                  <input
                    className={styles.input}
                    value={localSettings.local}
                    placeholder="/Volumes/Your share"
                    onChange={(e) => {
                      setLocalSettings((s) => ({ ...s, local: e.target.value }))
                      setFinderError('')
                    }}
                    onBlur={() => saveFinder()}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault()
                        saveFinder()
                      }
                    }}
                  />
                </label>
                {finderError && <div className={layout.connectionInfo}><div className={styles.error}>{finderError}</div></div>}
                <p className={layout.connectionInfo}>Mount the shared folder on this Mac first, then map its path here. Test Finder opens the mapped folder; check Finder to confirm. Saved in this browser only; clear the mounted folder to disable.</p>
              </section>

              <section className={layout.section} aria-labelledby="terminal-heading">
                <div className={layout.sectionHead}>
                  <h2 id="terminal-heading">iTerm2 on this Mac</h2>
                  <button
                    type="button"
                    className={styles.compactSecondary}
                    disabled={!localSettings.sshHost.trim() || Boolean(sshError)}
                    onClick={() => {
                      if (saveSsh()) openProjectTerminal(savedLocalRef.current.remote || '/')
                    }}
                  >
                    Test SSH
                  </button>
                </div>
                <label className={`${styles.field} ${layout.field}`}>
                  <span>SSH host</span>
                  <input
                    className={styles.input}
                    value={localSettings.sshHost}
                    placeholder="mac-mini"
                    autoCapitalize="none"
                    spellCheck={false}
                    onChange={(e) => {
                      setLocalSettings((s) => ({ ...s, sshHost: e.target.value }))
                      setSshError('')
                    }}
                    onBlur={() => saveSsh()}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault()
                        saveSsh()
                      }
                    }}
                  />
                </label>
                {sshError && <div className={layout.connectionInfo}><div className={styles.error}>{sshError}</div></div>}
                <p className={layout.connectionInfo}>Requires iTerm2 on this Mac. Use a host alias from ~/.ssh/config or user@hostname; configure ports and keys in SSH config. Test SSH opens the Hub folder (or / if unset); check iTerm2 to confirm. Saved in this browser only; Finder mapping is not used.</p>
              </section>
            </>}
          </>}

          {tab === 'skills' && <SkillsSection />}
          {tab === 'secrets' && <SecretsSection />}
        </div>
      </div>
    </div>
  )
}
