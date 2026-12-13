import { Switch } from '../components/Switch'
import { useEffect, useEffectEvent, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Check, ChevronLeft, ChevronRight } from 'lucide-react'
import { availableProviders, defaultRoomWorker, mergeSettingsPatch, roomLeadRole, type RoleConfig, providerIds, getEffortOptions, modelOptions, permissionModeOptions, type ProviderId, type PatchSettingsBody, type Settings } from '@mindeck/shared'
import { api } from '../api'
import { formatModel, formatEffort, providerName } from '../format'
import { goBack, navigate } from '../router'
import { useOverlay } from '../components/useOverlay'
import { useSettingsKey } from '../components/SettingsKey'
import { Select } from '../components/Select'
import { TtsSettings } from '../components/TtsSettings'
import { SkillsSection } from '../components/SkillsSection'
import { SecretsSection } from '../components/SecretsSection'
import { dialog } from '../components/Dialog'
import styles from './Manage.module.css'
import layout from './SettingsPage.module.css'

// 应用级默认值：新建会话时用；已有会话不受影响。是否生效看会话头部的模型标签。

const sections = [
  { id: 'providers', label: 'Providers' },
  { id: 'instructions', label: 'Instructions' },
  { id: 'agents', label: 'Agents' },
  { id: 'read-aloud', label: 'Read aloud' },
  { id: 'skills', label: 'Skills' },
  { id: 'secrets', label: 'Secrets' },
] as const
type Section = (typeof sections)[number]['id']

const instructionFields = [
  {
    key: 'sessionInstructions',
    label: 'Session instructions',
    help: 'Applies to new sessions, including automations, Room workers and reviews. Existing sessions keep their original instructions.',
  },
  {
    key: 'roomInstructions',
    label: 'Room instructions',
    help: 'Guides how leads and advisors discuss and delegate work in project Rooms. Changes apply the next time they speak.',
  },
] as const
type InstructionKey = (typeof instructionFields)[number]['key']
type TextKey = InstructionKey | 'deepseekBaseUrl'
type ErrorKey = ProviderId | TextKey | 'deepseekKey' | 'reviewer' | 'lead' | 'worker' | 'tts' | 'ttsKey'

function saveError(key: ErrorKey, error: Error & { status?: number }) {
  const { status } = error
  if (status === 400 && key === 'deepseekBaseUrl') return 'Enter an HTTP or HTTPS address without credentials, query parameters or a fragment.'
  if (status === 400) return 'This setting wasn’t accepted. Check the value and try again.'
  if (status === 401) return 'Your session expired. Sign in again to save changes.'
  return status ? 'The Hub couldn’t save this change. Try again.' : 'Couldn’t reach the Hub. Check your connection and try again.'
}

function RoleFields({ title, help, role, settings, onChange }: {
  title: string; help: string; role: RoleConfig; settings: Settings; onChange: (patch: NonNullable<PatchSettingsBody['reviewer']>) => void
}) {
  const { provider, model, effort } = role
  const providers = availableProviders(settings)
  const defaultOption = { value: '', label: 'Provider default' }
  const efforts = getEffortOptions(provider, model || settings[provider].model)
  return <div role="group" aria-label={title}>
    <h3>{title}</h3>
    <p>{help}</p>
    <div className={layout.field}>
      <span>Provider</span>
      <Select ariaLabel={`${title} provider`} value={provider} disabled={!providers.length}
        placeholder={`${providerName[provider]} (unavailable)`}
        options={providers.map(value => ({ value, label: providerName[value] }))}
        onChange={value => { if (value !== provider) onChange({ provider: value as ProviderId }) }} />
    </div>
    <div className={layout.field}>
      <span>Model</span>
      <Select ariaLabel={`${title} model`} value={model ?? ''} options={[defaultOption, ...modelOptions[provider]]}
        onChange={value => onChange({ model: value })} />
    </div>
    {provider !== 'deepseek' && <div className={layout.field}>
      <span>Reasoning effort</span>
      <Select ariaLabel={`${title} reasoning effort`} value={effort ?? ''} options={[defaultOption, ...efforts]}
        onChange={value => onChange({ effort: value })} />
    </div>}
  </div>
}

