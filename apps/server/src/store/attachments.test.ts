import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { openStore } from './db';
import { createAttachmentStore } from './attachments';
import { uploadStream } from '../tests/upload-stream';

// 规则（AGENTS.md 规则 7 / 方案 §9.2）：附件路径只由服务端生成，客户端文件名不参与路径；
// 一条消息只能引用属于本 session 的附件，越界引用整体拒绝。
test('attachment path is server-generated and references are session-scoped', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mindeck-att-'));
  try {
    const store = openStore(':memory:');
    const now = new Date().toISOString();
    for (const id of ['a', 'b']) {
      store.createSession({ id, provider: 'claude', cwd: '/tmp', providerSessionId: null, status: 'idle', title: null, model: null, effort: null, permissionMode: 'approval', archivedAt: null, parentId: null, createdAt: now, updatedAt: now });
    }
    const attachments = createAttachmentStore(store, root);

    const a = await attachments.saveStream('a', '../../etc/passwd.png', 'image/png', uploadStream('png'));
    const path = attachments.pathOf(a);
    assert.ok(!relative(root, path).startsWith('..'), '路径必须在 uploads 根目录内');
    assert.ok(!path.includes('passwd'), '客户端文件名不能进入路径');
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(attachments.read(a).toString(), 'png');

    assert.deepEqual(attachments.forMessage('a', [a.id]), [a]);
    assert.throws(() => attachments.forMessage('b', [a.id]));
    assert.throws(() => attachments.forMessage('a', [a.id, 'missing']));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// 规则（切片 9）：删除会话后 data/ 里不留孤儿数据——四张表的行和上传目录一起消失，其他会话不受影响。
test('deleting a session leaves no rows or files behind', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mindeck-del-'));
  try {
    const store = openStore(':memory:');
    const now = new Date().toISOString();
    for (const id of ['gone', 'stays']) {
      store.createSession({ id, provider: 'claude', cwd: '/tmp', providerSessionId: null, status: 'idle', title: null, model: null, effort: null, permissionMode: 'approval', archivedAt: null, parentId: null, createdAt: now, updatedAt: now });
      store.appendEvent(id, { type: 'message.user', payload: { text: 'hi', attachments: [] } });
      store.createPending({ id: `p-${id}`, sessionId: id, kind: 'question', toolUseId: 't', questions: [], status: 'pending', createdAt: now, resolvedAt: null });
    }
    const attachments = createAttachmentStore(store, root);
    const a = await attachments.saveStream('gone', 'x.png', 'image/png', uploadStream('png'));
    const b = await attachments.saveStream('stays', 'y.png', 'image/png', uploadStream('png'));

    store.deleteSession('gone');
    attachments.removeAll('gone');

    assert.equal(store.getSession('gone'), undefined);
    assert.equal(store.lastSeq('gone'), 0);
    assert.equal(store.getPending('p-gone'), undefined);
    assert.equal(store.getAttachment(a.id), undefined);
    assert.equal(store.getAttachmentExt(a.id), null);
    assert.ok(!existsSync(join(root, 'gone')), '上传目录必须删掉');

    assert.ok(store.getSession('stays'));
    assert.equal(store.lastSeq('stays'), 1);
    assert.ok(store.getPending('p-stays'));
    assert.equal(attachments.read(b).toString(), 'png');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('file paths use only a safe suffix and forks preserve stored bytes and extension', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'mindeck-fork-files-'));
  const store = openStore(':memory:');
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const now = new Date().toISOString();
  store.createSession({ id: 'a', provider: 'codex', cwd: root, providerSessionId: null, status: 'idle', title: null, model: null, effort: null, permissionMode: 'approval', archivedAt: null, parentId: null, createdAt: now, updatedAt: now });
  const attachments = createAttachmentStore(store, root);
  const image = await attachments.saveStream('a', 'no-suffix', ' IMAGE/PNG ; name=a.png', uploadStream('png'));
  assert.equal(image.mimeType, 'image/png');
  assert.equal(store.getAttachmentExt(image.id), '.png');
  for (const [name, ext] of [['../../etc/passwd.PDF', '.pdf'], ['../../etc/passwd', ''], ['file.a-b', ''], ['file.abcdefghijklm', '']]) {
    const a = await attachments.saveStream('a', name, '', uploadStream(name));
    assert.equal(attachments.pathOf(a), join(root, 'a', a.id + ext));
    assert.equal(a.mimeType, 'application/octet-stream');
    assert.equal(statSync(attachments.pathOf(a)).mode & 0o777, 0o400);
    const copy = attachments.copyTo(a, 'fork-' + a.id);
    store.copySession({ ...store.getSession('a')!, id: copy.attachment.sessionId }, [], [copy]);
    assert.equal(store.getAttachmentExt(copy.attachment.id), ext);
    assert.equal(attachments.read(copy.attachment).toString(), name);
  }
});

test('migration reads and forks a pre-extension image using its MIME suffix', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'mindeck-old-image-'));
  const path = join(root, 'old.db');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const initial = openStore(path);
  const now = new Date().toISOString();
  const session = { id: 'old', provider: 'claude', cwd: root, providerSessionId: null, status: 'idle', title: null, model: null, effort: null, permissionMode: 'approval', archivedAt: null, parentId: null, createdAt: now, updatedAt: now } as const;
  initial.createSession(session);
  const image = await createAttachmentStore(initial, root).saveStream(session.id, 'photo', 'image/jpeg', uploadStream('jpeg'));
  initial.close();
  const legacy = new DatabaseSync(path);
  legacy.exec('ALTER TABLE attachments DROP COLUMN ext');
  legacy.close();
  const migrated = openStore(path);
  try {
    const attachments = createAttachmentStore(migrated, root);
    assert.equal(migrated.getAttachmentExt(image.id), null);
    assert.equal(attachments.read(image).toString(), 'jpeg');
    const copy = attachments.copyTo(image, 'new');
    migrated.copySession({ ...session, id: 'new' }, [], [copy]);
    assert.equal(attachments.pathOf(copy.attachment), join(root, 'new', copy.attachment.id + '.jpg'));
    assert.equal(attachments.read(copy.attachment).toString(), 'jpeg');
  } finally { migrated.close(); }
});

test('an interrupted upload removes its partial file', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'mindeck-partial-'));
  const store = openStore(':memory:');
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const stream = Readable.from((async function* () { yield Buffer.from('partial'); throw new Error('upload interrupted'); })());
  await assert.rejects(createAttachmentStore(store, root).saveStream('a', 'file', '', Object.assign(stream, { truncated: false })), /upload interrupted/);
  assert.deepEqual(readdirSync(join(root, 'a')), []);
});
