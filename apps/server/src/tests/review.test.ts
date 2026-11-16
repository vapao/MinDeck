import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from '../store/db';
import { createAttachmentStore } from '../store/attachments';
import { createHub } from '../hub';
import { createPush } from '../push';
import { mindeckMcpFor } from '../mcp';
import { reviewResponseInstructions } from '../review';

// 审核 Provider 是用户保存的选择，重启或旧客户端保存其他设置不能静默改回默认值。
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
          store.setState('defaults', legacy);
          assert.equal(hub.settings().reviewer.provider, 'codex');
          hub.updateSettings({ ...hub.settings(), reviewer: { provider: 'deepseek' } });
        } else {
          assert.equal(hub.settings().reviewer.provider, 'deepseek');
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
