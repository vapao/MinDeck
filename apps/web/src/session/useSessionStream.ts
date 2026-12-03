import { useMemo, useSyncExternalStore } from 'react'
import type { AgentEvent, ApprovalDecision, Attachment, EventPayloads, InlineWorkflow, MessageSource, PendingRequest, QuestionAnswers, ServerMessage, Session, SessionStatus, TurnEndReason } from '@mindeck/shared'
import { api } from '../api'
import { openStream } from './streamConnection'

// 会话页的实时状态 = 对事件流做 reduce（方案 §13.1）。一个 seq 只处理一次，重放与 live 共用同一条路径。

export type StreamItem =
  /** forkable：这条消息开启了一轮，且上一轮留有分叉锚点，可以从它之前分叉 / 回退 */
  | { kind: 'workflow'; key: string; at: string; started: EventPayloads['workflow.started']; completed?: EventPayloads['workflow.completed'] }
  | { kind: 'user'; key: string; seq: number; text: string; attachments: Attachment[]; source?: MessageSource; workflow?: InlineWorkflow; at: string; forkable: boolean }
  | { kind: 'assistant'; key: string; messageId: string; text: string; streaming: boolean; seq?: number }
  /** done 为 false 表示还在跑；服务端不保存工具输出，卡片只显示做了什么 */
  | { kind: 'tool'; key: string; toolUseId: string; name: string; summary: string; done: boolean; isError: boolean; at: string }
  | { kind: 'error'; key: string; seq: number; message: string; at: string; forkable: boolean }
  /** 一轮结束的落款：完成 / 中断 及用时；forkable：留有分叉锚点，可从这轮之后分叉 */
  | { kind: 'turn'; key: string; seq: number; reply?: { seq?: number; text: string }; reason: TurnEndReason; durationMs: number; at: string; forkable: boolean }
  | { kind: 'approval'; key: string; request: Extract<PendingRequest, { kind: 'approval' }>; state: PendingState; decision: ApprovalDecision | null; resolvedAt: string | null }
  | { kind: 'question'; key: string; request: Extract<PendingRequest, { kind: 'question' }>; state: PendingState; answers: QuestionAnswers | null; response: string | null; resolvedAt: string | null }

export type PendingState = 'pending' | 'resolved' | 'expired'

export type StreamState = {
  session: Session | null
  status: SessionStatus
  /** Provider 启动 / 恢复时报告的模型；首轮 init 前为 null */
  model: string | null
  items: StreamItem[]
  lastSeq: number
  /** connecting：首次连接；reconnecting：掉线后自动重连中；open：已连上 */
  connection: 'connecting' | 'reconnecting' | 'open'
  /** 最近一次重连补齐的事件范围，给 ConnectionBanner 用；几秒后清空 */
  replay: { from: number; to: number; count: number } | null
  /** 快照里的待处理请求可能早于首屏，重放结束时按 ID 补齐。 */
  pending: PendingRequest[]
  beforeSeq: number | null
  /** 最近一次模型调用的上下文 token 数；还没跑过为 null */
  context: number | null
  /** 当前这一轮的开始时间，给底部"处理中"计时用；没有在跑的轮次为 null */
  turnStartedAt: string | null
  /** 会话已被删除（或订阅时就不存在）：页面应离开，连接不再重试 */
  gone: boolean
  /** 工作区可能变了（工具完成 / 一轮结束）就 +1，改动侧栏据此刷新 */
  changesVersion: number
  /** 下一轮开头的消息能否分叉：还没有过轮次，或上一轮结束时带了锚点（与服务端 forkSession 的判断一致） */
  nextForkable: boolean
}

type Action =
  | { type: 'server'; message: ServerMessage }
  | { type: 'connection'; value: StreamState['connection'] }
  | { type: 'replay.dismiss' }

const initial: StreamState = { session: null, status: 'idle', model: null, items: [], lastSeq: 0, connection: 'connecting', replay: null, pending: [], beforeSeq: null, context: null, turnStartedAt: null, gone: false, changesVersion: 0, nextForkable: true }

