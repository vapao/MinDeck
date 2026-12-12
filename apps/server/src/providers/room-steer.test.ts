import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { createNormalizer } from './claude/normalize';
import { startGeminiSession } from './gemini';

test('Streaming Input preserves ordinary replies and reports the last result at idle', () => {
  const { normalize } = createNormalizer(false);
  const reply = (text: string) => normalize({ type: 'assistant', parent_tool_use_id: null, uuid: text,
    message: { id: text, usage: { input_tokens: 1 }, content: [{ type: 'text', text }] } } as SDKMessage);
  const result = () => normalize({ type: 'result', subtype: 'success', is_error: false, duration_ms: 10, total_cost_usd: 0 } as SDKMessage);
  assert.ok(reply('Part one').some(e => e.type === 'message.completed' && e.payload.text === 'Part one'));
  assert.deepEqual(result(), []);
  const second = reply('Part two');
  assert.equal(second[0].type, 'reply.completed');
  assert.ok(second.some(e => e.type === 'message.completed' && e.payload.text === 'Part two'));
  assert.deepEqual(result(), []);
  const [end] = normalize({ type: 'system', subtype: 'session_state_changed', state: 'idle' } as SDKMessage);
  assert.ok(end.type === 'turn.completed' && end.payload.anchor === 'Part two');
});

test('Claude and DeepSeek map API error text to failure at idle', () => {
  const { normalize } = createNormalizer(false);
  normalize({ type: 'result', subtype: 'success', is_error: true, result: 'API refused' } as SDKMessage);
  const [end] = normalize({ type: 'system', subtype: 'session_state_changed', state: 'idle' } as SDKMessage);
  assert.ok(end.type === 'turn.failed' && end.payload.message === 'API refused');
});

test('ACP preserves ordinary input delayed by approval', { timeout: 5000 }, async t => {
  const root = mkdtempSync(join(os.tmpdir(), 'mindeck-acp-steer-'));
  const signal = new EventEmitter();
  const prompts: { id: number; text: string }[] = [];
  const sessionId = 'native';
  t.mock.method(os, 'homedir', () => root);
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdin, stdout, kill: () => stdout.end() });
  const write = (frame: object) => { stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n'); };
  const config = new Map<string, string>();
  createInterface({ input: stdin }).on('line', line => {
    const { id, method, params } = JSON.parse(line);
    switch (method) {
      case 'initialize': return write({ id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
      case 'session/new': return write({ id, result: { sessionId } });
      case 'session/set_config_option':
        config.set(params.configId, params.value);
        return write({ id, result: { configOptions: [...config].map(([id, currentValue]) =>
          ({ id, name: id, type: 'select', currentValue, options: [{ name: currentValue, value: currentValue }] })) } });
      case 'session/prompt':
        prompts.push({ id, text: params.prompt[0].text });
        return signal.emit('prompt');
      case undefined: return signal.emit('decision');
      default: assert.fail(method);
    }
  });
  t.mock.method(childProcess, 'spawn', () => child);
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(root, { recursive: true, force: true });
  });
  const session = startGeminiSession({
    cwd: root, roomKind: 'execute', permissionMode: 'approval',
    mindeckMcp: { url: 'http://localhost:0/mcp', headers: {}, timeoutSec: 1, autoApprove: [] },
    onPending: async () => { signal.emit('waiting'); await once(signal, 'deny'); return null; },
    onEvent(event) { signal.emit(event.type); },
    onExit(error) { if (error) signal.emit('error', error); },
  });
  t.after(() => session.close());
  const first = once(signal, 'prompt');
  session.send({ text: 'Start', images: [] });
  await first;
  const waiting = once(signal, 'waiting');
  write({ id: 'approval', method: 'session/request_permission', params: { sessionId,
    toolCall: { toolCallId: 'tool', name: 'write_file', title: 'Edit', rawInput: {} },
    options: [{ optionId: 'deny', name: 'Deny', kind: 'reject_once' }] } });
  await waiting;
  session.send({ text: 'User', images: [] });
  await setImmediate();
  const resolved = once(signal, 'decision');
  signal.emit('deny');
  await resolved;
  assert.equal(prompts.length, 1);
  const second = once(signal, 'prompt');
  write({ id: prompts[0].id, result: { stopReason: 'end_turn' } });
  await second;
  assert.deepEqual(prompts.map(p => p.text), ['Start', 'User']);
  const done = once(signal, 'turn.completed');
  write({ id: prompts[1].id, result: { stopReason: 'end_turn' } });
  await done;
});
