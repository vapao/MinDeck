// Domain 类型与 REST / WS 契约。只定义当前切片用到的部分（方案 §7.2、§14）。

export const providerIds = ['claude', 'codex', 'deepseek', 'gemini', 'agy-claude'] as const;
export type ProviderId = typeof providerIds[number];

export type AcpProvider = 'gemini' | 'agy-claude';
export const isAcpProvider = (p: ProviderId): p is AcpProvider => p === 'gemini' || p === 'agy-claude';
export const acpDefaults = {
  gemini: { model: 'gemini-4-neon', effort: 'high' },
  'agy-claude': { model: 'claude-opus-5-5', effort: 'medium' },
} as const;

export type SessionStatus = 'idle' | 'running' | 'waiting_user' | 'error';

export type Session = {
  id: string;
  provider: ProviderId;
  cwd: string;
  /** Provider 原生会话 ID（Claude session_id / Codex threadId），首轮 init 后才有 */
  providerSessionId: string | null;
  status: SessionStatus;
  /** 会话标题；缺省时取首条用户消息首行前 80 字符，空会话为 null */
  title: string | null;
  /** 创建时指定的模型 / 思考等级（来自设置或新建页覆盖）；null 交给 Provider 默认。实际生效的模型看 session.started */
  model: string | null;
  effort: string | null;
  /** 创建时定下，会话生命周期内不变（同 model / effort）：审批走 Hub 审批卡，还是完全跳过审批 */
  permissionMode: PermissionMode;
  /** 归档只是从侧栏隐藏，事件流与 Provider 原生记录都还在；再给它发消息会自动取消归档 */
  archivedAt: string | null;
  /** 通过 MCP create_session 派生它的会话；用户手动新建为 null。创建后不变，父会话删掉后可能指向不存在的会话 */
  parentId: string | null;
  /** 由哪个定时任务执行时创建。分叉出来的会话不带 */
  scheduleId?: string | null;
  /** 定时任务会话最近一轮的事件结果。没有结束证据时不能沿用上一轮成功 */
  runOutcome?: TurnEndReason | 'failed' | 'unknown';
  topicId?: string | null;
  roomKind?: RoomKind | null;
  roomId?: string | null;
  roomStartedSeq?: number | null;
  /** 从哪个会话分叉出来：seq 是分叉点（保留到源会话的这一条为止，新会话里同号）。原地回退、第一轮前分叉不记；源会话删掉后可能指向不存在的会话 */
  forkedFrom?: { id: string; seq: number } | null;
  /** 该会话调 create_session 免审批：可在顶栏事先打开，也可在派生审批卡上选"本会话允许"。只有 Hub 返回的会话带 */
  spawnGranted?: boolean;
  createdAt: string;
  updatedAt: string;
  /** Agent 自己起的后台任务（如后台 Bash）还剩几个，不含常驻监听；不落库，随 Provider 进程消失，只有 Hub 返回的会话带 */
  backgroundTasks?: number;
};

// ---- 工作区与设置 ----

/** 可作为会话 cwd 的目录，由用户在 UI 里从家目录内浏览添加；alias 只用于展示 */
export type Workspace = { id: string; path: string; alias: string; createdAt: string };

/** 下拉选项：value 是实际传给 Provider 的值，label 是展示文案 */
export type SelectOption = { value: string; label: string };

/**
 * 权限模式：'approval' 走 Hub 的审批卡（默认，安全）；'bypass' 让 Provider 不经审批直接执行
 * （Claude：permissionMode 'bypassPermissions'；Codex：approvalPolicy 'never' + sandbox 'danger-full-access'）。
 * 风险自负：一旦某会话是 bypass，任何能连上这台 Hub 的设备发消息都能让它不经审批跑任意命令。
 */
export type PermissionMode = 'approval' | 'bypass';
export const permissionModeOptions: readonly SelectOption[] = [
  { value: 'approval', label: 'Ask for approval' },
  { value: 'bypass', label: 'Bypass approval' },
];

/** 应用级默认值：新建会话时未覆盖就用它；model / effort 空字符串 = 交给 Provider 默认 */
export type ProviderDefaults = { enabled?: boolean; model: string; effort: string; permissionMode: PermissionMode };
export const ttsModels = ['speech-2.8-turbo', 'speech-2.8-hd', 'speech-2.6-turbo', 'speech-02-turbo'] as const;
export type TtsMode = 'summary' | 'full';
export type TtsPreferences = { mode: TtsMode; provider: 'minimax'; region: 'cn' | 'global'; model: typeof ttsModels[number]; voiceId: string };
export const defaultTts: TtsPreferences = {
  mode: 'summary', provider: 'minimax', region: 'cn', model: 'speech-2.8-turbo', voiceId: 'Chinese (Mandarin)_Warm_Bestie',
};
export type TtsReference = { source: 'session'; sessionId: string; eventSeq: number } | { source: 'room'; roomId: string; topicId: string; entrySeq: number };
export type TtsRequest = TtsReference & { mode?: TtsMode };
export type TtsResponse = { id: string; mode: TtsMode; canSummarize: boolean; summarized: boolean; fallback: boolean };
export type RoleConfig = { provider: ProviderId; model?: string; effort?: string };
export const defaultRoomWorker: RoleConfig = { provider: 'codex' };
export type Settings = {
  tts: TtsPreferences & { apiKeyConfigured: boolean };
  'agy-claude': ProviderDefaults;
  gemini: ProviderDefaults;
  claude: ProviderDefaults;
  codex: ProviderDefaults;
  sessionInstructions: string;
  roomInstructions: string;
  reviewer: RoleConfig & { autoReview?: boolean };
  room: { defaultLead: RoomProvider; leadModel?: string; leadEffort?: string; worker?: RoleConfig };
  deepseek: ProviderDefaults & { baseUrl: string; apiKeyConfigured: boolean };
};