function reduce(state: StreamState, action: Action): StreamState {
  if (action.type === 'connection') return { ...state, connection: action.value }
  if (action.type === 'replay.dismiss') return { ...state, replay: null }
  const m = action.message
  switch (m.type) {
    case 'snapshot':
      // 重连时的 snapshot 记下本地已有的 seq，replay.completed 时据此算出补齐了多少
      return {
        ...(m.history ? m.history.events.reduce(applyEvent, { ...state, nextForkable: m.history.nextForkable }) : state),
        beforeSeq: m.history ? m.history.beforeSeq : state.beforeSeq,
        lastSeq: m.history?.events.at(-1)?.seq ?? state.lastSeq,
        model: m.model,
        context: m.context,
        session: m.session,
        status: m.session.status,
        pending: m.pendingRequests,
        replay: state.connection === 'reconnecting' ? { from: state.lastSeq, to: state.lastSeq, count: 0 } : null,
      }
    case 'event':
      if (m.event.seq <= state.lastSeq) return state
      return applyEvent({ ...state, lastSeq: m.event.seq, replay: state.replay && state.connection !== 'open' ? { ...state.replay, count: state.replay.count + 1 } : state.replay }, m.event)
    // 流式片段不占 seq：追加到对应消息上，没见过这条消息就新开一条
    case 'message.delta':
      return { ...state, items: mergeAssistantText(state.items, m.messageId, m.text) }
    case 'session.deleted':
      return { ...state, gone: true }
    case 'error':
      return m.code === 'not_found' ? { ...state, gone: true } : state
    case 'replay.completed': {
      const visible = state.session?.status === 'error' || state.session?.status === 'idle' ? conversationItems(state.items) : state.items
      const items = visible.filter(it => !((it.kind === 'approval' || it.kind === 'question') && it.state === 'pending' && !state.pending.some(p => p.id === it.request.id)))
      for (const request of state.pending) {
        if (items.some(it => it.key === request.id)) continue
        if (request.kind === 'approval') items.push({ kind: 'approval', key: request.id, request, state: 'pending', decision: null, resolvedAt: null })
        else items.push({ kind: 'question', key: request.id, request, state: 'pending', answers: null, response: null, resolvedAt: null })
      }
      return { ...state, items, connection: 'open', lastSeq: m.lastSeq, replay: state.replay && { ...state.replay, to: m.lastSeq } }
    }
    default:
      return state
  }
}

// completed 携带完整文本，覆盖 delta 拼接结果（掉线期间丢掉的片段由此补齐）
function mergeAssistantText(items: StreamItem[], messageId: string, text: string, seq?: number): StreamItem[] {
  const done = seq !== undefined
  const i = items.findIndex((it) => it.kind === 'assistant' && it.messageId === messageId)
  if (i === -1) return [...items, { kind: 'assistant', key: messageId, messageId, text, seq, streaming: !done }]
  const cur = items[i] as Extract<StreamItem, { kind: 'assistant' }>
  return items.toSpliced(i, 1, { ...cur, text: done ? text : cur.text + text, seq, streaming: !done })
}

function conversationItems(items: StreamItem[]) {
  return items.filter(it => it.kind !== 'tool' && !((it.kind === 'approval' || it.kind === 'question') && it.state !== 'pending'))
}

function applyEvent(state: StreamState, e: AgentEvent): StreamState {
  const items = state.items
  switch (e.type) {
    case 'workflow.started':
      return { ...state, items: [...items, { kind: 'workflow', key: `workflow:${e.payload.childSessionId}`, started: e.payload, at: e.createdAt }] }
    case 'workflow.completed': {
      const i = items.findIndex((it) => it.kind === 'workflow' && it.started.childSessionId === e.payload.childSessionId)
      const card = items[i]
      return card?.kind === 'workflow' ? { ...state, items: items.toSpliced(i, 1, { ...card, completed: e.payload }) } : state
    }
    case 'message.user':
      return { ...state, items: [...items, { kind: 'user', key: `u${e.seq}`, seq: e.seq, text: e.payload.text, attachments: e.payload.attachments ?? [], source: e.payload.source, workflow: e.payload.workflow, at: e.createdAt, forkable: false }] }
    case 'message.completed':
      return { ...state, items: mergeAssistantText(items, e.payload.messageId, e.payload.text, e.seq) }
    case 'tool.started':
      return {
        ...state,
        items: [...items, { kind: 'tool', key: e.payload.toolUseId, toolUseId: e.payload.toolUseId, name: e.payload.name, summary: e.payload.summary, done: false, isError: false, at: e.createdAt }],
      }
    case 'tool.completed': {
      const i = items.findIndex((it) => it.kind === 'tool' && it.toolUseId === e.payload.toolUseId)
      if (i === -1) return { ...state, changesVersion: state.changesVersion + 1 }
      const cur = items[i] as Extract<StreamItem, { kind: 'tool' }>
      return { ...state, changesVersion: state.changesVersion + 1, items: items.toSpliced(i, 1, { ...cur, done: true, isError: e.payload.isError }) }
    }
    case 'approval.requested':
      return { ...state, items: [...items, { kind: 'approval', key: e.payload.request.id, request: e.payload.request, state: 'pending', decision: null, resolvedAt: null }] }
    case 'user_input.requested':
      return { ...state, items: [...items, { kind: 'question', key: e.payload.request.id, request: e.payload.request, state: 'pending', answers: null, response: null, resolvedAt: null }] }
    case 'approval.resolved': {
      const i = items.findIndex((it) => it.kind === 'approval' && it.request.id === e.payload.requestId)
      if (i === -1) return state
      const cur = items[i] as Extract<StreamItem, { kind: 'approval' }>
      const { decision } = e.payload
      const next = decision === 'expired' ? { state: 'expired' as const, decision: null } : { state: 'resolved' as const, decision }
      return { ...state, items: items.toSpliced(i, 1, { ...cur, ...next, resolvedAt: e.createdAt }) }
    }
    case 'user_input.resolved': {
      const i = items.findIndex((it) => it.kind === 'question' && it.request.id === e.payload.requestId)
      if (i === -1) return state
      const cur = items[i] as Extract<StreamItem, { kind: 'question' }>
      return { ...state, items: items.toSpliced(i, 1, { ...cur, state: e.payload.answers ? 'resolved' : 'expired', answers: e.payload.answers, response: e.payload.response ?? null, resolvedAt: e.createdAt }) }
    }
    case 'turn.started': {
      // 开启这一轮的消息紧挨在 turn.started 前面
      const last = items.at(-1)
      const started = last?.kind === 'user' && last.seq === e.seq - 1 ? items.toSpliced(-1, 1, { ...last, forkable: state.nextForkable }) : items
      return { ...state, turnStartedAt: e.createdAt, nextForkable: false, items: started }
    }
    case 'turn.failed':
      return { ...state, turnStartedAt: null, nextForkable: !!e.payload.anchor, items: [...conversationItems(items), { kind: 'error', key: `e${e.seq}`, seq: e.seq, message: e.payload.message, at: e.createdAt, forkable: !!e.payload.anchor }] }
    case 'error':
      return { ...state, items: [...items, { kind: 'error', key: `e${e.seq}`, seq: e.seq, message: e.payload.message, at: e.createdAt, forkable: false }] }
    case 'turn.completed': {
      // 落款复制与手动朗读都取最近一条用户消息或落款之后的最后一段回复。
      const last = items.findLast(it => it.kind === 'assistant' || it.kind === 'user' || it.kind === 'turn')
      const reply = last?.kind === 'assistant' ? last : undefined
      return {
        ...state,
        turnStartedAt: null,
        nextForkable: !!e.payload.anchor,
        changesVersion: state.changesVersion + 1,
        items: [...conversationItems(items), { kind: 'turn', key: `t${e.seq}`, seq: e.seq, reply, reason: e.payload.reason, durationMs: e.payload.durationMs, at: e.createdAt, forkable: !!e.payload.anchor }],
      }
    }
    case 'context.updated':
      return { ...state, context: e.payload.tokens }
    case 'session.status':
      return e.payload.status === 'error'
        ? { ...state, status: 'error', turnStartedAt: null, items: conversationItems(items) }
        : { ...state, status: e.payload.status }
    case 'session.started':
    case 'session.resumed':
      return { ...state, model: e.payload.model }
    default:
      return state
  }
}

