import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createHub } from '../hub';
import { mindeckMcpFor } from '../mcp';
import { createPush } from '../push';
import { createRoom } from '../room';
import { createAttachmentStore } from '../store/attachments';
import { openStore } from '../store/db';
import type { OutgoingMessage, StartOptions } from './types';
import { shutdownCodex, startCodexSession } from './codex';

function mockAppServer(t: TestContext) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdin, stdout, kill() { stdout.end(); child.emit('exit', 0, null); } });
  t.mock.method(childProcess, 'spawn', () => child);
  syncBuiltinESMExports();
  t.after(() => {
    shutdownCodex();
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const reply = (message: object) => stdout.write(JSON.stringify(message) + '\n');
  const end = (id: string, failure?: string) => reply({ method: 'turn/completed', params: {
    threadId: 'thread', turn: { id, status: failure ? 'failed' : 'completed', error: failure ? { message: failure } : null },
  } });
  const answer = (id: string, text: string) => reply({ method: 'item/completed', params: { threadId: 'thread', item: { type: 'agentMessage', id, text } } });
  const requests: string[] = [];
  let steerId: number;
  let turn = 0;
  stdin.on('data', chunk => {
    const { id, method, params } = JSON.parse(chunk.toString());
    if (method === 'initialize') queueMicrotask(() => reply({ id, result: {} }));
    if (method === 'thread/start') queueMicrotask(() => reply({ id, result: {
      thread: { id: 'thread' }, approvalPolicy: 'on-request', sandbox: { type: 'workspaceWrite' }, approvalsReviewer: 'user',
    } }));
    if (method === 'turn/start') {
      requests.push('start ' + params.input[0].text);
      queueMicrotask(() => reply({ id, result: { turn: { id: String(++turn) } } }));
    }
    if (method === 'turn/steer') {
      requests.push('steer ' + params.expectedTurnId + ' ' + params.input[0].text);
      steerId = id;
    }
  });
  return { requests, answer, end, exit: () => child.emit('exit', 1, null), steerReply: (response: object) => reply({ id: steerId, ...response }) };
}

async function runningWorker(t: TestContext) {
  const server = mockAppServer(t);
  const dir = mkdtempSync(join(tmpdir(), 'mindeck-steer-'));
  const store = openStore(':memory:');
  store.createWorkspace({ id: 'w', path: dir, alias: 'Project', createdAt: new Date().toISOString() });
  const attachments = createAttachmentStore(store, join(dir, 'uploads'));
  const messages: string[] = [];
  const startLead = ({ onEvent }: StartOptions) => ({
    send({ text }: OutgoingMessage) {
      if (!messages.length) onEvent({ type: 'session.started', payload: { providerSessionId: 'lead', model: 'fake' } });
      messages.push(text);
    },
    close() {}, async interrupt() {},
  });
  const hub = createHub(store, attachments, id => mindeckMcpFor('http://localhost:0/mcp', id), createPush(store),
    { codex: startCodexSession, claude: startLead, deepseek: startLead, gemini: startLead, 'agy-claude': startLead });
  const room = createRoom(store, hub, attachments, join(dir, 'room'), 'w');
  t.after(async () => { await room.close(); hub.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  room.configure({ lead: 'claude', enabled: ['claude'] });
  await room.send({ text: 'Start' });
  const lead = room.currentLead()!.sessionId;
  const task = { mode: 'execute' as const, provider: 'codex' as const, goal: 'Inspect' };
  const { sessionId, startedSeq } = await room.dispatch(lead, task);
  await setImmediate();
  return { ...server, hub, room, lead, task, sessionId, startedSeq, messages };
}

test('Room steering uses the ordinary Codex fallback when the native turn just ended', async t => {
  const { requests, answer, end, steerReply, room, lead, sessionId, messages } = await runningWorker(t);
  room.steer(lead, sessionId, 'more context');
  await setImmediate();
  assert.match(requests[1], /^steer 1 .*more context$/s);
  end('1', 'Original failed');
  steerReply({ error: { code: -32000, message: 'Turn ended' } });
  await setImmediate();
  assert.match(requests[2], /^start .*more context$/s);
  answer('second', 'Follow-up result');
  end('2');
  assert.equal(messages.length, 2);
  assert.match(messages[1], /Follow-up result.*本任务执行期间收到过追加指令/s);
});

test('Room preserves the finished turn when Codex exits without steering', async t => {
  const { requests, answer, end, exit, hub, room, lead, task, sessionId, startedSeq, messages } = await runningWorker(t);
  answer('answer', 'Original result');
  end('1');
  exit();
  await setImmediate();
  const events = hub.eventsAfter(sessionId, 0);
  assert.deepEqual(events.filter(e => e.type === 'message.user').map(e => e.payload.text), [task.goal]);
  assert.deepEqual(events.filter(e => e.type === 'turn.completed' || e.type === 'error').map(e => e.type), ['turn.completed', 'error']);
  assert.deepEqual(room.page().entries.filter(e => e.kind === 'task.completed').map(e => [e.payload.startedSeq, e.payload.outcome, e.payload.summary]),
    [[startedSeq, 'completed', 'Original result']]);
  assert.equal(messages.length, 2);
  assert.match(messages[1], /Original result/);
  assert.equal(hub.getSession(sessionId).status, 'error');
  await assert.rejects(room.dispatch(lead, { ...task, sessionId }), /Worker must be idle/);
  assert.equal(requests.filter(r => r.startsWith('start ')).length, 1);
});

for (const outcome of ['completed', 'failed']) {
  test(`Room keeps the original ${outcome} result across an ordinary message`, async t => {
    const { requests, answer, end, hub, room, sessionId, startedSeq, messages, task } = await runningWorker(t);
    const failure = outcome === 'failed' ? 'Original failed' : undefined;
    if (!failure) answer('first', 'Original result');
    end('1', failure);
    const status = hub.getSession(sessionId).status;
    const callbackCount = messages.length;
    const next = hub.sendUserMessage(sessionId, { text: 'Separate work' });
    await setImmediate();
    assert.equal(hub.getSession(sessionId).status, 'running');
    answer('second', 'Separate result');
    end('2');
    await setImmediate();
    const events = hub.eventsAfter(sessionId, 0);
    assert.deepEqual(room.page().entries.filter(e => e.kind === 'task.completed').map(e => [e.payload.startedSeq, e.payload.outcome, e.payload.summary]),
      [[startedSeq, outcome, failure ?? 'Original result']]);
    assert.equal(status, failure ? 'error' : 'idle');
    assert.equal(next.steered, false);
    assert.equal(callbackCount, 2);
    assert.equal(messages.length, 2);
    assert.ok(messages[1].includes(failure ?? 'Original result'));
    assert.deepEqual(events.filter(e => e.type === 'message.completed').map(e => e.payload.text),
      failure ? ['Separate result'] : ['Original result', 'Separate result']);
    assert.deepEqual(events.filter(e => e.type === 'turn.failed').map(e => e.payload.message), failure ? [failure] : []);
    assert.deepEqual(events.filter(e => e.type === 'turn.completed').map(e => e.payload.anchor), failure ? ['2'] : ['1', '2']);
    assert.deepEqual(events.filter(e => e.type === 'message.user').map(e => e.payload.text), [task.goal, 'Separate work']);
    assert.equal(hub.getSession(sessionId).status, 'idle');
    assert.equal(requests.filter(r => r.startsWith('start ')).length, 2);
  });
}
