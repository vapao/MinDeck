import { droppedProjectFiles, type UploadFile } from './projectDrop'
import { Switch } from './Switch'
import { useEffect, useRef, useState, type DragEvent, type HTMLAttributes } from 'react'
import { flushSync } from 'react-dom'
import { useQuery, useQueryClient, useIsFetching } from '@tanstack/react-query'
import { ChevronDown, ChevronRight, File, FilePlus, Folder, FolderPlus, RefreshCw, Search, Trash2, Upload, X } from 'lucide-react'
import { maxProjectUploadBytes, projectUploadConflict, type DeleteProjectEntryBody as Entry } from '@mindeck/shared'
import { api, fileTargetUrl, type FileTarget } from '../api'
import { showFile, usePreviewPath } from './FilePreview'
import { dialog } from './Dialog'
import styles from './ChangesPanel.module.css'

type Actions = { dropZone: (path: string) => HTMLAttributes<HTMLDivElement>; onUpload: (path: string) => void; disabled?: string; onCreate: (parent: string, dir: boolean) => void; onDelete: (entry: Entry) => void }
type Props = { target: FileTarget; active: boolean; version: number; busy: boolean; activity?: string }

export function FilesPanel({ target, active, version, busy, activity }: Props) {
  const client = useQueryClient()
  const targetUrl = fileTargetUrl(target)
  const previewing = usePreviewPath(target)
  const [hidden, setHidden] = useState(() => localStorage.getItem('files:showHidden') === 'true')
  const [search, setSearch] = useState('')
  const [query, setQuery] = useState('')
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())
  const [writing, setWriting] = useState(false)
  const rootFiles = useQuery({ queryKey: ['projectFiles', targetUrl, 'dir', '', hidden], queryFn: () => api.listProjectFiles(target, '', '', hidden), enabled: active })
  const disabled = busy ? 'Wait for the current task to finish' : writing ? 'File operation in progress' : rootFiles.data?.writeDisabled ?? (!rootFiles.data || rootFiles.error ? 'Refresh files before making changes' : undefined)
  const fetching = useIsFetching({ queryKey: ['projectFiles', targetUrl] }) > 0
  const refresh = () => client.invalidateQueries({ queryKey: ['projectFiles', targetUrl] })
  useEffect(() => {
    const timer = setTimeout(() => setQuery(search.trim()), 250)
    return () => clearTimeout(timer)
  }, [search])
  useEffect(() => {
    const timer = setTimeout(() => { void client.invalidateQueries({ queryKey: ['projectFiles', targetUrl] }) }, 1500)
    return () => clearTimeout(timer)
  }, [version, busy, activity, targetUrl, client])
  const results = useQuery({
    queryKey: ['projectFiles', targetUrl, 'search', query, hidden],
    queryFn: () => api.listProjectFiles(target, '', query, hidden),
    enabled: active && !!query,
  })
  const searching = !!search.trim()
  const invalidate = () => Promise.all(['projectFiles', 'changes', 'diff', 'output'].map((key) => client.invalidateQueries({ queryKey: [key] })))
  const create = async (parent: string, dir: boolean) => {
    if (disabled) return
    setWriting(true)
    try {
      const value = await dialog.prompt({ title: dir ? 'New folder' : 'New file', message: `Create ${dir ? 'a folder' : 'an empty file'} in ${parent || 'the project root'}.`, placeholder: dir ? 'Folder name' : 'File name', ok: 'Create' })
      if (value === null) return
      const name = value.trim()
      if (!name || name.includes('/') || name === '.' || name === '..' || name.toLowerCase() === '.git') throw new Error('Enter a single file or folder name, without slashes. Git metadata is protected.')
      await api.createProjectEntry(target, { path: parent ? `${parent}/${name}` : name, dir })
      setSearch('')
      setQuery('')
      if (parent) setExpanded((prev) => new Set([...prev, parent]))
    } catch (err) {
      await dialog.alert({ title: 'Could not create entry', message: (err as Error).message })
    } finally {
      await invalidate()
      setWriting(false)
    }
  }
  const remove = async (entry: Entry) => {
    if (disabled) return
    setWriting(true)
    try {
      if (!await dialog.confirm({
        title: entry.dir ? 'Delete folder and its contents?' : 'Delete file?',
        message: `${entry.path}\n\n${entry.dir ? 'Permanently delete this folder and everything inside, including hidden, ignored and untracked files.' : 'Permanently delete this file. If this entry is a symbolic link, only the link is deleted.'}\n\nThis does not move anything to Trash. Uncommitted content may not be recoverable with Git.`,
        ok: entry.dir ? 'Delete folder' : 'Delete file', danger: true,
      })) return
      await api.deleteProjectEntry(target, { path: entry.path, dir: entry.dir })
      // 先卸载已删除目录的查询，再刷新缓存，避免请求已经不存在的目录。
      flushSync(() => setExpanded((prev) => new Set([...prev].filter((path) => path !== entry.path && !path.startsWith(entry.path + '/')))))
    } catch (err) {
      await dialog.alert({ title: 'Could not delete entry', message: (err as Error).message })
    } finally {
      await invalidate()
      setWriting(false)
    }
  }
  const picker = useRef<HTMLInputElement>(null)
  const destination = useRef('')
  const uploading = useRef(false)
  const [notice, setNotice] = useState('')
  const [dragTarget, setDragTarget] = useState<string | null>(null)
  async function upload(parent: string, selection: Promise<UploadFile[]>) {
    if (disabled || uploading.current) return
    uploading.current = true
    setWriting(true)
    let done = 0
    let skipped = 0
    try {
      const files = await selection
      if (!files.length) { setNotice('No files to upload'); return }
      for (const { path, file } of files) {
        const name = parent ? parent + '/' + path : path
        setNotice(`Uploading ${done + skipped + 1} of ${files.length} · ${name}`)
        if (file.size > maxProjectUploadBytes) throw new Error(`${name} exceeds 256 MiB`)
        try { await api.uploadProjectFile(target, name, file) }
        catch (error) {
          if (!(error instanceof Error && 'status' in error && error.status === 409 && error.message === projectUploadConflict)) throw error
          if (!await dialog.confirm({ title: 'Replace existing file?', message: name, ok: 'Replace', cancel: 'Skip', danger: true })) {
            skipped++
            continue
          }
          await api.uploadProjectFile(target, name, file, true)
        }
        done++
      }
      setNotice(`Uploaded ${done} of ${files.length} ${files.length === 1 ? 'file' : 'files'}${skipped ? ` · ${skipped} skipped` : ''}`)
      if (parent) setExpanded(prev => new Set([...prev, parent]))
    } catch (error) {
      setNotice(`Upload stopped · ${done} uploaded · ${(error as Error).message}`)
    } finally {
      await invalidate()
      uploading.current = false
      setWriting(false)
    }
  }
  function dropZone(path: string): HTMLAttributes<HTMLDivElement> {
    const blocked = !!disabled || path.split('/').some(part => part.toLowerCase() === '.git')
    function over(e: DragEvent) {
      if (!e.dataTransfer.types.includes('Files')) return
      e.preventDefault()
      e.stopPropagation()
      e.dataTransfer.dropEffect = blocked ? 'none' : 'copy'
      setDragTarget(blocked ? null : path)
    }
    return {
      className: dragTarget === path ? styles.dropTarget : undefined,
      onDragOver: over,
      onDragLeave: e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragTarget(null) },
      onDrop: e => {
        if (!e.dataTransfer.types.includes('Files')) return
        e.preventDefault()
        e.stopPropagation()
        setDragTarget(null)
        if (!blocked) void upload(path, droppedProjectFiles(e.dataTransfer))
      },
    }
  }
  const actions: Actions = { disabled, dropZone, onCreate: create, onDelete: remove, onUpload: path => {
    destination.current = path
    picker.current?.click()
  } }
  const rootDrop = dropZone('')
  return <div {...rootDrop} className={`${styles.filesPane} ${rootDrop.className ?? ''}`} style={{ display: active ? 'flex' : 'none' }}>
    <input type="file" multiple hidden ref={picker} onChange={e => {
      const files = Array.from(e.target.files ?? [], file => ({ file, path: file.name }))
      e.target.value = ''
      if (files.length) void upload(destination.current, Promise.resolve(files))
    }} />
    <div className={styles.fileControls}>
      <div className={styles.searchBox}>
        <Search size={14} />
        <input aria-label="Search project files" placeholder="Search files by name or path…" value={search} onChange={(e) => setSearch(e.target.value)} />
        {search && <button type="button" className={styles.iconButton} aria-label="Clear file search" onClick={() => { setSearch(''); setQuery('') }}><X size={14} /></button>}
      </div>
      <div className={styles.fileOptions}>
        <label><Switch checked={hidden} onChange={checked => { setHidden(checked); localStorage.setItem('files:showHidden', String(checked)) }} />Show hidden files</label>
        <span className={styles.fileActions}>
          <EntryActions path="" dir {...actions} />
          <button type="button" className={styles.iconButton} onClick={refresh} disabled={fetching} aria-label="Refresh files"><RefreshCw size={14} className={fetching ? styles.spin : undefined} /></button>
        </span>
      </div>
    </div>
    {notice && <p className={styles.lockNotice} role="status">{notice}</p>}
    {'workspaceId' in target && rootFiles.data?.writeDisabled && <p className={styles.lockNotice}>{rootFiles.data.writeDisabled}</p>}
    <div className={styles.body} hidden={searching}>
      <Directory target={target} path="" depth={0} hidden={hidden} active={active && !searching} expanded={expanded} actions={actions} toggle={(path) => setExpanded((prev) => { const next = new Set(prev); if (next.has(path)) next.delete(path); else next.add(path); return next })} />
    </div>
    {searching && <div className={styles.body}>
      {query !== search.trim() || results.isPending ? <div className={styles.empty}>Searching…</div> : results.error ? <div className={styles.empty}>{results.error.message}</div> : <>
        {results.data.entries.map((file) => <div key={file.path} className={styles.fileRow}>
          <button type="button" className={`${styles.file} ${styles.searchResult}`} data-active={previewing === file.path || undefined} title={file.path} onClick={() => showFile(target, file.path)}>
            <File size={14} /><span className={styles.resultText}><span>{file.name}</span><span className={styles.resultPath}>{file.path}</span></span>
          </button>
          <EntryActions {...file} {...actions} />
        </div>)}
        {results.data.truncated ? <div className={styles.empty}>Search limit reached. Results are incomplete; narrow your search.</div> : results.data.entries.length === 0 && <div className={styles.empty}>No files found</div>}
      </>}
    </div>}
  </div>
}

