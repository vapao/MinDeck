import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, unlinkSync, symlinkSync, truncateSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { maxAttachmentBytes, providerIds, roomMention, scheduleRunStatus, type ApprovalDecision, type PendingRequestBody, type UsageInfo, type RoomPayloads, type RoomServerMessage, type ServerMessage } from '@mindeck/shared';
import { geminiRoomPermission } from '../providers/gemini';
import { quotaWindows } from '../providers/gemini/quota';
import { createSkillLibrary } from '../skills';
import { createHub } from '../hub';
import { createMcpServer, mindeckMcpFor } from '../mcp';
import { claudeRoomPermission, claudeToolOptions } from '../providers/claude';
import { codexPolicy, codexToolConfig, restrictedCodexRequest, verifyCodexPolicy } from '../providers/codex';
import type { OutgoingMessage, StartOptions } from '../providers/types';
import { createPush } from '../push';
import { coldRoomHistory, createRoom, createRooms } from '../room';
import { taskTempDir } from '../room-artifacts';
import { createScheduler } from '../schedules';
import { createServices } from '../services';
import { createAttachmentStore } from '../store/attachments';
import { openStore } from '../store/db';
import { uploadStream } from './upload-stream';

function fixture(t: TestContext, readQuota: () => Promise<UsageInfo[]> = async () => [], diskRoot?: string) {
  const root = diskRoot ?? mkdtempSync(join(tmpdir(), 'mindeck-room-'));
  const project = join(root, 'project');
  const store = openStore(diskRoot ? join(root, 'hub.db') : ':memory:');
  if (!store.getWorkspace('w')) store.createWorkspace({ id: 'w', path: project, alias: 'Project', createdAt: new Date().toISOString() });
  const attachments = createAttachmentStore(store, join(root, 'uploads'));
  const live = new Map<string, { options: StartOptions; sent: OutgoingMessage[] }>();
  const start = (options: StartOptions) => {
    const id = options.mindeckMcp.headers['x-mindeck-session'];
    const sent: OutgoingMessage[] = [];
    live.set(id, { options, sent });
    return {
      send(message: OutgoingMessage) {
        if (!sent.length) options.onEvent({ type: 'session.started', payload: { providerSessionId: id, model: 'actual-model' } });
        sent.push(message);
      },
      async interrupt() { options.onEvent({ type: 'turn.completed', payload: { reason: 'interrupted', durationMs: 10, costUsd: 0 } }); },
      close() { live.delete(id); },
    };
  };
  const push = createPush(store);
  const skills = createSkillLibrary(join(root, 'skills'));
  const hub = createHub(store, attachments, (id) => mindeckMcpFor('http://localhost:0/mcp', id), push,
    { codex: start, claude: start, deepseek: start, gemini: start, 'agy-claude': start }, readQuota, skills);
  const rooms = createRooms(store, hub, attachments, join(root, 'room'));
  const room = rooms.get();
  const services = createServices(store, join(root, 'logs'));
  async function connect(id: string) {
    const client = new Client({ name: 'test', version: '0' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const server = createMcpServer(hub, store, services, createScheduler(store, hub), id, new AbortController().signal, rooms);
    await server.connect(b);
    await client.connect(a);
    t.after(() => client.close());
    return client;
  }
  const reply = (id: string, text: string) => {
    const { onEvent } = live.get(id)!.options;
    onEvent({ type: 'message.completed', payload: { messageId: randomUUID(), text } });
    onEvent({ type: 'turn.completed', payload: { reason: 'completed', durationMs: 25, costUsd: 0 } });
  };
  t.after(async () => { await setImmediate(); await rooms.close(); hub.close(); store.close(); if (!diskRoot) rmSync(root, { recursive: true, force: true }); });
  return { store, hub, rooms, room, live, reply, project, root, attachments, connect, push, skills };
}

test('Room mentions distinguish file paths from names followed by punctuation', () => {
  const text = '@codex/file @claude.md @all/path @gemini.2 @claude.文档 x@codex @all-tools';
  assert.deepEqual(text.match(roomMention) ?? [], []);
  assert.deepEqual('请看 @codex. @Claude，确认 @all。\n@agy-claude @Gemini'.match(roomMention),
    ['@codex', '@Claude', '@all', '@agy-claude', '@Gemini']);
});

function watchNotices(push: ReturnType<typeof createPush>) {
  const notices: Extract<ServerMessage, { type: 'notice' }>[] = [];
  push.presence({ send: (frame) => notices.push(JSON.parse(frame)) }, { device: 'desktop', foreground: true, locked: false }, undefined);
  return notices;
}

test('worker decisions go to the dispatching Room; only the final Lead reply announces completion', async (t) => {
  const { rooms, store, hub, live, reply, project, push } = fixture(t);
  const notices = watchNotices(push);
  const roomId = '项目 A';
  store.createWorkspace({ id: roomId, path: join(project, 'a'), alias: 'Alpha', createdAt: new Date().toISOString() });
  const room = rooms.get(roomId);
  await room.send({ text: 'inspect and execute' });
  const lead = room.state().members.codex!;
  const scout = await room.dispatch(lead.id, { mode: 'scout', goal: 'inspect' });
  const worker = await room.dispatch(lead.id, { mode: 'execute', workspace: project, provider: 'claude', goal: 'execute elsewhere' });
  reply(lead.id, 'dispatched');
  const approval = hub.createPending(worker.sessionId, { kind: 'approval', toolName: 'Edit', input: { file_path: 'app.ts' }, toolUseId: 'edit',
    suggestions: [], sessionAllowPatterns: [] }, new AbortController().signal);
  const target = { type: 'notice', key: 'room:项目 A:项目 A', path: '/room/%E9%A1%B9%E7%9B%AE%20A?topic=%E9%A1%B9%E7%9B%AE%20A', roomId };
  assert.deepEqual(notices, [{ ...target, sessionId: worker.sessionId, kind: 'waiting', title: '⏳ Alpha · Claude', body: 'Edit app.ts' }]);
  hub.resolvePending(room.state().pendingRequests[0].id, { kind: 'approval', decision: 'allow_once' });
  await approval;
  reply(scout.sessionId, 'scouted');
  reply(lead.id, 'one result');
  live.get(worker.sessionId)!.options.onEvent({ type: 'turn.failed', payload: { message: 'worker failed' } });
  assert.equal(notices.length, 1);
  reply(lead.id, 'final result');
  await setImmediate();
  assert.deepEqual(notices.slice(1), [{ ...target, sessionId: lead.id, kind: 'completed', title: '✅ Alpha', body: 'final result' }]);
});

test('Room list pins Global, orders active projects, and tracks replies separately from topic previews', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) });
  const { rooms, store, project } = fixture(t);
  for (const id of ['older', 'empty']) {
    t.mock.timers.tick(1000);
    store.createWorkspace({ id, alias: id, path: join(project, id), createdAt: new Date().toISOString() });
  }
  const ids = () => rooms.list().map((r) => r.roomId);
  const summary = () => rooms.list().find((r) => r.roomId === 'w')!;
  assert.deepEqual(ids(), ['global', 'w', 'older', 'empty']);
  const start = store.appendRoomEntry('w', 'task.started', { mode: 'execute', workspace: project, alias: 'Project', title: 'Audit', goal: 'Check' });
  assert.equal(summary().lastPreview, 'Audit');
  t.mock.timers.tick(1000);
  store.appendRoomEntry('older', 'error', { message: 'Unavailable' });
  assert.deepEqual(ids(), ['global', 'older', 'w', 'empty']);
  t.mock.timers.tick(1000);
  const reply = store.appendRoomEntry('w', 'assistant', { text: '## **Checked**\n- [release](https://example.org)   `build_id`',
    messageId: 'm', durationMs: null, costUsd: null });
  assert.equal(summary().lastPreview, 'Checked release build_id');
  const user = store.appendRoomEntry('w', 'user', { text: 'Follow up', attachments: [] });
  assert.equal(summary().lastSeq, user.seq);
  assert.equal(summary().lastPreview, 'Follow up');
  assert.equal(summary().lastNonUserSeq, reply.seq);
  const late = store.appendRoomEntry('w', 'task.completed', { ...start.payload, startedSeq: start.seq, outcome: 'failed', summary: 'Old failure' });
  assert.equal(summary().lastNonUserSeq, late.seq);
  assert.equal(summary().lastPreview, 'Old failure');
  const error = store.appendRoomEntry('w', 'error', { message: 'a'.repeat(300) });
  assert.equal(summary().lastNonUserSeq, error.seq);
  assert.equal(summary().lastPreview, 'a'.repeat(119) + '…');
});

test('Room summaries find every non-user kind across trailing user entries', (t) => {
  const { store, project } = fixture(t);
  const task = { mode: 'execute', workspace: project, alias: 'Project', title: 'task.started', goal: 'Check' } as const;
  const start = store.appendRoomEntry('w', 'task.started', task);
  const payloads = {
    assistant: { text: 'assistant', messageId: 'reply', durationMs: null, costUsd: null },
    'task.started': task,
    'task.completed': { ...task, startedSeq: start.seq, outcome: 'completed', summary: 'task.completed' },
    error: { message: 'error' },
  } satisfies Omit<RoomPayloads, 'user'>;
  for (const kind of Object.keys(payloads) as (keyof typeof payloads)[]) {
    const entry = store.appendRoomEntry('w', kind, payloads[kind]);
    store.appendRoomEntry('w', 'user', { text: 'next', attachments: [] });
    store.appendRoomEntry('global', 'error', { message: 'another room' });
    assert.equal(store.roomHistorySummary('w').lastNonUserSeq, entry.seq, kind);
  }
});

test('Room list reports the current Lead, workers and requests on their dispatching Room', async (t) => {
  const { rooms, hub, project, reply } = fixture(t);
  const room = rooms.get('w');
  const summary = () => rooms.list()[1];
  await room.send({ text: 'Check the release' });
  const lead = room.state().members.codex!;
  assert.equal(summary().lead, 'codex');
  assert.equal(summary().leadReplying, true);
  const worker = await room.dispatch(lead.id, { workspace: project, mode: 'scout', title: 'Review release', goal: 'Inspect' });
  await room.dispatch(lead.id, { workspace: project, mode: 'execute', goal: 'Build' });
  reply(lead.id, 'Dispatched');
  assert.equal(summary().leadReplying, false);
  assert.equal(summary().running, true);
  assert.equal(summary().taskCount, 2);
  assert.deepEqual(summary().firstTask, { mode: 'scout', title: 'Review release', status: 'running' });
  const decision = hub.createPending(worker.sessionId, { kind: 'approval', toolName: 'Read', input: {}, toolUseId: 'read',
    suggestions: [], sessionAllowPatterns: [] }, new AbortController().signal);
  hub.fileQuestion(worker.sessionId, { question: 'Proceed?', options: [], multiSelect: false });
  const waiting = summary();
  assert.equal(waiting.approvals, 1);
  assert.equal(waiting.questions, 1);
  assert.equal(waiting.pendingCount, 2);
  assert.equal(waiting.firstTask?.status, 'waiting_user');
  assert.equal(waiting.pendingTaskTitle, 'Review release');
  assert.equal(rooms.list()[0].pendingCount, 0);
  hub.resolvePending(room.state().pendingRequests.find((p) => p.kind === 'approval')!.id, { kind: 'approval', decision: 'allow_once' });
  await decision;
});

test('two members ending in the same event loop emit one completion for the Global Room', async (t) => {
  const { room, reply, push } = fixture(t);
  const notices = watchNotices(push);
  await room.send({ text: '@codex @claude discuss' });
  const { codex, claude } = room.state().members;
  reply(codex!.id, 'first');
  reply(claude!.id, 'last');
  await setImmediate();
  assert.deepEqual(notices, [{     type: 'notice', kind: 'completed', key: 'room:global:global', roomId: 'global', path: '/room?topic=global',
    title: '✅ Global Room', body: 'last', sessionId: claude!.id }]);
});

test('repository writes leave Inbox answers retryable and only one submission can wake the session', async t => {
  const { hub, store, project, live } = fixture(t);
  const { id } = hub.createSession('codex', project);
  hub.setArchived(id, true);
  const question = hub.fileQuestion(id, { question: 'Continue?', options: [], multiSelect: false });
  const secret = hub.fileSecretRequest(id, { name: 'TOKEN', description: 'test', shared: false });
  const dismiss = hub.fileQuestion(id, { question: 'Skip?', options: [], multiSelect: false });
  const answer = (requestId: string, response: string) => hub.resolvePending(requestId, { kind: 'question', answers: {}, response });
  await hub.withIdleRepository(project, async () => {
    const before = hub.lastSeq(id);
    for (const request of [question, secret]) {
      assert.throws(() => answer(request.id, 'blocked'), { statusCode: 409, message: /try again/ });
      assert.equal(store.getPending(request.id)?.status, 'pending');
    }
    assert.equal(hub.lastSeq(id), before);
    assert.ok(hub.getSession(id).archivedAt);
    assert.equal(store.listSecrets().length, 0);
    assert.ok(!live.has(id));
    hub.dismissPending(dismiss.id);
    assert.equal(store.getPending(dismiss.id)?.status, 'expired');
  });
  for (const [request, value] of [[question, 'yes'], [secret, 'private-value']] as const) {
    const results = await Promise.allSettled([value, 'duplicate'].map(async v => answer(request.id, v)));
    assert.equal(results[0].status, 'fulfilled');
    assert.ok(results[1].status === 'rejected' && results[1].reason.statusCode === 409);
  }
  assert.equal(store.getSecretValue(store.listSecrets()[0].id), 'private-value');
  const sent = live.get(id)!.sent;
  assert.equal(sent.length, 2);
  assert.equal(sent[0].text, 'Continue?：yes');
  assert.match(sent[1].text, /TOKEN/);
  assert.doesNotMatch(JSON.stringify(sent), /private-value|duplicate/);
  assert.equal(hub.getSession(id).archivedAt, null);
  assert.equal(store.eventsAfter(id, 0).filter(e => e.type === 'turn.started').length, 1);
});

test('scheduled runs need explicit completion and preserve manual and restart interruptions', async t => {
  const { hub, store, attachments, live, reply, push } = fixture(t);
  const scheduler = createScheduler(store, hub);
  const task = scheduler.create({ name: 'Daily', provider: 'codex', workspaceId: 'w', model: '', effort: '',
    permissionMode: 'approval', prompt: 'Report', kind: 'daily', time: '09:00', enabled: false });
  const start = () => scheduler.runNow(task.id);
  const status = (id: string, open = false) => scheduleRunStatus(hub.listSessions().find(s => s.id === id)!, open);
  const done = start();
  assert.equal(status(done).state, 'running');
  reply(done, 'done');
  assert.equal(status(done).state, 'ok');
  assert.equal(status(done, true).state, 'waiting');
  const stopped = start();
  await hub.interrupt(stopped);
  assert.equal(hub.getSession(stopped).status, 'idle');
  assert.equal(status(stopped).label, 'Interrupted');
  const failed = start();
  live.get(failed)!.options.onEvent({ type: 'turn.failed', payload: { message: 'failed' } });
  assert.equal(status(failed).label, 'Failed');
  const incomplete = start();
  reply(incomplete, 'first');
  store.appendEvent(incomplete, { type: 'turn.started', payload: {} });
  assert.equal(status(incomplete).label, 'Unknown');
  const running = start();
  const waiting = start();
  void hub.createPending(waiting, { kind: 'question', toolUseId: 'q', questions: [] }, new AbortController().signal);
  assert.equal(status(waiting).state, 'waiting');
  await setImmediate();
  hub.close();
  const restarted = createHub(store, attachments, id => mindeckMcpFor('http://localhost:0/mcp', id), push);
  for (const id of [running, waiting]) {
    const session = restarted.getSession(id);
    assert.equal(session.status, 'idle');
    assert.equal(scheduleRunStatus(session, false).label, 'Interrupted');
  }
  assert.equal(restarted.getSession(done).runOutcome, 'completed');
  restarted.close();
});

test('only ordinary successes open their session, Inbox items open their detail', async (t) => {
  const { hub, project, reply, push } = fixture(t);
  const notices = watchNotices(push);
  const ordinary = hub.createSession('codex', project);
  const scheduled = hub.createSession('codex', project, { scheduleId: 'daily' });
  for (const session of [ordinary, scheduled]) {
    hub.sendMessage(session.id, 'start', []);
    reply(session.id, 'done');
  }
  await setImmediate();
  const question = hub.fileQuestion(ordinary.id, { question: 'Proceed?', options: [], multiSelect: false });
  const report = hub.fileReport(scheduled.id, { title: 'Daily', summary: 'Ready', body: 'Details' });
  assert.deepEqual(notices.map((n) => [n.kind, n.key, n.path]), [
    ['completed', `session:${ordinary.id}`, `/s/${ordinary.id}`],
    ['waiting', `request:${question.id}`, `/inbox/request/${question.id}`],
    ['report', `report:${report.id}`, `/inbox/report/${report.id}`],
  ]);
});

test('scheduled wake-ups finish silently with or without a report, keeping the Inbox notice', async (t) => {
  const { hub, project, reply, push, connect } = fixture(t);
  const notices = watchNotices(push);
  const { id } = hub.createSession('codex', project, { scheduleId: 'daily' });
  hub.sendMessage(id, 'start', []);
  const at = new Date(Date.now() + 300_000);
  hub.setWakeup(id, at, 'check again');
  reply(id, 'accepted');
  await setImmediate();
  assert.equal(notices.length, 0);

  hub.fireDueWakeups(at);
  assert.equal(hub.getSession(id).status, 'running');
  const client = await connect(id);
  const report = { title: 'Daily', summary: 'Ready', body: 'Details' };
  const result = await client.callTool({ name: 'report_to_user', arguments: report });
  assert.ok(!result.isError);
  const next = new Date(at.getTime() + 300_000);
  hub.setWakeup(id, next, 'final check');
  reply(id, 'checked');
  await setImmediate();
  assert.deepEqual(notices.map(n => n.kind), ['report']);
  assert.equal(hub.inbox(false).reports.length, 1);
  assert.equal(notices[0].path, `/inbox/report/${hub.inbox(false).reports[0].id}`);

  hub.fireDueWakeups(next);
  assert.equal(hub.getSession(id).status, 'running');
  reply(id, 'done again');
  await setImmediate();
  assert.equal(hub.getSession(id).runOutcome, 'completed');
  assert.equal(notices.length, 1);
});

test('a failed report does not enable scheduled completion notices, ordinary sessions still send both', async (t) => {
  const { hub, store, project, reply, push } = fixture(t);
  const notices = watchNotices(push);
  const report = { title: 'Daily', summary: 'Ready', body: 'Details' };
  const scheduled = hub.createSession('codex', project, { scheduleId: 'daily' });
  hub.sendMessage(scheduled.id, 'start', []);
  t.mock.method(store, 'createReport', () => { throw new Error('write failed'); }, { times: 1 });
  assert.throws(() => hub.fileReport(scheduled.id, report), /write failed/);
  reply(scheduled.id, 'fallback');
  await setImmediate();
  assert.equal(hub.inbox(false).reports.length, 0);
  assert.equal(notices.length, 0);

  const ordinary = hub.createSession('codex', project);
  hub.sendMessage(ordinary.id, 'start', []);
  hub.fileReport(ordinary.id, report);
  reply(ordinary.id, 'done');
  await setImmediate();
  assert.deepEqual(notices.map(n => [n.kind, n.sessionId]), [
    ['report', undefined], ['completed', ordinary.id],
  ]);
});

test('scheduled sessions preserve questions, approvals, turn failures and provider errors', async (t) => {
  const { hub, live, project, reply, push } = fixture(t);
  const notices = watchNotices(push);
  const { id } = hub.createSession('codex', project, { scheduleId: 'daily' });
  const report = { title: 'Daily', summary: 'Ready', body: 'Details' };
  hub.sendMessage(id, 'start', []);
  hub.fileReport(id, report);
  hub.fileQuestion(id, { question: 'Proceed?', options: [], multiSelect: false });
  const approval = hub.createPending(id, { kind: 'approval', toolName: 'Edit', input: {}, toolUseId: 'edit',
    suggestions: [], sessionAllowPatterns: [] }, new AbortController().signal);
  await setImmediate();
  assert.deepEqual(notices.map(n => n.kind), ['report', 'waiting', 'waiting']);
  hub.resolvePending(hub.inbox(false).requests.find(p => p.kind === 'approval')!.id, { kind: 'approval', decision: 'allow_once' });
  await approval;
  reply(id, 'approved');
  await setImmediate();
  assert.equal(notices.length, 3);

  hub.sendMessage(id, 'next', []);
  hub.fileReport(id, report);
  live.get(id)!.options.onEvent({ type: 'turn.failed', payload: { message: 'failed' } });
  await setImmediate();
  assert.deepEqual(notices.slice(3).map(n => n.kind), ['report', 'error']);
  hub.sendMessage(id, 'retry', []);
  live.get(id)!.options.onEvent({ type: 'error', payload: { message: 'disconnected' } });
  await setImmediate();
  assert.deepEqual(notices.slice(5).map(n => [n.kind, n.body]), [['error', 'disconnected']]);
});

test('Room questions, secrets and member failures arrive immediately even while another member is busy', async (t) => {
  const { rooms, project, hub, live, push } = fixture(t);
  const room = rooms.get('w');
  const notices = watchNotices(push);
  await room.send({ text: '@codex @claude discuss' });
  const { codex, claude } = room.state().members;
  const worker = await room.dispatch(codex!.id, { mode: 'scout', workspace: project, goal: 'inspect' });
  hub.fileQuestion(worker.sessionId, { question: 'Which branch?', options: [], multiSelect: false });
  hub.fileSecretRequest(claude!.id, { name: 'KEY', description: 'Read access', shared: false });
  live.get(claude!.id)!.options.onEvent({ type: 'turn.failed', payload: { message: 'member failed' } });
  assert.deepEqual(notices.map(({ sessionId, kind, title, body }) => [sessionId, kind, title, body]), [
    [worker.sessionId, 'waiting', '❓ Project · Codex', 'Which branch?'],
    [claude!.id, 'waiting', '❓ Project · Claude', 'Read access Provide secret KEY'],
    [claude!.id, 'error', '❌ Project · Claude', 'member failed'],
  ]);
  await room.interrupt('codex');
  await setImmediate();
  assert.equal(notices.length, 3);
  assert.ok(notices.every((n) => n.key === 'room:w:w' && n.path === '/room/w?topic=w' && n.roomId === 'w'));
});

test('a completed Room message is published before dispatch and is not duplicated at turn end or recovery', async (t) => {
  const { rooms, live, project } = fixture(t);
  const room = rooms.get('w');
  await room.send({ text: 'Investigate' });
  const lead = room.state().members.codex!;
  const { onEvent } = live.get(lead.id)!.options;
  const published: number[] = [];
  const stop = room.subscribe(0, (msg) => {
    if (msg.type === 'room.entry' && msg.entry.kind === 'assistant') published.push(msg.entry.seq);
  });
  onEvent({ type: 'message.completed', payload: { messageId: 'intro', text: 'I will check.' } });
  const { startedSeq } = await room.dispatch(lead.id, { mode: 'scout', workspace: project, goal: 'Inspect the changes' });
  assert.equal(published.length, 1);
  assert.ok(published[0] < startedSeq);
  onEvent({ type: 'turn.completed', payload: { reason: 'completed', durationMs: 25, costUsd: 0 } });
  room.recover();
  assert.deepEqual(room.page().entries.filter((e) => e.kind === 'assistant').map((e) => e.seq), published);
  assert.equal(published.length, 1);
  stop();
});

