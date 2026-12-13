import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Download, Pencil, Plus, Trash2 } from 'lucide-react'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { skillNamePattern, type SkillDetail, type SkillInput, type SkillSummary } from '@mindeck/shared'
import { api } from '../api'
import { ContentDialog, dialog } from './Dialog'
import form from './NewSessionDialog.module.css'
import modal from './Dialog.module.css'
import manage from '../pages/Manage.module.css'
import settings from '../pages/SettingsPage.module.css'
import rows from '../pages/WorkspacesPage.module.css'
import styles from './SkillsSection.module.css'

const extras = (count: number) => count + (count === 1 ? ' extra file' : ' extra files')

export function SkillsSection() {
  const client = useQueryClient()
  const list = useQuery({ queryKey: ['skills', 'managed'], queryFn: api.skills })
  const refresh = () => client.invalidateQueries({ queryKey: ['skills'] })
  const [editing, setEditing] = useState<SkillDetail | 'new' | null>(null)
  const [importing, setImporting] = useState(false)
  const detail = useMutation({ mutationFn: api.skill, onSuccess: setEditing })
  const remove = useMutation({ mutationFn: api.deleteSkill, onSuccess: refresh })
  async function confirmRemove(s: SkillSummary) {
    if (await dialog.confirm({ title: `Delete ${s.name}?`, ok: 'Delete', danger: true,
      message: s.extraFileCount ? `This permanently deletes SKILL.md and ${extras(s.extraFileCount)} in its directory.` : 'This permanently deletes the skill directory.' })) remove.mutate(s.name)
  }
  const error = list.error ?? detail.error ?? remove.error
  return <section className={settings.section} aria-labelledby="skills-heading">
    <div className={settings.sectionHead}><h2 id="skills-heading">Skills</h2>
      <div className={styles.actions}>
        <button className={manage.compactSecondary} onClick={() => setImporting(true)}><Download size={14} /> Import from local</button>
        <button className={manage.compactSecondary} onClick={() => setEditing('new')}><Plus size={14} /> New skill</button>
      </div>
    </div>
    {list.isPending && <p className={manage.empty}>Loading skills…</p>}
    {list.data?.skills.length === 0 && <p className={manage.empty}>No skills yet</p>}
    {list.data?.skills.map((s) => <div key={s.name} className={rows.item}>
      <div className={styles.info}><div className={styles.meta}><code>{s.name}</code><small className={styles.tag}>{s.trigger === 'auto' ? 'Auto' : 'Manual'}</small></div>
        {s.description && <span>{s.description}</span>}
        {s.extraFileCount > 0 && <small>{extras(s.extraFileCount)}</small>}
      </div>
      <button className={manage.compactRowButton} aria-label={'Edit ' + s.name} disabled={detail.isPending} onClick={() => detail.mutate(s.name)}><Pencil size={14} /></button>
      <button className={manage.compactRowButton} data-danger aria-label={'Delete ' + s.name} disabled={remove.isPending} onClick={() => void confirmRemove(s)}><Trash2 size={14} /></button>
    </div>)}
    {error && <div role="alert"><details className={settings.failure}>
      <summary>Couldn’t {remove.error ? 'delete the skill' : detail.error ? 'open the skill' : 'load skills'}. Check your connection and try again.</summary>
      {error.message}
    </details></div>}
    {editing && <SkillEditor skill={editing === 'new' ? undefined : editing} onClose={() => setEditing(null)} onSaved={refresh} />}
    {importing && <ImportSkills onClose={() => setImporting(false)} onImported={refresh} />}
  </section>
}

