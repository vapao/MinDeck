import { mock, test } from 'node:test';
import childProcess from 'node:child_process';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProviderOutput } from '@mindeck/shared';
import { codexPolicy, shutdownCodex, startCodexSession, verifyCodexPolicy } from './codex';

test('ordinary Codex sessions require the user as approvals reviewer', () => {
  for (const mode of ['approval', 'bypass'] as const) {
    const policy = codexPolicy(mode, false);
    const sandbox = mode === 'approval'
      ? { type: 'workspaceWrite' as const, writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false }
      : { type: 'dangerFullAccess' } as const;
    assert.throws(() => verifyCodexPolicy(policy, { approvalPolicy: policy.approvalPolicy, sandbox, approvalsReviewer: 'auto_review' }), /approvalsReviewer=auto_review/);
  }
});

test('Codex honors model and sandbox settings on start and resume, and refuses a different model', { timeout: 10_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mindeck-model-'));
  writeFileSync(join(dir, 'codex'), String.raw`#!/usr/bin/env node
const { createInterface } = require('node:readline');
const { appendFileSync } = require('node:fs');
const { join } = require('node:path');
const send = (m) => process.stdout.write(JSON.stringify(m) + '\n');
let count = 0;
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  appendFileSync(join(__dirname, 'requests.jsonl'), line + '\n');
  if (m.method === 'initialize') send({ id: m.id, result: {} });
  if (m.method === 'config/read') send({ id: m.id, result: { config: { mcp_servers: {} } } });
  if (m.method === 'thread/start' || m.method === 'thread/resume') send({ id: m.id, result: {
    thread: { id: m.params.threadId ?? 'thread-' + ++count },
    model: m.params.threadId === 'reject-model' ? 'gpt-6-sol' : m.params.model ?? 'gpt-6-sol',
    approvalPolicy: m.params.approvalPolicy, approvalsReviewer: m.params.approvalsReviewer,
    sandbox: { type: { 'workspace-write': 'workspaceWrite', 'read-only': 'readOnly', 'danger-full-access': 'dangerFullAccess' }[m.params.sandbox] }
  } });
  if (m.method === 'turn/start') {
    const turn = { id: 'turn-' + ++count, status: 'completed', error: null, durationMs: 0 };
    send({ id: m.id, result: { turn } });
    send({ method: 'turn/completed', params: { threadId: m.params.threadId, turn } });
  }
});
`, { mode: 0o755 });
  const spawn = childProcess.spawn;
  const mockedSpawn = mock.method(childProcess, 'spawn', (command: string, args: readonly string[], options: childProcess.SpawnOptions) => {
    assert.equal(command, process.execPath);
    assert.deepEqual(args, [createRequire(import.meta.url).resolve('@openai/codex/bin/codex.js'), 'app-server', '--enable', 'default_mode_request_user_input']);
    return spawn(process.execPath, [join(dir, 'codex')], options);
  });
  syncBuiltinESMExports();
  try {
    for (const options of [
      { model: 'gpt-6.3-astra', effort: 'persistent', sessionInstructions: 'Use plain English.', roomKind: 'scout' as const },
      { model: 'gpt-6.3-astra', effort: 'persistent', resume: 'existing-thread', sessionInstructions: 'Use plain English.', roomKind: 'scout' as const },
      {},
      { permissionMode: 'bypass' as const },
      { model: 'gpt-6-astra', resume: 'reject-model' },
    ]) {
      const events: ProviderOutput[] = [];
      let resolveDone!: () => void;
      let rejectDone!: (error: unknown) => void;
      const done = new Promise<void>((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });
      const session = startCodexSession({
        cwd: dir, permissionMode: 'approval', ...options,
        mindeckMcp: { url: 'http://127.0.0.1:0/mcp', headers: {}, timeoutSec: 1, autoApprove: [] },
        onEvent(event) {
          events.push(event);
          if (event.type === 'turn.completed') resolveDone();
          if (event.type === 'turn.failed') rejectDone(new Error(event.payload.message));
        },
        onPending: async () => null,
        onExit: (error) => rejectDone(error ?? new Error('Unexpected app-server exit')),
      });
      try {
        session.send({ text: 'hello', images: [] });
        if (options.resume === 'reject-model') {
          await assert.rejects(done, /Codex did not accept.*model/);
          assert.deepEqual(events, []);
        } else {
          await done;
          const opened = events.find((event) => event.type === 'session.started' || event.type === 'session.resumed');
          assert.equal(opened?.type, options.resume ? 'session.resumed' : 'session.started');
          assert.equal(opened?.payload.model, options.model ?? 'gpt-6-sol');
        }
      } finally {
        session.close();
      }
    }
    const requests = readFileSync(join(dir, 'requests.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const turns = requests.filter((r) => r.method === 'turn/start');
    assert.deepEqual(turns.map((r) => r.params.model), ['gpt-6.3-astra', 'gpt-6.3-astra', undefined, undefined]);
    assert.deepEqual(turns.map((r) => r.params.effort), ['persistent', 'persistent', undefined, undefined]);
    const scoutSandbox = { type: 'readOnly', networkAccess: true };
    assert.deepEqual(turns.map((r) => r.params.sandboxPolicy), [scoutSandbox, scoutSandbox, undefined, undefined]);
    const opened = requests.filter((r) => r.method === 'thread/start' || r.method === 'thread/resume');
    assert.deepEqual(opened.map((r) => [r.params.sandbox, r.params.approvalPolicy, r.params.approvalsReviewer]), [
      ['read-only', 'never', 'user'], ['read-only', 'never', 'user'],
      ['workspace-write', 'on-request', 'user'], ['danger-full-access', 'never', 'user'], ['workspace-write', 'on-request', 'user'],
    ]);
    assert.deepEqual(opened.map((r) => r.params.developerInstructions), ['Use plain English.', 'Use plain English.', undefined, undefined, undefined]);
    assert.equal(requests.at(-1).method, 'thread/resume');
  } finally {
    shutdownCodex();
    mockedSpawn.mock.restore();
    syncBuiltinESMExports();
    rmSync(dir, { recursive: true, force: true });
  }
});
