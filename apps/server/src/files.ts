import { randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';
import { closeSync, constants, fstatSync, ftruncateSync, mkdirSync, openSync, readSync, writeFileSync, writeSync } from 'node:fs';
import { link, lstat, mkdir, open, rename, unlink, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { CreateProjectEntryBody, DeleteProjectEntryBody, ProjectFilesResponse, SaveProjectFileBody } from '@mindeck/shared';
import { fileContentConflict, projectUploadConflict } from '@mindeck/shared';
import { HubError } from './hub';

/** 已删除的文件仍可看 Git diff，检查最近的现存祖先以保留工作区边界。 */
export async function workspaceReadPath(cwd: string, input: string, allowMissing = false) {
  if (input.includes('\0')) throw new HubError(400, 'Invalid path');
  const root = await realpath(cwd);
  const abs = resolve(cwd, input);
  if (abs !== cwd && !abs.startsWith(cwd + sep)) throw new HubError(400, 'Path is outside the workspace');
  let ancestor = abs;
  while (true) {
    try {
      const real = await realpath(ancestor);
      if (real !== root && !real.startsWith(root + sep)) throw new HubError(400, 'Path is outside the workspace');
      return abs;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      if (!allowMissing || ancestor === cwd) throw new HubError(404, 'File not found');
      ancestor = dirname(ancestor);
    }
  }
}

export async function listProjectFiles(cwd: string, path: string, query: string, hidden: boolean): Promise<ProjectFilesResponse> {
  const root = await realpath(cwd);
  const base = await realpath(resolve(root, path));
  if (base !== root && !base.startsWith(root + sep)) throw new HubError(400, 'Path is outside the workspace');
  const entries: ProjectFilesResponse['entries'] = [];
  const needle = query.trim().toLowerCase();
  const dirs = [needle ? '' : path];
  const deadline = Date.now() + 1500;
  for (let i = 0; i < dirs.length; i++) {
    const dir = dirs[i];
    const items = (await readdir(resolve(root, dir), { withFileTypes: true }))
      .filter((item) => hidden || !item.name.startsWith('.'))
      .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
    for (const item of items) {
      const rel = dir ? `${dir}/${item.name}` : item.name;
      // 不跟随目录符号链接，避免递归环及扫描到项目之外；链接本身仍可预览。
      if (needle && item.isDirectory()) dirs.push(rel);
      else if (!needle || rel.toLowerCase().includes(needle)) {
        entries.push({ path: rel, name: item.name, dir: item.isDirectory() });
        if (needle && entries.length >= 200) return { entries, truncated: true };
      }
      if (needle && Date.now() > deadline) return { entries, truncated: true };
    }
  }
  return { entries, truncated: false };
}

/** 写操作只接受 cwd 内的相对路径；父目录不沿 symlink，叶子链接由调用方决定如何处理。 */
export async function workspaceWritePath(cwd: string, rel: string) {
  return checkedRelativePath(await realpath(cwd), rel);
}

async function checkedRelativePath(root: string, rel: string) {
  if (isAbsolute(rel) || rel.includes('\0') || rel.split('/').some((part) => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')) {
    throw new HubError(400, 'Invalid path; workspace root and Git metadata are protected');
  }
  let abs = root;
  let info = null;
  const parts = rel.split('/');
  for (const [i, part] of parts.entries()) {
    abs = join(abs, part);
    info = await lstat(abs).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return null;
      throw err;
    });
    if (info && i < parts.length - 1 && !info.isDirectory()) throw new HubError(400, 'Parent directories must be real directories, not symbolic links');
  }
  return { root, abs, info };
}

export async function createProjectEntry(cwd: string, body: CreateProjectEntryBody): Promise<void> {
  const { abs } = await workspaceWritePath(cwd, body.path);
  try {
    if (body.dir) await mkdir(abs);
    else await writeFile(abs, '', { flag: 'wx' });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw new HubError(409, 'A file or folder with this name already exists');
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new HubError(404, 'Parent folder no longer exists; refresh and try again');
    throw err;
  }
}

export async function deleteProjectEntry(cwd: string, body: DeleteProjectEntryBody): Promise<void> {
  const { abs, info } = await workspaceWritePath(cwd, body.path);
  if (!info) throw new HubError(404, 'File or folder no longer exists; refresh and try again');
  if (info.isDirectory() !== body.dir) throw new HubError(409, 'File type changed; refresh and confirm again');
  if (!info.isFile() && !info.isDirectory() && !info.isSymbolicLink()) throw new HubError(400, 'Only files, folders and symbolic links can be deleted');
  if (info.isDirectory()) {
    // 删除目录前检查整个子树，避免把嵌套仓库的历史或 worktree 的 .git 文件一起删除。
    const dirs = [abs];
    for (const dir of dirs) {
      const entries = await readdir(dir, { withFileTypes: true });
      if (entries.some((entry) => entry.name.toLowerCase() === '.git')) throw new HubError(409, 'This folder contains a Git repository and cannot be deleted here');
      dirs.push(...entries.filter((entry) => entry.isDirectory()).map((entry) => join(dir, entry.name)));
    }
  }
  // rm 不跟随叶子及目录内的符号链接；不改暂存区，Git 仍能显示已跟踪文件的删除。
  await rm(abs, { recursive: body.dir });
}

/** 预览拿到的是绝对路径；只有 cwd 内、非 Git 元数据的文件可编辑，返回相对 cwd 的路径。 */
export async function editablePath(cwd: string, path: string) {
  const root = await realpath(cwd);
  const abs = join(await realpath(dirname(path)), basename(path));
  const rel = relative(root, abs);
  return abs.startsWith(root + sep) && !rel.split(sep).some((part) => part.toLowerCase() === '.git') ? rel : null;
}

export async function saveProjectFile(cwd: string, body: SaveProjectFileBody): Promise<void> {
  const rel = await editablePath(cwd, body.path);
  if (!rel) throw new HubError(400, 'Only files inside the workspace can be edited');
  const { abs, info } = await workspaceWritePath(cwd, rel);
  if (!info?.isFile()) throw new HubError(404, 'File no longer exists or is not a regular file');
  // 与预览读取（output-files）同样用 TextDecoder 解码，BOM 处理一致，否则带 BOM 的文件永远判为冲突
  if (body.expected !== undefined && new TextDecoder().decode(await readFile(abs)) !== body.expected) {
    throw new HubError(409, fileContentConflict);
  }
  await writeFile(abs, body.content);
}

// Darwin 的 O_NOFOLLOW_ANY 对 open 的整条路径生效，Node 仅导出了叶子节点的 O_NOFOLLOW。
const noFollowFlags = constants.O_NONBLOCK | (process.platform === 'darwin' ? 0x20000000 : constants.O_NOFOLLOW);

export async function documentPath(cwd: string, path: string) {
  if (!path.toLowerCase().endsWith('.md')) throw new HubError(400, 'Only .md documents are allowed');
  // 允许 /var 等系统祖先链接，但保留注册目录的最后一段供 no-follow 校验。
  const root = join(await realpath(dirname(cwd)), basename(cwd));
  if (!(await lstat(root)).isDirectory()) throw new HubError(400, 'Workspace root must be a real directory');
  const target = await checkedRelativePath(root, path);
  if (target.info && !target.info.isFile()) throw new HubError(400, 'Expected a regular Markdown file');
  return target;
}

const maxDocumentBytes = 2 * 1024 * 1024;

function documentSnapshot(fd: number) {
  const info = fstatSync(fd, { bigint: true });
  const { dev, ino, ctimeNs, size, nlink } = info;
  if (!info.isFile()) throw new HubError(400, 'Expected a regular Markdown file');
  if (size > maxDocumentBytes) throw new HubError(413, 'Markdown documents must be at most 2 MiB to read');
  const bytes = Buffer.alloc(Number(size) + 1);
  let length = 0;
  while (length < bytes.length) {
    const count = readSync(fd, bytes, length, bytes.length - length, length);
    if (!count) break;
    length += count;
  }
  if (length !== Number(size) || fstatSync(fd, { bigint: true }).ctimeNs !== ctimeNs) throw new HubError(409, 'Document changed while reading');
  return { dev, ino, ctimeNs, nlink, content: bytes.subarray(0, length) };
}

export function readDocument(abs: string) {
  const fd = openSync(abs, constants.O_RDONLY | noFollowFlags);
  try { return documentSnapshot(fd); } finally { closeSync(fd); }
}

function directoryAnchor(fd: number) {
  const { dev, ino } = fstatSync(fd, { bigint: true });
  return process.platform === 'darwin' ? `/.vol/${dev}/${ino}` : `/proc/self/fd/${fd}`;
}

// 每一级都相对于已打开的父目录创建或打开，目录被换成链接时不会沿链接写入。
function openWorkspaceDirectory(root: string, dir: string): number {
  const flags = constants.O_DIRECTORY | noFollowFlags;
  let fd = openSync(root, flags);
  try {
    for (const component of relative(root, dir).split(sep).filter(Boolean)) {
      const child = join(directoryAnchor(fd), component);
      let next: number;
      try {
        next = openSync(child, flags);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        try { mkdirSync(child); } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        }
        next = openSync(child, flags);
      }
      closeSync(fd);
      fd = next;
    }
    return fd;
  } catch (error) { closeSync(fd); throw error; }
}