function SkillEditor({ skill, onClose, onSaved }: { skill?: SkillDetail; onClose: () => void; onSaved: () => Promise<void> }) {
  const [input, setInput] = useState<SkillInput>(skill ?? { name: '', description: '', trigger: 'manual', content: '' })
  const [preview, setPreview] = useState(false)
  const save = useMutation({ mutationFn: () => api.saveSkill(input, skill?.name), onSuccess: async () => { await onSaved(); onClose() } })
  return <ContentDialog formSheet title={skill ? 'Edit skill' : 'New skill'} onClose={onClose}>
    <form onSubmit={(e) => { e.preventDefault(); save.mutate() }}>
      <div data-sheet-body className={form.body}>
        <label className={form.field}>Name<input className={manage.input} required maxLength={100} pattern={skillNamePattern} title="Lowercase letters, digits, hyphens and underscores" readOnly={!!skill} spellCheck={false} autoCapitalize="none" value={input.name} onChange={(e) => setInput({ ...input, name: e.target.value })} /></label>
        <label className={form.field}>Description<input className={manage.input} value={input.description} onChange={(e) => setInput({ ...input, description: e.target.value })} /></label>
        <div className={form.field}><span>Trigger</span><div className={styles.switch} role="group" aria-label="Trigger">
          {(['manual', 'auto'] as const).map((value) => <button type="button" key={value} aria-pressed={input.trigger === value} onClick={() => setInput({ ...input, trigger: value })}>{value === 'manual' ? 'Manual only' : 'Auto + Manual'}</button>)}
        </div></div>
        <div className={form.field}><div className={form.labelRow}><label htmlFor="skill-body">Markdown</label>
          <button type="button" className={form.link} aria-pressed={preview} onClick={() => setPreview(!preview)}>{preview ? 'Edit Markdown' : 'Preview'}</button></div>
          {preview ? <div className={styles.preview}><Markdown remarkPlugins={[remarkGfm]}>{input.content || 'No content yet'}</Markdown></div>
            : <textarea id="skill-body" className={styles.editor} rows={8} value={input.content} onChange={(e) => setInput({ ...input, content: e.target.value })} />}
        </div>
        {!!skill?.extraFileCount && <small>{extras(skill.extraFileCount)} · Read-only</small>}
        {save.error && <span role="alert" className={manage.error}>{save.error.message}</span>}
      </div>
      <div className={modal.actions}><button type="button" className={modal.secondary} onClick={onClose}>Cancel</button>
        <button className={modal.primary} disabled={save.isPending || !input.name}>Save</button></div>
    </form>
  </ContentDialog>
}

function ImportSkills({ onClose, onImported }: { onClose: () => void; onImported: () => Promise<void> }) {
  const candidates = useQuery({ queryKey: ['local-skills'], queryFn: api.localSkills, staleTime: 0 })
  const [selected, setSelected] = useState<string[]>([])
  const batch = useMutation({ mutationFn: () => api.importSkills(selected), onSuccess: async () => {
    setSelected([])
    await Promise.all([onImported(), candidates.refetch()])
  } })
  const error = candidates.error ?? batch.error
  return <ContentDialog formSheet title="Import from local" onClose={onClose}>
    <div data-sheet-body>
      <div className={styles.candidates}>
        {candidates.isPending && <p>Scanning local skills…</p>}
        {candidates.data?.length === 0 && <p>No local skills found</p>}
        {candidates.data?.map((s) => <label className={styles.candidate} key={s.sourcePath}>
          <input type="checkbox" aria-label={s.name + ' from ' + s.source} disabled={s.alreadyExists || batch.isPending} checked={selected.includes(s.sourcePath)}
            onChange={(e) => setSelected(e.target.checked ? [...selected, s.sourcePath] : selected.filter((p) => p !== s.sourcePath))} />
          <span className={styles.info}><code>{s.name}</code><small>{[s.source, s.extraFileCount ? extras(s.extraFileCount) : '', s.alreadyExists ? 'Already exists' : ''].filter(Boolean).join(' · ')}</small>
            {s.description && <span>{s.description}</span>}</span>
        </label>)}
      </div>
      {error && <p className={manage.error} role="alert">{error.message}</p>}
      {batch.data && <div className={styles.result} role="status">
        {batch.data.filter((r) => r.status === 'imported').length} imported · {batch.data.filter((r) => r.status === 'skipped').length} skipped
        {batch.data.filter((r) => r.status === 'failed').map((r) => <div key={r.sourcePath}>{r.sourcePath} — {r.message}</div>)}
      </div>}
    </div>
    <div className={modal.actions}>
      <button className={modal.secondary} onClick={onClose}>{batch.data ? 'Done' : 'Cancel'}</button>
      <button className={modal.primary} disabled={!selected.length || batch.isPending} onClick={() => batch.mutate()}>{batch.isPending ? 'Importing…' : `Import selected (${selected.length})`}</button>
    </div>
  </ContentDialog>
}
