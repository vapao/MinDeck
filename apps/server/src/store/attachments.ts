import { randomUUID } from 'node:crypto';
import { copyFileSync, createWriteStream, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { baseMimeType, isImageMime, maxAttachmentBytes, type Attachment, type ImageMimeType } from '@mindeck/shared';
import { HubError } from '../hub';
import type { Store } from './db';

const extByMime: Record<ImageMimeType, string> = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif' };

function extension(name: string, mime: string) {
  if (isImageMime(mime)) return extByMime[mime];
  const suffix = extname(name);
  return /^\.[a-z0-9]{1,12}$/i.test(suffix) ? suffix.toLowerCase() : '';
}

function checkSize(size: number, truncated = false) {
  if (truncated || size > maxAttachmentBytes) throw new HubError(413, 'Attachment exceeds the 50 MiB limit');
}

export function createAttachmentStore(store: Store, root: string) {
  const storedExtension = (a: Attachment) => store.getAttachmentExt(a.id) ?? extension(a.name, a.mimeType);
  const diskPath = (a: Attachment, ext: string) => resolve(root, a.sessionId, a.id + ext);
  const pathOf = (a: Attachment) => diskPath(a, storedExtension(a));

  function prepare(sessionId: string, name: string, mime: string) {
    mkdirSync(resolve(root, sessionId), { recursive: true, mode: 0o700 });
    const mimeType = baseMimeType(mime);
    const attachment: Attachment = { id: randomUUID(), sessionId, name: name || 'attachment', mimeType, size: 0, createdAt: new Date().toISOString() };
    const ext = extension(attachment.name, mimeType);
    // 普通文件通过路径交给 Agent 读取，避免工具直接覆盖上传原件。
    return { attachment, ext, path: diskPath(attachment, ext), mode: isImageMime(mimeType) ? 0o600 : 0o400 };
  }

  return {
    save(sessionId: string, name: string, mime: string, bytes: Buffer) {
      checkSize(bytes.length);
      const { attachment, ext, path, mode } = prepare(sessionId, name, mime);
      try {
        writeFileSync(path, bytes, { mode });
        attachment.size = bytes.length;
        store.createAttachment(attachment, ext);
        return attachment;
      } catch (error) {
        rmSync(path, { force: true });
        throw error;
      }
    },
    async saveStream(sessionId: string, name: string, mime: string, stream: Readable & { truncated: boolean }) {
      const { attachment, ext, path, mode } = prepare(sessionId, name, mime);
      const output = createWriteStream(path, { mode });
      try {
        // multipart 已限制写入的字节数。截断流也会正常结束，必须在入库前另查标记。
        await pipeline(stream, output);
        checkSize(output.bytesWritten, stream.truncated);
        attachment.size = output.bytesWritten;
        store.createAttachment(attachment, ext);
        return attachment;
      } catch (error) {
        rmSync(path, { force: true });
        throw error;
      }
    },
    get: store.getAttachment,
    copyTo(a: Attachment, sessionId: string) {
      const attachment = { ...a, id: randomUUID(), sessionId };
      const ext = storedExtension(a);
      mkdirSync(resolve(root, sessionId), { recursive: true, mode: 0o700 });
      copyFileSync(diskPath(a, ext), diskPath(attachment, ext));
      return { attachment, ext };
    },
    pathOf,
    removeAll(sessionId: string) {
      rmSync(resolve(root, sessionId), { recursive: true, force: true });
    },
    forMessage(sessionId: string, ids: string[]): Attachment[] {
      return ids.map((id) => {
        const a = store.getAttachment(id);
        if (!a || a.sessionId !== sessionId) throw new Error(`Attachment ${id} not found or belongs to another session`);
        return a;
      });
    },
    read(a: Attachment): Buffer {
      return readFileSync(pathOf(a));
    },
  };
}

export type AttachmentStore = ReturnType<typeof createAttachmentStore>;
