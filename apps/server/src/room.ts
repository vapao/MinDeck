import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { maxAttachmentsPerMessage, roomProviders, type RoomConfig, type RoomDispatchBody, type RoomEntry, type RoomMessageBody, type RoomMessageResponse, type RoomProvider, type RoomServerMessage, type RoomState, type Session } from '@mindeck/shared';
import { HubError, type createHub } from './hub';
import type { Store } from './store/db';
import { boundedContext } from './review';
import { inspectFile } from './output-files';
import type { AttachmentStore } from './store/attachments';

type Hub = ReturnType<typeof createHub>;
export type Room = ReturnType<typeof createRoom>;
const busy = (s: Session) => s.status === 'running' || s.status === 'waiting_user';
const noRepeat = '以自己的身份独立发言。已有其他模型发言时，跳过共识，只补充遗漏、反例或替代方案。';
const leadRole = '你是 MinDeck Room 的 Codex 主力。具体项目的调查与修改都通过 room_dispatch 派到已注册项目。收到任务结果时核对用户要求和已有证据，向群聊简明汇报。';
const advisorRole = '你是 MinDeck Room 的 Claude 参谋。根据群聊、附件与探路摘要讨论方案。';

function context(entries: Iterable<RoomEntry>, maxCount?: number, ownSessionId?: string) {
  return boundedContext(entries, (entry) => {
    if (entry.kind === 'assistant' && entry.sessionId === ownSessionId) return;
    let text: string;
    if (entry.kind === 'user') text = [entry.payload.text, ...entry.payload.attachments.map((a) => `[附件 ${a.name}]`)].join('\n');
    else if (entry.kind === 'assistant') text = entry.payload.text;
    else if (entry.kind === 'task.completed') text = JSON.stringify({ sessionId: entry.sessionId, ...entry.payload });
    else return;
    const header = `[#${entry.seq} ${entry.kind}${entry.provider ? ' ' + entry.provider : ''}]`;
    return { seq: entry.seq, header, text };
  }, maxCount);
}

