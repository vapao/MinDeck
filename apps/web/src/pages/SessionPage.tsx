import { useChatViewport } from '../session/useChatViewport'
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, type ReactNode, type UIEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ListTree, MessagesSquare, ChevronLeft, CornerLeftUp, GitBranch, Network, Trash2 } from 'lucide-react'
import { Loading } from '../components/Loading'
import { skillToken, type PendingRequest, type ProviderId, type Resolution, type SendMessageBody, type Session } from '@mindeck/shared'
import { api } from '../api'
import { formatEffort, formatModel, formatTokens, providerName } from '../format'
import { goBack, navigate } from '../router'
import { useSessionStream, type StreamItem } from '../session/useSessionStream'
import { saveDraft } from '../session/drafts'
import { layout, type Entry } from '../session/layout'
import { useMediaQuery } from '../session/useMediaQuery'
import { useAutoHideScrollbar } from '../session/useAutoHideScrollbar'
import { confirmDeleteSession, leaveSession, useSessions } from '../session/useSessions'
import { useSidebarToggle } from '../components/ProjectSidebar'
import { ChangesPanel } from '../components/ChangesPanel'
import { WorkflowCard } from '../components/WorkflowCard'
import { UserMessage } from '../components/UserMessage'
import { ReadAloudBar } from '../components/ReadAloud'
import { AssistantMessage } from '../components/AssistantMessage'
import { ToolGroup } from '../components/ToolCard'
import { ErrorCard } from '../components/ErrorCard'
import { ForkLinks, TurnHistoryButton, TurnRow, WorkingRow } from '../components/TurnRow'
import { ConnectionBanner } from '../components/ConnectionBanner'
import { ApprovalCard } from '../components/ApprovalCard'
import { QuestionCard } from '../components/QuestionCard'
import { openProjectFinder, openProjectTerminal } from '../components/FilePreview'
import { Composer, type WorkflowControls } from '../components/Composer'
import { dialog } from '../components/Dialog'
import icons from '../styles/IconButton.module.css'
import styles from './SessionPage.module.css'

