import { useEffect, useReducer } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { roomActivity, roomProviders, type RoomEntry, type RoomPage, type RoomResponse, type RoomServerMessage, type RoomState, type RoomSummary, type Session } from '@mindeck/shared'
import { useReadAloud } from '../components/ReadAloud'
import { markRoomSeen } from './roomSeen'
import { api, fileTargetUrl, readRetry } from '../api'
import type { StreamState } from './useSessionStream'
import { onStreamResume, openStream } from './streamConnection'

export const roomBusy = (s?: Session) => s?.status === 'running' || s?.status === 'waiting_user'
export type RoomReply = {
  kind: 'reply'; key: string; provider: Session['provider']; model: string | null; sessionId: string
  seq?: number; messageId?: string; text: string; done: boolean; durationMs?: number | null; createdAt?: string
}
type Item = RoomReply | Exclude<RoomEntry, { kind: 'assistant' }>
type State = {
  room?: RoomState; items: Item[]; first: number; last: number; hasMore: boolean
  connection: StreamState['connection']; replay: { from: number; to: number; count: number } | null; notFound?: boolean
}
type Action = RoomServerMessage | { type: 'initial'; data: RoomResponse } | { type: 'older'; page: RoomPage }
  | { type: 'missing' } | { type: 'offline' } | { type: 'replayed'; from: number; to: number; count: number } | { type: 'dismiss' }
const initial: State = { items: [], first: 0, last: 0, hasMore: false, connection: 'connecting', replay: null }

function item(entry: RoomEntry): Item {
  if (entry.kind !== 'assistant') return entry
  return { kind: 'reply', key: 'entry-' + entry.seq, seq: entry.seq, provider: entry.provider!, sessionId: entry.sessionId!,
    model: entry.model, createdAt: entry.createdAt, ...entry.payload, done: true }
}

function mergeReply(items: Item[], next: RoomReply) {
  const i = items.findIndex((r) => r.kind === 'reply' && !r.done && r.provider === next.provider &&
    (!r.sessionId || !next.sessionId || r.sessionId === next.sessionId) && (!r.messageId || r.messageId === next.messageId))
  const prior = items[i] as RoomReply | undefined
  return prior ? items.toSpliced(i, 1, { ...next, key: prior.key, text: next.done ? next.text : prior.text + next.text }) : [...items, next]
}

function reduce(s: State, a: Action): State {
  switch (a.type) {
    case 'initial': return { ...initial, room: a.data, items: a.data.entries.map(item), first: a.data.entries[0]?.seq ?? 0,
      last: a.data.entries.at(-1)?.seq ?? 0, hasMore: a.data.hasMore }
    case 'older': {
      const older = a.page.entries.filter((e) => e.seq < s.first)
      return { ...s, items: [...older.map(item), ...s.items], first: older[0]?.seq ?? s.first, hasMore: a.page.hasMore }
    }
    case 'room.entry': {
      if (a.entry.seq <= s.last) return s
      const row = item(a.entry)
      return { ...s, first: s.first || a.entry.seq, last: a.entry.seq, items: row.kind === 'reply' ? mergeReply(s.items, row) : [...s.items, row] }
    }
    case 'room.delta': {
      const member = s.room?.members[a.provider]
      return { ...s, items: mergeReply(s.items, { kind: 'reply', key: a.provider + ':' + a.messageId, provider: a.provider,
        sessionId: member?.id ?? '', model: member?.model ?? null, messageId: a.messageId, text: a.text, done: false }) }
    }
    case 'room.state': {
      const members = a.state.members
      const items = s.items.filter((r) => r.kind !== 'reply' || r.done || Object.values(members).some((m) => m.id === r.sessionId && roomBusy(m)))
      // 先为正在发言的成员留出原位。delta 和落库全文都覆盖同一张卡。
      for (const p of roomProviders) {
        const m = members[p]
        if (m && roomBusy(m) && !items.some((r) => r.kind === 'reply' && !r.done && r.sessionId === m.id) &&
            (!roomBusy(s.room?.members[p]) || s.connection !== 'open' || s.room?.members[p]?.id !== m.id)) {
          items.push({ kind: 'reply', key: `turn-${m.id}-${s.last}`, provider: p, sessionId: m.id, model: m.model, text: '', done: false })
        }
      }
      return { ...s, room: a.state, connection: 'open', items }
    }
    case 'offline': return { ...s, connection: 'reconnecting', replay: null }
    case 'missing': return { ...initial, notFound: true }
    case 'replayed': return { ...s, replay: { from: a.from, to: a.to, count: a.count } }
    case 'dismiss': return { ...s, replay: null }
  }
}

