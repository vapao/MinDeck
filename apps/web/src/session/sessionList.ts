import { useSyncExternalStore } from 'react'
import { scheduleRunStatus, type InboxResponse, type Session } from '@mindeck/shared'
import { isUnread } from './seen'

// 折叠状态按 cwd 记在 localStorage，桌面侧栏与移动端列表页共享
const collapsedKey = 'mindeck.collapsed'
const listeners = new Set<() => void>()
let collapsedCache: string = localStorage.getItem(collapsedKey) ?? '[]'
const readCollapsed = () => collapsedCache
const subscribeCollapsed = (cb: () => void) => {
  listeners.add(cb)
  return () => listeners.delete(cb)
}
export function toggleCollapsed(cwd: string) {
  const set = getCollapsed()
  if (!set.delete(cwd)) set.add(cwd)
  collapsedCache = JSON.stringify([...set])
  localStorage.setItem(collapsedKey, collapsedCache)
  for (const cb of listeners) cb()
}

export const useCollapsed = () => new Set<string>(JSON.parse(useSyncExternalStore(subscribeCollapsed, readCollapsed)))
export const getCollapsed = () => new Set<string>(JSON.parse(readCollapsed()))

export type Tab = 'active' | 'inactive'

export type VisibleRuns = Map<string, ReturnType<typeof scheduleRunStatus>>

function activeSessions(sessions: Session[], runs: VisibleRuns, activeId?: string) {
  const active = sessions.filter((s) => !s.archivedAt)
  const byId = new Map(active.map((s) => [s.id, s]))
  const visible = new Set<string>()
  for (const s of active) {
    if (s.scheduleId && !runs.has(s.id) && s.id !== activeId) continue
    // 可见子会话要带出同项目的父会话，否则空闲的定时任务会被过滤掉，子会话就散在顶层。
    let row: Session | undefined = s
    while (row && row.cwd === s.cwd && !visible.has(row.id)) {
      visible.add(row.id)
      row = row.parentId ? byId.get(row.parentId) : undefined
    }
  }
  return active.filter((s) => visible.has(s.id))
}

export function listedSessions(sessions: Session[], inbox: InboxResponse | undefined, tab: Tab, activeId?: string) {
  const needsYou = new Set([...(inbox?.requests ?? []), ...(inbox?.reports ?? [])].map((item) => item.sessionId))
  const ordinary = sessions.filter((s) => !s.roomKind)
  const runs: VisibleRuns = new Map()
  for (const s of ordinary) {
    if (!s.scheduleId) continue
    const run = scheduleRunStatus(s, needsYou.has(s.id))
    if (run.state !== 'ok') runs.set(s.id, run)
  }
  const listed = tab === 'active' ? activeSessions(ordinary, runs, activeId) : ordinary.filter((s) => s.archivedAt)
  return { ordinary, listed, runs }
}

export function sessionGroups(sessions: Session[], runs: VisibleRuns, collapsed: Set<string>, seen: Record<string, string>, hasDraft: (id: string) => boolean) {
  const needsAttention = (s: Session) => runs.has(s.id) || s.status === 'running' || s.status === 'waiting_user' || !!s.backgroundTasks || isUnread(s, seen) || hasDraft(s.id)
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
  const flatten = (s: Session, depth: number): { s: Session; depth: number; run?: ReturnType<typeof scheduleRunStatus> }[] => [{ s, depth, run: runs.get(s.id) }, ...(children.get(s.id) ?? []).flatMap((c) => flatten(c, 1))]
  const groups = new Map<string, Session[]>()
  // sessions 已按 updatedAt 倒序，首次出现的顺序就是分组顺序
  for (const s of sessions) if (!parentOf(s)) groups.set(s.cwd, [...(groups.get(s.cwd) ?? []), s])
  return [...groups].map(([cwd, roots]) => {
    const isCollapsed = collapsed.has(cwd)
    const rows = roots.map((s) => [latest(s), s] as const).sort(([a], [b]) => (a < b ? 1 : a > b ? -1 : 0)).flatMap(([, s]) => flatten(s, 0))
    const visible = isCollapsed ? rows.filter((r) => attention(r.s)) : rows
    return { cwd, isCollapsed, rows, visible }
  })
}
