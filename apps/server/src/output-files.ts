import { open, stat } from 'node:fs/promises';
import { basename, extname, resolve } from 'node:path';
import { homedir } from 'node:os';
import { baseMimeType } from '@mindeck/shared';
import { HubError } from './hub';

const media: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif', '.svg': 'image/svg+xml', '.pdf': 'application/pdf', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.mp4': 'video/mp4', '.webm': 'video/webm' };

// 输出文件按用户授权可在任意目录；不改变 cwd allowlist 或上传附件的边界。
export async function outputFile(cwd: string, input: string, readText = true) {
  if (input.includes('\0')) throw new HubError(400, 'Invalid path');
  const path = resolve(cwd, input.startsWith('~/') ? resolve(homedir(), input.slice(2)) : input);
  return inspectFile(path, basename(path), undefined, readText);
}

export async function inspectFile(path: string, name: string, mimeType?: string, readText = true) {
  try {
    const info = await stat(path);
    if (!info.isFile() && !info.isDirectory()) throw new HubError(400, 'Not a regular file');
    const suffix = extname(name).toLowerCase();
    const supplied = baseMimeType(mimeType);
    const mime = supplied === 'application/octet-stream' ? media[suffix] ?? supplied : supplied;
    // HTML 和脚本附件始终作为源码。其余媒体只把不含参数的 MIME 写入响应头。
    const sourceOnly = /^(?:\.html?|\.[cm]?js|\.jsx)$/i.test(suffix);
    const mediaKind = !sourceOnly && /^(image|audio|video)\/[a-z0-9.+-]+$/.exec(mime);
    let kind = info.isDirectory() ? 'directory' : mediaKind ? mediaKind[1] : !sourceOnly && mime === 'application/pdf' ? 'pdf' : 'binary';
    let content: string | null = null;
    let truncated = false;
    if (kind === 'binary' && readText) {
      const file = await open(path, 'r');
      try {
        const buffer = Buffer.alloc(Math.min(info.size, 512 * 1024));
        const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
        const bytes = buffer.subarray(0, bytesRead);
        try {
          if (!bytes.includes(0)) {
            content = new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: info.size > bytesRead });
            kind = /\.(md|mdx|markdown|mdown)$/i.test(name) || (!sourceOnly && mime === 'text/markdown') ? 'markdown' : 'text';
            truncated = info.size > bytesRead;
          }
        } catch (error) {
          if (!(error instanceof TypeError)) throw error;
        }
      } finally { await file.close(); }
    }
    return { path, name, size: info.size, mime, kind, content, truncated };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') throw new HubError(404, 'File not found');
    if (code === 'EACCES' || code === 'EPERM') throw new HubError(403, 'macOS denied access to this file');
    throw error;
  }
}
