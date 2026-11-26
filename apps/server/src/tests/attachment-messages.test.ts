import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHub } from '../hub';
import { mindeckMcpFor } from '../mcp';
import type { OutgoingMessage } from '../providers/types';
import { createPush } from '../push';
import { createAttachmentStore } from '../store/attachments';
import { openStore } from '../store/db';
import { uploadStream } from './upload-stream';

test('dispatch and steer pass file paths only to the provider and keep native images separate', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'mindeck-message-files-'));
  const store = openStore(':memory:');
  const files = createAttachmentStore(store, join(root, 'uploads'));
  const sent: OutgoingMessage[] = [];
  const start = () => ({ send: (message: OutgoingMessage) => sent.push(message), close() {}, async interrupt() {} });
  const hub = createHub(store, files, (id) => mindeckMcpFor('http://localhost:0/mcp', id), createPush(store), { claude: start, codex: start, deepseek: start, gemini: start, 'agy-claude': start });
  t.after(() => { hub.close(); store.close(); rmSync(root, { recursive: true, force: true }); });
  store.createWorkspace({ id: 'w', path: root, alias: 'test', createdAt: new Date().toISOString() });
  store.setDeepseekApiKey('test');
  for (const provider of ['codex', 'deepseek'] as const) {
    const session = hub.createSession(provider, root, provider === 'deepseek' ? { model: 'deepseek-v4-pro' } : {});
    const file = await files.saveStream(session.id, 'notes.txt', 'text/plain', uploadStream('notes'));
    const image = await files.saveStream(session.id, 'photo.jpg', 'image/jpeg', uploadStream('jpg'));
    const result = hub.sendMessage(session.id, '', [file.id]);
    assert.equal(result.steered, false);
    const plain = sent.at(-1)!;
    assert.ok(plain.text.startsWith('[Attached files]\n'));
    assert.ok(plain.text.includes(files.pathOf(file)));
    assert.ok(plain.text.includes(file.name) && plain.text.includes('text/plain, 5 B'));
    assert.deepEqual(plain.images, []);
    const attachments = provider === 'codex' ? [file, image] : [file];
    const text = '$review check this';
    const steer = hub.sendMessage(session.id, text, attachments.map((a) => a.id));
    assert.equal(steer.steered, true);
    assert.deepEqual(sent.at(-1), { text: text + '\n\n' + plain.text, images: provider === 'codex' ? [{ mimeType: image.mimeType, path: files.pathOf(image) }] : [] });
    const messages = store.eventsAfter(session.id, 0).filter((e) => e.type === 'message.user');
    assert.deepEqual(messages.map((e) => [e.payload.text, e.payload.attachments]), [['', [file]], [text, attachments]]);
    if (provider === 'deepseek') assert.throws(() => hub.sendMessage(session.id, '', [file.id, image.id]), /不支持图片/);
    store.setSessionStatus(session.id, 'idle');
    assert.throws(() => hub.sendMessage(session.id, '/compact', [file.id]), /doesn't take attachments/);
  }
});
