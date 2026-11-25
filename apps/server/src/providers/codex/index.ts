import { randomUUID } from 'node:crypto';
import { isCompactCommand, skillToken, type ApprovalDecision, type ProviderOutput, type QuestionSpec, type Resolution } from '@mindeck/shared';
import type { ProviderSession, StartOptions } from '../types';
import { roomMcpTools } from '../room-tools';
import { RpcError, spawnAppServer, type AppServerRpc } from './rpc';
import { createNormalizer, stripShellWrapper } from './normalize';
import type { ServerNotification, ServerRequest } from './schema';
import type { ConfigReadResponse, SkillsListResponse, ThreadForkResponse, ThreadStartParams, ThreadStartResponse, TurnStartResponse, UserInput } from './schema/v2';

// 一个 Hub 进程只维持一个 app-server（方案 §5.1），多个 thread 共用；通知与服务端请求按 threadId 分发到各会话。

type ThreadHandler = {
  onNotification(n: ServerNotification): void;
  onRequest(r: ServerRequest): Promise<unknown>;
  onExit(error?: unknown): void;
};

let shared: { rpc: AppServerRpc; ready: Promise<void>; threads: Map<string, ThreadHandler> } | null = null;

function appServer() {
  if (shared) return shared;
  const threads = new Map<string, ThreadHandler>();
  const threadIdOf = (params: unknown) => (params as { threadId?: string } | undefined)?.threadId;
  const rpc = spawnAppServer({
    onNotification(n) {
      // 额度是账号级通知，没有 threadId：广播给所有会话，各自的 normalizer 去重
      if (n.method === 'account/rateLimits/updated') {
        for (const t of threads.values()) t.onNotification(n);
        return;
      }
      const t = threads.get(threadIdOf(n.params) ?? '');
      t?.onNotification(n);
    },
    async onRequest(r) {
      const t = threads.get(threadIdOf(r.params) ?? '');
      if (!t) throw new RpcError(-32001, 'Thread does not belong to any MinDeck session');
      return t.onRequest(r);
    },
    onExit(error) {
      shared = null;
      for (const t of threads.values()) t.onExit(error);
      threads.clear();
    },
  });
  const ready = rpc
    .request('initialize', { clientInfo: { name: 'mindeck', title: 'MinDeck', version: '0.0.0' }, capabilities: { experimentalApi: true, requestAttestation: false } })
    .then(() => rpc.notify('initialized', {}));
  shared = { rpc, ready, threads };
  return shared;
}

/** cwd 下已启用的 skill，供 $ 补全和发送时解析；同名的（不同目录各有一份）只留第一条，$name 本来也只能指一个 */
export async function listCodexSkills(cwd: string) {
  const { rpc, ready } = appServer();
  await ready;
  const res = (await rpc.request('skills/list', { cwds: [cwd] })) as SkillsListResponse;
  const skills = res.data.flatMap((e) => e.skills).filter((s) => s.enabled);
  return skills.filter((s, i) => skills.findIndex((t) => t.name === s.name) === i);
}

/** Hub 关闭时结束共享的 app-server；没启动过就什么都不做 */
export function shutdownCodex() {
  shared?.rpc.kill();
}

export function codexPolicy(permission: StartOptions['permissionMode'], scout: boolean) {
  if (scout) return { approvalPolicy: 'never', sandbox: 'read-only', approvalsReviewer: 'user' } as const;
  return permission === 'bypass'
    ? { approvalPolicy: 'never', sandbox: 'danger-full-access', approvalsReviewer: 'user' } as const
    : { approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'user' } as const;
}

export function verifyCodexPolicy(policy: ReturnType<typeof codexPolicy>, res: Pick<ThreadStartResponse, 'approvalPolicy' | 'sandbox' | 'approvalsReviewer'>) {
  const expected = { 'read-only': 'readOnly', 'workspace-write': 'workspaceWrite', 'danger-full-access': 'dangerFullAccess' }[policy.sandbox];
  if (res.approvalPolicy !== policy.approvalPolicy || res.sandbox.type !== expected || (policy.sandbox === 'read-only' && res.approvalsReviewer !== 'user')) {
    throw new Error(`Codex did not accept the Hub approval policy (approvalPolicy=${JSON.stringify(res.approvalPolicy)}, sandbox=${res.sandbox.type}); refusing to start`);
  }
}