export function createRoom(store: Store, hub: Hub, attachments: AttachmentStore, dir: string) {
  // 正在发言或等待审批时不能关原生线程。待换线程的输入保留各自的截止 seq，交付后才推进游标。
  const deferred = new Map<RoomProvider, Array<() => void>>();
  const listeners = new Set<(msg: RoomServerMessage) => void>();
  const watched = new Map<string, () => void>();
  const tasks = new Map(store.openRoomTasks().map((entry) => [entry.sessionId!, entry]));
  const config = (): RoomConfig => ({ lead: 'codex', enabled: store.getState<RoomProvider[]>('room.enabled') ?? ['codex'] });
  const broadcast = (msg: RoomServerMessage) => { for (const listener of listeners) listener(msg); };
  const publish = (entry: RoomEntry) => broadcast({ type: 'room.entry', entry });
  function state(): RoomState {
    const cursors = store.roomMembers();
    const members = Object.fromEntries(cursors.map((m) => [m.provider, hub.getSession(m.sessionId)]));
    const workers = [...tasks.keys()].map((id) => store.getSession(id)).filter((s): s is Session => !!s);
    const pendingRequests = [...cursors.map((m) => m.sessionId), ...tasks.keys()].flatMap(store.pendingBySession);
    return { config: config(), members, tasks: workers, pendingRequests };
  }
  const changed = () => { if (listeners.size) broadcast({ type: 'room.state', state: state() }); };
  const unwatch = (id: string) => { watched.get(id)?.(); watched.delete(id); };
  const actualModel = (s: Session) => (store.latestEvent(s.id, 'session.resumed') ?? store.latestEvent(s.id, 'session.started'))?.payload.model ?? s.model;
  function errorEntry(session: Session, error: unknown) {
    publish(store.appendRoomEntry('error', { message: error instanceof Error ? error.message : String(error) }, session, actualModel(session)));
  }

  function shouldRotate(s: Session, overflow: boolean) {
    const defaults = hub.resolveSessionConfig(s.provider, {});
    const active = new Date(s.updatedAt);
    const now = new Date();
    return !s.providerSessionId || s.status === 'error' || overflow || s.model !== defaults.model || s.effort !== defaults.effort ||
      now.getTime() - active.getTime() > 6 * 3600_000 || now.toDateString() !== active.toDateString() ||
      (hub.contextTokens(s.id) ?? store.latestEvent(s.id, 'context.updated')?.payload.tokens ?? 0) >= 80_000 ||
      store.latestEvent(s.id, 'turn.completed')?.payload.reason === 'interrupted';
  }

  function speak(provider: RoomProvider, through: number, user?: RoomEntry<'user'>, fileText = '') {
    const member = store.roomMembers().find((m) => m.provider === provider);
    let session = member && hub.getSession(member.sessionId);
    const previous = member?.lastSyncedSeq ?? 0;
    const cutoff = user ? through - 1 : through;
    const delta = context(store.roomContext(previous, cutoff), 30, session?.id);
    const overflow = delta.cursor !== undefined || (!!user && (delta.count >= 30 || delta.text.length + user.payload.text.length > 20_000));
    const cold = !session || shouldRotate(session, overflow);
    if (deferred.has(provider) || (session && cold && (busy(session) || hub.pendingRequests(session.id).length))) {
      const pending = deferred.get(provider) ?? [];
      pending.push(() => speak(provider, through, user, fileText));
      deferred.set(provider, pending);
      return;
    }
    if (!session || cold) {
      if (session) { unwatch(session.id); hub.releaseRoomMember(session.id); }
      const cwd = resolve(dir, provider === 'codex' ? 'lead' : 'advisors/claude');
      mkdirSync(cwd, { recursive: true });
      session = hub.createSession(provider, cwd, { roomKind: provider === 'codex' ? 'lead' : 'advisor', permissionMode: 'approval' });
      store.setSessionTitle(session.id, `Room · ${provider}`);
      store.syncRoomMember(provider, session.id, 0);
      watch(session);
    }
    const target = session;
    const history = cold ? context(store.roomContext(0, cutoff)).text : delta.text;
    const request = user ? `[用户 #${through}] ${user.payload.text}` : `请核对第 ${through} 条任务结果并向用户收尾。`;
    const prompt = [
      cold && (provider === 'codex' ? leadRole : advisorRole), noRepeat,
      '以下按序号区分用户发言、模型建议与后台任务结果。', history,
      ...[...tasks.values()].filter((t) => t.seq <= through).map((t) => `[任务 #${t.seq} 进行中] ${t.payload.alias} · ${t.payload.title}`),
      request, fileText,
    ].filter(Boolean).join('\n\n');
    try {
      hub.sendMessage(target.id, user?.payload.text ?? request, user?.payload.attachments.map((a) => a.id) ?? [],
        user ? 'user' : 'agent', prompt, undefined, 'room');
      store.syncRoomMember(provider, target.id, through);
    } catch (error) {
      if (!busy(target) && busy(hub.getSession(target.id))) hub.failRoomStart(target.id, error);
      else errorEntry(target, error);
    }
  }

  function finish(start: RoomEntry<'task.started'>, session: Session, outcome: 'completed' | 'interrupted' | 'failed', summary: string) {
    const { mode, workspace, alias } = start.payload;
    const end = store.appendRoomEntry('task.completed', { mode, workspace, alias, startedSeq: start.seq, outcome, summary: summary.slice(-6000) }, session, actualModel(session));
    tasks.delete(session.id);
    unwatch(session.id);
    publish(end);
    changed();
    // 回调按 Room 当前成员游标投递，派工时的 Lead 可能已经换过线程。
    speak('codex', end.seq);
  }

  function settleTask(session: Session, start: RoomEntry<'task.started'>) {
    if (busy(session)) return;
    const from = store.latestEvent(session.id, 'turn.started')?.seq ?? 0;
    const events = store.eventsAfter(session.id, from);
    const end = events.findLast((e) => e.type === 'turn.completed' || e.type === 'turn.failed' || e.type === 'error');
    const outcome = end?.type === 'turn.completed' ? end.payload.reason : end ? 'failed' : 'interrupted';
    if (outcome === 'completed' && hub.pendingRequests(session.id).length) return;
    const reply = events.findLast((e) => e.type === 'message.completed')?.payload.text ?? '';
    finish(start, session, outcome, end?.type === 'error' || end?.type === 'turn.failed' ? end.payload.message : reply);
  }

  function publishReplies(s: Session) {
    // message.completed 已在 Hub 落库。进程在轮末发布前退出时，可从同一段事件幂等补齐。
    const from = store.latestEvent(s.id, 'turn.started')?.seq;
    if (from === undefined) return;
    const events = store.eventsAfter(s.id, from);
    const replies = events.filter((e) => e.type === 'message.completed');
    const end = events.findLast((e) => e.type === 'turn.completed');
    for (const reply of replies) {
      if (store.hasRoomReply(s.id, reply.payload.messageId)) continue;
      const stats = reply === replies.at(-1) ? end?.payload : undefined;
      publish(store.appendRoomEntry('assistant', { ...reply.payload, durationMs: stats?.durationMs ?? null, costUsd: stats?.costUsd ?? null }, s, actualModel(s)));
    }
  }

  function watch(s: Session) {
    if (watched.has(s.id)) return;
    const member = s.roomKind === 'lead' || s.roomKind === 'advisor';
    const stop = hub.subscribe(s.id, (msg) => {
      if (msg.type === 'message.delta') {
        if (member) broadcast({ type: 'room.delta', provider: s.provider as RoomProvider, messageId: msg.messageId, text: msg.text });
        return;
      }
      const e = msg.event;
      if (member && (e.type === 'turn.completed' || e.type === 'turn.failed' || e.type === 'error')) {
        publishReplies(s);
        if (e.type !== 'turn.completed') errorEntry(s, e.payload.message);
      }
      if (e.type === 'session.status' || e.type.startsWith('approval.') || e.type.startsWith('user_input.')) {
        const task = tasks.get(s.id);
        if (task && e.type === 'session.status') settleTask(hub.getSession(s.id), task);
        if (task && e.type === 'user_input.resolved' && e.payload.answers === null && hub.getSession(s.id).status === 'idle' && !hub.pendingRequests(s.id).length) {
          finish(task, s, 'interrupted', 'Question dismissed');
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
      if (member) deferred.delete(s.provider as RoomProvider);
      const task = tasks.get(s.id);
      if (task) finish(task, s, 'interrupted', 'Session deleted');
      unwatch(s.id);
      changed();
    });
    watched.set(s.id, stop);
  }

  for (const m of store.roomMembers()) watch(hub.getSession(m.sessionId));
  return {
    recover() {
      for (const member of store.roomMembers()) publishReplies(hub.getSession(member.sessionId));
      for (const start of [...tasks.values()]) {
        const session = hub.getSession(start.sessionId!);
        watch(session);
        settleTask(session, start);
      }
      const resultSeq = store.lastRoomResultSeq();
      const lead = store.roomMembers().find((m) => m.provider === 'codex');
      if (resultSeq > (lead?.lastSyncedSeq ?? 0)) speak('codex', resultSeq);
    },
    state,
    page: (before = Number.MAX_SAFE_INTEGER, limit = 80) => store.roomPage(before, limit),
    configure(enabled: RoomProvider[]) {
      store.setState('room.enabled', roomProviders.filter((p) => enabled.includes(p)));
      changed();
      return config();
    },
    async send({ text, attachmentIds = [], speakers }: RoomMessageBody): Promise<RoomMessageResponse> {
      if (!text.trim() && !attachmentIds.length) throw new HubError(400, 'Message or attachments required');
      if (attachmentIds.length > maxAttachmentsPerMessage) throw new HubError(400, 'Too many attachments');
      const selected = new Set([...config().enabled, ...(speakers ?? [])]);
      for (const m of text.matchAll(/(?:^|\s)@(codex|claude)(?![a-z0-9_-])/gi)) selected.add(m[1]!.toLowerCase() as RoomProvider);
      const ordered = roomProviders.filter((p) => selected.has(p));
      if (!ordered.length) throw new HubError(400, 'Select or mention a Room member');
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
      const user = store.appendRoomEntry('user', { text, attachments: files });
      publish(user);
      for (const p of ordered) speak(p, user.seq, user, excerpts.join('\n\n'));
      changed();
      return { seq: user.seq, speakers: ordered };
    },
    async interrupt(provider?: RoomProvider) {
      if (provider) deferred.delete(provider);
      else deferred.clear();
      await Promise.all(store.roomMembers().filter((m) => (!provider || provider === m.provider) && busy(hub.getSession(m.sessionId))).map((m) => hub.interrupt(m.sessionId)));
      return { ok: true };
    },
    dispatch(caller: string, { workspace, mode, goal, title, provider = 'codex' }: RoomDispatchBody) {
      if (!store.roomMembers().some((m) => m.provider === 'codex' && m.sessionId === caller)) throw new HubError(403, 'Only the current Room lead can dispatch');
      if (mode === 'scout' && provider !== 'codex') throw new HubError(400, 'Scout requires Codex');
      const project = store.getWorkspaceByPath(workspace);
      if (!project) throw new HubError(400, 'Select a registered workspace');
      if (provider === 'deepseek' && !hub.settings().deepseek.apiKeyConfigured) throw new HubError(400, 'Configure the DeepSeek API key first');
      const start = store.transaction(() => {
        const session = hub.createSession(provider, workspace, { parentId: caller, roomKind: mode, ...(mode === 'scout' && { permissionMode: 'approval' }) });
        const label = title?.trim() || goal.slice(0, 80);
        const entry = store.appendRoomEntry('task.started', { mode, workspace, alias: project.alias, title: label, goal }, session);
        store.linkRoomTask(session.id, entry.seq);
        store.setSessionTitle(session.id, label);
        return entry;
      });
      const session = hub.getSession(start.sessionId!);
      tasks.set(session.id, start);
      watch(session);
      publish(start);
      try {
        hub.sendMessage(session.id, goal, [], { sessionId: caller }, [goal,
          mode === 'scout' && '只读调查。用不超过 1500 字总结发现，保留文件路径、行号与依据。',
          '最终回复自动回到 Room。说明实际结果、验证与未完成项。',
        ].filter(Boolean).join('\n\n'));
      } catch (error) {
        hub.failRoomStart(session.id, error);
        throw error;
      }
      return { sessionId: session.id, startedSeq: start.seq };
    },
    subscribe(afterSeq: number, send: (msg: RoomServerMessage) => void) {
      for (const entry of store.roomAfter(afterSeq)) send({ type: 'room.entry', entry });
      send({ type: 'room.state', state: state() });
      listeners.add(send);
      return () => { listeners.delete(send); };
    },
    close() {
      deferred.clear();
      for (const stop of watched.values()) stop();
      watched.clear();
      listeners.clear();
    },
  };
}
