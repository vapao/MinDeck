import { useQuery } from '@tanstack/react-query'
import type { Resolution } from '@mindeck/shared'
import { dialog } from '../components/Dialog'
import { api, readRetry } from '../api'

// 同会话列表：单用户 5s 轮询足够。侧栏角标和 Inbox 页共用这一份
export const useInbox = (enabled = true) => useQuery({ enabled, queryKey: ['inbox', false], queryFn: ({ signal }) => api.inbox(false, { signal }), ...readRetry, refetchInterval: 5000, refetchIntervalInBackground: true })

export const inboxCount = (data: { requests: unknown[]; reports: unknown[]; todos: unknown[] } | undefined) => (data ? data.requests.length + data.reports.length + data.todos.length : 0)

// 已结算的卡片会立即消失，部分成功的提示须独立于卡片。
export async function resolvePending(id: string, body: Resolution) {
  const result = await api.resolvePending(id, body)
  if (result.warning) void dialog.alert({ title: 'Session not notified', message: result.warning })
  return result
}
