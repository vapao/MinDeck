import { createHash } from 'node:crypto';
import { mkdirSync, statSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { defaultRoomReviewer, defaultRoomWorker, roomLeadRole, roleOverrides, type RoleConfig, globalRoomId, getProviderUnavailableReason, isAcpProvider, isCompactCommand, maxAttachmentsPerMessage, roomActivity, roomPath, roomMention, roomProviders, roomSpeakers, type Attachment, type AgentEvent, type EventPayloads, type Notice, type RoomConfig, type UpdateRoomConfigBody, type RoomDispatchBody, type RoomEntry, type RoomMessageBody, type RoomMessageResponse, type Workspace, type RoomReviewBody, type RoomProvider, type RoomServerMessage, type RoomState, type RoomSummary, type Session, type Settings } from '@mindeck/shared';
import { HubError, type createHub } from './hub';
import type { Store } from './store/db';
import { listChanges, listEntries, scoutChangesContext } from './changes';
import { boundedContext, reviewInstructions, reviewTitles } from './review';
import { batchKey, reviewPrompt, synthesisPrompt, projectBrief, projectInstructions, roomReviewSchema } from './room-workflows';
import { inspectFile } from './output-files';
import { artifactWorkspace, collectTaskImages, splitArtifactFooter, taskTempDir } from './room-artifacts';
import type { AttachmentStore } from './store/attachments';

type Hub = ReturnType<typeof createHub>;
export type Rooms = ReturnType<typeof createRooms>;
const busy = (s: Session) => s.status === 'running' || s.status === 'waiting_user';
const isReply = (e: AgentEvent): e is Extract<AgentEvent, { type: 'message.completed' }> => e.type === 'message.completed' && !!e.payload.text.trim();
const noRepeat = '以自己的身份独立发言。已有其他模型发言时，跳过共识，只补充遗漏、反例或替代方案。';
const autoReviewProtocol = [
  '高风险 Room 改动自动审核：涉及数据库 schema、迁移或数据删除，权限或安全边界，Provider 协议或核心状态机，或横跨 shared、server、web 的中大型功能，均须审核。派 execute 时写明本阶段验证后先停下，待审核通过并收到后续 room_dispatch 指令后，再按用户授权提交或上线；完成后直接调用 room_dispatch({ mode: "review", ... })，无需询问要不要审。未命中上述红线的样式或文案微调、配置改动、单点小修、提交或清理，验证后直接按用户授权收尾或上线。',
  '派审 goal 只传精简任务上下文：摘录用户核心诉求原话及必要背景，写明已确认的约定、取舍、不做项、兼容与安全边界、审核范围（当前工作区相对 HEAD 的未提交改动）和命中的红线类别。如有执行者待核实信息，仅摘录可证伪的验证或兼容声明，以及执行中的妥协、异常或未测项。不要背书自证结论、转发长篇总结、猜测 bug、编写逐文件清单或重复通用审核规则。',
  '仅对已证实的阻断缺陷直接派修，必要时最多自动复审 1 次；复审 goal 须注明上轮已修项及已裁定保留的不改项（已结案，勿重争），若复审仍有未决阻断直接交用户拍板。推测性风险或纯简化建议不自动派修；业务或设计取舍、大范围简化重构交用户决定。无阻断且无需用户决定时，按用户授权上线或收尾并一次性汇报。',
].join('\n');
const providerName = { codex: 'Codex', claude: 'Claude', gemini: 'Gemini', 'agy-claude': 'Claude (AGY)', deepseek: 'DeepSeek' };
export type RoomNoticeResolver = (session: Session, kind: Notice['kind']) => Pick<Notice, 'key' | 'path' | 'roomId' | 'title'> | undefined;

const boundary = '你没有本地文件读写、终端或联网权限。严禁调用 read_file 等本地工具、执行命令或访问网络，即使工具列表中出现了这些工具。';

function role(provider: RoomProvider, kind: 'lead' | 'advisor', roomId: string) {
  const name = providerName[provider];
  const identity = kind === 'lead' ? '主力' : '参谋';
  if (kind === 'lead' && roomId === globalRoomId) return `你是 MinDeck Room 的 ${name} ${identity}，参与开放式讨论。严禁使用 Provider 原生本地文件、终端或联网工具。`;
  const toolBoundary = kind === 'lead'
    ? '严禁使用 Provider 原生本地文件、终端或联网工具。可用 read_doc 阅读当前项目的 .md 文档。仅在用户明确要求落盘或修改文档时才可调用 write_doc 或 edit_doc。用户可批准单次操作，也可授权当前 Lead 在本话题内使用这两个工具。纯讨论阶段严禁写入。'
    : boundary;
  return `你是 MinDeck Room 的 ${name} ${identity}。${toolBoundary}` + (kind === 'lead'
    ? 'room_dispatch 仅用于派发已注册项目的代码调查、修改或审核，不要用它代替其他成员在群聊中发言。scout 和 execute 默认使用 Settings 的 Worker。只读调查先派 scout；需要联网核查线上数据、接口、数据库或日志时选 codex。独立审核当前工作区相对 HEAD 的未提交改动时派 review，默认使用 Reviewer，任务只读、无需用户审批。仅当 scout 报告明确的沙箱阻塞（如 Unix socket、SSH agent 或工具必须写临时文件）时，改派 execute 继续原核查，显式传入原 scout 的 provider，在 goal 写明仅可做无副作用的 GET、SELECT 或读日志，严禁修改项目和线上数据，无需再次询问是否联网。同话题的 worker 完成后 30 分钟内且空闲时，可用 room_dispatch 的 sessionId 续派同模式任务，例如按授权提交、推送或执行 update-when-idle，回答 worker 的反问后让它继续，或让原执行者处理同需求返工、审核打回的小修。续派提交、推送或上线收尾时，在 goal 中告诉原执行者：若其本会话刚通过验证，且验证后工作区没有新改动，可复用该结果，无需重复运行测试或构建；若有新改动、处理过冲突或尚未验证，须先验证再收尾。原 worker 处于 error 或其他不可续派状态、独立 review、跨模式、空闲超过 30 分钟、新需求或上下文过长时，省略 sessionId 并提供完整上下文。派工成功后立即结束本轮，无需写长篇预告，也不要等待或用 get_session、search_room_history 轮询进度。任务结果会自动回到 Room；收到回调后，核对用户要求与实际证据，向群聊给出精炼结论和关键依据。'
    : '仅根据群聊、已传入的附件内容与探路摘要讨论。回溯群聊只用 search_room_history' + (roomId === globalRoomId ? '。' : '；需要查看项目代码时，建议主力派 scout。'));
}

function describeRoomEntry(entry: RoomEntry, { ownSessionId, projectProtocol, blind, foldTask }: {
  ownSessionId?: string; projectProtocol?: boolean; blind?: boolean; foldTask?: boolean;
}) {
  if (entry.kind === 'assistant' && (blind || entry.sessionId === ownSessionId || !entry.payload.text.trim())) return;
  let text: string;
  if (entry.kind === 'user') {
    text = [entry.payload.text, ...entry.payload.attachments.map((a) => `[附件 ${a.name}]`)].join('\n');
    if (projectProtocol && entry.payload.newProject) text += '\n' + projectInstructions(entry.payload.newProject);
  } else if (entry.kind === 'assistant') text = entry.payload.text;
  else if (entry.kind === 'task.completed') {
    if (foldTask) {
      const { mode, outcome, summary } = entry.payload;
      const preview = summary.replace(/\s+/gu, ' ').trim();
      text = `[已折叠] ${mode} ${outcome} ${preview.slice(0, 120)}${preview.length > 120 ? '…' : ''}`.trimEnd();
    } else text = JSON.stringify({ sessionId: entry.sessionId, ...entry.payload });
  } else return;
  const header = `[#${entry.seq} ${entry.kind}${entry.provider ? ' ' + entry.provider : ''}]`;
  return { seq: entry.seq, header, text };
}

export function coldRoomHistory(store: Pick<Store, 'roomContext' | 'firstRoomUser'>, topicId: string, through: number, projectProtocol = false, blind = false) {
  const entries = (after = 0) => store.roomContext(topicId, after, through);
  const describe = (entry: RoomEntry) => describeRoomEntry(entry, { projectProtocol, blind });
  const raw = boundedContext(entries(), describe, Infinity, 50_000);
  if (raw.cursor === undefined) return raw.text;

  const first = store.firstRoomUser(topicId, through);
  const hardLimit = 150_000;
  let folded = false;
  function compact(after: number, budget: number) {
    let users = 0;
    let tasks = 0;
    return boundedContext(entries(after), entry => {
      if (entry.kind === 'user') users++;
      if (entry.kind === 'task.completed') {
        tasks++;
        // 倒序越过最近两次用户发言（不足两次时越过首条）和最后两个任务，才开始折叠。
        if (tasks > 2 && (users >= 2 || !first || entry.seq < first.seq)) {
          folded = true;
          return describeRoomEntry(entry, { foldTask: true });
        }
      }
      return describe(entry);
    }, Infinity, budget);
  }
  const recent = compact(0, hardLimit);
  const hint = folded && !blind
    ? '折叠记录可用 search_room_history 的 query 在本 Room 跨话题查匹配片段和序号，或用 aroundSeq 查看该序号附近的原始条目。\n'
    : '';
  const budget = hardLimit - hint.length;
  if (recent.cursor === undefined && recent.text.length <= budget) return hint + recent.text;
  if (!first) return hint + (hint ? compact(0, budget).text : recent.text);

  const original = boundedContext([first], describe, Infinity, Infinity).text;
  const head = original.length > 2500 ? original.slice(0, 2496) + ' […]' : original;
  const gap = '\n[…]\n';
  const tail = compact(first.seq, budget - head.length - gap.length).text;
  return hint + head + (tail ? gap + tail : '');
}

export function createRoom(store: Store, hub: Hub, attachments: AttachmentStore, dir: string, roomId: string = globalRoomId, topicId = store.activeTopics(roomId).at(-1)!.id, notify = (_roomId: string, _topicId: string, _config?: boolean) => { }) {
  // 正在发言或等待审批时不能关原生线程。待换线程的输入保留各自的截止 seq，交付后才推进游标。
  const deferred = new Map<RoomProvider, Array<() => void>>();
  const listeners = new Set<(msg: RoomServerMessage) => void>();
  const watched = new Map<string, () => void>();
  const settling = new Map<number, Promise<void>>();
  const tasks = new Map(store.openRoomTasks(topicId).map((entry) => [entry.sessionId!, entry]));
  const stateKey = (key: string) => roomId === globalRoomId ? `room.${key}` : `room.${roomId}.${key}`;
  type Batch = { cancelled: boolean; user: RoomEntry<'user'>; lead: RoomProvider; pending: Set<RoomProvider>; replies: Map<RoomProvider, string>; failed: RoomProvider[] };
  let batch: Batch | undefined;
  let reviewDeadline: NodeJS.Timeout | undefined;
  function clearBatch() {
    clearTimeout(reviewDeadline);
    batch = undefined;
    store.deleteState(batchKey(topicId));
  }
  const membersBusy = () => store.roomMembers(topicId).some((m) => busy(hub.getSession(m.sessionId)) || hub.pendingRequests(m.sessionId).length);
  let released = false;
  function requireNoBatch(roomWide = false) {
    if (released) throw new HubError(409, 'Topic is closed');
    if (batch || (roomWide && store.activeTopics(roomId).some(t => store.getState(batchKey(t.id))))) throw new HubError(409, 'Wait for the review batch to finish');
  }
  const receiptKey = 'room.' + topicId + '.lastDeliveredResult';
  const steerKey = (startedSeq: number) => `room.${topicId}.steered.${startedSeq}`;
  const latestResult = () => store.lastRoomResultSeq(topicId);
  const deliveredMemory = new Map<RoomProvider, string>();
  const requireAvailable = hub.requireAvailable;
  function roomOptions(settings = hub.settings()) {
    const available = roomProviders.filter((p) => !getProviderUnavailableReason(settings, p));
    const lead = store.getState<RoomProvider>(stateKey('lead')) ?? settings.room.defaultLead;
    const enabled = store.getState<RoomProvider[]>(stateKey('enabled')) ?? [lead];
    const current = available.includes(lead) ? lead : available[0] ?? null;
    const speakers = enabled.length === 1 && enabled[0] === lead && current ? [current] : enabled.filter((p) => available.includes(p));
    return { available, config: { lead: current, enabled: speakers } };
  }
  const config = (settings?: Settings): RoomConfig => roomOptions(settings).config;
  const currentLead = () => {
    const provider = config().lead;
    return store.roomMembers(topicId).find((m) => m.provider === provider);
  };
  // 同一话题换底层会话时保留对象；换 Lead 时丢弃对象，等待中的旧审批也随之失效。
  let documentPermission: { provider: RoomProvider; granted: boolean } | undefined;
  function documentPermissionFor(callerId: string) {
    const lead = currentLead();
    if (released || !lead || lead.sessionId !== callerId) throw new HubError(403, 'Only the current project Room lead can access documents');
    if (documentPermission?.provider !== lead.provider) documentPermission = { provider: lead.provider, granted: false };
    return documentPermission;
  }
  const broadcast = (msg: RoomServerMessage) => { for (const listener of listeners) listener(msg); };
  const publish = (entry: RoomEntry) => broadcast({ type: 'room.entry', entry });
  function memoryProjectId() {
    if (roomId === globalRoomId) throw new HubError(400, 'Memory is only available in project Rooms');
    return roomId;
  }
  const listMemories = () => store.listMemories(memoryProjectId());
  function memoryText(text: string) {
    if (!text.trim()) throw new HubError(400, 'Memory text is required');
    return text.trim();
  }
  const boundWorkspace = () => roomId === globalRoomId ? null : store.getWorkspace(roomId) ?? null;
  function participants() {
    const cursors = store.roomMembers(topicId);
    const members: RoomState['members'] = {};
    for (const m of cursors) members[m.provider] = hub.getSession(m.sessionId);
    const workers = [...tasks].flatMap(([id, start]) => {
      const session = store.getSession(id);
      return session ? [{ ...session, title: start.payload.title || session.title, taskMode: start.payload.mode, taskStartedAt: start.createdAt }] : [];
    });
    const pendingRequests = [...cursors.map((m) => m.sessionId), ...tasks.keys()].flatMap(store.pendingBySession);
    return { members, tasks: workers, pendingRequests };
  }
  function state(): RoomState {
    const people = participants();
    for (const member of Object.values(people.members)) {
      if (busy(member)) member.turnStartedAt = store.latestEvent(member.id, 'turn.started')?.createdAt;
    }
    return { roomId, topicId, workspace: boundWorkspace(), hasConversation: store.roomHasConversation(topicId), lastResponder: store.lastRoomResponder(topicId), ...roomOptions(), ...people };
  }
  const refresh = () => { if (listeners.size) broadcast({ type: 'room.state', state: state() }); };
  function refreshConfig() {
    if (documentPermission && documentPermission.provider !== config().lead) documentPermission = undefined;
    refresh();
  }
  const changed = () => { refresh(); notify(roomId, topicId); };
  const unwatch = (id: string) => { watched.get(id)?.(); watched.delete(id); };
  const actualModel = (s: Session) => (store.latestEvent(s.id, 'session.resumed') ?? store.latestEvent(s.id, 'session.started'))?.payload.model ?? s.model;
  function errorEntry(session: Session, error: unknown) {
    publish(store.appendRoomEntry(topicId, 'error', { message: error instanceof Error ? error.message : String(error) }, session, actualModel(session)));
  }

  function lastTurn(id: string) {
    const start = store.latestEvent(id, 'turn.started');
    return start ? store.eventsAfter(id, start.seq - 1) : [];
  }

  function emptyReplySummary(events: AgentEvent[]) {
    return events.some((e) => e.type === 'tool.completed' && e.payload.isError)
      ? 'Stopped without replying after a blocked or failed tool call.' : 'Stopped without replying.';
  }

  function emptyTurnError(s: Session, events: AgentEvent[]) {
    if (!events.some((e) => e.type === 'turn.completed' && e.payload.reason === 'completed') ||
        events.some(isReply)) return;
    if (s.roomKind === 'lead') {
      const last = store.getState<{ sessionId: string; turnSeq: number }>((`room.${topicId}.lastDispatch.${s.provider}`));
      if (last?.sessionId === s.id && last.turnSeq === events[0].seq) return;
      // 升级前没有派工回执。按 toolUseId 配对，失败的派工或同轮其他工具成功都不算。
      const dispatchIds = new Set(events.flatMap((e) => e.type === 'tool.started' &&
        ['mindeck/room_dispatch', 'mcp_mindeck_room_dispatch', 'mcp__mindeck__room_dispatch'].includes(e.payload.name) ? [e.payload.toolUseId] : []));
      if (events.some((e) => e.type === 'tool.completed' && !e.payload.isError && dispatchIds.has(e.payload.toolUseId))) return;
    }
    return emptyReplySummary(events);
  }

  function memberOverrides(provider: RoomProvider, kind: 'lead' | 'advisor') {
    const current = hub.settings();
    return kind === 'lead' ? roleOverrides(current, roomLeadRole(current.room), provider) : {};
  }

  function shouldRotate(s: Session, overflow: boolean, kind: 'lead' | 'advisor', lastSyncedSeq: number) {
    const defaults = hub.resolveSessionConfig(s.provider, memberOverrides(s.provider, kind));
    return s.roomKind !== kind || !s.providerSessionId || s.status === 'error' || overflow || s.model !== defaults.model || s.effort !== defaults.effort ||
      Date.now() - Date.parse(s.updatedAt) > 6 * 3600_000 || lastSyncedSeq < 0 ||
      (store.latestEvent(s.id, 'context.updated')?.payload.tokens ?? 0) >= (kind === 'lead' ? 120_000 : 80_000) ||
      store.latestEvent(s.id, 'turn.completed')?.payload.reason === 'interrupted' ||
      (!busy(s) && !!emptyTurnError(s, lastTurn(s.id)));
  }

  function newMember(provider: RoomProvider, kind: 'lead' | 'advisor', previous?: Session) {
    if (previous) { unwatch(previous.id); hub.releaseRoomMember(previous.id); }
    const cwd = resolve(dir, topicId, kind === 'lead' ? 'lead' : `advisors/${provider}`);
    mkdirSync(cwd, { recursive: true });
    const session = hub.createSession(provider, cwd, { ...memberOverrides(provider, kind), roomId, topicId, roomKind: kind, permissionMode: 'approval' });
    store.setSessionTitle(session.id, `Room · ${provider}`);
    store.syncRoomMember(topicId, provider, session.id, 0);
    watch(session);
    return session;
  }

  function speak(provider: RoomProvider, deliverySeq: number, entry: RoomEntry<'user' | 'task.completed'>, fileText = '', speakers: RoomProvider[] = [], synthesis?: { seq: number; replies: Map<RoomProvider, string> }) {
    const through = entry.seq;
    const user = entry.kind === 'user' ? entry : undefined;
    if (through <= 0) return;
    const member = store.roomMembers(topicId).find((m) => m.provider === provider);
    let session = member && hub.getSession(member.sessionId);
    const settings = hub.settings();
    const reason = getProviderUnavailableReason(settings, provider);
    if (reason) {
      if (session) errorEntry(session, reason);
      else publish(store.appendRoomEntry(topicId, 'error', { message: providerName[provider] + ': ' + reason }));
      return;
    }
    const previous = member?.lastSyncedSeq ?? 0;
    const cutoff = user ? through - 1 : through;
    const from = !user && previous >= through ? through - 1 : previous;
    const delta = boundedContext(store.roomContext(topicId, from, cutoff), e => describeRoomEntry(e, { ownSessionId: session?.id }), 30);
    const overflow = delta.cursor !== undefined || (!!user && (delta.count >= 30 || delta.text.length + user.payload.text.length > 20_000));
    const kind = config(settings).lead === provider ? 'lead' : 'advisor';
    const cold = !session || shouldRotate(session, overflow, kind, previous);
    if (deferred.has(provider) || (session && cold && (busy(session) || hub.pendingRequests(session.id).length))) {
      const pending = deferred.get(provider) ?? [];
      pending.push(user ? () => speak(provider, through, user, fileText, speakers, synthesis) : () => wakeLead(deliverySeq));
      deferred.set(provider, pending);
      return;
    }
    if (!session || cold) session = newMember(provider, kind, session);
    const target = session;
    const history = cold ? coldRoomHistory(store, topicId, cutoff, kind === 'lead') : delta.text;
    const alreadyReviewed = synthesis && !cold && previous >= through;
    const taskImages = entry.kind === 'task.completed' ? entry.payload.attachments ?? [] : [];
    const textOnly = taskImages.length > 0 && target.provider === 'deepseek' && target.model === 'deepseek-v4-pro';
    const request = alreadyReviewed ? synthesisPrompt : user ? `[用户 #${through}] ${user.payload.text}` : `请核对第 ${through} 条任务结果，按当前约定继续处理。` +
      (textOnly ? `附带 ${taskImages.length} 张图片，可在任务卡查看。` : '');
    const memory = roomId === globalRoomId ? '' : '当前项目记忆\n' + (listMemories().map((m) => `- [${m.id}] ${m.text}`).join('\n') || '(empty)');
    const projectRoom = roomId !== globalRoomId;
    const roomInstructions = projectRoom ? settings.roomInstructions : '';
    const instructionsHash = roomInstructions ? createHash('sha256').update(roomInstructions).digest('hex') : null;
    const previousHash = cold ? null : member?.instructionsHash ?? null;
    const syncInstructions = projectRoom && previousHash !== instructionsHash;
    const autoReview = projectRoom && kind === 'lead' && (settings.reviewer.autoReview ?? true);
    const previouslySent = !cold && !!member?.autoReviewSent;
    const project = cold && boundWorkspace();
    const prompt = [
      cold && role(provider, kind, roomId),
      projectRoom && kind === 'lead' && autoReview !== previouslySent && (autoReview ? autoReviewProtocol : '高风险 Room 改动自动审核已关闭，停止自动派审；用户明确要求时仍可派审。'),
      project && `当前 Room 绑定项目 ${project.alias}，路径 ${project.path}。`,
      syncInstructions && (roomInstructions ? `自定义 Room 指令（以本次内容为准）\n${roomInstructions}` : '自定义 Room 指令已清除，请停止沿用之前的自定义指令。'),
      (cold || deliveredMemory.get(provider) !== memory) && memory,
      noRepeat,
      '以下按序号区分用户发言、模型建议与后台任务结果。', history,
      projectRoom && kind === 'lead' && tasks.size > 0 && '仅对本话题正式派出、运行中且无待处理审批或用户请求的 scout 或 execute，用 room_steer({sessionId,message}) 补充非紧急要求。不得扩大授权或干预独立审核。返回仅表示已提交，不保证送达或执行，可能没有单独回调。必须立即停止上线或危险操作时，直接用 interrupt 并核实现场。空闲后用 room_dispatch 续派。',
      ...[...tasks.values()].filter((t) => t.seq <= through).map((t) => {
        const target = kind === 'lead' ? ` ${t.payload.mode} ${t.provider} ${store.getSession(t.sessionId!)?.status} sessionId=${t.sessionId}` : '';
        return `[任务 #${t.seq} 进行中${target}] ${t.payload.alias} · ${t.payload.title}`;
      }),
      speakers.length > 1 && `本轮同时发言的成员有 ${speakers.join('、')}。每位成员都会收到这条用户消息并独立回复。`,
      user?.payload.workflow === 'clarify' && '本轮先在群聊中直接提出最关键的澄清问题和待确认边界，等待用户回答。' + (projectRoom && kind === 'lead' ? '不要立即派工（room_dispatch）或修改代码。' : ''),
      request,
      entry.kind === 'task.completed' && entry.payload.steered && '本任务执行期间收到过追加指令，请核对原始目标及追加要求是否均已完成。',
      synthesis && !alreadyReviewed && synthesisPrompt,
      ...[...(synthesis?.replies ?? [])].filter(([p]) => !alreadyReviewed || p !== provider).map(([p, text]) => providerName[p] + '\n' + text),
      fileText,
    ].filter(Boolean).join('\n\n');
    try {
      hub.sendMessage(target.id, synthesis ? synthesisPrompt : user?.payload.text ?? request, (user?.payload.attachments ?? (textOnly ? [] : taskImages)).map(a => a.id),
        user && !synthesis ? 'user' : 'agent', prompt, undefined, { attachmentOwner: 'room' });
      deliveredMemory.set(provider, memory);
      store.transaction(() => {
        store.syncRoomMember(topicId, provider, target.id, Math.max(through, synthesis?.seq ?? 0, cold ? 0 : previous), instructionsHash, autoReview);
        if (!user) store.setState(receiptKey, through);
      });
    } catch (error) {
      if (!busy(target) && busy(hub.getSession(target.id))) hub.failRoomStart(target.id, error);
      else errorEntry(target, error);
      settleReviewer(provider);
    }
  }

  function settleReviewer(provider: RoomProvider, reply?: string, interrupted = false) {
    if (!batch?.pending.delete(provider)) return;
    if (interrupted) batch.cancelled = true;
    if (reply) batch.replies.set(provider, reply);
    else batch.failed.push(provider);
    if (batch.pending.size) return;
    const { lead, replies, failed, user, cancelled } = batch;
    clearBatch();
    if (cancelled || ![...replies.keys()].some(p => p !== lead)) return;
    speak(lead, user.seq, user, failed.length ? '失败或未返回：' + failed.join(', ') : '', [], {
      seq: store.roomHistorySummary(topicId).lastSeq, replies,
    });
  }

  function wakeLead(seq: number) {
    const { lead } = config();
    const delivered = store.getState<number>(receiptKey) ?? 0;
    if (released || !lead || !boundWorkspace() || seq <= delivered) return;
    for (const result of store.roomResults(topicId, delivered, seq)) {
      speak(lead, seq, result);
      if (store.getState<number>(receiptKey) !== result.seq) break;
    }
  }

  function finish(start: RoomEntry<'task.started'>, session: Session, outcome: 'completed' | 'interrupted' | 'failed', summary: string, paths: string[] = []) {
    const { mode, workspace, alias } = start.payload;
    if (summary.length > 6000) {
      const notice = `\n\n[结果已截断，全文见 sessionId=${session.id}]\n\n`;
      summary = summary.slice(0, 6000 - notice.length - 1000) + notice + summary.slice(-1000);
    }
    // 先解除订阅，避免作废卡片的事件重入结算。恢复任务时也先作废，再写完成记录。
    unwatch(session.id);
    if (outcome !== 'completed') hub.expirePendingRequests(session.id);
    function publishResult(files: Attachment[]) {
      // 结算后 Worker 可能在回调前被删除。将追加标记随结果持久化，同一事务清掉临时记录。
      const end = store.transaction(() => {
        const key = steerKey(start.seq);
        const steered = store.getState<true>(key);
        if (steered) store.deleteState(key);
        return store.appendRoomEntry(topicId, 'task.completed', { mode, workspace, alias, startedSeq: start.seq, outcome, summary,
          ...(steered && { steered }), ...(files.length > 0 && { attachments: files }) }, session, actualModel(session));
      });
      tasks.delete(session.id);
      publish(end);
      changed();
      // 回调按 Room 当前成员游标投递，派工时的 Lead 可能已经换过线程。
      wakeLead(end.seq);
      if (mode === 'execute') {
        return rm(taskTempDir(start), { recursive: true, force: true }).catch(error => console.warn(`Room task #${start.seq}: temp cleanup failed`, error));
      }
    }
    const done = paths.length ? collectTaskImages(start, paths, attachments).then(publishResult) : publishResult([]);
    if (done) {
      settling.set(start.seq, done);
      void done.finally(() => settling.delete(start.seq));
    }
  }

  function settleTask(session: Session, start: RoomEntry<'task.started'>) {
    if (busy(session) || settling.has(start.seq)) return;
    const boundary = start.payload.afterEventSeq ?? 0;
    const turn = store.latestEvent(session.id, 'turn.started');
    const started = turn !== undefined && turn.seq > boundary;
    const events = store.eventsAfter(session.id, started ? turn.seq : boundary);
    const end = events.findLast((e) => (started && e.type === 'turn.completed') || e.type === 'turn.failed' || e.type === 'error');
    const outcome = end?.type === 'turn.completed' ? end.payload.reason : end ? 'failed' : 'interrupted';
    if (outcome === 'completed' && hub.pendingRequests(session.id).length) return;
    const reply = started ? events.findLast((e) => e.type === 'message.completed')?.payload.text ?? '' : '';
    if (outcome === 'completed' && !reply.trim()) return finish(start, session, 'failed', emptyReplySummary(events));
    const { summary, paths } = start.payload.mode === 'review' ? { summary: reply, paths: [] } : splitArtifactFooter(reply);
    const report = end?.type === 'error' || end?.type === 'turn.failed' ? end.payload.message : summary;
    finish(start, session, outcome, report, paths);
  }

  function publishReply(s: Session, message: EventPayloads['message.completed'], stats?: EventPayloads['turn.completed']) {
    if (!message.text.trim() || store.hasRoomReply(topicId, s.id, message.messageId)) return;
    publish(store.appendRoomEntry(topicId, 'assistant', { ...message, durationMs: stats?.durationMs ?? null, costUsd: stats?.costUsd ?? null }, s, actualModel(s)));
  }

  function publishReplies(s: Session, events = lastTurn(s.id)) {
    // message.completed 已在 Hub 落库。Room 漏收实时事件时，从同一轮幂等补齐。
    const replies = events.filter(isReply);
    const end = events.findLast((e) => e.type === 'turn.completed');
    for (const reply of replies) {
      publishReply(s, reply.payload, reply === replies.at(-1) ? end?.payload : undefined);
    }
  }

  function watch(s: Session) {
    if (watched.has(s.id)) return;
    const member = s.roomKind === 'lead' || s.roomKind === 'advisor';
    const stop = hub.subscribe(s.id, (msg) => {
      if (msg.type === 'message.delta') {
        if (member) broadcast({ type: 'room.delta', roomId, topicId, provider: s.provider as RoomProvider, messageId: msg.messageId, text: msg.text });
        return;
      }
      const e = msg.event;
      if (member && e.type === 'message.completed') publishReply(s, e.payload);
      if (member && (e.type === 'turn.completed' || e.type === 'turn.failed' || e.type === 'error')) {
        const events = lastTurn(s.id);
        publishReplies(s, events);
        if (e.type !== 'turn.completed') errorEntry(s, e.payload.message);
        else if (e.payload.reason === 'completed') {
          const reason = emptyTurnError(s, events);
          if (reason) errorEntry(s, reason);
        }
      }
      if (e.type === 'session.status' || e.type.startsWith('approval.') || e.type.startsWith('user_input.')) {
        const task = tasks.get(s.id);
        if (member && batch?.pending.has(s.provider) && e.type === 'session.status' && !busy(hub.getSession(s.id))) {
          const events = lastTurn(s.id);
          const end = events.findLast(e => e.type === 'turn.completed' || e.type === 'turn.failed' || e.type === 'error');
          const reply = end?.type === 'turn.completed' ? events.filter(isReply).map(e => e.payload.text).join('\n').trim() : undefined;
          settleReviewer(s.provider, reply, end?.type === 'turn.completed' && end.payload.reason === 'interrupted');
        }
        if (task && e.type === 'session.status') settleTask(hub.getSession(s.id), task);
        if (task && (e.type === 'approval.resolved' || e.type === 'user_input.resolved')) {
          const session = hub.getSession(s.id);
          if (session.status === 'idle') {
            const request = store.getPending(e.payload.requestId)!;
            if (request.kind !== 'question' || request.delivery !== 'async') settleTask(session, task);
            else if (e.type === 'user_input.resolved' && e.payload.answers === null && !hub.pendingRequests(s.id).length) {
              finish(task, session, 'interrupted', 'Question dismissed');
            }
          }
        }
        changed();
        const provider = s.provider as RoomProvider;
        if (member && deferred.has(provider)) queueMicrotask(() => {
          const pending = deferred.get(provider);
          if (!pending) return;
          const session = store.getSession(s.id);
          if (session && (busy(session) || hub.pendingRequests(s.id).length)) return;
          deferred.delete(provider);
          for (const deliver of pending) deliver();
        });
      }
    }, () => {
      if (member) { deferred.delete(s.provider); settleReviewer(s.provider); }
      const task = tasks.get(s.id);
      if (task) finish(task, s, 'interrupted', 'Session deleted');
      unwatch(s.id);
      changed();
    });
    watched.set(s.id, stop);
  }

  function reusableWorker(id: string, project: Workspace, mode: RoomDispatchBody['mode'], provider: RoomProvider) {
    const session = hub.getSession(id);
    if (session.roomId !== roomId || session.topicId !== topicId) throw new HubError(409, 'Worker belongs to a different Room or topic');
    if (session.cwd !== project.path) throw new HubError(409, 'Worker workspace differs');
    if (session.provider !== provider) throw new HubError(409, 'Worker provider differs');
    if (session.archivedAt) throw new HubError(409, 'Worker is archived');
    if (session.status !== 'idle') throw new HubError(409, 'Worker must be idle');
    if (hub.pendingRequests(id).length) throw new HubError(409, 'Worker has pending requests');
    if (tasks.has(id) || store.openRoomTasks(topicId).some(task => task.sessionId === id)) throw new HubError(409, 'Worker has an unfinished task');
    const previous = session.roomStartedSeq && store.completedWorkerTask(topicId, id, session.roomStartedSeq);
    if (!previous) throw new HubError(409, 'Worker has no completed task');
    if (session.roomKind !== mode || previous.mode !== mode) throw new HubError(409, 'Worker task mode differs');
    const permissionMode = mode === 'execute' ? hub.settings()[provider].permissionMode : 'approval';
    if (session.permissionMode !== permissionMode) throw new HubError(409, 'Worker permission mode differs');
    if (Date.now() - Date.parse(previous.createdAt) > 30 * 60_000) throw new HubError(409, 'Worker cache may have expired after 30 minutes. Dispatch without sessionId and provide full context.');
    return session;
  }

  function startTask(project: Workspace, { sessionId, mode, goal, title, skills, provider }: RoomDispatchBody & { provider: RoomProvider },
    { caller, intent, evidence, role }: { caller?: string; intent?: string; evidence?: string; role?: RoleConfig }) {
    if (mode === 'review') requireReviewIdle(project);
    if (mode === 'execute') hub.requireRoomExecuteIdle(project.path);
    const readonly = mode !== 'execute';
    const overrides = role ? roleOverrides(hub.settings(), role, provider) : {};
    const { start, user } = store.transaction(() => {
      const user = intent ? store.appendRoomEntry(topicId, 'user', { text: intent, attachments: [] }) : undefined;
      const session = sessionId !== undefined ? reusableWorker(sessionId, project, mode, provider) : hub.createSession(provider, project.path, { ...overrides, roomId, topicId, parentId: caller, roomKind: readonly ? 'scout' : 'execute', ...(readonly && { permissionMode: 'approval' }) });
      const label = title?.trim() || goal.slice(0, 80);
      const canonical = mode !== 'review' && artifactWorkspace(project.path);
      const entry = store.appendRoomEntry(topicId, 'task.started', { mode, workspace: project.path, ...(canonical && canonical !== project.path && { artifactWorkspace: canonical }), alias: project.alias, title: label, goal,
        afterEventSeq: store.lastSeq(session.id), ...(caller && { dispatchedByLead: true as const }) }, session);
      store.linkRoomTask(session.id, entry.seq);
      store.setSessionTitle(session.id, label);
      return { start: entry, user };
    });
    const session = hub.getSession(start.sessionId!);
    tasks.set(session.id, start);
    watch(session);
    if (user) publish(user);
    publish(start);
    try {
      hub.sendMessage(session.id, goal, [], caller ? { sessionId: caller, via: 'room_dispatch' } : 'user', [goal, evidence,
        mode === 'scout' && '只读调查。用不超过 1500 字总结发现，保留文件路径、行号与依据。',
        mode === 'review' && '独立只读审核当前工作区相对 HEAD 的未提交改动。在最后一条回复中汇总完整评审，待决定项交回 Room，无需向用户提问。',
        mode === 'review' && reviewInstructions.code,
        mode !== 'review' && '仅当任务明确要求回传图片或截图时，可引用本次工作区内已有图片' +
          (mode === 'execute' ? `，也可按需创建本次临时目录并存图：${taskTempDir(start)}` : '') +
          '。在最终回复末尾逐行列出 ATTACHMENT: <图片绝对路径>，最多 5 张。',
        mode === 'execute' && '在已有授权内，若执行范围或方案需要确认，不要发非阻塞异步问答卡。请在最终回复中写明问题和建议，结束本轮，等待答复。',
        mode === 'scout' && provider === 'codex' && '可读取本地文件，也可联网核查任务涉及的接口、数据库和日志。仅执行无副作用的 GET、SELECT 或日志读取，严禁任何写入或状态变更。受沙箱阻塞时，报告具体操作与错误。',
        readonly && provider !== 'codex' && '你没有终端命令执行权限。严禁调用 run_command、Bash 等命令执行工具、写文件或联网。',
        readonly && isAcpProvider(provider) && '可用 read_file / view_file 读文件，list_dir / list_directory 列目录，grep_search 搜索内容、find_by_name 搜索文件名，在整个项目中只读检索。',
        readonly && (provider === 'claude' || provider === 'deepseek') && '可用 Read、Glob、Grep 在整个项目中只读检索。',
        '最终回复自动回到 Room。说明实际结果、验证与未完成项。',
      ].filter(Boolean).join('\n\n'), undefined, { skills });
    } catch (error) {
      hub.failRoomStart(session.id, error);
      throw error;
    }
    return { sessionId: session.id, startedSeq: start.seq };
  }

  function requireReviewIdle(project: Workspace) {
    const reason = hub.repositoryBusyReason(project.path, 'review');
    if (reason) throw new HubError(409, reason);
  }

  async function startWithReviewChanges(project: Workspace, start: (evidence: string) => ReturnType<typeof startTask>) {
    requireReviewIdle(project);
    const release = hub.reserveRoomReview(project.path);
    try {
      return start(await scoutChangesContext(project.path));
    } finally {
      // 成功时 task.started 已持久化，执行任务从这里起检查未结算的审核。
      release();
    }
  }

  function reviewWorkspace() {
    const project = boundWorkspace();
    if (!project) throw new HubError(400, 'Select a project Room for this workflow');
    return project;
  }

  function busyReason() {
    if (tasks.size) return 'This topic has unfinished tasks';
    if (batch || deferred.size) return 'This topic has a pending reply';
    if (membersBusy()) return 'Room members are busy or waiting for a response';
    return null;
  }

  for (const m of store.roomMembers(topicId)) watch(hub.getSession(m.sessionId));
  return {
    roomId, topicId, refreshConfig, documentPermissionFor,
    topicsChanged(id: string) { broadcast({ type: 'room.topics', roomId, topicId: id }); },
    release(members: ReturnType<Store['roomMembers']>) {
      released = true;
      for (const m of members) { unwatch(m.sessionId); hub.releaseRoomMember(m.sessionId); }
    },
    recover() {
      for (const member of store.roomMembers(topicId)) publishReplies(hub.getSession(member.sessionId));
      for (const start of [...tasks.values()]) {
        if (settling.has(start.seq)) continue;
        const session = hub.getSession(start.sessionId!);
        watch(session);
        settleTask(session, start);
      }
      clearBatch();
      wakeLead(latestResult());
    },
    state, config, currentLead, listMemories,
    remember(text: string) {
      return store.createMemory(memoryProjectId(), memoryText(text));
    },
    updateMemory(id: string, text: string) {
      if (!store.updateMemory(memoryProjectId(), id, memoryText(text))) throw new HubError(404, 'Memory not found');
    },
    forget(id: string) {
      if (!store.deleteMemory(memoryProjectId(), id)) throw new HubError(404, 'Memory not found');
    },
    activity: (settings: Settings) => roomActivity({ config: config(settings), ...participants() }),
    busyReason,
    isQuiet: () => !busyReason(),
    taskList: () => [
      ...[...tasks.values()].reverse().map((start) => ({ start, sessionAvailable: true })),
      ...store.recentRoomTasks(topicId),
    ],
    settingsChanged(wasPaused: boolean) {
      refreshConfig();
      notify(roomId, topicId);
      if (wasPaused) wakeLead(latestResult());
    },
    page: (before = Number.MAX_SAFE_INTEGER, limit = 40) => store.roomPage(topicId, before, limit),
    configure({ lead, enabled }: UpdateRoomConfigBody) {
      if (lead && lead !== config().lead) requireNoBatch(true);
      if (lead) requireAvailable(lead);
      enabled?.forEach(requireAvailable);
      store.transaction(() => {
        if (lead) store.setState(stateKey('lead'), lead);
        if (enabled) store.setState(stateKey('enabled'), roomProviders.filter((p) => enabled.includes(p)));
      });
      refreshConfig();
      notify(roomId, topicId, true);
      return config();
    },
    async send({ text, attachmentIds = [], speakers, workflow }: RoomMessageBody): Promise<RoomMessageResponse> {
      if (workflow === 'clarify' && !text.trim() && !attachmentIds.length && store.roomHasConversation(topicId)) text = 'Clarify the current discussion.';
      if (!text.trim() && !attachmentIds.length) throw new HubError(400, 'Message or attachments required');
      if (attachmentIds.length > maxAttachmentsPerMessage) throw new HubError(400, 'Too many attachments');
      let files;
      try { files = attachments.forMessage('room', attachmentIds); }
      catch (error) { throw new HubError(400, (error as Error).message); }
      // 无本地工具的成员也能读用户本轮上传的文本。图片沿用原生图片输入，其他二进制沿用附件路径。
      const excerpts: string[] = [];
      let remaining = 20_000;
      for (const file of files) {
        if (!remaining || file.mimeType.startsWith('image/')) continue;
        const preview = await inspectFile(attachments.pathOf(file), file.name, file.mimeType);
        if (preview.content) {
          const body = preview.content.slice(0, remaining);
          excerpts.push(`[附件 ${JSON.stringify(file.name)}]\n${body}${body.length < preview.content.length || preview.truncated ? '\n[…]' : ''}`);
          remaining -= body.length;
        }
      }
      requireNoBatch();
      const { available, config: { lead, enabled } } = roomOptions();
      const selected = roomSpeakers(text.match(roomMention) ?? [], enabled, available, speakers);
      selected.forEach(requireAvailable);
      if (!lead) throw new HubError(400, 'No available Room providers. Enable a provider in Settings.');
      const ordered = [lead, ...roomProviders.filter((p) => p !== lead)].filter((p) => selected.has(p));
      if (!ordered.length) throw new HubError(400, 'Select or mention a Room member');
      if (selected.has('deepseek') && hub.resolveSessionConfig('deepseek', memberOverrides('deepseek', lead === 'deepseek' ? 'lead' : 'advisor')).model === 'deepseek-v4-pro' && files.some((f) => f.mimeType.startsWith('image/'))) {
        throw new HubError(400, 'DeepSeek Pro does not accept images. Remove the image or deselect DeepSeek.');
      }
      const user = store.appendRoomEntry(topicId, 'user', { text, attachments: files, ...(workflow && { workflow }) });
      publish(user);
      for (const p of ordered) speak(p, user.seq, user, excerpts.join('\n\n'), ordered);
      changed();
      return { seq: user.seq, speakers: ordered };
    },
    async reviewStatus() {
      const project = reviewWorkspace();
      const { files } = await listChanges(project.path);
      const busyReason = hub.repositoryBusyReason(project.path, 'review');
      return { files: files.length, busy: !!busyReason, ...(busyReason && { busyReason }) };
    },
    async review(input: RoomReviewBody) {
      const parsed = roomReviewSchema.safeParse(input);
      if (!parsed.success) throw new HubError(400, parsed.error.issues.map((i) => i.path.join('.') + ' ' + i.message).join(', '));
      const body = parsed.data;
      requireNoBatch();
      const { available, config: roomConfig } = roomOptions();
      if (body.kind === 'review-decide' || body.kind === 'new-project') {
        const lead = roomConfig.lead;
        if (!lead) throw new HubError(400, 'No available Room providers. Enable a provider in Settings.');
        if (membersBusy() || deferred.size) throw new HubError(409, 'Wait for Room members to finish');
        if (body.kind === 'new-project') {
          const project = reviewWorkspace();
          if (!statSync(project.path, { throwIfNoEntry: false })?.isDirectory()) throw new HubError(400, 'Project workspace directory is unavailable');
          if (hub.repositoryBusyReason(project.path)) throw new HubError(409, 'Wait for workspace tasks to finish before starting a new project');
          if (body.reviewer) requireAvailable(body.reviewer);
          const user = store.appendRoomEntry(topicId, 'user', {             text: projectBrief(body), attachments: [], newProject: {
            hasExistingDocs: body.hasExistingDocs, reviewer: body.reviewer,
          } });
          publish(user);
          speak(lead, user.seq, user, projectInstructions(body));
          changed();
          return { seq: user.seq };
        }
        if (tasks.size) throw new HubError(409, 'Wait for Room tasks to finish');
        body.reviewers.forEach(requireAvailable);
        const existing = store.roomHasConversation(topicId);
        if (!existing && !body.question) throw new HubError(400, 'Question required for an empty topic');
        const blind = existing && !!body.blind;
        const text = [body.question || 'Review & decide', body.focus].filter(Boolean).join('\n\n');
        const user = store.appendRoomEntry(topicId, 'user', { text, attachments: [] });
        const blindSessions: string[] = [];
        batch = { cancelled: false, user, lead, pending: new Set(body.reviewers), replies: new Map(), failed: [] };
        store.setState(batchKey(topicId), { blindSessions });
        reviewDeadline = setTimeout(() => {
          for (const member of store.roomMembers(topicId)) {
            if (!batch?.pending.has(member.provider)) continue;
            const session = hub.getSession(member.sessionId);
            unwatch(session.id);
            store.detachRoomMember(session.id);
            errorEntry(session, 'Room review timed out');
            settleReviewer(member.provider);
            void hub.interrupt(session.id).then(() => {
              if (!busy(hub.getSession(session.id))) return hub.releaseRoomMember(session.id);
              const unsubscribe = hub.subscribe(session.id, msg => {
                if (msg.type !== 'event' || msg.event.type !== 'session.status' || busy(hub.getSession(session.id))) return;
                unsubscribe();
                hub.releaseRoomMember(session.id);
              }, () => unsubscribe());
            }).catch(error => console.error('Room review interrupt failed', session.id, error));
          }
          changed();
        }, 10 * 60_000).unref();
        publish(user);
        const history = blind ? coldRoomHistory(store, topicId, user.seq - 1, false, true) : '';
        for (const provider of body.reviewers) {
          try {
            if (!blind) {
              speak(provider, user.seq, user, reviewPrompt(roomId));
              continue;
            }
            const member = store.roomMembers(topicId).find(m => m.provider === provider);
            const session = newMember(provider, 'advisor', member && hub.getSession(member.sessionId));
            blindSessions.push(session.id);
            store.setState(batchKey(topicId), { blindSessions });
            store.syncRoomMember(topicId, provider, session.id, -1);
            try {
              hub.sendMessage(session.id, text, [], 'user', [`你是 MinDeck Room 的 ${providerName[provider]} 盲评参谋。${boundary}`, reviewPrompt(roomId), history, text].filter(Boolean).join('\n\n'), undefined, { attachmentOwner: 'room' });
            } catch (error) {
              hub.failRoomStart(session.id, error);
              throw error;
            }
          } catch (error) {
            if (batch?.pending.has(provider)) publish(store.appendRoomEntry(topicId, 'error', { message: providerName[provider] + ': ' + String(error) }));
            settleReviewer(provider);
          }
        }
        changed();
        return { seq: user.seq };
      }
      const { kind, provider: selected, focus } = body;
      const role = kind === 'code' ? hub.settings().reviewer : undefined;
      const provider = selected ?? role?.provider ?? defaultRoomReviewer(available);
      if (!provider) throw new HubError(400, 'No available Room providers. Enable a provider in Settings.');
      requireAvailable(provider);
      const title = reviewTitles[kind];
      const text = [title + ' · ' + providerName[provider], focus?.trim()].filter(Boolean).join('\n\n');
      const project = reviewWorkspace();
      const goal = kind === 'code' ? focus?.trim() || title : [reviewInstructions[kind], focus?.trim()].filter(Boolean).join('\n\n');
      const start = (evidence?: string) => {
        requireNoBatch();
        if (reviewWorkspace().path !== project.path) throw new HubError(409, 'The project workspace changed');
        if (kind === 'simplify') requireReviewIdle(project);
        requireAvailable(provider);
        return startTask(project, { mode: kind === 'code' ? 'review' : 'scout', title, goal, provider }, { intent: text, evidence, role });
      };
      if (kind === 'code' && provider !== 'codex') return startWithReviewChanges(project, start);
      if (kind === 'simplify' && isAcpProvider(provider)) {
        requireReviewIdle(project);
        const { entries } = await listEntries(project.path, '');
        return start('项目入口路径：\n' + entries.map(e => e.path).join('\n'));
      }
      return start();
    },
    async interrupt(provider?: RoomProvider) {
      if (batch && (!provider || batch.pending.has(provider))) batch.cancelled = true;
      if (provider) deferred.delete(provider);
      else deferred.clear();
      await Promise.all(store.roomMembers(topicId).filter((m) => (!provider || provider === m.provider) && busy(hub.getSession(m.sessionId))).map((m) => hub.interrupt(m.sessionId)));
      return { ok: true };
    },
    steer(caller: string, sessionId: string, message: string) {
      requireNoBatch();
      const lead = store.getSession(caller);
      if (!boundWorkspace() || lead?.roomKind !== 'lead' || lead.roomId !== roomId || lead.topicId !== topicId ||
          currentLead()?.sessionId !== caller) throw new HubError(403, 'Only the current project Room lead can steer');
      if (!message.trim() || message.includes('\0') || isCompactCommand(message.trimStart())) throw new HubError(400, 'Provide a non-empty task clarification, not a command');
      const task = tasks.get(sessionId);
      const worker = store.getSession(sessionId);
      if (!task || !worker || worker.roomId !== roomId || worker.topicId !== topicId ||
          worker.roomStartedSeq !== task.seq || settling.has(task.seq) ||
          (worker.roomKind !== 'scout' && worker.roomKind !== 'execute') || task.payload.mode !== worker.roomKind ||
          !task.payload.dispatchedByLead) {
        throw new HubError(403, 'Only open scout or execute assignments dispatched by this Room topic can be steered');
      }
      if (worker.status !== 'running' || worker.archivedAt || hub.pendingRequests(sessionId).length) {
        throw new HubError(409, 'Worker must be running without pending requests');
      }
      hub.sendMessage(sessionId, message, [], { sessionId: caller, via: 'room_steer' });
      store.setState(steerKey(task.seq), true);
      const turnSeq = store.latestEvent(caller, 'turn.started')?.seq;
      if (turnSeq !== undefined) store.setState(`room.${topicId}.lastDispatch.${lead.provider}`, { sessionId: caller, turnSeq });
      return { sessionId, startedSeq: task.seq, submitted: true, note: 'Delivery and execution are not guaranteed. There may be no separate callback.' };
    },
    async dispatch(caller: string, { sessionId, workspace, mode, goal, title, skills, provider: selected }: RoomDispatchBody) {
      if (roomId === globalRoomId) throw new HubError(403, 'Only project Rooms can dispatch');
      requireNoBatch();
      const lead = currentLead();
      if (lead?.sessionId !== caller || store.getSession(caller)?.roomKind !== 'lead') throw new HubError(403, 'Only the current Room lead can dispatch');
      if (sessionId !== undefined && mode === 'review') throw new HubError(400, 'Review requires a fresh session; omit sessionId');
      const project = workspace === undefined ? boundWorkspace() : store.getWorkspaceByPath(workspace);
      if (!project) throw new HubError(400, 'Select a registered workspace');
      const settings = hub.settings();
      const role = mode === 'review' ? settings.reviewer : settings.room.worker ?? defaultRoomWorker;
      const provider = selected ?? role.provider;
      requireAvailable(provider);
      const turnSeq = store.latestEvent(caller, 'turn.started')?.seq;
      const start = (evidence?: string) => {
        const result = startTask(project, { sessionId, mode, goal, title, provider, skills }, { caller, role, evidence });
        if (turnSeq !== undefined) store.setState((`room.${topicId}.lastDispatch.${lead.provider}`), { sessionId: caller, turnSeq });
        return result;
      };
      if (mode !== 'review' || provider === 'codex') return start();
      const callerStatus = hub.getSession(caller).status;
      return startWithReviewChanges(project, evidence => {
        requireNoBatch();
        if (currentLead()?.sessionId !== caller ||
            store.latestEvent(caller, 'turn.started')?.seq !== turnSeq || hub.getSession(caller).status !== callerStatus ||
            store.getWorkspace(project.id)?.path !== project.path) throw new HubError(409, 'Room or workspace changed during review preparation');
        return start(evidence);
      });
    },
    subscribe(afterSeq: number, send: (msg: RoomServerMessage) => void) {
      for (const entry of store.roomAfter(topicId, afterSeq)) send({ type: 'room.entry', entry });
      send({ type: 'room.state', state: state() });
      listeners.add(send);
      return () => { listeners.delete(send); };
    },
    async close() {
      released = true;
      documentPermission = undefined;
      if (batch) clearBatch();
      deferred.clear();
      for (const stop of watched.values()) stop();
      watched.clear();
      listeners.clear();
      await Promise.all(settling.values());
    },
  };
}

export function createRooms(store: Store, hub: Hub, attachments: AttachmentStore, dir: string) {
  const rooms = new Map<string, ReturnType<typeof createRoom>>();
  function notify(roomId: string, topicId: string, configChanged = false) {
    for (const other of rooms.values()) {
      if (other.roomId !== roomId || other.topicId === topicId) continue;
      if (configChanged) other.refreshConfig();
      other.topicsChanged(topicId);
    }
  }
  function requireRoom(roomId: string) {
    if (roomId !== globalRoomId && (typeof roomId !== 'string' || !store.getWorkspace(roomId))) throw new HubError(404, 'Room not found');
  }
  function get(roomId: string = globalRoomId, selected?: string) {
    requireRoom(roomId);
    const cached = selected ? rooms.get(selected) : undefined;
    if (cached?.roomId === roomId) return cached;
    const topics = store.activeTopics(roomId);
    const topicId = selected ?? topics.at(-1)!.id;
    if (!topics.some(t => t.id === topicId)) throw new HubError(404, 'Topic not found');
    let room = rooms.get(topicId);
    if (!room) {
      room = createRoom(store, hub, attachments, dir, roomId, topicId, notify);
      rooms.set(topicId, room);
    }
    return room;
  }
  const noticeTarget: RoomNoticeResolver = (session, kind) => {
    const roomId = session.roomId ?? globalRoomId;
    const worker = session.roomKind === 'scout' || session.roomKind === 'execute';
    if (worker && (kind === 'completed' || kind === 'error')) return;
    if (kind === 'completed' && !rooms.get(session.topicId ?? roomId)?.isQuiet()) return;
    const name = roomId === globalRoomId ? 'Global Room' : store.getWorkspace(roomId)?.alias ?? roomId;
    const title = kind === 'completed' ? name : `${name} · ${providerName[session.provider]}`;
    const topicId = session.topicId ?? roomId;
    return { key: `room:${roomId}:${topicId}`, path: roomPath(roomId, topicId), roomId, title };
  };
  hub.setRoomNoticeResolver(noticeTarget);
  const roomIds = () => [globalRoomId, ...store.listWorkspaces().map((w) => w.id)];
  function markPastResultsDelivered(topicId: string) {
    const lastResult = store.lastRoomResultSeq(topicId);
    if (lastResult) store.setState(`room.${topicId}.lastDeliveredResult`, lastResult);
  }
  return {
    get,
    requireIdle(roomId: string) {
      for (const room of rooms.values()) {
        if (room.roomId === roomId && !room.isQuiet()) throw new HubError(409, 'Finish or stop pending work in the project Room first.');
      }
    },
    releaseWorkspace(roomId: string) {
      for (const room of rooms.values()) {
        if (room.roomId !== roomId) continue;
        room.release(store.roomMembers(room.topicId));
        void room.close();
        rooms.delete(room.topicId);
      }
    },
    closedTopics(roomId: string) {
      requireRoom(roomId);
      return store.closedTopics(roomId);
    },
    restore(roomId: string, topicId: string) {
      requireRoom(roomId);
      const restored = store.transaction(() => {
        const status = store.topicStatus(roomId, topicId);
        if (!status) throw new HubError(404, 'Topic not found');
        if (status === 'active') return false;
        store.restoreTopic(roomId, topicId);
        markPastResultsDelivered(topicId);
        return true;
      });
      if (restored) notify(roomId, topicId);
      return { id: topicId };
    },
    add(roomId: string) {
      get(roomId);
      const id = store.newTopic(roomId);
      notify(roomId, id);
      return { id };
    },
    fork(roomId: string, topicId: string, seq: number) {
      get(roomId, topicId);
      const id = store.transaction(() => {
        const fork = store.forkTopic(roomId, topicId, seq);
        if (!fork) throw new HubError(400, 'Choose a user message or completed reply in this topic');
        markPastResultsDelivered(fork);
        return fork;
      });
      notify(roomId, id);
      return { id };
    },
    remove(roomId: string, id: string | undefined, replace: boolean) {
      const room = get(roomId, id);
      const reason = room.busyReason();
      if (reason) throw new HubError(409, reason);
      const members = store.roomMembers(room.topicId);
      const next = store.transaction(() => {
        store.closeTopic(room.topicId);
        if (replace) return store.newTopic(roomId);
        return store.activeTopics(roomId).at(-1)!.id;
      });
      room.release(members);
      room.topicsChanged(room.topicId);
      notify(roomId, room.topicId);
      room.close();
      rooms.delete(room.topicId);
      return { id: next };
    },
    list(): RoomSummary[] {
      const settings = hub.settings();
      const summary = (workspace: Workspace | null): RoomSummary => {
        const roomId = workspace?.id ?? globalRoomId;
        const rows = store.activeTopics(roomId).map(t => {
          const room = get(roomId, t.id);
          const history = store.roomHistorySummary(t.id);
          const topic = { id: t.id, title: t.title, busy: !room.isQuiet(), unread: store.topicUnread(t.id, t.readSeq) };
          return { topic, history, activity: room.activity(settings) };
        });
        const latest = rows.reduce((a, b) => a.history.lastSeq >= b.history.lastSeq ? a : b);
        const activity = { ...latest.activity };
        for (const key of ['running', 'leadReplying'] as const) activity[key] = rows.some(r => r.activity[key]);
        for (const key of ['taskCount', 'pendingCount', 'approvals', 'questions'] as const) activity[key] = rows.reduce((n, r) => n + r.activity[key], 0);
        activity.firstTask = rows.find(r => r.activity.firstTask)?.activity.firstTask ?? null;
        activity.pendingTaskTitle = rows.find(r => r.activity.pendingTaskTitle)?.activity.pendingTaskTitle ?? null;
        return { roomId, workspace, ...activity, ...latest.history, topics: rows.map(r => r.topic), unread: rows.reduce((n, r) => n + r.topic.unread, 0) };
      };
      const projects = store.listWorkspaces().map(summary);
      return [summary(null), ...projects.sort((a, b) => (b.lastEntryAt ?? '').localeCompare(a.lastEntryAt ?? ''))];
    },
    recover() { for (const roomId of roomIds()) for (const t of store.activeTopics(roomId)) get(roomId, t.id).recover(); },
    settingsChanged(wasPaused: boolean) { for (const room of rooms.values()) room.settingsChanged(wasPaused); },
    async close() { await Promise.all(Array.from(rooms.values(), room => room.close())); },
  };
}
