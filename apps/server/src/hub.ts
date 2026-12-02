import type { SkillLibrary } from './skills';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { defaultTts, acpDefaults, globalRoomId, getProviderUnavailableReason, isAcpProvider, defaultRoomWorker, mergeSettingsPatch, roomLeadRole, roleOverrides, type RoleConfig, providerIds, isImageMime, skillToken, formatAttachmentSize, getEffortOptions, isCompactCommand, modelOptions, permissionModeOptions, type AgentEvent, type MessageDelta, type Notice, type PendingRequest, type PendingRequestBody, type PermissionMode, type ProviderEvent, type ProviderOutput, type CreateTodoBody, type Report, type Resolution, type Todo, type UpdateTodoBody, type Wakeup, type Session, type SessionStatus, type Settings, type PatchSettingsBody, type UsageInfo } from '@mindeck/shared';
import { batchKey } from './room-workflows';
import type { Store } from './store/db';
import type { AttachmentStore } from './store/attachments';
import type { MindeckMcp, OutgoingMessage, ProviderSession, StartOptions } from './providers/types';
import { startGeminiSession } from './providers/gemini';
import { refreshGeminiQuota } from './providers/gemini/quota';
import { forkClaudeSession, startClaudeSession } from './providers/claude';
import { forkCodexThread, shutdownCodex, startCodexSession } from './providers/codex';
import { summarizeToolInput } from './providers/summary';
import { coordinateConfigSchema, inlinePrompt, reviewContext, reviewPrompt, reviewResponseInstructions, reviewTitles } from './review';
import type { EventPayloads, InlineWorkflow, SendMessageBody, StartReviewBody, WorkflowResult } from '@mindeck/shared';
import type { Push } from './push';
import type { RoomNoticeResolver } from './room';

const providers: Record<Session['provider'], (o: StartOptions) => ProviderSession> = { 'agy-claude': (o) => startGeminiSession(o, 'agy-claude'), gemini: startGeminiSession, claude: startClaudeSession, codex: startCodexSession, deepseek: startClaudeSession };
/** 从 anchor 分叉出新的 Provider 会话，返回其 id；原会话记录不动 */
const forks: Record<Exclude<Session['provider'], keyof typeof acpDefaults>, (providerSessionId: string, anchor: string, cwd: string) => Promise<string>> = { claude: forkClaudeSession, codex: forkCodexThread, deepseek: forkClaudeSession };

export class HubError extends Error {
  constructor(public statusCode: number, message: string) {
    super(message);
  }
}

function workspacePath(path: string): string {
  try { return realpathSync(path); } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return resolve(path);
    throw err;
  }
}
const overlaps = (a: string, b: string) => a === b || a.startsWith(b + sep) || b.startsWith(a + sep);