test('an advisor ending after a failed tool call publishes a Room error and rotates on its next turn', async (t) => {
  const { room, live } = fixture(t);
  room.configure({ enabled: ['claude'] });
  await room.send({ text: 'Inspect the notes' });
  const advisor = room.state().members.claude!;
  const { onEvent } = live.get(advisor.id)!.options;
  onEvent({ type: 'tool.started', payload: { toolUseId: 'read', name: 'read_file', summary: 'notes' } });
  onEvent({ type: 'tool.completed', payload: { toolUseId: 'read', isError: true } });
  onEvent({ type: 'turn.completed', payload: { reason: 'completed', durationMs: 10, costUsd: 0 } });
  const errors = room.page().entries.filter((e) => e.kind === 'error');
  assert.deepEqual(errors.map((e) => [e.sessionId, e.payload.message]), [[advisor.id, 'Stopped without replying after a blocked or failed tool call.']]);
  await room.send({ text: 'Continue' });
  assert.notEqual(room.state().members.claude!.id, advisor.id);
});

test('a whitespace-only reply records a Room error without an assistant entry', async (t) => {
  const { room, reply } = fixture(t);
  room.configure({ lead: 'gemini', enabled: ['gemini'] });
  await room.send({ text: 'Inspect the notes' });
  reply(room.state().members.gemini!.id, '\n');
  room.recover();
  const entries = room.page().entries.filter((e) => e.kind !== 'user');
  assert.deepEqual(entries.map((e) => [e.kind, e.payload]), [['error', { message: 'Stopped without replying.' }]]);
});

test('a silent lead reuses its thread after dispatch, but an earlier dispatch does not excuse the next empty turn', async (t) => {
  const { rooms, live, project } = fixture(t);
  const room = rooms.get('w');
  await room.send({ text: 'Inspect the project' });
  const lead = room.state().members.codex!;
  const { onEvent } = live.get(lead.id)!.options;
  await room.dispatch(lead.id, { mode: 'scout', workspace: project, goal: 'Inspect' });
  const finish = () => onEvent({ type: 'turn.completed', payload: { reason: 'completed', durationMs: 10, costUsd: 0 } });
  finish();
  assert.ok(!room.page().entries.some((e) => e.kind === 'error'));
  await room.send({ text: 'Discuss another idea' });
  assert.equal(room.state().members.codex!.id, lead.id);
  finish();
  assert.deepEqual(room.page().entries.filter((e) => e.kind === 'error').map((e) => e.payload.message), ['Stopped without replying.']);
  await room.send({ text: 'Continue' });
  assert.notEqual(room.state().members.codex!.id, lead.id);
});

test('a pre-upgrade Gemini advisor with an empty last turn rotates without a prior Room error entry', async (t) => {
  const { room, hub, store, root, live } = fixture(t);
  const old = hub.createSession('gemini', join(root, 'room/advisors/gemini'), { roomKind: 'advisor' });
  store.setProviderSessionId(old.id, 'previous-native-session');
  store.syncRoomMember('global', 'gemini', old.id, 0);
  store.appendEvent(old.id, { type: 'turn.started', payload: {} });
  store.appendEvent(old.id, { type: 'turn.completed', payload: { reason: 'completed', durationMs: 1, costUsd: 0 } });
  await room.send({ text: '@gemini continue' });
  const next = room.state().members.gemini!;
  assert.notEqual(next.id, old.id);
  assert.match(live.get(next.id)!.sent[0].text, /read_file/);
});

test('advisor receives new task result after speaking during the scout, including on replay and across pages', async (t) => {
  const { rooms, hub, live, project, reply, store, attachments } = fixture(t);
  const room = rooms.get('w');
  const file = await attachments.saveStream('room', 'capture.png', 'image/png', uploadStream('capture'));
  assert.deepEqual((await room.send({ text: 'find the call site' })).speakers, ['codex']);
  const lead = room.state().members.codex!;
  assert.equal(lead.spawnGranted, true);
  const started = await room.dispatch(lead.id, { workspace: project, mode: 'scout', goal: 'locate call' });
  assert.equal(hub.getSession(started.sessionId).roomStartedSeq, started.startedSeq);
  assert.ok(hub.repositoryBusyReason(project));
  reply(lead.id, 'investigating');
  const next = await room.send({ text: 'look @CLAUDE', attachmentIds: [file.id] });
  assert.deepEqual(next.speakers, ['claude']);
  assert.equal(live.get(lead.id)!.sent.length, 1);
  const advisor = room.state().members.claude!;
  assert.equal(live.get(advisor.id)!.sent.at(-1)!.images[0].path, attachments.pathOf(file));
  assert.match(live.get(advisor.id)!.sent.at(-1)!.text, /任务 #\d+ 进行中/);
  reply(advisor.id, 'waiting for evidence');
  const before = store.roomMembers().find((m) => m.provider === 'claude')!.lastSyncedSeq;
  reply(started.sessionId, 'See src/router.ts:71');
  const end = room.page().entries.find((e) => e.kind === 'task.completed')!;
  assert.ok(end.seq > before);
  assert.equal(end.payload.startedSeq, started.startedSeq);
  assert.match(live.get(lead.id)!.sent.at(-1)!.text, /src\/router.ts:71/);
  assert.equal(hub.repositoryBusyReason(project), undefined);
  assert.equal(room.page(started.startedSeq + 1, 1).entries[0].kind, 'task.started');
  assert.deepEqual(room.page(end.seq + 1, 1).entries, [end]);
  const frames: RoomServerMessage[] = [];
  const stop = room.subscribe(before, (msg) => frames.push(msg));
  assert.ok(frames.some((m) => m.type === 'room.entry' && m.entry.seq === end.seq));
  await room.send({ text: '@claude evaluate the result' });
  assert.equal(room.state().members.claude!.id, advisor.id);
  assert.match(live.get(advisor.id)!.sent.at(-1)!.text, /task.completed.*src\/router.ts:71/s);
  assert.equal(room.state().config.enabled.join(), 'codex');
  await room.interrupt('claude');
  assert.equal(hub.getSession(advisor.id).status, 'idle');
  assert.equal(hub.getSession(lead.id).status, 'running');
  stop();
});

test('Room sessions are hidden from ordinary MCP but retained for idle updates and repository locks', async (t) => {
  const { rooms, hub, project, reply, connect, live } = fixture(t);
  const room = rooms.get('w');
  const ordinary = hub.createSession('codex', project);
  await room.send({ text: 'start' });
  const lead = room.state().members.codex!;
  const worker = await room.dispatch(lead.id, { workspace: project, mode: 'execute', goal: 'verify' });
  assert.ok(hub.listSessions().some((s) => s.id === worker.sessionId && s.status === 'running'));
  assert.ok(hub.repositoryBusyReason(project));
  const client = await connect(ordinary.id);
  assert.ok(!(await client.listTools()).tools.some((tool) => tool.name === 'search_room_history'));
  const result = await client.callTool({ name: 'list_sessions', arguments: {} });
  assert.deepEqual(JSON.parse((result.content as { text: string }[])[0].text).map((s: { id: string }) => s.id), [ordinary.id]);
  const workerClient = await connect(worker.sessionId);
  assert.deepEqual((await workerClient.listTools()).tools.map(t => t.name).sort(), [
    'add_todo', 'ask_user', 'create_schedule', 'delete_schedule', 'get_service_log', 'get_session', 'get_skill', 'interrupt',
    'list_schedules', 'list_secrets', 'list_services', 'list_sessions', 'list_workspaces', 'move_session', 'request_secret', 'update_schedule',
  ]);
  const ordinaryTools = (await client.listTools()).tools.map(t => t.name);
  for (const name of ['send_message', 'create_session', 'wake_later', 'report_to_user']) {
    assert.ok(ordinaryTools.includes(name));
    assert.equal((await workerClient.callTool({ name, arguments: {} })).isError, true);
  }
  const leadClient = await connect(lead.id);
  const { autoApprove } = live.get(lead.id)!.options.mindeckMcp;
  assert.ok(autoApprove.includes('send_message'));
  assert.ok(autoApprove.includes('interrupt'));
  assert.deepEqual((await leadClient.listTools()).tools.map((t) => t.name).sort(),
    ['add_todo', 'create_schedule', 'create_service', 'delete_schedule', 'edit_doc', 'forget', 'get_service_log', 'get_session', 'get_skill', 'interrupt', 'list_schedules', 'list_services', 'list_workspaces', 'read_doc', 'remember', 'restart_service', 'room_dispatch', 'room_steer', 'search_room_history', 'start_service', 'stop_service', 'update_schedule', 'update_service', 'write_doc']);
  reply(worker.sessionId, 'done');
  reply(lead.id, 'verified');
});

test('explicit Room recipients override chips for one turn and all selected members receive the roster', async (t) => {
  const { rooms, live, store } = fixture(t);
  const room = rooms.get('w');
  room.configure({ lead: 'gemini', enabled: ['codex'] });
  const selected = await room.send({ text: 'Discuss @CLAUDE @gemini', speakers: ['claude', 'gemini'] });
  assert.deepEqual(selected.speakers, ['gemini', 'claude']);
  const { gemini, claude, codex } = room.state().members;
  assert.equal(codex, undefined);
  for (const member of [gemini!, claude!]) {
    assert.match(live.get(member.id)!.sent[0].text, /本轮同时发言的成员有 gemini、claude。/);
  }
  const leadPrompt = live.get(gemini!.id)!.sent[0].text;
  assert.match(leadPrompt, /room_dispatch 仅用于派发已注册项目的代码调查、修改或审核，不要用它代替其他成员/);
  assert.match(leadPrompt, /scout 和 execute 默认使用 Settings 的 Worker/);
  assert.deepEqual((await room.send({ text: '@claude', speakers: ['gemini'] })).speakers, ['gemini', 'claude']);
  assert.deepEqual((await room.send({ text: 'Just you', speakers: ['claude'] })).speakers, ['claude']);
  assert.doesNotMatch(live.get(claude!.id)!.sent.at(-1)!.text, /本轮同时发言的成员/);
  assert.deepEqual(store.getState('room.w.enabled'), ['codex']);
  assert.deepEqual((await room.send({ text: '@unknown', speakers: [] })).speakers, ['codex']);
});

test('workers ending without a visible final reply return a failed task and its reason to the lead', async (t) => {
  const { rooms, live, project, reply } = fixture(t);
  const room = rooms.get('w');
  await room.send({ text: 'inspect' });
  const lead = room.state().members.codex!;
  for (const toolFailed of [false, true]) {
    const worker = await room.dispatch(lead.id, { workspace: project, mode: 'scout', goal: 'inspect' });
    const { onEvent } = live.get(worker.sessionId)!.options;
    if (toolFailed) {
      onEvent({ type: 'tool.completed', payload: { toolUseId: 'read', isError: true } });
      reply(worker.sessionId, ' \n ');
    } else {
      onEvent({ type: 'turn.completed', payload: { reason: 'completed', durationMs: 1, costUsd: 0 } });
    }
    const end = room.page().entries.find((e) => e.kind === 'task.completed' && e.payload.startedSeq === worker.startedSeq);
    assert.ok(end?.kind === 'task.completed');
    assert.equal(end.payload.outcome, 'failed');
    assert.equal(end.payload.summary, toolFailed ? 'Stopped without replying after a blocked or failed tool call.' : 'Stopped without replying.');
    assert.ok(live.get(lead.id)!.sent.at(-1)!.text.includes(end.payload.summary));
  }
});

test('advisor disables SDK tools and inherited MCP, scout refuses writable sandbox and permission requests', () => {
  const mcp = mindeckMcpFor('http://localhost:0/mcp', 'id');
  const advisor = claudeToolOptions('advisor', mcp);
  assert.deepEqual(advisor.tools, []);
  assert.deepEqual(Object.keys(advisor.mcpServers!), ['mindeck']);
  assert.equal(advisor.strictMcpConfig, true);
  const policy = codexPolicy('bypass', true);
  assert.deepEqual(policy, { approvalPolicy: 'never', sandbox: 'read-only', approvalsReviewer: 'user' });
  const accepted = { approvalPolicy: 'never', sandbox: { type: 'readOnly', networkAccess: false }, approvalsReviewer: 'user' } as const;
  verifyCodexPolicy(policy, accepted);
  assert.throws(() => verifyCodexPolicy(policy, { ...accepted, sandbox: { type: 'dangerFullAccess' } }), /refusing to start/);
  assert.throws(() => verifyCodexPolicy(policy, { ...accepted, approvalPolicy: 'on-request' }), /refusing to start/);
  assert.deepEqual(restrictedCodexRequest('item/fileChange/requestApproval'), { decision: 'decline' });
  assert.deepEqual(restrictedCodexRequest('item/commandExecution/requestApproval'), { decision: 'decline' });
  assert.deepEqual(restrictedCodexRequest('item/permissions/requestApproval'), { permissions: {}, scope: 'turn' });
});

for (const end of ['turn.completed', 'turn.failed', 'error'] as const) {
  test(`Room worker expires native async questions and delivers its result once on ${end}`, async (t) => {
    const { rooms, live, store, hub, reply } = fixture(t);
    const room = rooms.get('w');
    await room.send({ text: 'delegate' });
    const lead = room.state().members.codex!;
    const { sessionId, startedSeq } = await room.dispatch(lead.id, { mode: 'execute', provider: 'codex', goal: 'verify' });
    reply(lead.id, 'waiting for the result');
    const worker = live.get(sessionId)!;
    const pending = worker.options.onPending({ kind: 'question', delivery: 'async', toolUseId: 'choice', questions: [] }, new AbortController().signal);
    const [card] = room.state().pendingRequests;
    const frames: RoomServerMessage[] = [];
    room.subscribe(0, frame => frames.push(frame));
    assert.equal(hub.getSession(sessionId).status, 'running');
    const completed = end === 'turn.completed';
    const summary = completed ? 'First delivery' : 'Worker failed';
    if (end === 'turn.completed') reply(sessionId, summary);
    else worker.options.onEvent({ type: end, payload: { message: summary } });

    assert.equal(store.getPending(card.id)?.status, 'expired');
    assert.equal(await pending, null);
    assert.ok(store.eventsAfter(sessionId, 0).some(e => e.type === 'user_input.resolved' && e.payload.requestId === card.id && e.payload.answers === null));
    assert.ok(frames.some(f => f.type === 'room.state' && f.state.pendingRequests.length === 0));
    assert.throws(() => hub.resolvePending(card.id, { kind: 'question', answers: {}, response: 'late' }), { statusCode: 409 });
    assert.equal(hub.getSession(sessionId).status, completed ? 'idle' : 'error');
    assert.equal(worker.sent.length, 1);
    const results = room.page().entries.filter(e => e.kind === 'task.completed');
    assert.deepEqual(results.map(e => [e.payload.startedSeq, e.payload.outcome, e.payload.summary]), [[startedSeq, completed ? 'completed' : 'failed', summary]]);
    assert.equal(live.get(lead.id)!.sent.length, 2);
    assert.ok(live.get(lead.id)!.sent[1].text.includes(summary));
  });
}

for (const end of ['error', 'turn.failed'] as const) {
  test(`Room worker failure expires filed decisions and secrets on ${end}, even after idle`, async t => {
    const { rooms, hub, store, live, reply } = fixture(t);
    const room = rooms.get('w');
    await room.send({ text: 'delegate' });
    const lead = room.currentLead()!.sessionId;
    const { sessionId } = await room.dispatch(lead, { mode: 'execute', provider: 'claude', goal: 'verify' });
    const decision = hub.fileQuestion(sessionId, { question: 'Choose', options: [], multiSelect: false });
    const secret = hub.fileSecretRequest(sessionId, { name: 'TEST_KEY', description: 'test', shared: true, withUsername: false });
    reply(sessionId, 'Waiting for input');
    assert.equal(hub.getSession(sessionId).status, 'idle');
    assert.equal(room.state().tasks.length, 1);
    live.get(sessionId)!.options.onEvent({ type: end, payload: { message: 'Provider failed' } });
    for (const card of [decision, secret]) {
      assert.equal(store.getPending(card.id)?.status, 'expired');
      assert.throws(() => hub.resolvePending(card.id, { kind: 'question', answers: {}, response: 'late' }), { statusCode: 409 });
    }
    assert.equal(store.listSecrets().length, 0);
    assert.deepEqual(room.state().pendingRequests, []);
    assert.deepEqual(room.state().tasks, []);
    assert.deepEqual(room.page().entries.filter(e => e.kind === 'task.completed').map(e => [e.payload.outcome, e.payload.summary]),
      [['failed', 'Provider failed']]);
    assert.equal(live.get(sessionId)!.sent.length, 1);
    assert.equal(live.get(lead)!.sent.length, 2);
  });
}

test('interrupting a Room worker expires a filed decision from its previous turn', async t => {
  const { rooms, hub, store, live, reply } = fixture(t);
  const room = rooms.get('w');
  await room.send({ text: 'delegate' });
  const { sessionId } = await room.dispatch(room.currentLead()!.sessionId, { mode: 'execute', goal: 'verify' });
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const card = hub.fileQuestion(sessionId, { question: 'Choose', options: [], multiSelect: false });
  reply(sessionId, 'Waiting for input');
  t.mock.timers.tick(1000);
  hub.sendUserMessage(sessionId, { text: 'Check the logs in the meantime' });
  await hub.interrupt(sessionId);

  assert.deepEqual(room.page().entries.filter(e => e.kind === 'task.completed').map(e => e.payload.outcome), ['interrupted']);
  assert.equal(store.getPending(card.id)?.status, 'expired');
  assert.throws(() => hub.resolvePending(card.id, { kind: 'question', answers: {}, response: 'late' }), { statusCode: 409 });
  assert.equal(live.get(sessionId)!.sent.length, 2);
});

test('Room recovery expires a pending worker decision before publishing its failed result', async t => {
  const { rooms, hub, store, attachments, root, live } = fixture(t);
  const room = rooms.get('w');
  await room.send({ text: 'delegate' });
  const { sessionId } = await room.dispatch(room.currentLead()!.sessionId, { mode: 'execute', goal: 'verify' });
  const card = hub.fileQuestion(sessionId, { question: 'Choose', options: [], multiSelect: false });
  room.close();
  live.get(sessionId)!.options.onEvent({ type: 'turn.failed', payload: { message: 'Stopped' } });
  const recovered = createRoom(store, hub, attachments, join(root, 'room'), 'w');
  try {
    recovered.recover();
    assert.equal(store.getPending(card.id)?.status, 'expired');
    assert.deepEqual(recovered.page().entries.filter(e => e.kind === 'task.completed').map(e => e.payload.outcome), ['failed']);
    assert.throws(() => hub.resolvePending(card.id, { kind: 'question', answers: {}, response: 'late' }), { statusCode: 409 });
  } finally { recovered.close(); }
});

test('Room settles once when its last blocking approval or question is resolved after idle', async (t) => {
  const { rooms, hub, live, reply } = fixture(t);
  const room = rooms.get('w');
  await room.send({ text: 'delegate' });
  const lead = room.state().members.codex!;
  const cards = [
    { kind: 'approval', toolUseId: 'edit', toolName: 'edit', input: {}, suggestions: [], sessionAllowPatterns: [] },
    { kind: 'question', toolUseId: 'input', questions: [] },
  ] satisfies PendingRequestBody[];
  for (const order of [cards, cards.toReversed()]) {
    const { sessionId } = await room.dispatch(lead.id, { mode: 'execute', goal: 'verify' });
    const { onPending } = live.get(sessionId)!.options;
    void onPending({ kind: 'question', delivery: 'async', toolUseId: 'choice', questions: [] }, new AbortController().signal);
    for (const card of order) void onPending(card, new AbortController().signal);
    assert.equal(hub.getSession(sessionId).status, 'waiting_user');
    reply(sessionId, 'First delivery');
    assert.equal(hub.getSession(sessionId).status, 'idle');
    assert.deepEqual(hub.pendingRequests(sessionId).map(p => p.toolUseId).sort(), ['edit', 'input']);
    for (const body of order) {
      assert.ok(room.state().tasks.some(s => s.id === sessionId));
      const card = hub.pendingRequests(sessionId).find(p => p.toolUseId === body.toolUseId)!;
      hub.resolvePending(card.id, body.kind === 'approval' ? { kind: 'approval', decision: 'allow_once' } : { kind: 'question', answers: {} });
    }
    assert.deepEqual(room.state().tasks, []);
    const results = room.page().entries.filter(e => e.kind === 'task.completed').filter(e => e.sessionId === sessionId);
    assert.deepEqual(results.map(e => [e.payload.outcome, e.payload.summary]), [['completed', 'First delivery']]);
    assert.equal(live.get(sessionId)!.sent.length, 1);
  }
  assert.equal(live.get(lead.id)!.sent.length, 3);
});

test('pending worker decisions survive Room recovery and settle only their original task after lead rotation', async (t) => {
  const { rooms, hub, store, attachments, root, live, project, reply } = fixture(t);
  const room = rooms.get('w');
  await room.send({ text: 'delegate' });
  const lead = room.state().members.codex!;
  const worker = await room.dispatch(lead.id, { mode: 'execute', workspace: project, goal: 'verify' });
  const frames: RoomServerMessage[] = [];
  room.subscribe(0, (msg) => frames.push(msg));
  const pending = hub.createPending(worker.sessionId, { kind: 'approval', toolName: 'edit', toolUseId: 'edit', input: {}, sessionAllowPatterns: [], suggestions: [] }, new AbortController().signal);
  const approval = room.state().pendingRequests[0];
  assert.ok(frames.some((m) => m.type === 'room.state' && m.state.pendingRequests.some((p) => p.id === approval.id)));
  assert.equal(room.state().tasks[0].status, 'waiting_user');
  hub.resolvePending(approval.id, { kind: 'approval', decision: 'allow_once' });
  assert.equal((await pending)?.kind, 'approval');
  assert.equal(room.state().pendingRequests.length, 0);

  const filed = hub.fileQuestion(worker.sessionId, { question: 'which check?', options: [], multiSelect: false });
  reply(worker.sessionId, '');
  assert.ok(!room.page().entries.some((e) => e.kind === 'task.completed'));
  live.get(lead.id)!.options.onEvent({ type: 'context.updated', payload: { tokens: 120_000 } });
  reply(lead.id, 'waiting for the worker');
  await room.send({ text: 'continue discussion' });
  const current = room.state().members.codex!;
  assert.notEqual(current.id, lead.id);
  reply(current.id, 'understood');

  room.close();
  const recovered = createRoom(store, hub, attachments, join(root, 'room'), 'w');
  try {
    recovered.recover();
    assert.deepEqual(recovered.state().pendingRequests.map((p) => p.id), [filed.id]);
    hub.resolvePending(filed.id, { kind: 'question', answers: {}, response: 'use typecheck' });
    reply(worker.sessionId, 'typecheck passed');
    const entries = recovered.page().entries;
    assert.equal(entries.filter((e) => e.kind === 'task.completed' && e.payload.startedSeq === worker.startedSeq).length, 1);
    assert.ok(!entries.some((e) => e.kind === 'user' && e.payload.text.includes('use typecheck')));
    assert.match(live.get(current.id)!.sent.at(-1)!.text, /typecheck passed/);
    recovered.recover();
    assert.equal(recovered.page().entries.length, entries.length);
  } finally { recovered.close(); }
});

test('a busy member rotates before consuming another input that exceeds the context threshold', async (t) => {
  const { room, live, reply, store, push } = fixture(t);
  const notices = watchNotices(push);
  await room.send({ text: 'first' });
  const old = room.state().members.codex!;
  live.get(old.id)!.options.onEvent({ type: 'context.updated', payload: { tokens: 120_000 } });
  const next = await room.send({ text: '@codex @gemini second' });
  assert.equal(live.get(old.id)!.sent.length, 1);
  assert.ok(store.roomMembers().find((m) => m.provider === 'codex')!.lastSyncedSeq < next.seq);
  reply(room.state().members.gemini!.id, 'second input received');
  reply(old.id, 'first reply');
  await setImmediate();
  const current = room.state().members.codex!;
  assert.notEqual(current.id, old.id);
  assert.match(live.get(current.id)!.sent[0].text, /second/);
  assert.match(live.get(current.id)!.sent[0].text, /本轮同时发言的成员有 codex、gemini。/);
  assert.equal(store.roomMembers().find((m) => m.provider === 'codex')!.lastSyncedSeq, next.seq);
  reply(current.id, 'after rotation');
  await setImmediate();
  assert.deepEqual(notices.map((n) => n.body), ['after rotation']);
});

test('a hot member excludes its own long reply from catch-up while a replacement receives its recent reply', async (t) => {
  const { room, live, reply } = fixture(t);
  await room.send({ text: 'first' });
  const old = room.state().members.codex!;
  live.get(old.id)!.options.onEvent({ type: 'context.updated', payload: { tokens: 119_999 } });
  reply(old.id, 'long answer '.repeat(2_000));
  await room.send({ text: 'second' });
  assert.equal(room.state().members.codex!.id, old.id);
  assert.doesNotMatch(live.get(old.id)!.sent.at(-1)!.text, /long answer/);
  live.get(old.id)!.options.onEvent({ type: 'context.updated', payload: { tokens: 120_000 } });
  reply(old.id, 'recent answer');
  await room.send({ text: 'third' });
  const replacement = room.state().members.codex!;
  assert.notEqual(replacement.id, old.id);
  assert.match(live.get(replacement.id)!.sent[0].text, /recent answer/);
});

test('Room history indexes new entries atomically, with literal trigram and short queries', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'mindeck-room-index-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'room.db');
  let store = openStore(path);
  const needle = store.appendRoomEntry('global', 'user', { text: '轮换方案 contains "a+b" 50%_ and ' + String.fromCharCode(92), attachments: [{ name: '会议照片.png' } as RoomPayloads['user']['attachments'][number]] });
  const reply = store.appendRoomEntry('global', 'assistant', { text: 'Timeline evidence', messageId: 'msg', durationMs: null, costUsd: null });
  const task = { workspace: '/code/demo', alias: '测试工程', mode: 'scout' } as const;
  const start = store.appendRoomEntry('global', 'task.started', { ...task, title: 'unindexed', goal: 'unindexed' });
  const end = store.appendRoomEntry('global', 'task.completed', { ...task, startedSeq: start.seq, outcome: 'completed', summary: 'Recovered details' });
  store.appendRoomEntry('global', 'error', { message: 'unindexed' });
  assert.throws(() => store.transaction(() => {
    store.appendRoomEntry('global', 'user', { text: 'rolled back', attachments: [] });
    throw Error('rollback');
  }), /rollback/);
  store.close();
  store = openStore(path);
  try {
    for (const term of ['轮换方', '照片', '议', '会议照片', '"a+b"', '%_', '\\']) {
      const hits = store.searchRoomHistory('global', term, 2);
      assert.deepEqual(hits.map((h) => h.seq), [needle.seq], term);
      assert.ok(String(hits[0].snippet).includes(term));
    }
    for (const term of ['测试工程', 'demo', 'Recovered']) assert.deepEqual(store.searchRoomHistory('global', term, 2).map((h) => h.seq), [end.seq]);
    assert.deepEqual(store.searchRoomHistory('global', 'TIMEline', 2).map((h) => h.seq), [reply.seq]);
    for (const term of ['unindexed', 'rolled back', 'OR *', '_%', '%x']) assert.deepEqual(store.searchRoomHistory('global', term, 2), []);
  } finally { store.close(); }
});

