import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createSkillLibrary } from '../skills';

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'mindeck-skills-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, 'data/skills');
  return { home, root, lib: createSkillLibrary(root, home) };
}

test('CRUD preserves Markdown and extra files and defaults to manual', (t) => {
  const { lib, root } = fixture(t);
  const input = { name: 'example_2', description: 'Labels: "One"\nTwo', content: '\n# Body\n---\n' };
  const created = lib.save(input);
  assert.deepEqual(created, { ...input, trigger: 'manual', extraFileCount: 0, updatedAt: created.updatedAt });
  assert.equal(lib.autoIndex({ roomKind: 'lead', roomId: 'w' }), '');
  mkdirSync(join(root, 'unfinished'));
  assert.equal(lib.inline(['unfinished']), '');
  assert.throws(() => lib.save(input), { statusCode: 409 });
  const dir = join(root, input.name);
  mkdirSync(join(dir, 'references'));
  writeFileSync(join(dir, 'references/note'), 'keep');
  writeFileSync(join(dir, '.DS_Store'), '');
  const updated = lib.save({ ...input, trigger: 'auto' }, input.name);
  assert.equal(updated.extraFileCount, 1);
  assert.equal(lib.list()[0]!.trigger, 'auto');
  assert.deepEqual(lib.get(input.name), updated);
  assert.ok(!('content' in lib.list()[0]!));
  assert.equal(readFileSync(join(dir, 'references/note'), 'utf8'), 'keep');
  lib.remove(input.name);
  assert.deepEqual(lib.list(), []);
  assert.equal(existsSync(dir), false);
  assert.throws(() => lib.get(input.name), { statusCode: 404 });
});

test('managed paths reject traversal and symlinks, including a replaced root', (t) => {
  const { lib, root, home } = fixture(t);
  const input = { name: 'valid', content: 'body', description: '' };
  for (const name of ['../escape', '.', '', 'foo/bar', 'BAD', 'x'.repeat(101), 'local-candidates', '/absolute', 'x\\y', 'x\0y']) {
    assert.throws(() => lib.save({ ...input, name }), { statusCode: 400 });
    assert.throws(() => lib.remove(name), { statusCode: 400 });
    assert.throws(() => lib.get(name), { statusCode: 400 });
  }
  writeFileSync(join(home, 'SKILL.md'), 'private');
  symlinkSync(home, join(root, 'outside'));
  mkdirSync(join(root, 'linked'));
  symlinkSync(join(home, 'SKILL.md'), join(root, 'linked/SKILL.md'));
  for (const name of ['outside', 'linked']) {
    assert.throws(() => lib.get(name), { statusCode: 400 });
    assert.throws(() => lib.save({ ...input, name }, name), { statusCode: 400 });
    assert.throws(() => lib.remove(name), { statusCode: 400 });
  }
  rmSync(root, { recursive: true });
  symlinkSync(home, root);
  assert.throws(() => lib.save(input), { statusCode: 400 });
  assert.equal(readFileSync(join(home, 'SKILL.md'), 'utf8'), 'private');
});

test('local import copies scripts and references, wraps commands and enforces source and size limits', async (t) => {
  const { lib, root, home } = fixture(t);
  const source = join(home, 'shared/pkg');
  const global = join(home, '.agents/skills');
  const commands = join(home, '.claude/commands');
  for (const dir of [global, commands, ...['scripts', 'references', '.git', 'node_modules'].map((d) => join(source, d))]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(source, 'SKILL.md'), '---\r\nname: packaged\r\ndescription: >-\r\n  Multiple\r\n  words\r\ntrigger: auto\r\nextra: [one, two]\r\n---\r\nBody');
  for (const file of ['scripts/run', 'references/example', '.git/config', 'node_modules/dep', '.DS_Store']) writeFileSync(join(source, file), file, { mode: 0o755 });
  symlinkSync(source, join(source, 'scripts/cycle'));
  const entry = join(global, 'link');
  symlinkSync(source, entry);
  symlinkSync('loop', join(global, 'loop'));
  const command = join(commands, 'hello.md');
  writeFileSync(command, '# Hello');
  const found = await lib.candidates();
  assert.deepEqual(found.map((s) => [s.name, s.description, s.extraFileCount, s.alreadyExists]), [['hello', '', 0, false], ['packaged', 'Multiple words', 2, false]]);
  assert.deepEqual((await lib.importLocal({ sourcePaths: [entry, command, join(home, 'other')] })).map((r) => r.status), ['imported', 'imported', 'failed']);
  const skill = lib.get('packaged');
  assert.deepEqual([skill.content, skill.trigger, skill.extraFileCount], ['Body', 'manual', 2]);
  assert.equal(readFileSync(join(skill.dirPath!, 'scripts/run'), 'utf8'), 'scripts/run');
  assert.ok(statSync(join(skill.dirPath!, 'scripts/run')).mode & 0o100);
  for (const file of ['.git', 'node_modules', '.DS_Store', 'scripts/cycle']) assert.equal(existsSync(join(skill.dirPath!, file)), false);
  assert.equal(lib.get('hello').content, '# Hello');
  assert.match(readFileSync(join(root, 'hello/SKILL.md'), 'utf8'), /^---\nname: hello\n/);
  assert.ok((await lib.candidates()).every((c) => c.alreadyExists));
  assert.equal((await lib.importLocal({ sourcePaths: [command] }))[0]!.status, 'skipped');
  writeFileSync(command, '---\n---\nnew body');
  assert.equal((await lib.importLocal({ sourcePaths: [command], overwrite: true }))[0]!.status, 'imported');
  assert.equal(lib.get('hello').content, 'new body');
  truncateSync(join(source, 'scripts/run'), 9 * 1024 * 1024);
  assert.equal((await lib.importLocal({ sourcePaths: [entry], overwrite: true }))[0]!.status, 'failed');
  assert.deepEqual(lib.get('packaged'), skill);
  truncateSync(join(source, 'scripts/run'), 0);
  for (let i = 0; i < 5; i++) {
    const file = join(source, 'references', String(i));
    writeFileSync(file, '');
    truncateSync(file, 7 * 1024 * 1024);
  }
  assert.equal((await lib.importLocal({ sourcePaths: [entry], overwrite: true }))[0]!.status, 'failed');
  assert.deepEqual(lib.get('packaged'), skill);
});
