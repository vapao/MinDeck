import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ChevronDown, ChevronRight, FileDiff, Folder, RefreshCw, Server } from 'lucide-react'
import type { ChangedFile } from '@mindeck/shared'
import { showDiff } from './FilePreview'
import { FilesPanel } from './FilesPanel'
import { ServicesPanel, useServices } from './ServicesPanel'
import { api, type FileTarget } from '../api'
import { ProjectSidebar, TasksTab } from './ProjectSidebar'
import { dialog } from './Dialog'
import { useSessions } from '../session/useSessions'
import styles from './ChangesPanel.module.css'

// 项目侧栏（桌面端）：改动 diff、文件管理与项目服务。
// version 在一轮结束 / 工具完成时递增，面板据此节流刷新，不轮询。

type Props = { target: FileTarget; cwd: string; version?: number; busy?: boolean; onReview?: () => void; tasks?: ReactNode; taskCount?: number }

// 目录树：只含有改动的路径；只有一个子目录的目录链压成一行（apps/web/src）
type TreeNode = { name: string; dirs: TreeNode[]; files: ChangedFile[] }

function buildTree(files: ChangedFile[]): TreeNode {
  const root: TreeNode = { name: '', dirs: [], files: [] }
  for (const f of files) {
    const segs = f.path.split('/')
    let node = root
    for (const seg of segs.slice(0, -1)) {
      let next = node.dirs.find((d) => d.name === seg)
      if (!next) node.dirs.push((next = { name: seg, dirs: [], files: [] }))
      node = next
    }
    node.files.push(f)
  }
  const compact = (n: TreeNode): TreeNode => {
    while (n.dirs.length === 1 && n.files.length === 0 && n !== root) n = { ...n.dirs[0], name: `${n.name}/${n.dirs[0].name}` }
    return { ...n, dirs: n.dirs.map(compact) }
  }
  return compact(root)
}

// 右侧统计：修改显示 +加 −减；新增 / 删除 / 重命名只给一个字母
function FileStat({ f }: { f: ChangedFile }) {
  if (f.status === '?' || f.status === 'A') return <span className={styles.stat} data-kind="add">A</span>
  if (f.status === 'D') return <span className={styles.stat} data-kind="del">D</span>
  return (
    <span className={styles.stat}>
      {f.status === 'R' && <span data-kind="rename">R</span>}
      {f.additions !== null && f.additions > 0 && <span data-kind="add">+{f.additions}</span>}
      {f.deletions !== null && f.deletions > 0 && <span data-kind="del">−{f.deletions}</span>}
    </span>
  )
}