export function writeDocument(root: string, abs: string, content: string, expected: ReturnType<typeof documentSnapshot> | null) {
  if (expected === null) {
    closeSync(openWorkspaceDirectory(root, dirname(abs)));
    const fd = openSync(abs, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | noFollowFlags);
    try { writeFileSync(fd, content); } finally { closeSync(fd); }
    return;
  }
  const fd = openSync(abs, constants.O_RDWR | noFollowFlags);
  try {
    const current = documentSnapshot(fd);
    if (current.nlink !== 1n || current.dev !== expected.dev || current.ino !== expected.ino ||
        current.ctimeNs !== expected.ctimeNs || !current.content.equals(expected.content)) {
      throw new HubError(409, 'Document changed or linked; review again');
    }
    const data = Buffer.from(content);
    let offset = 0;
    while (offset < data.length) offset += writeSync(fd, data, offset, data.length - offset, offset);
    ftruncateSync(fd, data.length);
  } finally { closeSync(fd); }
}

// 固定父目录直到发布和清理都结束，避免流式写入期间路径被替换为链接。
export async function stageProjectUpload(cwd: string, path: string, stream: Readable & { truncated: boolean }, overwrite: boolean) {
  const { root, abs, info } = await workspaceWritePath(cwd, path);
  if (info && !info.isFile()) throw new HubError(400, 'Only regular files can be replaced');
  if (info && !overwrite) throw new HubError(409, projectUploadConflict);
  const parent = openWorkspaceDirectory(root, dirname(abs));
  const anchor = directoryAnchor(parent);
  const target = join(anchor, basename(abs));
  const temp = join(anchor, '.mindeck-upload-' + randomUUID());
  let created = false;
  const cleanup = async () => {
    try { if (created) await unlink(temp); } finally { closeSync(parent); }
  };
  try {
    const file = await open(temp, 'wx', 0o600);
    created = true;
    try {
      if (overwrite && info) await file.chmod(info.mode & 0o777);
      // multipart 可能在异步路径检查期间就因断线而销毁输入流。
      if (stream.destroyed) throw new HubError(400, 'Upload ended before the file was received');
      await pipeline(stream, file.createWriteStream());
    } finally { await file.close(); }
    if (stream.truncated) throw new HubError(413, 'Files must be at most 256 MiB');
    return {
      cleanup,
      async publish() {
        // 再次核对目标父目录，原位置移动或变为链接时拒绝发布。
        const current = await workspaceWritePath(cwd, path);
        const dir = await lstat(dirname(current.abs), { bigint: true });
        const pinned = fstatSync(parent, { bigint: true });
        if (dir.dev !== pinned.dev || dir.ino !== pinned.ino) throw new HubError(409, 'Upload directory changed');
        if (current.info && !current.info.isFile()) throw new HubError(400, 'Only regular files can be replaced');
        if (overwrite) {
          await rename(temp, target);
          created = false;
        } else {
          try { await link(temp, target); } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new HubError(409, projectUploadConflict);
            throw error;
          }
        }
      },
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
