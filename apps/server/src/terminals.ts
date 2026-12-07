import { execFile } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { accessSync, constants } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import * as pty from 'node-pty';
import type { TerminalInput, TerminalOutput } from '@mindeck/shared';

const maxHistory = 64 * 1024;
type Send = (event: TerminalOutput) => void;

function spawnShell(cwd: string, cols: number, rows: number) {
  if (process.platform === 'darwin') {
    const root = dirname(createRequire(import.meta.url).resolve('node-pty/package.json'));
    accessSync(join(root, 'prebuilds', 'darwin-' + process.arch, 'spawn-helper'), constants.X_OK);
  }
  return pty.spawn(process.env.SHELL || '/bin/zsh', ['-l'], { cwd, name: 'xterm-256color', cols, rows, env: process.env });
}

const exec = promisify(execFile);

async function processTable() {
  const { stdout } = await exec('/bin/ps', ['-A', '-o', 'pid=,ppid=,pgid=,tty=,stat=,lstart='], { timeout: 1500 });
  return stdout.trim().split('\n').map(line => {
    const [pid, parent, group, tty, state, ...start] = line.trim().split(/\s+/);
    return { pid: Number(pid), parent: Number(parent), group: Number(group), tty, state, start: start.join(' ') };
  });
}

// shell 收到 HUP 后可能先退出，余下的作业会失去 tty 并由 init 接管。
// 记住已确认的组和进程启动时间，宽限期后重新查表，只向仍归属该终端的 PID 发信号。
function createShellStop(shell: pty.IPty) {
  const known = new Map<number, string>();
  const groups = new Set<number>();
  const members = async () => {
    const rows = await processTable();
    const root = rows.find(row => row.pid === shell.pid && row.parent === process.pid &&
      (!known.has(shell.pid) || known.get(shell.pid) === row.start));
    // spawn-helper 完成 setsid 前可能仍在 Hub 的进程组 / tty。
    const tty = root && root.group === root.pid && !root.tty.startsWith('?') ? root.tty : undefined;
    for (const row of rows) {
      if (row.pid === row.group && known.get(row.pid) !== row.start) groups.delete(row.group);
    }
    const owned = new Set(rows.filter(row => row === root || row.tty === tty ||
      known.get(row.pid) === row.start || groups.has(row.group)).map(row => row.pid));
    let size;
    do {
      size = owned.size;
      for (const row of rows) if (owned.has(row.parent)) owned.add(row.pid);
    } while (owned.size !== size);
    const jobs = rows.filter(row => owned.has(row.pid));
    for (const job of jobs) {
      known.set(job.pid, job.start);
      if (job.tty === tty || job.pid === job.group) groups.add(job.group);
    }
    return jobs;
  };

  return async () => {
    let jobs = await members();
    const deadline = Date.now() + 2000;
    let signal: NodeJS.Signals = 'SIGHUP';
    while (jobs.length) {
      for (const job of jobs) {
        if (job.state.startsWith('Z')) continue; // 已退出，等待系统回收 PID。
        try { process.kill(job.pid, signal); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
      }
      await delay(signal === 'SIGHUP' ? 200 : 20);
      jobs = await members();
      if (jobs.length && Date.now() >= deadline) throw new Error('Terminal jobs did not exit');
      signal = 'SIGKILL';
    }
  };
}

export function createTerminals(workspaceCwd: (id: string) => string) {
  type Session = {
    shell: pty.IPty; history: Buffer; clients: Set<Send>; cols: number; rows: number;
    stopShell: () => Promise<void>; stopping?: Promise<void>; restart?: boolean;
  };
  const sessions = new Map<string, Session>();
  const broadcast = (session: Session, event: TerminalOutput) => {
    for (const send of session.clients) send(event);
  };
  function start(id: string, cwd: string, clients: Set<Send>, cols: number, rows: number) {
    const shell = spawnShell(cwd, cols, rows);
    const session: Session = { shell, clients, cols, rows, history: Buffer.alloc(0), stopShell: createShellStop(shell) };
    sessions.set(id, session);
    shell.onData(data => {
      if (sessions.get(id) !== session || session.stopping) return;
      const bytes = Buffer.concat([session.history, Buffer.from(data)]);
      session.history = bytes.subarray(Math.max(0, bytes.length - maxHistory));
      broadcast(session, { type: 'data', data });
    });
    shell.onExit(({ exitCode }) => {
      if (sessions.get(id) !== session || session.stopping) return;
      sessions.delete(id);
      broadcast(session, { type: 'exit', code: exitCode });
    });
    return session;
  }
  function stop(id: string, restart = false) {
    const session = sessions.get(id);
    if (!session) return;
    if (session.stopping) {
      if (!restart) session.restart = false;
      return session.stopping;
    }
    session.restart = restart;
    session.stopping = session.stopShell().then(() => {
      sessions.delete(id);
      if (session.restart) {
        try {
          start(id, workspaceCwd(id), session.clients, session.cols, session.rows);
        } catch (error) {
          broadcast(session, { type: 'exit', code: 137 });
          throw error;
        }
        broadcast(session, { type: 'reset' });
      } else {
        broadcast(session, { type: 'exit', code: 137 });
      }
    }).finally(() => { session.stopping = undefined; });
    return session.stopping;
  }
  return {
    runningWorkspaceIds: () => [...sessions.keys()],
    attach(id: string, send: Send) {
      const cwd = workspaceCwd(id);
      const initial = sessions.get(id) ?? start(id, cwd, new Set(), 80, 24);
      const clients = initial.clients;
      clients.add(send);
      send({ type: 'data', data: initial.history.toString() });
      return {
        detach: () => clients.delete(send),
        async receive(msg: TerminalInput) {
          let session = sessions.get(id);
          if (!session || session.clients !== clients) return;
          if (msg.type === 'close' || msg.type === 'restart') return stop(id, msg.type === 'restart');
          if (session.stopping) {
            await session.stopping;
            session = sessions.get(id);
            if (!session || session.clients !== clients) return;
          }
          switch (msg.type) {
            case 'input': session.shell.write(msg.data); break;
            case 'resize':
              session.shell.resize(msg.cols, msg.rows);
              session.cols = msg.cols;
              session.rows = msg.rows;
              break;
            case 'clear':
              session.history = Buffer.alloc(0);
              broadcast(session, { type: 'reset' });
              break;
          }
        },
      };
    },
    stop,
    async close() {
      const results = await Promise.allSettled([...sessions.keys()].map(id => stop(id)));
      const failed = results.find(result => result.status === 'rejected');
      if (failed) throw failed.reason;
    },
  };
}
