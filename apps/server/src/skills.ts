import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import { parseDocument, stringify } from 'yaml';
import { globalRoomId, type Session, skillNamePattern, type LocalSkillCandidate, type SkillDetail, type SkillImportBody, type SkillImportResult, type SkillInput, type SkillSummary } from '@mindeck/shared';
import { HubError } from './hub';

const slug = new RegExp(skillNamePattern);
// 静态候选路由占用这个名称，其他名称都要能作为 Fastify 的单个路径参数读取。
const validName = (name: string) => typeof name === 'string' && name !== 'local-candidates' && slug.test(name);
const ignored = new Set(['.git', 'node_modules', '.DS_Store']);
const maxBody = 512 * 1024;
const maxFile = 8 * 1024 * 1024;
const maxTotal = 32 * 1024 * 1024;

function checkName(name: string) {
  if (!validName(name)) throw new HubError(400, 'Invalid or reserved skill name');
}

function parseFile(raw: string, fallback: string): Required<SkillInput> {
  const match = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)(?<=\n)---[ \t]*(?:\r?\n|$)/.exec(raw);
  const plain: Required<SkillInput> = { name: fallback, description: '', trigger: 'manual', content: raw };
  if (!match) return plain;
  const doc = parseDocument(match[1]!);
  if (doc.errors.length) return plain;
  const name = doc.get('name');
  const description = doc.get('description');
  return {
    name: typeof name === 'string' ? name : fallback,
    description: typeof description === 'string' ? description : '',
    trigger: doc.get('trigger') === 'auto' ? 'auto' : 'manual',
    content: raw.slice(match[0].length),
  };
}

function render(input: SkillInput) {
  checkName(input.name);
  if (typeof input.description !== 'string' || typeof input.content !== 'string' || (input.trigger !== undefined && !['manual', 'auto'].includes(input.trigger))) {
    throw new HubError(400, 'Invalid skill fields');
  }
  const raw = '---\n' + stringify({ name: input.name, description: input.description, trigger: input.trigger ?? 'manual' }) + '---\n' + input.content;
  if (Buffer.byteLength(raw) > maxBody) throw new HubError(413, 'SKILL.md exceeds 512 KiB');
  return raw;
}

function countExtras(dir: string, root = dir): number {
  return readdirSync(dir, { withFileTypes: true }).reduce((count, e) => {
    if (e.name === '.DS_Store' || (dir === root && e.name === 'SKILL.md')) return count;
    return count + (e.isDirectory() ? countExtras(join(dir, e.name), root) : 1);
  }, 0);
}

