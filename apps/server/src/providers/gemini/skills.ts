import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseDocument } from 'yaml';
import type { PermissionMode } from '@mindeck/shared';

// ACP 将控制命令和 skill 都叫作 command；有同名 SKILL.md 也不能把 $compact 等转成控制命令。
const controls = new Set(['goal', 'compact', 'schedule', 'browser', 'plan', 'grill-me', 'learn']);
async function readSkills(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return [];
    throw e;
  });
  const skills: string[] = [];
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
      skills.push(name);
    }
  }
  return skills;
}

export async function hasGeminiSkill(cwd: string, permissionMode: PermissionMode, name: string): Promise<boolean> {
  const root = join(homedir(), '.gemini');
  const profile = join(root, 'mindeck-' + permissionMode);
  const catalogs = await Promise.all([
    readSkills(join(profile, 'skills')), readSkills(join(root, 'skills')), readSkills(join(cwd, '.agents/skills')),
    readSkills(join(root, 'config/skills')), readSkills(join(profile, 'builtin/skills')),
  ]);
  return catalogs.some((skills) => skills.includes(name));
}