test('advisor MCP exposes only literal history search and verbatim seq neighborhoods', async (t) => {
  const { rooms, project, connect } = fixture(t);
  const room = rooms.get('w');
  await room.send({ text: '@codex @claude 历史搜索' });
  const { claude, codex } = room.state().members;
  const advisor = await connect(claude!.id);
  assert.deepEqual((await advisor.listTools()).tools.map((x) => x.name), ['search_room_history']);
  const lead = await connect(codex!.id);
  for (const client of [advisor, lead]) {
    const search = (args: Record<string, unknown>) => client.callTool({ name: 'search_room_history', arguments: args });
    assert.equal((await search({})).isError, true);
    assert.equal((await search({ query: 'a\0bc' })).isError, true);
    const result = await search({ query: '历史搜' });
    const hit = JSON.parse((result.content as { text: string }[])[0].text)[0];
    assert.equal(hit.seq, 1);
    assert.match(hit.snippet, /历史搜索/);
  }
  for (let n = 2; n <= 23; n++) await room.send({ text: 'message ' + n });
  const around = async (args: Record<string, number>) => {
    const r = await advisor.callTool({ name: 'search_room_history', arguments: args });
    return JSON.parse((r.content as { text: string }[])[0].text);
  };
  assert.deepEqual(await around({ aroundSeq: 12 }), room.page().entries.slice(1, 22));
  assert.deepEqual(await around({ aroundSeq: 12, limit: 3 }), room.page().entries.slice(10, 13));
  const worker = await room.dispatch(codex!.id, { workspace: project, mode: 'scout', goal: 'inspect' });
  const scout = await connect(worker.sessionId);
  assert.deepEqual((await scout.listTools()).tools.map((tool) => tool.name), ['get_skill']);
});

test('Room provider adapters authorize schedule and service management only for the lead', () => {
  const mcp = mindeckMcpFor('http://localhost:0/mcp', 'id');
  for (const kind of ['lead', 'advisor', 'scout'] as const) {
    const codex = codexToolConfig(kind, mcp, [], 'w')['mcp_servers.mindeck'] as { enabled_tools: string[]; tools: Record<string, { approval_mode: string }> };
    for (const name of ['room_steer', 'create_service', 'update_service', 'start_service', 'stop_service', 'restart_service', 'list_schedules', 'create_schedule', 'update_schedule', 'delete_schedule']) {
      assert.equal(codex.enabled_tools.includes(name), kind === 'lead');
      assert.equal(codex.tools[name]?.approval_mode === 'approve', kind === 'lead');
      assert.equal(claudeRoomPermission(kind, 'mcp__mindeck__' + name, 'w'), kind === 'lead');
      assert.equal(geminiRoomPermission(kind, 'mcp_mindeck_' + name, 'w'), kind === 'lead');
    }
  }
});

test('Room lead schedules respect registered project ownership before requesting approval', async (t) => {
  const { store, hub, rooms, root, room: global, connect } = fixture(t);
  const other = join(root, 'other');
  store.createWorkspace({ id: 'other', path: other, alias: 'Other', createdAt: new Date().toISOString() });
  const local = rooms.get('w');
  await local.send({ text: 'Manage schedules' });
  await global.send({ text: 'Manage schedules' });
  const projectLead = await connect(local.state().members.codex!.id);
  const globalLead = await connect(global.state().members.codex!.id);
  const scheduler = createScheduler(store, hub);
  const fields = { name: 'Daily', kind: 'daily' as const, time: '10:20', provider: 'codex' as const, prompt: 'Report' };
  const config = { ...fields, enabled: true, model: '', effort: '', permissionMode: 'approval' as const };
  const own = scheduler.create({ ...config, workspaceId: 'w' });
  const foreign = scheduler.create({ ...config, workspaceId: 'other' });
  const list = async (client: Client) => {
    const response = await client.callTool({ name: 'list_schedules', arguments: {} });
    const text = (response.content as { text: string }[])[0].text;
    assert.ok(!response.isError, text);
    return JSON.parse(text).map((s: { id: string }) => s.id).sort();
  };
  assert.deepEqual(await list(projectLead), [own.id]);

  const reject = async (client: Client, name: string, args: Record<string, unknown>, error: RegExp) => {
    const response = await client.callTool({ name, arguments: args }, undefined, { timeout: 2000 });
    assert.equal(response.isError, true);
    assert.match((response.content as { text: string }[])[0].text, error);
  };
  await reject(projectLead, 'create_schedule', { ...fields, workspace: other }, /outside this Room/);
  await reject(projectLead, 'update_schedule', { id: own.id, workspace: other }, /outside this Room/);
  await reject(projectLead, 'update_schedule', { id: foreign.id, name: 'Changed' }, /not found/);
  await reject(projectLead, 'delete_schedule', { id: foreign.id }, /not found/);
  await reject(globalLead, 'create_schedule', fields, /not found/i);
  assert.deepEqual(local.state().pendingRequests, []);
  assert.deepEqual(global.state().pendingRequests, []);
});

test('Room broadcasts its own lead schedule approvals and only commits a current one-time approval', async (t) => {
  const { rooms, room: global, hub, store, project, root, connect } = fixture(t);
  const room = rooms.get('w');
  await room.send({ text: 'Manage schedules' });
  const lead = room.state().members.codex!;
  const client = await connect(lead.id);
  const frames: RoomServerMessage[] = [];
  room.subscribe(0, (m) => frames.push(m));
  const decide = async (name: string, args: Record<string, unknown>, decision: 'allow_once' | 'deny' | 'allow_session', beforeDecision?: () => void) => {
    frames.length = 0;
    const call = client.callTool({ name, arguments: args });
    await setImmediate();
    const frame = frames.at(-1);
    assert.ok(frame?.type === 'room.state');
    const [card] = frame.state.pendingRequests;
    assert.ok(card?.kind === 'approval');
    assert.equal(card.sessionId, lead.id);
    assert.deepEqual(card.sessionAllowPatterns, []);
    assert.equal(frame.state.members.codex?.status, 'waiting_user');
    assert.deepEqual(global.state().pendingRequests, []);
    assert.deepEqual(room.state().pendingRequests, [card]);
    assert.equal((card.input as { workspace: string }).workspace, project);
    beforeDecision?.();
    hub.resolvePending(card.id, { kind: 'approval', decision });
    const result = await call;
    assert.deepEqual(room.state().pendingRequests, []);
    assert.equal(hub.getSession(lead.id).status, 'running');
    return result;
  };
  const fields = { name: 'Daily', kind: 'daily', time: '10:20', provider: 'codex', prompt: 'Report' };
  const created = await decide('create_schedule', fields, 'allow_once', () => assert.deepEqual(store.listSchedules(), []));
  assert.ok(!created.isError);
  const [task] = store.listSchedules();
  assert.equal(task.workspaceId, 'w');
  const change = { id: task.id, name: 'Renamed' };
  const denied = await decide('update_schedule', change, 'deny');
  assert.equal(denied.isError, true);
  assert.match((denied.content as { text: string }[])[0].text, /did not approve/);
  assert.equal((await decide('update_schedule', change, 'allow_session')).isError, true);
  assert.deepEqual(store.getSchedule(task.id), task);
  assert.ok(!(await decide('update_schedule', change, 'allow_once')).isError);
  assert.equal(store.getSchedule(task.id)?.name, 'Renamed');
  assert.ok(!(await decide('delete_schedule', { id: task.id }, 'allow_once')).isError);
  assert.equal(store.getSchedule(task.id), undefined);

  const scheduler = createScheduler(store, hub);
  const moved = scheduler.create(task);
  store.createWorkspace({ id: 'other', path: root, alias: 'Other', createdAt: new Date().toISOString() });
  const stale = await decide('delete_schedule', { id: moved.id }, 'allow_once', () => {
    scheduler.update(moved.id, { ...moved, workspaceId: 'other' });
  });
  assert.equal(stale.isError, true);
  assert.equal(store.getSchedule(moved.id)?.workspaceId, 'other');
  const rotated = await decide('create_schedule', fields, 'allow_once', () => room.configure({ lead: 'claude' }));
  assert.equal(rotated.isError, true);
  assert.equal(store.listSchedules().length, 1);
  assert.equal((await client.callTool({ name: 'list_schedules', arguments: {} })).isError, true);
});

test('changing lead rotates both roles and routes outstanding scout results to the new lead', async (t) => {
  const { rooms, live, project, reply } = fixture(t);
  const room = rooms.get('w');
  await room.send({ text: 'start @codex @claude' });
  const old = room.state().members;
  const task = await room.dispatch(old.codex!.id, { mode: 'scout', workspace: project, provider: 'claude', goal: 'inspect' });
  room.configure({ lead: 'claude', enabled: ['codex', 'claude'] });
  assert.deepEqual(room.state().members, old);
  for (const id of [old.codex!.id, old.claude!.id]) {
    await assert.rejects(room.dispatch(id, { mode: 'scout', workspace: project, goal: 'invalid' }), { statusCode: 403 });
  }
  reply(old.claude!.id, 'advisor finished');
  reply(task.sessionId, 'scout result');
  const lead = room.state().members.claude!;
  assert.equal(lead.roomKind, 'lead');
  assert.notEqual(lead.id, old.claude!.id);
  assert.match(live.get(lead.id)!.sent[0].text, /Claude 主力.*scout result/s);
  assert.equal(live.get(old.codex!.id)!.sent.length, 1);
  assert.deepEqual((await room.send({ text: 'continue' })).speakers, ['claude', 'codex']);
  reply(old.codex!.id, 'old lead finished');
  await setImmediate();
  const advisor = room.state().members.codex!;
  assert.notEqual(advisor.id, old.codex!.id);
  assert.equal(advisor.roomKind, 'advisor');
  assert.ok(advisor.cwd.endsWith('/advisors/codex'));
  assert.match(live.get(advisor.id)!.sent[0].text, /Codex 参谋/);
});

test('Codex advisor disables host and local tools and approves only Room search', () => {
  const mcp = mindeckMcpFor('http://localhost:0/mcp', 'id');
  const config = codexToolConfig('advisor', mcp, ['external', 'mindeck']);
  assert.equal(config.web_search, 'disabled');
  assert.equal(config.project_doc_max_bytes, 0);
  assert.equal(config['features.skip_host_skill_discovery'], true);
  for (const feature of ['shell_tool', 'unified_exec', 'apply_patch_freeform', 'multi_agent', 'plugins', 'browser_use', 'code_mode', 'hooks']) {
    assert.equal(config['features.' + feature], false);
  }
  assert.equal(config['mcp_servers.external.enabled'], false);
  assert.deepEqual(config['mcp_servers.mindeck'], { enabled: true, enabled_tools: ['search_room_history'], url: mcp.url,
    http_headers: mcp.headers, tool_timeout_sec: mcp.timeoutSec, tools: { search_room_history: { approval_mode: 'approve' } } });
  assert.throws(() => restrictedCodexRequest('mcpServer/elicitation/request'), /does not support/);
});

test('Claude and DeepSeek SDK restrict tools and MCP per Room role', () => {
  const mcp = mindeckMcpFor('http://localhost:0/mcp', 'id');
  for (const kind of ['lead', 'advisor', 'scout'] as const) {
    const options = claudeToolOptions(kind, mcp);
    assert.deepEqual(options.tools, kind === 'scout' ? ['Read', 'Glob', 'Grep'] : []);
    assert.deepEqual(Object.keys(options.mcpServers!), ['mindeck']);
    assert.equal(claudeRoomPermission(kind, 'mcp__mindeck__get_skill', 'w'), kind !== 'advisor');
    assert.equal(options.strictMcpConfig, true);
    assert.deepEqual(options.settingSources, []);
    for (const name of ['Read', 'Glob', 'Grep']) assert.equal(claudeRoomPermission(kind, name), kind === 'scout');
    for (const name of ['Bash', 'Edit', 'Write', 'AskUserQuestion', 'mcp__external__search_room_history', 'mcp__mindeck__create_session']) {
      assert.equal(claudeRoomPermission(kind, name), false);
    }
    assert.equal(claudeRoomPermission(kind, 'mcp__mindeck__search_room_history'), kind !== 'scout');
    assert.equal(claudeRoomPermission(kind, 'mcp__mindeck__room_dispatch', 'w'), kind === 'lead');
  }
});

test('DeepSeek availability and image constraints are enforced before appending a user entry', async (t) => {
  const { rooms, attachments, store, hub, project, live } = fixture(t);
  const room = rooms.get('w');
  assert.deepEqual((await room.send({ text: 'hi @ALL' })).speakers, ['codex', 'claude', 'gemini', 'agy-claude']);
  const lead = room.state().members.codex!;
  assert.deepEqual((await room.send({ text: 'mail@DeepSeek @deepseek-test' })).speakers, ['codex']);
  const before = room.page().entries;
  for (const args of [{ text: '@DeepSeek' }, { text: '@all', speakers: ['deepseek' as const] }]) {
    await assert.rejects(room.send(args), { statusCode: 400, message: /DeepSeek API key/ });
  }
  await assert.rejects(room.dispatch(lead.id, { mode: 'scout', provider: 'deepseek', workspace: project, goal: 'inspect' }), { statusCode: 400 });
  const settings = hub.settings();
  hub.updateSettings({ ...settings, deepseek: { ...settings.deepseek, apiKey: 'test', model: 'deepseek-v4-pro' } });
  room.configure({ lead: 'deepseek', enabled: ['deepseek', 'claude'] });
  const file = await attachments.saveStream('room', 'photo.png', 'image/png', uploadStream('test'));
  await assert.rejects(room.send({ text: '@all', attachmentIds: [file.id] }), { statusCode: 400, message: /Remove the image or deselect/ });
  assert.deepEqual(room.page().entries, before);
  assert.deepEqual((await room.send({ text: '@gemini', attachmentIds: [file.id] })).speakers, ['gemini']);
  assert.deepEqual((await room.send({ text: '@all' })).speakers, ['deepseek', 'codex', 'claude', 'gemini', 'agy-claude']);
  for (const provider of ['codex', 'claude', 'gemini', 'deepseek'] as const) {
    const task = await room.dispatch(room.state().members.deepseek!.id, { mode: 'scout', provider, workspace: project, goal: 'inspect' });
    assert.equal(hub.getSession(task.sessionId).provider, provider);
    assert.equal(hub.getSession(task.sessionId).permissionMode, 'approval');
    const prompt = live.get(task.sessionId)!.sent[0].text;
    if (provider === 'codex') assert.doesNotMatch(prompt, /没有终端命令执行权限/);
    else assert.match(prompt, /没有终端命令执行权限。严禁调用 run_command、Bash/);
    if (provider === 'gemini') assert.match(prompt, /read_file.*list_dir.*grep_search.*find_by_name/);
  }
  const execute = await room.dispatch(room.state().members.deepseek!.id, { mode: 'execute', provider: 'gemini', workspace: project, goal: 'implement' });
  assert.doesNotMatch(live.get(execute.sessionId)!.sent[0].text, /没有终端命令执行权限|仅可用 read_file/);
  store.setDeepseekApiKey('');
  assert.deepEqual(room.state().config, { lead: 'codex', enabled: ['claude'] });
});

test('Project Room shares remembered facts, edits and deletions with cold and hot members', async (t) => {
  const { rooms, live, connect } = fixture(t);
  const room = rooms.get('w');
  const first = room.remember('use metric units');
  room.configure({ enabled: ['codex', 'claude'] });
  await room.send({ text: 'hello' });
  const { codex, claude } = room.state().members;
  const last = (id: string) => live.get(id)!.sent.at(-1)!.text;
  for (const member of [codex!, claude!]) assert.match(last(member.id), /use metric units/);
  const client = await connect(codex!.id);
  const added = await client.callTool({ name: 'remember', arguments: { text: 'prefer pnpm' } });
  const { id } = JSON.parse((added.content as { text: string }[])[0].text);
  await room.send({ text: 'continue' });
  for (const member of [codex!, claude!]) assert.match(last(member.id), /prefer pnpm/);
  await room.send({ text: '@claude again' });
  assert.doesNotMatch(last(claude!.id), /prefer pnpm/);
  room.updateMemory(first.id, 'use SI units');
  await client.callTool({ name: 'forget', arguments: { id } });
  await room.send({ text: 'edited' });
  for (const member of [codex!, claude!]) {
    assert.match(last(member.id), /use SI units/);
    assert.doesNotMatch(last(member.id), /prefer pnpm|use metric units/);
  }
  room.forget(first.id);
  await room.send({ text: '@claude cleared' });
  assert.match(last(claude!.id), /\(empty\)/);
});

test('recover wakes the current lead for an undelivered result only once across role changes', async (t) => {
  const { rooms, hub, store, root, attachments, live, reply, project } = fixture(t);
  const room = rooms.get('w');
  await room.send({ text: 'start' });
  const lead = room.state().members.codex!;
  const worker = await room.dispatch(lead.id, { mode: 'scout', workspace: project, goal: 'inspect' });
  room.configure({ lead: 'claude' });
  room.close();
  reply(worker.sessionId, 'recovered result');
  const recovered = createRoom(store, hub, attachments, join(root, 'room'), 'w');
  try {
    recovered.recover();
    const next = recovered.state().members.claude!;
    assert.match(live.get(next.id)!.sent[0].text, /Claude 主力.*recovered result/s);
    assert.equal(live.get(next.id)!.sent.length, 1);
    recovered.configure({ lead: 'gemini' });
    recovered.recover();
    assert.equal(recovered.state().members.gemini, undefined);
  } finally { recovered.close(); }
});

test('Restart preserves a delivered callback when the lead changes', async (t) => {
  const { rooms, store, hub, attachments, root, project, reply } = fixture(t);
  const room = rooms.get('w');
  await room.send({ text: 'start' });
  const lead = room.state().members.codex!;
  const task = await room.dispatch(lead.id, { mode: 'scout', workspace: project, goal: 'inspect' });
  reply(task.sessionId, 'already returned');
  room.close();
  const upgraded = createRoom(store, hub, attachments, join(root, 'room'), 'w');
  try {
    upgraded.configure({ lead: 'claude' });
    upgraded.recover();
    assert.equal(upgraded.state().members.claude, undefined);
  } finally { upgraded.close(); }
});

test('legacy settings preserve disabled providers and active turns remain interruptible', async (t) => {
  const { store, hub, project, live } = fixture(t);
  const legacy = hub.settings();
  for (const p of providerIds) delete legacy[p].enabled;
  const { 'agy-claude': omitted, ...oldClient } = legacy;
  store.setSettings(legacy);
  assert.equal(hub.settings().claude.enabled, true);
  const session = hub.createSession('claude', project);
  const empty = hub.createSession('codex', project);
  hub.sendMessage(session.id, 'first', []);
  hub.updateSettings({ ...legacy, claude: { ...legacy.claude, enabled: false },
    'agy-claude': { ...omitted, enabled: false, model: 'claude-sonnet-5-5' } });
  hub.updateSettings(oldClient);
  assert.equal(hub.settings().claude.enabled, false);
  assert.equal(hub.settings()['agy-claude'].enabled, false);
  assert.equal(hub.settings()['agy-claude'].model, 'claude-sonnet-5-5');
  assert.equal(hub.getSession(session.id).status, 'running');
  const before = store.lastSeq(session.id);
  assert.throws(() => hub.createSession('claude', project), /claude is disabled/);
  assert.throws(() => hub.setProvider(empty.id, 'claude'), /claude is disabled/);
  assert.throws(() => hub.sendMessage(session.id, 'steer', []), /claude is disabled/);
  assert.equal(store.lastSeq(session.id), before);
  assert.equal(live.get(session.id)!.sent.length, 1);
  await hub.interrupt(session.id);
  assert.equal(hub.getSession(session.id).status, 'idle');
  await assert.rejects(hub.forkSession(session.id, undefined, false), /claude is disabled/);
  assert.throws(() => hub.sendMessage(session.id, 'resume', []), /claude is disabled/);
});

