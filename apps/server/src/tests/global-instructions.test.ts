import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { providerIds } from '@mindeck/shared';
import { claudeSystemPrompt } from '../providers/claude';
import type { StartOptions } from '../providers/types';
import { createHub } from '../hub';
import { mindeckMcpFor } from '../mcp';
import { createPush } from '../push';
import { createAttachmentStore } from '../store/attachments';
import { openStore } from '../store/db';

test('each project session starts or resumes with its own creation-time snapshot', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mindeck-instructions-'));
  const store = openStore(':memory:');
  const opened: StartOptions[] = [];
  const start = (options: StartOptions) => {
    opened.push(options);
    return { send() {}, close() {}, async interrupt() {} };
  };
  const hub = createHub(store, createAttachmentStore(store, dir), (id) => mindeckMcpFor('http://127.0.0.1:0/mcp', id), createPush(store),
    { claude: start, deepseek: start, codex: start, gemini: start, 'agy-claude': start });
  try {
    store.createWorkspace({ id: 'w', path: dir, alias: 'test', createdAt: new Date().toISOString() });
    const defaults = hub.settings();
    assert.equal(defaults.sessionInstructions, '');
    const original = hub.createSession('codex', dir);
    store.setDeepseekApiKey('test');
    const instructions = 'Use project conventions.\nExplain changes.';
    hub.updateSettings({ ...defaults, sessionInstructions: '  ' + instructions + '\n' });
    const sessions = providerIds.map((provider) => hub.createSession(provider, dir));
    const scheduled = hub.createSession('codex', dir, { scheduleId: 'schedule' });
    const child = hub.startReview(original.id, { kind: 'code', provider: 'claude' });
    for (const roomKind of ['scout', 'execute'] as const) {
      sessions.push(hub.createSession('gemini', dir, { roomKind, parentId: original.id }));
    }
    for (const roomKind of ['lead', 'advisor'] as const) {
      assert.equal(store.getSessionInstructions(hub.createSession('codex', dir, { roomKind }).id), null);
    }
    const { sessionInstructions: _omitted, ...olderClient } = defaults;
    hub.updateSettings(olderClient);
    assert.equal(hub.settings().sessionInstructions, instructions);
    hub.updateSettings({ ...defaults, sessionInstructions: '  \n' });
    assert.equal(store.getSessionInstructions(original.id), null);
    assert.equal(store.getSessionInstructions(hub.createSession('codex', dir).id), null);
    assert.equal(store.getSessionInstructions(scheduled.id), instructions);
    assert.equal(store.getSessionInstructions(child.id), instructions);
    for (const session of sessions) {
      assert.equal(store.getSessionInstructions(session.id), instructions);
      store.setProviderSessionId(session.id, 'previous');
      hub.sendMessage(session.id, 'continue', []);
      assert.equal(opened.at(-1)?.resume, 'previous');
      assert.equal(opened.at(-1)?.sessionInstructions, instructions);
    }
  } finally {
    hub.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('upgrading retains old Codex session snapshots without promoting the old default', () => {
  const root = mkdtempSync(join(tmpdir(), 'mindeck-instructions-upgrade-'));
  const path = join(root, 'legacy.db');
  try {
    const db = new DatabaseSync(path);
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, provider TEXT, cwd TEXT, provider_session_id TEXT, status TEXT, created_at TEXT, updated_at TEXT, codex_instructions TEXT);
      INSERT INTO sessions VALUES ('old','codex','/tmp','thread','idle','before','before','Saved snapshot');
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO settings VALUES ('defaults','{"codex":{"customInstructions":"Old default"}}');
    `);
    db.close();
    for (let i = 0; i < 2; i++) {
      const store = openStore(path);
      try {
        assert.equal(store.getSessionInstructions('old'), 'Saved snapshot');
        assert.deepEqual(store.getSettings(), { codex: {} });
      } finally { store.close(); }
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('Claude and DeepSeek append engineering instructions after the Markdown rules', () => {
  const original = claudeSystemPrompt();
  assert.match(original.append, /Markdown/);
  assert.deepEqual(claudeSystemPrompt('Use project conventions.'), {
    type: 'preset', preset: 'claude_code', append: original.append + '\n\nUse project conventions.',
  });
});
