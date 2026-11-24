import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { providerIds, type UsageInfo, type RoomServerMessage } from '@mindeck/shared';
import { quotaWindows } from '../providers/gemini/quota';
import { createHub } from '../hub';
import { createMcpServer, mindeckMcpFor } from '../mcp';
import { claudeRoomPermission, claudeToolOptions } from '../providers/claude';
import { codexPolicy, codexToolConfig, restrictedCodexRequest, verifyCodexPolicy } from '../providers/codex';
import type { OutgoingMessage, StartOptions } from '../providers/types';
import { createPush } from '../push';
import { createRoom } from '../room';
import { createScheduler } from '../schedules';
import { createSteward } from '../steward';
import { createServices } from '../services';
import { createAttachmentStore } from '../store/attachments';
import { openStore } from '../store/db';

function fixture(t: TestContext, readQuota: () => Promise<UsageInfo[]> = async () => []) {
  const root = mkdtempSync(join(tmpdir(), 'mindeck-room-'));
  const project = join(root, 'project');
  const store = openStore(':memory:');
  store.createWorkspace({ id: 'w', path: project, alias: 'Project', createdAt: new Date().toISOString() });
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
  const hub = createHub(store, attachments, (id) => mindeckMcpFor('http://localhost:0/mcp', id), createPush(store),
    { codex: start, claude: start, deepseek: start, gemini: start, 'agy-claude': start }, readQuota);
  const room = createRoom(store, hub, attachments, join(root, 'room'));
  const services = createServices(store, join(root, 'logs'));
  const steward = createSteward(store, hub, services, join(root, 'steward'));
  async function connect(id: string) {
    const client = new Client({ name: 'test', version: '0' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const server = createMcpServer(hub, store, services, createScheduler(store, hub), id, new AbortController().signal, steward, room);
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
  t.after(async () => { await setImmediate(); room.close(); hub.close(); store.close(); rmSync(root, { recursive: true, force: true }); });
  return { store, hub, room, live, reply, project, root, attachments, steward, connect };
}

test('a completed Room message is published before dispatch and is not duplicated at turn end or recovery', async (t) => {
  const { room, live, project } = fixture(t);
  await room.send({ text: 'Investigate' });
  const lead = room.state().members.codex!;
  const { onEvent } = live.get(lead.id)!.options;
  const published: number[] = [];
  const stop = room.subscribe(0, (msg) => {
    if (msg.type === 'room.entry' && msg.entry.kind === 'assistant') published.push(msg.entry.seq);
  });
  onEvent({ type: 'message.completed', payload: { messageId: 'intro', text: 'I will check.' } });
  const { startedSeq } = room.dispatch(lead.id, { mode: 'scout', workspace: project, goal: 'Inspect the changes' });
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

test('a silent lead reuses its thread after dispatch, but an earlier dispatch does not excuse the next empty turn', async (t) => {
  const { room, live, project } = fixture(t);
  await room.send({ text: 'Inspect the project' });
  const lead = room.state().members.codex!;
  const { onEvent } = live.get(lead.id)!.options;
  room.dispatch(lead.id, { mode: 'scout', workspace: project, goal: 'Inspect' });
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
  store.syncRoomMember('gemini', old.id, 0);
  store.appendEvent(old.id, { type: 'turn.started', payload: {} });
  store.appendEvent(old.id, { type: 'turn.completed', payload: { reason: 'completed', durationMs: 1, costUsd: 0 } });
  await room.send({ text: '@gemini continue' });
  const next = room.state().members.gemini!;
  assert.notEqual(next.id, old.id);
  assert.match(live.get(next.id)!.sent[0].text, /read_file/);
});

test('advisor receives new task result after speaking during the scout, including on replay and across pages', async (t) => {
  const { room, hub, live, project, reply, store, attachments } = fixture(t);
  const file = attachments.save('room', 'capture.png', 'image/png', Buffer.from('capture'));
  assert.deepEqual((await room.send({ text: 'find the call site' })).speakers, ['codex']);
  const lead = room.state().members.codex!;
  assert.equal(lead.spawnGranted, true);
  const started = room.dispatch(lead.id, { workspace: project, mode: 'scout', goal: 'locate call' });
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

test('Room sessions are hidden from ordinary MCP and unfinished review but retained for idle updates and repository locks', async (t) => {
  const { room, store, hub, project, reply, connect } = fixture(t);
  const ordinary = hub.createSession('codex', project);
  await room.send({ text: 'start' });
  const lead = room.state().members.codex!;
  const worker = room.dispatch(lead.id, { workspace: project, mode: 'execute', goal: 'verify' });
  assert.ok(hub.listSessions().some((s) => s.id === worker.sessionId && s.status === 'running'));
  assert.ok(hub.repositoryBusyReason(project));
  const client = await connect(ordinary.id);
  assert.ok(!(await client.listTools()).tools.some((tool) => tool.name === 'search_room_history'));
  const result = await client.callTool({ name: 'list_sessions', arguments: {} });
  assert.deepEqual(JSON.parse((result.content as { text: string }[])[0].text).map((s: { id: string }) => s.id), [ordinary.id]);
  const leadClient = await connect(lead.id);
  assert.deepEqual((await leadClient.listTools()).tools.map((t) => t.name).sort(),
    ['add_todo', 'forget', 'get_service_log', 'get_session', 'interrupt', 'list_services', 'list_workspaces', 'remember', 'room_dispatch', 'search_room_history', 'send_message']);
  reply(worker.sessionId, 'done');
  reply(lead.id, 'verified');
  assert.equal(store.nextSessionToReview('9999-01-01'), undefined);
  store.appendEvent(ordinary.id, { type: 'message.completed', payload: { messageId: 'ordinary', text: 'reply' } });
  assert.equal(store.nextSessionToReview('9999-01-01')?.id, ordinary.id);
});

test('explicit Room recipients override chips for one turn and all selected members receive the roster', async (t) => {
  const { room, live, store } = fixture(t);
  room.configure({ lead: 'gemini', enabled: ['codex'] });
  const selected = await room.send({ text: 'Discuss @CLAUDE @gemini', speakers: ['claude', 'gemini'] });
  assert.deepEqual(selected.speakers, ['gemini', 'claude']);
  const { gemini, claude, codex } = room.state().members;
  assert.equal(codex, undefined);
  for (const member of [gemini!, claude!]) {
    assert.match(live.get(member.id)!.sent[0].text, /本轮同时发言的成员有 gemini、claude。/);
  }
  const leadPrompt = live.get(gemini!.id)!.sent[0].text;
  assert.match(leadPrompt, /room_dispatch 仅用于派发已注册项目的代码调查或修改，不要用它代替其他成员/);
  assert.match(leadPrompt, /scout.*默认优先使用 codex/);
  assert.deepEqual((await room.send({ text: '@claude', speakers: ['gemini'] })).speakers, ['gemini', 'claude']);
  assert.deepEqual((await room.send({ text: 'Just you', speakers: ['claude'] })).speakers, ['claude']);
  assert.doesNotMatch(live.get(claude!.id)!.sent.at(-1)!.text, /本轮同时发言的成员/);
  assert.deepEqual(store.getState('room.enabled'), ['codex']);
  assert.deepEqual((await room.send({ text: '@unknown', speakers: [] })).speakers, ['codex']);
});

test('workers ending without a visible final reply return a failed task and its reason to the lead', async (t) => {
  const { room, live, project, reply } = fixture(t);
  await room.send({ text: 'inspect' });
  const lead = room.state().members.codex!;
  for (const toolFailed of [false, true]) {
    const worker = room.dispatch(lead.id, { workspace: project, mode: 'scout', goal: 'inspect' });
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

test('pending worker decisions survive Room recovery and settle only their original task after lead rotation', async (t) => {
  const { room, hub, store, attachments, root, live, project, reply } = fixture(t);
  await room.send({ text: 'delegate' });
  const lead = room.state().members.codex!;
  const worker = room.dispatch(lead.id, { mode: 'execute', workspace: project, goal: 'verify' });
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
  live.get(lead.id)!.options.onEvent({ type: 'context.updated', payload: { tokens: 80_000 } });
  reply(lead.id, 'waiting for the worker');
  await room.send({ text: 'continue discussion' });
  const current = room.state().members.codex!;
  assert.notEqual(current.id, lead.id);
  reply(current.id, 'understood');

  room.close();
  const recovered = createRoom(store, hub, attachments, join(root, 'room'));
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
  const { room, live, reply, store } = fixture(t);
  await room.send({ text: 'first' });
  const old = room.state().members.codex!;
  live.get(old.id)!.options.onEvent({ type: 'context.updated', payload: { tokens: 80_000 } });
  const next = await room.send({ text: '@codex @gemini second' });
  assert.equal(live.get(old.id)!.sent.length, 1);
  assert.ok(store.roomMembers().find((m) => m.provider === 'codex')!.lastSyncedSeq < next.seq);
  reply(old.id, 'first reply');
  await setImmediate();
  const current = room.state().members.codex!;
  assert.notEqual(current.id, old.id);
  assert.match(live.get(current.id)!.sent[0].text, /second/);
  assert.match(live.get(current.id)!.sent[0].text, /本轮同时发言的成员有 codex、gemini。/);
  assert.equal(store.roomMembers().find((m) => m.provider === 'codex')!.lastSyncedSeq, next.seq);
});

test('a hot member excludes its own long reply from catch-up while a replacement receives its recent reply', async (t) => {
  const { room, live, reply } = fixture(t);
  await room.send({ text: 'first' });
  const old = room.state().members.codex!;
  reply(old.id, 'long answer '.repeat(2_000));
  await room.send({ text: 'second' });
  assert.equal(room.state().members.codex!.id, old.id);
  assert.doesNotMatch(live.get(old.id)!.sent.at(-1)!.text, /long answer/);
  live.get(old.id)!.options.onEvent({ type: 'context.updated', payload: { tokens: 80_000 } });
  reply(old.id, 'recent answer');
  await room.send({ text: 'third' });
  const replacement = room.state().members.codex!;
  assert.notEqual(replacement.id, old.id);
  assert.match(live.get(replacement.id)!.sent[0].text, /recent answer/);
});

test('Room history backfills R1 and indexes new entries atomically, with literal trigram and short queries', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'mindeck-room-index-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'room.db');
  const legacy = new DatabaseSync(path);
  legacy.exec(`CREATE TABLE room_entries (seq INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT, provider TEXT, model TEXT, session_id TEXT, payload TEXT, created_at TEXT)`);
  legacy.prepare("INSERT INTO room_entries(kind,payload,created_at) VALUES('user',?,?)").run(JSON.stringify({
    text: '轮换方案 contains "a+b" 50%_ and \\', attachments: [{ name: '会议照片.png' }],
  }), new Date().toISOString());
  legacy.close();
  let store = openStore(path);
  const reply = store.appendRoomEntry('assistant', { text: 'Timeline evidence', messageId: 'msg', durationMs: null, costUsd: null });
  const task = { workspace: '/code/fizee', alias: '测试工程', mode: 'scout' } as const;
  const start = store.appendRoomEntry('task.started', { ...task, title: 'unindexed', goal: 'unindexed' });
  const end = store.appendRoomEntry('task.completed', { ...task, startedSeq: start.seq, outcome: 'completed', summary: 'Recovered details' });
  store.appendRoomEntry('error', { message: 'unindexed' });
  assert.throws(() => store.transaction(() => {
    store.appendRoomEntry('user', { text: 'rolled back', attachments: [] });
    throw Error('rollback');
  }), /rollback/);
  store.close();
  store = openStore(path);
  try {
    for (const term of ['轮换方', '照片', '议', '会议照片', '"a+b"', '%_', '\\']) {
      const hits = store.searchRoomHistory(term, 2);
      assert.deepEqual(hits.map((h) => h.seq), [1], term);
      assert.ok(String(hits[0].snippet).includes(term));
    }
    for (const term of ['测试工程', 'fizee', 'Recovered']) assert.deepEqual(store.searchRoomHistory(term, 2).map((h) => h.seq), [end.seq]);
    assert.deepEqual(store.searchRoomHistory('TIMEline', 2).map((h) => h.seq), [reply.seq]);
    for (const term of ['unindexed', 'rolled back', 'OR *', '_%', '%x']) assert.deepEqual(store.searchRoomHistory(term, 2), []);
  } finally { store.close(); }
});

test('advisor MCP exposes only literal history search and verbatim seq neighborhoods', async (t) => {
  const { room, project, connect } = fixture(t);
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
  const worker = room.dispatch(codex!.id, { workspace: project, mode: 'scout', goal: 'inspect' });
  const scout = await connect(worker.sessionId);
  assert.equal(scout.getServerCapabilities()?.tools, undefined);
});

test('changing lead rotates both roles and routes outstanding scout results to the new lead', async (t) => {
  const { room, live, project, reply } = fixture(t);
  await room.send({ text: 'start @codex @claude' });
  const old = room.state().members;
  const task = room.dispatch(old.codex!.id, { mode: 'scout', workspace: project, provider: 'claude', goal: 'inspect' });
  room.configure({ lead: 'claude', enabled: ['codex', 'claude'] });
  assert.deepEqual(room.state().members, old);
  for (const id of [old.codex!.id, old.claude!.id]) {
    assert.throws(() => room.dispatch(id, { mode: 'scout', workspace: project, goal: 'invalid' }), { statusCode: 403 });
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
    assert.deepEqual(Object.keys(options.mcpServers!), kind === 'scout' ? [] : ['mindeck']);
    assert.equal(options.strictMcpConfig, true);
    assert.deepEqual(options.settingSources, []);
    for (const name of ['Read', 'Glob', 'Grep']) assert.equal(claudeRoomPermission(kind, name), kind === 'scout');
    for (const name of ['Bash', 'Edit', 'Write', 'AskUserQuestion', 'mcp__external__search_room_history', 'mcp__mindeck__create_session']) {
      assert.equal(claudeRoomPermission(kind, name), false);
    }
    assert.equal(claudeRoomPermission(kind, 'mcp__mindeck__search_room_history'), kind !== 'scout');
    assert.equal(claudeRoomPermission(kind, 'mcp__mindeck__room_dispatch'), kind === 'lead');
  }
});

test('DeepSeek availability and image constraints are enforced before appending a user entry', async (t) => {
  const { room, attachments, store, hub, project, live } = fixture(t);
  assert.deepEqual((await room.send({ text: 'hi @ALL' })).speakers, ['codex', 'claude', 'gemini', 'agy-claude']);
  const lead = room.state().members.codex!;
  assert.deepEqual((await room.send({ text: 'mail@DeepSeek @deepseek-test' })).speakers, ['codex']);
  const before = room.page().entries;
  for (const args of [{ text: '@DeepSeek' }, { text: '@all', speakers: ['deepseek' as const] }]) {
    await assert.rejects(room.send(args), { statusCode: 400, message: /DeepSeek API key/ });
  }
  assert.throws(() => room.dispatch(lead.id, { mode: 'scout', provider: 'deepseek', workspace: project, goal: 'inspect' }), { statusCode: 400 });
  const settings = hub.settings();
  hub.updateSettings({ ...settings, deepseek: { ...settings.deepseek, apiKey: 'test', model: 'deepseek-v4-pro' } });
  room.configure({ lead: 'deepseek', enabled: ['deepseek', 'claude'] });
  const file = attachments.save('room', 'photo.png', 'image/png', Buffer.from('test'));
  await assert.rejects(room.send({ text: '@all', attachmentIds: [file.id] }), { statusCode: 400, message: /Remove the image or deselect/ });
  assert.deepEqual(room.page().entries, before);
  assert.deepEqual((await room.send({ text: '@gemini', attachmentIds: [file.id] })).speakers, ['gemini']);
  assert.deepEqual((await room.send({ text: '@all' })).speakers, ['deepseek', 'codex', 'claude', 'gemini', 'agy-claude']);
  for (const provider of ['codex', 'claude', 'gemini', 'deepseek'] as const) {
    const task = room.dispatch(room.state().members.deepseek!.id, { mode: 'scout', provider, workspace: project, goal: 'inspect' });
    assert.equal(hub.getSession(task.sessionId).provider, provider);
    assert.equal(hub.getSession(task.sessionId).permissionMode, 'approval');
    const prompt = live.get(task.sessionId)!.sent[0].text;
    if (provider === 'codex') assert.doesNotMatch(prompt, /没有终端命令执行权限/);
    else assert.match(prompt, /没有终端命令执行权限。严禁调用 run_command、Bash/);
    if (provider === 'gemini') assert.match(prompt, /仅可用 read_file 读取已知路径/);
  }
  const execute = room.dispatch(room.state().members.deepseek!.id, { mode: 'execute', provider: 'gemini', workspace: project, goal: 'implement' });
  assert.doesNotMatch(live.get(execute.sessionId)!.sent[0].text, /没有终端命令执行权限|仅可用 read_file/);
  store.setDeepseekApiKey('');
  assert.deepEqual(room.state().config, { lead: 'codex', enabled: ['claude'] });
});

test('Room and Steward share remembered facts, edits and deletions with cold and hot members', async (t) => {
  const { room, steward, live, connect } = fixture(t);
  const first = steward.remember('use metric units', true);
  const stewardId = steward.send('hello').sessionId;
  room.configure({ enabled: ['codex', 'claude'] });
  await room.send({ text: 'hello' });
  const { codex, claude } = room.state().members;
  const last = (id: string) => live.get(id)!.sent.at(-1)!.text;
  for (const member of [codex!, claude!]) assert.match(last(member.id), /use metric units/);
  const client = await connect(codex!.id);
  const added = await client.callTool({ name: 'remember', arguments: { text: 'prefer pnpm' } });
  const { id } = JSON.parse((added.content as { text: string }[])[0].text);
  steward.send('continue');
  assert.match(last(stewardId), /prefer pnpm/);
  await room.send({ text: 'continue' });
  for (const member of [codex!, claude!]) assert.match(last(member.id), /prefer pnpm/);
  await room.send({ text: '@claude again' });
  assert.doesNotMatch(last(claude!.id), /prefer pnpm/);
  steward.updateMemory(first.id, 'use SI units');
  await client.callTool({ name: 'forget', arguments: { id } });
  await room.send({ text: 'edited' });
  for (const member of [codex!, claude!]) {
    assert.match(last(member.id), /use SI units/);
    assert.doesNotMatch(last(member.id), /prefer pnpm|use metric units/);
  }
  steward.forget(first.id, true);
  await room.send({ text: '@claude cleared' });
  assert.match(last(claude!.id), /\(empty\)/);
  steward.send('check memory');
  assert.match(last(stewardId), /\(empty\)/);
});

test('recover wakes the current lead for an undelivered result only once across role changes', async (t) => {
  const { room, hub, store, root, attachments, live, reply, project } = fixture(t);
  await room.send({ text: 'start' });
  const lead = room.state().members.codex!;
  const worker = room.dispatch(lead.id, { mode: 'scout', workspace: project, goal: 'inspect' });
  room.configure({ lead: 'claude' });
  room.close();
  reply(worker.sessionId, 'recovered result');
  const recovered = createRoom(store, hub, attachments, join(root, 'room'));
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

test('R1 migration preserves a delivered callback when the lead changes', async (t) => {
  const { room, store, hub, attachments, root, project, reply } = fixture(t);
  await room.send({ text: 'start' });
  const lead = room.state().members.codex!;
  const task = room.dispatch(lead.id, { mode: 'scout', workspace: project, goal: 'inspect' });
  reply(task.sessionId, 'already returned');
  room.close();
  // R1 只有 Codex 成员游标，没有独立回调序号。
  store.deleteState('room.lastDeliveredResult');
  const upgraded = createRoom(store, hub, attachments, join(root, 'room'));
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
  const settings = hub.settings();
  hub.updateSettings({ ...settings, titles: { ...settings.titles, enabled: true, provider: 'claude' } });
  assert.deepEqual(await hub.todoDraft(session.id), { title: '', note: '' });
  assert.equal(live.get(session.id)!.sent.length, 1);
  await hub.interrupt(session.id);
  assert.equal(hub.getSession(session.id).status, 'idle');
  await assert.rejects(hub.forkSession(session.id, undefined, false), /claude is disabled/);
  assert.throws(() => hub.sendMessage(session.id, 'resume', []), /claude is disabled/);
});

test('Room routes hyphenated mentions and pauses lead callbacks until a provider is available', async (t) => {
  const { room, hub, project, reply, live } = fixture(t);
  const cfg = hub.settings();
  hub.updateSettings({ ...cfg, codex: { ...cfg.codex, enabled: false } });
  assert.equal(room.state().config.lead, 'claude');
  assert.deepEqual((await room.send({ text: '@AGY-CLAUDE @claude' })).speakers, ['claude', 'agy-claude']);
  const lead = room.state().members.claude!;
  const worker = room.dispatch(lead.id, { mode: 'scout', workspace: project, provider: 'claude', goal: 'inspect' });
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
    '3p-5h': { remaining_fraction: 0.5 }, '3p-weekly': { remaining_fraction: 0.25 },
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