function noLocalTools(servers: string[]) {
  const overrides: Record<string, boolean | string | number> = {
    web_search: 'disabled', project_doc_max_bytes: 0, 'features.skip_host_skill_discovery': true,
  };
  for (const feature of ['shell_tool', 'unified_exec', 'apply_patch_freeform', 'apps', 'plugins', 'remote_plugin', 'tool_suggest', 'multi_agent', 'hooks', 'memories', 'goals', 'browser_use', 'computer_use', 'image_generation', 'view_image', 'skill_search', 'skill_mcp_dependency_install', 'shell_snapshot', 'workspace_dependencies', 'default_mode_request_user_input', 'code_mode', 'code_mode_host']) overrides[`features.${feature}`] = false;
  for (const name of servers) overrides[`mcp_servers.${name}.enabled`] = false;
  return overrides;
}

export function codexToolConfig(kind: StartOptions['roomKind'], mcp: StartOptions['mindeckMcp'], servers: string[]) {
  const config: NonNullable<ThreadStartParams['config']> = {};
  const tools = roomMcpTools(kind);
  if (tools) {
    if (kind === 'scout') {
      for (const name of servers) config[`mcp_servers.${name}.enabled`] = false;
      for (const feature of ['apps', 'plugins', 'remote_plugin', 'hooks', 'multi_agent', 'browser_use', 'computer_use', 'code_mode', 'code_mode_host', 'skill_mcp_dependency_install']) config[`features.${feature}`] = false;
    } else Object.assign(config, noLocalTools(servers));
  }
  delete config['mcp_servers.mindeck.enabled'];
  config['mcp_servers.mindeck'] = {
    ...(tools && { enabled: true, enabled_tools: [...tools] }), url: mcp.url, http_headers: mcp.headers, tool_timeout_sec: mcp.timeoutSec,
    tools: Object.fromEntries(mcp.autoApprove.filter((t) => !tools || tools.includes(t)).map((t) => [t, { approval_mode: 'approve' }])),
  };
  return config;
}

export function restrictedCodexRequest(method: ServerRequest['method']) {
  if (method === 'item/fileChange/requestApproval' || method === 'item/commandExecution/requestApproval') return { decision: 'decline' };
  if (method === 'item/permissions/requestApproval') return { permissions: {}, scope: 'turn' };
  throw new RpcError(-32601, `Restricted Room session does not support ${method}`);
}