test('Room routes hyphenated mentions and pauses lead callbacks until a provider is available', async (t) => {
  const { rooms, hub, project, reply, live } = fixture(t);
  const room = rooms.get('w');
  const cfg = hub.settings();
  hub.updateSettings({ ...cfg, codex: { ...cfg.codex, enabled: false } });
  assert.equal(room.state().config.lead, 'claude');
  assert.deepEqual((await room.send({ text: '@AGY-CLAUDE @claude' })).speakers, ['claude', 'agy-claude']);
  const lead = room.state().members.claude!;
  const worker = await room.dispatch(lead.id, { mode: 'scout', workspace: project, provider: 'claude', goal: 'inspect' });
  const disabled = hub.settings();
  for (const p of providerIds) disabled[p].enabled = false;
  hub.updateSettings(disabled);
  assert.equal(room.state().config.lead, null);
  const history = room.page().entries;
  for (const input of [{ text: '@agy-claude' }, { text: '@all', speakers: ['claude' as const] }, { text: '@all' }]) {
    await assert.rejects(room.send(input), { statusCode: 400 });
  }
  assert.deepEqual(room.page().entries, history);
  reply(worker.sessionId, 'Done');
  assert.equal(live.get(lead.id)!.sent.length, 1);
  hub.updateSettings({ ...disabled, gemini: { ...cfg.gemini, enabled: true } });
  room.settingsChanged(true);
  const next = room.state().members.gemini!;
  assert.equal(room.state().config.lead, 'gemini');
  assert.match(live.get(next.id)!.sent[0].text, /Done/);
  assert.deepEqual((await room.send({ text: '@all' })).speakers, ['gemini']);
});

test('either ACP provider refreshes both quota groups while preserving native Claude usage', async (t) => {
  let reads = 0;
  const snapshots = () => quotaWindows({
    'gemini-5h': { remaining_fraction: 0.8 }, 'gemini-weekly': { remaining_fraction: 0.7 },
    '3p-5h': { remaining_fraction: 0.5, reset_time: '1970-01-01T00:00:00Z' }, '3p-weekly': { remaining_fraction: 0.25 },
    unrelated: { remaining_fraction: 1 },
  });
  const { hub, project, reply, live } = fixture(t, async () => { reads++; return snapshots(); });
  const cfg = hub.settings();
  const g = hub.createSession('gemini', project);
  const a = hub.createSession('agy-claude', project);
  const c = hub.createSession('claude', project);
  hub.sendMessage(c.id, 'go', []);
  const native: UsageInfo = { provider: 'claude', rateLimitType: 'five_hour', utilization: .1, windowMinutes: 300, resetsAt: null };
  live.get(c.id)!.options.onEvent({ type: 'usage.updated', payload: native });
  hub.sendMessage(g.id, 'go', []);
  hub.sendMessage(a.id, 'go', []);
  hub.updateSettings({ ...cfg, gemini: { ...cfg.gemini, enabled: false } });
  reply(g.id, 'done');
  await setImmediate();
  assert.equal(reads, 1);
  assert.deepEqual(Object.keys(hub.usage).sort(), ['3p-5h', '3p-weekly', 'five_hour', 'gemini-5h', 'gemini-weekly']);
  assert.equal(hub.usage['3p-5h'].resetsAt, null);
  for (const [key, value] of Object.entries(hub.usage)) {
    if (key === 'five_hour') assert.deepEqual(value, native);
    else assert.equal(value.provider, key.startsWith('3p-') ? 'agy-claude' : 'gemini');
    if (key.endsWith('weekly')) assert.equal(value.windowMinutes, 10080);
  }
  hub.updateSettings({ ...cfg, 'agy-claude': { ...cfg['agy-claude'], enabled: false } });
  reply(a.id, 'done');
  assert.equal(reads, 2);
  hub.sendMessage(g.id, 'again', []);
  hub.updateSettings({ ...hub.settings(), gemini: { ...cfg.gemini, enabled: false } });
  reply(g.id, 'done');
  assert.equal(reads, 2);
});

for (const multiRoom of [false, true]) test(`Active Topics migration preserves durable data from the ${multiRoom ? 'multi-Room' : 'single-Room'} schema`, (t) => {
  const root = mkdtempSync(join(tmpdir(), 'mindeck-room-migration-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'legacy.db');
  const legacy = new DatabaseSync(path);
  legacy.exec(`
    CREATE TABLE room_memories(id TEXT PRIMARY KEY,text TEXT,created_at TEXT,updated_at TEXT,room_id TEXT);
    INSERT INTO room_memories VALUES ('m','keep me','then','then','w');
    CREATE TABLE sessions(id TEXT PRIMARY KEY, provider TEXT, cwd TEXT, provider_session_id TEXT, status TEXT, created_at TEXT, updated_at TEXT, room_kind TEXT);
    INSERT INTO sessions VALUES ('lead','codex','/room','native','idle','then','then','lead'), ('ordinary','codex','/project',NULL,'idle','then','then',NULL);
    CREATE TABLE room_members(provider TEXT PRIMARY KEY,session_id TEXT REFERENCES sessions(id),last_synced_seq INTEGER,updated_at TEXT);
    INSERT INTO room_members VALUES ('codex','lead',42,'then');
    CREATE TABLE room_entries(seq INTEGER PRIMARY KEY AUTOINCREMENT,kind TEXT CHECK(kind IN ('user','assistant','task.started','task.completed','error')),
      provider TEXT,model TEXT,session_id TEXT,payload TEXT,created_at TEXT);
    CREATE VIEW room_search_text AS SELECT seq,json_extract(payload,'$.text') AS body FROM room_entries;
    CREATE VIRTUAL TABLE room_fts USING fts5(body,tokenize='trigram');
    CREATE TRIGGER room_index_entry AFTER INSERT ON room_entries BEGIN
      INSERT INTO room_fts(rowid,body) SELECT seq,body FROM room_search_text WHERE seq=NEW.seq;
    END;
    INSERT INTO room_entries VALUES (7,'user',NULL,NULL,NULL,'{"text":"legacy needle","attachments":[]}','first'),
      (42,'assistant','codex','model','lead','{"text":"legacy reply","messageId":"m","durationMs":1,"costUsd":null}','last');
  `);
  if (multiRoom) legacy.exec(`
    ALTER TABLE sessions ADD COLUMN room_id TEXT;
    UPDATE sessions SET room_id='w' WHERE id='lead';
    ALTER TABLE room_entries ADD COLUMN room_id TEXT NOT NULL DEFAULT 'global';
    UPDATE room_entries SET room_id='w' WHERE seq=42;
    DROP TABLE room_members;
    CREATE TABLE room_members(room_id TEXT NOT NULL,provider TEXT NOT NULL,session_id TEXT REFERENCES sessions(id),
      last_synced_seq INTEGER,updated_at TEXT,auto_review_sent INTEGER DEFAULT 0,instructions_hash TEXT,PRIMARY KEY(room_id,provider));
    INSERT INTO room_members VALUES ('w','codex','lead',42,'then',0,NULL),('global','codex',NULL,7,'then',0,NULL);
    CREATE TABLE workspaces(id TEXT PRIMARY KEY,path TEXT UNIQUE,alias TEXT,created_at TEXT);
    INSERT INTO workspaces VALUES ('w','/project','Project','then');
    CREATE TABLE schedules(id TEXT PRIMARY KEY,config TEXT,next_run_at TEXT,last_run_at TEXT,last_session_id TEXT,last_error TEXT,created_at TEXT);
    INSERT INTO schedules VALUES ('daily','{}',NULL,'then','ordinary',NULL,'then');
    CREATE TABLE todos(id TEXT PRIMARY KEY,title TEXT,note TEXT,cwd TEXT,session_id TEXT,remind_on TEXT,created_at TEXT,done_at TEXT);
    INSERT INTO todos VALUES ('todo','Follow up','','/project','ordinary',NULL,'then',NULL);
    CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
    INSERT INTO settings VALUES ('defaults','{"roomInstructions":"Keep"}'),('room.lead','"codex"'),('room.w.lead','"claude"'),
      ('room.independentChallenge','{}'),('room.w.lastDispatch.codex','{}'),('room.w.lastDeliveredResult','42');
  `);
  legacy.close();
  const store = openStore(path);
  assert.equal(store.getSession('lead')?.providerSessionId, 'native');
  assert.equal(store.getSession('lead')?.roomId, multiRoom ? 'w' : 'global');
  assert.equal(store.getSession('ordinary')?.roomId, null);
  assert.deepEqual(store.roomMembers(), []);
  assert.deepEqual(store.roomPage('global', 100, 10).entries, []);
  assert.equal(store.listMemories('w')[0].text, 'keep me');
  const entry = store.appendRoomEntry('w', 'user', { text: 'other needle', attachments: [] });
  store.close();
  const reopened = openStore(path);
  t.after(() => reopened.close());
  assert.deepEqual(reopened.searchRoomHistory('global', 'needle', 10), []);
  assert.deepEqual(reopened.searchRoomHistory('w', 'needle', 10).map(h => h.seq), [entry.seq]);
  const db = new DatabaseSync(path);
  try {
    if (multiRoom) {
      assert.deepEqual(reopened.getWorkspace('w'), { id: 'w', path: '/project', alias: 'Project', createdAt: 'then' });
      assert.equal(db.prepare("SELECT last_session_id FROM schedules WHERE id='daily'").get()?.last_session_id, 'ordinary');
      assert.equal(db.prepare("SELECT title FROM todos WHERE id='todo'").get()?.title, 'Follow up');
      assert.deepEqual(Object.fromEntries(db.prepare('SELECT key,value FROM settings').all().map(r => [r.key, JSON.parse(String(r.value))])),
        { defaults: { roomInstructions: 'Keep' }, 'room.lead': 'codex', 'room.w.lead': 'claude' });
    }
    assert.deepEqual(db.prepare("PRAGMA index_info('idx_room_timeline_room_kind_seq')").all().map((r) => r.name), ['topic_id', 'kind', 'seq']);
    assert.throws(() => db.exec('DELETE FROM room_entries WHERE seq>0'), /append-only/);
    assert.throws(() => db.exec("UPDATE room_entries SET room_id='w' WHERE seq>0"), /append-only/);
  } finally { db.close(); }
});

test('Global Room keeps discussion prompts and limits its lead to history and todos', async t => {
  const { room, hub, live, reply, skills, project, connect } = fixture(t);
  skills.save({ name: 'automatic', description: 'Auto discovery', content: 'Skill body', trigger: 'auto' });
  for (const [index, roomInstructions] of ['First directive', 'Changed directive', ''].entries()) {
    hub.updateSettings({ roomInstructions, reviewer: { autoReview: index !== 1 } });
    await room.send({ text: '@codex @claude Discuss' });
    for (const member of Object.values(room.state().members)) {
      const prompt = live.get(member.id)!.sent.at(-1)!.text;
      assert.match(prompt, /以自己的身份独立发言.*跳过共识/);
      assert.match(prompt, /\[用户 #\d+\]/);
      assert.doesNotMatch(prompt, /directive|自定义 Room 指令|自动审核|自动派审|room_dispatch|get_skill|Auto discovery/);
      if (member.roomKind === 'lead' && index === 0) {
        assert.match(prompt, /开放式讨论.*严禁使用 Provider 原生本地文件、终端或联网工具/);
        assert.doesNotMatch(prompt, /scout|execute|review|回调|续派|收尾/);
      }
      reply(member.id, 'OK');
    }
  }
  const id = room.currentLead()!.sessionId;
  assert.equal(hub.canSpawn(id), false);
  assert.throws(() => hub.setSpawnGranted(id, true), { statusCode: 403 });
  const client = await connect(id);
  assert.deepEqual((await client.listTools()).tools.map(t => t.name).sort(), ['add_todo', 'search_room_history']);
  assert.ok(!(await client.callTool({ name: 'add_todo', arguments: { title: 'Discuss later' } })).isError);
  assert.equal(hub.listTodos(false)[0].cwd, null);
  for (const mode of ['scout', 'execute', 'review'] as const) {
    const task = { workspace: project, mode, goal: 'Inspect' };
    assert.equal((await client.callTool({ name: 'room_dispatch', arguments: task })).isError, true);
    await assert.rejects(room.dispatch(id, task), { statusCode: 403 });
  }
  assert.deepEqual(room.state().tasks, []);
});

test('project and global Rooms isolate prompts, members, configuration, streams, MCP searches and task callbacks', async (t) => {
  const { room, rooms, store, hub, connect, reply, live, project } = fixture(t);
  const local = rooms.get('w');
  const localFrames: RoomServerMessage[] = [];
  local.subscribe(0, (m) => localFrames.push(m));
  room.configure({ enabled: ['codex', 'claude'] });
  await room.send({ text: 'global needle 资料' });
  assert.equal(localFrames.length, 1);
  assert.deepEqual(local.state().config, { lead: 'codex', enabled: ['codex'] });
  const { seq } = await local.send({ text: 'project needle 资料' });
  const globalLead = room.state().members.codex!;
  const localLead = local.state().members.codex!;
  assert.deepEqual(store.roomMembers().filter((m) => m.provider === 'codex').map((m) => m.roomId).sort(), ['global', 'w']);
  assert.notEqual(localLead.id, globalLead.id);
  assert.notEqual(localLead.cwd, globalLead.cwd);
  assert.equal(localLead.roomId, 'w');
  assert.ok(live.get(localLead.id)!.sent[0].text.includes(project));
  assert.match(live.get(localLead.id)!.sent[0].text, /Project/);
  assert.doesNotMatch(live.get(localLead.id)!.sent[0].text, /global needle/);
  const delta = { type: 'message.delta' as const, messageId: 'd', text: 'chunk' };
  live.get(globalLead.id)!.options.onEvent(delta);
  live.get(localLead.id)!.options.onEvent(delta);
  assert.deepEqual(localFrames.filter((m) => m.type === 'room.delta'), [{ ...delta, type: 'room.delta', topicId: 'w', roomId: 'w', provider: 'codex' }]);
  const client = await connect(localLead.id);
  async function call(name: string, args: Record<string, unknown>) {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!result.isError, JSON.stringify(result.content));
    return JSON.parse((result.content as { text: string }[])[0].text);
  }
  for (const query of ['needle', '资料']) {
    assert.deepEqual((await call('search_room_history', { query })).map((h: { seq: number }) => h.seq), [seq]);
  }
  assert.deepEqual(await call('search_room_history', { aroundSeq: 1 }), local.page().entries);
  await assert.rejects(room.dispatch(globalLead.id, { mode: 'execute', goal: 'missing path' }), { statusCode: 403 });
  await assert.rejects(local.dispatch(globalLead.id, { mode: 'execute', goal: 'wrong lead' }), { statusCode: 403 });
  const work = await call('room_dispatch', { mode: 'execute', goal: 'default path' });
  assert.equal(hub.getSession(work.sessionId).cwd, project);
  assert.equal(hub.getSession(work.sessionId).roomId, 'w');
  const other = { ...local.state().workspace!, id: 'other', path: join(project, 'other') };
  store.createWorkspace(other);
  const cross = await call('room_dispatch', { mode: 'scout', workspace: other.path, goal: 'explicit path' });
  assert.equal(hub.getSession(cross.sessionId).cwd, other.path);
  assert.equal(hub.getSession(cross.sessionId).roomId, 'w');
  const pending = hub.fileQuestion(work.sessionId, { question: 'Which?', options: [], multiSelect: false });
  assert.deepEqual(local.state().pendingRequests.map((p) => p.id), [pending.id]);
  assert.equal(room.state().pendingRequests.length, 0);
  assert.equal(rooms.list().find((s) => s.roomId === 'w')?.pendingCount, 1);
  assert.equal(room.state().tasks.length, 0);
  assert.equal(rooms.get('other').state().tasks.length, 0);
  reply(cross.sessionId, 'project callback');
  assert.match(live.get(localLead.id)!.sent.at(-1)!.text, /project callback/);
  assert.equal(live.get(globalLead.id)!.sent.length, 1);
  assert.ok(room.page().entries.every((e) => e.roomId === 'global'));
  assert.ok(local.page().entries.every((e) => e.roomId === 'w'));
});

test('existing global and project Rooms follow the default until a lead is selected in that Room', (t) => {
  const { room, rooms, hub, store } = fixture(t);
  const project = rooms.get('w');
  const { room: _room, ...legacy } = hub.settings();
  store.setState('defaults', legacy);
  assert.equal(hub.settings().room.defaultLead, 'codex');

  hub.updateSettings({ ...legacy, room: { defaultLead: 'gemini' } });
  hub.updateSettings(legacy);
  for (const current of [room, project]) {
    assert.deepEqual(current.config(), { lead: 'gemini', enabled: ['gemini'] });
  }

  project.configure({ lead: 'claude' });
  room.configure({ enabled: ['gemini'] });
  hub.updateSettings({ ...legacy, room: { defaultLead: 'agy-claude' } });
  assert.deepEqual(room.config(), { lead: 'agy-claude', enabled: ['gemini'] });
  assert.deepEqual(project.config(), { lead: 'claude', enabled: ['claude'] });
});

test('each Room list reads settings once and applies the current default and each project lead', (t) => {
  const { rooms, hub, store, project } = fixture(t);
  store.createWorkspace({ id: 'other', path: join(project, 'other'), alias: 'Other', createdAt: new Date().toISOString() });
  rooms.get('w').configure({ lead: 'claude' });
  rooms.get('other').configure({ lead: 'gemini' });
  const settings = hub.settings();
  const reads = t.mock.method(hub, 'settings');
  function listLeads() {
    reads.mock.resetCalls();
    const leads = Object.fromEntries(rooms.list().map(({ roomId, lead }) => [roomId, lead]));
    assert.equal(reads.mock.callCount(), 1);
    return leads;
  }
  assert.deepEqual(listLeads(), { global: 'codex', w: 'claude', other: 'gemini' });
  hub.updateSettings({ ...settings, room: { defaultLead: 'agy-claude' }, claude: { ...settings.claude, enabled: false } });
  assert.deepEqual(listLeads(), { global: 'agy-claude', w: 'codex', other: 'gemini' });
});

test('Rooms follow the available fallback and return to the preferred lead when it recovers', (t) => {
  const { room, rooms, hub } = fixture(t);
  const project = rooms.get('w');
  const settings = hub.settings();
  hub.updateSettings({ ...settings, room: { defaultLead: 'deepseek' } });
  for (const current of [room, project]) {
    assert.deepEqual(current.config(), { lead: 'codex', enabled: ['codex'] });
  }

  hub.updateSettings({ ...hub.settings(), deepseek: { ...settings.deepseek, apiKey: 'test' } });
  for (const current of [room, project]) {
    assert.deepEqual(current.config(), { lead: 'deepseek', enabled: ['deepseek'] });
  }
});

test('a new project Room defaults to its available lead independently of global configuration', (t) => {
  const { rooms, room, hub } = fixture(t);
  room.configure({ lead: 'gemini', enabled: ['gemini', 'claude'] });
  const settings = hub.settings();
  hub.updateSettings({ ...settings, codex: { ...settings.codex, enabled: false } });
  const local = rooms.get('w');
  assert.deepEqual(local.config(), { lead: 'claude', enabled: ['claude'] });
  local.configure({ lead: 'gemini' });
  assert.deepEqual(local.config(), { lead: 'gemini', enabled: ['gemini'] });
  assert.deepEqual(room.config(), { lead: 'gemini', enabled: ['claude', 'gemini'] });
});

test('parallel discussion members allow repository review and writes, and execute forks detach from topics', async t => {
  const { room, rooms, hub, root, project } = fixture(t);
  await room.send({ text: '@all Discuss' });
  await rooms.get('global', rooms.add('global').id).send({ text: 'Discuss separately' });
  assert.equal(hub.repositoryBusyReason(root, 'review'), undefined);
  assert.equal(hub.repositoryBusyReason(root, 'write'), undefined);
  const source = hub.createSession('codex', project, { roomKind: 'execute', roomId: 'global', topicId: room.topicId });
  const fork = await hub.forkSession(source.id, undefined, false);
  assert.equal(hub.getSession(fork.id).topicId, null);
});

test('parallel topics isolate members, preserve callbacks and archive searchable history', async t => {
  const { rooms, store, hub, live, reply } = fixture(t);
  const original = rooms.get('w');
  await original.send({ text: 'original question' });
  const lead = original.currentLead()!;
  const worker = await original.dispatch(lead.sessionId, { mode: 'execute', goal: 'original job' });
  const parallel = rooms.get('w', rooms.add('w').id);
  assert.deepEqual(store.activeTopics('w').map(t => t.id), [original.topicId, parallel.topicId]);
  assert.equal(rooms.get('w').topicId, parallel.topicId);
  assert.deepEqual(parallel.page().entries, []);
  const pending = hub.createPending(lead.sessionId, { kind: 'question', toolUseId: 'topic-question', questions: [{ question: 'Which?', header: 'Choice', options: [], multiSelect: false }] }, new AbortController().signal);
  assert.equal(parallel.state().pendingRequests.length, 0);
  assert.throws(() => rooms.remove('w', original.topicId, false), { statusCode: 409 });
  hub.resolvePending(original.state().pendingRequests[0]!.id, { kind: 'question', answers: {}, response: 'first' });
  await pending;
  assert.throws(() => rooms.remove('w', original.topicId, true), { statusCode: 409 });
  reply(lead.sessionId, 'original answer');
  assert.throws(() => rooms.remove('w', original.topicId, false), { statusCode: 409 });
  await parallel.send({ text: 'parallel question' });
  const other = parallel.currentLead()!;
  assert.notEqual(other.sessionId, lead.sessionId);
  assert.doesNotMatch(live.get(other.sessionId)!.sent[0].text, /original question/);
  reply(worker.sessionId, 'original result');
  await setImmediate();
  assert.match(live.get(lead.sessionId)!.sent.at(-1)!.text, /original result/);
  assert.equal(live.get(other.sessionId)!.sent.length, 1);
  reply(lead.sessionId, 'original conclusion');
  store.setState(`room.${parallel.topicId}.lastDispatch.codex`, 12);
  rooms.remove('w', original.topicId, false);
  assert.equal(store.getState(`room.${original.topicId}.lastDeliveredResult`), null);
  assert.equal(store.getState(`room.${original.topicId}.lastDispatch.codex`), null);
  assert.equal(store.getState(`room.${parallel.topicId}.lastDispatch.codex`), 12);
  assert.throws(() => rooms.get('w', original.topicId), { statusCode: 404 });
  assert.ok(store.searchRoomHistory('w', 'original conclusion', 10).length);
  reply(other.sessionId, 'parallel answer');
  const beforeRead = rooms.list().find(r => r.roomId === 'w')!;
  assert.equal(beforeRead.unread, 1);
  assert.equal(beforeRead.topics[0].title, 'parallel question');
  store.markTopicRead(parallel.topicId, parallel.page().entries.at(-1)!.seq);
  assert.equal(rooms.list().find(r => r.roomId === 'w')!.unread, 0);
  const replacement = rooms.remove('w', parallel.topicId, true);
  assert.equal(store.activeTopics('w').length, 1);
  assert.deepEqual(rooms.get('w', replacement.id).page().entries, []);
  const fallback = rooms.remove('w', replacement.id, false);
  assert.notEqual(fallback.id, replacement.id);
  assert.equal(store.activeTopics('w').length, 1);
});

test('recently closed topics use the close time, require a conversation, and return the newest 20 in the Room', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) });
  const { rooms, store } = fixture(t);
  const day = 24 * 3600_000;
  const userTopic = (roomId: string, title: string) => {
    const id = rooms.add(roomId).id;
    store.appendRoomEntry(id, 'user', { text: title, attachments: [] });
    return id;
  };
  const old = userTopic('w', 'old');
  const boundary = userTopic('w', 'boundary');
  rooms.remove('w', old, false);
  t.mock.timers.tick(day);
  rooms.remove('w', boundary, false);
  const closedAt = new Date().toISOString();
  t.mock.timers.tick(7 * day);
  rooms.remove('w', rooms.add('w').id, false);
  const errorOnly = rooms.add('w').id;
  store.appendRoomEntry(errorOnly, 'error', { message: 'error only' });
  rooms.remove('w', errorOnly, false);
  rooms.remove('global', userTopic('global', 'other Room'), false);
  const assistantOnly = rooms.add('w').id;
  store.appendRoomEntry(assistantOnly, 'assistant', { text: 'reply', messageId: 'reply', durationMs: null, costUsd: null });
  rooms.remove('w', assistantOnly, false);
  assert.deepEqual(rooms.closedTopics('w').map(t => ({ ...t })), [
    { id: assistantOnly, title: '', closedAt: new Date().toISOString() }, { id: boundary, title: 'boundary', closedAt },
  ]);
  assert.throws(() => rooms.closedTopics('missing'), { statusCode: 404 });
  const ids = [];
  for (let i = 0; i < 21; i++) {
    t.mock.timers.tick(1);
    const id = userTopic('w', 'recent ' + i);
    rooms.remove('w', id, false);
    ids.unshift(id);
  }
  assert.deepEqual(rooms.closedTopics('w').map(t => t.id), ids.slice(0, 20));
});