function EntryActions({ path, dir, disabled, onCreate, onDelete, onUpload }: { path: string; dir: boolean } & Actions) {
  const reason = path.split('/').some((part) => part.toLowerCase() === '.git') ? 'Git metadata is protected' : disabled
  return <span className={styles.fileActions}>
    {dir && <>
      <button type="button" className={styles.iconButton} disabled={!!reason} title={reason ?? 'Upload files'} aria-label={`Upload files to ${path || 'project root'}`} onClick={() => onUpload(path)}><Upload size={14} /></button>
      <button type="button" className={styles.iconButton} disabled={!!reason} title={reason ?? 'New file'} aria-label={`New file in ${path || 'project root'}`} onClick={() => onCreate(path, false)}><FilePlus size={14} /></button>
      <button type="button" className={styles.iconButton} disabled={!!reason} title={reason ?? 'New folder'} aria-label={`New folder in ${path || 'project root'}`} onClick={() => onCreate(path, true)}><FolderPlus size={14} /></button>
    </>}
    {path && <button type="button" className={styles.iconButton} disabled={!!reason} title={reason ?? (dir ? 'Delete folder' : 'Delete file')} aria-label={`Delete ${path}`} onClick={() => onDelete({ path, dir })}><Trash2 size={14} /></button>}
  </span>
}