export function startCodexSession({ cwd, roomKind, resume, developerInstructions, model, effort, permissionMode, mindeckMcp, onEvent, onPending, onExit }: StartOptions): ProviderSession {
  const { rpc, ready, threads } = appServer();
  const { normalize } = createNormalizer();
  const restricted = !!roomMcpTools(roomKind);
  let threadId: string | null = null;
  let turnId: string | null = null;
  let lastCompletedTurnId: string | null = null;
  // send 按序执行：前一条的 turn/start 回包之前 turnId 还没有，后一条得等它才知道该 steer 还是新开一轮
  let sending: Promise<void> = Promise.resolve();
  let inFlight = 0;
  // 有 send 在路上时一轮结束了：它 steer 失败会紧接着开新一轮，所以这个结束先压着，send 全部落定且没开新轮才报给 Hub
  let deferredEnd: { turnId: string; event: ProviderOutput } | null = null;
  // interrupt 时递增：还没送出去的消息随中断一并作废
  let epoch = 0;
  // 轮次还没开起来就被中断（如 resume 中）：消息被作废后不会再有 turn/completed，由 send 落定时补报
  let interruptedBeforeStart = false;
  // 每轮一个 controller：interrupt 时触发，让 Hub 作废本轮还在等的审批
  let abort = new AbortController();
  // 异步问题可以在一轮结束后回答，只在中断 / 关闭会话时作废。
  let asyncQuestions = new AbortController();

  const handler: ThreadHandler = {
    onNotification(n) {
      // thread/compact/start 的回包不带 turn，只能从通知拿 id，否则压缩中无法 interrupt
      if (n.method === 'turn/started' && n.params.turn.id !== lastCompletedTurnId) turnId = n.params.turn.id;
      if (n.method === 'turn/completed') {
        turnId = null;
        lastCompletedTurnId = n.params.turn.id;
      }
      for (const e of normalize(n)) {
        if (inFlight && n.method === 'turn/completed' && (e.type === 'turn.completed' || e.type === 'turn.failed')) deferredEnd = { turnId: n.params.turn.id, event: e };
        else onEvent(e);
      }
      if (n.method === 'item/completed') {
        const item = n.params.item;
        if (!restricted && item.type === 'agentMessage' && item.delivery === 'async' && item.questions?.length) {
          void onPending({
            kind: 'question', toolUseId: item.id, delivery: 'async',
            questions: item.questions.map((q) => ({ question: q.title, header: '', multiSelect: false, options: (q.options ?? []).map((label) => ({ label, description: '' })) })),
          }, asyncQuestions.signal);
        }
      }
    },
    async onRequest(r) {
      if (restricted && !(roomKind === 'lead' && r.method === 'mcpServer/elicitation/request' && r.params.serverName === 'mindeck')) {
        return restrictedCodexRequest(r.method);
      }
      switch (r.method) {
        case 'item/commandExecution/requestApproval': {
          // availableDecisions 是实际回包里有、schema 未声明的字段：只有它给了 acceptForSession 才提供"本会话允许"
          const p = r.params as typeof r.params & { availableDecisions?: unknown[] };
          const forSession = p.availableDecisions?.includes('acceptForSession') ?? false;
          const command = stripShellWrapper(p.command ?? '');
          const res = await onPending(
            { kind: 'approval', toolName: 'shell', toolUseId: p.itemId, input: { command, cwd: p.cwd }, description: p.reason ?? undefined, sessionAllowPatterns: forSession ? [command] : [], suggestions: [] },
            abort.signal,
          );
          return { decision: res === null ? 'cancel' : commandDecision(res, forSession) };
        }
        case 'item/fileChange/requestApproval': {
          const p = r.params;
          const res = await onPending(
            { kind: 'approval', toolName: 'apply_patch', toolUseId: p.itemId, input: { grantRoot: p.grantRoot ?? null }, description: p.reason ?? undefined, sessionAllowPatterns: ['apply_patch'], suggestions: [] },
            abort.signal,
          );
          return { decision: res === null ? 'cancel' : commandDecision(res, true) };
        }
        case 'item/tool/requestUserInput': {
          // Codex 按问题 id 收答案，Hub 的 QuestionAnswers 按问题文本；这里做双向映射。Codex 的问题都是单选，"其它"自由文本走 response
          const questions: QuestionSpec[] = r.params.questions.map((q) => ({ question: q.question, header: q.header, multiSelect: false, options: q.options ?? [] }));
          const res = await onPending({ kind: 'question', toolUseId: r.params.itemId, questions }, abort.signal);
          if (res?.kind !== 'question') throw new RpcError(-32000, 'The user did not answer');
          const answers = Object.fromEntries(
            r.params.questions.map((q) => [q.id, { answers: res.answers[q.question]?.length ? res.answers[q.question] : res.response ? [res.response] : [] }]),
          );
          return { answers };
        }
        case 'mcpServer/elicitation/request': {
          // approval 模式下 MCP 工具调用的审批以 elicitation 到达（P0 §16.3），靠 _meta.codex_approval_kind 区分；真正向用户要表单数据的 elicitation 仍不支持
          const p = r.params;
          const meta = p._meta as { codex_approval_kind?: string; tool_params?: unknown } | null;
          if (meta?.codex_approval_kind !== 'mcp_tool_call') throw new RpcError(-32601, 'MinDeck does not support MCP elicitation');
          const res = await onPending(
            { kind: 'approval', toolName: `mcp:${p.serverName}`, toolUseId: randomUUID(), input: meta.tool_params ?? {}, description: p.message, sessionAllowPatterns: [], suggestions: [] },
            abort.signal,
          );
          if (res === null) return { action: 'cancel', content: null, _meta: null };
          return res.kind === 'approval' && res.decision !== 'deny' ? { action: 'accept', content: {}, _meta: null } : { action: 'decline', content: null, _meta: null };
        }
        default:
          // 其余服务端请求（MCP elicitation、动态工具等）一律按不支持回复，Codex 会把该调用当失败继续
          throw new RpcError(-32601, `MinDeck does not support ${r.method}`);
      }
    },
    onExit(error) {
      asyncQuestions.abort();
      onExit(error);
    },
  };

  // 本机 ~/.codex/config.toml 是 approval_policy=never + danger-full-access（AGENTS.md 规则 10）：thread 级显式覆盖，并校验回包。
  // bypass 是会话级选了"完全跳过审批"时才用，等价本机那份危险配置，风险自负（MinDeck 设置里配的）
  const policy = codexPolicy(permissionMode, roomKind === 'scout');
  const opened = ready.then(async () => {
    const host = restricted ? await rpc.request('config/read', { cwd }) as ConfigReadResponse : undefined;
    const config = codexToolConfig(roomKind, mindeckMcp, Object.keys(host?.config.mcp_servers ?? {}));
    const params = { cwd, model, developerInstructions, ...policy, config };
    const res = (resume ? await rpc.request('thread/resume', { threadId: resume, ...params }) : await rpc.request('thread/start', params)) as ThreadStartResponse;
    verifyCodexPolicy(policy, res);
    if (model !== undefined && res.model !== model) {
      throw new Error(`Codex did not accept the selected model (requested=${model}, actual=${res.model}); refusing to start`);
    }
    threadId = res.thread.id;
    threads.set(threadId, handler);
    onEvent({ type: resume ? 'session.resumed' : 'session.started', payload: { providerSessionId: threadId, model: res.model } });
  });
  opened.catch((err) => onExit(err));

  return {
    send({ text, images }) {
      // 图片已在本机磁盘，直接走 localImage（方案 §5.3）
      const input: UserInput[] = [
        ...(text ? [{ type: 'text' as const, text, text_elements: [] }] : []),
        ...images.map((img) => ({ type: 'localImage' as const, path: img.path })),
      ];
      const sentAt = epoch;
      inFlight++;
      sending = sending
        .then(() => opened)
        .then(
          async () => {
            // Hub 已保证压缩只在空闲时发出，自成一轮，走和普通轮次一样的 turn/started → turn/completed
            if (isCompactCommand(text)) {
              if (epoch !== sentAt) return;
              abort = new AbortController();
              await rpc.request('thread/compact/start', { threadId: threadId! });
              return;
            }
            // $skill 只认消息开头；文本保留 $name，steer 时模型靠它才会照 skill 执行（只带 skill 项会被忽略）
            const skill = !restricted && skillToken(text);
            const found = skill && (await listCodexSkills(cwd)).find((s) => s.name === skill);
            if (found) input.push({ type: 'skill', name: found.name, path: found.path });
            if (epoch !== sentAt) return;
            if (turnId) {
              try {
                await rpc.request('turn/steer', { threadId: threadId!, expectedTurnId: turnId, input });
                return;
              } catch (err) {
                // 这一轮恰好结束或不可插入（review / compact）：改为新开一轮
                if (!(err instanceof RpcError)) throw err;
              }
            }
            if (epoch !== sentAt) return;
            // 上一轮已结束、结束被压着：新开的这一轮接着处理追加的消息，前一段回复到此答完
            if (deferredEnd) onEvent({ type: 'reply.completed', payload: {} });
            abort = new AbortController();
            // model / effort 是"本轮及之后"的覆盖，每轮都带上保证 resume 后也一致
            const res = (await rpc.request('turn/start', {
              threadId: threadId!, input, model, effort,
              ...(roomKind === 'scout' && { sandboxPolicy: { type: 'readOnly', networkAccess: true } }),
            })) as TurnStartResponse;
            // 新一轮已开：之前压着的旧轮结束作废；极快的轮可能在回包前就已结束
            if (deferredEnd?.turnId !== res.turn.id) deferredEnd = null;
            turnId = res.turn.id === lastCompletedTurnId ? null : res.turn.id;
            // turn/start 已发出后才中断：轮次照样会开，开了立刻停，结束由它自己的 turn/completed 报
            // 这期间轮次可能已自然结束，interrupt 被拒不算开轮失败
            if (epoch !== sentAt && turnId) await rpc.request('turn/interrupt', { threadId: threadId!, turnId }).catch((err) => { if (!(err instanceof RpcError)) throw err; });
          },
          () => {}, // thread 没开起来已经走了 onExit，不再重复报
        )
        .catch((err: Error) => {
          deferredEnd = null;
          interruptedBeforeStart = false;
          onEvent({ type: 'turn.failed', payload: { message: `Codex refused to start the turn: ${err.message}` } });
        })
        .finally(() => {
          if (--inFlight) return;
          const stopped = interruptedBeforeStart && !turnId;
          interruptedBeforeStart = false;
          if (deferredEnd) onEvent(deferredEnd.event);
          else if (stopped) onEvent({ type: 'turn.completed', payload: { reason: 'interrupted', durationMs: 0, costUsd: 0 } });
          deferredEnd = null;
        });
    },
    async interrupt() {
      epoch++;
      if (!threadId || !turnId) {
        if (inFlight) interruptedBeforeStart = true;
        return;
      }
      abort.abort();
      asyncQuestions.abort();
      asyncQuestions = new AbortController();
      await rpc.request('turn/interrupt', { threadId, turnId });
    },
    close() {
      asyncQuestions.abort();
      if (threadId) {
        threads.delete(threadId);
        if (restricted) void rpc.request('thread/unsubscribe', { threadId }).catch(() => {});
      }
    },
  };
}