test('restoring a topic preserves history and read position without redelivering settled tasks', t => {
  const { rooms, store, project } = fixture(t);
  const id = rooms.get('w').topicId;
  const user = store.appendRoomEntry(id, 'user', { text: 'Original title', attachments: [] });
  const task = { mode: 'execute' as const, workspace: project, alias: 'Project' };
  const start = store.appendRoomEntry(id, 'task.started', { ...task, title: 'Inspect', goal: 'Inspect' });
  const result = store.appendRoomEntry(id, 'task.completed', { ...task, startedSeq: start.seq, outcome: 'completed', summary: 'Done' });
  store.appendRoomEntry(id, 'assistant', { text: 'Conclusion', messageId: 'reply', durationMs: null, costUsd: null });
  const history = [...store.roomAfter(id, 0)];
  store.markTopicRead(id, user.seq);
  const next = rooms.remove('w', id, false);
  const events: RoomServerMessage[] = [];
  rooms.get('w', next.id).subscribe(0, msg => { if (msg.type === 'room.topics') events.push(msg); });
  assert.throws(() => rooms.restore('global', id), { statusCode: 404 });
  assert.throws(() => rooms.restore('w', 'missing'), { statusCode: 404 });
  assert.deepEqual(rooms.restore('w', id), { id });
  assert.deepEqual(events, [{ type: 'room.topics', roomId: 'w', topicId: id }]);
  assert.deepEqual(rooms.closedTopics('w'), []);
  assert.equal(store.activeTopics('w').find(t => t.id === id)?.readSeq, user.seq);
  assert.deepEqual([...store.roomAfter(id, 0)], history);
  const receipt = `room.${id}.lastDeliveredResult`;
  assert.equal(store.getState(receipt), result.seq);
  rooms.recover();
  rooms.settingsChanged(true);
  assert.deepEqual(store.roomMembers(id), []);
  events.length = 0;
  // 活跃话题重试时不能推进正在使用的投递游标。
  store.setState(receipt, user.seq);
  assert.deepEqual(rooms.restore('w', id), { id });
  assert.equal(store.getState(receipt), user.seq);
  assert.deepEqual(events, []);
});

test('Room rotation uses elapsed idle time across local midnight', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 10, 20, 23, 30) });
  const { room, reply } = fixture(t);
  await room.send({ text: 'before midnight' });
  const first = room.state().members.codex!;
  reply(first.id, 'acknowledged');
  t.mock.timers.tick(2 * 3600_000);
  await room.send({ text: 'after midnight' });
  assert.equal(room.state().members.codex!.id, first.id);
  reply(first.id, 'acknowledged');
  t.mock.timers.tick(6 * 3600_000 + 1);
  await room.send({ text: 'after long idle' });
  assert.notEqual(room.state().members.codex!.id, first.id);
});

test('recovery delivers each parallel topic’s outstanding task only to its own lead and persists separate receipts', async (t) => {
  const { rooms, store, hub, attachments, root, live, reply, project } = fixture(t);
  const local = rooms.get('w');
  const room = rooms.get('w', rooms.add('w').id);
  await local.send({ text: 'local request' });
  await room.send({ text: 'global request' });
  const a = local.state().members.codex!;
  const b = room.state().members.codex!;
  const localTask = await local.dispatch(a.id, { mode: 'scout', goal: 'local work' });
  const globalTask = await room.dispatch(b.id, { mode: 'scout', workspace: project, goal: 'global work' });
  reply(a.id, 'waiting');
  reply(b.id, 'waiting');
  rooms.close();
  reply(localTask.sessionId, 'local result');
  reply(globalTask.sessionId, 'global result');
  const recovered = createRooms(store, hub, attachments, join(root, 'room'));
  try {
    recovered.recover();
    recovered.recover();
    for (const [lead, wanted, excluded] of [[a, /local result/, /global result/], [b, /global result/, /local result/]] as const) {
      const sent = live.get(lead.id)!.sent;
      assert.equal(sent.length, 2);
      assert.match(sent[1].text, wanted);
      assert.doesNotMatch(sent[1].text, excluded);
    }
  } finally { recovered.close(); }
});

test('Room Clarify accepts attachments or current-topic context and normal review syncs discussion history', async (t) => {
  const { rooms, live, reply, attachments } = fixture(t);
  let room = rooms.get();
  const clarify = () => room.send({ text: '', workflow: 'clarify' });
  const plan = () => room.review({ kind: 'review-decide', reviewers: ['claude'], focus: 'Check @all assumptions' });
  await assert.rejects(clarify, /Message or attachments required/);
  const file = await attachments.saveStream('room', 'idea.txt', 'text/plain', uploadStream('first idea'));
  await room.send({ text: '', workflow: 'clarify', attachmentIds: [file.id] });
  const lead = room.state().members.codex!;
  const prompt = live.get(lead.id)!.sent[0].text;
  assert.match(prompt, /提出最关键的澄清问题/);
  assert.doesNotMatch(prompt, /room_dispatch/);
  assert.match(prompt, /first idea/);
  assert.doesNotMatch(prompt, /ask_user/);
  reply(lead.id, 'Which boundary matters?');
  await clarify();
  reply(lead.id, 'Goal confirmed');
  await plan();
  const advisor = room.state().members.claude!;
  assert.equal(live.get(lead.id)!.sent.length, 2);
  assert.deepEqual(Object.keys(room.state().members).sort(), ['claude', 'codex']);
  assert.match(live.get(advisor.id)!.sent[0].text, /Goal confirmed/);
  assert.match(live.get(advisor.id)!.sent[0].text, /反例/);
  assert.match(live.get(advisor.id)!.sent[0].text, /Check @all assumptions/);
  reply(advisor.id, 'Consider this edge case');
  reply(lead.id, 'Revised plan');
  room = rooms.get('global', rooms.remove('global', room.topicId, true).id);
  assert.equal(room.state().hasConversation, false);
  await assert.rejects(clarify, /Message or attachments required/);
  await assert.rejects(plan, /Question required/);
});

test('role overrides validate against the effective model and empty values inherit provider settings', (t) => {
  const { hub } = fixture(t);
  const settings = hub.settings();
  const codex = { ...settings.codex, model: 'gpt-6.2-sol', effort: 'ultra' };
  hub.updateSettings({ ...settings, codex, room: { defaultLead: 'codex', leadModel: '  ', leadEffort: ' ultra ',
    worker: { provider: 'deepseek', effort: 'ignored' } }, reviewer: { provider: 'gemini', model: '', effort: ' ' } });
  const saved = hub.settings();
  assert.deepEqual(saved.room, { defaultLead: 'codex', leadEffort: 'ultra', worker: { provider: 'deepseek' } });
  assert.deepEqual(saved.reviewer, { provider: 'gemini', autoReview: true });
  for (const patch of [
    { room: { ...saved.room, leadModel: 'gpt-6-luna' } },
    { room: { ...saved.room, worker: { provider: 'claude', model: 'gpt-6.2-sol' } } },
    { reviewer: { provider: 'gemini', effort: 'max' } },
    { codex: { ...codex, model: 'gpt-6-luna', effort: 'high' } },
  ] as const) {
    assert.throws(() => hub.updateSettings({ ...saved, ...patch }), { statusCode: 400 });
    assert.deepEqual(hub.settings(), saved);
  }
  hub.updateSettings({ ...saved, room: { defaultLead: 'claude' } });
  assert.deepEqual(hub.settings().room.worker, saved.room.worker);
});

test('Room lead and worker apply overrides only to matching providers and rotate on effective lead changes', async (t) => {
  const { rooms, hub, reply } = fixture(t);
  const settings = hub.settings();
  hub.updateSettings({ ...settings, codex: { ...settings.codex, model: 'gpt-6.2-astra', effort: 'ultra' },
    room: { defaultLead: 'codex', leadModel: 'gpt-6-luna', worker: { provider: 'claude', model: 'claude-sonnet-5-5', effort: 'max' } } });
  const room = rooms.get('w');
  await room.send({ text: 'first' });
  const lead = room.state().members.codex!;
  assert.equal(lead.model, 'gpt-6-luna');
  assert.equal(lead.effort, null);
  reply(lead.id, 'ready');
  await room.send({ text: 'second' });
  assert.equal(room.state().members.codex!.id, lead.id);
  for (const mode of ['scout', 'execute'] as const) {
    const worker = hub.getSession((await room.dispatch(lead.id, { mode, goal: 'inspect' })).sessionId);
    assert.deepEqual([worker.provider, worker.model, worker.effort], ['claude', 'claude-sonnet-5-5', 'max']);
    const alternate = hub.getSession((await room.dispatch(lead.id, { mode, goal: 'inspect', provider: 'codex' })).sessionId);
    assert.deepEqual([alternate.provider, alternate.model, alternate.effort], ['codex', 'gpt-6.2-astra', 'ultra']);
  }
  reply(lead.id, 'ready');
  const current = hub.settings();
  hub.updateSettings({ ...current, room: { ...current.room, leadEffort: 'low' } });
  await room.send({ text: 'third' });
  const rotated = room.state().members.codex!;
  assert.notEqual(rotated.id, lead.id);
  assert.equal(rotated.effort, 'low');
  reply(rotated.id, 'ready');
  room.configure({ lead: 'claude', enabled: ['claude', 'codex'] });
  await room.send({ text: 'handoff' });
  const members = room.state().members;
  assert.deepEqual([members.claude!.model, members.claude!.effort], [null, null]);
  assert.deepEqual([members.codex!.model, members.codex!.effort], ['gpt-6.2-astra', 'ultra']);
});

test('MCP review dispatch returns an independent read-only task with the goal and staged, unstaged or clean Git evidence', async (t) => {
  const { rooms, hub, project, live, connect, reply } = fixture(t);
  mkdirSync(project);
  const git = (...args: string[]) => execFileSync('git', ['-C', project, ...args]);
  git('init', '-q');
  const current = hub.settings();
  hub.updateSettings({ ...current, gemini: { ...current.gemini, permissionMode: 'bypass' },
    reviewer: { provider: 'gemini', model: 'gemini-4-carbon', effort: 'high' } });
  const room = rooms.get('w');
  await room.send({ text: 'Inspect the patch' });
  const lead = room.state().members.codex!;
  const client = await connect(lead.id);
  for (const clean of [true, false]) {
    if (!clean) {
      writeFileSync(join(project, 'tracked'), 'staged text\n');
      git('add', 'tracked');
      writeFileSync(join(project, 'tracked'), 'unstaged text\n');
      writeFileSync(join(project, 'new.txt'), 'untracked\n');
    }
    const goal = 'Check the storage contract';
    const result = await client.callTool({ name: 'room_dispatch', arguments: { mode: 'review', goal } });
    assert.ok(!result.isError);
    const { sessionId } = JSON.parse((result.content as { text: string }[])[0].text);
    const worker = room.state().tasks.find(s => s.id === sessionId)!;
    assert.deepEqual([worker.parentId, worker.taskMode, worker.roomKind, worker.permissionMode], [lead.id, 'review', 'scout', 'approval']);
    assert.deepEqual([worker.provider, worker.model, worker.effort], ['gemini', 'gemini-4-carbon', 'high']);
    const prompt = live.get(worker.id)!.sent[0].text;
    assert.ok(prompt.includes(goal));
    assert.equal(prompt.match(/【阻断缺陷】/g)?.length, 1);
    assert.match(prompt, /最后一条回复中汇总完整评审/);
    assert.match(prompt, /read_file.*list_dir.*grep_search.*find_by_name/);
    if (clean) assert.match(prompt, /工作区干净/);
    else for (const part of ['(staged)', '(unstaged)', '+staged text', '+unstaged text', 'new.txt']) assert.ok(prompt.includes(part), part);
    const tools = await (await connect(worker.id)).listTools();
    assert.deepEqual(tools.tools.map(tool => tool.name), ['get_skill']);
    reply(worker.id, 'Review complete');
  }
  const other = hub.getSession((await room.dispatch(lead.id, { mode: 'review', goal: 'Check changes', provider: 'claude' })).sessionId);
  assert.deepEqual([other.provider, other.model, other.effort], ['claude', null, null]);
});

test('an execute in another Room blocks both review entry points until it finishes', async (t) => {
  const { rooms, project, root, store, reply, connect } = fixture(t);
  mkdirSync(project);
  execFileSync('git', ['init', '-q', project]);
  store.createWorkspace({ id: 'other', path: join(root, 'other'), alias: 'Other', createdAt: new Date().toISOString() });
  const room = rooms.get('w');
  const parallel = rooms.get('w', rooms.add('w').id);
  await parallel.send({ text: 'Implement' });
  await room.send({ text: 'Review' });
  const execute = await parallel.dispatch(parallel.state().members.codex!.id, { workspace: project, mode: 'execute', goal: 'Edit' });
  const mcp = await connect(room.state().members.codex!.id);
  const dispatch = () => mcp.callTool({ name: 'room_dispatch', arguments: { mode: 'review', goal: 'Check' } });
  const before = room.page().entries;
  const reason = /Wait for the current execute task/;
  assert.match((await room.reviewStatus()).busyReason!, reason);
  const rejected = await dispatch();
  assert.equal(rejected.isError, true);
  assert.match((rejected.content as { text: string }[])[0].text, reason);
  await assert.rejects(room.review({ kind: 'code', provider: 'claude' }), { statusCode: 409, message: reason });
  assert.deepEqual(room.page().entries, before);
  await rooms.get('other').review({ kind: 'code', provider: 'codex' });
  reply(execute.sessionId, 'Done');
  assert.equal((await room.reviewStatus()).busy, false);
  assert.ok(!(await dispatch()).isError);
});

for (const entry of ['manual', 'dispatch'] as const) {
  test(`a ${entry} review blocks execute across Rooms during Git collection and until settlement`, async (t) => {
    const { rooms, project, store, root, reply } = fixture(t);
    const local = rooms.get('w');
    const parallel = rooms.get('w', rooms.add('w').id);
    await parallel.send({ text: 'Implement' });
    await local.send({ text: 'Review' });
    const lead = local.state().members.codex!;
    const startReview = () => entry === 'manual'
      ? local.review({ kind: 'code', provider: 'claude' })
      : local.dispatch(lead.id, { mode: 'review', provider: 'claude', goal: 'Check' });
    const execute = (workspace = project) => parallel.dispatch(parallel.state().members.codex!.id, { workspace, mode: 'execute', goal: 'Edit' });

    // 缺失目录让资料收集失败；后续派工必须能重新取得工作区。
    await assert.rejects(startReview(), { code: 'ENOENT' });
    reply((await execute()).sessionId, 'Done');
    mkdirSync(project);
    execFileSync('git', ['init', '-q', project]);
    const preparing = startReview();
    assert.equal(local.state().tasks.length, 0);
    const blocked = { statusCode: 409, message: /current review.*finish before starting an execute/ };
    await assert.rejects(execute(), blocked);
    const other = join(root, 'other');
    store.createWorkspace({ id: 'other', path: other, alias: 'Other', createdAt: 'now' });
    await execute(other);
    await preparing;
    const [review] = local.state().tasks;
    assert.equal(review.taskMode, 'review');
    await assert.rejects(execute(), blocked);
    reply(review.id, 'Verified');
    assert.ok((await execute()).sessionId);
  });
}

test('Room callbacks retain blocking findings, a session reference and the conclusion of long reports', async (t) => {
  const { rooms, live, reply } = fixture(t);
  const room = rooms.get('w');
  await room.send({ text: 'Check' });
  const lead = room.state().members.codex!;
  for (const mode of ['execute', 'review'] as const) {
    for (const length of [6000, 6001, 9000]) {
      const { sessionId } = await room.dispatch(lead.id, { mode, goal: 'Check' });
      const report = 'P0: blocking finding'.padEnd(length - 10, '中') + 'Conclusion';
      reply(sessionId, report);
      const end = room.page().entries.at(-1)!;
      assert.ok(end.kind === 'task.completed');
      const summary = end.payload.summary;
      if (length === 6000) assert.equal(summary, report);
      else {
        assert.ok(summary.length <= 6000);
        assert.ok(summary.startsWith(report.slice(0, 4600)));
        assert.ok(summary.includes('已截断') && summary.includes(sessionId));
        assert.ok(summary.endsWith(report.slice(-1000)));
      }
      assert.ok(live.get(lead.id)!.sent.at(-1)!.text.includes(JSON.stringify(summary)));
    }
  }
});

test('project reviews dispatch the selected read-only scout, record intent, and wake their own Lead on completion', async (t) => {
  const { rooms, room: global, hub, project, live, reply, store } = fixture(t);
  mkdirSync(project);
  const git = (...args: string[]) => execFileSync('git', ['-C', project, ...args]);
  git('init', '-q');
  writeFileSync(join(project, 'tracked'), 'initial\n');
  git('add', '.');
  writeFileSync(join(project, 'tracked'), 'worktree\n');
  writeFileSync(join(project, '.gitignore'), 'ignored\n');
  writeFileSync(join(project, 'ignored'), 'private\n');
  const room = rooms.get('w');
  hub.updateSettings({ ...hub.settings(), reviewer: { provider: 'claude', model: 'claude-sonnet-5-5', effort: 'high' } });
  assert.deepEqual(await room.reviewStatus(), { files: 2, busy: false });
  for (const kind of ['code', 'simplify'] as const) {
    const provider = kind === 'code' ? 'claude' : 'gemini';
    const body = { kind, provider: kind === 'simplify' ? 'gemini' : undefined, focus: 'Check data flow' } as const;
    await assert.rejects(global.review(body), /project Room/);
    const turnsBeforeCompletion = () => {
      const lead = room.state().members.codex;
      return lead ? live.get(lead.id)!.sent.length : 0;
    };
    const previousTurns = turnsBeforeCompletion();
    await room.review(body);
    const worker = room.state().tasks[0];
    assert.equal(worker.roomKind, 'scout');
    assert.equal(worker.taskMode, kind === 'code' ? 'review' : 'scout');
    if (kind === 'code') assert.deepEqual([worker.model, worker.effort], ['claude-sonnet-5-5', 'high']);
    assert.equal(worker.cwd, project);
    assert.equal(worker.provider, provider);
    assert.equal(worker.roomId, 'w');
    assert.equal(turnsBeforeCompletion(), previousTurns);
    const [intent, start] = room.page().entries.slice(-2);
    assert.ok(intent.kind === 'user' && intent.payload.text.includes('Check data flow'));
    assert.ok(start.kind === 'task.started' && start.sessionId === worker.id);
    const prompt = live.get(worker.id)!.sent[0].text;
    assert.match(prompt, /Check data flow/);
    if (kind === 'code') {
      assert.match(prompt, /\+initial/);
      assert.match(prompt, /\+worktree/);
    }
    assert.equal((await room.reviewStatus()).busy, true);
    await assert.rejects(room.review(body), /Wait for workspace tasks/);
    assert.equal(room.page().entries.at(-1)?.seq, start.seq);
    reply(worker.id, 'verified ' + kind);
    const end = room.page().entries.at(-1)!;
    assert.ok(end.kind === 'task.completed' && end.payload.startedSeq === start.seq && end.payload.outcome === 'completed');
    const lead = room.state().members.codex!;
    assert.ok(live.get(lead.id)!.sent.at(-1)!.text.includes('verified ' + kind));
    reply(lead.id, 'Summary');
    assert.equal(hub.repositoryBusyReason(project), undefined);
  }
  store.deleteWorkspace('w');
  await assert.rejects(room.review({ kind: 'simplify', provider: 'codex' }), /project Room/);
  assert.equal(global.page().entries.length, 0);
});

test('managed skills reach all five providers, including steers, without expanding message history', (t) => {
  const { hub, live, skills, project, store } = fixture(t);
  const settings = hub.settings();
  hub.updateSettings({ ...settings, deepseek: { ...settings.deepseek, apiKey: 'test' } });
  skills.save({ name: 'manual', description: 'Manual hint', content: 'Explicit body' });
  for (const provider of providerIds) {
    const session = hub.createSession(provider, project);
    hub.sendMessage(session.id, '$native first', []);
    assert.equal(live.get(session.id)!.sent[0].text, '$native first');
    hub.sendMessage(session.id, '$manual second', []);
    const prompt = live.get(session.id)!.sent[1].text;
    assert.match(prompt, /^\[MinDeck skill: manual\]\nExplicit body\n\[\/MinDeck skill: manual\]/);
    assert.match(prompt, /\$manual second/);
    assert.equal(store.latestEvent(session.id, 'message.user')!.payload.text, '$manual second');
  }
});

test('Room skill bodies, auto discovery and dispatch honor role and history boundaries', async (t) => {
  const { rooms, project, hub, live, skills, root, connect, store } = fixture(t);
  const room = rooms.get('w');
  skills.save({ name: 'audit', description: 'Manual description', content: 'Explicit instruction' });
  writeFileSync(join(root, 'skills/audit/reference.txt'), 'reference');
  skills.save({ name: 'format', description: 'Format a report', content: 'Fetched instruction', trigger: 'auto' });
  const original = '$audit review @codex @claude';
  await room.send({ text: original });
  const { codex: lead, claude: advisor } = room.state().members;
  for (const id of [lead!.id, advisor!.id]) {
    const prompt = live.get(id)!.sent[0].text;
    assert.ok(prompt.includes(skills.get('audit').dirPath!));
    assert.match(prompt, /Explicit instruction/);
    assert.doesNotMatch(prompt, /Fetched instruction|Manual description/);
    assert.equal(prompt.includes('format: Format a report'), id === lead!.id);
    assert.equal(store.latestEvent(id, 'message.user')!.payload.text, original);
  }
  assert.deepEqual(room.page().entries.find((e) => e.kind === 'user')?.payload.text, original);
  const client = await connect(lead!.id);
  const ordinary = hub.createSession('claude', project);
  hub.sendMessage(ordinary.id, 'help', []);
  assert.match(live.get(ordinary.id)!.sent[0].text, /format: Format a report/);
  const readers = [client, await connect(ordinary.id)];
  for (const mode of ['execute', 'scout']) {
    const result = await client.callTool({ name: 'room_dispatch', arguments: { mode, workspace: project, goal: 'check report', skills: ['audit', 'unknown'] } });
    assert.ok(!result.isError, JSON.stringify(result.content));
    const { sessionId } = JSON.parse((result.content as { text: string }[])[0].text);
    const prompt = live.get(sessionId)!.sent[0].text;
    assert.match(prompt, /^\[MinDeck Room Lead\]/);
    assert.doesNotMatch(prompt, /room_dispatch|sessionId/);
    assert.ok(!prompt.includes(lead!.id));
    assert.deepEqual(store.latestEvent(sessionId, 'message.user')!.payload.source,
      { kind: 'session', sessionId: lead!.id, title: lead!.title, provider: lead!.provider });
    assert.match(prompt, /Explicit instruction/);
    assert.ok(prompt.includes(skills.get('audit').dirPath!));
    assert.match(prompt, /format: Format a report/);
    assert.doesNotMatch(prompt, /Fetched instruction/);
    assert.equal(store.latestEvent(sessionId, 'message.user')!.payload.text, 'check report');
    readers.push(await connect(sessionId));
  }
  for (const reader of readers) {
    const result = await reader.callTool({ name: 'get_skill', arguments: { name: 'format' } });
    assert.deepEqual(JSON.parse((result.content as { text: string }[])[0].text), skills.get('format'));
    assert.equal((await reader.callTool({ name: 'get_skill', arguments: { name: '../secret' } })).isError, true);
  }
  const config = codexToolConfig('scout', mindeckMcpFor('http://localhost/mcp', 'id'), ['mindeck', 'external']);
  assert.deepEqual((config['mcp_servers.mindeck'] as { enabled_tools: string[] }).enabled_tools, ['get_skill']);
  assert.equal(config['mcp_servers.external.enabled'], false);
});