const isRoomProgress = (entry: RoomEntry) => entry.kind !== 'user' && entry.kind !== 'topic.reset'
const isNotFound = (e: Error | null) => !!e && 'status' in e && e.status === 404

export function useRoomStream(roomId: string) {
  const { enqueue } = useReadAloud()
  const client = useQueryClient()
  const [state, dispatch] = useReducer(reduce, initial)
  const snapshot = useQuery({ queryKey: ['room', 'initial', roomId], queryFn: ({ signal }) => api.room(roomId, { signal }), gcTime: 0,
    ...readRetry, refetchOnReconnect: false, refetchOnWindowFocus: false })
  const missing = isNotFound(snapshot.error)
  const needsSnapshot = !missing && !snapshot.isSuccess
  useEffect(() => {
    if (!needsSnapshot) return
    const query = { queryKey: ['room', 'initial', roomId], exact: true }
    return onStreamResume(() => {
      // 首次请求尚无缓存时，refetch 会复用挂起的请求，先取消才能在新网络上重发。
      const latest = client.getQueryState(query.queryKey)
      if (latest?.status === 'success' || isNotFound(latest?.error ?? null)) return
      void client.cancelQueries(query).then(() => client.refetchQueries({ ...query, type: 'active' }))
    })
  }, [needsSnapshot, roomId, client])

  useEffect(() => {
    if (missing) { dispatch({ type: 'missing' }); return }
    const data = snapshot.data
    if (!data) return
    dispatch({ type: 'initial', data })
    const newestReply = data.entries.findLast(isRoomProgress)
    if (newestReply && document.visibilityState === 'visible') markRoomSeen(roomId, newestReply.seq)
    let latest = data.entries.at(-1)?.seq ?? 0
    let dismiss: ReturnType<typeof setTimeout>
    let disconnected = false
    let after = latest
    let replayed = 0
    let subscribing = true
    const stream = openStream({
      onOpen(ws) {
        subscribing = true
        after = latest
        replayed = 0
        ws.send(JSON.stringify({ type: 'room.subscribe', roomId, afterSeq: after }))
      },
      onDisconnect() {
        disconnected = true
        dispatch({ type: 'offline' })
      },
      onMessage(msg) {
        if (msg.type === 'error' && msg.code === 'not_found') {
          stream.stop()
          dispatch({ type: 'missing' })
          void client.invalidateQueries({ queryKey: ['rooms'] })
          return
        }
        if (msg.type === 'room.entry') {
          if (msg.entry.roomId !== roomId || msg.entry.seq <= latest) return
          if (msg.entry.kind === 'task.completed') {
            const target = { workspaceId: roomId }
            void client.invalidateQueries({ queryKey: ['changes', target] })
            void client.invalidateQueries({ queryKey: ['projectFiles', fileTargetUrl(target)] })
          }
          latest = msg.entry.seq
          if (!subscribing && msg.entry.kind === 'assistant') {
            enqueue({ source: 'room', roomId, entrySeq: latest }, msg.entry.payload.text)
          }
          if (document.visibilityState === 'visible' && isRoomProgress(msg.entry)) {
            markRoomSeen(roomId, latest)
          }
          if (!subscribing) void client.invalidateQueries({ queryKey: ['rooms'] })
          if (disconnected) replayed++
        } else if (msg.type === 'room.delta') {
          if (msg.roomId !== roomId) return
        } else if (msg.type === 'room.state') {
          if (msg.state.roomId !== roomId) return
        } else return
        dispatch(msg)
        if (msg.type === 'room.state') {
          // 初次快照和重连回放共用一次列表刷新，避免逐条重放触发请求。
          if (subscribing) void client.invalidateQueries({ queryKey: ['rooms'] })
          subscribing = false
          const activity = roomActivity(msg.state)
          client.setQueryData<RoomSummary[]>(['rooms'], (rooms) => rooms?.map((r) =>
            r.roomId === roomId ? { ...r, ...activity } : r))
          if (disconnected) {
            disconnected = false
            dispatch({ type: 'replayed', from: after, to: latest, count: replayed })
            clearTimeout(dismiss)
            dismiss = setTimeout(() => dispatch({ type: 'dismiss' }), 5000)
          }
        }
      },
    })
    return () => {
      clearTimeout(dismiss)
      stream.stop()
    }
  }, [snapshot.data, roomId, client, missing, enqueue])
  return { state, snapshot, notFound: state.notFound || missing, prepend: (page: RoomPage) => dispatch({ type: 'older', page }) }
}
