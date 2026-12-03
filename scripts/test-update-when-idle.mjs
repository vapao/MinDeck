import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);

// 运行真正的 CLI、脱离父进程的 worker 和跨进程锁。Hub、时钟、构建与重启全部在临时目录模拟。
function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mindeck-update-')));
  const path = (name) => join(root, name);
  const write = (name, value = '') => writeFileSync(path(name), value);
  const remove = (name) => rmSync(path(name), { force: true });
  const read = (name) => existsSync(path(name)) ? readFileSync(path(name), 'utf8') : '';
  const status = () => JSON.parse(read('data/update-status.json') || 'null');
  const log = path('data/logs/update-when-idle.log');
  mkdirSync(path('scripts'));
  mkdirSync(path('data'));
  copyFileSync(new URL('./update-when-idle.mjs', import.meta.url), path('scripts/update-when-idle.mjs'));
  write('source', 'v1\n');
  writeFileSync(path('pnpm'), `#!/bin/sh
set -eu
test "$1" = build
cp source artifact
echo "build $(cat artifact)" >> actions
while test -e hold-build; do sleep 0.02; done
`, { mode: 0o755 });
  write('scripts/launchd.sh', `set -eu
test "$1" = restart
echo "restart $(cat artifact)" >> actions
while test -e hold-restart; do sleep 0.02; done
`);
  write('hub.mjs', `
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import timers from 'node:timers/promises';
const now = Date.now;
let elapsed = 0;
Date.now = () => now() + elapsed;
const sleep = timers.setTimeout;
timers.setTimeout = async (ms) => {
  elapsed += ms === 2000 ? 31 * 60_000 : 10_000;
  return sleep(10);
};
syncBuiltinESMExports();
globalThis.fetch = async (url) => {
  if (url === 'http://127.0.0.1:1/api/sessions') {
    appendFileSync('polls', elapsed + '\\n');
    if (existsSync('disconnected')) throw new Error('offline', { cause: { code: 'ECONNREFUSED' } });
    return Response.json(existsSync('busy') ? JSON.parse(readFileSync('busy')) : []);
  }
  if (url === 'http://127.0.0.1:1/api/update-status') {
    const actions = existsSync('actions') ? readFileSync('actions', 'utf8') : '';
    return Response.json({ instanceId: existsSync('old-instance') ? 'old' : String(actions.match(/^restart /gm)?.length ?? 0) });
  }
  throw new Error('Unexpected request: ' + url);
};
`);
  const trigger = async () => (await exec(process.execPath, [path('scripts/update-when-idle.mjs')], {
    cwd: root,
    env: { ...process.env, PATH: root + ':' + process.env.PATH, MINDECK_DB: path('data/test.db'),
      MINDECK_PORT: '1', NODE_OPTIONS: '--import=' + pathToFileURL(path('hub.mjs')).href },
  })).stdout.trim();
  const until = async (check) => {
    const deadline = Date.now() + 5000;
    while (!check()) {
      if (Date.now() >= deadline) assert.fail('Timed out. Worker log:\n' + read('data/logs/update-when-idle.log'));
      await sleep(10);
    }
  };
  t.after(async () => {
    const pid = Number(read('data/update-when-idle.pid'));
    if (pid) {
      try { process.kill(pid); } catch (error) { if (error.code !== 'ESRCH') throw error; }
      remove('hold-build');
      remove('hold-restart');
      await until(() => !existsSync(path('data/update-when-idle.pid')));
    }
    rmSync(root, { recursive: true, force: true });
  });
  const merged = async () => {
    const pid = status().pid;
    assert.equal(await trigger(), `已合并到现有更新，PID ${pid}；取消：kill ${pid}；日志：${log}`);
    assert.equal(status().buildPending, true);
  };
  return { write, remove, read, status, trigger, merged, until };
}

test('并发接管 dead PID，只启动一个 worker；等待超过 30 分钟仍可合并并只构建一次', async (t) => {
  const f = fixture(t);
  const dead = await exec(process.execPath, ['-p', 'process.pid']);
  f.write('data/update-when-idle.pid', dead.stdout.trim());
  f.write('busy', JSON.stringify([{ status: 'idle', backgroundTasks: 1 }]));
  const replies = await Promise.all(Array.from({ length: 6 }, f.trigger));
  const pid = f.status().pid;
  assert.equal(replies.filter((s) => s.startsWith('已安排')).length, 1);
  assert.equal(replies.filter((s) => s.startsWith('已合并')).length, 5);
  assert.ok(replies.every((s) => s.includes(`PID ${pid}；取消：kill ${pid}`)));
  await f.until(() => f.read('polls').includes('1860000\n'));
  await f.merged();
  assert.equal(f.read('actions'), '');
  f.remove('busy');
  await f.until(() => f.status().phase === 'completed');
  assert.equal(f.read('actions'), 'build v1\nrestart v1\n');
});

for (const stage of ['构建中', '构建后等空闲']) {
  test(stage + '多次合并，重新等待空闲并重编一次，最终只重启一次', async (t) => {
    const f = fixture(t);
    f.write('hold-build');
    await f.trigger();
    await f.until(() => f.read('actions') === 'build v1\n');
    f.write('busy', JSON.stringify([{ status: 'running' }]));
    if (stage === '构建后等空闲') {
      f.remove('hold-build');
      await f.until(() => f.status().phase === 'waiting' && !f.status().buildPending);
    }
    f.write('source', 'v2\n');
    await Promise.all([f.merged(), f.merged()]);
    f.remove('hold-build');
    await f.until(() => f.status().phase === 'waiting' && f.status().buildPending);
    await f.until(() => f.read('polls').includes('1860000\n'));
    assert.equal(f.read('actions'), 'build v1\n');
    f.remove('busy');
    await f.until(() => f.status().phase === 'completed');
    assert.equal(f.status().buildPending, false);
    assert.equal(f.read('actions'), 'build v1\nbuild v2\nrestart v2\n');
  });
}

test('已发出重启时再触发，由原 worker 在新实例就绪后处理', async (t) => {
  const f = fixture(t);
  f.write('hold-restart');
  await f.trigger();
  await f.until(() => f.read('actions').includes('restart v1'));
  f.write('source', 'v2\n');
  await f.merged();
  f.remove('hold-restart');
  await f.until(() => f.status().phase === 'completed');
  assert.equal(f.read('actions'), 'build v1\nrestart v1\nbuild v2\nrestart v2\n');
});

test('连续连接失败 60 秒终止，重启后同一实例持续 60 秒也终止', async (t) => {
  const f = fixture(t);
  f.write('disconnected');
  await f.trigger();
  await f.until(() => f.status().phase === 'failed');
  assert.match(f.status().error, /waiting: Reading \/api\/sessions failed: ECONNREFUSED/);
  assert.equal(f.read('polls').trim().split('\n').at(-1), '60000');
  assert.equal(f.read('actions'), '');
  f.remove('disconnected');
  f.write('old-instance');
  await f.trigger();
  await f.until(() => f.status().phase === 'failed');
  assert.match(f.status().error, /restarting: Hub did not become ready within 60 seconds/);
  assert.equal(f.read('actions'), 'build v1\nrestart v1\n');
});
