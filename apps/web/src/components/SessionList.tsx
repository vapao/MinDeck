import { RoomDraftBadge } from './RoomDraftBadge'
import { useState, useSyncExternalStore, type ReactNode } from 'react'
import { ChevronDown, ChevronRight, Eye, EyeOff, MessagesSquare, Plus, Trash2 } from 'lucide-react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { Session, SessionStatus } from '@mindeck/shared'
import { api } from '../api'
import { formatTime } from '../format'
import { navigate, roomPath } from '../router'
import { openNewSession } from './NewSessionDialog'
import { dialog } from './Dialog'
import { isUnread, useSeen } from '../session/seen'
import { useDraftSessions } from '../session/drafts'
import { confirmDeleteSession, leaveSession } from '../session/useSessions'
import { useMediaQuery } from '../session/useMediaQuery'
import { useServices } from './ServicesPanel'
import { useInbox } from '../session/useInbox'
import styles from './SessionList.module.css'

// idle 不显示：空闲是常态，逐行写 Idle 只是噪音；跑完还没看过的显示 Done
const statusText: Record<Exclude<SessionStatus, 'idle'>, string> = { running: 'Running', waiting_user: 'Waiting for you', error: 'Error' }

// 折叠状态按 cwd 记在 localStorage，桌面侧栏与移动端列表页共享
const collapsedKey = 'mindeck.collapsed'
const listeners = new Set<() => void>()
let collapsedCache: string = localStorage.getItem(collapsedKey) ?? '[]'
const readCollapsed = () => collapsedCache
const subscribeCollapsed = (cb: () => void) => {
  listeners.add(cb)
  return () => listeners.delete(cb)
}
function toggleCollapsed(cwd: string) {
  const set = new Set<string>(JSON.parse(collapsedCache))
  if (!set.delete(cwd)) set.add(cwd)
  collapsedCache = JSON.stringify([...set])
  localStorage.setItem(collapsedKey, collapsedCache)
  for (const cb of listeners) cb()
}

type Tab = 'active' | 'inactive'

function activeSessions(sessions: Session[], needsYou: Set<string>, activeId?: string) {
  const active = sessions.filter((s) => !s.archivedAt)
  const byId = new Map(active.map((s) => [s.id, s]))
  const visible = new Set<string>()
  for (const s of active) {
    if (s.scheduleId && s.status !== 'running' && s.status !== 'waiting_user' && !needsYou.has(s.id) && s.id !== activeId) continue
    // 可见子会话要带出同项目的父会话，否则空闲的定时任务会被过滤掉，子会话就散在顶层。
    let row: Session | undefined = s
    while (row && row.cwd === s.cwd && !visible.has(row.id)) {
      visible.add(row.id)
      row = row.parentId ? byId.get(row.parentId) : undefined
    }
  }
  return active.filter((s) => visible.has(s.id))
}