type TreeProps = { node: TreeNode; path: string; depth: number; collapsed: Set<string>; toggle: (path: string) => void; onSelect: (path: string) => void }
function Tree({ node, path, depth, collapsed, toggle, onSelect }: TreeProps) {
  return (
    <>
      {node.dirs.map((d) => {
        const dirPath = path ? `${path}/${d.name}` : d.name
        const open = !collapsed.has(dirPath)
        return (
          <div key={d.name}>
            <button type="button" className={`${styles.file} ${styles.dir}`} style={{ paddingLeft: 8 + depth * 14 }} aria-expanded={open} onClick={() => toggle(dirPath)} title={dirPath}>
              {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              <Folder size={14} />
              <span className={styles.dirName}>{d.name}</span>
            </button>
            {open && <Tree node={d} path={dirPath} depth={depth + 1} collapsed={collapsed} toggle={toggle} onSelect={onSelect} />}
          </div>
        )
      })}
      {node.files.map((f) => (
        <button key={f.path} type="button" className={styles.file} style={{ paddingLeft: 8 + depth * 14 }} onClick={() => onSelect(f.path)} title={f.path}>
          <span className={styles.fileName}>{f.path.split('/').pop()}</span>
          <FileStat f={f} />
        </button>
      ))}
    </>
  )
}

export function useDiscardChange(target: FileTarget, files: ChangedFile[], busy: boolean) {
  const client = useQueryClient()
  // diff 弹窗打开期间列表可能刷新：丢弃时按路径取最新的 Git 状态和忙碌状态
  const latest = useRef({ files, busy })
  useEffect(() => { latest.current = { files, busy } })
  return async (path: string) => {
    const file = latest.current.files.find((f) => f.path === path)
    const reason = !file ? 'File is no longer in Changes; refresh and try again' : file.discardDisabled ?? (latest.current.busy ? 'Wait for the current task to finish' : undefined)
    if (!file || reason) {
      await dialog.alert({ title: 'Could not discard changes', message: reason! })
      return false
    }
    try {
      const confirmed = await dialog.confirm({
        title: file.discard === 'delete' ? 'Delete added file?' : 'Discard changes?',
        message: `${file.path}\n\n${file.discard === 'delete' ? 'This file is not in the last commit. It will be deleted and removed from staging.' : 'Restore this file to the last commit (HEAD), discarding both staged and unstaged changes.'}\n\nThis affects all uncommitted changes to this file, including changes made by other tasks or editors. This cannot be undone here.`,
        ok: file.discard === 'delete' ? 'Delete file' : 'Discard changes', danger: true,
      })
      if (!confirmed) return false
      await api.discardChange(target, { path: file.path, base: file.base, discard: file.discard })
      return true
    } catch (err) {
      await dialog.alert({ title: 'Could not discard changes', message: (err as Error).message })
      return false
    } finally {
      await Promise.all(['changes', 'diff', 'file', 'projectFiles', 'output'].map((key) => client.invalidateQueries({ queryKey: [key] })))
    }
  }
}

export function ChangesPanel({ target, cwd, version = 0, busy = false, onReview, tasks, taskCount = 0 }: Props) {
  const changes = useQuery({ queryKey: ['changes', target], queryFn: () => api.listChanges(target) })
  const sessions = useSessions()
  const activeSessions = sessions.data?.filter((s) => s.status === 'running' || s.status === 'waiting_user' || (s.backgroundTasks ?? 0) > 0).map((s) => s.id).sort().join(',')
  const [discarding, setDiscarding] = useState(false)
  const tabKey = 'workspaceId' in target ? 'roomTab:' + target.workspaceId : null
  const [tab, setTab] = useState(() => {
    const saved = tabKey && sessionStorage.getItem(tabKey)
    return saved && ['files', 'services', 'tasks'].includes(saved) ? saved : 'changes'
  })
  const selectTab = (next: string) => {
    if (tabKey) sessionStorage.setItem(tabKey, next)
    if (next === 'changes') void changes.refetch()
    setTab(next)
  }
  // 记折叠的目录而非展开的：新出现的改动目录默认展开
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set())
  // 事件密集时（一轮里连着几十次 Edit）合并成 1.5s 一次
  const { refetch } = changes
  useEffect(() => {
    const t = setTimeout(() => refetch(), 1500)
    return () => clearTimeout(t)
  }, [version, busy, activeSessions, refetch])
  const services = useServices()
  const workspaces = useQuery({ queryKey: ['workspaces'], queryFn: api.listWorkspaces })
  const workspaceId = 'workspaceId' in target ? target.workspaceId : workspaces.data?.find((w) => w.path === cwd)?.id

  const files = changes.data?.files ?? []
  const discardFile = useDiscardChange(target, files, busy)
  const discard = async (path: string) => {
    setDiscarding(true)
    try { return await discardFile(path) } finally { setDiscarding(false) }
  }
  return (
    <ProjectSidebar room={!!tasks} tabs={<>
        <button type="button" className={styles.tab} aria-pressed={tab === 'changes'} onClick={() => selectTab('changes')}><FileDiff size={14} />Changes{changes.data?.git && <code className={styles.count}>{files.length}</code>}</button>
        <button type="button" className={styles.tab} aria-pressed={tab === 'files'} onClick={() => selectTab('files')}><Folder size={14} />Files</button>
        <button type="button" className={styles.tab} aria-pressed={tab === 'services'} onClick={() => selectTab('services')}><Server size={14} />Services{services.data?.some((s) => s.running && workspaceId === s.workspaceId) && <span className={styles.runningDot} />}</button>
        {tasks && <TasksTab count={taskCount} active={tab === 'tasks'} onClick={() => selectTab('tasks')} />}
      </>}>
      <section className={styles.filesPane} style={{ display: tab === 'changes' ? 'flex' : 'none' }}>
      <div className={styles.sectionHead}>
        <span>Working tree</span>
        {changes.data?.git && files.length > 0 && onReview && <button type="button" className={styles.review} onClick={onReview}>Review</button>}
        <button type="button" className={styles.iconButton} onClick={() => refetch()} disabled={changes.isFetching} aria-label="Refresh" title="Refresh changes">
          <RefreshCw size={14} className={changes.isFetching ? styles.spin : undefined} />
        </button>
      </div>
      <div className={styles.body}>
        {changes.error ? (
          <div className={styles.empty}>{changes.error.message}</div>
        ) : changes.data && !changes.data.git ? (
          <div className={styles.empty}>Not a git repository</div>
        ) : files.length === 0 ? (
          <div className={styles.empty}>{changes.data ? 'Working tree clean' : '…'}</div>
        ) : (
          <Tree node={buildTree(files)} path="" depth={0} collapsed={collapsed} toggle={(path) => setCollapsed((prev) => { const next = new Set(prev); if (next.has(path)) next.delete(path); else next.add(path); return next })} onSelect={(path) => showDiff(target, path, discard)} />
        )}
      </div>
      </section>
      <FilesPanel target={target} active={tab === 'files'} version={version} busy={busy || discarding} activity={activeSessions} />
      <ServicesPanel key={cwd} cwd={cwd} active={tab === 'services'} />
      {tab === 'tasks' && tasks}
    </ProjectSidebar>
  )
}