for (const initial of [true, false]) {
  test(`hot Lead syncs auto-review changes exactly once across Room recovery (initial ${initial})`, async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'mindeck-auto-review-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const prompts = async ({ rooms, live, reply }: ReturnType<typeof fixture>) => {
      const room = rooms.get('w');
      await room.send({ text: '@codex @claude Continue' });
      const { codex, claude } = room.state().members;
      const lead = live.get(codex!.id)!.sent.at(-1)!.text;
      const advisor = live.get(claude!.id)!.sent.at(-1)!.text;
      assert.doesNotMatch(advisor, /自动审核|自动派审/);
      reply(codex!.id, 'OK');
      reply(claude!.id, 'OK');
      return lead;
    };
    let leadId: string;
    await t.test('deliver before shutdown', async (before) => {
      const first = fixture(before, undefined, root);
      first.hub.updateSettings({ reviewer: { autoReview: initial } });
      assert.equal((await prompts(first)).includes('高风险 Room 改动自动审核'), initial);
      leadId = first.rooms.get('w').state().members.codex!.id;
    });
    await t.test('resume from SQLite', async (after) => {
      const restored = fixture(after, undefined, root);
      restored.rooms.recover();
      assert.equal(restored.hub.settings().reviewer.autoReview, initial);
      assert.doesNotMatch(await prompts(restored), /自动审核|自动派审/);
      for (const enabled of [!initial, initial]) {
        restored.hub.updateSettings({ reviewer: { autoReview: enabled } });
        assert.match(await prompts(restored), enabled ? /派审 goal 只传精简任务上下文/ : /停止自动派审/);
        assert.doesNotMatch(await prompts(restored), /自动审核|自动派审/);
      }
      assert.equal(restored.rooms.get('w').state().members.codex!.id, leadId);
    });
  });
}

for (const initial of ['', 'Old discussion style']) {
  test(`restored hot Room member with ${initial ? 'previous' : 'empty'} instructions handles an empty setting`, async (t) => {
    const { rooms, store, hub, attachments, root, reply, live } = fixture(t);
  const room = rooms.get('w');
    hub.updateSettings({ ...hub.settings(), roomInstructions: initial });
    await room.send({ text: 'Start' });
    const id = room.state().members.codex!.id;
    reply(id, 'OK');
    room.close();
    hub.updateSettings({ ...hub.settings(), roomInstructions: '' });
    const restored = createRoom(store, hub, attachments, join(root, 'room'), 'w');
    t.after(() => restored.close());
    restored.recover();
    await restored.send({ text: 'Continue' });
    assert.equal(restored.state().members.codex!.id, id);
    assert.equal(live.get(id)!.sent.at(-1)!.text.includes('自定义 Room 指令已清除'), !!initial);
    reply(id, 'OK');
    await restored.send({ text: 'Continue again' });
    assert.doesNotMatch(live.get(id)!.sent.at(-1)!.text, /自定义 Room 指令/);
  });
}

test('Room leads and advisors receive current instructions independently of memory on their next turn', async (t) => {
  const { rooms, hub, live, reply } = fixture(t);
  const room = rooms.get('w');
  const configure = (roomInstructions: string) => hub.updateSettings({ ...hub.settings(), sessionInstructions: 'Work sessions only', roomInstructions });
  const speak = async (provider: 'codex' | 'claude') => {
    await room.send({ text: `@${provider} Continue` });
    const { id } = room.state().members[provider]!;
    const prompt = live.get(id)!.sent.at(-1)!.text;
    assert.doesNotMatch(prompt, /Work sessions only/);
    reply(id, 'OK');
    return prompt;
  };
  // Lead 先在空设置下冷启动，参谋稍后在有指令时首次加入。
  assert.doesNotMatch(await speak('codex'), /自定义 Room 指令/);
  configure('Discuss first');
  assert.match(await speak('codex'), /Discuss first/);
  assert.match(await speak('claude'), /Discuss first/);
  for (const provider of ['codex', 'claude'] as const) {
    assert.doesNotMatch(await speak(provider), /Discuss first|自定义 Room 指令/);
  }
  room.remember('Dynamic memory');
  const memoryUpdate = await speak('codex');
  assert.match(memoryUpdate, /Dynamic memory/);
  assert.doesNotMatch(memoryUpdate, /Discuss first/);
  configure('Delegate second');
  const instructionUpdate = await speak('codex');
  assert.match(instructionUpdate, /Delegate second/);
  assert.doesNotMatch(instructionUpdate, /Dynamic memory|Discuss first/);
  assert.match(await speak('claude'), /Delegate second/);
  configure('  ');
  for (const provider of ['claude', 'codex'] as const) {
    assert.match(await speak(provider), /自定义 Room 指令已清除/);
    assert.doesNotMatch(await speak(provider), /自定义 Room 指令|Delegate second/);
  }
});

test('cold Room history folds only older task results above 50,000 and keeps the union of both recent windows', t => {
  const { store, room, hub, project } = fixture(t);
  const topic = room.topicId;
  const lead = hub.createSession('codex', project, { roomKind: 'lead' });
  const advisor = hub.createSession('gemini', project, { roomKind: 'advisor' });
  const worker = hub.createSession('claude', project);
  const user = (text: string) => store.appendRoomEntry(topic, 'user', { text, attachments: [] });
  const answer = (text: string, session = lead) => store.appendRoomEntry(topic, 'assistant', {
    text, messageId: randomUUID(), costUsd: null, durationMs: null,
  }, session);
  const task = (n: number) => store.appendRoomEntry(topic, 'task.completed', {
    startedSeq: n, mode: 'scout', workspace: project, alias: 'Project', outcome: 'completed',
    summary: `task ${n}\n` + 'x'.repeat(1000) + ` tail ${n}`,
  }, worker);
  const history = (seq: number) => coldRoomHistory(store, topic, seq);
  const full = (entry: ReturnType<typeof task>) =>
    `[#${entry.seq} task.completed claude] ` + JSON.stringify({ sessionId: worker.id, ...entry.payload });

  const first = user('original goal');
  const old = task(1);
  const discussion = user('discuss results');
  const results = [task(2), task(3), task(4)];
  const opinion = answer('independent opinion', advisor);
  const latest = user('latest question');
  const replyHeader = `[#${latest.seq + 1} assistant codex] `;
  const initial = [
    `[#${first.seq} user] original goal`, full(old), `[#${discussion.seq} user] discuss results`,
    ...results.map(full), `[#${opinion.seq} assistant gemini] independent opinion`, `[#${latest.seq} user] latest question`,
  ].join('\n');
  const leadText = 'L'.repeat(50_000 - initial.length - 1 - replyHeader.length);
  const limit = answer(leadText);
  assert.equal(history(limit.seq), initial + '\n' + replyHeader + leadText);

  const next = answer('continue');
  const compact = history(next.seq);
  const marker = `[#${old.seq} task.completed claude] [已折叠] scout completed task 1 ` + 'x'.repeat(113) + '…';
  assert.ok(compact.endsWith((initial + '\n' + replyHeader + leadText).replace(full(old), marker) +
    `\n[#${next.seq} assistant codex] continue`));
  assert.match(compact, /search_room_history.*query.*aroundSeq/);

  const followup = user('one more question');
  const minimum = history(followup.seq);
  assert.ok(!minimum.includes(full(results[0])));
  assert.ok(minimum.includes(full(results[1])) && minimum.includes(full(results[2])));

  // 原文已超过硬上限；折叠结果恰好 150,000 时仍须保留中段。
  const padHeader = `\n[#${followup.seq + 1} assistant codex] `;
  const padding = 'P'.repeat(150_000 - minimum.length - padHeader.length);
  const exact = answer(padding);
  assert.equal(history(exact.seq), minimum + padHeader + padding);
  const over = answer('last word');
  const capped = history(over.seq);
  assert.equal(capped.length, 150_000);
  assert.ok(capped.includes(`[#${first.seq} user] original goal\n[…]\n`));
  assert.ok(!capped.includes(marker));
  assert.ok(capped.endsWith(`[#${over.seq} assistant codex] last word`));
});

for (const blind of [false, true]) {
  test(`Room review preserves the original goal and recent facts under the history budget (blind=${blind})`, async t => {
    const { room, store, live, connect, reply, hub, rooms } = fixture(t);
    const add = (text: string) => store.appendRoomEntry(room.topicId, 'user', { text, attachments: [] });
    add('Original goal' + 'A'.repeat(4000) + 'HEAD END');
    add('Middle detail');
    add('B'.repeat(151_000) + 'Latest fact');
    await room.send({ text: 'Initial discussion' });
    const lead = room.state().members.codex!;
    reply(lead.id, 'Prior model opinion');
    await room.review({ kind: 'review-decide', reviewers: ['claude'], blind });
    const reviewer = room.state().members.claude!;
    const parallel = rooms.get('global', rooms.add('global').id);
    assert.throws(() => parallel.configure({ lead: 'claude' }), /review batch/);
    assert.throws(() => hub.sendMessage(reviewer.id, 'Interleave', [], { sessionId: lead.id }), /review batch/);
    const prompt = live.get(reviewer.id)!.sent[0].text;
    assert.match(prompt, /Original goal[\s\S]*\[…\][\s\S]*Latest fact/);
    assert.ok(prompt.includes('B'.repeat(147_000)));
    assert.doesNotMatch(prompt, /HEAD END|Middle detail|派 scout|派工/);
    assert.equal(prompt.includes('Prior model opinion'), !blind);
    if (blind) {
      assert.match(prompt, /严禁调用 read_file/);
      assert.doesNotMatch(prompt, /search_room_history/);
      const client = await connect(reviewer.id);
      await assert.rejects(client.callTool({ name: 'search_room_history', arguments: { query: 'opinion' } }), /Method not found/);
    }
    reply(reviewer.id, 'Alternative approach');
    assert.match(live.get(lead.id)!.sent.at(-1)!.text, /Alternative approach/);
    reply(lead.id, 'Summary');
    await room.send({ text: '@claude Continue' });
    assert.equal(room.state().members.claude!.id === reviewer.id, !blind);
  });
}

for (const outcome of ['success', 'partial', 'failed', 'interrupted'] as const) {
  test(`Room waits for all reviewers and synthesizes once: ${outcome}`, async t => {
    const { room, live, reply } = fixture(t);
    await room.review({ kind: 'review-decide', question: 'Choose?', reviewers: ['claude', 'gemini'] });
    const { claude, gemini } = room.state().members;
    const fail = (id: string) => live.get(id)!.options.onEvent({ type: 'turn.failed', payload: { message: 'Timed out' } });
    if (outcome === 'failed') fail(claude!.id);
    else reply(claude!.id, 'Claude suggestion');
    assert.equal(room.state().members.codex, undefined);
    await assert.rejects(room.send({ text: 'Interleave' }), /review batch/);
    if (outcome === 'interrupted') await room.interrupt();
    else if (outcome === 'success') reply(gemini!.id, 'Gemini suggestion');
    else fail(gemini!.id);
    const lead = room.state().members.codex;
    if (outcome === 'success' || outcome === 'partial') {
      const sent = live.get(lead!.id)!.sent;
      assert.equal(sent.length, 1);
      assert.match(sent[0].text, /Claude suggestion/);
      assert.match(sent[0].text, outcome === 'partial' ? /失败或未返回：gemini/ : /Gemini suggestion/);
      reply(lead!.id, 'Summary');
    } else assert.equal(lead, undefined);
    assert.ok(room.isQuiet());
  });
}

test('Room deadline closes a silent reviewer and delivers the successful review', async t => {
  const { room, reply, live, hub } = fixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await room.review({ kind: 'review-decide', reviewers: ['claude', 'gemini'], question: 'Choose?' });
  const { claude, gemini } = room.state().members;
  reply(claude!.id, 'Simpler option');
  let finishInterrupt!: () => void;
  const gate = new Promise<void>(resolve => { finishInterrupt = resolve; });
  const interrupt = hub.interrupt.bind(hub);
  const release = t.mock.method(hub, 'releaseRoomMember');
  t.mock.method(hub, 'interrupt', async (id: string) => {
    await gate;
    await interrupt(id);
  });
  t.mock.timers.tick(10 * 60_000);
  assert.equal(release.mock.callCount(), 0);
  live.get(gemini!.id)!.options.onEvent({ type: 'message.completed', payload: { messageId: randomUUID(), text: 'Late review' } });
  finishInterrupt();
  await setImmediate();
  assert.deepEqual(release.mock.calls.map(call => call.arguments), [[gemini!.id]]);
  const entries = room.page().entries;
  assert.equal(entries.filter(e => e.kind === 'error').length, 1);
  assert.ok(entries.some(e => e.kind === 'error' && e.payload.message.includes('timed out')));
  assert.ok(!entries.some(e => e.kind === 'assistant' && e.payload.text === 'Late review'));
  const lead = room.state().members.codex!;
  assert.equal(live.has(gemini!.id), false);
  assert.match(live.get(lead.id)!.sent[0].text, /失败或未返回：gemini/);
  reply(lead.id, 'Summary');
  assert.ok(room.isQuiet());
});

test('Room broadcasts cleared members at the deadline and releases each after its idle event', async t => {
  const { room, hub, live } = fixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await room.review({ kind: 'review-decide', reviewers: ['claude', 'gemini'], question: 'Choose?' });
  const { claude, gemini } = room.state().members;
  const frames: RoomServerMessage[] = [];
  room.subscribe(0, msg => frames.push(msg));
  frames.length = 0;
  t.mock.method(hub, 'interrupt', async () => {});
  const release = t.mock.method(hub, 'releaseRoomMember');

  t.mock.timers.tick(10 * 60_000);
  const state = frames.findLast(msg => msg.type === 'room.state');
  assert.ok(state);
  assert.deepEqual(state.state.members, {});
  await setImmediate();
  assert.equal(release.mock.callCount(), 0);
  for (const member of [claude!, gemini!]) {
    assert.equal(hub.getSession(member.id).status, 'running');
    live.get(member.id)!.options.onEvent({ type: 'turn.completed', payload: { reason: 'interrupted', durationMs: 10, costUsd: 0 } });
    assert.equal(hub.getSession(member.id).status, 'idle');
    assert.deepEqual(release.mock.calls.at(-1)?.arguments, [member.id]);
  }
  assert.equal(release.mock.callCount(), 2);
});

test('Room review requires a question on empty topics and a solo Lead never reviews itself twice', async t => {
  const { room, reply, live } = fixture(t);
  await assert.rejects(room.review({ kind: 'review-decide', reviewers: ['codex'] }), /Question required/);
  await room.review({ kind: 'review-decide', reviewers: ['codex'], question: 'Choose?' });
  const lead = room.state().members.codex!;
  reply(lead.id, 'My recommendation');
  assert.equal(live.get(lead.id)!.sent.length, 1);
  assert.ok(room.isQuiet());
});

for (const nonLeadSucceeds of [true, false]) {
  test(`Room includes Lead review in the barrier (non-Lead success=${nonLeadSucceeds})`, async t => {
    const { room, live, reply } = fixture(t);
    await room.send({ text: 'Original request' });
    const lead = room.state().members.codex!;
    reply(lead.id, 'Initial plan');
    await room.review({ kind: 'review-decide', reviewers: ['codex', 'claude'] });
    const advisor = room.state().members.claude!;
    if (nonLeadSucceeds) reply(advisor.id, 'Independent objection'.padEnd(21_000, 'x'));
    else live.get(advisor.id)!.options.onEvent({ type: 'turn.failed', payload: { message: 'Unavailable' } });
    const sent = live.get(lead.id)!.sent;
    assert.equal(sent.length, 2);
    reply(lead.id, 'Lead opinion');
    assert.equal(sent.length, nonLeadSucceeds ? 3 : 2);
    if (nonLeadSucceeds) {
      assert.match(sent[2].text, /Independent objection/);
      assert.doesNotMatch(sent[2].text, /Lead opinion|\[用户 #/);
      reply(lead.id, 'Summary');
      await room.send({ text: 'Next question' });
      assert.equal(room.state().members.codex!.id, lead.id);
      assert.doesNotMatch(sent[3].text, /Independent objection|Lead opinion/);
      reply(lead.id, 'Next answer');
    }
    assert.ok(room.isQuiet());
  });
}

test('New project starts in an empty registered project and sends the staged protocol only to its Lead', async (t) => {
  const { rooms, room: global, live, project, hub } = fixture(t);
  const room = rooms.get('w');
  const body = { kind: 'new-project', summary: '  Offline notes  ', mustHaves: 'Create a note', flags: ['permissions'],
    reviewer: 'claude', hasExistingDocs: true } as const;
  const start = (target: typeof room) => target.review({ ...body, flags: [...body.flags] });
  await assert.rejects(start(global), /project Room/);
  await assert.rejects(start(room), /directory is unavailable/);
  mkdirSync(project);
  await assert.rejects(room.review({ kind: 'new-project', summary: ' ' }), /summary/);
  await assert.rejects(room.review({ kind: 'new-project', summary: 'Notes', reviewer: 'deepseek' }), /DeepSeek/);
  const worker = hub.createSession('codex', project);
  hub.sendMessage(worker.id, 'Busy', []);
  await assert.rejects(start(room), /workspace tasks/);
  await hub.interrupt(worker.id);
  await start(room);
  const entries = room.page().entries;
  assert.equal(entries.length, 1);
  const trigger = entries[0];
  assert.ok(trigger.kind === 'user');
  for (const term of ['Offline notes', 'Create a note', 'permissions', 'claude', 'existing docs']) assert.ok(trigger.payload.text.includes(term));
  assert.doesNotMatch(trigger.payload.text, /Stage|room_dispatch/);
  const prompt = live.get(room.state().members.codex!.id)!.sent[0].text;
  for (const stage of [0, 1, 2, 3, 4, 5]) assert.match(prompt, new RegExp('Stage ' + stage + ' ·'));
  for (const term of ['先派 room_dispatch(mode: scout)', 'Review & decide 选择 claude', '用户确认 PRD 后才进入选型', '此前严禁建库或写数据库迁移', '待定实体不得进入骨架']) assert.ok(prompt.includes(term));
  assert.deepEqual(room.state().tasks, []);
});

test('Only project leads can manage memories and only their own project memories enter prompts', async (t) => {
  const { store, rooms, room: global, root, connect, live } = fixture(t);
  store.createWorkspace({ id: 'other', path: join(root, 'other'), alias: 'Other', createdAt: new Date().toISOString() });
  const project = rooms.get('w');
  const other = rooms.get('other');
  const clientFor = async (room: typeof project) => {
    await room.send({ text: 'hello' });
    return connect(room.state().members.codex!.id);
  };
  const a = await clientFor(project);
  const b = await clientFor(other);
  const g = await clientFor(global);
  const remember = async (client: Client, text: string) => {
    const response = await client.callTool({ name: 'remember', arguments: { text } });
    assert.ok(!response.isError);
    return JSON.parse((response.content as { text: string }[])[0].text).id as string;
  };
  const id = await remember(a, 'alpha-only');
  await remember(b, 'beta-only');
  const globalTools = (await g.listTools()).tools.map((tool) => tool.name);
  for (const name of ['remember', 'forget']) {
    assert.ok(!globalTools.includes(name));
    for (const roomId of ['global', 'w']) {
      const allowed = roomId === 'w';
      assert.equal(claudeRoomPermission('lead', 'mcp__mindeck__' + name, roomId), allowed);
      assert.equal(geminiRoomPermission('lead', 'mcp_mindeck_' + name, roomId), allowed);
      const mcp = live.get(project.state().members.codex!.id)!.options.mindeckMcp;
      const config = codexToolConfig('lead', mcp, [], roomId)['mcp_servers.mindeck'] as { enabled_tools: string[] };
      assert.equal(config.enabled_tools.includes(name), allowed);
    }
  }
  const invalid = await a.callTool({ name: 'remember', arguments: { text: 'invalid', scope: 'global' } });
  assert.equal(invalid.isError, true);
  store.setWorkspaceAlias('w', 'Renamed');
  const denied = await b.callTool({ name: 'forget', arguments: { id } });
  assert.equal(denied.isError, true);
  for (const current of [project, other, global]) {
    await current.send({ text: 'continue' });
    const prompts = live.get(current.state().members.codex!.id)!.sent;
    assert.doesNotMatch(prompts[0].text, /全局记忆/);
    if (current === global) assert.doesNotMatch(prompts[0].text, /当前项目记忆/);
    const prompt = prompts.at(-1)!.text;
    assert.doesNotMatch(prompt, /全局记忆/);
    if (current === global) assert.doesNotMatch(prompt, /当前项目记忆|alpha-only|beta-only/);
    else {
      assert.match(prompt, current === project ? /当前项目记忆\n[^]*alpha-only/ : /当前项目记忆\n[^]*beta-only/);
      assert.doesNotMatch(prompt, current === project ? /beta-only/ : /alpha-only/);
    }
  }
  assert.ok(!(await a.callTool({ name: 'forget', arguments: { id } })).isError);
  assert.ok(!project.listMemories().some((m) => m.id === id));
});

test('Inbox aggregates blocking requests, async decisions, unread reports and due open todos', (t) => {
  const { store, hub, project } = fixture(t);
  const { id: sessionId } = hub.createSession('codex', project);
  const base = { sessionId, status: 'pending' as const, createdAt: new Date().toISOString(), resolvedAt: null, toolUseId: 'tool' };
  store.createPending({ ...base, id: 'approval', kind: 'approval', toolName: 'Tool', input: {}, suggestions: [], sessionAllowPatterns: [] });
  store.createPending({ ...base, id: 'sync', kind: 'question', questions: [] });
  store.createPending({ ...base, id: 'codex', kind: 'question', delivery: 'async', questions: [] });
  const question = hub.fileQuestion(sessionId, { question: 'Proceed?', options: [], multiSelect: false });
  const secret = hub.fileSecretRequest(sessionId, { name: 'TOKEN', description: 'Token', shared: false });
  const report = hub.fileReport(sessionId, { title: 'Result', summary: 'Ready', body: 'Details' });
  const read = hub.fileReport(sessionId, { title: 'Old', summary: 'Done', body: '' });
  hub.markReportRead(read.id);
  const due = hub.createTodo({ title: 'Due', remindOn: '2000-01-01' });
  hub.createTodo({ title: 'Future', remindOn: '2999-01-01' });
  const done = hub.createTodo({ title: 'Done', remindOn: '2000-01-01' });
  hub.updateTodo(done.id, { done: true });
  const inbox = hub.inbox(false);
  assert.deepEqual(Object.keys(inbox).sort(), ['reports', 'requests', 'todos']);
  assert.deepEqual(inbox.requests.map((r) => r.id).sort(), ['approval', 'sync', 'codex', question.id, secret.id].sort());
  assert.deepEqual(inbox.reports, [report]);
  assert.deepEqual(inbox.todos, [due]);
});

test('MCP validates interval changes before approval and persists the anchor shown on the card', async (t) => {
  const { rooms, hub, store, connect } = fixture(t);
  const room = rooms.get('w');
  await room.send({ text: 'Schedule a task' });
  const client = await connect(room.state().members.codex!.id);
  const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args }, undefined, { timeout: 2000 });
  const fields = { name: 'Report', provider: 'codex', prompt: 'Report', kind: 'interval_days', time: '09:00' };
  for (const invalid of [{}, { interval: 2, anchorDate: '2026-02-30' }, { kind: 'interval_hours', interval: 169 }]) {
    assert.equal((await call('create_schedule', { ...fields, ...invalid })).isError, true);
    assert.deepEqual(room.state().pendingRequests, []);
  }
  const create = call('create_schedule', { ...fields, interval: 2 });
  await setImmediate();
  const [card] = room.state().pendingRequests;
  assert.ok(card?.kind === 'approval');
  const { anchorDate } = card.input as { anchorDate: string };
  assert.ok(card.description?.includes(`Every 2 days · 09:00 (from ${anchorDate})`));
  hub.resolvePending(card.id, { kind: 'approval', decision: 'allow_once' });
  assert.ok(!(await create).isError);
  const [task] = store.listSchedules();
  assert.equal(task.anchorDate, anchorDate);
  assert.equal((await call('update_schedule', { id: task.id, kind: 'interval_hours' })).isError, true);
  assert.deepEqual(room.state().pendingRequests, []);
  const update = call('update_schedule', { id: task.id, kind: 'interval_hours', interval: 4 });
  await setImmediate();
  const [change] = room.state().pendingRequests;
  assert.ok(change?.kind === 'approval');
  const { time } = change.input as { time: string };
  assert.ok(change.description?.includes(`Every 4 hours (from ${time.replace('T', ' ')})`));
  hub.resolvePending(change.id, { kind: 'approval', decision: 'allow_once' });
  assert.ok(!(await update).isError);
  assert.equal(store.getSchedule(task.id)?.time, time);
  assert.equal(store.getSchedule(task.id)?.anchorDate, undefined);
});