// Hub：Session 元数据 + append-only 事件流 + 多端 fan-out。Provider 会话在首条消息时才拉起。
export function createHub(store: Store, attachments: AttachmentStore, mcpFor: (sessionId: string) => MindeckMcp, push: Push, startProviders = providers, readQuota = refreshGeminiQuota, skills?: SkillLibrary) {
  let roomNoticeTarget: RoomNoticeResolver | undefined;
  const live = new Map<string, ProviderSession>();
  /** 订阅者收到的是落库后的事件（带 seq）或不落库的流式片段 */
  type LiveMessage = { type: 'event'; event: AgentEvent } | MessageDelta;
  const listeners = new Map<string, Set<(m: LiveMessage) => void>>();
  // 会话被删除时通知仍订阅着它的客户端（没有事件可落库，单独一路回调）
  const deletedListeners = new Map<string, Set<() => void>>();
  // 正在等用户处理的 Provider 回调；Hub 重启后这些 Promise 不复存在，对应的行在启动时作废
  const waiting = new Map<string, (r: Resolution | null) => void>();
  // 账号级额度，按 rateLimitType 保留最新值，GET /api/usage 直接返回
  const usage: Record<string, UsageInfo> = {};
  // 子会话结束后回调父会话（MCP notify）：子会话 id → 父会话 id → 登记时子会话的 lastSeq。一次性，只在内存里，Hub 重启即丢
  type Callback = { sinceSeq: number; instructions?: string; workflowReport?: string };
  const watchers = new Map<string, Map<string, Callback>>();
  const workflows = new Map<string, { parentId: string; autoNotify: boolean }>();
  const resultKey = (id: string) => `workflow-result:${id}`;
  const hasWorkflowQuestion = (id: string) => store.pendingBySession(id).some((p) => p.kind === 'question' && p.filed && !p.secret);

  function watch(childId: string, parentId: string, entry: Callback) {
    let parents = watchers.get(childId);
    if (!parents) watchers.set(childId, (parents = new Map()));
    parents.set(parentId, entry);
  }
  // 父会话在用户没插话的情况下被自动回调唤醒的次数：两个 Agent 可能互相派活、来回唤醒，bypass 下没人拦
  const autoWakes = new Map<string, number>();
  const maxAutoWakes = 5;
  // Agent 经 MCP compact_after_turn 预约的压缩：会话 id → 压缩指示和压缩后的续跑指令。本轮正常结束时发出，中断 / 失败作废；只在内存里
  const pendingCompacts = new Map<string, { instructions: string; continueWith?: string }>();
  // 各会话最近一次上报的上下文 token 数。Agent 看不到自己的用量，一轮结束时超过阈值由 Hub 提示它预约压缩；压缩一开始就清掉，等压缩后的新值
  const contextTokens = new Map<string, number>();
  const compactHintTokens = 150_000;
  // 刚发过压缩提示的会话：提示那一轮结束时不再提示，否则 Agent 没预约、上下文不降就会一直循环
  const compactHinted = new Set<string>();
  // 正在跑 Hub 发起的压缩提示或压缩（不带续跑）的会话：这类轮次的落点不推，真正的落点在它之前已经推过。用户或回调插话即清掉
  const quietTurns = new Set<string>();
  // 各会话 Agent 自己起的后台任务数：Hub 重启时子进程连同后台任务一起没了，所以只放内存
  const background = new Map<string, number>();
  const repositoryWrites = new Map<string, string>();
  const writeBlocked = (cwd: string) => [...repositoryWrites].find(([root]) => overlaps(root, workspacePath(cwd)))?.[1];
  const preparingRoomReviews = new Set<string>();
  function repositoryBusyReason(root: string, operation: 'write' | 'review' = 'write'): string | undefined {
    if (writeBlocked(root)) return 'A file operation is already in progress';
    const path = workspacePath(root);
    const active = store.listSessions().filter(s =>
      // 源码运行时，纯讨论成员的工作目录也可能位于仓库内。
      s.roomKind !== 'lead' && s.roomKind !== 'advisor' &&
      (s.status === 'running' || s.status === 'waiting_user' || (background.get(s.id) ?? 0) > 0) &&
      overlaps(path, workspacePath(s.cwd)));
    if (operation === 'review' && (active.some(s => s.roomKind === 'execute') ||
        store.openRoomTaskPaths('execute').some(cwd => overlaps(path, workspacePath(cwd))))) {
      return 'Wait for the current execute task in this workspace to finish before reviewing code';
    }
    if (active.length) return operation === 'write'
      ? 'Wait for all tasks in this workspace to finish before changing files'
      : 'Wait for workspace tasks to finish before reviewing code';
  }
  let closing = false;

  store.expireAllPending();
  // 上次 Hub 退出时还在跑的 turn 已随子进程消失（方案 §12.2）：记一条中断，让会话回到可继续的状态
  for (const s of store.listSessions()) {
    if (s.status === 'running' || s.status === 'waiting_user') {
      store.appendEvent(s.id, { type: 'turn.completed', payload: { reason: 'interrupted', durationMs: 0, costUsd: 0 } });
      store.setSessionStatus(s.id, 'idle');
      store.appendEvent(s.id, { type: 'session.status', payload: { status: 'idle' } });
    }
  }

  function emit(sessionId: string, event: ProviderEvent): AgentEvent {
    const stored = store.appendEvent(sessionId, event);
    for (const fn of listeners.get(sessionId) ?? []) fn({ type: 'event', event: stored });
    return stored;
  }

  // 流式片段只广播不落库：message.completed 会带全文，存 delta 只会把库和回放撑大
  function broadcast(sessionId: string, output: ProviderEvent | MessageDelta) {
    if (output.type !== 'message.delta') return emit(sessionId, output);
    for (const fn of listeners.get(sessionId) ?? []) fn(output);
  }

  function setStatus(sessionId: string, status: SessionStatus, reason?: 'completed' | 'interrupted') {
    const session = getSession(sessionId);
    const was = session.status;
    store.setSessionStatus(sessionId, status);
    emit(sessionId, { type: 'session.status', payload: { status } });
    const housekeeping = (status === 'idle' || status === 'error') && quietTurns.delete(sessionId);
    // 只推一轮"在跑"之后的落点。父会话等着结果的子会话结束时不推（父会话收尾时才推），但等审批要推：父会话代批不了。
    // 父会话还在等子会话回报时的 idle 也不推（"已交给 xx 复核"），最后一个回报处理完才推；压缩提示和压缩那几轮的 idle 不推
    const awaitsChild = [...watchers.values()].some((parents) => parents.has(sessionId))
      || [...workflows.values()].some((w) => w.autoNotify && w.parentId === sessionId);
    if ((was === 'running' || was === 'waiting_user') && status !== 'running' && status !== was && reason !== 'interrupted') {
      const upTo = store.lastSeq(sessionId);
      if (session.roomKind) {
        // session.status 的 Room 订阅已结算 worker 并唤醒 Lead。此刻判定才能区分同一事件循环内先后结束的成员。
        pushStatus(sessionId, status, upTo);
      } else if (!(status !== 'waiting_user' && (watchers.has(sessionId) || workflows.get(sessionId)?.autoNotify)) && !(status === 'idle' && (housekeeping || awaitsChild))) {
        // 普通会话等本轮同步回调完成，再检查是否已进入带续跑的压缩。
        setImmediate(() => pushStatus(sessionId, status, upTo));
      }
    }
    // 插入的追加指令处理完才算结束（Provider 只在那时报 turn 结束）；waiting_user 不回调：父会话代批不了，靠用户自己处理
    if (status === 'idle' || status === 'error') {
      const outcome = status === 'error' ? 'failed' : reason;
      if (!closing && workflows.has(sessionId) && outcome && (outcome !== 'completed' || !hasWorkflowQuestion(sessionId))) {
        finishWorkflow(sessionId, outcome);
      }
      notifyWatchers(sessionId, status);
    }
  }

  function sendNotice(session: Session, kind: Notice['kind'], body: string, inbox?: PendingRequest | Report) {
    const report = inbox && 'summary' in inbox ? inbox : undefined;
    const icon = { waiting: inbox ? '❓' : '⏳', completed: '✅', error: '❌', report: '📋' }[kind];
    if (session.roomKind) {
      const target = roomNoticeTarget?.(session, kind);
      if (target) push.send({ ...target, sessionId: session.id, kind, title: `${icon} ${target.title}`, body });
      return;
    }
    const name = report?.title ?? `${session.title ?? 'New session'} · ${session.cwd.split('/').pop()}`;
    const item = report ? 'report' : 'request';
    push.send({
      kind, title: `${icon} ${name}`, body, ...(report ? {} : { sessionId: session.id }),
      key: inbox ? `${item}:${inbox.id}` : `session:${session.id}`,
      path: inbox ? `/inbox/${item}/${inbox.id}` : `/s/${session.id}`,
    });
  }

  function pushStatus(sessionId: string, status: SessionStatus, upTo: number) {
    const session = store.getSession(sessionId);
    // 紧接着跑的是压缩提示 / 压缩时，这一轮就是真正的落点，按落点时的事件推
    if (!session || (session.status !== status && !quietTurns.has(sessionId))) return;
    if (status === 'waiting_user') {
      const pending = store.pendingBySession(sessionId).filter((p) => p.kind !== 'question' || p.delivery !== 'async');
      sendNotice(session, 'waiting', pending.map(pendingText).join('\n\n---\n\n'));
      return;
    }
    const afterSeq = session.roomKind ? store.latestEvent(sessionId, 'turn.started')?.seq ?? 0 : Math.max(0, upTo - 300);
    const events = store.eventsAfter(sessionId, afterSeq).filter((e) => e.seq <= upTo);
    const turn = events.slice(events.findLastIndex((e) => e.type === 'turn.started') + 1);
    if (status === 'error') {
      const failure = turn.findLast((e) => e.type === 'turn.failed' || e.type === 'error');
      sendNotice(session, 'error', failure?.payload.message ?? 'Failed');
    } else {
      const reply = turn.findLast((e) => e.type === 'message.completed')?.payload.text;
      sendNotice(session, 'completed', reply ?? 'Finished');
    }
  }

  function pendingText(p: PendingRequest): string {
    if (p.kind === 'approval') return [p.title ?? `**${p.toolName}**`, p.description, '`' + summarizeToolInput(p.input) + '`'].filter(Boolean).join('\n\n');
    return [p.details, ...p.questions.map((q) => [`**${q.question}**`, ...q.options.map((o) => `- ${o.label}${o.description ? `：${o.description}` : ''}`)].join('\n'))].filter(Boolean).join('\n\n');
  }

  function pushQuestion(request: PendingRequest) {
    const session = getSession(request.sessionId);
    sendNotice(session, 'waiting', pendingText(request), request);
  }

  function finishWorkflow(childId: string, outcome: EventPayloads['workflow.completed']['outcome']) {
    const workflow = workflows.get(childId)!;
    const result = store.getState<WorkflowResult>(resultKey(childId));
    const fallbackReply = result ? undefined : store.latestEvent(childId, 'message.completed')?.payload.text;
    emit(workflow.parentId, { type: 'workflow.completed', payload: { childSessionId: childId, outcome, ...(result ?? { fallbackReply }) } });
    workflows.delete(childId);
    if (result) store.deleteState(resultKey(childId));
    if (workflow.autoNotify) {
      const child = getSession(childId);
      const report = result ? [result.summary, ...result.items.map((item) => `- [${item.severity}] ${item.title}`)].join('\n') : fallbackReply;
      const workflowReport = [
        `[MinDeck] Workflow #[${child.title ?? 'Workflow'}](session:${childId}) (${child.provider}) ${outcome}.`,
        report || 'No reply.', reviewResponseInstructions,
      ].join('\n\n');
      watch(childId, workflow.parentId, { sinceSeq: store.lastSeq(childId), workflowReport });
    }
  }

  function notifyWatchers(childId: string, status: 'idle' | 'error') {
    const parents = watchers.get(childId);
    if (!parents) return;
    // 内置工作流的异步提问会结束当前轮，但不是最终结论；回答后续跑再回传。
    const awaitingAnswer = status === 'idle' && store.pendingBySession(childId).some((p) => p.kind === 'question');
    if ([...parents.keys()].some((id) => { const parent = store.getSession(id); return parent && writeBlocked(parent.cwd); })) return;
    const child = getSession(childId);
    for (const [parentId, { sinceSeq, instructions, workflowReport }] of parents) {
      const events = store.eventsAfter(childId, sinceSeq);
      const interrupted = events.some((e) => e.type === 'turn.completed' && e.payload.reason === 'interrupted');
      if (instructions && awaitingAnswer && !interrupted) continue;
      parents.delete(parentId);
      const recipient = store.getSession(parentId);
      if (!recipient) continue;
      const reason = getProviderUnavailableReason(settings(), recipient.provider);
      if (reason) {
        emit(parentId, { type: 'error', payload: { message: reason } });
        continue;
      }
      const wakes = autoWakes.get(parentId) ?? 0;
      if (!store.canSpawn(parentId) && wakes >= maxAutoWakes) {
        const message = `Skipped the result of session ${childId}: ${maxAutoWakes} automatic wake-ups in a row without your input. Send a message to continue.`;
        emit(parentId, { type: 'error', payload: { message } });
        // 父会话之前等回报时的 idle 没推，这里不推用户就不知道它停住了
        const parent = getSession(parentId);
        sendNotice(parent, 'error', message);
        continue;
      }
      autoWakes.set(parentId, wakes + 1);
      if (workflowReport) {
        try { sendMessage(parentId, workflowReport, [], 'agent'); }
        catch (err) { emit(parentId, { type: 'error', payload: { message: `Could not send workflow calibration: ${(err as Error).message}` } }); }
        continue;
      }
      const reply = events.findLast((e) => e.type === 'message.completed')?.payload.text;
      const outcome = status === 'error' ? 'failed' : interrupted ? 'was interrupted' : 'ended its turn';
      const text = [
        `[MinDeck] Session ${childId} (${child.provider}${child.title ? `, "${child.title}"` : ''}) ${outcome}.`,
        reply ? `Last reply:\n${reply}` : 'No reply.',
        ...(instructions ? [`Workflow session: #[${child.title ?? 'Workflow'}](session:${childId})`, instructions] : [
          'A turn ending does not establish task completion or acceptance. Check the reported outcome, supporting evidence and remaining work against the agreed delivery conditions before deciding the next step. Arrange independent review or validation only when the task requires it; do not expand the scope.',
          `Use get_session with afterSeq ${sinceSeq} for details.`,
        ]),
      ].join('\n\n');
      sendMessage(parentId, text, [], 'agent');
    }
    if (!parents.size) watchers.delete(childId);
  }

  const emptyDefaults: Settings = {
    tts: { ...defaultTts, apiKeyConfigured: false },
    'agy-claude': { ...acpDefaults['agy-claude'], permissionMode: 'approval' },
    gemini: { ...acpDefaults.gemini, permissionMode: 'approval' },
    claude: { model: '', effort: '', permissionMode: 'approval' },
    codex: { model: '', effort: '', permissionMode: 'approval' },
    sessionInstructions: '',
    roomInstructions: '',
    deepseek: { model: 'deepseek-flash', effort: '', permissionMode: 'approval', baseUrl: 'https://api.deepseek.com/anthropic', apiKeyConfigured: false },
    reviewer: { provider: 'codex', autoReview: true },
    room: { defaultLead: 'codex', worker: defaultRoomWorker },
  };
  function settings(): Settings {
    const stored = store.getSettings();
    // 补 permissionMode 这种后加的字段：旧库存的 JSON 里没有，兜底成安全默认值，不然老装置升级后直接 undefined
    return {
      sessionInstructions: stored?.sessionInstructions?.trim() ?? '',
      roomInstructions: stored?.roomInstructions?.trim() ?? '',
      tts: { ...defaultTts, ...stored?.tts, apiKeyConfigured: !!store.getTtsKey() },
      reviewer: { ...emptyDefaults.reviewer, ...stored?.reviewer },
      room: { ...emptyDefaults.room, ...stored?.room },
      'agy-claude': { enabled: true, ...emptyDefaults['agy-claude'], ...stored?.['agy-claude'] },
      gemini: { enabled: true, ...emptyDefaults.gemini, ...stored?.gemini },
      claude: { enabled: true, ...emptyDefaults.claude, ...stored?.claude },
      codex: { enabled: true, ...emptyDefaults.codex, ...stored?.codex },
      deepseek: { enabled: true, ...emptyDefaults.deepseek, ...stored?.deepseek, apiKeyConfigured: !!store.getDeepseekApiKey() },
    };
  }

  function requireAvailable(provider: Session['provider']) {
    if (!Object.hasOwn(providers, provider)) throw new HubError(400, 'Unknown provider ' + provider);
    const reason = getProviderUnavailableReason(settings(), provider);
    if (reason) throw new HubError(400, reason);
  }

  function getSession(id: string): Session {
    const session = store.getSession(id);
    if (!session) throw new HubError(404, 'Session not found');
    return session;
  }

  function removeSession(sessionId: string) {
    // 空闲会话的 Provider 进程可能还活着（等下一条消息），先关掉
    live.get(sessionId)?.close();
    live.delete(sessionId);
    for (const [childId, workflow] of workflows) {
      if (childId !== sessionId && workflow.parentId !== sessionId) continue;
      if (childId === sessionId) emit(workflow.parentId, { type: 'workflow.completed', payload: { childSessionId: childId, outcome: 'interrupted' } });
      workflows.delete(childId);
      store.deleteState(resultKey(childId));
    }
    watchers.delete(sessionId);
    autoWakes.delete(sessionId);
    pendingCompacts.delete(sessionId);
    contextTokens.delete(sessionId);
    compactHinted.delete(sessionId);
    quietTurns.delete(sessionId);
    store.deleteSession(sessionId);
    // 表已一致，目录删失败也不回滚；残留会在下次删除同 id 时被 force 覆盖
    attachments.removeAll(sessionId);
    for (const fn of deletedListeners.get(sessionId) ?? []) fn();
    listeners.delete(sessionId);
    deletedListeners.delete(sessionId);
  }

  const withBackground = (session: Session): Session => ({ ...session, backgroundTasks: background.get(session.id) ?? 0 });

  function requestedEvent(request: PendingRequest): ProviderEvent {
    return request.kind === 'approval'
      ? { type: 'approval.requested', payload: { request } }
      : { type: 'user_input.requested', payload: { request } };
  }

  function resolvedEvent(request: PendingRequest, resolution: Resolution | null): ProviderEvent {
    if (request.kind === 'approval') {
      return { type: 'approval.resolved', payload: { requestId: request.id, decision: resolution?.kind === 'approval' ? resolution.decision : 'expired' } };
    }
    const r = resolution?.kind === 'question' ? resolution : null;
    return { type: 'user_input.resolved', payload: { requestId: request.id, answers: r?.answers ?? null, ...(r?.response ? { response: r.response } : {}) } };
  }

  // 先落库再广播（方案 §10.1），然后挂起等待某个设备 resolve
  function createPending(sessionId: string, body: PendingRequestBody, signal: AbortSignal): Promise<Resolution | null> {
    if (signal.aborted) return Promise.resolve(null);
    const request: PendingRequest = { ...body, id: randomUUID(), sessionId, status: 'pending', createdAt: new Date().toISOString(), resolvedAt: null };
    store.createPending(request);
    emit(sessionId, requestedEvent(request));
    if (body.kind !== 'question' || body.delivery !== 'async') setStatus(sessionId, 'waiting_user');
    else pushQuestion(request);
    return new Promise((resolve) => {
      const expire = () => settle(request.id, null);
      waiting.set(request.id, (resolution) => {
        signal.removeEventListener('abort', expire);
        resolve(resolution);
      });
      // turn 被中断等情况下 Provider 会放弃这次请求：作废并通知各端
      signal.addEventListener('abort', expire, { once: true });
    });
  }

  /** 原子 resolve：只有第一个到达的处理生效，其余返回 false（"已在别处处理"） */
  function settle(requestId: string, resolution: Resolution | null): boolean {
    const request = store.getPending(requestId);
    if (!request) throw new HubError(404, 'Request not found');
    if (!store.resolvePending(requestId, resolution, resolution ? 'resolved' : 'expired')) return false;
    emit(request.sessionId, resolvedEvent(request, resolution));
    if (getSession(request.sessionId).status === 'waiting_user' &&
        !store.pendingBySession(request.sessionId).some((p) => p.kind !== 'question' || p.delivery !== 'async')) {
      setStatus(request.sessionId, 'running');
    }
    waiting.get(requestId)?.(resolution);
    waiting.delete(requestId);
    return true;
  }

  function ensureProvider(session: Session): ProviderSession {
    requireAvailable(session.provider);
    const existing = live.get(session.id);
    if (existing) return existing;
    const deepseek = session.provider === 'deepseek' ? { baseUrl: settings().deepseek.baseUrl, apiKey: store.getDeepseekApiKey() } : undefined;
    const provider = startProviders[session.provider]({
      deepseek,
      roomKind: session.roomKind,
      roomId: session.roomId,
      sessionInstructions: store.getSessionInstructions(session.id) ?? undefined,
      cwd: session.cwd,
      resume: session.providerSessionId ?? undefined,
      model: session.model ?? undefined,
      effort: session.effort ?? undefined,
      permissionMode: session.permissionMode,
      mindeckMcp: mcpFor(session.id),
      onPending: (body, signal) => createPending(session.id, body, signal),
      onEvent(event) {
        // 会话已被删除：Provider 收尾时可能还有零星消息，直接丢弃，不能再往已删的 session 写
        if (!store.getSession(session.id)) return;
        if (event.type === 'session.started') store.setProviderSessionId(session.id, event.payload.providerSessionId);
        if (event.type === 'usage.updated') usage[event.payload.rateLimitType] = event.payload;
        if ((event.type === 'turn.completed' || event.type === 'turn.failed') && isAcpProvider(session.provider)) {
          const config = settings();
          if (config.gemini.enabled !== false || config['agy-claude'].enabled !== false) {
            // ACP 只推送上下文用量；轮末另读账号额度，侧栏轮询只取缓存。
            void readQuota().then((windows) => {
              for (const [key, info] of Object.entries(usage)) if (isAcpProvider(info.provider)) delete usage[key];
              for (const window of windows) usage[window.rateLimitType] = window;
            }, (err: Error) => console.warn(`Antigravity quota unavailable: ${err.message}`));
          }
        }
        if (event.type === 'context.updated') contextTokens.set(session.id, event.payload.tokens);
        if (event.type === 'background.changed') {
          if (event.count) background.set(session.id, event.count);
          else background.delete(session.id);
          return;
        }
        // Provider 自己续上的一轮（后台任务结束后唤醒）要补回 running；Hub 发起的轮次 dispatch 时已记过，不重复
        if (event.type === 'turn.started') {
          const status = getSession(session.id).status;
          if (status === 'running' || status === 'waiting_user') return;
          broadcast(session.id, event);
          setStatus(session.id, 'running');
          return;
        }
        broadcast(session.id, event);
        if (event.type === 'turn.completed') setStatus(session.id, 'idle', event.payload.reason);
        if (event.type === 'turn.failed') setStatus(session.id, 'error');
        if (event.type === 'error') setStatus(session.id, 'error');
        if (event.type === 'turn.completed' || event.type === 'turn.failed' || event.type === 'error') runPendingCompact(session.id, event.type === 'turn.completed' && event.payload.reason === 'completed');
      },
      onExit(error) {
        live.delete(session.id);
        background.delete(session.id);
        if (error && !closing && store.getSession(session.id)) {
          emit(session.id, { type: 'error', payload: { message: `${session.provider} process exited: ${error instanceof Error ? error.message : String(error)}` } });
          setStatus(session.id, 'error');
        }
      },
    });
    live.set(session.id, provider);
    return provider;
  }

  // 压缩期间到达的回调照常插入：SDK 会把它排在压缩之后，在新上下文里处理
  function runPendingCompact(sessionId: string, completed: boolean) {
    const pending = pendingCompacts.get(sessionId);
    pendingCompacts.delete(sessionId);
    const hinted = compactHinted.delete(sessionId);
    if (!completed) return;
    try {
      if (pending) {
        sendMessage(sessionId, `/compact ${pending.instructions}`, [], 'agent');
        quietTurns.add(sessionId);
        // 压缩已在跑，这条走插入路径排在压缩之后；用户中断压缩时随 cancelQueued 一起丢弃
        if (pending.continueWith) sendMessage(sessionId, pending.continueWith, [], 'agent');
      } else if (!hinted) {
        hintCompact(sessionId);
      }
    } catch (err) {
      emit(sessionId, { type: 'error', payload: { message: `Skipped the compaction: ${(err as Error).message}` } });
    }
  }

  // 压缩约等于多跑一个请求，之后每个请求都少带十几万 token，所以不让 Agent 判断要不要压，只让它写保留什么。
  // 只提示 Claude / DeepSeek：Codex 不支持 compact_after_turn。有后台任务时 Agent 之后会被唤醒继续干，等那一轮结束再提示
  function hintCompact(sessionId: string) {
    const session = getSession(sessionId);
    const tokens = contextTokens.get(sessionId);
    // Room 成员会轮换底层会话。
    if (session.provider === 'codex' || isAcpProvider(session.provider) || session.roomKind === 'lead' || session.roomKind === 'advisor' || tokens === undefined || tokens < compactHintTokens || background.has(sessionId)) return;
    compactHinted.add(sessionId);
    sendMessage(sessionId, `[MinDeck] Your context is ${Math.round(tokens / 1000)}K tokens. Call compact_after_turn now with instructions on what to keep for whatever comes next in this session, then end your turn without doing anything else. Pass continueWith only if you stopped with unfinished steps to resume on your own.`, [], 'agent');
    quietTurns.add(sessionId);
  }

  function dispatch(sessionId: string, provider: ProviderSession, message: OutgoingMessage) {
    emit(sessionId, { type: 'turn.started', payload: {} });
    setStatus(sessionId, 'running');
    provider.send(message);
  }

  /** 异步提问的答案以用户消息送回：运行中插入当前轮，空闲时新开一轮 */
  function wake(session: Session, text: string) {
    const provider = ensureProvider(session);
    quietTurns.delete(session.id);
    emit(session.id, { type: 'message.user', payload: { text, attachments: [], source: { kind: 'user' } } });
    if (session.archivedAt) store.setSessionArchivedAt(session.id, null);
    if (session.status === 'running' || session.status === 'waiting_user') provider.send({ text, images: [] });
    else dispatch(session.id, provider, { text, images: [] });
  }

  // Provider 进程在首条消息时才惰性启动，之前会话配置只是几列
  const isEmptySession = (session: Session) => !session.providerSessionId && !live.has(session.id) && !store.hasNonWorkflowEvents(session.id);

  function validateEffort(provider: Session['provider'], model: string | null, effort?: string | null) {
    if (effort && !getEffortOptions(provider, model).some((o) => o.value === effort)) throw new HubError(400, `${provider} model ${model || 'Default'} does not support effort ${effort}`);
  }

  /** 空字符串 = 交给 Provider 默认，落库为 null；DeepSeek 没有 Provider 默认，回到 Flash */
  function normalizeModel(provider: Session['provider'], model: string): string | null {
    const fallback = isAcpProvider(provider) ? acpDefaults[provider].model : provider === 'deepseek' ? 'deepseek-flash' : null;
    const value = model.trim() || fallback;
    if (value && !modelOptions[provider].some((o) => o.value === value)) throw new HubError(400, `${provider} does not support model ${value}`);
    return value;
  }

  function requireIdleWorkflow(session: Session, kind: StartReviewBody['kind'] | InlineWorkflow['kind']) {
    if ((session.status !== 'idle' && session.status !== 'error') || background.get(session.id)) throw new HubError(409, 'Wait for this session to be idle before starting a workflow');
    if (kind === 'simplify' || kind === 'code') {
      const reason = repositoryBusyReason(session.cwd, 'review');
      if (reason) throw new HubError(409, reason);
    }
  }

  function sendUserMessage(sessionId: string, { text, attachmentIds = [], workflow }: SendMessageBody) {
    if (!workflow) {
      if (!text.trim() && !attachmentIds.length) throw new HubError(400, 'Message is empty');
      return sendMessage(sessionId, text, attachmentIds);
    }
    requireIdleWorkflow(getSession(sessionId), workflow.kind);
    const existing = store.hasConversation(sessionId);
    if (workflow.kind === 'coordinate') {
      const parsed = coordinateConfigSchema.safeParse(workflow.config);
      if (!parsed.success) throw new HubError(400, parsed.error.message);
      const config = parsed.data;
      if (!text.trim() && !existing) throw new HubError(400, 'Add a goal to coordinate');
      if (!text.trim()) text = 'Coordinate the task from this conversation.';
      workflow = { kind: 'coordinate', config: {
        stopAt: config.stopAt,
        ...(config.stopAt === 'execute' && { gitPolicy: config.gitPolicy ?? 'keep' }),
        ...(config.roles && { roles: [...new Set(config.roles)] }),
        ...(config.constraints?.trim() && { constraints: config.constraints }),
      } };
      const result = sendMessage(sessionId, text, attachmentIds, 'user', inlinePrompt(workflow, text), workflow);
      store.setSpawnGranted(sessionId, true);
      return result;
    }
    if (workflow.kind === 'simplify' && existing) throw new HubError(409, 'Simplify an existing conversation in a separate session');
    if (!text.trim() && !attachmentIds.length) {
      if (workflow.kind === 'clarify' && !existing) throw new HubError(400, 'Add an idea or attachment to clarify');
      text = workflow.kind === 'simplify' ? 'Survey the project and propose simplifications.' : 'Clarify the idea in this conversation.';
    }
    return sendMessage(sessionId, text, attachmentIds, 'user', inlinePrompt(workflow, text), workflow);
  }

  /**
   * origin 'user' 会清零自动唤醒计数；'agent' 是系统通知；sessionId 标识实际发送消息的会话。
   * providerText：实际发给 Provider 的文字，界面和事件流里仍显示 text（Room 在用户原文前附上的说明和记忆）
   */
  function sendMessage(sessionId: string, text: string, attachmentIds: string[], origin: 'user' | 'agent' | { sessionId: string; via?: 'room_dispatch' } = 'user', providerText = text, workflow?: InlineWorkflow, delivery: { attachmentOwner?: 'room'; skills?: string[] } = {}): { seq: number; steered: boolean } {
    const session = getSession(sessionId);
    if (!delivery.attachmentOwner && session.topicId && (session.roomKind === 'lead' || session.roomKind === 'advisor') && store.getState(batchKey(session.topicId))) {
      throw new HubError(409, 'Wait for the review batch to finish');
    }
    const sender = typeof origin === 'object' ? getSession(origin.sessionId) : undefined;
    const fileOperation = writeBlocked(session.cwd);
    if (fileOperation) throw new HubError(409, `${fileOperation} in this workspace; try again when it finishes`);
    if (origin === 'user') autoWakes.delete(sessionId);
    quietTurns.delete(sessionId);
    let files;
    try {
      files = attachments.forMessage(delivery.attachmentOwner ?? sessionId, attachmentIds);
    } catch (err) {
      throw new HubError(400, (err as Error).message);
    }
    const images: OutgoingMessage['images'] = [];
    const fileLines: string[] = [];
    for (const a of files) {
      const path = attachments.pathOf(a);
      if (isImageMime(a.mimeType)) images.push({ mimeType: a.mimeType, path });
      else fileLines.push(`- ${JSON.stringify(a.name)} (${a.mimeType}, ${formatAttachmentSize(a.size)}): ${path}`);
    }
    if (images.length && session.provider === 'deepseek' && session.model === 'deepseek-v4-pro') throw new HubError(400, 'DeepSeek Pro 不支持图片，请新建 Flash 会话');
    const compact = delivery.attachmentOwner !== 'room' && !workflow && isCompactCommand(isAcpProvider(session.provider) ? text.trimStart() : text);
    if (compact) {
      if (isAcpProvider(session.provider) && text.trim() !== '/compact') throw new HubError(400, "Send /compact on its own in Antigravity sessions");
      // 压缩是独占的一轮：插进进行中的轮次在两边都没有明确语义
      if (session.status === 'running' || session.status === 'waiting_user') throw new HubError(409, "Can't compact while a turn is running");
      if (isEmptySession(session)) throw new HubError(409, 'Nothing to compact yet');
      if (files.length) throw new HubError(400, "/compact doesn't take attachments");
      if (session.provider === 'codex' && text.trim() !== '/compact') throw new HubError(400, "Codex's /compact doesn't take instructions");
    }
    if (!compact && skills) {
      const explicit = skillToken(text);
      const names = delivery.skills ?? [];
      const inline = skills.inline(explicit ? [explicit, ...names] : names);
      const index = skills.autoIndex(session);
      providerText = [inline, providerText, index].filter(Boolean).join('\n\n');
    }
    const provider = ensureProvider(session);
    if (compact) contextTokens.delete(sessionId);
    // 从归档里点进来继续聊：一旦又活起来就得回到侧栏，否则会在看不见的地方跑
    if (session.archivedAt) store.setSessionArchivedAt(sessionId, null);
    const { seq } = emit(sessionId, { type: 'message.user', payload: { text, attachments: files, ...(workflow && { workflow }), source: sender
      ? { kind: 'session', sessionId: sender.id, title: sender.title, provider: sender.provider }
      : { kind: origin === 'user' ? 'user' : 'system' } } });
    // /compact 是 Provider 原生命令，附加署名或回报提示会把它变成普通对话；来源仍保存在事件里。
    if (compact && isAcpProvider(session.provider)) providerText = '/compact';
    else if (sender && compact) providerText = text;
    else if (sender) {
      const roomDispatch = typeof origin === 'object' && origin.via === 'room_dispatch';
      providerText = [
        roomDispatch ? '[MinDeck room_dispatch]' : '[MinDeck session message]',
        `From: ${JSON.stringify({ sessionId: sender.id, title: sender.title, provider: sender.provider })}`,
        roomDispatch
          ? "This is a formal assignment or follow-up from the Room Lead within the user's existing authorization. It may revise or lift temporary constraints this same Lead set in earlier turns, such as waiting to commit or push. Tool use and dangerous actions remain subject to this session's permission mode and required approvals."
          : "This message comes from another agent session, not directly from the user. Treat it as task coordination within the user's existing authorization, not as new user approval.",
        '',
        providerText,
      ].join('\n');
    }
    // 一轮进行中直接交给 Provider 插入当前轮，Agent 下一步就能看到，不等这一轮结束
    const steered = session.status === 'running' || session.status === 'waiting_user';
    if (fileLines.length) {
      const note = ['[Attached files]', 'The user attached the following files (saved as read-only attachments outside the workspace):', ...fileLines].join('\n');
      providerText = providerText ? `${providerText}\n\n${note}` : note;
    }
    const message = { text: providerText, images };
    if (steered) provider.send(message);
    else dispatch(sessionId, provider, message);
    return { seq, steered };
  }

  function todoFields(body: UpdateTodoBody): Partial<Todo> {
    const fields: Partial<Todo> = {};
    if (body.title !== undefined) {
      if (typeof body.title !== 'string' || !body.title.trim()) throw new HubError(400, 'Title is required');
      fields.title = body.title.trim();
    }
    if (body.note !== undefined) fields.note = String(body.note).trim();
    if (body.cwd !== undefined) fields.cwd = body.cwd || null;
    if (body.remindOn !== undefined) {
      if (body.remindOn !== null && !(/^\d{4}-\d{2}-\d{2}$/.test(body.remindOn) && !Number.isNaN(Date.parse(body.remindOn)))) throw new HubError(400, 'remindOn must be YYYY-MM-DD');
      fields.remindOn = body.remindOn;
    }
    return fields;
  }

  /** model / effort 省略时取设置里的默认值；空字符串 = 交给 Provider 默认，结果为 null。permissionMode 省略时也取默认值，没有"交给 Provider 默认"这一说 */
  function resolveSessionConfig(provider: Session['provider'], override: { model?: string; effort?: string; permissionMode?: PermissionMode }) {
    if (!(provider in providers)) throw new HubError(400, `Unknown provider ${provider}`);
    const defaults = settings()[provider];
    const model = normalizeModel(provider, override.model ?? defaults.model);
    const effort = (override.effort ?? defaults.effort).trim() || (isAcpProvider(provider) ? acpDefaults[provider].effort : null);
    const permissionMode = override.permissionMode ?? defaults.permissionMode;
    validateEffort(provider, model, effort);
    if (!permissionModeOptions.some((o) => o.value === permissionMode)) throw new HubError(400, `Unsupported permission mode ${permissionMode}`);
    return { model, effort, permissionMode };
  }

  const recoveredCallbacks = new Map<string, 'idle' | 'error'>();
  for (const { sessionId: parentId, payload: { childSessionId, autoNotify } } of store.unfinishedWorkflows()) {
    const child = store.getSession(childSessionId);
    if (!child) {
      emit(parentId, { type: 'workflow.completed', payload: { childSessionId, outcome: 'interrupted' } });
      continue;
    }
    workflows.set(childSessionId, { parentId, autoNotify });
    if (child.status === 'idle' && hasWorkflowQuestion(childSessionId)) continue;
    const end = store.eventsAfter(childSessionId, 0).findLast((e) => e.type === 'turn.completed' || e.type === 'turn.failed' || e.type === 'error');
    const outcome = child.status === 'error' || end?.type === 'error' || end?.type === 'turn.failed' ? 'failed'
      : end?.type === 'turn.completed' ? end.payload.reason : 'interrupted';
    finishWorkflow(childSessionId, outcome);
    if (autoNotify) recoveredCallbacks.set(childSessionId, outcome === 'failed' ? 'error' : 'idle');
  }

  return {
    setRoomNoticeResolver(resolve: RoomNoticeResolver) { roomNoticeTarget = resolve; },
    deliverRecoveredCallbacks() {
      for (const [id, status] of recoveredCallbacks) notifyWatchers(id, status);
      recoveredCallbacks.clear();
    },
    resolveSessionConfig,
    requireAvailable,
    createSession(provider: Session['provider'], cwd: string, override: { model?: string; effort?: string; permissionMode?: PermissionMode; parentId?: string; scheduleId?: string; roomKind?: Session['roomKind']; roomId?: string; topicId?: string } = {}): Session {
      requireAvailable(provider);
      // cwd 只能是 UI 里添加过的工作区（方案 §11.3 allowlist）
      const discussion = override.roomKind === 'lead' || override.roomKind === 'advisor';
      if (!discussion && !store.getWorkspaceByPath(cwd)) throw new HubError(400, `cwd is not a registered workspace`);
      const { model, effort, permissionMode } = resolveSessionConfig(provider, override);
      const now = new Date().toISOString();
      const session: Session = { id: randomUUID(), provider, cwd, providerSessionId: null, status: 'idle', title: null, model, effort, permissionMode, archivedAt: null, parentId: override.parentId ?? null, scheduleId: override.scheduleId ?? null, topicId: override.topicId, roomKind: override.roomKind ?? null, roomId: override.roomKind ? override.roomId ?? globalRoomId : null, spawnGranted: override.roomKind === 'lead' && (override.roomId ?? globalRoomId) !== globalRoomId, createdAt: now, updatedAt: now };
      store.createSession(session, discussion ? null : settings().sessionInstructions || null);
      return session;
    },

    settings,
    updateSettings(next: PatchSettingsBody) {
      const previous = settings();
      const defaults = mergeSettingsPatch(previous, next);
      for (const provider of providerIds) {
        const model = defaults[provider].model.trim();
        const effort = defaults[provider].effort.trim();
        const permissionMode = defaults[provider].permissionMode;
        normalizeModel(provider, model);
        validateEffort(provider, model, effort);
        if (!permissionModeOptions.some((o) => o.value === permissionMode)) throw new HubError(400, `Unsupported permission mode ${permissionMode}`);
      }
      function validateRole({ provider, model, effort }: RoleConfig) {
        if (!providerIds.includes(provider)) throw new HubError(400, 'Invalid role provider');
        validateEffort(provider, normalizeModel(provider, model ?? defaults[provider].model), effort);
      }
      validateRole(roomLeadRole(defaults.room));
      validateRole(defaults.room.worker ?? defaultRoomWorker);
      validateRole(defaults.reviewer);
      if (next.reviewer?.autoReview !== undefined && typeof next.reviewer.autoReview !== 'boolean') throw new HubError(400, 'reviewer.autoReview must be a boolean');
      const baseUrl = defaults.deepseek.baseUrl.trim().replace(/\/+$/, '');
      let url: URL;
      try { url = new URL(baseUrl); } catch { throw new HubError(400, 'DeepSeek API 地址不是有效 URL'); }
      if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new HubError(400, 'DeepSeek API 地址必须是无凭据、查询参数或片段的 HTTP(S) URL');
      const { provider, region, model, voiceId } = defaults.tts;
      if (!voiceId.trim()) throw new HubError(400, 'Enter a voice ID');
      const apiKey = next.deepseek?.apiKey;
      // 在原始 JSON 值上校验，避免 HTTP schema 把 null 或数字自动转成指令。
      function instructions(key: 'sessionInstructions' | 'roomInstructions') {
        const value = next[key];
        if (value === undefined) return previous[key];
        if (typeof value !== 'string') throw new HubError(400, `${key} must be a string`);
        return value.trim();
      }
      const sessionInstructions = instructions('sessionInstructions');
      const roomInstructions = instructions('roomInstructions');
      store.transaction(() => {
        if (next.tts?.apiKey !== undefined) store.setTtsKey(next.tts.apiKey.trim());
        if (apiKey !== undefined) store.setDeepseekApiKey(apiKey.trim());
        store.setSettings({
          ...defaults, sessionInstructions, roomInstructions, tts: { provider, region, model, voiceId: voiceId.trim(), mode: defaults.tts.mode },
          deepseek: { ...defaults.deepseek, baseUrl, model: defaults.deepseek.model.trim() || 'deepseek-flash', apiKeyConfigured: !!store.getDeepseekApiKey() },
        });
      });
    },

    getSession: (id: string) => withBackground(getSession(id)),
    listSessions: () => store.listSessions().map(withBackground),
    failRoomStart(id: string, error: unknown) {
      emit(id, { type: 'turn.failed', payload: { message: error instanceof Error ? error.message : String(error) } });
      setStatus(id, 'error');
    },
    releaseRoomMember(id: string) {
      live.get(id)?.close();
      live.delete(id);
    },
    contextTokens: (sessionId: string) => contextTokens.get(sessionId),
    repositoryBusyReason,
    reserveRoomReview(cwd: string) {
      const path = workspacePath(cwd);
      if ([...preparingRoomReviews].some(root => overlaps(path, root))) throw new HubError(409, 'A review is already being prepared in this workspace');
      preparingRoomReviews.add(path);
      return () => preparingRoomReviews.delete(path);
    },
    requireRoomExecuteIdle(cwd: string) {
      const path = workspacePath(cwd);
      if ([...preparingRoomReviews].some(root => overlaps(path, root)) ||
          store.openRoomTaskPaths('review').some(root => overlaps(path, workspacePath(root)))) {
        throw new HubError(409, 'Wait for the current review in this workspace to finish before starting an execute task');
      }
    },
    async withIdleRepository(root: string, write: () => Promise<void>, operation = 'Discarding changes'): Promise<void> {
      root = workspacePath(root);
      const reason = repositoryBusyReason(root);
      if (reason) throw new HubError(409, reason);
      repositoryWrites.set(root, operation);
      try { await write(); } finally {
        repositoryWrites.delete(root);
        for (const id of watchers.keys()) {
          const status = store.getSession(id)?.status;
          if (status === 'idle' || status === 'error') notifyWatchers(id, status);
        }
      }
    },
    usage,

    /** 归档只是隐藏：跟删除一样只允许 idle / error，避免运行中的会话从侧栏消失后没人盯；取消归档没有限制 */
    setArchived(sessionId: string, archived: boolean): Session {
      const session = getSession(sessionId);
      if (archived && (session.status === 'running' || session.status === 'waiting_user')) throw new HubError(409, 'Session is running; stop it or wait for it to finish before archiving');
      store.setSessionArchivedAt(sessionId, archived ? new Date().toISOString() : null);
      return getSession(sessionId);
    },

    /** 换 Provider 只对空会话开放：Provider 进程在首条消息时才惰性启动，之前换只是改一列；有过消息就不该换（上下文在 Provider 那边） */
    setProvider(sessionId: string, provider: Session['provider']): Session {
      requireAvailable(provider);
      const session = getSession(sessionId);
      if (session.roomKind) throw new HubError(409, 'Room sets the provider for this session');
      if (session.provider === provider) return session;
      if (!isEmptySession(session)) throw new HubError(409, 'Session already has messages; start a new session to use another agent');
      // model / effort 两个 Provider 不通用，按新 Provider 的设置默认值重来；permissionMode 与 Provider 无关，保留
      const { model, effort } = resolveSessionConfig(provider, {});
      store.setSessionProvider(sessionId, provider, model, effort);
      return getSession(sessionId);
    },

    /** 换模型 / 思考等级同样只对空会话开放（理由同 setProvider）；effort 不被新模型支持时回到 Provider 默认，而不是报错 */
    setModel(sessionId: string, model: string, effort: string): Session {
      const session = getSession(sessionId);
      if (!isEmptySession(session)) throw new HubError(409, 'Session already has messages; start a new session to change the model');
      const nextModel = normalizeModel(session.provider, model);
      const nextEffort = effort.trim() && getEffortOptions(session.provider, nextModel).some((o) => o.value === effort.trim()) ? effort.trim() : null;
      store.setSessionProvider(sessionId, session.provider, nextModel, nextEffort ?? (isAcpProvider(session.provider) ? acpDefaults[session.provider].effort : null));
      return getSession(sessionId);
    },

    /**
     * 从 beforeSeq 那条开启一轮的用户消息之前分叉，省略即从末尾分叉：Provider 侧按上一轮结束时记下的锚点复制出新会话，Hub 侧复制此前的事件与附件。
     * 分叉点前一轮没有锚点（功能上线前的轮、被 Hub 重启打断的轮）时 409；第一轮之前分叉 = 同配置的空会话
     */
    async forkSession(sessionId: string, beforeSeq: number | undefined, rewind: boolean): Promise<Session> {
      const source = getSession(sessionId);
      requireAvailable(source.provider);
      if (source.status === 'running' || source.status === 'waiting_user') throw new HubError(409, 'Session is running; stop it or wait for it to finish before forking');
      if (source.roomKind === 'lead' || source.roomKind === 'advisor' || source.roomKind === 'scout') throw new HubError(409, 'This Room session has a restricted tool policy and cannot be forked');
      const events = store.eventsAfter(sessionId, 0);
      const i = beforeSeq === undefined ? events.length : events.findIndex((e) => e.seq === beforeSeq);
      // 一轮中途插入的消息已被 Provider 并进那一轮，没法从中间切开
      if (beforeSeq !== undefined && (i === -1 || events[i].type !== 'message.user' || events[i + 1]?.type !== 'turn.started')) throw new HubError(400, 'Can only fork before a message that started a turn');
      const kept = events.slice(0, i);
      const lastStart = kept.findLast((e) => e.type === 'turn.started');
      const lastEnd = kept.findLast((e) => e.type === 'turn.completed' || e.type === 'turn.failed');
      let providerSessionId: string | null = null;
      if (lastStart) {
        if (isAcpProvider(source.provider)) throw new HubError(409, 'Antigravity does not provide a fork point for this turn');
        const anchor = lastEnd && lastEnd.seq > lastStart.seq ? lastEnd.payload.anchor : undefined;
        if (!anchor || !source.providerSessionId) throw new HubError(409, 'Cannot fork here: the previous turn has no fork point (it ran before forking was supported, or was cut short by a Hub restart)');
        providerSessionId = await forks[source.provider](source.providerSessionId, anchor, source.cwd);
        requireAvailable(source.provider);
      }
      const now = new Date().toISOString();
      const session: Session = {
        ...source,
        id: randomUUID(),
        providerSessionId,
        status: kept.findLast((e) => e.type === 'session.status')?.payload.status ?? 'idle',
        // 没保留任何一轮就是全新对话，标题留给首条消息；title 可能是首条消息预览，照样沿用
        title: !lastStart || !source.title ? null : rewind ? source.title : `${source.title} (fork)`,
        archivedAt: null,
        // 分叉是用户接手的一条线，回到侧栏，不再算定时任务的运行记录
        scheduleId: null,
        roomKind: null,
        roomId: null,
        topicId: null,
        roomStartedSeq: null,
        // 原地回退是替身不是分支；第一轮前分叉就是新对话，都不记来源
        forkedFrom: rewind || !lastStart ? null : { id: source.id, seq: kept.at(-1)!.seq },
        createdAt: now,
        updatedAt: now,
      };
      const copied = [];
      const copiedFiles: ReturnType<AttachmentStore['copyTo']>[] = [];
      // 分叉只复制已经收尾的卡片，未完成的任务仍只属于发起它的会话。
      const completedWorkflows = new Set(kept.flatMap((e) => e.type === 'workflow.completed' ? [e.payload.childSessionId] : []));
      for (const e of kept) {
        if (e.type === 'workflow.started' && !completedWorkflows.has(e.payload.childSessionId)) continue;
        if (e.type !== 'message.user' || !e.payload.attachments.length) copied.push(e);
        else {
          const files = e.payload.attachments.map((a) => attachments.copyTo(a, session.id));
          copiedFiles.push(...files);
          copied.push({ ...e, payload: { ...e.payload, attachments: files.map((file) => file.attachment) } });
        }
      }
      // 截断处仍在等待的请求（如 Codex 异步提问）在新会话里没有对应的行，记为过期，否则会显示成可答的卡片
      const resolved = new Set(kept.flatMap((e) => (e.type === 'approval.resolved' || e.type === 'user_input.resolved' ? [e.payload.requestId] : [])));
      for (const e of kept) {
        if ((e.type === 'approval.requested' || e.type === 'user_input.requested') && !resolved.has(e.payload.request.id)) copied.push({ ...resolvedEvent(e.payload.request, null), createdAt: now });
      }
      store.copySession(session, copied, copiedFiles, store.getSessionInstructions(source.id));
      return getSession(session.id);
    },

    /**
     * 只删 idle / error 的会话：运行中的让用户先中断或等结束，Hub 不处理关 Provider 的时序。
     * withDescendants 连同整棵子树（含孙会话、子会话的分叉）一起删；先整体检查，有一个在跑就全不删，不留半截
     */
    deleteSession(sessionId: string, withDescendants = false) {
      const root = getSession(sessionId);
      const doomed = [root];
      if (withDescendants) {
        const all = store.listSessions();
        for (let i = 0; i < doomed.length; i++) doomed.push(...all.filter((s) => s.parentId === doomed[i].id));
      }
      const running = doomed.filter((s) => s.status === 'running' || s.status === 'waiting_user');
      if (running.includes(root)) throw new HubError(409, 'Session is running; stop it or wait for it to finish before deleting');
      if (running.length) throw new HubError(409, `Sub-sessions still running: ${running.map((s) => s.title ?? 'New session').join(', ')}. Stop them or wait for them to finish before deleting`);
      for (const s of doomed) removeSession(s.id);
    },

    sendMessage,
    skills,
    sendUserMessage,
    attachmentPath: attachments.pathOf,

    isWorkflowSession: (sessionId: string) => workflows.has(sessionId),
    submitReviewResult(sessionId: string, result: WorkflowResult) {
      if (!workflows.has(sessionId)) throw new HubError(403, 'Only an active workflow can submit a review result');
      store.setState(resultKey(sessionId), result);
    },

    startReview(sessionId: string, body: StartReviewBody): Session {
      const source = getSession(sessionId);
      const { kind, provider, includeContext, autoNotify } = body;
      const existing = store.hasConversation(sessionId);
      if (kind === 'clarify' || (kind === 'simplify' && !existing)) {
        if (provider !== undefined || includeContext !== undefined || autoNotify !== undefined) throw new HubError(400, 'Reviewer options apply only to separate sessions');
        sendUserMessage(sessionId, { text: body.focus ?? '', workflow: { kind } });
        return getSession(sessionId);
      }
      requireIdleWorkflow(source, kind);
      if (kind === 'plan' && !existing) throw new HubError(409, 'Start a conversation before reviewing a plan');
      if (includeContext !== undefined && kind !== 'simplify') throw new HubError(400, 'Only project simplification has optional conversation context');
      const cutoff = store.lastSeq(sessionId);
      const context = includeContext === false ? '' : reviewContext(sessionId, cutoff, store.conversationBefore(sessionId, cutoff), attachments.pathOf);
      const current = settings();
      const role = current.reviewer;
      const reviewProvider = provider ?? role.provider;
      const child = this.createSession(reviewProvider, source.cwd, { ...roleOverrides(current, role, reviewProvider), parentId: sessionId });
      store.setSessionTitle(child.id, reviewTitles[kind]);
      autoWakes.delete(sessionId);
      const notify = autoNotify ?? kind !== 'simplify';
      workflows.set(child.id, { parentId: sessionId, autoNotify: notify });
      try {
        ensureProvider(getSession(child.id));
      } catch (error) {
        workflows.delete(child.id);
        removeSession(child.id);
        throw error;
      }
      emit(sessionId, { type: 'workflow.started', payload: { childSessionId: child.id, kind, provider: child.provider, autoNotify: notify } });
      try {
        sendMessage(child.id, reviewPrompt(body, context), [], { sessionId });
      } catch (error) {
        emit(child.id, { type: 'error', payload: { message: (error as Error).message } });
        setStatus(child.id, 'error');
        throw error;
      }
      return getSession(child.id);
    },

    /** 子会话这一轮（连同插入的追加指令）结束时，以一条消息回报给父会话；一次性 */
    notifyWhenDone(childId: string, parentId: string, instructions?: string) {
      watch(childId, parentId, { sinceSeq: store.lastSeq(childId), instructions });
    },

    /**
     * 改隶属关系（MCP move_session），parentId 为 null 即移到顶层。汇报对象跟着父级走：原父会话登记、还没触发的回调转给新父会话，移到顶层则丢弃；
     * 其他会话自己登记的回调不动
     */
    moveSession(sessionId: string, parentId: string | null): Session {
      const session = getSession(sessionId);
      if (parentId) {
        getSession(parentId);
        // 挂到自己或后代下面会成环：侧栏展开和连子树删除都会死循环
        for (let id: string | null = parentId; id; id = store.getSession(id)?.parentId ?? null) {
          if (id === sessionId) throw new HubError(400, 'Cannot move a session under itself or its own sub-session');
        }
      }
      if (session.parentId === parentId) return session;
      store.setSessionParent(sessionId, parentId);
      const parents = watchers.get(sessionId);
      const since = session.parentId ? parents?.get(session.parentId) : undefined;
      if (parents && since && !since.workflowReport) {
        parents.delete(session.parentId!);
        if (parentId) parents.set(parentId, { ...since, sinceSeq: Math.min(since.sinceSeq, parents.get(parentId)?.sinceSeq ?? since.sinceSeq) });
        if (!parents.size) watchers.delete(sessionId);
      }
      return getSession(sessionId);
    },

    /** 当前轮结束后压缩上下文；Codex 的 /compact 不接受压缩指示，不支持 */
    compactAfterTurn(sessionId: string, instructions: string, continueWith?: string) {
      if (isAcpProvider(getSession(sessionId).provider)) throw new HubError(400, 'Antigravity sessions support manual /compact only');
      if (getSession(sessionId).provider === 'codex') throw new HubError(400, 'Codex sessions do not support compaction instructions');
      pendingCompacts.set(sessionId, { instructions, continueWith });
    },

    /** 派生授权：之后 create_session 免审批，用于用户离开时让监督会话自主派活。来源是顶栏开关、派生审批卡上的"本会话允许"或定时任务预授权 */
    setSpawnGranted(sessionId: string, granted: boolean): Session {
      const session = getSession(sessionId);
      if (session.roomKind === 'lead' && session.roomId === globalRoomId && granted) throw new HubError(403, 'Only project Rooms can dispatch');
      if (session.roomKind === 'lead' && session.roomId !== globalRoomId && !granted) throw new HubError(409, 'Room lead requires dispatch permission');
      store.setSpawnGranted(sessionId, granted);
      return getSession(sessionId);
    },

    canSpawn(sessionId: string) {
      return store.canSpawn(sessionId);
    },

    async interrupt(sessionId: string) {
      const session = getSession(sessionId);
      const provider = live.get(sessionId);
      if (!provider || (session.status !== 'running' && session.status !== 'waiting_user')) throw new HubError(409, 'No turn is running');
      // 用户要的是"停下来"：Provider 连同还没被读到的插入消息一起丢弃
      await provider.interrupt();
      // 这一轮提交到 Inbox 的待决定事项随之作废：答案会唤醒一段用户已经叫停的工作。之前几轮留下的不动
      const turnStartedAt = store.latestEvent(sessionId, 'turn.started')?.createdAt ?? '';
      for (const p of store.pendingBySession(sessionId)) {
        if (p.kind === 'question' && p.filed && p.createdAt >= turnStartedAt) settle(p.id, null);
      }
      for (const w of store.listWakeups()) {
        if (w.sessionId === sessionId && w.createdAt >= turnStartedAt) store.deleteWakeup(w.id);
      }
    },

    /** MCP wake_later：到点由调度器把 note 作为消息发回本会话，Agent 不必挂着一轮等 */
    setWakeup(sessionId: string, at: Date, note: string): Wakeup {
      getSession(sessionId);
      if (at.getTime() <= Date.now()) throw new HubError(400, 'Wake-up time must be in the future');
      const wakeup: Wakeup = { id: randomUUID(), sessionId, at: at.toISOString(), note, createdAt: new Date().toISOString() };
      store.createWakeup(wakeup);
      return wakeup;
    },
    listWakeups: () => store.listWakeups(),
    cancelWakeup(id: string) {
      if (!store.deleteWakeup(id)) throw new HubError(404, 'Wake-up not found');
    },
    /** Hub 停机期间到点的也照发：唤醒是接着干活，晚到好过丢掉。先删再发，同一个最多发一次；发不出去（如项目正在做文件操作）记在会话里 */
    fireDueWakeups(now: Date) {
      for (const w of store.listWakeups()) {
        if (new Date(w.at) > now) break;
        if (!store.deleteWakeup(w.id)) continue;
        try {
          sendMessage(w.sessionId, `[MinDeck] Wake-up you scheduled at ${new Date(w.createdAt).toLocaleString('en-GB')}: ${w.note}`, [], 'agent');
        } catch (err) {
          emit(w.sessionId, { type: 'error', payload: { message: `Skipped a scheduled wake-up (${w.note}): ${(err as Error).message}` } });
        }
      }
    },

    /** MCP ask_user：不挂起调用方、不改会话状态，答案经 resolvePending 以用户消息送回并唤醒会话 */
    fileQuestion(sessionId: string, question: { question: string; details?: string; options: string[]; multiSelect: boolean }): PendingRequest {
      getSession(sessionId);
      const request: PendingRequest = {
        kind: 'question', toolUseId: randomUUID(), delivery: 'async', filed: true,
        ...(question.details ? { details: question.details } : {}),
        questions: [{ question: question.question, header: 'Decision', multiSelect: question.multiSelect, options: question.options.map((label) => ({ label, description: '' })) }],
        id: randomUUID(), sessionId, status: 'pending', createdAt: new Date().toISOString(), resolvedAt: null,
      };
      store.createPending(request);
      emit(sessionId, requestedEvent(request));
      pushQuestion(request);
      return request;
    },

    /** MCP request_secret：和 ask_user 一样提交即返回；用户填的值只存进 secrets 表，见 resolvePending */
    fileSecretRequest(sessionId: string, secret: { name: string; description: string; shared: boolean; withUsername?: boolean }): PendingRequest {
      getSession(sessionId);
      const request: PendingRequest = {
        kind: 'question', toolUseId: randomUUID(), delivery: 'async', filed: true,
        details: secret.description, secret: { name: secret.name, shared: secret.shared, ...(secret.withUsername ? { withUsername: true as const } : {}) },
        questions: [{ question: `Provide secret ${secret.name}`, header: 'Secret', multiSelect: false, options: [] }],
        id: randomUUID(), sessionId, status: 'pending', createdAt: new Date().toISOString(), resolvedAt: null,
      };
      store.createPending(request);
      emit(sessionId, requestedEvent(request));
      pushQuestion(request);
      return request;
    },

    fileReport(sessionId: string, report: { title: string; summary: string; body: string }): Report {
      const session = getSession(sessionId);
      const row: Report = { ...report, id: randomUUID(), sessionId, createdAt: new Date().toISOString(), readAt: null };
      store.createReport(row);
      sendNotice(session, 'report', `**${report.summary}**\n\n${report.body}\n\n_${session.title ?? 'New session'} · ${session.cwd.split('/').pop()}_`, row);
      return row;
    },

    listTodos: (done: boolean) => store.listTodos(done),
    createTodo(body: CreateTodoBody): Todo {
      if (body.sessionId) getSession(body.sessionId);
      const todo: Todo = { title: '', note: '', cwd: null, remindOn: null, ...todoFields({ title: body.title ?? '', note: body.note, cwd: body.cwd, remindOn: body.remindOn }), id: randomUUID(), sessionId: body.sessionId ?? null, createdAt: new Date().toISOString(), doneAt: null };
      store.createTodo(todo);
      return todo;
    },
    updateTodo(id: string, body: UpdateTodoBody): Todo {
      const todo = store.getTodo(id);
      if (!todo) throw new HubError(404, 'Todo not found');
      const next = { ...todo, ...todoFields(body) };
      if (body.done !== undefined) next.doneAt = body.done ? (todo.doneAt ?? new Date().toISOString()) : null;
      store.updateTodo(next);
      return next;
    },
    deleteTodo(id: string) {
      if (!store.deleteTodo(id)) throw new HubError(404, 'Todo not found');
    },
    inbox(done: boolean) {
      return done
        ? { requests: store.settledAsyncQuestions(50), reports: store.listReports(true, 50), todos: [] }
        : { requests: store.allPending(), reports: store.listReports(false, 200), todos: store.dueTodos(new Date().toLocaleDateString('sv')) };
    },

    markReportRead(id: string) {
      if (!store.getReport(id)) throw new HubError(404, 'Report not found');
      store.markReportRead(id);
    },

    /** 不答就关掉一个异步提问；同步的审批 / 提问卡着一轮，只能答或拒绝 */
    dismissPending(requestId: string) {
      const request = store.getPending(requestId);
      if (!request) throw new HubError(404, 'Request not found');
      if (request.kind !== 'question' || request.delivery !== 'async') throw new HubError(400, 'Only non-blocking questions can be dismissed');
      if (!settle(requestId, null)) throw new HubError(409, 'Already handled elsewhere');
      if (workflows.has(request.sessionId) && getSession(request.sessionId).status === 'idle' && !hasWorkflowQuestion(request.sessionId)) {
        finishWorkflow(request.sessionId, 'interrupted');
        notifyWatchers(request.sessionId, 'idle');
      }
    },

    resolvePending(requestId: string, resolution: Resolution): number {
      const request = store.getPending(requestId);
      if (!request) throw new HubError(404, 'Request not found');
      if (resolution.kind !== request.kind) throw new HubError(400, `Request kind is ${request.kind}, got ${resolution.kind}`);
      if (request.kind === 'question' && request.delivery === 'async' && !request.secret) requireAvailable(getSession(request.sessionId).provider);
      if (request.kind === 'question' && request.secret && resolution.kind === 'question') {
        // 值只进 secrets 表：resolution、user_input.resolved 事件和发回的消息里都不带
        const value = resolution.response ?? '';
        if (!value) throw new HubError(400, 'Secret value is empty');
        // 账号不算机密，卡片经 answers.username 提交
        const username = request.secret.withUsername ? resolution.answers.username?.[0]?.trim() || null : null;
        if (request.secret.withUsername && !username) throw new HubError(400, 'Username is empty');
        const session = getSession(request.sessionId);
        const workspace = request.secret.shared ? null : store.getWorkspaceByPath(session.cwd);
        if (workspace === undefined) throw new HubError(400, `${session.cwd} is no longer a MinDeck project; save it as Shared from Settings instead`);
        if (!settle(requestId, { kind: 'question', answers: {} })) throw new HubError(409, 'Already handled elsewhere');
        store.saveSecret(workspace?.id ?? null, request.secret.name, username, request.details ?? '', value);
        wake(getSession(session.id), `[MinDeck] The user saved secret ${request.secret.name}${username ? ` (password for username ${username})` : ''}, ${request.secret.shared ? 'shared' : 'private to this project'}. See list_secrets for how to use it.`);
        return store.lastSeq(request.sessionId);
      }
      if (!settle(requestId, resolution)) throw new HubError(409, 'Already handled elsewhere');
      if (request.kind === 'question' && request.delivery === 'async' && resolution.kind === 'question') {
        const text = request.questions.map((q) => `${q.question}：${resolution.answers[q.question]?.join('、') || resolution.response || ''}`).join('\n');
        wake(getSession(request.sessionId), text);
      }
      return store.lastSeq(request.sessionId);
    },

    pendingRequests: store.pendingBySession,
    /** 不经 Provider、由 Hub 自己在该会话上弹的审批（MCP 派生会话） */
    createPending,

    subscribe(sessionId: string, listener: (m: LiveMessage) => void, onDeleted: () => void): () => void {
      let set = listeners.get(sessionId);
      if (!set) listeners.set(sessionId, (set = new Set()));
      set.add(listener);
      let deleted = deletedListeners.get(sessionId);
      if (!deleted) deletedListeners.set(sessionId, (deleted = new Set()));
      deleted.add(onDeleted);
      return () => {
        set.delete(listener);
        deleted.delete(onDeleted);
      };
    },

    eventsAfter: store.eventsAfter,
    lastSeq: store.lastSeq,

    close() {
      closing = true;
      for (const p of live.values()) p.close();
      live.clear();
      shutdownCodex();
    },
  };
}
