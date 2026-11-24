import { useEffect, useReducer, useRef } from 'react'
import { useQuery } from '@tanstack/react-query'
import { roomProviders, type RoomEntry, type RoomPage, type RoomResponse, type RoomServerMessage, type RoomState, type Session } from '@mindeck/shared'
import { api } from '../api'
import type { StreamState } from './useSessionStream'

export const roomBusy = (s?: Session) => s?.status === 'running' || s?.status === 'waiting_user'
export type RoomReply = {
  kind: 'reply'; key: string; provider: Session['provider']; model: string | null; sessionId: string
  messageId?: string; text: string; done: boolean; durationMs?: number | null; createdAt?: string
}
type Item = RoomReply | Exclude<RoomEntry, { kind: 'assistant' }>
type State = {
  room?: RoomState; items: Item[]; first: number; last: number; hasMore: boolean
  connection: StreamState['connection']; replay: StreamState['replay']
}
type Action = RoomServerMessage | { type: 'initial'; data: RoomResponse } | { type: 'older'; page: RoomPage }
  | { type: 'offline' } | { type: 'replayed'; from: number; to: number } | { type: 'dismiss' }
const initial: State = { items: [], first: 0, last: 0, hasMore: false, connection: 'connecting', replay: null }

function item(entry: RoomEntry): Item {
  if (entry.kind !== 'assistant') return entry
  return { kind: 'reply', key: 'entry-' + entry.seq, provider: entry.provider!, sessionId: entry.sessionId!,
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
    case 'replayed': return { ...s, replay: { from: a.from, to: a.to } }
    case 'dismiss': return { ...s, replay: null }
  }
}

export function useRoomStream() {
  const [state, dispatch] = useReducer(reduce, initial)
  const snapshot = useQuery({ queryKey: ['room', 'initial'], queryFn: api.room, gcTime: 0, refetchOnReconnect: false, refetchOnWindowFocus: false })
  const latest = useRef(0)
  useEffect(() => {
    const data = snapshot.data
    if (!data) return
    dispatch({ type: 'initial', data })
    latest.current = data.entries.at(-1)?.seq ?? 0
    let stopped = false
    let socket: WebSocket | undefined
    let timer: ReturnType<typeof setTimeout>
    let dismiss: ReturnType<typeof setTimeout>
    let attempts = 0
    let disconnected = false
    function connect() {
      if (stopped || (socket && socket.readyState <= WebSocket.OPEN)) return
      clearTimeout(timer)
      const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`)
      socket = ws
      const after = latest.current
      ws.onopen = () => ws.send(JSON.stringify({ type: 'room.subscribe', afterSeq: after }))
      ws.onmessage = (e) => {
        if (stopped || ws !== socket) return
        const msg = JSON.parse(e.data) as RoomServerMessage
        if (msg.type === 'room.entry') latest.current = Math.max(latest.current, msg.entry.seq)
        if (msg.type === 'room.entry' || msg.type === 'room.delta' || msg.type === 'room.state') dispatch(msg)
        if (msg.type === 'room.state') {
          attempts = 0
          if (disconnected) {
            disconnected = false
            dispatch({ type: 'replayed', from: after, to: latest.current })
            clearTimeout(dismiss)
            dismiss = setTimeout(() => dispatch({ type: 'dismiss' }), 5000)
          }
        }
      }
      ws.onclose = () => {
        if (stopped || ws !== socket) return
        disconnected = true
        dispatch({ type: 'offline' })
        timer = setTimeout(connect, Math.min(30_000, 1000 * 2 ** attempts++))
      }
    }
    connect()
    window.addEventListener('online', connect)
    document.addEventListener('visibilitychange', connect)
    return () => {
      stopped = true
      clearTimeout(timer)
      clearTimeout(dismiss)
      window.removeEventListener('online', connect)
      document.removeEventListener('visibilitychange', connect)
      if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'room.unsubscribe' }))
      socket?.close()
    }
  }, [snapshot.data])
  return { state, snapshot, prepend: (page: RoomPage) => dispatch({ type: 'older', page }) }
}
