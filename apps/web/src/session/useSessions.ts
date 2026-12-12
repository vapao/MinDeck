import { useQuery, type QueryClient } from '@tanstack/react-query'
import type { InboxResponse, Session } from '@mindeck/shared'
import { api, readRetry } from '../api'
import { navigation, navigate } from '../router'
import { getCollapsed, listedSessions, sessionGroups } from './sessionList'
import { getSeen } from './seen'
import { readDraft } from './drafts'
import { dialog } from '../components/Dialog'

// 会话列表没有走 WS：单用户场景下 5s 轮询足够，也避免为侧栏再开一路订阅
export const useSessions = () => useQuery({ queryKey: ['sessions'], queryFn: api.listSessions, ...readRetry, refetchInterval: 5000, refetchIntervalInBackground: true })

// 用关闭前的列表找邻居，再用刷新后的可见行排除同删的子会话、失去可见子项的定时父会话等。
export async function leaveSession(client: QueryClient, id: string) {
  const before = client.getQueryData<Session[]>(['sessions']) ?? []
  const refresh = client.invalidateQueries({ queryKey: ['sessions'] })
  if (location.pathname !== '/s/' + id) return
  if (!window.matchMedia('(min-width: 1024px)').matches) {
    navigate(navigation.state().root, { replace: true })
    return
  }
  await refresh
  if (location.pathname !== '/s/' + id) return
  const inbox = client.getQueryData<InboxResponse>(['inbox', false])
  const collapsed = getCollapsed()
  const seen = getSeen()
  const visible = (sessions: Session[]) => {
    const { listed, runs } = listedSessions(sessions, inbox, 'active')
    return sessionGroups(listed, runs, collapsed, seen, key => !!readDraft(key).trim()).flatMap(group => group.visible.map(row => row.s))
  }
  const rows = visible(before)
  const after = client.getQueryState<Session[]>(['sessions'])
  const remaining = after?.status === 'success' ? visible(after.data!.filter(s => s.id !== id)) : []
  const ids = new Set(remaining.map(s => s.id))
  const index = rows.findIndex(s => s.id === id)
  const cwd = before.find(s => s.id === id)?.cwd
  const neighbors = index < 0 ? [] : [...rows.slice(index + 1), ...rows.slice(0, index).reverse()].filter(s => ids.has(s.id))
  const next = neighbors.find(s => s.cwd === cwd) ?? remaining.find(s => s.cwd === cwd) ?? neighbors[0] ?? remaining[0]
  navigate(next ? '/s/' + next.id : '/sessions', { replace: true })
}

// 删除前确认；有子会话（含孙会话、子会话的分叉）时让用户选只删这个还是整棵子树。null = 取消
export async function confirmDeleteSession(sessions: Session[] | undefined, id: string): Promise<{ descendants: boolean } | null> {
  const tree = [id]
  for (let i = 0; i < tree.length; i++) tree.push(...(sessions ?? []).filter((s) => s.parentId === tree[i]).map((s) => s.id))
  const count = tree.length - 1
  const message = 'The session and all its history will be deleted permanently.'
  if (!count) return (await dialog.confirm({ title: 'Delete this session?', message, ok: 'Delete', danger: true })) ? { descendants: false } : null
  const descendants = await dialog.confirm({
    title: 'Delete this session?',
    message: `${message} It has ${count} sub-session${count > 1 ? 's' : ''} (including inactive ones); if kept, they stay as standalone sessions.`,
    ok: `Delete with ${count} sub-session${count > 1 ? 's' : ''}`,
    cancel: 'Delete this only',
    danger: true,
  })
  return descendants === null ? null : { descendants }
}
