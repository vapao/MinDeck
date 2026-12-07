import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import Fastify from 'fastify';
import multipart from '@fastify/multipart';
import { maxProjectUploadBytes } from '@mindeck/shared';
import { registerProjectRoutes, workspaceOutputFile } from '../project-routes';

test('project upload streams under the repository lock, enforces paths and publishes only complete files', { timeout: 30000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'project-upload-'));
  const app = Fastify();
  t.after(async () => { await app.close(); await rm(root, { recursive: true, force: true }); });
  const cwd = join(root, 'workspace');
  await mkdir(cwd);
  await symlink(root, join(cwd, 'link'));
  await app.register(multipart);
  let locked = false;
  registerProjectRoutes(app, '/api/workspaces/:id', () => cwd, workspaceOutputFile, {
    repositoryBusyReason: () => undefined,
    async withIdleRepository(_cwd, write) {
      assert.equal(_cwd, cwd);
      assert.equal(locked, false);
      locked = true;
      try { await write(); } finally { locked = false; }
    },
  });
  const base = await app.listen({ host: '127.0.0.1', port: 0 }) + '/api/workspaces/test/files/upload';
  const header = (path: string) => `--test\r\nContent-Disposition: form-data; name="file"; filename="${encodeURIComponent(path)}"\r\nContent-Type: application/octet-stream\r\n\r\n`;
  const end = '\r\n--test--\r\n';
  const upload = (parts: Iterable<string | Buffer> | AsyncIterable<string | Buffer>, overwrite = false) => fetch(base + (overwrite ? '?overwrite=1' : ''), {
    method: 'PUT', headers: { 'content-type': 'multipart/form-data; boundary=test' }, duplex: 'half', body: Readable.toWeb(Readable.from(parts).map(chunk => Buffer.from(chunk))),
  } as RequestInit);
  for (const path of ['../outside', '/absolute', '.GiT/config', 'link/outside', 'link']) {
    assert.equal((await upload([header(path), 'bytes', end], true)).status, 400, path);
  }

  const target = 'new/档案 %.bin';
  const chunk = Buffer.alloc(65536, 0x7f);
  await writeFile(join(cwd, 'existing'), 'original');
  async function* chunks() {
    yield header(target);
    yield chunk;
    // 收到下一段之前就应把首段写到磁盘，目标文件尚不可见。
    for (let i = 0; ; i++) {
      const dir = join(cwd, 'new');
      const [temp] = await readdir(dir).catch(() => []);
      if (temp && (await stat(join(dir, temp))).size > 0) break;
      assert.ok(i < 200, 'first chunk reached disk before end of request');
      await delay(10);
    }
    assert.ok(locked);
    await assert.rejects(stat(join(cwd, target)), { code: 'ENOENT' });
    yield chunk;
    yield '\r\n' + header('second');
    yield 'also uploaded';
    yield end;
  }
  const result = await upload(chunks());
  assert.equal(result.status, 201, await result.text());
  assert.deepEqual(await readFile(join(cwd, target)), Buffer.concat([chunk, chunk]));
  assert.equal(await readFile(join(cwd, 'second'), 'utf8'), 'also uploaded');

  assert.equal((await upload([header('existing'), 'new', end])).status, 409);
  assert.equal(await readFile(join(cwd, 'existing'), 'utf8'), 'original');
  assert.equal((await upload([header('existing'), 'new', end], true)).status, 201);
  const incomplete = await upload([header('existing'), 'unfinished body'], true);
  assert.ok(incomplete.status >= 400);
  assert.equal(await readFile(join(cwd, 'existing'), 'utf8'), 'new');
  const largeChunk = Buffer.alloc(1024 * 1024, 'x');
  function* oversized() {
    yield header('existing');
    for (let i = 0; i < maxProjectUploadBytes / largeChunk.length; i++) yield largeChunk;
    yield 'x';
    yield end;
  }
  assert.equal((await upload(oversized(), true)).status, 413);
  assert.equal(await readFile(join(cwd, 'existing'), 'utf8'), 'new');
  assert.deepEqual((await readdir(cwd)).sort(), ['existing', 'link', 'new', 'second']);
  assert.equal(locked, false);
});