function sessionStream(sessionId: string) {
  let current = initial
  let history: AgentEvent[] = []
  // 分页可能切在工作流、分叉点或回复中间。向上翻页后从新页边界重新配对。
  let tail: ServerMessage[] = []
  let publish = () => {}
  async function loadOlder(beforePrepend: () => void) {
    const before = current.beforeSeq
    if (!before) return
    const page = await api.sessionHistory(sessionId, before)
    if (current.beforeSeq !== before) return
    beforePrepend()
    history = [...page.events, ...history]
    const base = history.reduce(applyEvent, { ...initial, nextForkable: page.nextForkable })
    const merged = tail.reduce((s, message) => reduce(s, { type: 'server', message }), base)
    current = { ...current, items: merged.items, nextForkable: merged.nextForkable, beforeSeq: page.beforeSeq }
    if (!page.beforeSeq) { history = []; tail = [] }
    publish()
  }
  function subscribe(notify: () => void) {
    publish = notify
    const dispatch = (action: Action) => {
      current = reduce(current, action)
      notify()
    }
    let dismissTimer: ReturnType<typeof setTimeout>
    const stream = openStream({
      onOpen: (ws) => ws.send(JSON.stringify({ type: 'subscribe', sessionId, afterSeq: current.session ? current.lastSeq : null })),
      onDisconnect: () => dispatch({ type: 'connection', value: 'reconnecting' }),
      onMessage(message) {
        if (message.type === 'snapshot' && message.history) history = message.history.beforeSeq ? message.history.events : []
        if (current.beforeSeq || (message.type === 'snapshot' && message.history?.beforeSeq)) {
          const last = tail.at(-1)
          if (message.type === 'message.delta' && last?.type === 'message.delta' && message.messageId === last.messageId) last.text += message.text
          else tail.push(message.type === 'snapshot' ? { ...message, history: null } : { ...message })
        }
        dispatch({ type: 'server', message })
        if (message.type === 'session.deleted' || (message.type === 'error' && message.code === 'not_found')) stream.stop()
        if (message.type === 'replay.completed') {
          clearTimeout(dismissTimer)
          dismissTimer = setTimeout(() => dispatch({ type: 'replay.dismiss' }), 5000)
        }
      },
    })
    return () => {
      clearTimeout(dismissTimer)
      stream.stop()
      current = initial
      history = []
      tail = []
    }
  }
  return { subscribe, loadOlder, snapshot: () => current }
}

export function useSessionStream(sessionId: string) {
  const stream = useMemo(() => sessionStream(sessionId), [sessionId])
  return { ...useSyncExternalStore(stream.subscribe, stream.snapshot), loadOlder: stream.loadOlder }
}
