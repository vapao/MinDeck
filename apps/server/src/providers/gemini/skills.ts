import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseDocument } from 'yaml';
import type { PermissionMode } from '@mindeck/shared';

// ACP 将控制命令和 skill 都叫作 command；有同名 SKILL.md 也不能把 $compact 等转成控制命令。
const controls = new Set(['goal', 'compact', 'schedule', 'browser', 'plan', 'grill-me', 'learn']);
export type NativeSkills = { name: string; description: string }[];
export const geminiCommands = new Map<string, NativeSkills>();

async function readSkills(dir: string): Promise<NativeSkills> {
  const entries = await readdir(dir, { withFileTypes: true }).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return [];
    throw e;
  });
  const skills: NativeSkills = [];
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const file = await readFile(join(dir, entry.name, 'SKILL.md'), 'utf8').catch((e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return '';
      throw e;
    });
    const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(file);
    if (!header) continue;
    const meta = parseDocument(header[1]!);
    if (meta.errors.length) continue;
    const name = meta.get('name');
    const description = meta.get('description');
    if (typeof name === 'string' && /^[\w-]+$/.test(name) && !controls.has(name) && typeof description === 'string' && meta.get('disable-slash-command') !== true) {
      skills.push({ name, description });
    }
  }
  return skills;
}

export async function listGeminiSkills(cwd: string, permissionMode: PermissionMode, nativeId?: string | null): Promise<NativeSkills> {
  const root = join(homedir(), '.gemini');
  const profile = join(root, 'mindeck-' + permissionMode);
  const published = nativeId ? geminiCommands.get(nativeId) : undefined;
  const [profileSkills, shared, project, config, bundled] = await Promise.all([
    readSkills(join(profile, 'skills')), readSkills(join(root, 'skills')), readSkills(join(cwd, '.agents/skills')),
    readSkills(join(root, 'config/skills')), readSkills(join(profile, 'builtin/skills')),
  ]);
  // 首条消息前不启动 ACP 探测：session/new 即使不发消息也会留下原生历史。
  // 1.5.15 的磁盘目录包含仅供 IDE 的内置 skill，空会话只展示已验证能手动调用的三项。
  const candidates = [...profileSkills, ...shared, ...project, ...config, ...bundled.filter((s) => published || ['agy-customizations', 'antigravity-guide', 'run-workflow'].includes(s.name))];
  if (published) return published.filter((c) => candidates.some((s) => s.name === c.name));
  return candidates.filter((s, i) => candidates.findIndex((v) => v.name === s.name) === i);
}
