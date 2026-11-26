import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openStore } from '../store/db';
import { createAttachmentStore } from '../store/attachments';
import { createHub } from '../hub';
import { createPush } from '../push';
import { createServices } from '../services';
import { createScheduler } from '../schedules';
import { mindeckMcpFor, createMcpServer } from '../mcp';
import type { MessageSource } from '@mindeck/shared';
import { uploadStream } from './upload-stream';

// Agent 补读历史时不能把其他会话的消息当成用户授权；来源使用发送时快照，旧记录不补猜。
test('get_session preserves message origins and leaves legacy origins unknown', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mindeck-message-source-'));
  const store = openStore(':memory:');
  const hub = createHub(store, createAttachmentStore(store, join(dir, 'uploads')), (id) => mindeckMcpFor('http://127.0.0.1:0/mcp', id), createPush(store));
  const client = new Client({ name: 'test', version: '0' });
  try {
    store.createWorkspace({ id: 'workspace', path: dir, alias: 'test', createdAt: new Date().toISOString() });
    const parent = hub.createSession('codex', dir);
    const sender = hub.createSession('claude', dir);
    const sources: Array<MessageSource | undefined> = [
      { kind: 'user' }, { kind: 'system' },
      { kind: 'session', sessionId: sender.id, title: 'Original title', provider: 'claude' }, undefined,
    ];
    for (const source of sources) store.appendEvent(parent.id, { type: 'message.user', payload: { text: 'Same body', attachments: [], ...(source ? { source } : {}) } });
    store.setSessionTitle(sender.id, 'Renamed');
    hub.deleteSession(sender.id);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createMcpServer(hub, store, createServices(store, join(dir, 'logs')), createScheduler(store, hub), parent.id, new AbortController().signal).connect(serverSide);
    await client.connect(clientSide);
    const result = await client.callTool({ name: 'get_session', arguments: { id: parent.id } });
    assert.equal(result.isError, undefined);
    const { entries } = JSON.parse((result.content as Array<{ text: string }>)[0].text);
    assert.deepEqual(entries.map((e: { source?: MessageSource }) => e.source), sources);
    assert.equal(Object.hasOwn(entries[3], 'source'), false);
  } finally {
    await client.close();
    hub.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// 派生授权允许长时间接收结果；未授权仍限 5 次，授权撤销后不能继续绕过限制。
test('callback limit follows spawn permission and user input resets the count', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mindeck-callback-limit-'));
  const store = openStore(':memory:');
  const deliveries: string[] = [];
  const delivery = new Error('Provider startup intercepted');
  const hub = createHub(store, createAttachmentStore(store, join(dir, 'uploads')), (id) => {
    deliveries.push(id);
    throw delivery;
  }, createPush(store));
  try {
    store.createWorkspace({ id: 'workspace', path: dir, alias: 'test', createdAt: new Date().toISOString() });
    const parent = hub.createSession('codex', dir);
    const child = hub.createSession('codex', dir, { parentId: parent.id });
    const flush = () => hub.withIdleRepository(dir, async () => {});
    const callback = () => { hub.notifyWhenDone(child.id, parent.id); return flush(); };
    for (let i = 0; i < 5; i++) await assert.rejects(callback(), (e) => e === delivery);
    await callback();
    assert.equal(deliveries.length, 5);
    assert.equal(store.eventsAfter(parent.id, 0).filter((e) => e.type === 'error').length, 1);
    hub.setSpawnGranted(parent.id, true);
    for (let i = 0; i < 35; i++) await assert.rejects(callback(), (e) => e === delivery);
    assert.equal(deliveries.length, 40);
    assert.equal(store.eventsAfter(parent.id, 0).filter((e) => e.type === 'error').length, 1);
    await flush();
    assert.equal(deliveries.length, 40, 'Consumed callbacks are not delivered twice');
    hub.setSpawnGranted(parent.id, false);
    await callback();
    assert.equal(deliveries.length, 40);
    assert.equal(store.eventsAfter(parent.id, 0).filter((e) => e.type === 'error').length, 2);
    assert.throws(() => hub.sendMessage(parent.id, 'Continue', []), (e) => e === delivery);
    await assert.rejects(callback(), (e) => e === delivery);
    assert.equal(deliveries.length, 42);
  } finally {
    hub.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// 审核必须能追溯早期确认，且开始之后的新消息不能混入已选定的背景范围。
test('get_session pages backwards without gaps or messages after the review cutoff', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mindeck-review-context-'));
  const store = openStore(':memory:');
  const attachments = createAttachmentStore(store, join(dir, 'uploads'));
  const hub = createHub(store, attachments, (id) => mindeckMcpFor('http://127.0.0.1:0/mcp', id), createPush(store));
  const services = createServices(store, join(dir, 'logs'));
  const client = new Client({ name: 'test', version: '0' });
  try {
    store.createWorkspace({ id: 'workspace', path: dir, alias: 'test', createdAt: new Date().toISOString() });
    const source = hub.createSession('codex', dir);
    const reviewer = hub.createSession('codex', dir);
    const attachment = await attachments.saveStream(source.id, 'decision.png', 'image/png', uploadStream('image'));
    const expected = [];
    for (let i = 0; i < 95; i++) {
      expected.push(store.appendEvent(source.id, i % 2 === 0
        ? { type: 'message.user', payload: { text: `requirement ${i}`, attachments: i === 0 ? [attachment] : [] } }
        : { type: 'message.completed', payload: { messageId: String(i), text: `proposal ${i}` } }).seq);
      store.appendEvent(source.id, { type: 'session.status', payload: { status: 'idle' } });
    }
    const cutoff = store.lastSeq(source.id);
    store.appendEvent(source.id, { type: 'message.user', payload: { text: 'Later requirement', attachments: [] } });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createMcpServer(hub, store, services, createScheduler(store, hub), reviewer.id, new AbortController().signal).connect(serverSide);
    await client.connect(clientSide);
    let beforeSeq = cutoff + 1;
    const received: Array<{ seq: number; text: string; attachments?: Array<{ path: string }> }> = [];
    for (let i = 0; i < 4; i++) {
      const result = await client.callTool({ name: 'get_session', arguments: { id: source.id, beforeSeq } });
      assert.equal(result.isError, undefined);
      const page = JSON.parse((result.content as Array<{ text: string }>)[0].text);
      received.unshift(...page.entries);
      if (!page.truncated) break;
      assert.ok(page.firstSeq < beforeSeq);
      beforeSeq = page.firstSeq;
    }
    assert.deepEqual(received.map((e) => e.seq), expected);
    assert.equal(received.some((e) => e.text === 'Later requirement'), false);
    assert.equal(received[0].attachments?.[0]?.path, attachments.pathOf(attachment));
  } finally {
    await client.close();
    hub.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// 规则（2026-09-23 与开发者确认）：Agent 经 MCP 派生会话必须由用户在调用方会话的审批卡上批准；拒绝或审批作废都不能建出会话。
test('create_session needs approval and leaves no empty session', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mindeck-mcp-'));
  const store = openStore(':memory:');
  const hub = createHub(store, createAttachmentStore(store, join(dir, 'uploads')), (id) => mindeckMcpFor('http://127.0.0.1:0/mcp', id), createPush(store));
  const services = createServices(store, join(dir, 'logs'));
  try {
    store.createWorkspace({ id: 'workspace', path: dir, alias: 'test', createdAt: new Date().toISOString() });
    const caller = hub.createSession('claude', dir);
    const until = async (check: () => boolean) => {
      for (let i = 0; i < 200; i++) { if (check()) return; await setTimeout(10); }
      assert.fail('Timed out waiting for the approval card');
    };

    for (const outcome of ['deny', 'abort', 'already-aborted', 'deepseek-without-key'] as const) {
      const controller = new AbortController();
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      await createMcpServer(hub, store, services, createScheduler(store, hub), caller.id, controller.signal).connect(serverSide);
      const client = new Client({ name: 'test', version: '0' });
      await client.connect(clientSide);

      if (outcome === 'already-aborted') controller.abort();
      const call = client.callTool({ name: 'create_session', arguments: { provider: outcome === 'deepseek-without-key' ? 'deepseek' : 'codex', prompt: 'do something' } });
      // already-aborted / deepseek-without-key 在弹卡前就失败，不该让用户批一张注定失败的卡
      if (outcome === 'deny' || outcome === 'abort') {
        await until(() => hub.pendingRequests(caller.id).length === 1);
        assert.equal(hub.listSessions().length, 1, 'no session before approval');
        const request = hub.pendingRequests(caller.id)[0];
        if (outcome === 'abort') controller.abort();
        else hub.resolvePending(request.id, { kind: 'approval', decision: 'deny' });
      }

      const result = await call;
      assert.equal(result.isError, true);
      assert.equal(hub.listSessions().length, 1, `no session after ${outcome}`);
      assert.equal(hub.pendingRequests(caller.id).length, 0, `no pending approval after ${outcome}`);
      await client.close();
    }
  } finally {
    hub.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('scheduled runs can delegate only when granted and children need their own grant', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mindeck-scheduled-spawn-'));
  const store = openStore(':memory:');
  const hub = createHub(store, createAttachmentStore(store, join(dir, 'uploads')), (id) => mindeckMcpFor('http://127.0.0.1:0/mcp', id), createPush(store));
  const client = new Client({ name: 'test', version: '0' });
  let now = new Date(2026, 10, 2, 7);
  const scheduler = createScheduler(store, hub, () => now);
  try {
    store.createWorkspace({ id: 'w', path: dir, alias: 'test', createdAt: now.toISOString() });
    const grantsAtDispatch = new Map<string, boolean>();
    t.mock.method(hub, 'sendMessage', (id: string) => grantsAtDispatch.set(id, hub.canSpawn(id)));
    const config = { name: 'Daily ops', provider: 'codex', workspaceId: 'w', model: '', effort: '', permissionMode: 'bypass', prompt: 'Delegate', kind: 'daily', time: '08:00', enabled: true } as const;
    const { id } = scheduler.create(config);
    assert.equal(grantsAtDispatch.get(scheduler.runNow(id)), false);
    scheduler.update(id, { ...config, allowChildSessions: true });
    scheduler.update(id, { ...config, name: 'Renamed' });
    now = new Date(2026, 10, 2, 8);
    scheduler.tick();
    const parent = store.getSchedule(id)!.lastSessionId!;
    assert.equal(grantsAtDispatch.get(parent), true);

    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createMcpServer(hub, store, createServices(store, join(dir, 'logs')), scheduler, parent, new AbortController().signal).connect(serverSide);
    await client.connect(clientSide);
    for (const prompt of ['Inspect services', 'Find leads', 'Check forums']) {
      const result = await client.callTool({ name: 'create_session', arguments: { provider: 'claude', prompt } });
      assert.equal(result.isError, undefined);
      const { sessionId } = JSON.parse((result.content as Array<{ text: string }>)[0].text);
      assert.equal(hub.getSession(sessionId).parentId, parent);
      assert.equal(grantsAtDispatch.get(sessionId), false);
      assert.equal(hub.getSession(sessionId).permissionMode, hub.settings().claude.permissionMode);
    }

    assert.equal(grantsAtDispatch.get(scheduler.runNow(id)), true);
    scheduler.update(id, { ...config, allowChildSessions: false });
    assert.equal(grantsAtDispatch.get(scheduler.runNow(id)), false);
    assert.equal(hub.canSpawn(parent), true);
  } finally {
    await client.close();
    hub.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// 规则：move_session 不能让隶属关系成环（挂到自己或后代下），否则侧栏展开和连子树删除会死循环。
test('move_session rejects cycles', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mindeck-mcp-'));
  const store = openStore(':memory:');
  const hub = createHub(store, createAttachmentStore(store, join(dir, 'uploads')), (id) => mindeckMcpFor('http://127.0.0.1:0/mcp', id), createPush(store));
  try {
    store.createWorkspace({ id: 'workspace', path: dir, alias: 'test', createdAt: new Date().toISOString() });
    const a = hub.createSession('claude', dir);
    const child = hub.createSession('claude', dir, { parentId: a.id });
    const grandchild = hub.createSession('claude', dir, { parentId: child.id });
    for (const [id, parent] of [[a.id, a.id], [a.id, child.id], [a.id, grandchild.id], [child.id, grandchild.id]]) {
      assert.throws(() => hub.moveSession(id, parent), /under itself/);
    }
    assert.deepEqual(hub.listSessions().map((s) => [s.id, s.parentId]).sort(), [[a.id, null], [child.id, a.id], [grandchild.id, child.id]].sort());

    const b = hub.createSession('claude', dir);
    hub.moveSession(grandchild.id, b.id);
    hub.moveSession(child.id, null);
    assert.equal(hub.getSession(grandchild.id).parentId, b.id);
    assert.equal(hub.getSession(child.id).parentId, null);
  } finally {
    hub.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