// 「Active / Inactive」两个页签，同一套分组列表：Active 是日常工作区，行上可归档 / 永久删除；Inactive 是归档区，行上可恢复 / 永久删除。
// 桌面侧栏与移动端列表页共用（UI 规范 §4）
export function SessionTabs({ sessions, activeId }: { sessions: Session[]; activeId?: string }) {
  const [tab, setTab] = useState<Tab>('active')
  // 手机端行操作是常显的：Active 行上的「移到 Inactive」/ 删除只是噪音，手机只做看与回复，收纳在桌面做
  const desktop = useMediaQuery('(min-width: 1024px)')
  const queryClient = useQueryClient()
  const invalidate = () => queryClient.invalidateQueries({ queryKey: ['sessions'] })
  // 归档失败（如刚跑起来 409）只提示；正在看的会话被归档 / 删除就跳到邻居会话
  const setArchived = useMutation({
    mutationFn: ({ id, archived }: { id: string; archived: boolean }) => api.updateSession(id, { archived }),
    onSuccess: (_, { id, archived }) => {
      invalidate()
      if (archived && id === activeId) leaveSession(sessions, id)
    },
    onError: (err) => dialog.alert({ title: 'Archive failed', message: err.message }),
  })
  const remove = useMutation({
    mutationFn: ({ id, descendants }: { id: string; descendants: boolean }) => api.deleteSession(id, descendants),
    onSuccess: (_, { id }) => {
      invalidate()
      if (id === activeId) leaveSession(sessions, id)
    },
    onError: (err) => dialog.alert({ title: 'Delete failed', message: err.message }),
  })
  const onRemove = async (id: string) => {
    const choice = await confirmDeleteSession(sessions, id)
    if (choice) remove.mutate({ id, ...choice })
  }
  const inbox = useInbox()
  const needsYou = new Set([...(inbox.data?.requests ?? []), ...(inbox.data?.reports ?? [])].map((item) => item.sessionId))
  const ordinary = sessions.filter((s) => !s.roomKind)
  const listed = tab === 'active' ? activeSessions(ordinary, needsYou, activeId) : ordinary.filter((s) => s.archivedAt)
  const actions = (s: Session): Action[] =>
    tab === 'active'
      ? desktop && (s.status === 'idle' || s.status === 'error')
        ? [
            { icon: <EyeOff size={14} />, label: 'Move to inactive', onClick: () => setArchived.mutate({ id: s.id, archived: true }) },
            { icon: <Trash2 size={14} />, label: 'Delete permanently', danger: true, onClick: () => onRemove(s.id) },
          ]
        : []
      : [
          { icon: <Eye size={14} />, label: 'Move back to active', onClick: () => setArchived.mutate({ id: s.id, archived: false }) },
          { icon: <Trash2 size={14} />, label: 'Delete permanently', danger: true, onClick: () => onRemove(s.id) },
        ]

  return (
    <>
      <div className={styles.tabs} role="tablist">
        {(['active', 'inactive'] as const).map((t) => (
          <button key={t} type="button" role="tab" className={styles.tab} aria-selected={tab === t} onClick={() => setTab(t)}>
            {t === 'active' ? 'Active' : 'Inactive'}
          </button>
        ))}
      </div>
      <SessionList all={ordinary} sessions={listed} activeId={activeId} onSelect={(id) => navigate(`/s/${id}`)} actions={actions} empty={tab === 'active' ? 'No active sessions' : 'No inactive sessions'} />
    </>
  )
}

type Action = { icon: ReactNode; label: string; danger?: boolean; onClick: () => void }
type Props = { all: Session[]; sessions: Session[]; activeId?: string; onSelect: (id: string) => void; actions: (s: Session) => Action[]; empty: string }