function commandDecision(res: Resolution, forSession: boolean): 'accept' | 'acceptForSession' | 'decline' {
  const d: ApprovalDecision = res.kind === 'approval' ? res.decision : 'deny';
  if (d === 'deny') return 'decline';
  return d === 'allow_session' && forSession ? 'acceptForSession' : 'accept';
}

/** 从 anchor 这一轮（含）之后截断，分叉出新 thread。权限由之后的 thread/resume 按会话设置：
 * 分叉出的 thread 仍加载在 app-server 里时 resume 会忽略传入的 approvalPolicy / sandbox（P0 验证），所以先 unsubscribe 卸载 */
export async function forkCodexThread(threadId: string, anchor: string, cwd: string): Promise<string> {
  const { rpc, ready } = appServer();
  await ready;
  const res = (await rpc.request('thread/fork', { threadId, lastTurnId: anchor, cwd, excludeTurns: true })) as ThreadForkResponse;
  await rpc.request('thread/unsubscribe', { threadId: res.thread.id });
  return res.thread.id;
}

// 标题请求共用 app-server，但用临时 thread 与空目录隔离项目上下文。
export async function generateCodexTitle(cwd: string, model: string, prompt: string, instructions: string, signal: AbortSignal): Promise<string> {
  const { rpc, ready, threads } = appServer();
  await ready;
  signal.throwIfAborted();
  const { config } = await rpc.request('config/read', { cwd }) as ConfigReadResponse;
  const overrides = noLocalTools(Object.keys(config.mcp_servers ?? {}));
  signal.throwIfAborted();
  const res = await rpc.request('thread/start', {
    cwd, model, ephemeral: true, approvalPolicy: 'never', sandbox: 'read-only', approvalsReviewer: 'user',
    baseInstructions: instructions, developerInstructions: instructions, config: overrides,
  }) as ThreadStartResponse;
  const threadId = res.thread.id;
  try {
    signal.throwIfAborted();
    if (res.approvalPolicy !== 'never' || res.sandbox.type !== 'readOnly' || res.approvalsReviewer !== 'user') throw new Error('Title thread policy mismatch');
    return await new Promise<string>((resolve, reject) => {
      let answer = '';
      const abort = () => finish(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      const finish = (error?: unknown) => {
        signal.removeEventListener('abort', abort);
        if (error) reject(error);
        else resolve(answer);
      };
      threads.set(threadId, {
        onNotification(n) {
          if (n.method === 'item/completed' && n.params.item.type === 'agentMessage') answer = n.params.item.text;
          if (n.method === 'turn/completed') finish(n.params.turn.status === 'completed' ? undefined : new Error('Title turn failed'));
        },
        async onRequest() { throw new RpcError(-32601, 'Tools are disabled for title generation'); },
        onExit(error) { finish(error ?? new Error('Codex exited during title generation')); },
      });
      rpc.request('turn/start', { threadId, model, input: [{ type: 'text', text: prompt, text_elements: [] }] }).catch(finish);
    });
  } finally {
    threads.delete(threadId);
    await rpc.request('thread/unsubscribe', { threadId });
  }
}
