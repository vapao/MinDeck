import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MessageSource, Session } from '@mindeck/shared';
import { openStore } from './db';

// 来源是发送时的事实：源会话改名或删除、接收会话分叉、Hub 重启均不能丢失或重写它。
test('message source snapshots survive sender changes, forks and restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mindeck-message-source-'));
  const path = join(dir, 'test.db');
  let store = openStore(path);
  const now = new Date().toISOString();
  const session: Session = { id: 'sender', provider: 'codex', cwd: dir, providerSessionId: null, status: 'idle', title: null, model: null, effort: null, permissionMode: 'approval', archivedAt: null, parentId: null, createdAt: now, updatedAt: now };
  try {
    store.createSession(session);
    store.createSession({ ...session, id: 'receiver', provider: 'claude' });
    const source: MessageSource = { kind: 'session', sessionId: 'sender', title: 'Original task', provider: 'codex' };
    for (const value of [source, { kind: 'user' } as const, { kind: 'system' } as const, undefined]) {
      store.appendEvent('receiver', { type: 'message.user', payload: { text: 'hello', attachments: [], ...(value ? { source: value } : {}) } });
    }
    store.setSessionTitle('sender', 'Renamed task');
    store.deleteSession('sender');
    store.copySession({ ...session, id: 'fork' }, store.eventsAfter('receiver', 0), []);
    store.close();
    store = openStore(path);
    for (const id of ['receiver', 'fork']) {
      assert.deepEqual(store.eventsAfter(id, 0).filter((e) => e.type === 'message.user').map((e) => e.payload.source), [source, { kind: 'user' }, { kind: 'system' }, undefined]);
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
