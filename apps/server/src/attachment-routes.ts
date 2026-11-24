import { createReadStream } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import multipart from '@fastify/multipart';
import { baseMimeType, isImageMime, maxAttachmentBytes, type Session } from '@mindeck/shared';
import { HubError } from './hub';
import { inspectFile } from './output-files';
import type { AttachmentStore } from './store/attachments';

export async function registerAttachmentRoutes(app: FastifyInstance, attachments: AttachmentStore, getSession: (id: string) => Session) {
  await app.register(multipart, { limits: { files: 1, fileSize: maxAttachmentBytes } });

  app.post<{ Params: { id: string } }>('/api/sessions/:id/attachments', async (req, reply) => {
    const session = getSession(req.params.id);
    const file = await req.file();
    if (!file) throw new HubError(400, 'Missing file field "file"');
    const mime = baseMimeType(file.mimetype);
    if (session.provider === 'deepseek' && session.model === 'deepseek-v4-pro' && isImageMime(mime)) {
      file.file.resume();
      throw new HubError(400, 'DeepSeek Pro 不支持图片，请新建 Flash 会话');
    }
    return reply.code(201).send(await attachments.saveStream(session.id, file.filename, mime, file.file));
  });

  app.post('/api/room/attachments', async (req, reply) => {
    const file = await req.file();
    if (!file) throw new HubError(400, 'Missing file field "file"');
    return reply.code(201).send(await attachments.saveStream('room', file.filename, file.mimetype, file.file));
  });

  async function inspectAttachment(id: string, readText: boolean) {
    const a = attachments.get(id);
    if (!a) throw new HubError(404, 'Attachment not found');
    return inspectFile(attachments.pathOf(a), a.name, a.mimeType, readText);
  }

  app.get<{ Params: { id: string } }>('/api/attachments/:id/preview', async (req) => {
    const file = await inspectAttachment(req.params.id, true);
    return { ...file, path: '', editable: false };
  });

  app.get<{ Params: { id: string }; Querystring: { download?: string } }>('/api/attachments/:id', async (req, reply) => {
    const file = await inspectAttachment(req.params.id, false);
    const inline = req.query.download !== '1' && ['image', 'pdf', 'audio', 'video'].includes(file.kind);
    reply.header('cache-control', 'private, max-age=31536000, immutable')
      .header('x-content-type-options', 'nosniff')
      .header('content-security-policy', "sandbox; default-src 'none'")
      .header('content-disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(file.name).replace(/'/g, '%27')}`);
    return reply.type(inline ? file.mime : 'application/octet-stream').send(createReadStream(file.path));
  });
}
