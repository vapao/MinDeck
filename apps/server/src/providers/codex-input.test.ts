import { mock, test } from 'node:test';
import childProcess from 'node:child_process';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { createHub } from '../hub';
import { createPush } from '../push';
import { mindeckMcpFor } from '../mcp';
import { openStore } from '../store/db';
import { createAttachmentStore } from '../store/attachments';

// 真实捕获的 async agentMessage 形状；验证答案运行中 steer 进当前轮、空闲时新开一轮，且不重复发送。
test('async agent questions become cards and answers reach both active and idle turns exactly once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mindeck-input-'));
  writeFileSync(join(dir, 'codex'), `#!/usr/bin/env node
const { createInterface } = require('node:readline');
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
const notify = (method, params) => send({ method, params: { threadId: 'thread', ...params } });
let count = 0;
const complete = () => notify('turn/completed', { turn: { id: String(count), status: 'completed', error: null, durationMs: 0 } });
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') send({ id: m.id, result: {} });
  if (m.method === 'thread/start') send({ id: m.id, result: {
    thread: { id: 'thread' }, model: 'fake', approvalPolicy: m.params.approvalPolicy,
    approvalsReviewer: m.params.approvalsReviewer, sandbox: { type: 'workspaceWrite' }
  } });
  if (m.method === 'turn/start') {
    count++;
    send({ id: m.id, result: { turn: { id: String(count) } } });
    const text = m.params.input[0].text;
    const item = text.includes('：')
      ? { type: 'agentMessage', id: 'answer' + count, text, delivery: null, questions: null }
      : { type: 'agentMessage', id: 'call_' + count, text: '验收选择哪种颜色？\\n- 蓝色\\n- 绿色', phase: 'final_answer', memoryCitation: null, delivery: 'async', questions: [{ title: '验收选择哪种颜色？', options: ['蓝色', '绿色'] }] };
    notify('item/started', { item });
    notify('item/completed', { item });
    if (text === 'idle' || text.includes('：')) complete();
  }
  if (m.method === 'turn/steer') {
    send({ id: m.id, result: { turnId: m.params.expectedTurnId } });
    const item = { type: 'agentMessage', id: 'answer' + count, text: m.params.input[0].text, delivery: null, questions: null };
    notify('item/started', { item });
    notify('item/completed', { item });
    complete();
  }
  if (m.method === 'turn/interrupt') { send({ id: m.id, result: {} }); complete(); }
});
`, { mode: 0o755 });
  const spawn = childProcess.spawn;
  const mockedSpawn = mock.method(childProcess, 'spawn', (command: string, args: readonly string[], options: childProcess.SpawnOptions) => {
    assert.equal(command, process.execPath);
    assert.deepEqual(args, [createRequire(import.meta.url).resolve('@openai/codex/bin/codex.js'), 'app-server', '--enable', 'default_mode_request_user_input']);
    return spawn(process.execPath, [join(dir, 'codex')], options);
  });
  syncBuiltinESMExports();
  const store = openStore(':memory:');
  const hub = createHub(store, createAttachmentStore(store, join(dir, 'uploads')), (id) => mindeckMcpFor('http://127.0.0.1:0/mcp', id), createPush(store));
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 200; i++) { if (check()) return; await setTimeout(10); }
    assert.fail('Timed out waiting for fake app-server');
  };
  try {
    store.createWorkspace({ id: 'workspace', path: dir, alias: 'test', createdAt: new Date().toISOString() });
    const session = hub.createSession('codex', dir);
    const events = () => store.eventsAfter(session.id, 0);
    const answer = { kind: 'question' as const, answers: { '验收选择哪种颜色？': ['绿色'] } };
    for (const mode of ['active', 'idle']) {
      hub.sendMessage(session.id, mode, []);
      await until(() => hub.pendingRequests(session.id).length === 1 && (mode === 'active' || store.getSession(session.id)?.status === 'idle'));
      const question = hub.pendingRequests(session.id)[0];
      assert.equal(question.kind === 'question' && question.delivery, 'async');
      assert.equal(store.getSession(session.id)?.status, mode === 'active' ? 'running' : 'idle');
      const turns = events().filter((e) => e.type === 'turn.started').length;
      hub.resolvePending(question.id, answer);
      assert.throws(() => hub.resolvePending(question.id, answer), /Already handled/);
      assert.equal(events().filter((e) => e.type === 'turn.started').length, turns + (mode === 'idle' ? 1 : 0));
      await until(() => store.getSession(session.id)?.status === 'idle');
      assert.equal(store.getPending(question.id)?.status, 'resolved');
    }
    const messages = events().filter((e) => e.type === 'message.completed');
    assert.deepEqual(messages.map((e) => e.payload.text), ['验收选择哪种颜色？：绿色', '验收选择哪种颜色？：绿色']);
    assert.ok(!events().some((e) => e.type === 'session.status' && e.payload.status === 'waiting_user'));
    hub.sendMessage(session.id, 'interrupt', []);
    await until(() => hub.pendingRequests(session.id).length === 1);
    const question = hub.pendingRequests(session.id)[0];
    await hub.interrupt(session.id);
    assert.equal(store.getPending(question.id)?.status, 'expired');
    assert.throws(() => hub.resolvePending(question.id, answer), /Already handled/);
  } finally {
    hub.close();
    mockedSpawn.mock.restore();
    syncBuiltinESMExports();
    rmSync(dir, { recursive: true, force: true });
  }
});
