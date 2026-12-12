import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '../store/db';
import { createAttachmentStore } from '../store/attachments';
import { createHub } from '../hub';
import { createPush } from '../push';
import { mindeckMcpFor } from '../mcp';

// 规则（2026-11-08 与开发者确认）：request_secret 提交的值只存在 secrets 表里，不进 pending_requests、事件流或发回会话的消息。
test('a submitted secret value is stored only in the secrets table', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mindeck-secrets-'));
  const dbPath = join(dir, 'mindeck.db');
  const store = openStore(dbPath);
  const hub = createHub(store, createAttachmentStore(store, join(dir, 'uploads')), (id) => mindeckMcpFor('http://127.0.0.1:0/mcp', id), createPush(store));
  const value = 'sk-test-7f3a9c1e';
  try {
    store.createWorkspace({ id: 'workspace', path: dir, alias: 'test', createdAt: new Date().toISOString() });
    // 在会话创建后移除 Key，使密钥落盘后的唤醒失败。
    store.setDeepseekApiKey('test');
    const session = hub.createSession('deepseek', dir);
    store.setDeepseekApiKey('');
    const request = hub.fileSecretRequest(session.id, { name: 'API_TOKEN', description: 'test', shared: false });
    const raw = new DatabaseSync(dbPath);
    const submit = () => hub.resolvePending(request.id, { kind: 'question', answers: {}, response: value });
    raw.exec("CREATE TRIGGER reject_save BEFORE INSERT ON secrets BEGIN SELECT RAISE(ABORT, 'save failed'); END");
    assert.throws(submit, /save failed/);
    assert.equal(store.getPending(request.id)?.status, 'pending');
    assert.equal(store.latestEvent(session.id, 'user_input.resolved'), undefined);
    raw.exec('DROP TRIGGER reject_save');
    const result = submit();
    assert.match(result.warning!, /Secret saved.*could not be notified.*DeepSeek API key/);
    assert.ok(!JSON.stringify(result).includes(value));
    assert.equal(store.latestEvent(session.id, 'error')?.payload.message, result.warning);
    assert.equal(store.getPending(request.id)?.status, 'resolved');
    assert.throws(submit, { statusCode: 409 });

    const secret = store.listSecrets().find((s) => s.name === 'API_TOKEN');
    assert.equal(secret?.workspaceId, 'workspace');
    assert.equal(store.getSecretValue(secret!.id), value);

    const tables = (raw.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name != 'secrets'`).all() as { name: string }[]).map((t) => t.name);
    for (const table of tables) {
      for (const row of raw.prepare(`SELECT * FROM "${table}"`).all()) assert.ok(!JSON.stringify(row).includes(value), `value leaked into ${table}`);
    }
    raw.close();
  } finally {
    hub.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