const steerReminder = '本任务执行期间收到过追加指令，请核对原始目标及追加要求是否均已完成。';

for (const provider of providerIds) test(`room_steer uses ordinary send for ${provider} and only reminds the Lead for this assignment`, async t => {
  const { rooms, store, hub, live, connect, reply } = fixture(t);
  if (provider === 'deepseek') hub.updateSettings({ deepseek: { ...hub.settings().deepseek, apiKey: 'test' } });
  const room = rooms.get('w');
  await room.send({ text: 'Start' });
  const lead = room.state().members.codex!;
  const mode = provider === 'codex' ? 'scout' : 'execute';
  const task = await room.dispatch(lead.id, { mode, provider, goal: 'Inspect' });
  const { sessionId } = task;
  reply(lead.id, 'Dispatched');
  await room.send({ text: 'Check the timeout too' });
  const prompt = () => live.get(lead.id)!.sent.at(-1)!.text;
  assert.ok(prompt().includes(`sessionId=${sessionId}`));
  assert.match(prompt(), /room_steer.*非紧急.*不保证送达或执行.*interrupt.*核实现场.*room_dispatch/);
  const message = 'Check timeout handling';
  const client = await connect(lead.id);
  const result = await client.callTool({ name: 'room_steer', arguments: { sessionId, message } });
  assert.ok(!result.isError, JSON.stringify(result.content));
  const { note, ...receipt } = JSON.parse((result.content as { text: string }[])[0].text);
  assert.deepEqual(receipt, { ...task, submitted: true });
  assert.match(note, /Delivery and execution are not guaranteed/);
  const events = hub.eventsAfter(sessionId, 0);
  assert.equal(events.filter(e => e.type === 'turn.started').length, 1);
  assert.deepEqual(events.filter(e => e.type === 'message.user').map(e => e.payload).slice(1), [
    { text: message, attachments: [], source: { kind: 'session', sessionId: lead.id, title: lead.title, provider: lead.provider } },
  ]);
  const worker = live.get(sessionId)!;
  assert.equal(worker.sent.length, 2);
  assert.match(worker.sent[1].text, /^\[MinDeck Room Lead\].*no new user approval.*read-only.*Check timeout handling$/s);
  assert.doesNotMatch(worker.sent[1].text, /lift temporary constraints|formal assignment/);
  assert.equal(worker.options.roomKind, mode);
  assert.equal(hub.getSession(sessionId).status, 'running');
  assert.deepEqual(store.openRoomTasks(room.topicId).map(t => t.seq), [task.startedSeq]);
  live.get(lead.id)!.options.onEvent({ type: 'turn.completed', payload: { reason: 'completed', durationMs: 1, costUsd: 0 } });
  assert.ok(!room.page().entries.some(e => e.kind === 'error'));
  reply(sessionId, 'Timeout checked');
  assert.equal(live.get(lead.id)!.sent.length, 3);
  assert.ok(prompt().includes('Timeout checked') && prompt().includes(steerReminder));
  const next = await room.dispatch(lead.id, { mode, provider, sessionId, goal: 'Follow up' });
  hub.sendUserMessage(sessionId, { text: 'Manual input' });
  reply(sessionId, 'Followed up');
  assert.ok(prompt().includes('Followed up') && !prompt().includes(steerReminder));
  assert.deepEqual(room.page().entries.filter(e => e.kind === 'task.completed').map(e => [e.payload.startedSeq, e.payload.summary]),
    [[task.startedSeq, 'Timeout checked'], [next.startedSeq, 'Followed up']]);
});

test('replayed callbacks only mention Lead additions to the matching assignment', async t => {
  const { rooms, store, hub, live, project, reply } = fixture(t);
  const room = rooms.get('w');
  await room.send({ text: 'Start' });
  const lead = room.currentLead()!.sessionId;
  const task = { mode: 'scout' as const, goal: 'Inspect' };
  const { sessionId } = await room.dispatch(lead, task);
  hub.sendMessage(sessionId, 'Ordinary session', [], { sessionId: hub.createSession('codex', project).id });
  reply(sessionId, 'First result');
  await room.dispatch(lead, { ...task, sessionId });
  room.steer(lead, sessionId, 'First addition');
  room.steer(lead, sessionId, 'Second addition');
  live.get(sessionId)!.options.onEvent({ type: 'turn.failed', payload: { message: 'Second failed' } });
  room.configure({ lead: 'claude' });
  store.deleteState(`room.${room.topicId}.lastDeliveredResult`);
  room.recover();
  const sent = live.get(room.currentLead()!.sessionId)!.sent;
  assert.deepEqual(sent.map(m => m.text.split(steerReminder).length - 1), [0, 1]);
  assert.match(sent[0].text, /First result/);
  assert.match(sent[1].text, /Second failed/);
});

test('room_steer survives deletion of the original Lead while the Worker is running', async t => {
  const { rooms, store, hub, live, reply } = fixture(t);
  const room = rooms.get('w');
  await room.send({ text: 'Start' });
  const original = room.currentLead()!.sessionId;
  const { sessionId, startedSeq } = await room.dispatch(original, { mode: 'scout', goal: 'Inspect' });
  const key = `room.${room.topicId}.steered.${startedSeq}`;
  room.steer(original, sessionId, 'First addition');
  reply(original, 'Dispatched');
  room.configure({ lead: 'claude', enabled: ['claude'] });
  await room.send({ text: 'Continue' });
  const current = room.currentLead()!.sessionId;
  hub.deleteSession(original);
  assert.equal(store.getSession(original), undefined);
  assert.equal(store.openRoomTasks(room.topicId)[0].payload.dispatchedByLead, true);
  assert.equal(store.getState(key), true);
  assert.equal(room.steer(current, sessionId, 'Second addition').submitted, true);
  reply(sessionId, 'Both checked');
  assert.equal(store.getState(key), null);
  const callback = live.get(current)!.sent.at(-1)!.text;
  assert.match(callback, /Both checked/);
  assert.equal(callback.split(steerReminder).length, 2);
});

test('room_steer survives deletion of the finished Worker before a paused callback', async t => {
  const { rooms, store, hub, live, reply } = fixture(t);
  const room = rooms.get('w');
  await room.send({ text: 'Start' });
  const lead = room.currentLead()!.sessionId;
  const { sessionId } = await room.dispatch(lead, { mode: 'execute', goal: 'Implement' });
  room.steer(lead, sessionId, 'Extra check');
  reply(lead, 'Dispatched');
  const settings = hub.settings();
  const disabled = hub.settings();
  for (const p of providerIds) disabled[p].enabled = false;
  hub.updateSettings(disabled);
  reply(sessionId, 'Checked');
  assert.equal(live.get(lead)!.sent.length, 1);
  hub.deleteSession(sessionId);
  assert.equal(store.getSession(sessionId), undefined);
  const [result] = store.roomResults(room.topicId, 0, store.lastRoomResultSeq(room.topicId));
  assert.equal(result.payload.summary, 'Checked');
  assert.equal(result.payload.steered, true);
  hub.updateSettings(settings);
  room.settingsChanged(true);
  room.settingsChanged(true);
  const sent = live.get(lead)!.sent;
  assert.equal(sent.length, 2);
  assert.match(sent[1].text, /Checked/);
  assert.equal(sent[1].text.split(steerReminder).length, 2);
});

test('room_steer requires the current project Lead and a matching live assignment in this topic', async t => {
  const { rooms, room: global, hub, project, store, live, connect, reply } = fixture(t);
  const room = rooms.get('w');
  await room.send({ text: 'Start @codex @claude' });
  const lead = room.currentLead()!.sessionId;
  const advisor = room.state().members.claude!.id;
  const client = await connect(lead);
  const dispatch = { mode: 'scout' as const, goal: 'inspect' };
  const review = await room.dispatch(lead, { mode: 'review', goal: 'independent review', provider: 'codex' });
  const denied = async (sessionId: string, message: unknown = 'update') => {
    const before = hub.lastSeq(sessionId);
    const result = await client.callTool({ name: 'room_steer', arguments: { sessionId, message } });
    assert.equal(result.isError, true, JSON.stringify(result.content));
    assert.equal(hub.lastSeq(sessionId), before);
  };
  await denied(review.sessionId);
  reply(review.sessionId, 'done');
  await room.review({ kind: 'simplify', provider: 'codex' });
  const manual = room.state().tasks[0].id;
  await denied(manual);
  reply(manual, 'done');
  const { sessionId } = await room.dispatch(lead, dispatch);
  const execute = await room.dispatch(lead, { ...dispatch, mode: 'execute' });
  const ordinary = hub.createSession('codex', project);
  hub.sendMessage(ordinary.id, 'Start', []);
  await global.send({ text: 'Discuss' });
  for (const id of [ordinary.id, global.currentLead()!.sessionId, advisor, sessionId, execute.sessionId]) {
    const other = await connect(id);
    assert.ok(!(await other.listTools()).tools.some(tool => tool.name === 'room_steer'));
    assert.equal((await other.callTool({ name: 'room_steer', arguments: { sessionId, message: 'update' } })).isError, true);
  }
  store.createWorkspace({ id: 'other', path: project + '-other', alias: 'Other', createdAt: new Date().toISOString() });
  for (const other of [rooms.get('other'), rooms.get('w', rooms.add('w').id)]) {
    await other.send({ text: 'Start' });
    await denied((await other.dispatch(other.currentLead()!.sessionId, { ...dispatch, workspace: project })).sessionId);
  }
  for (const id of [lead, advisor, ordinary.id]) await denied(id);
  for (const message of [null, 1, '', ' \n', 'x\0y', ' /compact now']) await denied(sessionId, message);
  const task = hub.getSession(sessionId);
  store.linkRoomTask(sessionId, task.roomStartedSeq! + 1);
  await denied(sessionId);
  store.linkRoomTask(sessionId, task.roomStartedSeq!);
  room.configure({ lead: 'claude' });
  await denied(sessionId);
  assert.ok(!(await (await connect(lead)).listTools()).tools.some(tool => tool.name === 'room_steer'));
  assert.equal(live.get(sessionId)!.sent.length, 1);
});

test('room_steer rejects pending requests, idle workers and ended assignments', async t => {
  const { rooms, store, hub, live, connect, reply } = fixture(t);
  const room = rooms.get('w');
  await room.send({ text: 'Start' });
  const lead = room.currentLead()!.sessionId;
  const task = { mode: 'execute' as const, goal: 'work' };
  const { sessionId } = await room.dispatch(lead, task);
  const client = await connect(lead);
  const steer = (id = sessionId) => client.callTool({ name: 'room_steer', arguments: { sessionId: id, message: 'update' } });
  const pending = hub.createPending(sessionId, { kind: 'approval', toolUseId: 'edit', toolName: 'Edit', input: {}, suggestions: [], sessionAllowPatterns: [] }, new AbortController().signal);
  assert.equal((await steer()).isError, true);
  assert.equal(hub.getSession(sessionId).status, 'waiting_user');
  hub.resolvePending(hub.pendingRequests(sessionId)[0].id, { kind: 'approval', decision: 'deny' });
  await pending;
  hub.fileQuestion(sessionId, { question: 'Continue?', options: [], multiSelect: false });
  assert.equal((await steer()).isError, true);
  reply(sessionId, 'waiting');
  assert.equal(store.openRoomTasks(room.topicId).length, 1);
  assert.equal(hub.getSession(sessionId).status, 'idle');
  assert.equal((await steer()).isError, true);
  assert.equal(live.get(sessionId)!.sent.length, 1);
  const ended = await room.dispatch(lead, task);
  reply(ended.sessionId, 'done');
  assert.equal((await steer(ended.sessionId)).isError, true);
  hub.sendMessage(ended.sessionId, 'Separate work', []);
  assert.equal((await steer(ended.sessionId)).isError, true);
  assert.equal(live.get(ended.sessionId)!.sent.length, 2);
  const failed = await room.dispatch(lead, task);
  live.get(failed.sessionId)!.options.onEvent({ type: 'turn.failed', payload: { message: 'Stopped' } });
  assert.equal((await steer(failed.sessionId)).isError, true);
  assert.equal(hub.getSession(failed.sessionId).status, 'error');
});

test('Room reuses an idle worker at the 30-minute boundary and pairs each result with its own start', async t => {
  const { rooms, hub, project, store, live, reply, skills, connect } = fixture(t);
  const room = rooms.get('w');
  skills.save({ name: 'handoff', description: 'Commit', content: 'Include the issue number' });
  await room.send({ text: 'delegate' });
  const caller = room.currentLead()!.sessionId;
  const task = { mode: 'execute' as const, workspace: project, goal: 'implement' };
  const first = await room.dispatch(caller, task);
  reply(first.sessionId, 'implemented');
  const previous = store.completedWorkerTask(room.topicId, first.sessionId, first.startedSeq)!;
  const boundary = store.lastSeq(first.sessionId);
  const client = await connect(caller);
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(previous.createdAt) + 30 * 60_000 });
  const result = await client.callTool({ name: 'room_dispatch', arguments: { ...task, sessionId: first.sessionId, goal: 'commit', skills: ['handoff'] } });
  assert.ok(!result.isError, JSON.stringify(result.content));
  const next = JSON.parse((result.content as { text: string }[])[0].text);
  t.mock.timers.reset();
  assert.equal(next.sessionId, first.sessionId);
  assert.equal(hub.getSession(next.sessionId).roomStartedSeq, next.startedSeq);
  const [start] = store.openRoomTasks(room.topicId);
  assert.equal(start.payload.afterEventSeq, boundary);
  const [active] = room.state().tasks;
  assert.equal(active.title, 'commit');
  assert.equal(active.taskStartedAt, start.createdAt);
  assert.notEqual(active.taskStartedAt, active.createdAt);
  const prompt = live.get(next.sessionId)!.sent.at(-1)!.text;
  assert.match(prompt, /^\[MinDeck Room Lead\]/);
  assert.ok(!prompt.includes(caller));
  assert.doesNotMatch(prompt, /room_dispatch|sessionId/);
  assert.match(prompt, /lift temporary constraints this same Lead set/);
  assert.match(prompt, /subject to this session's permission mode and required approvals/);
  assert.match(prompt, /commit/);
  assert.match(prompt, /Include the issue number/);
  const coordination = await client.callTool({ name: 'send_message', arguments: { id: next.sessionId, text: 'status?' } });
  assert.equal(coordination.isError, true);
  reply(next.sessionId, 'committed');
  assert.deepEqual(room.page().entries.filter(e => e.kind === 'task.completed').map(e => [e.payload.startedSeq, e.payload.summary]),
    [[first.startedSeq, 'implemented'], [next.startedSeq, 'committed']]);
});

test('explicit worker reuse rejects incompatible sessions without starting a replacement', async t => {
  const { rooms, hub, project, store, reply } = fixture(t);
  const room = rooms.get('w');
  await room.send({ text: 'delegate' });
  const caller = room.currentLead()!.sessionId;
  const task = { mode: 'execute' as const, workspace: project, goal: 'edit' };
  const first = await room.dispatch(caller, task);
  const { sessionId } = first;
  const reuse = { ...task, sessionId };
  await assert.rejects(room.dispatch(caller, reuse), /idle/);
  reply(sessionId, 'edited');
  const count = hub.listSessions().length;
  await assert.rejects(room.dispatch(caller, { ...reuse, sessionId: 'missing' }), { statusCode: 404 });
  await assert.rejects(room.dispatch(caller, { ...reuse, mode: 'review' }), /fresh session/);
  await assert.rejects(room.dispatch(caller, { ...reuse, mode: 'scout' }), /mode differs/);
  await assert.rejects(room.dispatch(caller, { ...reuse, provider: 'claude' }), /provider differs/);
  store.createWorkspace({ id: 'other', path: project + '-other', alias: 'Other', createdAt: new Date().toISOString() });
  await assert.rejects(room.dispatch(caller, { ...reuse, workspace: project + '-other' }), /workspace differs/);
  hub.setArchived(sessionId, true);
  await assert.rejects(room.dispatch(caller, reuse), /archived/);
  hub.setArchived(sessionId, false);
  const cfg = hub.settings();
  hub.updateSettings({ codex: { ...cfg.codex, permissionMode: cfg.codex.permissionMode === 'approval' ? 'bypass' : 'approval' } });
  await assert.rejects(room.dispatch(caller, reuse), /permission mode differs/);
  hub.updateSettings({ codex: cfg.codex });
  const last = store.completedWorkerTask(room.topicId, sessionId, first.startedSeq)!;
  const now = t.mock.method(Date, 'now', () => Date.parse(last.createdAt) + 30 * 60_000 + 1);
  await assert.rejects(room.dispatch(caller, reuse), /cache.*without sessionId.*full context/);
  now.mock.restore();
  assert.equal(hub.listSessions().length, count);
  assert.equal(hub.getSession(sessionId).roomStartedSeq, first.startedSeq);
  const parallel = rooms.get('w', rooms.add('w').id);
  await parallel.send({ text: 'delegate' });
  await assert.rejects(parallel.dispatch(parallel.currentLead()!.sessionId, reuse), /Room or topic/);
  const otherRoom = rooms.get('other');
  await otherRoom.send({ text: 'delegate' });
  await assert.rejects(otherRoom.dispatch(otherRoom.currentLead()!.sessionId, reuse), /Room or topic/);
  const review = await room.dispatch(caller, { ...task, provider: 'codex', mode: 'review' });
  reply(review.sessionId, 'reviewed');
  await assert.rejects(room.dispatch(caller, { ...reuse, mode: 'scout', sessionId: review.sessionId }), /mode differs/);
  const unassigned = hub.createSession('codex', project, { roomKind: 'execute', roomId: room.roomId, topicId: room.topicId });
  await assert.rejects(room.dispatch(caller, { ...reuse, sessionId: unassigned.id }), /no completed task/);
  hub.fileQuestion(sessionId, { question: 'Continue?', options: [], multiSelect: false });
  await assert.rejects(room.dispatch(caller, reuse), /pending requests/);
});

test('recovery interrupts a persisted redispatch with no new worker turn', async t => {
  const { rooms, hub, store, project, reply, attachments, root } = fixture(t);
  const room = rooms.get('w');
  await room.send({ text: 'delegate' });
  const caller = room.currentLead()!.sessionId;
  const task = { mode: 'scout' as const, workspace: project, goal: 'inspect' };
  const first = await room.dispatch(caller, task);
  reply(first.sessionId, 'previous success');
  const reuse = { ...task, sessionId: first.sessionId };
  const stale = createRoom(store, hub, attachments, join(root, 'room'), 'w');
  const send = t.mock.method(hub, 'sendMessage', () => {});
  const next = await room.dispatch(caller, reuse);
  send.mock.restore();
  try {
    await assert.rejects(stale.dispatch(caller, reuse), /unfinished task/);
  } finally { stale.close(); }
  await assert.rejects(room.dispatch(caller, reuse), /unfinished task/);
  room.close();
  const recovered = createRoom(store, hub, attachments, join(root, 'room'), 'w');
  try {
    recovered.recover();
    const end = recovered.page().entries.findLast(e => e.kind === 'task.completed')!;
    assert.equal(end.payload.startedSeq, next.startedSeq);
    assert.equal(end.payload.outcome, 'interrupted');
    assert.equal(end.payload.summary, '');
  } finally { recovered.close(); }
});

test('fork cold-starts its lead and leaves a running worker bound to the source topic', async t => {
  const { rooms, live, reply } = fixture(t);
  const source = rooms.get('w');
  await source.send({ text: 'Original design' });
  const lead = source.currentLead()!;
  const worker = await source.dispatch(lead.sessionId, { mode: 'execute', goal: 'Investigate' });
  reply(lead.sessionId, 'Keep the existing format');
  const cut = source.page().entries.at(-1)!;
  const fork = rooms.get('w', rooms.fork('w', source.topicId, cut.seq).id);
  assert.equal(fork.currentLead(), undefined);
  assert.deepEqual(fork.state().tasks, []);
  await fork.send({ text: 'Continue the design' });
  const other = fork.currentLead()!;
  assert.notEqual(other.sessionId, lead.sessionId);
  assert.match(live.get(other.sessionId)!.sent[0].text, /Original design/);
  assert.match(live.get(other.sessionId)!.sent[0].text, /Keep the existing format/);
  reply(worker.sessionId, 'Source-only result');
  await setImmediate();
  assert.match(live.get(lead.sessionId)!.sent.at(-1)!.text, /Source-only result/);
  assert.equal(live.get(other.sessionId)!.sent.length, 1);
  await assert.rejects(fork.dispatch(other.sessionId, { sessionId: worker.sessionId, mode: 'execute', goal: 'Follow up' }), /different Room or topic/);
});