export function createSkillLibrary(directory: string, home = homedir()) {
  mkdirSync(directory, { recursive: true });
  if (!lstatSync(directory).isDirectory()) throw new HubError(400, 'Skills root must be a real directory');
  const root = realpathSync(directory);
  const metadata = new Map<string, { version: string; description: string; trigger: SkillSummary['trigger'] }>();

  function checkedRoot() {
    if (realpathSync(root) !== root) throw new HubError(400, 'Skills root has changed');
    return root;
  }

  function target(name: string) {
    checkName(name);
    const dir = join(checkedRoot(), name);
    const info = lstatSync(dir, { throwIfNoEntry: false });
    if (info && !info.isDirectory()) throw new HubError(400, 'Skill must be a real directory');
    return { dir, exists: !!info };
  }

  function document(name: string) {
    const { dir } = target(name);
    const file = join(dir, 'SKILL.md');
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (!info) throw new HubError(404, 'Skill not found');
    if (!info.isFile()) throw new HubError(400, 'SKILL.md must be a regular file');
    if (info.size > maxBody) throw new HubError(413, 'SKILL.md exceeds 512 KiB');
    return { dir, file, info };
  }

  function get(name: string): SkillDetail {
    const { dir, file, info } = document(name);
    const extraFileCount = countExtras(dir);
    return { ...parseFile(readFileSync(file, 'utf8'), name), name, extraFileCount, updatedAt: info.mtime.toISOString(), ...(extraFileCount && { dirPath: dir }) };
  }

  function hasDocument(name: string) {
    if (!validName(name)) return false;
    const dir = join(checkedRoot(), name);
    return lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() &&
      lstatSync(join(dir, 'SKILL.md'), { throwIfNoEntry: false })?.isFile();
  }

  function catalog() {
    return readdirSync(checkedRoot()).filter(hasDocument).sort().map((name) => {
      const { file, info } = document(name);
      const version = info.ino + '/' + info.ctimeMs;
      let meta = metadata.get(name);
      if (meta?.version !== version) {
        const { description, trigger } = parseFile(readFileSync(file, 'utf8'), name);
        meta = { version, description, trigger };
        metadata.set(name, meta);
      }
      return { name, description: meta.description, trigger: meta.trigger, updatedAt: info.mtime.toISOString() };
    });
  }

  function save(input: SkillInput, existing?: string) {
    const raw = render(input);
    const { dir, exists } = target(existing ?? input.name);
    if (existing !== undefined) {
      if (existing !== input.name) throw new HubError(400, 'Skill name cannot change');
      document(existing);
    } else {
      if (exists) throw new HubError(409, 'Skill already exists');
      mkdirSync(dir);
    }
    const tmp = join(dir, '.' + randomUUID());
    try {
      writeFileSync(tmp, raw, { flag: 'wx' });
      renameSync(tmp, join(dir, 'SKILL.md'));
    } catch (error) {
      rmSync(existing === undefined ? dir : tmp, { recursive: existing === undefined, force: true });
      throw error;
    }
    return get(input.name);
  }

  async function candidates(): Promise<LocalSkillCandidate[]> {
    const result: LocalSkillCandidate[] = [];
    for (const source of ['.agents/skills', '.claude/skills', '.claude/commands', '.gemini/skills', '.gemini/config/skills']) {
      const base = resolve(home, source);
      const entries = await readdir(base, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
        if (['ENOENT', 'ELOOP', 'ENOTDIR'].includes(err.code ?? '')) return [];
        throw err;
      });
      for (const entry of entries) {
        if (entry.name.startsWith('.') || ignored.has(entry.name)) continue;
        const sourcePath = join(base, entry.name);
        // 全局目录及入口常链接到共享技能库。只解析入口，子树里的链接不跟随。
        const path = await realpath(sourcePath).catch((err: NodeJS.ErrnoException) => {
          if (err.code === 'ELOOP' || err.code === 'ENOENT') return undefined;
          throw err;
        });
        if (!path) continue;
        const directory = (await stat(path)).isDirectory();
        if (!directory && !(source.endsWith('/commands') && entry.name.endsWith('.md'))) continue;
        const file = directory ? join(path, 'SKILL.md') : path;
        const info = lstatSync(file, { throwIfNoEntry: false });
        if (!info?.isFile() || info.size > maxBody) continue;
        const { name, description } = parseFile(await readFile(file, 'utf8'), directory ? entry.name : basename(entry.name, '.md'));
        if (!validName(name)) continue;
        let extraFileCount = 0;
        if (directory) for await (const e of walkExtras(path)) { if (!e.directory) extraFileCount++; }
        result.push({ name, description, source: '~/' + source, sourcePath, extraFileCount, alreadyExists: target(name).exists });
      }
    }
    return result.sort((a, b) => a.name.localeCompare(b.name) || a.source.localeCompare(b.source));
  }

  async function importLocal({ sourcePaths, overwrite }: SkillImportBody) {
    const available = new Map((await candidates()).map((c) => [c.sourcePath, c]));
    const results: SkillImportResult[] = [];
    for (const sourcePath of new Set(sourcePaths)) {
      const c = available.get(sourcePath);
      if (!c) { results.push({ sourcePath, status: 'failed', message: 'Unknown local candidate' }); continue; }
      const { dir, exists } = target(c.name);
      if (exists && !overwrite) { results.push({ sourcePath, status: 'skipped' }); continue; }
      const stage = mkdtempSync(join(root, '.import-'));
      try {
        const path = await realpath(sourcePath);
        const folder = (await stat(path)).isDirectory();
        const file = folder ? join(path, 'SKILL.md') : path;
        const info = await lstat(file);
        if (!info.isFile() || info.size > maxBody) throw new HubError(400, 'Invalid or oversized SKILL.md');
        const raw = parseFile(await readFile(file, 'utf8'), c.name);
        const dest = join(stage, 'new');
        mkdirSync(dest);
        writeFileSync(join(dest, 'SKILL.md'), render({ ...raw, name: c.name, trigger: 'manual' }));
        let total = info.size;
        if (folder && (root === path || root.startsWith(path + sep))) throw new HubError(400, 'Import source contains the managed library');
        if (folder) {
          for await (const e of walkExtras(path)) {
            const out = join(dest, e.rel);
            if (e.directory) { await mkdir(out); continue; }
            const file = join(path, e.rel);
            const info = await lstat(file);
            total += info.size;
            if (!info.isFile() || info.size > maxFile || total > maxTotal) throw new HubError(413, 'Import exceeds 8 MiB per file or 32 MiB total');
            await copyFile(file, out);
            await chmod(out, info.mode & 0o777);
          }
        }
        const current = target(c.name);
        if (current.exists && !overwrite) { results.push({ sourcePath, status: 'skipped' }); continue; }
        if (current.exists) {
          document(c.name);
          renameSync(dir, join(stage, 'old'));
        }
        try { renameSync(dest, dir); }
        catch (err) {
          if (current.exists) renameSync(join(stage, 'old'), dir);
          throw err;
        }
        results.push({ sourcePath, status: 'imported' });
      } catch (err) { results.push({ sourcePath, status: 'failed', message: (err as Error).message }); }
      finally { rmSync(stage, { recursive: true, force: true }); }
    }
    return results;
  }

  return {
    get, save, candidates, importLocal,
    list: (): SkillSummary[] => catalog().map((s) => ({ ...s, extraFileCount: countExtras(join(root, s.name)) })),
    remove(name: string) { const { dir } = document(name); rmSync(dir, { recursive: true }); metadata.delete(name); },
    inline(names: string[]) {
      return [...new Set(names)].flatMap((name) => {
        if (!hasDocument(name)) return [];
        const skill = get(name);
        return [`[MinDeck skill: ${name}]\n${skill.dirPath ? 'Directory: ' + skill.dirPath + '\n' : ''}${skill.content}\n[/MinDeck skill: ${name}]`];
      }).join('\n\n');
    },
    autoIndex({ roomKind, roomId }: Pick<Session, 'roomKind' | 'roomId'>) {
      const lead = roomKind === 'lead';
      if (roomKind === 'advisor' || (lead && roomId === globalRoomId)) return '';
      const auto = catalog().filter((s) => s.trigger === 'auto');
      if (!auto.length) return '';
      return ['When a skill matches the task, call get_skill({name}) for its instructions.' + (lead ? ' Pass skill names to workers with room_dispatch(skills).' : ''),
        ...auto.map((s) => s.name + ': ' + s.description.replace(/\s+/g, ' '))].join('\n');
    },
  };
}

async function* walkExtras(root: string, rel = ''): AsyncGenerator<{ rel: string; directory: boolean }> {
  for (const e of await readdir(join(root, rel), { withFileTypes: true })) {
    if (ignored.has(e.name) || (!rel && e.name === 'SKILL.md') || (!e.isDirectory() && !e.isFile())) continue;
    const child = join(rel, e.name);
    yield { rel: child, directory: e.isDirectory() };
    if (e.isDirectory()) yield* walkExtras(root, child);
  }
}
export type SkillLibrary = ReturnType<typeof createSkillLibrary>;
