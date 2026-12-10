import { constants, realpathSync } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, relative, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { maxAttachmentBytes, maxAttachmentsPerMessage, type Attachment, type RoomEntry } from '@mindeck/shared';
import type { AttachmentStore } from './store/attachments';

type Start = RoomEntry<'task.started'>;
const tempRoot = realpathSync(tmpdir());

export function taskTempDir(start: Start) {
  // 直接使用系统临时目录的子目录，清理路径没有 Worker 可替换的中间目录。
  return join(tempRoot, `mindeck-room-artifacts-${start.sessionId}-${start.seq}`);
}

export function artifactWorkspace(workspace: string) {
  try { return realpathSync(workspace); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return workspace;
    throw error;
  }
}

export function splitArtifactFooter(text: string) {
  const lines = text.trimEnd().split(/\r?\n/);
  const paths: string[] = [];
  while (lines.length) {
    const marker = /^ATTACHMENT:[ \t]+(.+)$/.exec(lines.at(-1)!);
    if (!marker) break;
    paths.push(marker[1].trim());
    lines.pop();
  }
  return { summary: paths.length ? lines.join('\n').trimEnd() : text, paths: paths.reverse() };
}

function imageMime(header: Buffer) {
  if (header.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
  if (header.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'image/jpeg';
  const signature = header.toString('latin1');
  if (signature.startsWith('GIF87a') || signature.startsWith('GIF89a')) return 'image/gif';
  if (signature.startsWith('RIFF') && signature.slice(8, 12) === 'WEBP') return 'image/webp';
  throw new Error('Unsupported image signature');
}

async function saveImage(start: Start, source: string, attachments: AttachmentStore) {
  const path = await realpath(resolve(start.payload.workspace, source));
  const workspace = start.payload.artifactWorkspace ?? start.payload.workspace;
  const roots = [workspace];
  if (start.payload.mode === 'execute') roots.push(taskTempDir(start));
  const root = roots.find(base => {
    const rel = relative(base, path);
    return rel && rel !== '..' && !rel.startsWith('..' + sep);
  });
  // 基准目录本身也不能在派工后被重定向。
  if (!root || await realpath(root) !== root) throw new Error('Outside the dispatched workspace or task directory');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || !info.size || info.size > maxAttachmentBytes) throw new Error('Expected a regular image file up to 50 MiB');
    const current = await stat(path);
    if (await realpath(path) !== path || current.dev !== info.dev || current.ino !== info.ino) throw new Error('Image path changed');
    const header = Buffer.alloc(12);
    const { bytesRead } = await file.read(header, 0, Math.min(info.size, header.length), 0);
    const prefix = header.subarray(0, bytesRead);
    const mime = imageMime(prefix);
    // 写入实际校验过的文件头，余下内容从同一描述符读取，最多读取已检查的长度。
    async function* content() {
      yield prefix;
      if (bytesRead < info.size) yield* file.createReadStream({ start: bytesRead, end: info.size - 1, autoClose: false });
    }
    return await attachments.saveStream('room', basename(source), mime, Readable.from(content()));
  } finally { await file.close(); }
}

export async function collectTaskImages(start: Start, paths: string[], attachments: AttachmentStore) {
  const files: Attachment[] = [];
  for (const path of paths) {
    if (files.length === maxAttachmentsPerMessage) {
      console.warn(`Room task #${start.seq}: skipped remaining images (limit ${maxAttachmentsPerMessage})`);
      break;
    }
    try { files.push(await saveImage(start, path, attachments)); } catch (error) {
      console.warn(`Room task #${start.seq}: skipped image ${JSON.stringify(path)}`, error);
    }
  }
  return files;
}
