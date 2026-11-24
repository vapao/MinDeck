import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import Fastify from 'fastify';
import { maxAttachmentBytes, type Session } from '@mindeck/shared';
import { registerAttachmentRoutes } from '../attachment-routes';
import { createAttachmentStore } from '../store/attachments';
import { openStore } from '../store/db';

test('multipart limits, download disposition and read-only attachment previews', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'mindeck-upload-http-'));
  const db = join(root, 'hub.db');
  const store = openStore(db);
  const attachments = createAttachmentStore(store, root);
  const now = new Date().toISOString();
  const session: Session = { id: 'pro', provider: 'deepseek', model: 'deepseek-v4-pro', cwd: root, providerSessionId: null, status: 'idle', title: null, effort: null, permissionMode: 'approval', archivedAt: null, parentId: null, createdAt: now, updatedAt: now };
  store.createSession(session);
  const app = Fastify();
  t.after(async () => { await app.close(); store.close(); rmSync(root, { recursive: true, force: true }); });
  await registerAttachmentRoutes(app, attachments, () => session);
  function upload(name: string, mime: string, chunks: Iterable<Buffer>) {
    function* body() {
      yield Buffer.from(`--test\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${mime}\r\n\r\n`);
      yield* chunks;
      yield Buffer.from('\r\n--test--\r\n');
    }
    return app.inject({ method: 'POST', url: '/api/sessions/pro/attachments', headers: { 'content-type': 'multipart/form-data; boundary=test' }, payload: Readable.from(body()) });
  }

  const chunk = Buffer.alloc(1024 * 1024, 'a');
  const limit = Array<Buffer>(maxAttachmentBytes / chunk.length).fill(chunk);
  const exact = await upload('large.txt', 'text/plain', limit);
  assert.equal(exact.statusCode, 201, exact.payload);
  assert.equal(exact.json().size, maxAttachmentBytes);
  const large = (await app.inject(`/api/attachments/${exact.json().id}/preview`)).json();
  assert.equal(large.content.length, 512 * 1024);
  assert.equal(large.truncated, true);
  const before = readdirSync(join(root, 'pro'));
  const over = await upload('large.txt', 'text/plain', [...limit, Buffer.from('x')]);
  assert.equal(over.statusCode, 413);
  assert.match(over.json().message, /50 MiB/);
  assert.equal((await upload('photo.png', 'image/png', [Buffer.from('png')])).statusCode, 400);
  const blockedImage = await upload('photo', 'IMAGE/PNG; name=a.png', [Buffer.from('png')]);
  assert.equal(blockedImage.statusCode, 400);
  assert.match(blockedImage.json().message, /DeepSeek Pro 不支持图片/);
  assert.deepEqual(readdirSync(join(root, 'pro')), before);
  const rows = new DatabaseSync(db, { readOnly: true });
  try { assert.equal(rows.prepare('SELECT count(*) AS n FROM attachments').get()!.n, 1); } finally { rows.close(); }

  const unnamed = await upload('', 'application/octet-stream', [Buffer.from('unnamed')]);
  assert.equal(unnamed.statusCode, 201);
  assert.equal(unnamed.json().name, 'attachment');

  for (const [name, mime, kind, rawType] of [
    ['readme', 'text/markdown', 'markdown', 'application/octet-stream'],
    ["report's.html", 'text/html', 'text', 'application/octet-stream'],
    ['script.js', 'application/javascript', 'text', 'application/octet-stream'],
    ['README.md', 'application/octet-stream', 'markdown', 'application/octet-stream'],
    ['report', 'application/pdf', 'pdf', 'application/pdf'],
    ['photo.avif', 'application/octet-stream', 'image', 'image/avif'],
    ['document', 'Application/Pdf; charset=binary', 'pdf', 'application/pdf'],
    ['notes', 'text/markdown; charset=utf-8', 'markdown', 'application/octet-stream'],
    ['clip', 'audio/mpeg', 'audio', 'audio/mpeg'],
    ['movie.webm', 'application/octet-stream', 'video', 'video/webm'],
  ]) {
    const response = await upload(name, mime, [Buffer.from('example')]);
    assert.equal(response.statusCode, 201);
    const a = response.json();
    assert.equal(a.mimeType, mime.split(';')[0].toLowerCase());
    assert.equal('ext' in a || 'path' in a, false);
    const url = `/api/attachments/${a.id}`;
    const preview = (await app.inject(url + '/preview')).json();
    assert.equal(preview.name, name);
    assert.equal(preview.path, '');
    assert.equal(preview.kind, kind);
    assert.equal(preview.editable, false);
    assert.equal(preview.content, ['text', 'markdown'].includes(kind) ? 'example' : null);
    for (const query of ['', '?download=1']) {
      const raw = await app.inject(url + query);
      const inline = !query && rawType !== 'application/octet-stream';
      assert.equal(raw.headers['content-type'], inline ? rawType : 'application/octet-stream');
      assert.equal(raw.headers['content-disposition'], `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(name).replace(/'/g, '%27')}`);
      assert.equal(raw.headers['content-security-policy'], "sandbox; default-src 'none'");
      assert.equal(raw.headers['x-content-type-options'], 'nosniff');
      assert.equal(raw.payload, 'example');
    }
  }
  assert.equal((await app.inject('/api/attachments/missing/preview')).statusCode, 404);
});