// 按工作区分组：分组按组内最近活动排；折叠后仍露出运行中、等待、未读完成和有草稿的会话
// 派生会话（MCP create_session）挂在父会话下缩进一级；父会话不在同一列表同一项目里（跨项目、只有一方归档）就照常排，行内注明来源
function SessionList({ all, sessions, activeId, onSelect, actions, empty }: Props) {
  const collapsed = new Set<string>(JSON.parse(useSyncExternalStore(subscribeCollapsed, readCollapsed)))
  const seen = useSeen()
  const drafts = useDraftSessions(sessions)
  const needsAttention = (s: Session) => s.status === 'running' || s.status === 'waiting_user' || !!s.backgroundTasks || isUnread(s, seen) || drafts.has(s.id)
  const byId = new Map(sessions.map((s) => [s.id, s]))
  const parentOf = (s: Session) => {
    const parent = s.parentId ? byId.get(s.parentId) : undefined
    return parent?.cwd === s.cwd ? parent : undefined
  }
  const children = new Map<string, Session[]>()
  for (const s of sessions) {
    const parent = parentOf(s)
    if (parent) children.set(parent.id, [...(children.get(parent.id) ?? []), s])
  }
  // 整棵树按其中最近的活动排，子会话更新时不会被单独顶到父会话前面
  const latest = (s: Session): string => (children.get(s.id) ?? []).reduce((max, c) => { const t = latest(c); return t > max ? t : max }, s.updatedAt)
  const attention = (s: Session): boolean => needsAttention(s) || (children.get(s.id) ?? []).some(attention)
  // 孙会话也挂在直接父会话下，但缩进只到一级，免得侧栏越缩越窄
  const flatten = (s: Session, depth: number): { s: Session; depth: number }[] => [{ s, depth }, ...(children.get(s.id) ?? []).flatMap((c) => flatten(c, 1))]
  const groups = new Map<string, Session[]>()
  // sessions 已按 updatedAt 倒序，首次出现的顺序就是分组顺序
  for (const s of sessions) if (!parentOf(s)) groups.set(s.cwd, [...(groups.get(s.cwd) ?? []), s])
  const origin = (s: Session) => {
    if (!s.parentId || parentOf(s)) return undefined
    const parent = all.find((p) => p.id === s.parentId)
    return parent && (parent.title ?? 'New session')
  }
  // 分组名优先用项目别名；已移除的工作区退回目录名
  const workspaces = useQuery({ queryKey: ['workspaces'], queryFn: api.listWorkspaces })
  const services = useServices()
  const servicesRunning = (cwd: string) => services.data?.some((s) => s.running && s.workspaceId === workspaces.data?.find((w) => w.path === cwd)?.id)

  if (groups.size === 0) return <div className={styles.empty}>{empty}</div>
  return (
    <div className={styles.list}>
      {[...groups].map(([cwd, roots]) => {
        const workspace = workspaces.data?.find((w) => w.path === cwd)
        const alias = workspace?.alias ?? cwd.split('/').pop()
        const isCollapsed = collapsed.has(cwd)
        const rows = roots.map((s) => [latest(s), s] as const).sort(([a], [b]) => (a < b ? 1 : a > b ? -1 : 0)).flatMap(([, s]) => flatten(s, 0))
        const visible = isCollapsed ? rows.filter((r) => attention(r.s)) : rows
        return (
          <section key={cwd} className={styles.group}>
            <div className={styles.groupHeadRow}>
              <button type="button" className={styles.groupHead} onClick={() => toggleCollapsed(cwd)} aria-expanded={!isCollapsed}>
                {isCollapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
                <span className={styles.groupName} title={cwd}>{alias}</span>
                {servicesRunning(cwd) && <span className={styles.serviceDot} title="Services running" />}
                <code className={styles.groupCount}>{rows.length}</code>
              </button>
              {workspace && <>
                <button type="button" className={styles.groupRoom} onClick={() => navigate(roomPath(workspace.id))}
                  aria-label={`Open ${alias} Room`} title={`Open ${alias} Room`}><MessagesSquare size={14} /><RoomDraftBadge roomId={workspace.id} /></button>
                <button type="button" className={styles.groupAdd} onClick={() => openNewSession(cwd)} aria-label={`New session in ${alias}`} title="New session in this project">
                  <Plus size={14} />
                </button>
              </>}
            </div>
            {visible.map(({ s, depth }) => (
              <div key={s.id} className={styles.row} data-child={depth > 0 || undefined}>
                <button type="button" className={styles.item} data-active={s.id === activeId || undefined} onClick={() => onSelect(s.id)}>
                  <span className={styles.body}>
                    <span className={styles.titleRow}>
                      <span className={styles.title}>{s.title ?? 'New session'}</span>
                      {drafts.has(s.id) && <span className={styles.draft} title="Unsent draft">Draft</span>}
                      <span className={styles.time}>{formatTime(s.updatedAt, true)}</span>
                    </span>
                    <span className={styles.metaRow}>
                      <code className={styles.chip}>{s.provider}</code>
                      {origin(s) && <span className={styles.origin} title={`Started by ${origin(s)}`}>↳ {origin(s)}</span>}
                      {s.status === 'idle' && s.backgroundTasks ? (
                        <span className={styles.status} data-status="running">Background</span>
                      ) : s.status === 'idle' ? (
                        isUnread(s, seen) && <span className={styles.status} data-status="done">Done</span>
                      ) : (
                        <span className={styles.status} data-status={s.status}>{statusText[s.status]}</span>
                      )}
                    </span>
                  </span>
                  <ChevronRight size={16} className={styles.chevron} />
                </button>
                <span className={styles.actions}>
                  {actions(s).map((a) => (
                    <button key={a.label} type="button" className={styles.action} data-danger={a.danger || undefined} onClick={a.onClick} aria-label={a.label} title={a.label}>
                      {a.icon}
                    </button>
                  ))}
                </span>
              </div>
            ))}
          </section>
        )
      })}
    </div>
  )
}