test('Project Markdown tools enforce caller, path, approval and snapshot boundaries', async (t) => {
  const { rooms, room: global, hub, project, root, connect } = fixture(t);
  mkdirSync(project);
  const room = rooms.get('w');
  await room.send({ text: 'review documents' });
  await global.send({ text: 'hello' });
  const lead = room.state().members.codex!.id;
  const client = await connect(lead);
  const names = ['read_doc', 'write_doc', 'edit_doc'];
  const hidden = async (id: string) => {
    const other = await connect(id);
    const listed = (await other.listTools()).tools.map(t => t.name);
    for (const name of names) {
      assert.ok(!listed.includes(name));
      const result = await other.callTool({ name, arguments: { path: 'a.md', content: 'bad', oldText: 'x', newText: 'y' } });
      assert.equal(result.isError, true);
    }
  };
  await hidden(global.state().members.codex!.id);
  await hidden(hub.createSession('codex', project).id);
  const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
  const file = join(project, 'a.md');
  writeFileSync(file, 'aaa');
  symlinkSync(join(root, 'outside.txt'), join(project, 'link.md'));
  symlinkSync(root, join(project, 'parent'));
  for (const path of ['../x.md', '.GiT/x.md', 'a.ts', file, 'link.md', 'parent/x.md']) {
    assert.equal((await call('write_doc', { path, content: 'x', overwrite: true })).isError, true);
    assert.deepEqual(room.state().pendingRequests, []);
  }
  for (const oldText of ['absent', 'aa']) {
    assert.equal((await call('edit_doc', { path: 'a.md', oldText, newText: '' })).isError, true);
    assert.deepEqual(room.state().pendingRequests, []);
  }
  async function decide(name: string, args: Record<string, unknown>, before: (preview: string) => void = () => {}, decision: ApprovalDecision = 'allow_once') {
    const response = call(name, args);
    let card = room.state().pendingRequests[0];
    for (let i = 0; !card && i < 200; i++) {
      await new Promise(resolve => setTimeout(resolve, 5));
      card = room.state().pendingRequests[0];
    }
    assert.ok(card?.kind === 'approval');
    const input = card.input as { path: string; preview: string; workspace: string };
    assert.deepEqual(Object.keys(input).sort(), ['action', 'path', 'preview', 'workspace']);
    assert.equal(input.workspace, project);
    assert.equal(input.path, args.path);
    assert.ok(Buffer.byteLength(input.preview) <= 4096);
    before(input.preview);
    hub.resolvePending(card.id, { kind: 'approval', decision });
    return response;
  }
  const doc = { path: 'nested/notes.MD', content: '字'.repeat(2000) };
  const created = await decide('write_doc', doc);
  assert.ok(!created.isError, JSON.stringify(created.content));
  const nested = join(project, doc.path);
  assert.equal(readFileSync(nested, 'utf8'), doc.content);
  const edit = { path: 'a.md', oldText: 'aaa', newText: '$&' };
  assert.ok(!(await decide('edit_doc', edit)).isError);
  assert.equal(readFileSync(file, 'utf8'), '$&');
  assert.equal((await decide('write_doc', { ...doc, overwrite: true }, () => writeFileSync(nested, 'external'))).isError, true);
  assert.equal(readFileSync(nested, 'utf8'), 'external');
  const replaced = await decide('edit_doc', { path: doc.path, oldText: 'external', newText: 'edit' }, () => {
    writeFileSync(nested + '.tmp', 'external');
    renameSync(nested + '.tmp', nested);
  });
  assert.equal(replaced.isError, true);
  assert.equal(readFileSync(nested, 'utf8'), 'external');
  const longOld = '旧'.repeat(2000);
  const longNew = '新'.repeat(2000);
  writeFileSync(file, longOld);
  const edited = await decide('edit_doc', { path: 'a.md', oldText: longOld, newText: longNew }, preview => {
    assert.match(preview, /Replace:\n旧+\n… \[truncated\]\nWith:\n新+\n… \[truncated\]$/);
  });
  assert.ok(!edited.isError);
  const maxBytes = 2 * 1024 * 1024;
  writeFileSync(file, Buffer.alloc(maxBytes + 1, 'a'));
  assert.equal((await call('read_doc', { path: 'a.md' })).isError, true);
  assert.equal((await call('write_doc', { path: 'a.md', overwrite: true, content: '' })).isError, true);

  const guarded = { path: 'guarded.md', content: 'new' };
  const moved = join(root, 'original');
  const outside = join(root, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'secret.md'), 'outside');
  const redirected = await decide('write_doc', guarded, () => {
    renameSync(project, moved);
    symlinkSync(outside, project);
  });
  assert.equal(redirected.isError, true);
  assert.equal((await call('read_doc', { path: 'secret.md' })).isError, true);
  assert.equal((await call('write_doc', guarded)).isError, true);
  assert.ok(!existsSync(join(outside, guarded.path)));
  unlinkSync(project);
  renameSync(moved, project);

  let releaseReview: () => void;
  const reviewing = await decide('write_doc', guarded, () => { releaseReview = hub.reserveRoomReview(project); });
  releaseReview!();
  assert.equal(reviewing.isError, true);
  assert.match(JSON.stringify(reviewing.content), /current review/);

  let operation: Promise<void>;
  let releaseWrite!: () => void;
  const gate = new Promise<void>(resolve => { releaseWrite = resolve; });
  const busy = await decide('write_doc', guarded, () => {
    operation = hub.withIdleRepository(project, () => gate);
  });
  releaseWrite();
  await operation!;
  assert.equal(busy.isError, true);
  assert.match(JSON.stringify(busy.content), /already in progress/);
  assert.ok(!existsSync(join(project, guarded.path)));
  const swapped = { path: 'swapped/sub/new.md', content: 'new' };
  assert.equal((await decide('write_doc', swapped, () => symlinkSync(root, join(project, 'swapped')))).isError, true);
  assert.ok(!existsSync(join(root, 'sub')));
  const create = { path: 'new.md', content: 'new' };
  assert.equal((await decide('write_doc', create, undefined, 'deny')).isError, true);
  // @ts-expect-error resolve API 只校验 kind，客户端可能发送非法决议。
  assert.equal((await decide('write_doc', create, undefined, 'unknown')).isError, true);
  assert.ok(!existsSync(join(project, create.path)));
  assert.equal((await decide('write_doc', create, () => writeFileSync(join(project, create.path), 'first'))).isError, true);
  assert.equal(readFileSync(join(project, create.path), 'utf8'), 'first');
  writeFileSync(file, 'line\n'.repeat(401));
  const read = await call('read_doc', { path: 'a.md', startLine: 3 });
  const page = JSON.parse((read.content as { text: string }[])[0].text);
  assert.deepEqual(page, { totalLines: 401, startLine: 3, endLine: 202, truncated: true, content: Array(200).fill('line').join('\n') });
  assert.equal((await call('read_doc', { path: 'a.md', maxLines: 401 })).isError, true);
  const stale = await decide('write_doc', { ...doc, overwrite: true }, () => {
    room.configure({ lead: 'claude' });
    room.configure({ lead: 'codex' });
  }, 'allow_session');
  assert.equal(stale.isError, true);
  assert.equal(readFileSync(nested, 'utf8'), 'external');
  assert.equal((await decide('write_doc', { ...doc, overwrite: true }, () => room.configure({ lead: 'claude' }))).isError, true);
  await hidden(lead);
  assert.equal((await call('read_doc', { path: 'a.md' })).isError, true);
});

test('Markdown approval follows the topic and current lead provider across sessions', async t => {
  const { rooms, hub, project, connect, reply } = fixture(t);
  mkdirSync(project);
  const topic = rooms.get('w');
  await topic.send({ text: 'Write the notes' });
  const first = topic.currentLead()!.sessionId;
  const client = await connect(first);
  const createPending = hub.createPending;
  let decision: ApprovalDecision;
  const approvals = t.mock.method(hub, 'createPending', (...args: Parameters<typeof createPending>) => {
    const pending = createPending(...args);
    const [card] = hub.pendingRequests(args[0]);
    assert.ok(card?.kind === 'approval');
    assert.equal(card.allowScope, 'topic');
    assert.deepEqual(card.sessionAllowPatterns, ['Markdown changes']);
    hub.resolvePending(card.id, { kind: 'approval', decision });
    return pending;
  });
  const write = { name: 'write_doc', arguments: { path: 'notes.md', content: 'first', overwrite: true } };
  const edit = { name: 'edit_doc', arguments: { path: 'notes.md', oldText: 'first', newText: 'second' } };
  async function change(client: Client, request: typeof write | typeof edit, approve?: ApprovalDecision) {
    decision = approve ?? 'deny';
    const before = approvals.mock.callCount();
    const result = await client.callTool(request);
    assert.equal(approvals.mock.callCount() - before, approve ? 1 : 0);
    assert.equal(!!result.isError, approve === 'deny', JSON.stringify(result.content));
  }

  await change(client, write, 'allow_once');
  await change(client, edit, 'allow_session');
  await change(client, write);
  await change(client, edit);
  assert.equal(readFileSync(join(project, 'notes.md'), 'utf8'), 'second');
  const release = hub.reserveRoomReview(project);
  try {
    const blocked = await client.callTool(write);
    assert.equal(blocked.isError, true);
    assert.match(JSON.stringify(blocked.content), /current review/);
  } finally { release(); }
  reply(first, 'Notes updated');
  hub.updateSettings({ room: { leadEffort: 'low' } });
  rooms.settingsChanged(false);
  await topic.send({ text: 'Continue the notes' });
  const rotated = topic.currentLead()!.sessionId;
  assert.notEqual(rotated, first);
  assert.equal((await client.callTool(write)).isError, true);
  const current = await connect(rotated);
  await change(current, write);
  reply(rotated, 'Continued');

  const fork = rooms.get('w', rooms.fork('w', topic.topicId, topic.page().entries.at(-1)!.seq).id);
  const fresh = rooms.get('w', rooms.add('w').id);
  for (const other of [fork, fresh]) {
    await other.send({ text: 'Write notes here' });
    const lead = other.currentLead()!.sessionId;
    await change(await connect(lead), write, 'deny');
    reply(lead, 'Denied');
  }
  await change(current, edit);
  fresh.configure({ lead: 'claude' });
  fresh.configure({ lead: 'codex' });
  await change(current, write, 'allow_session');
  fresh.configure({ lead: 'claude', enabled: ['claude'] });
  await topic.send({ text: 'Take over' });
  const claude = topic.currentLead()!.sessionId;
  await change(await connect(claude), write, 'deny');
  reply(claude, 'Denied');
  fresh.configure({ lead: 'codex', enabled: ['codex'] });
  await topic.send({ text: 'Resume work' });
  const returned = topic.currentLead()!.sessionId;
  const last = await connect(returned);
  await change(last, write, 'allow_session');
  reply(returned, 'Finished');
  rooms.remove('w', topic.topicId, false);
  assert.equal((await last.callTool(edit)).isError, true);
  assert.equal(readFileSync(join(project, 'notes.md'), 'utf8'), 'first');
});

test('Room service approvals bind the action to the lead, workspace and reviewed configuration', async t => {
  const { rooms, room: global, hub, store, project, root, connect } = fixture(t);
  const local = rooms.get('w');
  await local.send({ text: 'Manage services' });
  await global.send({ text: 'Manage services' });
  const lead = local.currentLead()!.sessionId;
  const client = await connect(lead);
  const globalClient = await connect(global.currentLead()!.sessionId);
  store.createWorkspace({ id: 'other', path: root, alias: 'Other', createdAt: new Date().toISOString() });
  const fields = { name: 'Dev', command: 'true', subdir: '', url: '' };
  const services = createServices(store, join(root, 'logs'));
  const own = services.create({ workspaceId: 'w', ...fields });
  const foreign = services.create({ workspaceId: 'other', ...fields });
  const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
  assert.equal((await call('create_service', { ...fields, workspace: root })).isError, true);
  assert.equal((await call('create_service', { ...fields, subdir: '../' })).isError, true);
  assert.equal((await globalClient.callTool({ name: 'create_service', arguments: fields })).isError, true);
  const names = ['create_service', 'update_service', 'start_service', 'stop_service', 'restart_service'];
  for (const kind of ['advisor', 'scout', 'execute'] as const) {
    const restricted = await connect(hub.createSession('codex', project, { roomId: 'w', roomKind: kind, topicId: local.topicId }).id);
    const listed = (await restricted.listTools()).tools.map(t => t.name);
    for (const name of names) {
      assert.ok(!listed.includes(name));
      assert.equal((await restricted.callTool({ name, arguments: { ...fields, id: own.id } })).isError, true);
    }
  }
  for (const name of names) {
    const creating = name === 'create_service';
    if (!creating) assert.equal((await call(name, { id: foreign.id })).isError, true);
    const args = creating ? fields : { id: own.id };
    for (const decision of ['allow_session', 'allow_once'] as const) {
      const result = call(name, args);
      await setImmediate();
      const [card] = local.state().pendingRequests;
      assert.ok(card?.kind === 'approval');
      assert.deepEqual(card.sessionAllowPatterns, []);
      assert.deepEqual(card.suggestions, []);
      const input = card.input as Record<string, unknown>;
      assert.equal(input.workspace, project);
      assert.equal(input.directory, project);
      assert.equal(input.action, name.split('_')[0]);
      assert.equal(input.runCommand, fields.command);
      assert.ok(!('command' in input || 'file_path' in input));
      if (!creating && decision === 'allow_once') services.update(own.id, { ...fields, command: 'false' });
      hub.resolvePending(card.id, { kind: 'approval', decision });
      const response = await result;
      if (!creating && decision === 'allow_once') assert.match(JSON.stringify(response.content), /changed while awaiting approval/);
      assert.equal(!!response.isError, !creating || decision !== 'allow_once');
      services.update(own.id, fields);
    }
  }
  assert.equal(store.listServices().length, 3);
  const stale = call('create_service', fields);
  await setImmediate();
  const [card] = local.state().pendingRequests;
  local.configure({ lead: 'claude' });
  hub.resolvePending(card.id, { kind: 'approval', decision: 'allow_once' });
  assert.equal((await stale).isError, true);
  const listed = (await (await connect(lead)).listTools()).tools.map(t => t.name);
  for (const name of names) {
    assert.ok(!listed.includes(name));
    assert.equal((await call(name, { ...fields, id: own.id })).isError, true);
  }
  assert.equal(store.listServices().length, 3);

  assert.equal((await globalClient.callTool({ name: 'update_service', arguments: { id: foreign.id, command: 'pwd' } })).isError, true);
});

test('project lead todos use the bound workspace and interrupts require a dispatched worker', async t => {
  const { rooms, hub, project, connect } = fixture(t);
  const local = rooms.get('w');
  await local.send({ text: 'Work' });
  const parallel = rooms.get('w', rooms.add('w').id);
  await parallel.send({ text: 'Work' });
  const lead = local.currentLead()!.sessionId;
  const client = await connect(lead);
  const interrupt = (id: string) => client.callTool({ name: 'interrupt', arguments: { id } });
  assert.ok(!(await client.callTool({ name: 'add_todo', arguments: { title: 'Follow up' } })).isError);
  assert.equal(hub.listTodos(false)[0].cwd, project);
  const ordinary = hub.createSession('codex', project);
  assert.ok(!(await client.callTool({ name: 'get_session', arguments: { id: ordinary.id } })).isError);
  const other = await parallel.dispatch(parallel.currentLead()!.sessionId, { workspace: project, mode: 'scout', goal: 'Inspect' });
  assert.equal((await interrupt(other.sessionId)).isError, true);
  assert.equal((await interrupt(ordinary.id)).isError, true);
  const own = await local.dispatch(lead, { mode: 'scout', goal: 'Inspect' });
  assert.ok(!(await interrupt(own.sessionId)).isError);
  local.configure({ lead: 'claude' });
  assert.equal((await interrupt(own.sessionId)).isError, true);
});

test('execute imports only verified task images, strips the footer before truncation and sends durable copies to the Lead', async t => {
  const { rooms, store, project, root, attachments, live, reply } = fixture(t);
  const room = rooms.get('w');
  const other = project + '-other';
  mkdirSync(project);
  mkdirSync(other);
  store.createWorkspace({ id: 'other', alias: 'Other', path: other, createdAt: new Date().toISOString() });
  await room.send({ text: 'get screenshots' });
  const lead = room.currentLead()!.sessionId;
  assert.doesNotMatch(live.get(lead)!.sent[0].text, /ATTACHMENT:/);
  const { sessionId } = await room.dispatch(lead, { mode: 'execute', workspace: other, goal: 'Return the images' });
  const [start] = store.openRoomTasks(room.topicId);
  const dir = taskTempDir(start);
  assert.ok(live.get(sessionId)!.sent[0].text.includes(dir));
  assert.equal(existsSync(dir), false);
  mkdirSync(dir);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6ZHcAAAAASUVORK5CYII=', 'base64');
  const images = [
    [join(other, 'within workspace.bin'), png, 'image/png'],
    [join(dir, 'jpeg'), Buffer.from('ffd8ffe000104a46494600', 'hex'), 'image/jpeg'],
    [join(dir, 'image.webp'), Buffer.from('RIFF0000WEBPVP8 '), 'image/webp'],
    [join(dir, 'old.gif'), Buffer.from('GIF87a'), 'image/gif'],
    [join(dir, 'new.gif'), Buffer.from('GIF89a'), 'image/gif'],
  ] as const;
  for (const [path, data] of images) writeFileSync(path, data);
  const outside = join(project, 'private.png');
  writeFileSync(outside, png);
  symlinkSync(outside, join(other, 'escape.png'));
  symlinkSync(project, join(dir, 'escape-dir'));
  writeFileSync(join(dir, 'fake.png'), 'RIFF0000WAVE');
  writeFileSync(join(dir, 'large.png'), png);
  truncateSync(join(dir, 'large.png'), maxAttachmentBytes + 1);
  const invalid = [outside, join(other, 'escape.png'), join(dir, 'escape-dir/private.png'), dir, join(dir, 'fake.png'), join(dir, 'large.png')];
  const warnings = t.mock.method(console, 'warn', () => {});
  reply(lead, 'Waiting');
  const report = 'Summary\nATTACHMENT: an example in prose\n' + 'Long report. '.repeat(600) + 'Conclusion';
  const paths = [...invalid, ...images.map(([path]) => path), images[0][0]];
  reply(sessionId, report + '\r\n\r\n' + paths.map(path => 'ATTACHMENT: ' + path).join('\r\n') + '\r\n');
  room.recover();
  await t.waitFor(() => assert.ok(!existsSync(dir)));
  const ends = room.page().entries.filter(e => e.kind === 'task.completed');
  assert.equal(ends.length, 1);
  const { outcome, summary, attachments: files } = ends[0].payload;
  assert.equal(outcome, 'completed');
  assert.equal(summary.length, 6000);
  assert.match(summary, /^Summary\nATTACHMENT: an example in prose/);
  assert.match(summary, /Conclusion$/);
  assert.equal(warnings.mock.callCount(), invalid.length + 1);
  assert.deepEqual(files?.map(f => f.mimeType), images.map(([, , mime]) => mime));
  for (const [i, file] of files!.entries()) {
    assert.equal(file.sessionId, 'room');
    assert.deepEqual(attachments.get(file.id), file);
    assert.deepEqual(attachments.read(file), images[i][1]);
    assert.ok(attachments.pathOf(file).startsWith(join(root, 'uploads', 'room') + '/'));
  }
  assert.deepEqual(live.get(lead)!.sent.at(-1)!.images, files!.map(f => ({ path: attachments.pathOf(f), mimeType: f.mimeType })));
  assert.deepEqual(readFileSync(outside), png);
  assert.deepEqual(readFileSync(images[0][0]), png);
});

test('failed and interrupted redispatches remove only their own execute directory, including a symlink root', async t => {
  const { rooms, store, project, hub, live, reply } = fixture(t);
  const room = rooms.get('w');
  mkdirSync(project);
  const original = join(project, 'original.gif');
  writeFileSync(original, 'GIF89a');
  await room.send({ text: 'delegate' });
  const lead = room.currentLead()!.sessionId;
  const { sessionId } = await room.dispatch(lead, { mode: 'execute', goal: 'Return an image' });
  const first = taskTempDir(store.openRoomTasks(room.topicId)[0]);
  symlinkSync(project, first);
  t.after(() => rmSync(first, { recursive: true, force: true }));
  reply(sessionId, 'Completed');
  await t.waitFor(() => assert.ok(!existsSync(first)));
  const next = await room.dispatch(lead, { mode: 'execute', sessionId, goal: 'Return another image' });
  const second = taskTempDir(store.openRoomTasks(room.topicId)[0]);
  assert.equal(next.sessionId, sessionId);
  assert.notEqual(first, second);
  mkdirSync(second);
  symlinkSync(original, join(second, 'original.gif'));
  live.get(sessionId)!.options.onEvent({ type: 'turn.failed', payload: { message: 'Failed' } });
  await t.waitFor(() => assert.ok(!existsSync(second)));
  const last = await room.dispatch(lead, { mode: 'execute', goal: 'Return another image' });
  const third = taskTempDir(store.openRoomTasks(room.topicId)[0]);
  mkdirSync(third);
  writeFileSync(join(third, 'partial'), 'pending');
  await hub.interrupt(last.sessionId);
  await t.waitFor(() => assert.ok(!existsSync(third)));
  assert.deepEqual(room.page().entries.filter(e => e.kind === 'task.completed').map(e => e.payload.outcome), ['completed', 'failed', 'interrupted']);
  assert.equal(readFileSync(original, 'utf8'), 'GIF89a');
});

test('scout accepts only its workspace and recovery replays persisted images to the current Lead, with a text fallback for DeepSeek Pro', async t => {
  const { rooms, store, hub, attachments, project, root, live, reply } = fixture(t);
  const room = rooms.get('w');
  mkdirSync(project);
  const file = join(project, 'view.gif');
  writeFileSync(file, 'GIF89a');
  await room.send({ text: 'delegate' });
  const lead = room.currentLead()!.sessionId;
  reply(lead, 'Waiting');
  const { sessionId } = await room.dispatch(lead, { mode: 'scout', goal: 'Return an existing image' });
  const [start] = store.openRoomTasks(room.topicId);
  assert.doesNotMatch(live.get(sessionId)!.sent[0].text, /mindeck-room-artifacts/);
  const otherDir = taskTempDir(start);
  mkdirSync(otherDir);
  t.after(() => rmSync(otherDir, { recursive: true, force: true }));
  const other = join(otherDir, 'other.gif');
  writeFileSync(other, 'GIF89a');
  t.mock.method(console, 'warn', () => {});
  reply(sessionId, `ATTACHMENT: ${other}\nATTACHMENT: ${file}`);
  await t.waitFor(() => assert.equal(store.openRoomTasks(room.topicId).length, 0));
  const result = room.page().entries.find(e => e.kind === 'task.completed')!;
  const [image] = result.payload.attachments!;
  assert.equal(result.payload.attachments!.length, 1);
  assert.equal(result.payload.summary, '');
  assert.equal(existsSync(other), true);
  unlinkSync(file);
  await room.close();
  const recovered = createRoom(store, hub, attachments, join(root, 'room'), 'w');
  t.after(() => recovered.close());
  const receipt = `room.${room.topicId}.lastDeliveredResult`;
  store.deleteState(receipt);
  recovered.configure({ lead: 'gemini' });
  recovered.recover();
  recovered.recover();
  const sent = live.get(recovered.currentLead()!.sessionId)!.sent;
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].images, [{ path: attachments.pathOf(image), mimeType: image.mimeType }]);
  assert.equal(store.getState(receipt), result.seq);

  const settings = hub.settings();
  hub.updateSettings({ ...settings, deepseek: { ...settings.deepseek, apiKey: 'test', model: 'deepseek-v4-pro' } });
  recovered.configure({ lead: 'deepseek' });
  store.deleteState(receipt);
  recovered.recover();
  const fallback = live.get(recovered.currentLead()!.sessionId)!.sent[0];
  assert.deepEqual(fallback.images, []);
  assert.match(fallback.text, /附带 1 张图片，可在任务卡查看/);
  assert.equal(store.getState(receipt), result.seq);
});