export function roomLeadRole(room: Settings['room']): RoleConfig {
  return { provider: room.defaultLead, model: room.leadModel, effort: room.leadEffort };
}

export function roleOverrides(settings: Settings, role: RoleConfig, provider: ProviderId) {
  if (role.provider !== provider) return {};
  const { model, effort } = role;
  // 角色选用了更小的模型时，Provider 的默认 effort 可能不适用（例如 Luna + Ultra）。
  const inherited = settings[provider].effort;
  const incompatible = model && inherited && !getEffortOptions(provider, model).some((o) => o.value === inherited);
  return { model, effort: effort ?? (incompatible ? '' : undefined) };
}

export function getProviderUnavailableReason(settings: Settings, provider: ProviderId): string | undefined {
  if (settings[provider].enabled === false) return `${provider} is disabled in Settings`;
  if (provider === 'deepseek' && !settings.deepseek.apiKeyConfigured) return 'Configure the DeepSeek API key in Settings';
}

export function availableProviders(settings?: Settings): ProviderId[] {
  return settings ? providerIds.filter((p) => !getProviderUnavailableReason(settings, p)) : [];
}

/** 各 Provider 支持的模型，手工维护的硬编码列表，不做动态拉取；出新模型时手动改这里 */
export const modelOptions: Record<ProviderId, readonly SelectOption[]> = {
  'agy-claude': [
    { value: 'claude-opus-5-5', label: 'Opus 5.5' },
    { value: 'claude-sonnet-5-5', label: 'Sonnet 5.5' },
  ],
  gemini: [
    { value: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash' },
    { value: 'gemini-4-neon', label: 'Gemini 4 Neon' },
    { value: 'gemini-4-carbon', label: 'Gemini 4 Carbon' },
    { value: 'gemini-4-argon', label: 'Gemini 4 Argon' },
    { value: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen' },
  ],
  deepseek: [
    { value: 'deepseek-flash', label: 'DeepSeek Flash' },
    { value: 'deepseek-v4-pro', label: 'DeepSeek Pro' },
  ],
  // 用具体 ID 而非 SDK 别名：别名指向随 SDK 升级静默变化，界面上分不清实际跑的是哪一代
  claude: [
    { value: 'claude-fable-5-1', label: 'Fable 5.1' },
    { value: 'claude-opus-5-5', label: 'Opus 5.5' },
    { value: 'claude-sonnet-5-5', label: 'Sonnet 5.5' },
    { value: 'claude-haiku-4-5', label: 'Haiku 4.5' },
  ],
  codex: [
    { value: 'gpt-6.3-astra', label: 'GPT-6.3 Astra' },
    { value: 'gpt-6.2-astra', label: 'GPT-6.2 Astra' },
    { value: 'gpt-6.2-sol', label: 'GPT-6.2 Sol' },
    { value: 'gpt-6-luna', label: 'GPT-6 Luna' },
  ],
};

/** 各 Provider 接受的思考等级（Claude：SDK EffortLevel；Codex：model_reasoning_effort），同样手工维护 */
const acpEfforts = [
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
];
export const effortOptions: Record<ProviderId, readonly SelectOption[]> = {
  gemini: acpEfforts,
  'agy-claude': acpEfforts,
  deepseek: [],
  claude: [
    { value: 'low', label: 'Low' },
    { value: 'medium', label: 'Medium' },
    { value: 'high', label: 'High' },
    { value: 'xhigh', label: 'Xhigh' },
    { value: 'max', label: 'Max' },
  ],
  codex: [
    { value: 'low', label: 'Low' },
    { value: 'medium', label: 'Medium' },
    { value: 'high', label: 'High' },
    { value: 'xhigh', label: 'Xhigh' },
    { value: 'max', label: 'Max' },
    { value: 'ultra', label: 'Ultra' },
    { value: 'persistent', label: 'Persistent' },
  ],
};

// 按本机 Codex 模型目录维护；ultra 是 Codex 级能力，不能用底层 Responses API 枚举代替。
const codexModelEfforts: Record<string, readonly string[]> = {
  'gpt-6.3-astra': ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
  'gpt-6.2-astra': ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  'gpt-6.2-sol': ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  // 仅保留历史会话的 effort 识别，新建入口不再提供这些旧模型。
  'gpt-6-astra': ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  'gpt-6.1-sol': ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  'gpt-6-sol': ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  'gpt-6-luna': ['low', 'medium', 'high', 'xhigh', 'max'],
};

export function getEffortOptions(provider: ProviderId, model: string | null): readonly SelectOption[] {
  if (provider !== 'codex') return effortOptions[provider];
  // 未指定模型时仅提供各模型共有的等级，避免继承到不支持 ultra 的默认模型。
  const supported = codexModelEfforts[model ?? ''];
  return effortOptions.codex.filter(({ value }) => supported
    ? supported.includes(value)
    : Object.values(codexModelEfforts).every((efforts) => efforts.includes(value)));
}

/** 账号级额度（Claude：§16.1 第 4 条；Codex：account/rateLimits/updated），按 rateLimitType 各存一份最新值 */
export type UsageInfo = {
  provider: ProviderId;
  /** Claude: five_hour / seven_day …；Codex: primary / secondary */
  rateLimitType: string;
  /** 0–1 */
  utilization: number;
  /** Unix 秒；未知时为 null */
  resetsAt: number | null;
  /** 窗口长度；Provider 没给时为 null，UI 按 rateLimitType 兜底标注 */
  windowMinutes: number | null;
};

// ---- 附件（方案 §9）----

/** 聊天附件元数据。字节由服务端私有目录保存，客户端只拿 id，通过 GET /api/attachments/:id 取回 */
export type Attachment = {
  id: string;
  sessionId: string;
  /** 上传时的原始文件名，仅用于展示 */
  name: string;
  mimeType: string;
  size: number;
  createdAt: string;
};

export type ImageMimeType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';

export const baseMimeType = (mime = '') => mime.split(';', 1)[0]?.trim().toLowerCase() || 'application/octet-stream';

export const isImageMime = (mime: string): mime is ImageMimeType =>
  mime === 'image/png' || mime === 'image/jpeg' || mime === 'image/webp' || mime === 'image/gif';

export const maxAttachmentBytes = 50 * 1024 * 1024;
export const maxAttachmentsPerMessage = 5;

export function formatAttachmentSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KiB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
}


// ---- 待处理请求（方案 §10.1）----

export type QuestionSpec = {
  question: string;
  header: string;
  multiSelect: boolean;
  options: { label: string; description: string }[];
};

/** 请求内容本身，由 Provider 产出；Hub 落库时补上 id / 状态 / 时间 */
export type PendingRequestBody =
  | {
      kind: 'approval';
      toolName: string;
      toolUseId: string;
      input: unknown;
      /** Provider 给的完整提示句 / 说明 / 触发原因，有就展示 */
      title?: string;
      description?: string;
      decisionReason?: string;
      /** 持续授权按钮的范围说明；为空则不提供该按钮 */
      sessionAllowPatterns: string[];
      /** Room 文档按话题授权，其余审批沿用会话范围 */
      allowScope?: 'topic';
      /** Provider 建议的规则原文，resolve 时原样交还 Provider，UI 不解释 */
      suggestions: unknown[];
    }
  | {
      kind: 'question';
      toolUseId: string;
      questions: QuestionSpec[];
      /** 异步提问的答案通过用户消息送回 Provider */
      delivery?: 'async';
      /** Agent 经 MCP ask_user 提交到 Inbox 的待决定事项（一定是 async）：Hub 重启不作废，提交它的那一轮被中断时作废 */
      filed?: true;
      /** filed 事项的背景说明，Markdown */
      details?: string;
      /** MCP request_secret：卡片改为密码输入，值经 response 提交，Hub 存进 secrets 表后丢弃，不进 resolution / 事件 / 发回的消息 */
      secret?: { name: string; shared: boolean; withUsername?: true };
    };

export type PendingRequest = PendingRequestBody & {
  id: string;
  sessionId: string;
  status: 'pending' | 'resolved' | 'expired';
  createdAt: string;
  resolvedAt: string | null;
};

export type ApprovalDecision = 'allow_once' | 'allow_session' | 'deny';

/** 每个问题 → 选中的选项 label（单选也是长度 1 的数组） */
export type QuestionAnswers = Record<string, string[]>;

export type Resolution =
  | { kind: 'approval'; decision: ApprovalDecision }
  | { kind: 'question'; answers: QuestionAnswers; response?: string };

// ---- 统一事件 ----

export type TurnEndReason = 'completed' | 'interrupted';

/** 会话来源保存发送时的快照，改名或删除源会话不改写历史。 */
export type MessageSource =
  | { kind: 'user' }
  | { kind: 'system' }
  | { kind: 'session'; sessionId: string; title: string | null; provider: ProviderId };

export type WorkflowFindingSeverity = 'high' | 'medium' | 'low' | 'question';
export type WorkflowFinding = { id: string; title: string; severity: WorkflowFindingSeverity; details: string; selected?: boolean };
export type WorkflowResult = { summary: string; items: WorkflowFinding[] };

export type EventPayloads = {
  'workflow.started': { childSessionId: string; kind: 'plan' | 'code' | 'simplify'; provider: ProviderId; autoNotify: boolean };
  'workflow.completed': { childSessionId: string; outcome: 'completed' | 'failed' | 'interrupted'; fallbackReply?: string } & Partial<WorkflowResult>;
  'session.started': { providerSessionId: string; model: string };
  /** Hub 重启后用保存的 providerSessionId 恢复了 Provider 会话 */
  'session.resumed': { providerSessionId: string; model: string };
  'session.status': { status: SessionStatus };
  'turn.started': Record<never, never>;
  /** anchor：Provider 侧这一轮的分叉点（Claude 最后一条主链消息 uuid / Codex 最后一个 turn id），没有则从下一条消息起不能分叉 */
  'turn.completed': { reason: TurnEndReason; durationMs: number; costUsd: number; anchor?: string };
  'turn.failed': { message: string; anchor?: string };
  /** 一轮中途答完了一段：Agent 答完已读到的消息，接着处理轮中追加的消息（Claude 中途的 result / Codex 插入失败后新开的一轮）。只用于前端分段折叠 */
  'reply.completed': Record<never, never>;
  'usage.updated': UsageInfo;
  /** 最近一次模型调用的上下文大小（prompt 侧 token 数，含缓存），Composer 状态区展示 */
  'context.updated': { tokens: number };
  'message.user': { text: string; attachments: Attachment[]; source?: MessageSource; workflow?: InlineWorkflow };
  'message.completed': { messageId: string; text: string };
  /** 工具调用只记"做了什么"：summary 是服务端算好的一行（命令 / 文件路径 / pattern…），完整 input 和输出都不保存 */
  'tool.started': { toolUseId: string; name: string; summary: string };
  'tool.completed': { toolUseId: string; isError: boolean };
  'approval.requested': { request: Extract<PendingRequest, { kind: 'approval' }> };
  'approval.resolved': { requestId: string; decision: ApprovalDecision | 'expired' };
  'user_input.requested': { request: Extract<PendingRequest, { kind: 'question' }> };
  'user_input.resolved': { requestId: string; answers: QuestionAnswers | null; response?: string };
  error: { message: string };
};

export type EventType = keyof EventPayloads;

export type AgentEvent<T extends EventType = EventType> = {
  [K in T]: {
    sessionId: string;
    seq: number;
    type: K;
    payload: EventPayloads[K];
    createdAt: string;
  };
}[T];

/** Provider 产出的事件：Hub 落库后才分配 seq / createdAt */
export type ProviderEvent<T extends EventType = EventType> = {
  [K in T]: { type: K; payload: EventPayloads[K] };
}[T];

/** 流式文本片段：不落库、不占 seq，只实时广播；掉线期间丢的片段由 message.completed 的全文补齐 */
export type MessageDelta = { type: 'message.delta'; messageId: string; text: string };
/** 后台任务数变化：Hub 只记在内存里，随会话列表返回，不落库也不广播 */
export type BackgroundChanged = { type: 'background.changed'; count: number };
export type ProviderOutput = ProviderEvent | MessageDelta | BackgroundChanged;

// ---- REST ----

/** model / effort 省略时取设置里的默认值；空字符串表示显式交给 Provider 默认 */
export type CreateSessionBody = { provider: ProviderId; cwd: string; model?: string; effort?: string; permissionMode?: PermissionMode };
export type CreateSessionResponse = Session;

export type CoordinateStopAt = 'plan' | 'execute';
export type CoordinateGitPolicy = 'keep' | 'local_commits';
export const coordinateRoles = ['implement', 'verify', 'ui', 'research', 'review'] as const;
export type CoordinateRole = typeof coordinateRoles[number];
export const maxCoordinateConstraints = 2000;
export type CoordinateConfig = { stopAt: CoordinateStopAt; gitPolicy?: CoordinateGitPolicy; roles?: CoordinateRole[]; constraints?: string };
export type InlineWorkflow = { kind: 'clarify' } | { kind: 'simplify' } | { kind: 'coordinate'; config: CoordinateConfig };

export type StartReviewBody = { kind: 'clarify' | 'plan' | 'code' | 'simplify'; focus?: string; provider?: ProviderId; autoNotify?: boolean; includeContext?: boolean };
export type StartReviewResponse = Session;

/** 按 updatedAt 倒序 */
export type ListSessionsResponse = Session[];

export type UpdateStatus = {
  id: string;
  pid: number;
  phase: 'waiting' | 'building' | 'restarting' | 'completed' | 'failed';
  requestedAt: string;
  updatedAt: string;
  error?: string;
};
export type UpdateStatusResponse = { instanceId: string; update: UpdateStatus | null };

/** 普通消息的 text 与 attachmentIds 至少有一个非空；附件必须属于同一 session */
export type SendMessageBody = { text: string; attachmentIds?: string[]; workflow?: InlineWorkflow };
/** steered：当前有一轮在跑，消息已插入该轮，Agent 下一步就能看到 */
export type SendMessageResponse = { seq: number; steered: boolean };

/** POST /api/sessions/:id/interrupt，无 body；未在运行时 409 */
export type InterruptResponse = { ok: true };

/**
 * PATCH /api/sessions/:id：归档 / 取消归档（归档 running / waiting_user 的会话 409，跟删除一样让用户先中断），
 * 或给还没发过消息的空会话换 Provider / 模型与思考等级（已有消息 / Provider 已启动则 409：上下文在 Provider 那边，换了等于丢光，不如新建）。
 * model / effort 空字符串 = Provider 默认；effort 不被新模型支持时服务端重置为默认
 */
export type UpdateSessionBody = { archived: boolean } | { provider: ProviderId } | { model: string; effort: string } | { spawnGranted: boolean };
export type UpdateSessionResponse = Session;

/**
 * POST /api/sessions/:id/fork：从 beforeSeq 那条开启一轮的用户消息之前分叉出新会话，省略 beforeSeq 即从末尾分叉；原会话不动（idle / error 才行，否则 409）。
 * rewind：原地回退，新会话沿用原标题（不加 "(fork)"），删原会话由前端跳转后自己调 DELETE
 */
export type ForkSessionBody = { beforeSeq?: number; rewind: boolean };
export type ForkSessionResponse = Session;

/** DELETE /api/sessions/:id[?descendants=true]：连同事件、待处理请求、附件（含文件）一起删；带 descendants 时整棵子会话树一起删。任一要删的会话 running / waiting_user 时 409，一个都不删 */
export type DeleteSessionResponse = { ok: true };

export type ListWorkspacesResponse = Workspace[];
export type ListTerminalsResponse = { workspaceIds: string[] };
/** POST /api/workspaces；path 必须在家目录内且已存在，重复添加 409 */
export type CreateWorkspaceBody = { path: string; alias: string };
/** PATCH /api/workspaces/:id */
export type UpdateWorkspaceBody = { alias: string };

// ---- 项目服务（切片 14）：Hub 代为启动 / 停止的开发服务，每个项目一组 ----

/** subdir 相对项目根，空字符串 = 项目根；url 只用于展示链接（Tailscale 映射由用户自己配） */
export type ServiceConfig = { name: string; command: string; subdir: string; url: string };
export type Service = ServiceConfig & { id: string; workspaceId: string; running: boolean; createdAt: string };
/** GET /api/services：全部项目的服务，按创建时间排 */
export type ListServicesResponse = Service[];
/** POST /api/services */
export type CreateServiceBody = ServiceConfig & { workspaceId: string };
/** PATCH /api/services/:id；运行中也可改，下次启动生效 */
export type UpdateServiceBody = ServiceConfig;
/**
 * GET /api/services/:id/log?cursor=：从上次的 cursor 起的增量日志。cursor 对客户端不透明；
 * 省略或服务已重新启动过时返回末尾 64KB 且 reset=true，客户端应先清空已显示的内容
 */
export type ServiceLogResponse = { text: string; cursor: string; reset: boolean };

// ---- 定时任务：到点在指定项目新建一个会话并发出 prompt ----

/** 空闲只表示可以继续发送，只有明确正常结束且没有待处理事项的运行才收起。 */
export function scheduleRunStatus(session: Session, hasOpenItems: boolean) {
  if (session.status === 'running') return { state: 'running', label: 'Running' } as const;
  if (session.status === 'waiting_user') return { state: 'waiting', label: 'Waiting for you' } as const;
  if (session.status === 'error' || session.runOutcome === 'failed') return { state: 'error', label: 'Failed' } as const;
  if (session.runOutcome === 'interrupted') return { state: 'error', label: 'Interrupted' } as const;
  if (hasOpenItems) return { state: 'waiting', label: 'Inbox' } as const;
  if (session.runOutcome === 'completed') return { state: 'ok', label: 'Completed' } as const;
  return { state: 'error', label: 'Unknown' } as const;
}

/** once：time 为本机时区的 'YYYY-MM-DDTHH:mm'；daily / weekdays：time 为 'HH:mm'。weekdays 只算周一到周五，不处理法定假日和调休 */
export const scheduleKinds = ['once', 'daily', 'weekdays', 'interval_days', 'interval_hours'] as const;
export type ScheduleKind = typeof scheduleKinds[number];
/** model / effort 空字符串 = Provider 默认，与新建会话里的 Default 一致；permissionMode 存在任务上，不跟设置走 */
export type ScheduleConfig = { name: string; provider: ProviderId; workspaceId: string; model: string; effort: string; permissionMode: PermissionMode; prompt: string; kind: ScheduleKind; time: string; interval?: number; anchorDate?: string; enabled: boolean; allowChildSessions?: boolean };
/** interval_days 的 time 是本地 HH:mm，anchorDate 是首个日历日；interval_hours 的 time 是本地起始日期时间。 */
export type ScheduleInput = Omit<ScheduleConfig, 'time'> & { time?: string };

export function describeSchedule(s: ScheduleConfig, showAnchor = false): string {
  if (s.kind === 'once') return `Once · ${s.time.replace('T', ' ')}`;
  if (s.kind === 'interval_days' || s.kind === 'interval_hours') {
    const days = s.kind === 'interval_days';
    const unit = days ? 'day' : 'hour';
    const period = `Every ${s.interval} ${unit}${s.interval === 1 ? '' : 's'}`;
    const anchor = days ? s.anchorDate : s.time.replace('T', ' ');
    return period + (days ? ` · ${s.time}` : '') + (showAnchor ? ` (from ${anchor})` : '');
  }
  return `${s.kind === 'daily' ? 'Every day' : 'Weekdays'} · ${s.time}`;
}
/** nextRunAt 为 null 表示已停用或一次性任务已执行；lastError 记最近一次失败或错过 */
export type Schedule = ScheduleConfig & { allowChildSessions: boolean; id: string; nextRunAt: string | null; lastRunAt: string | null; lastSessionId: string | null; lastError: string | null; createdAt: string };
/** GET /api/schedules，按创建时间排；POST /api/schedules、PATCH /api/schedules/:id 都传完整配置，固定间隔的锚点可省略 */
export type ListSchedulesResponse = Schedule[];
/** POST /api/schedules/:id/run：立即执行一次，不影响下次执行时间 */
export type RunScheduleResponse = { sessionId: string };

// ---- Inbox：所有需要用户处理的事项 ----

/** Agent 经 MCP report_to_user 提交的汇报；只读，用户标为已读后进 Done */
export type Report = { id: string; sessionId: string; title: string; summary: string; body: string; createdAt: string; readAt: string | null };
/**
 * GET /api/inbox：requests 是所有会话里待处理的审批与提问（按创建时间），reports 是未读汇报（新的在前）。
 * ?done=true 时改为已处理的异步提问（带 resolution，作废的为 null）与已读汇报，各取最近 50 条
 */
export type InboxResponse = { requests: (PendingRequest & { resolution?: Resolution | null })[]; reports: Report[]; todos: Todo[] };
/**
 * 轻量待办：用户手记或 Agent 经 MCP add_todo 记。remindOn 是本地日期 YYYY-MM-DD，当天起未完成的进 Inbox（?done=true 时为空）。
 * 删了关联会话，待办保留、sessionId 置空
 */
export type Todo = { id: string; title: string; note: string; cwd: string | null; sessionId: string | null; remindOn: string | null; createdAt: string; doneAt: string | null };
/** GET /api/todos?done=：未完成的按提醒日期（没日期的在后）排，完成的按完成时间倒序（最近 100 条） */
export type ListTodosResponse = Todo[];
/** POST /api/todos */
export type CreateTodoBody = { title: string; note?: string; cwd?: string | null; sessionId?: string | null; remindOn?: string | null };
/** PATCH /api/todos/:id，只改传入字段 */
export type UpdateTodoBody = { title?: string; note?: string; cwd?: string | null; remindOn?: string | null; done?: boolean };

/** Agent 经 MCP wake_later 预约的唤醒：到点把 note 作为消息发回同一个会话。触发或取消后删除 */
export type Wakeup = { id: string; sessionId: string; at: string; note: string; createdAt: string };
/** GET /api/wakeups，按 at 排；DELETE /api/wakeups/:id 取消 */
export type ListWakeupsResponse = Wakeup[];

/** GET /api/fs/dirs?path=：列出 path 下的子目录（跳过隐藏目录），只允许家目录内；path 省略 = 家目录 */
export type ListDirsResponse = { path: string; parent: string | null; dirs: { name: string; path: string }[] };

// ---- 改动侧栏（切片 10）----

/** ?：未跟踪；A 新增；M 修改；D 删除；R 重命名（path 为新路径）。additions / deletions 来自 numstat，未跟踪与二进制文件为 null */
export type ChangedFile = { path: string; status: '?' | 'A' | 'M' | 'D' | 'R'; additions: number | null; deletions: number | null; discard: 'restore' | 'delete'; discardDisabled?: string; base: string };
/** POST /api/sessions/:id/changes/discard；同时丢弃指定文件的暂存区和工作区改动 */
export type DiscardChangeBody = { path: string; base: string; discard: ChangedFile['discard'] };
/** GET /api/sessions/:id/changes；cwd 不是 git 仓库时 git=false */
export type ListChangesResponse = { git: boolean; branch?: string; files: ChangedFile[] };
/** GET /api/sessions/:id/diff?path=：HEAD 与工作区两份全文，前端渲染合并视图；HEAD 中没有时 original 为空，已删除时 current 为空；二进制或任一侧超过 512KB 时两者均为空 */
export type DiffResponse = { path: string; original: string; current: string; binary: boolean; tooLarge: boolean };
/** GET /api/sessions/:id/file?path=：超过 512KB 截断；二进制文件 content 为 null */
export type FileResponse = { path: string; content: string | null; truncated: boolean; binary: boolean };

/** GET /api/{sessions,workspaces}/:id/entries?q=：@ 引用补全。目录 path 以 / 结尾，仅普通会话可用 ~ 查家目录。 */
export type EntriesResponse = { entries: { path: string; name: string; dir: boolean }[] };

/** GET /api/sessions/:id/skills：$ 补全，只含 skill，不含内置命令 */
export const skillNamePattern = '^[a-z0-9_\\-]{1,100}$';
export type SkillTrigger = 'manual' | 'auto';
export type SkillInput = { name: string; description: string; trigger?: SkillTrigger; content: string };
export type SkillSummary = { name: string; description: string; trigger: SkillTrigger; extraFileCount: number; updatedAt: string };
export type SkillDetail = SkillSummary & { content: string; dirPath?: string };
export type SkillsResponse = { skills: SkillSummary[] };
export type LocalSkillCandidate = Pick<SkillSummary, 'name' | 'description' | 'extraFileCount'> & { source: string; sourcePath: string; alreadyExists: boolean };
export type SkillImportBody = { sourcePaths: string[]; overwrite?: boolean };
export type SkillImportResult = { sourcePath: string; status: 'imported' | 'skipped' | 'failed'; message?: string };

/** 消息开头的 $name（界面统一的 skill 触发写法，只认开头）；是否真是 skill 由调用方对照列表判断 */
export const skillToken = (text: string): string | undefined => text.match(/^\$(\S+)/)?.[1];

/** 开头是 /compact 的消息：手动压缩上下文，唯一放行的内置命令；Claude / DeepSeek 允许后接压缩指示 */
export const isCompactCommand = (text: string): boolean => /^\/compact(\s|$)/.test(text);

// 项目目录浏览 / 文件路径搜索；truncated 表示搜索未列完。
export type ProjectFilesResponse = EntriesResponse & { truncated: boolean; writeDisabled?: string };
/** POST /api/sessions/:id/files；创建空文件或单层目录，不覆盖已有条目 */
export type CreateProjectEntryBody = { path: string; dir: boolean };
/** DELETE /api/sessions/:id/files；永久删除，dir 用于校验确认后条目类型未变化 */
export type DeleteProjectEntryBody = { path: string; dir: boolean };
export const projectUploadConflict = 'A file already exists at the upload path';
export const maxProjectUploadBytes = 256 * 1024 * 1024;

export type TerminalInput = { type: 'input'; data: string } | { type: 'resize'; cols: number; rows: number } | { type: 'restart' | 'close' | 'clear' };
export type TerminalOutput = { type: 'data'; data: string } | { type: 'reset' } | { type: 'exit'; code: number } | { type: 'error'; message: string };

/** PUT /api/sessions/:id/files/content；path 为预览返回的绝对路径，只覆盖 cwd 内已存在的 UTF-8 文本文件。
 * expected 为开始编辑时读到的内容，磁盘内容已不同则 409；省略表示确认覆盖 */
export const fileContentConflict = 'This file changed on disk since you started editing';
export type SaveProjectFileBody = { path: string; content: string; expected?: string };


/** 密钥：workspaceId 为 null 是 Shared，否则只对该项目可见。列表不含值，值单独经 GET /api/secrets/:id/value 取。
 * username 非空表示一对账号密码，值是密码；账号不算机密，明文出现在列表和 list_secrets 里 */
export type Secret = { id: string; workspaceId: string | null; name: string; username: string | null; description: string; updatedAt: string };
/** 名字限定为环境变量风格，方便在 shell 里引用 */
export const secretNamePattern = '^[A-Za-z_][A-Za-z0-9_]*$';
/** POST /api/secrets：同一作用域同名即覆盖 */
export type SaveSecretBody = { workspaceId: string | null; name: string; username: string | null; description: string; value: string };
/** PATCH /api/secrets/:id：value 省略保留原值；改到的作用域已有同名时 409 */
export type UpdateSecretBody = { workspaceId: string | null; username: string | null; description: string; value?: string };
export type SecretValueResponse = { value: string };

export type RoomMemory = { id: string; text: string; createdAt: string; updatedAt: string };

/** GET / PUT / PATCH /api/settings */
type RoleUpdate = { provider?: ProviderId; model?: string | null; effort?: string | null };
type RoomUpdate = { defaultLead?: RoomProvider; leadModel?: string | null; leadEffort?: string | null; worker?: RoleUpdate };
export type PatchSettingsBody = Partial<Record<ProviderId, Partial<ProviderDefaults>>> & {
  deepseek?: Partial<ProviderDefaults> & { baseUrl?: string; apiKey?: string };
  tts?: Partial<TtsPreferences> & { apiKey?: string };
  sessionInstructions?: string;
  roomInstructions?: string;
  reviewer?: RoleUpdate & { autoReview?: boolean };
  room?: RoomUpdate;
};

/** 服务端与乐观更新共用。省略字段沿用当前值，角色换 Provider 时仅继承新传入的覆写。 */
export function mergeSettingsPatch(current: Settings, patch: PatchSettingsBody): Settings {
  function mergeRole(previous: RoleConfig, update?: RoleUpdate): RoleConfig {
    const provider = update?.provider ?? previous.provider;
    const same = provider === previous.provider;
    const model = update?.model === undefined && same ? previous.model : update?.model?.trim();
    let effort = update?.effort === undefined && same ? previous.effort : update?.effort?.trim();
    if (same && update?.model !== undefined && update.effort === undefined && effort) {
      const effectiveModel = model || (patch[provider]?.model ?? current[provider].model).trim();
      if (!getEffortOptions(provider, effectiveModel).some(option => option.value === effort)) effort = undefined;
    }
    return { provider, model: model || undefined, effort: provider === 'deepseek' ? undefined : effort || undefined };
  }
  const lead = mergeRole(roomLeadRole(current.room), {
    provider: patch.room?.defaultLead, model: patch.room?.leadModel, effort: patch.room?.leadEffort,
  });
  const { apiKey: _deepseekKey, ...deepseek } = patch.deepseek ?? {};
  const { apiKey: _ttsKey, ...tts } = patch.tts ?? {};
  return {
    claude: { ...current.claude, ...patch.claude },
    codex: { ...current.codex, ...patch.codex },
    gemini: { ...current.gemini, ...patch.gemini },
    'agy-claude': { ...current['agy-claude'], ...patch['agy-claude'] },
    deepseek: { ...current.deepseek, ...deepseek },
    tts: { ...current.tts, ...tts },
    sessionInstructions: patch.sessionInstructions ?? current.sessionInstructions,
    roomInstructions: patch.roomInstructions ?? current.roomInstructions,
    reviewer: { ...mergeRole(current.reviewer, patch.reviewer), autoReview: patch.reviewer?.autoReview ?? current.reviewer.autoReview },
    room: { defaultLead: lead.provider, leadModel: lead.model, leadEffort: lead.effort,
      worker: mergeRole(current.room.worker ?? defaultRoomWorker, patch.room?.worker) },
  };
}
export type SettingsResponse = Settings;
export type UpdateSettingsBody = Omit<Settings, 'agy-claude' | 'gemini' | 'sessionInstructions' | 'roomInstructions' | 'deepseek' | 'reviewer' | 'room' | 'tts'> & {
  tts?: Omit<TtsPreferences, 'mode'> & { mode?: TtsMode; apiKey?: string };
  'agy-claude'?: ProviderDefaults;
  gemini?: ProviderDefaults;
  sessionInstructions?: string;
  roomInstructions?: string;
  reviewer?: RoleUpdate & { provider: ProviderId; autoReview?: boolean };
  room?: Omit<RoomUpdate, 'worker'> & { defaultLead: RoomProvider; worker?: RoleUpdate & { provider: ProviderId } };
  /** apiKey 省略保留原值；空字符串清除。普通设置响应不含密钥。 */
  deepseek: Omit<Settings['deepseek'], 'apiKeyConfigured'> & { apiKey?: string };
};

/** GET /api/usage：账号级额度，按 rateLimitType 取最新值；Hub 内存缓存，重启后到首轮跑完前为空 */
export type UsageResponse = Record<string, UsageInfo>;

/** POST /api/sessions/:id/attachments，multipart 单文件字段 file */
export type UploadAttachmentResponse = Attachment;

export type ResolvePendingBody = Resolution;
export type ResolvePendingResponse = { seq: number; warning?: string };

// ---- Room ----

export const globalRoomId = 'global';
export function roomPath(roomId: string, topicId?: string) {
  const path = roomId === globalRoomId ? '/room' : '/room/' + encodeURIComponent(roomId);
  return topicId ? path + '?topic=' + encodeURIComponent(topicId) : path;
}
export const roomProviders = ['codex', 'claude', 'gemini', 'deepseek', 'agy-claude'] as const;
export type RoomProvider = typeof roomProviders[number];
export const roomMention = /((?<=^|\s)@(?:codex|claude|gemini|deepseek|agy-claude|all)(?![a-z0-9_/-]|\.[\p{L}\p{N}]))/giu;
export function roomSpeakers(mentions: string[], enabled: RoomProvider[], available: RoomProvider[], speakers: RoomProvider[] = []) {
  const selected = new Set(mentions.length || speakers.length ? speakers : enabled);
  for (const token of mentions) {
    const name = token.slice(1).toLowerCase();
    if (name === 'all') available.forEach((p) => selected.add(p));
    else selected.add(name as RoomProvider);
  }
  return selected;
}
export type RoomTaskMode = 'scout' | 'execute' | 'review';
// 会话保存工具权限类型。review 与 scout 共用只读策略，任务模式保存在 Room 事件中。
export type RoomKind = 'lead' | 'advisor' | 'scout' | 'execute';
export type RoomConfig = { lead: RoomProvider | null; enabled: RoomProvider[] };
export type RoomTask = { mode: RoomTaskMode; workspace: string; alias: string; effort?: string };
export type RoomPayloads = {
  user: { text: string; attachments: Attachment[]; workflow?: 'clarify'; newProject?: Pick<RoomNewProject, 'hasExistingDocs' | 'reviewer'> };
  assistant: { messageId: string; text: string; durationMs: number | null; costUsd: number | null };
  'task.started': RoomTask & { goal: string; title: string; afterEventSeq?: number; artifactWorkspace?: string; dispatchedByLead?: true };
  'task.completed': RoomTask & { startedSeq: number; outcome: TurnEndReason | 'failed'; summary: string; attachments?: Attachment[]; steered?: true };
  error: { message: string };
};
export type RoomEntry<K extends keyof RoomPayloads = keyof RoomPayloads> = {
  [P in K]: { roomId: string; topicId: string; seq: number; kind: P; provider: ProviderId | null; model: string | null; sessionId: string | null; payload: RoomPayloads[P]; createdAt: string }
}[K];
export type RoomTaskRecord = { start: RoomEntry<'task.started'>; end?: RoomEntry<'task.completed'>; sessionAvailable: boolean };
export type ForkTopicBody = { seq: number };
export type ForkTopicResponse = { id: string };
export type RoomTopic = { id: string; title: string; busy: boolean; unread: number };
export type ClosedRoomTopic = { id: string; title: string; closedAt: string };
export type RoomSummary = ReturnType<typeof roomActivity> & {
  roomId: string; workspace: Workspace | null; lastEntryAt: string | null;
  topics: RoomTopic[]; unread: number;
  lastSeq: number; lastNonUserSeq: number; lastPreview: string | null;
};
export type RoomState = {
  topicId: string;
  roomId: string;
  workspace: Workspace | null;
  hasConversation: boolean;
  lastResponder?: RoomProvider;
  available: RoomProvider[];
  config: RoomConfig;
  members: Partial<Record<RoomProvider, Session & { turnStartedAt?: string }>>;
  tasks: (Session & { taskMode: RoomTaskMode; taskStartedAt: string })[];
  pendingRequests: PendingRequest[];
};
export function roomActivity({ config, members, tasks, pendingRequests }: Pick<RoomState, 'config' | 'members' | 'tasks' | 'pendingRequests'>) {
  const busy = (s: Session) => s.status === 'running' || s.status === 'waiting_user';
  const active = tasks.filter(busy);
  const first = active[0];
  const approvals = pendingRequests.filter((p) => p.kind === 'approval').length;
  const firstRequest = pendingRequests[0];
  return {
    running: active.length > 0 || Object.values(members).some(busy),
    lead: config.lead, leadReplying: !!config.lead && members[config.lead]?.status === 'running',
    taskCount: active.length,
    firstTask: first
      ? { mode: first.taskMode, title: first.title, status: first.status } : null,
    pendingCount: pendingRequests.length, approvals, questions: pendingRequests.length - approvals,
    pendingTaskTitle: tasks.find((s) => s.id === firstRequest?.sessionId)?.title ?? null,
  };
}
export type RoomPage = { entries: RoomEntry[]; hasMore: boolean };
export type RoomResponse = RoomState & RoomPage;
export type UpdateRoomConfigBody = { lead?: RoomProvider; enabled?: RoomProvider[] };
export type RoomInterruptBody = { provider?: RoomProvider };
/** 本轮取 @ 点名与 speakers 的并集，两者均为空时使用常驻开关。 */
export type RoomMessageBody = { text: string; workflow?: 'clarify'; attachmentIds?: string[]; speakers?: RoomProvider[] };
export const projectFlags = ['multi-user', 'permissions', 'payments', 'external-integrations'] as const;
export type RoomDiscussionReview = {
  kind: 'review-decide'; reviewers: RoomProvider[]; question?: string; focus?: string; blind?: boolean;
};
export type RoomNewProject = {
  kind: 'new-project'; summary: string; mustHaves?: string; nonGoals?: string; flags?: Array<typeof projectFlags[number]>;
  platforms?: string; constraints?: string; hasExistingDocs?: boolean; reviewer?: RoomProvider;
};
export type RoomReviewBody = { kind: 'code' | 'simplify'; provider?: RoomProvider; focus?: string } | RoomDiscussionReview | RoomNewProject;
export function defaultRoomReviewer(available: RoomProvider[]) {
  return available.includes('codex') ? 'codex' : available[0];
}
export type RoomReviewStatus = { files: number; busy: boolean; busyReason?: string };
export type RoomMessageResponse = { seq: number; speakers: RoomProvider[] };
export type RoomDispatchBody = { sessionId?: string; skills?: string[]; mode: RoomTaskMode; workspace?: string; goal: string; title?: string; provider?: ProviderId };
export type RoomServerMessage =
  | { type: 'room.topics'; roomId: string; topicId: string }
  | { type: 'room.entry'; entry: RoomEntry }
  | { type: 'room.delta'; topicId: string; roomId: string; provider: RoomProvider; messageId: string; text: string }
  | { type: 'room.state'; state: RoomState };

// ---- WebSocket ----

export type SessionHistoryPage = { events: AgentEvent[]; beforeSeq: number | null; nextForkable: boolean };

export type ClientMessage =
  | { type: 'room.subscribe'; topicId?: string; roomId?: string; afterSeq: number }
  | { type: 'room.unsubscribe' }
  | { type: 'subscribe'; sessionId: string; afterSeq: number | null }
  | { type: 'unsubscribe'; sessionId: string }
  | { type: 'ping' }
  /** 页面在线状态，变了就报；决定要不要推送到手机。locked 只在电脑授权了锁屏检测（IdleDetector）时可能为 true */
  | { type: 'presence'; device: 'desktop' | 'mobile'; foreground: boolean; locked: boolean };

export type Notice = {
  key: string; path: string; kind: 'waiting' | 'completed' | 'error' | 'report';
  title: string; body: string; roomId?: string; sessionId?: string;
};

export type ServerMessage =
  | RoomServerMessage
  | { type: 'snapshot'; session: Session; pendingRequests: PendingRequest[]; model: string | null; context: number | null; history: SessionHistoryPage | null }
  | { type: 'event'; event: AgentEvent }
  | MessageDelta
  | { type: 'replay.completed'; lastSeq: number }
  /** 订阅中的会话被删除；客户端应离开该页且不再重连 */
  | { type: 'session.deleted' }
  | { type: 'pong' }
  | { type: 'error'; code: string; message: string }
  /** 所有 presence 连接共用此事件，前台弹站内提醒，后台弹系统通知。 */
  | ({ type: 'notice' } & Notice);