type DirectoryProps = { target: FileTarget; path: string; depth: number; hidden: boolean; active: boolean; expanded: Set<string>; toggle: (path: string) => void; actions: Actions }
function Directory({ target, path, depth, hidden, active, expanded, toggle, actions }: DirectoryProps) {
  const previewing = usePreviewPath(target)
  const q = useQuery({ queryKey: ['projectFiles', fileTargetUrl(target), 'dir', path, hidden], queryFn: () => api.listProjectFiles(target, path, '', hidden), enabled: active })
  if (q.error) return <div className={styles.empty}>{q.error.message}</div>
  if (!q.data) return <div className={styles.empty}>Loading…</div>
  if (!q.data.entries.length) return <div className={styles.empty}>Empty folder</div>
  return <>{q.data.entries.map((file) => <div key={file.path}>
    <DropRow path={file.dir ? file.path : path} directory={file.dir} actions={actions}>
      <button type="button" className={styles.file} data-active={previewing === file.path || undefined} style={{ paddingLeft: 8 + depth * 14 }} title={file.path} aria-expanded={file.dir ? expanded.has(file.path) : undefined} onClick={() => file.dir ? toggle(file.path) : showFile(target, file.path)}>
        {file.dir ? <>{expanded.has(file.path) ? <ChevronDown size={12} /> : <ChevronRight size={12} />}<Folder size={14} /></> : <File size={14} style={{ marginLeft: 20 }} />}
        <span className={styles.fileName}>{file.name}</span>
      </button>
      <EntryActions {...file} {...actions} />
    </DropRow>
    {file.dir && expanded.has(file.path) && <Directory target={target} path={file.path} depth={depth + 1} hidden={hidden} active={active} expanded={expanded} toggle={toggle} actions={actions} />}
  </div>)}</>
}

function DropRow({ path, directory, actions, children }: { path: string; directory: boolean; actions: Actions; children: React.ReactNode }) {
  const props = actions.dropZone(path)
  return <div {...props} className={`${styles.fileRow} ${directory ? props.className ?? '' : ''}`}>{children}</div>
}
