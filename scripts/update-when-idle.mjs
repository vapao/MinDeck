import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';

const root = resolve(import.meta.dirname, '..');
const log = resolve(root, 'data/logs/update-when-idle.log');
const dataDir = dirname(process.env.MINDECK_DB ?? resolve(root, 'data/mindeck.db'));
const statusPath = resolve(dataDir, 'update-status.json');
const lockPath = resolve(dataDir, 'update-when-idle.pid');

if (process.argv[2] !== '--worker') {
  mkdirSync(resolve(root, 'data/logs'), { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const fd = openSync(log, 'a');
  // 脱离调用方进程组，Agent 本轮结束后仍能继续等空闲并重启 Hub。
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--worker'], {
    cwd: root, detached: true, stdio: ['ignore', fd, fd, 'ipc'],
  });
  closeSync(fd);
  child.on('error', (error) => { throw error; });
  // 收到已安排或已合并的确认后，调用方即可结束本轮。
  child.once('message', (message) => {
    console.log(`${message}；日志：${log}`);
    child.disconnect();
    child.unref();
  });
  child.once('exit', (code, signal) => { if (code || signal) process.exitCode = code ?? 1; });
} else {
  await worker();
}

async function worker() {
  // 只在同步读写 PID / 状态的临界区持有 SQLite 文件锁，进程崩溃时由系统释放。
  // 单独使用一个文件，排队、构建和重启均不锁住 Hub 数据库。
  const guard = new DatabaseSync(resolve(dataDir, 'update-when-idle.guard.sqlite'));
  guard.exec('PRAGMA busy_timeout = 5000');
  const exclusive = (fn) => {
    guard.exec('BEGIN IMMEDIATE');
    try { return fn(); }
    finally { guard.exec('ROLLBACK'); }
  };
  const baseUrl = `http://127.0.0.1:${process.env.MINDECK_PORT ?? 8004}`;
  const status = { id: randomUUID(), pid: process.pid, requestedAt: new Date().toISOString() };
  const report = (message) => console.log(`[${new Date().toISOString()} PID ${process.pid}] ${message}`);
  const readStatus = () => JSON.parse(readFileSync(statusPath, 'utf8'));
  const writeStatus = (value) => {
    writeFileSync(`${statusPath}.tmp`, JSON.stringify({ ...value, updatedAt: new Date().toISOString() }));
    renameSync(`${statusPath}.tmp`, statusPath);
  };
  let phase = 'waiting';
  const save = (nextPhase, buildPending, error) => {
    phase = nextPhase;
    writeStatus({ ...status, phase, buildPending, ...(error ? { error } : {}) });
    if (phase === 'completed' || phase === 'failed') rmSync(lockPath);
  };
  const owner = exclusive(() => {
    let pid;
    try {
      pid = Number(readFileSync(lockPath, 'utf8'));
      if (pid > 0 && pid !== process.pid) {
        process.kill(pid, 0);
      } else {
        pid = undefined;
      }
    } catch (error) {
      if (error.code === 'ESRCH') report(`接管已退出的更新进程 PID ${pid}`);
      else if (error.code !== 'ENOENT') throw error;
      pid = undefined;
    }
    if (pid) {
      const current = readStatus();
      if (!current.buildPending) {
        writeStatus({ ...current, buildPending: true });
        report(`已为 PID ${pid} 标记重编`);
      }
      return pid;
    }
    writeFileSync(lockPath, String(process.pid));
    save('waiting', true);
    return process.pid;
  });
  const message = `${owner === process.pid ? '已安排空闲后更新' : '已合并到现有更新'}，PID ${owner}；取消：kill ${owner}`;
  report(message);
  process.send?.(message);
  if (owner !== process.pid) {
    guard.close();
    return;
  }
  const cancel = () => {
    exclusive(() => save('failed', false, 'Update cancelled'));
    report('更新已取消');
    process.exit(143);
  };
  process.once('SIGTERM', cancel);
  const readHub = async (path, until = Date.now() + 60_000) => {
    while (true) {
      try {
        const response = await fetch(`${baseUrl}${path}`, { signal: AbortSignal.timeout(Math.max(1, Math.min(3000, until - Date.now()))) });
        // 首次部署时旧 Hub 尚无状态接口；重启后的就绪检查仍须拿到有效实例 ID。
        if (path === '/api/update-status' && response.status === 404) return null;
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return await response.json();
      } catch (error) {
        const reason = error.cause?.code ?? error.name;
        const reconnectable = ['ECONNREFUSED', 'ECONNRESET', 'UND_ERR_SOCKET'].includes(reason) || error.name === 'TimeoutError';
        if (!reconnectable || Date.now() >= until) {
          throw new Error(`Reading ${path} failed: ${error.cause?.code ?? error.message}`, { cause: error });
        }
        report(`Hub 暂时不可访问（${path}: ${reason}），等待重连`);
        await setTimeout(1000);
      }
    }
  };
  const waitUntilIdle = async () => {
    while (true) {
      const sessions = await readHub('/api/sessions');
      // 后台任务跑在 Provider 子进程里，重启会把它连同之后的自动唤醒一起杀掉
      if (sessions.every((session) => (session.status === 'idle' || session.status === 'error') && !session.backgroundTasks)) return;
      await setTimeout(2000);
    }
  };
  const run = (command, args) => new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: root, stdio: 'inherit' });
    child.once('error', reject);
    child.once('exit', (code, signal) => code === 0 ? resolve() : reject(new Error(`${command} failed: ${signal ?? code}`)));
  });

  // buildPending 在构建开始时消费。检查标记和进入下一阶段必须与合并请求互斥。
  const advanceOrRebuild = (nextPhase, buildError) => exclusive(() => {
    if (readStatus().buildPending) {
      save('waiting', true);
      report('有合并的更新请求，重新等待空闲后构建');
      return true;
    }
    if (buildError) throw buildError;
    save(nextPhase, false);
    return false;
  });
  const waitForRestart = async (previousInstance) => {
    const readyDeadline = Date.now() + 60_000;
    while (Date.now() < readyDeadline) {
      const current = await readHub('/api/update-status', readyDeadline);
      if (typeof current?.instanceId === 'string' && current.instanceId !== previousInstance) return;
      await setTimeout(1000);
    }
    throw new Error('Hub did not become ready within 60 seconds after restart');
  };

  try {
    while (true) {
      report('等待所有会话和后台任务空闲后构建，无等待时限');
      await waitUntilIdle();
      exclusive(() => save('building', false));
      report('开始构建前端');
      let buildError;
      try { await run('pnpm', ['build']); }
      catch (error) { buildError = error; report(inspect(error)); }
      if (advanceOrRebuild('waiting', buildError)) continue;

      report('构建完成，等待所有会话和后台任务空闲后重启');
      const previousInstance = (await readHub('/api/update-status'))?.instanceId ?? null;
      await waitUntilIdle();
      if (advanceOrRebuild('restarting')) continue;
      report('会话空闲，重启 Hub');
      await run('/bin/zsh', [resolve(root, 'scripts/launchd.sh'), 'restart']);
      await waitForRestart(previousInstance);
      // 已进入重启阶段后才到达的请求，要在新 Hub 就绪后再跑一轮。
      if (!advanceOrRebuild('completed')) break;
    }
    report('更新完成，新 Hub 已就绪');
  } catch (error) {
    exclusive(() => save('failed', false, `${phase}: ${error.message}`));
    report(inspect(error, { depth: 5 }));
    process.exitCode = 1;
  } finally {
    process.off('SIGTERM', cancel);
    guard.close();
  }
}
