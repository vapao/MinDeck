import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHub } from '../hub';
import { mindeckMcpFor } from '../mcp';
import { createPush } from '../push';
import { createAttachmentStore } from '../store/attachments';
import { openStore } from '../store/db';

test('manual Codex sessions keep the instructions saved at creation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mindeck-instructions-'));
  const store = openStore(':memory:');
  const hub = createHub(store, createAttachmentStore(store, dir), (id) => mindeckMcpFor('http://127.0.0.1:0/mcp', id), createPush(store));
  try {
    store.createWorkspace({ id: 'w', path: dir, alias: 'test', createdAt: new Date().toISOString() });
    const defaults = hub.settings();
    assert.equal(defaults.codex.customInstructions, '');
    const original = hub.createSession('codex', dir);
    hub.updateSettings({ ...defaults, codex: { ...defaults.codex, customInstructions: 'Write plain English.' } });
    const manual = hub.createSession('codex', dir);
    for (const override of [{ parentId: manual.id }, { scheduleId: 'schedule' }, { steward: true }]) {
      assert.equal(store.getCodexInstructions(hub.createSession('codex', dir, override).id), null);
    }
    assert.equal(store.getCodexInstructions(hub.createSession('claude', dir).id), null);
    const { customInstructions: _omitted, ...legacyCodex } = defaults.codex;
    hub.updateSettings({ ...defaults, codex: legacyCodex });
    assert.equal(hub.settings().codex.customInstructions, 'Write plain English.');
    hub.updateSettings(defaults);
    assert.equal(store.getCodexInstructions(original.id), null);
    assert.equal(store.getCodexInstructions(manual.id), 'Write plain English.');
    assert.equal(store.getCodexInstructions(hub.createSession('codex', dir).id), null);
  } finally {
    hub.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