export function SessionPage({ sessionId, requests }: { sessionId: string; requests?: PendingRequest[] }) {
  const { session, status, model, items, connection, replayed, context, turnStartedAt, gone, changesVersion, beforeSeq, loadOlder } = useSessionStream(sessionId)
  const queryClient = useQueryClient()
  // 标题由首条消息生成、Provider 可在空会话时切换，snapshot 里的 session 不会跟着更新；列表查询在这些操作后会失效重取，优先从它读
  const sessions = useSessions()
  const listed = sessions.data?.find((s) => s.id === sessionId)
  const info = listed ?? session
  const title = info?.title ?? 'New session'
  const parent = info?.parentId ? sessions.data?.find((s) => s.id === info.parentId) : undefined
  const send = useMutation({
    mutationFn: (body: SendMessageBody) => api.sendMessage(sessionId, body),
    // 首条消息决定列表里的标题；归档中的会话发消息后服务端会自动取消归档
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['sessions'] }),
  })
  const interrupt = useMutation({ mutationFn: () => api.interrupt(sessionId) })
  // "新开一轮" = 同工作区同 Agent 起一个新会话，等价于 CLI 的 /clear。多数时候旧会话已经没用，所以顺带问一句要不要删。
  // 先建新的、切过去，再删旧的：这样旧会话的 session.deleted 不会打到还开着的页面上；删失败（如刚好又跑起来 409）只提示
  const fresh = useMutation({
    mutationFn: async (discard: boolean) => {
      const s = await api.createSession({ provider: info!.provider, cwd: info!.cwd })
      navigate(`/s/${s.id}`, { replace: discard })
      if (discard) await api.deleteSession(sessionId, true).catch((err: Error) => dialog.alert({ title: 'New session created, but the old one was not deleted', message: err.message }))
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['sessions'] }),
  })
  // 原地回退 = 分叉后删掉原会话，顺序同「新开一轮」：先跳过去再删，删失败只提示
  const rewind = useMutation({
    mutationFn: async ({ seq, text }: { seq: number; text: string }) => {
      const s = await api.forkSession(sessionId, { beforeSeq: seq, rewind: true })
      saveDraft(s.id, text)
      navigate(`/s/${s.id}`, { replace: true })
      await api.deleteSession(sessionId).catch((err: Error) => dialog.alert({ title: 'Rewound into a new session, but the old one was not deleted', message: err.message }))
    },
    onError: (err) => dialog.alert({ title: 'Rewind failed', message: err.message }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['sessions'] }),
  })
  // 从某轮之后分叉：输入框留空，保留原会话。beforeSeq 省略 = 从末尾分叉
  const fork = useMutation({
    mutationFn: (beforeSeq: number | undefined) => api.forkSession(sessionId, { beforeSeq, rewind: false }),
    onSuccess: (s) => navigate(`/s/${s.id}`),
    onError: (err) => dialog.alert({ title: 'Fork failed', message: err.message }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['sessions'] }),
  })
  // 空会话换 Agent：Provider 进程还没起，服务端只改一列（有消息了会 409）。记成下次新建的默认选择
  const switchProvider = useMutation({
    mutationFn: (provider: ProviderId) => api.updateSession(sessionId, { provider }),
    onSuccess: (s) => {
      localStorage.setItem('newSession:provider', s.provider)
      queryClient.invalidateQueries({ queryKey: ['sessions'] })
    },
  })
  // 空会话换模型 / 思考等级：同上只改列；不记进 localStorage，下个新会话仍用设置页默认值
  const switchModel = useMutation({
    mutationFn: ({ model, effort }: { model: string; effort: string }) => api.updateSession(sessionId, { model, effort }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['sessions'] }),
  })
  // 事先打开派生授权：用户离开前打开，Agent 之后调 create_session 不再停在审批卡上。打开要二次确认，关掉不用
  const spawnGrant = useMutation({
    mutationFn: (spawnGranted: boolean) => api.updateSession(sessionId, { spawnGranted }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['sessions'] }),
    onError: (err) => dialog.alert({ title: 'Could not change the setting', message: err.message }),
  })
  const onToggleSpawnGrant = async () => {
    if (!info?.spawnGranted) {
      const ok = await dialog.confirm({
        title: 'Auto-approve new sessions from this session?',
        message: 'The agent in this session can start new sessions without asking you and continue automatically when other sessions report back, without a count limit. New sessions run with the default permission mode from Settings. You can turn this off at any time.',
        ok: 'Auto-approve',
      })
      if (!ok) return
    }
    spawnGrant.mutate(!info?.spawnGranted)
  }
  const onFresh = async () => {
    // 运行中的不问，直接保留
    const canDiscard = status === 'idle' || status === 'error'
    const discard =
      canDiscard &&
      (await dialog.confirm({
        title: 'Delete the current session when starting fresh?',
        message: 'The session, all its sub-sessions (including inactive ones), and their history will be deleted permanently. Choose "Keep" to keep them and still start fresh.',
        ok: 'Delete and start fresh',
        cancel: 'Keep and start fresh',
        danger: true,
      }))
    // null = 直接关掉弹窗，什么也不做
    if (discard === null) return
    fresh.mutate(discard)
  }
  // 同一时刻只会有一个待处理请求在提交；409（已在别处处理）随后会被 resolved 事件覆盖掉卡片
  const resolve = useMutation({ mutationFn: ({ id, body }: { id: string; body: Resolution }) => api.resolvePending(id, body) })
  const pendingProps = (id: string) => ({
    busy: resolve.isPending && resolve.variables?.id === id,
    error: resolve.error && resolve.variables?.id === id ? resolve.error.message : null,
  })
  // 删除：运行中的服务端会 409，消息原样给用户看；成功后手机回列表，桌面跳到邻居会话。移到 Inactive / 移回在侧栏行上操作
  const remove = useMutation({
    mutationFn: (descendants: boolean) => api.deleteSession(sessionId, descendants),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['sessions'] })
      leaveSession(sessions.data, sessionId)
    },
    onError: (err) => dialog.alert({ title: 'Delete failed', message: err.message }),
  })
  const onDelete = async () => {
    const choice = await confirmDeleteSession(sessions.data, sessionId)
    if (choice) remove.mutate(choice.descendants)
  }
  // 在别处被删了：离开页面
  useEffect(() => {
    if (gone) {
      queryClient.invalidateQueries({ queryKey: ['sessions'] })
      leaveSession(sessions.data, sessionId)
    }
  }, [gone, queryClient])
  // 改动侧栏只在桌面端；开关记在 localStorage，默认开
  const desktop = useMediaQuery('(min-width: 1024px)')
  const page = useChatViewport(desktop)
  const [showChanges, toggleChanges] = useSidebarToggle('changesPanel')
  const stream = useRef<HTMLElement>(null)
  useAutoHideScrollbar(stream)
  const column = useRef<HTMLDivElement>(null)
  // 用户往上翻看历史时不再自动跟到底部；回到底部附近后恢复跟随
  const follow = useRef(true)
  // 最近一次已知的 scrollTop（我们自己设的或上次 scroll 事件看到的）。scroll 事件比程序滚动晚一帧，
  // 中间若又灌进一大段内容，事件里看到的"离底部很远"并不是用户翻上去了——只有 scrollTop 真的变小才算
  const anchor = useRef(0)
  const onScroll = (e: UIEvent<HTMLElement>) => {
    const el = e.currentTarget
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 80) follow.current = true
    else if (el.scrollTop < anchor.current) follow.current = false
    anchor.current = el.scrollTop
    if (el.scrollTop < 64 && !follow.current && beforeSeq && !older.isPending && !older.isError) older.mutate()
  }
  // 跟随底部按"高度变了"而不是"事件来了"触发：流式文本、处理中行、卡片出现、底部状态栏换行挤压可视区都算
  useEffect(() => {
    const el = stream.current!
    const observer = new ResizeObserver(() => {
      if (!follow.current) return
      el.scrollTop = el.scrollHeight
      anchor.current = el.scrollTop
    })
    observer.observe(el)
    observer.observe(column.current!)
    return () => observer.disconnect()
  }, [])
  const positioned = useRef(false)
  useLayoutEffect(() => {
    follow.current = true
    anchor.current = 0
    positioned.current = false
    olderAnchor.current = null
    older.reset()
  }, [sessionId])
  useLayoutEffect(() => {
    if (positioned.current || session?.id !== sessionId || connection !== 'open') return
    // 首屏历史与进行中轮次全部到达后再定位到底部。
    const el = stream.current!
    follow.current = true
    el.scrollTop = el.scrollHeight
    anchor.current = el.scrollTop
    positioned.current = true
  }, [sessionId, session?.id, connection])

  const entries = useMemo(() => layout(items), [items])
  const olderAnchor = useRef<{ before: number; height: number; top: number } | null>(null)
  const older = useMutation({
    mutationFn: () => loadOlder(() => {
      const el = stream.current!
      follow.current = false
      olderAnchor.current = { before: beforeSeq!, height: el.scrollHeight, top: el.scrollTop }
    }),
    onError: (err) => dialog.alert({ title: 'Could not load earlier messages', message: err.message }),
  })
  useLayoutEffect(() => {
    const saved = olderAnchor.current
    if (!saved || saved.before === beforeSeq) return
    olderAnchor.current = null
    const el = stream.current!
    el.scrollTop = saved.top + el.scrollHeight - saved.height
    anchor.current = el.scrollTop
  }, [beforeSeq])
  const running = status === 'running' || status === 'waiting_user'
  // snapshot 到达前先按 claude 渲染，随后被真实 provider 覆盖
  const provider = info?.provider ?? 'claude'
  // 与输入框 $ 补全共用缓存；只有出现 $ 开头的消息才去拉列表
  const hasSkillMessage = items.some((it) => it.kind === 'user' && skillToken(it.text) !== undefined)
  const skills = useQuery({ queryKey: ['skills', 'managed'], queryFn: api.skills, enabled: hasSkillMessage, staleTime: 60_000 })
  const skillOf = (text: string) => {
    const token = skillToken(text)
    return token !== undefined && skills.data?.skills.some((s) => s.name === token) ? token : undefined
  }
  const workflows = useRef<WorkflowControls>(null)
  const emptyConversation = !items.some((item) => item.kind === 'user' || item.kind === 'assistant')
  const workflowDisabledReason = connection !== 'open' || session?.id !== sessionId ? 'Connecting to this conversation'
    : send.isPending || switchProvider.isPending || switchModel.isPending ? 'Wait for the current request to finish'
    : status === 'waiting_user' ? 'Answer the pending request first'
    : status === 'running' ? 'Wait for the current turn to finish'
    : info?.backgroundTasks ? 'Wait for background tasks to finish' : ''
  const hasSessionActivity = items.some((it) => it.kind !== 'workflow')
  const canSwitchProvider = !!info && !hasSessionActivity && !info.providerSessionId && status === 'idle' && !send.isPending
  const mutationError = fresh.error ?? interrupt.error ?? switchProvider.error ?? switchModel.error
  const hint = mutationError
    ? mutationError.message
    : connection !== 'open'
      ? 'Connecting…'
      : status === 'waiting_user'
        ? `${provider} will continue once you handle the request above`
        : status === 'idle' && info?.backgroundTasks
          ? `${provider} will continue when its background task finishes`
          : ''
  // 状态区 Provider 名字后面：模型 · 思考等级 · 上下文用量；init 前模型取创建时指定的；没指定 effort（用 Provider 默认）就不显示
  const meta = [formatModel(provider, model ?? info?.model), formatEffort(provider, info?.effort), context !== null ? formatTokens(context) : ''].filter(Boolean)

  // 分叉点挂在它之前最后一个落款 / 报错下面：本会话的来源，以及从这里分出去的分支
  const forkLinks = new Map<string, { from?: Session; to: Session[] }>()
  const linkAt = (seq: number) => {
    const at = items.findLast((it) => (it.kind === 'turn' || it.kind === 'error') && it.seq <= seq)
    if (!at) return undefined
    if (!forkLinks.has(at.key)) forkLinks.set(at.key, { to: [] })
    return forkLinks.get(at.key)
  }
  const source = info?.forkedFrom ? sessions.data?.find((s) => s.id === info.forkedFrom!.id) : undefined
  if (source) {
    const link = linkAt(info!.forkedFrom!.seq)
    if (link) link.from = source
  }
  for (const s of sessions.data ?? []) if (s.forkedFrom?.id === sessionId) linkAt(s.forkedFrom.seq)?.to.push(s)
  const withForkLinks = (key: string, node: ReactNode) => {
    const link = forkLinks.get(key)
    if (!link) return node
    const open = (id: string) => navigate(`/s/${id}`)
    return (
      <Fragment key={key}>
        {node}
        {link.from && <ForkLinks label="Forked from" sessions={[link.from]} onOpen={open} />}
        {link.to.length > 0 && <ForkLinks label="Forked here" sessions={link.to} onOpen={open} />}
      </Fragment>
    )
  }
  const historyAction = (it: Extract<StreamItem, { kind: 'turn' | 'error' }>) => {
    if (running || fork.isPending || rewind.isPending || !it.forkable) return undefined
    // 两个操作都保留本轮。接口的截断位置是下一轮的首条用户消息。
    const next = items.slice(items.indexOf(it) + 1).find((item) => item.kind === 'user')
    if (next && !next.forkable) return undefined
    const canFork = it.kind === 'turn'
    if (!canFork && !next) return undefined
    return async () => {
      const inPlace = await dialog.confirm({
        title: 'Fork or rewind?',
        message: [
          canFork ? 'Fork starts a new session after this turn and keeps the original session.' : 'Fork is unavailable at this point.',
          next ? 'Rewind keeps this turn and permanently removes all later turns. The next message’s text opens as a draft.' : 'This is the latest turn. There are no later turns to remove.',
          'Files changed by the agent are not rolled back.',
        ].join('\n\n'),
        ok: 'Rewind',
        cancel: 'Fork',
        danger: true,
        okDisabled: !next,
        cancelDisabled: !canFork,
      })
      if (inPlace === true && next) rewind.mutate(next)
      else if (inPlace === false && canFork) fork.mutate(next?.seq)
    }
  }
  const renderItem = (it: StreamItem) => {
    switch (it.kind) {
      case 'workflow': {
        const childId = it.started.childSessionId
        return <WorkflowCard key={`${sessionId}:${it.key}`} item={it} child={sessions.data?.find((s) => s.id === childId)}
          requests={requests} provider={provider} sessionId={sessionId}
          sendDisabled={session?.id !== sessionId || connection !== 'open' || status === 'waiting_user' || send.isPending} />
      }
      case 'user':
        return <UserMessage key={it.key} text={it.text} attachments={it.attachments} source={it.source} workflow={it.workflow} at={it.at} skill={skillOf(it.text)} />
      case 'assistant':
        return <AssistantMessage sessionId={sessionId} key={it.key} text={it.text} streaming={it.streaming} />
      case 'error': {
        const onHistory = historyAction(it)
        return withForkLinks(it.key, <Fragment key={it.key}><ErrorCard message={it.message} />{onHistory && <div><TurnHistoryButton onClick={onHistory} /></div>}</Fragment>)
      }
      case 'turn':
        return withForkLinks(it.key, <TurnRow key={it.key} reason={it.reason} durationMs={it.durationMs} at={it.at} sessionId={sessionId} reply={it.reply} onHistory={historyAction(it)} />)
      case 'approval':
        return (
          <ApprovalCard
            key={it.key}
            request={it.request}
            cwd={session?.cwd ?? ''}
            state={it.state}
            decision={it.decision}
            resolvedAt={it.resolvedAt}
            {...pendingProps(it.request.id)}
            onResolve={(decision) =>
              resolve.mutate({
                id: it.request.id,
                body: { kind: 'approval', decision },
              })
            }
          />
        )
      case 'question':
        return (
          <QuestionCard
            key={it.key}
            request={it.request}
            provider={provider}
            state={it.state}
            answers={it.answers}
            response={it.response}
            resolvedAt={it.resolvedAt}
            {...pendingProps(it.request.id)}
            onSubmit={(answers, response) =>
              resolve.mutate({
                id: it.request.id,
                body: { kind: 'question', answers, response },
              })
            }
          />
        )
    }
  }
  const renderEntries = (list: Entry[]) =>
    list.map((e) => {
      switch (e.kind) {
        case 'tools':
          return <ToolGroup key={e.key} items={e.items} />
        default:
          return renderItem(e)
      }
    })

  return (
    <div ref={page} className={styles.page}>
      <header className={styles.topbar}>
        <button type="button" className={styles.back} onClick={() => goBack('/')} aria-label="Back">
          <ChevronLeft size={20} />
        </button>
        <span className={styles.title} title={session?.cwd}>{title}</span>
        <div className={icons.topbarActions}>
          {parent && (
            <button type="button" className={icons.button} onClick={() => navigate(`/s/${parent.id}`)} aria-label="Open parent session" title={`Started by ${parent.title ?? 'New session'}`}>
              <CornerLeftUp size={16} />
            </button>
          )}
          {desktop && (
            <button type="button" className={icons.button} data-active={showChanges || undefined} aria-expanded={showChanges} onClick={toggleChanges} aria-label="Project panel" title="Show / hide changes and files">
              <GitBranch size={16} />
            </button>
          )}
          <button type="button" className={icons.button} onClick={onToggleSpawnGrant} disabled={!info || spawnGrant.isPending} aria-label="Auto-approve new sessions" aria-pressed={!!info?.spawnGranted} title={info?.spawnGranted ? 'New sessions started by this agent are auto-approved. Click to require approval again' : 'Auto-approve new sessions started by this agent'}>
            <Network size={16} />
          </button>
          <button type="button" className={icons.button} data-danger onClick={onDelete} disabled={!session || remove.isPending} aria-label="Delete session" title="Delete the session and all its history">
            <Trash2 size={16} />
          </button>
        </div>
      </header>

      <div className={styles.body}>
        <div className={styles.conversation}>
          <ConnectionBanner key={sessionId} connection={connection} replayed={replayed} />
          <main ref={stream} className={styles.stream} onScroll={onScroll}>
            <div ref={column} className={styles.column}>
              {beforeSeq && <button className={styles.earlier} type="button" disabled={older.isPending} onClick={() => older.mutate()}>
                {older.isPending ? 'Loading…' : 'Load earlier messages'}
              </button>}
              {connection !== 'open' && entries.length === 0 && (
                <Loading label="Loading conversation…" />
              )}
              {emptyConversation && !workflowDisabledReason && <div className={styles.starters}>
                <button type="button" onClick={() => workflows.current?.open('clarify')}><MessagesSquare size={18} />Clarify an idea</button>
                <button type="button" onClick={() => workflows.current?.open('coordinate')}><Network size={18} />Coordinate a task</button>
                <button type="button" onClick={() => workflows.current?.open('simplify')}><ListTree size={18} />Simplify project</button>
              </div>}
              {renderEntries(entries)}
              {turnStartedAt && running && <WorkingRow since={turnStartedAt} />}
            </div>
          </main>

          <footer className={styles.footer}>
            <div className={styles.column}>
              {send.error && <ErrorCard message={`Send failed. Your message is still in the input box. You can try again.\n${send.error.message}`} />}
              <ReadAloudBar />
              <Composer
                key={sessionId}
                draftKey={sessionId}
                disabled={status === 'waiting_user' || connection !== 'open'}
                sending={send.isPending}
                running={running}
                interrupting={interrupt.isPending}
                onInterrupt={() => interrupt.mutate()}
                onTerminal={desktop && info?.cwd ? () => openProjectTerminal(info.cwd) : undefined}
                onFinder={desktop && info?.cwd ? () => openProjectFinder(info.cwd) : undefined}
                onFresh={session && !fresh.isPending ? onFresh : undefined}
                // Hub 对运行中 / 等待中 / 空会话的 /compact 回 409，这里提前置灰
                canCompact={hasSessionActivity && (status === 'idle' || status === 'error')}
                workflowRef={workflows}
                workflowDisabledReason={workflowDisabledReason}
                emptyConversation={emptyConversation}
                spawnGranted={info?.spawnGranted}
                provider={provider}
                imagesAllowed={provider !== 'deepseek' || info?.model !== 'deepseek-v4-pro'}
                onSwitchProvider={canSwitchProvider ? (p) => switchProvider.mutate(p) : undefined}
                switchingPending={switchProvider.isPending || switchModel.isPending}
                modelSelect={canSwitchProvider ? { model: info.model ?? '', effort: info.effort ?? '', onChange: (m, e) => switchModel.mutate({ model: m, effort: e }) } : undefined}
                meta={meta}
                hint={hint}
                hintError={mutationError !== null}
                placeholder={desktop ? `Message ${providerName[provider]} · # sessions · Enter to send · Shift+Enter for a new line` : `Message ${providerName[provider]}`}
                upload={(file) => api.uploadAttachment(sessionId, file)}
                search={(q, signal) => api.listEntries({ sessionId }, q, signal)}
                onSend={(text, attachmentIds, workflow) => {
                  // 发消息后总是回到底部看回复，哪怕之前翻上去了
                  follow.current = true
                  return send.mutateAsync({ text, attachmentIds, workflow }).then(() => true, () => false)
                }}
              />
            </div>
          </footer>
        </div>
        {desktop && showChanges && <ChangesPanel key={sessionId} target={{ sessionId }} cwd={info?.cwd ?? ''} version={changesVersion} onReview={workflowDisabledReason ? undefined : () => workflows.current?.open('code')} busy={status === 'running' || status === 'waiting_user' || (info?.backgroundTasks ?? 0) > 0} />}
      </div>
    </div>
  )
}
