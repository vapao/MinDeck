import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { CoordinateConfig } from '@mindeck/shared';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from '../store/db';
import { createAttachmentStore } from '../store/attachments';
import { createHub } from '../hub';
import { createPush } from '../push';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServices } from '../services';
import { createScheduler } from '../schedules';
import { createMcpServer, mindeckMcpFor } from '../mcp';
import type { OutgoingMessage, StartOptions } from '../providers/types';
import { reviewContext, reviewResponseInstructions } from '../review';
import { uploadStream } from './upload-stream';

// 旧版设置仍可读写，旧客户端省略 reviewer 时保留原值。
test('review provider persists and omitted settings preserve the saved choice', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mindeck-review-settings-'));
  const path = join(dir, 'hub.db');
  try {
    for (let pass = 0; pass < 2; pass++) {
      const store = openStore(path);
      const hub = createHub(store, createAttachmentStore(store, join(dir, 'uploads')), (id) => mindeckMcpFor('http://127.0.0.1:0/mcp', id), createPush(store));
      try {
        if (pass === 0) {
          const { reviewer: _reviewer, ...legacy } = hub.settings();
          // 模拟升级前保存的设置 JSON。
          store.setState('defaults', { ...legacy, room: { defaultLead: 'claude' }, sessionInstructions: 'Build carefully', roomInstructions: 'Discuss first' });
          assert.deepEqual(hub.settings().room, { defaultLead: 'claude', worker: { provider: 'codex' } });
          assert.equal(hub.settings().reviewer.provider, 'codex');
          hub.updateSettings({ ...hub.settings(), reviewer: { provider: 'deepseek', model: 'deepseek-v4-pro', effort: 'ignored' } });
        } else {
          assert.deepEqual(hub.settings().reviewer, { provider: 'deepseek', model: 'deepseek-v4-pro', autoReview: true });
          assert.equal(hub.settings().sessionInstructions, 'Build carefully');
          assert.equal(hub.settings().roomInstructions, 'Discuss first');
          const { reviewer: _reviewer, ...otherSettings } = hub.settings();
          hub.updateSettings(otherSettings);
          assert.equal(hub.settings().reviewer.provider, 'deepseek');
        }
      } finally {
        hub.close();
        store.close();
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// 提问结束一轮不能提前消费工作流回调；回答后仍应回传，失败/中断不能被待答问题吞掉。
test('workflow handoff waits for answers but still reports failure and interruption', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mindeck-workflow-'));
  const store = openStore(':memory:');
  const deliveries: string[] = [];
  const delivery = new Error('Provider startup intercepted');
  const hub = createHub(store, createAttachmentStore(store, join(dir, 'uploads')), (id) => {
    deliveries.push(id);
    throw delivery;
  }, createPush(store));
  try {
    store.createWorkspace({ id: 'workspace', path: dir, alias: 'test', createdAt: new Date().toISOString() });
    for (const outcome of ['answered', 'failed', 'interrupted', 'ordinary-notify'] as const) {
      const parent = hub.createSession('codex', dir);
      const child = hub.createSession('codex', dir, { parentId: parent.id });
      hub.notifyWhenDone(child.id, parent.id, outcome === 'ordinary-notify' ? undefined : reviewResponseInstructions);
      const question = hub.fileQuestion(child.id, { question: 'Which behavior should be preserved?', options: [], multiSelect: false });
      const flush = () => hub.withIdleRepository(dir, async () => {});
      const before = deliveries.length;
      if (outcome !== 'ordinary-notify') {
        await flush();
        await flush();
        assert.equal(deliveries.length, before, 'A pending question is not a finished workflow');
      }
      if (outcome === 'answered') {
        // 模拟答案落库和子会话续跑完成；不启动真实模型。
        store.resolvePending(question.id, { kind: 'question', answers: {}, response: 'Preserve current behavior' }, 'resolved');
        store.appendEvent(child.id, { type: 'message.completed', payload: { messageId: 'final', text: 'Final recommendation' } });
      } else if (outcome === 'failed') {
        store.setSessionStatus(child.id, 'error');
      } else if (outcome === 'interrupted') {
        store.appendEvent(child.id, { type: 'turn.completed', payload: { reason: 'interrupted', durationMs: 0, costUsd: 0 } });
      }
      // 在模型启动边界截住回传，验证目标而不消耗额度。
      await assert.rejects(flush(), (error) => error === delivery);
      assert.deepEqual(deliveries.slice(before), [parent.id]);
      await flush();
      assert.equal(deliveries.length, before + 1, 'Handoff is consumed only once');
    }
  } finally {
    hub.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'mindeck-workflow-dispatch-'));
  const store = openStore(':memory:');
  const files = createAttachmentStore(store, join(root, 'uploads'));
  const sent: { message: OutgoingMessage; options: StartOptions }[] = [];
  const start = (options: StartOptions) => ({
    send(message: OutgoingMessage) { sent.push({ message, options }); },
    close() {}, async interrupt() {},
  });
  const create = () => createHub(store, files, (id) => mindeckMcpFor('http://localhost:0/mcp', id), createPush(store), { claude: start, codex: start, deepseek: start, gemini: start, 'agy-claude': start });
  let hub = create();
  const restart = () => { hub.close(); hub = create(); hub.deliverRecoveredCallbacks(); return hub; };
  store.createWorkspace({ id: 'w', path: root, alias: 'test', createdAt: new Date().toISOString() });
  t.after(async () => {
    await new Promise<void>((resolve) => setImmediate(resolve));
    hub.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { store, hub, files, root, sent, restart };
}

test('inline workflows inject instructions only into provider input and retain attachments and source on replay', async (t) => {
  const { hub, store, files, root, sent } = fixture(t);
  const session = hub.createSession('claude', root);
  const workflow = { kind: 'clarify' } as const;
  assert.throws(() => hub.sendUserMessage(session.id, { text: '', workflow }), /idea or attachment/);
  const image = await files.saveStream(session.id, 'idea.png', 'image/png', uploadStream('image'));
  const text = 'Could the inbox be easier to use?';
  hub.sendUserMessage(session.id, { text, attachmentIds: [image.id], workflow });
  assert.deepEqual(store.eventsAfter(session.id, 0)[0].payload, { text, attachments: [image], source: { kind: 'user' }, workflow });
  assert.match(sent[0].message.text, /ask_user/);
  assert.ok(sent[0].message.text.includes(text));
  assert.doesNotMatch(sent[0].message.text, /代码审查|异常处理|锁|测试/);
  assert.deepEqual(sent[0].message.images, [{ path: files.pathOf(image), mimeType: 'image/png' }]);
  assert.throws(() => hub.sendUserMessage(session.id, { text, workflow }), /idle/);
  store.setSessionStatus(session.id, 'idle');
  assert.equal(hub.startReview(session.id, { kind: 'clarify' }).id, session.id);
  store.setSessionStatus(session.id, 'idle');
  assert.throws(() => hub.sendUserMessage(session.id, { text, workflow: { kind: 'simplify' } }), /separate session/);
  const fresh = hub.createSession('codex', root);
  assert.equal(hub.startReview(fresh.id, { kind: 'simplify' }).id, fresh.id);
  assert.deepEqual(store.eventsAfter(fresh.id, 0)[0].payload, { text: 'Survey the project and propose simplifications.', attachments: [], source: { kind: 'user' }, workflow: { kind: 'simplify' } });
  assert.match(sent.at(-1)!.message.text, /只读梳理整个项目/);
  assert.equal(store.listSessions().length, 2);
});

test('coordinate rejects invalid configuration and requires a goal in an empty conversation before granting spawn', async (t) => {
  const { hub, store, files, root, sent } = fixture(t);
  const { id } = hub.createSession('codex', root);
  const start = (config: unknown, text = 'Organize the rollout', attachmentIds?: string[]) =>
    hub.sendUserMessage(id, { text, attachmentIds, workflow: { kind: 'coordinate', config: config as CoordinateConfig } });
  for (const config of [null, {}, { stopAt: 'unknown' }, { stopAt: 'plan', gitPolicy: 'keep' },
    { stopAt: 'execute', gitPolicy: 'push' }, { stopAt: 'plan', roles: [] }, { stopAt: 'execute', roles: 'review' },
    { stopAt: 'plan', roles: ['other'] }, { stopAt: 'execute', constraints: 42 }, { stopAt: 'plan', constraints: 'x'.repeat(2001) }]) {
    assert.throws(() => start(config), { statusCode: 400 });
  }
  const plan = { stopAt: 'plan' };
  const attachment = await files.saveStream(id, 'goal.txt', 'text/plain', uploadStream('goal'));
  assert.throws(() => start(plan, ' ', [attachment.id]), /goal/);
  assert.throws(() => start(plan, 'Investigate', ['missing']), { statusCode: 400 });
  await hub.withIdleRepository(root, async () => { assert.throws(() => start(plan), { statusCode: 409 }); });
  for (const status of ['waiting_user', 'running'] as const) {
    store.setSessionStatus(id, status);
    assert.throws(() => start(plan), /idle/);
  }
  assert.equal(hub.canSpawn(id), false);
  assert.equal(store.lastSeq(id), 0);
  assert.equal(sent.length, 0);
  store.setDeepseekApiKey('test');
  const noKey = hub.createSession('deepseek', root);
  store.setDeepseekApiKey('');
  assert.throws(() => hub.sendUserMessage(noKey.id, { text: 'Investigate', workflow: { kind: 'coordinate', config: { stopAt: 'plan' } } }), /DeepSeek API key/i);
  assert.equal(hub.canSpawn(noKey.id), false);
});

test('coordinate grants only the coordinator, normalizes metadata and keeps instructions out of replay', (t) => {
  const { hub, store, root, sent } = fixture(t);
  const { id } = hub.createSession('claude', root);
  const text = 'Coordinate the release checks';
  const constraints = 'Release simulator when done';
  hub.sendUserMessage(id, { text, workflow: { kind: 'coordinate', config: { stopAt: 'execute', roles: ['verify', 'ui', 'verify'], constraints } } });
  const userMessage = (goal: string, config: CoordinateConfig) => ({
    text: goal, source: { kind: 'user' }, attachments: [], workflow: { kind: 'coordinate', config },
  });
  assert.deepEqual(store.eventsAfter(id, 0)[0].payload, userMessage(text, { stopAt: 'execute', gitPolicy: 'keep', roles: ['verify', 'ui'], constraints }));
  for (const fragment of [text, constraints, 'verify、ui', 'create_session', 'send_message', 'ask_user', '不提交']) assert.ok(sent[0].message.text.includes(fragment), fragment);
  assert.equal(hub.canSpawn(id), true);
  assert.equal(hub.canSpawn(hub.createSession('codex', root, { parentId: id }).id), false);

  const workflow = { kind: 'coordinate', config: { stopAt: 'plan' } } as const;
  store.setSessionStatus(id, 'error');
  sent[0].options.onEvent({ type: 'background.changed', count: 1 });
  hub.setSpawnGranted(id, false);
  assert.throws(() => hub.sendUserMessage(id, { text: '', workflow }), /idle/);
  assert.equal(hub.canSpawn(id), false);
  sent[0].options.onEvent({ type: 'background.changed', count: 0 });
  hub.sendUserMessage(id, { text: '', workflow });
  const current = 'Coordinate the task from this conversation.';
  assert.deepEqual(store.eventsAfter(id, 0).filter((e) => e.type === 'message.user').at(-1)?.payload, userMessage(current, workflow.config));
  assert.match(sent[1].message.text, /不改产品代码/);
  assert.ok(sent[1].message.text.includes(current));
  assert.equal(hub.canSpawn(id), true);
  store.setSessionStatus(id, 'idle');
  hub.sendUserMessage(id, { text, workflow: { kind: 'coordinate', config: { stopAt: 'execute', gitPolicy: 'local_commits' } } });
  assert.match(sent[2].message.text, /本地提交/);
  assert.match(sent[2].message.text, /不得 push/);
  assert.equal(hub.canSpawn(id), true);
});

test('separate workflows use the requested or configured reviewer and deliver only requested callbacks', async (t) => {
  const { hub, store, files, root, sent } = fixture(t);
  store.setDeepseekApiKey('test');
  hub.updateSettings({ ...hub.settings(), reviewer: { provider: 'claude', model: 'claude-sonnet-5-5', effort: 'high' } });
  for (const [parentProvider, kind, options, expectedProvider, callback] of [
    ['claude', 'plan', {}, 'claude', true],
    ['codex', 'code', { autoNotify: false }, 'claude', false],
    ['codex', 'code', { provider: 'codex' }, 'codex', true],
    ['gemini', 'simplify', {}, 'claude', false],
    ['deepseek', 'simplify', { provider: 'deepseek', includeContext: false, autoNotify: true }, 'deepseek', true],
  ] as const) {
    const parent = hub.createSession(parentProvider, root);
    store.setSessionTitle(parent.id, 'Architecture discussion');
    const file = await files.saveStream(parent.id, 'scope.txt', 'text/plain', uploadStream('scope'));
    store.appendEvent(parent.id, { type: 'message.user', payload: { text: 'Parent scope', source: { kind: 'user' }, attachments: [file] } });
    store.appendEvent(parent.id, { type: 'message.completed', payload: { messageId: 'idea', text: 'Assistant proposal' } });
    store.setSessionStatus(parent.id, 'error');
    const child = hub.startReview(parent.id, { kind, focus: 'Focus text', ...options });
    assert.equal(child.parentId, parent.id);
    assert.equal(child.provider, expectedProvider);
    assert.equal(child.model, expectedProvider === 'claude' ? 'claude-sonnet-5-5' : hub.resolveSessionConfig(expectedProvider, {}).model);
    assert.equal(child.effort, expectedProvider === 'claude' ? 'high' : hub.resolveSessionConfig(expectedProvider, {}).effort);
    assert.deepEqual(store.eventsAfter(parent.id, 0).at(-1)?.payload, { childSessionId: child.id, kind, provider: expectedProvider, autoNotify: callback });
    const { options: { onEvent }, message } = sent.at(-1)!;
    assert.match(message.text, /只读/);
    assert.match(message.text, /Focus text/);
    assert.match(message.text, { plan: /反例/, code: /git status/, simplify: /整个项目/ }[kind]);
    if ('includeContext' in options && !options.includeContext) {
      assert.doesNotMatch(message.text, /Parent scope|Assistant proposal|scope\.txt/);
    } else {
      assert.match(message.text, /"seq":1,"role":"user","source":\{"kind":"user"\}/);
      assert.ok(message.text.includes(files.pathOf(file)));
      assert.match(message.text, /"seq":2,"role":"assistant".*Assistant proposal/);
      assert.doesNotMatch(message.text, /get_session/);
    }
    const before = sent.length;
    onEvent({ type: 'message.completed', payload: { messageId: 'result', text: 'Review result' } });
    onEvent({ type: 'turn.completed', payload: { reason: 'completed', durationMs: 0, costUsd: 0 } });
    const completed = store.eventsAfter(parent.id, 0).filter((e) => e.type === 'workflow.completed');
    assert.deepEqual(completed.map((e) => e.payload), [{ childSessionId: child.id, outcome: 'completed', fallbackReply: 'Review result' }]);
    assert.equal(sent.length - before, Number(callback));
    if (callback) {
      assert.ok(sent.at(-1)!.message.text.includes(reviewResponseInstructions));
      assert.ok(sent.at(-1)!.message.text.includes(child.id));
      store.setSessionStatus(parent.id, 'idle');
    }
  }
});

test('context respects the launch cutoff, exact budget and the exclusive cursor for an oversized message', (t) => {
  const { hub, store, files, root } = fixture(t);
  const { id } = hub.createSession('codex', root);
  const append = (text: string) => store.appendEvent(id, { type: 'message.completed', payload: { text, messageId: 'm' } });
  const context = (seq: number) => reviewContext(id, seq, store.conversationBefore(id, seq), files.pathOf);
  const header = '{"seq":1,"role":"assistant"} ';
  append('x'.repeat(20_000 - header.length));
  append('latest');
  assert.doesNotMatch(context(1), /get_session|latest/);
  assert.ok(context(1).endsWith(header + 'x'.repeat(20_000 - header.length)));
  assert.match(context(2), /首条内联 seq=1.*beforeSeq=2/);
  assert.ok(context(2).endsWith('xxx\n{"seq":2,"role":"assistant"} latest'));
  append('prefix' + 'y'.repeat(24_000) + 'suffix');
  assert.match(context(3), /首条内联 seq=3.*beforeSeq=4/);
  const excerpt = context(3).split('\n').at(-1)!;
  assert.equal(excerpt.length, 20_000);
  assert.match(excerpt, /"seq":3,"role":"assistant".*suffix$/);
  assert.doesNotMatch(excerpt, /prefix/);
});

test('workflow options distinguish inline, plan and project review, including workspace activity', async (t) => {
  const { hub, store, root, sent } = fixture(t);
  const parent = hub.createSession('codex', root);
  assert.throws(() => hub.startReview(parent.id, { kind: 'clarify', provider: 'claude' }), /separate sessions/);
  assert.throws(() => hub.startReview(parent.id, { kind: 'simplify', autoNotify: true }), /separate sessions/);
  assert.throws(() => hub.startReview(parent.id, { kind: 'plan' }), /conversation/);
  hub.sendMessage(parent.id, 'plan', []);
  sent.at(-1)!.options.onEvent({ type: 'turn.completed', payload: { reason: 'completed', durationMs: 1, costUsd: 0 } });
  await hub.withIdleRepository(root, async () => {
    const before = hub.lastSeq(parent.id);
    assert.throws(() => hub.startReview(parent.id, { kind: 'plan' }), { statusCode: 409 });
    assert.equal(hub.lastSeq(parent.id), before);
    assert.equal(store.listSessions().length, 1);
  });
  assert.throws(() => hub.startReview(parent.id, { kind: 'code', includeContext: false }), /optional conversation/);
  const child = hub.startReview(parent.id, { kind: 'code', autoNotify: false });
  assert.equal(child.parentId, parent.id);
  assert.throws(() => hub.startReview(parent.id, { kind: 'simplify' }), /workspace tasks/);
  store.setSessionStatus(child.id, 'idle');
  sent.at(-1)!.options.onEvent({ type: 'background.changed', count: 1 });
  assert.throws(() => hub.startReview(child.id, { kind: 'clarify' }), /idle/);
  assert.throws(() => hub.startReview(parent.id, { kind: 'code' }), /workspace tasks/);
  assert.equal(store.listSessions().length, 2);
});

test('only an active workflow can submit validated results and the latest submission wins', async (t) => {
  const { store, hub, root, sent } = fixture(t);
  const parent = hub.createSession('codex', root);
  const child = hub.startReview(parent.id, { kind: 'code' });
  const name = 'submit_review_result';
  const connect = async (id: string) => {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const server = createMcpServer(hub, store, createServices(store, root), createScheduler(store, hub), id, new AbortController().signal);
    await server.connect(serverSide);
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(clientSide);
    t.after(() => client.close());
    return client;
  };
  const ordinary = await connect(parent.id);
  const reviewer = await connect(child.id);
  assert.ok(!(await ordinary.listTools()).tools.some((tool) => tool.name === name));
  assert.ok((await reviewer.listTools()).tools.some((tool) => tool.name === name));
  assert.ok(sent[0].options.mindeckMcp.autoApprove.includes(name));
  const result = { summary: 'Keep the existing path', items: [{ id: 'a', title: 'Duplicated path', severity: 'high', details: 'long evidence', selected: false }] };
  const call = (args: Record<string, unknown>) => reviewer.callTool({ name, arguments: args });
  for (const args of [{ ...result, summary: ' ' }, { ...result, summary: 'x'.repeat(501) }, { ...result, items: Array(31).fill(result.items[0]) },
    { ...result, items: [{ ...result.items[0], severity: 'invalid' }] }, { ...result, items: [{ title: 'Missing fields' }] }]) {
    assert.equal((await call(args)).isError, true);
  }
  assert.equal((await call({ summary: 'Superseded', items: [] })).isError, undefined);
  assert.equal((await call(result)).isError, undefined);
  sent[0].options.onEvent({ type: 'message.completed', payload: { messageId: 'm', text: 'Closing reply' } });
  sent[0].options.onEvent({ type: 'turn.completed', payload: { reason: 'completed', durationMs: 0, costUsd: 0 } });
  const completed = store.eventsAfter(parent.id, 0).filter((e) => e.type === 'workflow.completed');
  assert.deepEqual(completed.map((e) => e.payload), [{ childSessionId: child.id, outcome: 'completed', ...result }]);
  assert.match(sent[1].message.text, /Keep the existing path/);
  assert.match(sent[1].message.text, /Duplicated path/);
  assert.doesNotMatch(sent[1].message.text, /Closing reply|Superseded|long evidence/);
  assert.equal((await call(result)).isError, true, 'A cached tool cannot change a completed card');
  const history = await ordinary.callTool({ name: 'get_session', arguments: { id: parent.id } });
  const { entries } = JSON.parse((history.content as { text: string }[])[0].text);
  assert.deepEqual(entries.map((entry: { text: string }) => entry.text), [sent[1].message.text]);
});

test('a filed question survives a Hub restart and resumes the original workflow exactly once', (t) => {
  const { hub, root, store, sent, restart } = fixture(t);
  const parent = hub.createSession('codex', root);
  const child = hub.startReview(parent.id, { kind: 'code' });
  const q = hub.fileQuestion(child.id, { question: 'Which scope?', options: ['UI'], multiSelect: false });
  const end = { type: 'turn.completed', payload: { reason: 'completed', durationMs: 0, costUsd: 0 } } as const;
  const first = { summary: 'Initial finding', items: [] };
  hub.submitReviewResult(child.id, first);
  sent[0].options.onEvent(end);
  assert.equal(store.eventsAfter(parent.id, 0).length, 1);
  const resumed = restart();
  assert.ok(resumed.isWorkflowSession(child.id));
  assert.deepEqual(resumed.inbox(false).requests.map((r) => r.id), [q.id]);
  resumed.resolvePending(q.id, { kind: 'question', answers: { 'Which scope?': ['UI'] } });
  assert.match(sent[1].message.text, /UI/);
  assert.equal(resumed.inbox(false).requests.length, 0);
  sent[1].options.onEvent(end);
  assert.deepEqual(store.eventsAfter(parent.id, 0).find((e) => e.type === 'workflow.completed')?.payload,
    { childSessionId: child.id, outcome: 'completed', ...first });
  assert.match(sent[2].message.text, /Initial finding/);
  assert.ok(!restart().isWorkflowSession(child.id));
  assert.equal(sent.length, 3);
});

test('failure and interruption finish the card even with outstanding questions', (t) => {
  const { hub, store, root, sent } = fixture(t);
  for (const outcome of ['failed', 'interrupted'] as const) {
    const parent = hub.createSession('claude', root);
    const child = hub.startReview(parent.id, { kind: 'code', autoNotify: false });
    hub.fileQuestion(child.id, { question: 'Scope?', options: [], multiSelect: false });
    sent.at(-1)!.options.onEvent(outcome === 'failed' ? { type: 'turn.failed', payload: { message: 'Failed' } }
      : { type: 'turn.completed', payload: { reason: 'interrupted', durationMs: 0, costUsd: 0 } });
    assert.deepEqual(store.eventsAfter(parent.id, 0).at(-1)?.payload, { childSessionId: child.id, outcome });
    assert.equal(hub.getSession(parent.id).status, 'idle');
  }
});

test('workflow cards alone leave the parent eligible to change provider and ineligible to compact', (t) => {
  const { hub, root, sent } = fixture(t);
  const parent = hub.createSession('claude', root);
  hub.startReview(parent.id, { kind: 'code', autoNotify: false });
  sent[0].options.onEvent({ type: 'turn.completed', payload: { reason: 'completed', durationMs: 0, costUsd: 0 } });
  assert.equal(hub.setProvider(parent.id, 'codex').provider, 'codex');
  assert.throws(() => hub.sendUserMessage(parent.id, { text: '/compact' }), /Nothing to compact/);
});

test('recovery closes interrupted workflows and preserves the autoNotify choice', (t) => {
  const { hub, root, store, sent, restart } = fixture(t);
  const parent = hub.createSession('claude', root);
  store.appendEvent(parent.id, { type: 'message.user', payload: { text: 'Plan', attachments: [] } });
  const silent = hub.startReview(parent.id, { kind: 'plan', autoNotify: false });
  const notify = hub.startReview(parent.id, { kind: 'plan' });
  store.appendEvent(parent.id, { type: 'workflow.started', payload: { childSessionId: 'missing', kind: 'plan', provider: 'claude', autoNotify: true } });
  const recovered = restart();
  const outcomes = store.eventsAfter(parent.id, 0).filter((e) => e.type === 'workflow.completed');
  assert.deepEqual(outcomes.map((e) => e.payload.childSessionId).sort(), [silent.id, notify.id, 'missing'].sort());
  assert.ok(outcomes.every((e) => e.payload.outcome === 'interrupted'));
  assert.equal(sent.length, 3);
  assert.ok(sent[2].message.text.includes(notify.id));
  assert.ok(!recovered.isWorkflowSession(silent.id));
  assert.ok(!recovered.isWorkflowSession(notify.id));
});
