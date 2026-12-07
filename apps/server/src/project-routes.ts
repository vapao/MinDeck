import { createReadStream } from 'node:fs';
import { basename, dirname } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { CreateProjectEntryBody, DeleteProjectEntryBody, DiscardChangeBody, SaveProjectFileBody } from '@mindeck/shared';
import { maxProjectUploadBytes } from '@mindeck/shared';
import { discardChange, fileDiff, listChanges, readWorkspaceFile } from './changes';
import { createProjectEntry, deleteProjectEntry, editablePath, listProjectFiles, saveProjectFile, stageProjectUpload, workspaceReadPath } from './files';
import { inspectFile, type outputFile } from './output-files';
import { HubError, type createHub } from './hub';

export async function workspaceOutputFile(cwd: string, input: string, readText = true) {
  const path = await workspaceReadPath(cwd, input);
  return inspectFile(path, basename(path), undefined, readText);
}

export function registerProjectRoutes(app: FastifyInstance, base: string, cwdFor: (id: string) => string,
  previewFile: typeof outputFile, hub: Pick<ReturnType<typeof createHub>, 'repositoryBusyReason' | 'withIdleRepository'>) {
  app.get<{ Params: { id: string } }>(`${base}/changes`, (req) => listChanges(cwdFor(req.params.id), hub.repositoryBusyReason));
  app.post<{ Params: { id: string }; Body: DiscardChangeBody }>(`${base}/changes/discard`, {
    schema: { body: { type: 'object', additionalProperties: false, required: ['path', 'base', 'discard'], properties: {
      path: { type: 'string', minLength: 1 }, base: { type: 'string', pattern: '^[a-f0-9]{40,64}$' }, discard: { enum: ['restore', 'delete'] },
    } } },
  }, async (req) => {
    await discardChange(cwdFor(req.params.id), req.body, hub.withIdleRepository);
    return { ok: true };
  });

  const pathQuery = { schema: { querystring: { type: 'object', required: ['path'], properties: { path: { type: 'string', minLength: 1 } } } } };
  app.get<{ Params: { id: string }; Querystring: { path: string } }>(`${base}/diff`, pathQuery, (req) => fileDiff(cwdFor(req.params.id), req.query.path));
  app.get<{ Params: { id: string }; Querystring: { path: string } }>(`${base}/file`, pathQuery, (req) => readWorkspaceFile(cwdFor(req.params.id), req.query.path));

  app.get<{ Params: { id: string }; Querystring: { path: string } }>(`${base}/output`, pathQuery, async (req, reply) => {
    reply.header('cache-control', 'no-store');
    const cwd = cwdFor(req.params.id);
    const file = await previewFile(cwd, req.query.path);
    // 截断的内容保存会丢掉后半段，只允许完整读取的文本进入编辑。
    return { ...file, editable: file.content !== null && !file.truncated && await editablePath(cwd, file.path) !== null };
  });
  app.get<{ Params: { id: string }; Querystring: { path: string; download?: string } }>(`${base}/output/content`, pathQuery, async (req, reply) => {
    const file = await previewFile(cwdFor(req.params.id), req.query.path, false);
    if (file.kind === 'directory') throw new HubError(400, 'Directories cannot be downloaded');
    const inline = ['image', 'pdf', 'audio', 'video'].includes(file.kind) && req.query.download !== '1';
    reply.header('cache-control', 'no-store').header('x-content-type-options', 'nosniff')
      .header('content-security-policy', "sandbox; default-src 'none'")
      .header('content-disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(file.name).replace(/'/g, '%27')}`);
    return reply.type(inline ? file.mime : 'application/octet-stream').send(createReadStream(file.path));
  });

  // URL 保留绝对路径的目录层级，让 HTML、CSS 和 JS 中的相对资源引用由浏览器自然解析。
  app.get<{ Params: { id: string; '*': string } }>(`${base}/preview/*`, async (req, reply) => {
    const file = await previewFile(cwdFor(req.params.id), `/${req.params['*']}`, false);
    if (file.kind === 'directory') throw new HubError(400, 'Directories cannot be previewed');
    reply.header('cache-control', 'no-store').header('x-content-type-options', 'nosniff');
    return reply.sendFile(file.name, dirname(file.path), { cacheControl: false, etag: false, lastModified: false });
  });

  app.get<{ Params: { id: string }; Querystring: { path?: string; q?: string; hidden?: boolean } }>(`${base}/files`, {
    schema: { querystring: { type: 'object', properties: { path: { type: 'string' }, q: { type: 'string' }, hidden: { type: 'boolean' } } } },
  }, async (req) => {
    const cwd = cwdFor(req.params.id);
    return { ...await listProjectFiles(cwd, req.query.path ?? '', req.query.q ?? '', req.query.hidden ?? false), writeDisabled: hub.repositoryBusyReason(cwd) };
  });

  app.put<{ Params: { id: string }; Querystring: { overwrite?: string } }>(`${base}/files/upload`, async (req, reply) => {
    const cwd = cwdFor(req.params.id);
    await hub.withIdleRepository(cwd, async () => {
      const paths = new Set<string>();
      const staged: Awaited<ReturnType<typeof stageProjectUpload>>[] = [];
      try {
        const parts = req.parts({ preservePath: true, limits: { files: 256, parts: 256, fields: 0, fileSize: maxProjectUploadBytes } });
        for await (const part of parts) {
          if (part.type !== 'file') throw new HubError(400, 'Expected a file part');
          try {
            if (part.fieldname !== 'file') throw new HubError(400, 'Expected a file part');
            let path: string;
            try { path = decodeURIComponent(part.filename); } catch { throw new HubError(400, 'Invalid encoded path'); }
            if (paths.has(path)) throw new HubError(400, 'Duplicate path in upload');
            paths.add(path);
            staged.push(await stageProjectUpload(cwd, path, part.file, req.query.overwrite === '1'));
          } catch (error) {
            part.file.destroy();
            throw error;
          }
        }
        if (!staged.length) throw new HubError(400, 'Select files to upload');
        for (const upload of staged) await upload.publish();
      } finally {
        await Promise.all(staged.map(upload => upload.cleanup()));
      }
    }, 'Uploading project files');
    return reply.code(201).send({ ok: true });
  });

  const projectEntryBody = { schema: { body: { type: 'object', additionalProperties: false, required: ['path', 'dir'], properties: {
    path: { type: 'string', minLength: 1 }, dir: { type: 'boolean' },
  } } } };
  app.post<{ Params: { id: string }; Body: CreateProjectEntryBody }>(`${base}/files`, projectEntryBody, async (req) => {
    const cwd = cwdFor(req.params.id);
    await hub.withIdleRepository(cwd, () => createProjectEntry(cwd, req.body), 'Creating a file or folder');
    return { ok: true };
  });
  app.delete<{ Params: { id: string }; Body: DeleteProjectEntryBody }>(`${base}/files`, projectEntryBody, async (req) => {
    const cwd = cwdFor(req.params.id);
    await hub.withIdleRepository(cwd, () => deleteProjectEntry(cwd, req.body), 'Deleting a file or folder');
    return { ok: true };
  });

  app.put<{ Params: { id: string }; Body: SaveProjectFileBody }>(`${base}/files/content`, {
    bodyLimit: 4 * 1024 * 1024,
    schema: { body: { type: 'object', additionalProperties: false, required: ['path', 'content'], properties: { path: { type: 'string', minLength: 1 }, content: { type: 'string' }, expected: { type: 'string' } } } },
  }, async (req) => {
    const cwd = cwdFor(req.params.id);
    await hub.withIdleRepository(cwd, () => saveProjectFile(cwd, req.body), 'Saving a file');
    return { ok: true };
  });
}