export function SettingsPage({ desktop }: { desktop: boolean }) {
  const queryClient = useQueryClient()
  const saved = useQuery({ queryKey: ['settings'], queryFn: api.getSettings })
  const testConnection = useMutation({ mutationFn: api.testDeepseek })

  const [section, setSection] = useState<Section | null>(() =>
    location.hash === '#read-aloud' ? 'read-aloud' : desktop ? 'providers' : null)
  const [fromList, setFromList] = useState(false)
  const current = section ?? (desktop ? 'providers' : null)
  const [expanded, setExpanded] = useState<Partial<Record<ProviderId, boolean>>>({})
  const scrollRef = useRef<HTMLDivElement>(null)
  const backToList = () => { setSection(null); setFromList(false) }
  useOverlay(fromList, backToList)

  const serverRef = useRef<Settings | null>(null)
  const pendingRef = useRef(0)
  const queueRef = useRef<Promise<void>>(Promise.resolve())
  const focusedRef = useRef(new Set<TextKey>())
  const mountedRef = useRef(true)

  const [settings, setSettings] = useState<Settings | null>(null)
  const [sectionErrors, setSectionErrors] = useState<Partial<Record<ErrorKey, Error>>>({})
  const [savingCount, setSavingCount] = useState(0)
  const [savedNotice, setSavedNotice] = useState(false)
  const savedTimerRef = useRef<number | null>(null)

  // 只为正在编辑或尚未保存成功的文本保留草稿，其他分组保存时不覆盖它。
  const [drafts, setDrafts] = useState<Partial<Record<TextKey, string>>>({})
  const draftRef = useRef(drafts)
  const pendingText = useRef<Partial<Record<TextKey, { value: string; result: Promise<boolean> }>>>({})
  const instructionsTimers = useRef<Partial<Record<InstructionKey, number>>>({})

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
  }, [saved.data])

  useEffect(() => {
    const onLocation = () => {
      if (location.hash === '#read-aloud') {
        setSection('read-aloud')
        setFromList(false)
      }
    }
    window.addEventListener('hashchange', onLocation)
    window.addEventListener('mindeck:navigation', onLocation)
    return () => {
      window.removeEventListener('hashchange', onLocation)
      window.removeEventListener('mindeck:navigation', onLocation)
    }
  }, [])

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: 0 })
  }, [current])

  // 串行提交服务端修改：始终基于最新已确认配置合并，避免快速连点竞态或非法草稿跨分组阻塞
  const commitServer = (
    errorKey: ErrorKey,
    patch: PatchSettingsBody,
    opts?: { optimistic?: boolean },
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
        flashSaved()
        return true
      } catch (error) {
        if (mountedRef.current) {
          setSectionErrors((prev) => ({ ...prev, [errorKey]: error as Error }))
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

  const setDraft = (key: TextKey, value?: string) => {
    draftRef.current = { ...draftRef.current, [key]: value }
    setDrafts(draftRef.current)
  }

  const saveText = (key: TextKey): Promise<boolean> => {
    if (key !== 'deepseekBaseUrl') {
      window.clearTimeout(instructionsTimers.current[key])
      delete instructionsTimers.current[key]
    }
    const raw = draftRef.current[key]
    const base = serverRef.current
    if (!base || raw === undefined) return Promise.resolve(true)
    const endpoint = key === 'deepseekBaseUrl'
    const value = endpoint ? raw.trim().replace(/\/+$/, '') : raw.trim()
    // 失焦、Enter 和防抖可能指向同一次编辑。改回原值时也要考虑排队中的修改。
    const pending = pendingText.current[key]
    if (pending?.value === value) return pending.result
    if (!pending && value === (endpoint ? base.deepseek.baseUrl : base[key])) {
      if (!focusedRef.current.has(key)) setDraft(key)
      setSectionErrors(prev => ({ ...prev, [key]: undefined }))
      return Promise.resolve(true)
    }
    const patch = endpoint ? { deepseek: { baseUrl: raw.trim() } } : { [key]: value }
    const result = commitServer(key, patch, { optimistic: false })
    pendingText.current[key] = { value, result }
    void result.then(ok => {
      if (pendingText.current[key]?.result !== result) return
      delete pendingText.current[key]
      if (ok && mountedRef.current && draftRef.current[key] === raw && !focusedRef.current.has(key)) setDraft(key)
    })
    return result
  }

  const flushText = useEffectEvent(() => {
    for (const { key } of instructionFields) {
      if (instructionsTimers.current[key] !== undefined) void saveText(key)
    }
    if (focusedRef.current.has('deepseekBaseUrl')) void saveText('deepseekBaseUrl')
    focusedRef.current.clear()
  })

  useEffect(() => () => flushText(), [current])
  useEffect(() => {
    mountedRef.current = true
    return () => {
      if (savedTimerRef.current !== null) window.clearTimeout(savedTimerRef.current)
      mountedRef.current = false
    }
  }, [])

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

  const deepseekKey = useSettingsKey('DeepSeek', !!settings?.deepseek.apiKeyConfigured, api.revealDeepseekKey,
    apiKey => commitServer('deepseekKey', { deepseek: { apiKey } }, { optimistic: false }),
    'DeepSeek sessions and connection tests will stop working until you save a new key.')

  const onTestDeepseek = async () => {
    if (await saveText('deepseekBaseUrl')) testConnection.mutate()
  }

  const errors = {
    providers: providerIds.some(p => sectionErrors[p]) || sectionErrors.deepseekBaseUrl || sectionErrors.deepseekKey || testConnection.error,
    instructions: sectionErrors.sessionInstructions || sectionErrors.roomInstructions,
    agents: sectionErrors.lead || sectionErrors.worker || sectionErrors.reviewer,
    'read-aloud': sectionErrors.tts || sectionErrors.ttsKey,
    skills: false, secrets: false,
  }
  const error = (id: ErrorKey) => {
    const cause = sectionErrors[id]
    return cause && <div role="alert" className={styles.error}>
      <details className={layout.failure}>
        <summary>{saveError(id, cause)}</summary>
        {cause.message}
      </details>
    </div>
  }

  return (
    <div className={layout.page}>
      <header className={layout.header}>
        <button type="button" className={layout.back} aria-label="Back"
          onClick={() => !desktop && current && location.hash !== '#read-aloud' ? backToList() : goBack('/')}>
          <ChevronLeft size={desktop ? 18 : 32} />
        </button>
        <h1 className={styles.title}>Settings</h1>
        <span className={layout.saveStatus} role="status">
          {savingCount > 0 ? 'Saving…' : savedNotice && <><Check size={14} /> Saved</>}
        </span>
      </header>

      <div className={layout.body}>
        {(desktop || !current) && <nav aria-label="Settings sections" className={layout.nav}>
          {sections.map(({ id, label }) => (
            <button type="button" key={id} aria-current={current === id ? 'page' : undefined}
              onClick={() => {
                if (location.hash) navigate('/settings', { replace: true })
                setSection(id)
                if (!desktop) setFromList(true)
              }}>
              {label}
              {errors[id] && <span className={layout.issue} aria-label="Needs attention">!</span>}
              {!desktop && <ChevronRight size={16} />}
            </button>
          ))}
        </nav>}

        <div ref={scrollRef} className={layout.content} hidden={!current} data-form-sheet>
          {current !== 'skills' && current !== 'secrets' && <>
            {saved.error && <div className={styles.error} role="alert">Couldn’t load settings. Check your connection and reload.</div>}
            {saved.isPending && <div className={styles.empty}>Loading settings…</div>}
          </>}
          {current === 'providers' && settings && <section aria-labelledby="providers-heading">
            <div className={layout.sectionHead}><h2 id="providers-heading">Providers</h2></div>
            {providerIds.map(p => {
              const config = settings[p]
              const enabled = config.enabled !== false
              const open = enabled && !!expanded[p]
              const bypass = config.permissionMode === 'bypass'
              return <div key={p} className={layout.provider}>
                <div className={layout.summary}>
                  <div className={layout.identity}>
                    {enabled ? <button type="button" className={layout.disclosure} aria-expanded={open}
                      aria-controls={open ? p + '-options' : undefined}
                      onClick={() => setExpanded(prev => ({ ...prev, [p]: !open }))}>
                      {providerName[p]}<ChevronRight size={16} />
                    </button> : <span className={layout.disabled}>{providerName[p]}</span>}
                    {enabled ? <div className={layout.model}>
                      <code>{formatModel(p, config.model) || 'Default model'}</code>
                      {p !== 'deepseek' && <span> · {formatEffort(p, config.effort) || 'Default'} effort</span>}
                    </div> : <span className={layout.model}>Disabled</span>}
                  </div>
                  {enabled && <span className={layout.permission} data-danger={bypass || undefined}>
                    {bypass ? 'Bypass approval' : 'Ask for approval'}
                  </span>}
                  <Switch aria-label={providerName[p] + ' enabled'} checked={enabled}
                    onChange={enabled => void commitServer(p, { [p]: { enabled } })} />
                </div>
                {error(p)}
                {p === 'deepseek' && !open && <>
                  {error('deepseekBaseUrl')}
                  {error('deepseekKey')}
                  {testConnection.error && <div role="alert" className={styles.error}>Connection failed. Check your endpoint and key.</div>}
                </>}
                {open && <div id={p + '-options'} className={layout.options}>
                  <div className={layout.field}>
                    <span>Model</span>
                    <Select ariaLabel={providerName[p] + ' model'} value={config.model}
                      onChange={v => void onProviderField(p, 'model', v)}
                      options={p === 'deepseek' ? [...modelOptions[p]] : [{ value: '', label: 'Default' }, ...modelOptions[p]]} />
                  </div>
                  {p !== 'deepseek' && <div className={layout.field}>
                    <span>Reasoning effort</span>
                    <Select ariaLabel={providerName[p] + ' reasoning effort'} value={config.effort}
                      onChange={v => void onProviderField(p, 'effort', v)}
                      options={[{ value: '', label: 'Default' }, ...getEffortOptions(p, config.model)]} />
                  </div>}
                  <div className={layout.field}>
                    <span>Permissions</span>
                    <Select ariaLabel={providerName[p] + ' permissions'} value={config.permissionMode}
                      onChange={v => void onProviderField(p, 'permissionMode', v)} options={[...permissionModeOptions]} />
                    {bypass && <div className={styles.error}>Any device that can reach this Hub can run commands in new sessions without your approval.</div>}
                  </div>
                  {p === 'deepseek' && <>
                    <div className={layout.field}>
                      <label htmlFor="deepseek-base-url">API endpoint</label>
                      <input id="deepseek-base-url" className={styles.input} type="url" spellCheck={false}
                        value={drafts.deepseekBaseUrl ?? settings.deepseek.baseUrl}
                        onFocus={() => focusedRef.current.add('deepseekBaseUrl')}
                        onChange={e => {
                          setDraft('deepseekBaseUrl', e.target.value)
                          if (sectionErrors.deepseekBaseUrl) setSectionErrors(prev => ({ ...prev, deepseekBaseUrl: undefined }))
                        }}
                        onBlur={() => { focusedRef.current.delete('deepseekBaseUrl'); void saveText('deepseekBaseUrl') }}
                        onKeyDown={e => { if (e.key === 'Enter') void saveText('deepseekBaseUrl') }} />
                      {error('deepseekBaseUrl')}
                    </div>
                    {deepseekKey.field}
                    {error('deepseekKey')}
                    {settings.deepseek.apiKeyConfigured && <div className={layout.connection}>
                      <button type="button" className={styles.compactSecondary} onClick={() => void onTestDeepseek()}
                        disabled={savingCount > 0 || testConnection.isPending || deepseekKey.dirty || !!sectionErrors.deepseekBaseUrl}>
                        {testConnection.isPending ? 'Testing…' : 'Test connection'}
                      </button>
                      {testConnection.error && <details className={layout.details}>
                        <summary>Connection failed. Check your endpoint and key.</summary>
                        {testConnection.error.message}
                      </details>}
                      {testConnection.data && <span role="status">Connected · {formatModel(p, testConnection.data.model)} · {testConnection.data.baseUrl}</span>}
                    </div>}
                  </>}
                </div>}
              </div>
            })}
          </section>}

          {current === 'instructions' && settings && <section aria-labelledby="instructions-heading">
            <div className={layout.sectionHead}><h2 id="instructions-heading">Instructions</h2></div>
            {instructionFields.map(({ key, label, help }) => (
              <div key={key} className={layout.editor}>
                <label htmlFor={key}>{label}</label>
                <p id={key + '-help'}>{help}</p>
                <textarea id={key} className={styles.input + ' ' + layout.instructions} rows={7}
                  aria-describedby={key + '-help'} value={drafts[key] ?? settings[key]}
                  onFocus={() => focusedRef.current.add(key)}
                  onChange={e => {
                    setDraft(key, e.target.value)
                    window.clearTimeout(instructionsTimers.current[key])
                    instructionsTimers.current[key] = window.setTimeout(() => saveText(key), 700)
                  }}
                  onBlur={() => { focusedRef.current.delete(key); void saveText(key) }} />
                {error(key)}
              </div>
            ))}
            <p className={layout.note}>Blind reviewers receive neither set of instructions.</p>
          </section>}

          {current === 'agents' && settings && <section aria-labelledby="agents-heading">
            <div className={layout.sectionHead}><h2 id="agents-heading">Agents</h2></div>
            {settings.room && <>
              <div className={layout.group}>
                <RoleFields title="Lead" help="Leads the discussion unless you choose another lead in the Room."
                  settings={settings} role={roomLeadRole(settings.room)}
                  onChange={({ provider, model, effort }) => void commitServer('lead', {
                    room: { defaultLead: provider, leadModel: model, leadEffort: effort },
                  })} />
                {error('lead')}
              </div>
              <div className={layout.group}>
                <RoleFields title="Worker" help="Investigates questions and carries out tasks assigned in a Room."
                  settings={settings} role={settings.room.worker ?? defaultRoomWorker}
                  onChange={worker => void commitServer('worker', { room: { worker } })} />
                {error('worker')}
              </div>
            </>}
            <div className={layout.group}>
              <RoleFields title="Reviewer" help="Reviews plans and changes in sessions and Rooms."
                settings={settings} role={settings.reviewer}
                onChange={reviewer => void commitServer('reviewer', { reviewer })} />
              <label className={layout.review}>
                <span>Auto-review high-risk Room changes
                  <small id="auto-review-help">Project Room leads request an independent, read-only review without asking you first.</small>
                </span>
                <Switch checked={settings.reviewer.autoReview ?? true} aria-describedby="auto-review-help"
                  onChange={autoReview => void commitServer('reviewer', { reviewer: { autoReview } })} />
              </label>
              {error('reviewer')}
            </div>
          </section>}

          {settings && <TtsSettings active={current === 'read-aloud'} settings={settings.tts}
            error={error('tts')} keyError={error('ttsKey')}
            save={patch => commitServer(patch.apiKey === undefined ? 'tts' : 'ttsKey', { tts: patch }, { optimistic: false })} />}
          {current === 'skills' && <SkillsSection />}
          {current === 'secrets' && <SecretsSection />}
        </div>
      </div>
    </div>
  )
}
