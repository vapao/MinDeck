import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { RoomServerMessage } from '@mindeck/shared';
import { createHub } from '../hub';
import { createMcpServer, mindeckMcpFor } from '../mcp';
import { claudeToolOptions } from '../providers/claude';
import { codexPolicy, scoutRequest, verifyCodexPolicy } from '../providers/codex';
import type { OutgoingMessage, StartOptions } from '../providers/types';
import { createPush } from '../push';
import { createRoom } from '../room';
import { createScheduler } from '../schedules';
import { createServices } from '../services';
import { createAttachmentStore } from '../store/attachments';
import { openStore } from '../store/db';

function fixture(t: TestContext) {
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
    { codex: start, claude: start, deepseek: start, gemini: start });
  const room = createRoom(store, hub, attachments, join(root, 'room'));
  const reply = (id: string, text: string) => {
    const { onEvent } = live.get(id)!.options;
    onEvent({ type: 'message.completed', payload: { messageId: randomUUID(), text } });
    onEvent({ type: 'turn.completed', payload: { reason: 'completed', durationMs: 25, costUsd: 0 } });
  };
  t.after(async () => { await setImmediate(); room.close(); hub.close(); store.close(); rmSync(root, { recursive: true, force: true }); });
  return { store, hub, room, live, reply, project, root, attachments };
}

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
  assert.deepEqual(next.speakers, ['codex', 'claude']);
  const advisor = room.state().members.claude!;
  assert.equal(live.get(advisor.id)!.sent.at(-1)!.images[0].path, attachments.pathOf(file));
  assert.match(live.get(advisor.id)!.sent.at(-1)!.text, /任务 #\d+ 进行中/);
  reply(advisor.id, 'waiting for evidence');
  reply(lead.id, 'waiting');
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
  const { room, store, hub, project, reply, root } = fixture(t);
  const ordinary = hub.createSession('codex', project);
  await room.send({ text: 'start' });
  const lead = room.state().members.codex!;
  const worker = room.dispatch(lead.id, { workspace: project, mode: 'execute', goal: 'verify' });
  assert.ok(hub.listSessions().some((s) => s.id === worker.sessionId && s.status === 'running'));
  assert.ok(hub.repositoryBusyReason(project));
  async function connect(id: string) {
    const client = new Client({ name: 'test', version: '0' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const server = createMcpServer(hub, store, createServices(store, join(root, 'logs')), createScheduler(store, hub), id, new AbortController().signal, undefined, room);
    await server.connect(b);
    await client.connect(a);
    t.after(() => client.close());
    return client;
  }
  const client = await connect(ordinary.id);
  const result = await client.callTool({ name: 'list_sessions', arguments: {} });
  assert.deepEqual(JSON.parse((result.content as { text: string }[])[0].text).map((s: { id: string }) => s.id), [ordinary.id]);
  const leadClient = await connect(lead.id);
  assert.deepEqual((await leadClient.listTools()).tools.map((t) => t.name).sort(),
    ['add_todo', 'get_service_log', 'get_session', 'interrupt', 'list_services', 'list_workspaces', 'room_dispatch', 'send_message']);
  reply(worker.sessionId, 'done');
  reply(lead.id, 'verified');
  assert.equal(store.nextSessionToReview('9999-01-01'), undefined);
  store.appendEvent(ordinary.id, { type: 'message.completed', payload: { messageId: 'ordinary', text: 'reply' } });
  assert.equal(store.nextSessionToReview('9999-01-01')?.id, ordinary.id);
});

test('advisor disables SDK tools and inherited MCP, scout refuses writable sandbox and permission requests', () => {
  const mcp = mindeckMcpFor('http://localhost:0/mcp', 'id');
  const advisor = claudeToolOptions(true, mcp);
  assert.deepEqual(advisor.tools, []);
  assert.deepEqual(advisor.mcpServers, {});
  assert.equal(advisor.strictMcpConfig, true);
  const policy = codexPolicy('bypass', true);
  assert.deepEqual(policy, { approvalPolicy: 'never', sandbox: 'read-only', approvalsReviewer: 'user' });
  const accepted = { approvalPolicy: 'never', sandbox: { type: 'readOnly', networkAccess: false }, approvalsReviewer: 'user' } as const;
  verifyCodexPolicy(policy, accepted);
  assert.throws(() => verifyCodexPolicy(policy, { ...accepted, sandbox: { type: 'dangerFullAccess' } }), /refusing to start/);
  assert.throws(() => verifyCodexPolicy(policy, { ...accepted, approvalPolicy: 'on-request' }), /refusing to start/);
  assert.deepEqual(scoutRequest('item/fileChange/requestApproval'), { decision: 'decline' });
  assert.deepEqual(scoutRequest('item/commandExecution/requestApproval'), { decision: 'decline' });
  assert.deepEqual(scoutRequest('item/permissions/requestApproval'), { permissions: {}, scope: 'turn' });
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
  reply(worker.sessionId, 'waiting for a decision');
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
  const next = await room.send({ text: 'second' });
  assert.equal(live.get(old.id)!.sent.length, 1);
  assert.ok(store.roomMembers()[0].lastSyncedSeq < next.seq);
  reply(old.id, 'first reply');
  await setImmediate();
  const current = room.state().members.codex!;
  assert.notEqual(current.id, old.id);
  assert.match(live.get(current.id)!.sent[0].text, /second/);
  assert.equal(store.roomMembers()[0].lastSyncedSeq, next.seq);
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
