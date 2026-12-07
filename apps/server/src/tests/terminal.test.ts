import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { TerminalOutput } from '@mindeck/shared';
import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import { HubError } from '../hub';
import { createTerminals } from '../terminals';
import { registerTerminalRoute } from '../terminal-route';

async function waitFor(check: () => boolean) {
  for (let i = 0; i < 250 && !check(); i++) await delay(10);
  assert.ok(check());
}

function useSh(t: TestContext) {
  const previous = process.env.SHELL;
  process.env.SHELL = '/bin/sh';
  t.after(() => {
    if (previous) process.env.SHELL = previous;
    else delete process.env.SHELL;
  });
}

test('real login PTY shares cwd, size and scrollback across clients and terminates on close', { timeout: 15000 }, async t => {
  useSh(t);
  const root = await realpath(await mkdtemp(join(tmpdir(), 'mindeck-pty-')));
  const app = Fastify();
  await app.register(websocket);
  const manager = registerTerminalRoute(app, id => {
    assert.equal(id, 'project');
    return root;
  });
  t.after(async () => {
    await manager.close();
    await app.close();
    await rm(root, { recursive: true });
  });
  const list = async () => (await app.inject({ url: '/api/terminals' })).json();
  assert.deepEqual(await list(), { workspaceIds: [] });
  let output = '';
  let exited = false;
  const receive = (msg: TerminalOutput) => {
    if (msg.type === 'data') output += msg.data;
    if (msg.type === 'exit') exited = true;
    if (msg.type === 'reset') output = '';
  };
  const first = manager.attach('project', receive);
  first.receive({ type: 'resize', cols: 112, rows: 35 });
  first.receive({ type: 'input', data: 'pwd; stty size; echo shell=$$\n' });
  await waitFor(() => output.includes(root) && /35 112/.test(output) && /shell=\d+/.test(output));
  const pid = Number(output.match(/shell=(\d+)/)![1]);
  first.detach();
  assert.deepEqual(await list(), { workspaceIds: ['project'] });
  output = '';
  const next = manager.attach('project', receive);
  assert.ok(output.includes('shell=' + pid));
  const restarted = next.receive({ type: 'restart' });
  await next.receive({ type: 'input', data: 'echo new=$$\n' });
  await restarted;
  await waitFor(() => /new=\d+/.test(output));
  const newPid = Number(output.match(/new=(\d+)/)![1]);
  assert.notEqual(newPid, pid);
  await next.receive({ type: 'close' });
  assert.equal(exited, true);
  assert.deepEqual(await list(), { workspaceIds: [] });
  exited = false;
  manager.attach('project', receive).receive({ type: 'input', data: 'exit\n' });
  await waitFor(() => exited);
  assert.deepEqual(await list(), { workspaceIds: [] });
});

test('restart, close and shutdown reap the PTY and independent job groups without touching another terminal', { timeout: 15000 }, async t => {
  useSh(t);
  const manager = createTerminals(() => tmpdir());
  t.after(() => manager.close());
  const groupOf = (pid: number) => Number(execFileSync('/bin/ps', ['-p', String(pid), '-o', 'pgid='], { encoding: 'utf8' }));
  const assertGone = (pid: number) => assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, `PID ${pid} still exists`);

  async function launch(id: string) {
    let output = '';
    const client = manager.attach(id, event => { if (event.type === 'data') output += event.data; });
    // 作业控制为后台 sh 建组；自报 PID 后 exec 的 sleep 继承忽略信号的设置。
    await client.receive({ type: 'input', data: `set -m; echo shell=$$; sh -c 'trap "" HUP TERM; echo job=$$; exec sleep 120' &\n` });
    await waitFor(() => /job=\d+/.test(output));
    const shell = Number(output.match(/shell=(\d+)/)![1]);
    const job = Number(output.match(/job=(\d+)/)![1]);
    assert.notEqual(groupOf(shell), groupOf(job));
    return { client, shell, job };
  }

  const other = await launch('other');
  const first = await launch('project');
  let resets = 0;
  const observer = manager.attach('project', event => {
    if (event.type === 'reset') {
      resets++;
      assertGone(first.shell);
      assertGone(first.job);
    }
  });
  await first.client.receive({ type: 'restart' });
  assert.equal(resets, 1);
  observer.detach();
  const next = await launch('project');
  assert.notEqual(next.shell, first.shell);
  await next.client.receive({ type: 'close' });
  assertGone(next.shell);
  assertGone(next.job);
  assert.deepEqual(manager.runningWorkspaceIds(), ['other']);
  process.kill(other.shell, 0);
  process.kill(other.job, 0);
  await manager.close();
  assertGone(other.shell);
  assertGone(other.job);
});

test('terminal handshake checks browser Origin and the workspace allowlist before spawning', async t => {
  const app = Fastify();
  await app.register(websocket);
  const terminals = registerTerminalRoute(app, () => { throw new HubError(404, 'Workspace not found'); });
  t.after(async () => { await terminals.close(); await app.close(); });
  await app.ready();
  const path = '/ws/terminal?workspaceId=missing';
  const host = 'localhost:8004';
  await assert.rejects(app.injectWS(path, { headers: { host, origin: 'https://other.example' } }), /403/);
  await assert.rejects(app.injectWS(path, { headers: { host, origin: 'null' } }), /403/);
  await assert.rejects(app.injectWS(path, { headers: { host, origin: 'http://' + host } }), /404/);
});
