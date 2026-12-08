import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import childProcess from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import os, { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { geminiRoomPermission, prepareGeminiProfile, startGeminiSession } from './gemini';

function mockAcpChild(t: TestContext, root: string) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdin, stdout, kill: () => stdout.end() });
  t.mock.method(childProcess, 'spawn', () => child);
  t.mock.method(os, 'homedir', () => root);
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(root, { recursive: true, force: true });
  });
  return { stdin, write: (message: object) => stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n') };
}

test('Gemini approval and bypass use separate policies and retain personal deny rules', () => {
  const root = mkdtempSync(join(tmpdir(), 'mindeck-agy-'));
  try {
    const original = { toolPermission: 'always-proceed', permissions: { allow: ['command(*)'], deny: ['command(rm)'] } };
    mkdirSync(join(root, 'antigravity-cli'));
    const personal = join(root, 'antigravity-cli/settings.json');
    writeFileSync(personal, JSON.stringify(original));
    const approval = prepareGeminiProfile(root, 'approval');
    const bypass = prepareGeminiProfile(root, 'bypass');
    const policy = (name: string) => JSON.parse(readFileSync(join(root, name, 'settings.json'), 'utf8'));
    assert.notEqual(approval, bypass);
    assert.equal(policy(approval).toolPermission, 'request-review');
    assert.ok(policy(approval).permissions.ask.includes('command(*)'));
    assert.deepEqual(policy(approval).permissions.allow, []);
    assert.equal(policy(bypass).toolPermission, 'always-proceed');
    for (const p of [approval, bypass]) assert.deepEqual(policy(p).permissions.deny, ['command(rm)']);
    assert.deepEqual(JSON.parse(readFileSync(personal, 'utf8')), original);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('Gemini Room profiles deny local mutations and only authorize role-specific ACP requests', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'mindeck-agy-room-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const kind of ['lead', 'advisor', 'scout'] as const) {
    const profile = prepareGeminiProfile(root, 'bypass', kind);
    assert.equal(profile, 'mindeck-room-' + kind);
    const policy = JSON.parse(readFileSync(join(root, profile, 'settings.json'), 'utf8'));
    assert.equal(policy.toolPermission, 'request-review');
    for (const rule of ['write_file(*)', 'command(*)', 'unsandboxed(*)', 'read_url(*)', 'execute_url(*)']) {
      assert.ok(policy.permissions.deny.includes(rule));
    }
    assert.equal(policy.permissions.deny.includes('read_file(*)'), kind !== 'scout');
    assert.equal(policy.permissions.deny.includes('mcp(*)'), false);
    assert.deepEqual(policy.permissions.ask, ['mcp(*)']);
    assert.equal(geminiRoomPermission(kind, 'mcp_mindeck_get_skill', 'w'), kind !== 'advisor');
    for (const name of ['write_file', 'command', 'unsandboxed', 'read_url', 'execute_url', 'mcp_external_read_file', undefined]) {
      assert.equal(geminiRoomPermission(kind, name), false);
    }
    for (const name of ['read_file', 'view_file', 'list_dir', 'list_directory', 'grep_search', 'find_by_name']) assert.equal(geminiRoomPermission(kind, name), kind === 'scout');
    assert.equal(geminiRoomPermission(kind, 'mcp_mindeck_room_dispatch', 'w'), kind === 'lead');
    assert.equal(geminiRoomPermission(kind, 'mcp_mindeck_search_room_history'), kind !== 'scout');
  }
});

test('Gemini Room checks the server and tool identity in wrapped MCP permission requests', { timeout: 8000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'mindeck-agy-mcp-'));
  const { stdin, write } = mockAcpChild(t, root);
  const sessionId = 'new';
  const config = new Map<string, string>([['mode', 'default']]);
  const events = new EventEmitter();
  createInterface({ input: stdin }).on('line', (line) => {
    const { id, method, params, result } = JSON.parse(line);
    switch (method) {
      case 'initialize':
        return write({ id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
      case 'session/new':
        return write({ id, result: { sessionId } });
      case 'session/set_config_option':
        config.set(params.configId, params.value);
        return write({ id, result: { configOptions: [...config].map(([id, currentValue]) => ({ id, name: id, type: 'select', currentValue, options: [{ name: currentValue, value: currentValue }] })) } });
      case undefined:
        return events.emit(id, result);
      default:
        throw new Error('Unexpected ACP request: ' + method);
    }
  });
  const startedTools: string[] = [];
  const session = startGeminiSession({
    cwd: root, roomId: 'w', roomKind: 'lead', permissionMode: 'approval',
    mindeckMcp: { url: 'http://localhost/mcp', headers: {}, timeoutSec: 1, autoApprove: [] },
    onPending: async () => assert.fail('Unexpected approval card'),
    onExit: (error) => { if (error) events.emit('error', error); },
    onEvent: (event) => {
      if (event.type === 'session.started') events.emit('started');
      if (event.type === 'tool.started') startedTools.push(event.payload.name);
    },
  });
  try {
    await once(events, 'started');
    const options = [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }];
    const cases = [
      { name: 'mcp_mindeck_get_skill', rawInput: { name: 'test' }, expectedTool: 'mcp_mindeck_get_skill', decision: 'allow' },
      { name: 'call_mcp_tool', rawInput: { ServerName: 'mindeck', ToolName: 'get_skill', Arguments: { name: 'test' } }, expectedTool: 'mcp_mindeck_get_skill', decision: 'allow' },
      { name: 'call_mcp_tool', rawInput: { ServerName: 'mindeck', ToolName: 'room_dispatch', Arguments: {} }, expectedTool: 'mcp_mindeck_room_dispatch', decision: 'allow' },
      { name: 'call_mcp_tool', rawInput: { ServerName: 'external', ToolName: 'get_skill' }, expectedTool: 'call_mcp_tool', decision: 'deny' },
      { name: 'call_mcp_tool', rawInput: { ToolName: 'get_skill' }, expectedTool: 'call_mcp_tool', decision: 'deny' },
      { name: 'call_mcp_tool', rawInput: { ServerName: 'mindeck', ToolName: 'create_session' }, expectedTool: 'mcp_mindeck_create_session', decision: 'deny' },
    ];
    for (const [index, { name, rawInput, expectedTool, decision }] of cases.entries()) {
      const id = `permission-${index}`;
      const toolCall = { sessionUpdate: 'tool_call', toolCallId: id, kind: 'execute', status: 'pending', name, title: 'MCP Tool get_skill', rawInput };
      const response = once(events, id);
      write({ method: 'session/update', params: { sessionId, update: toolCall } });
      write({ id, method: 'session/request_permission', params: { sessionId, toolCall, options } });
      assert.deepEqual(await response, [{ outcome: { outcome: 'selected', optionId: decision } }]);
      assert.equal(startedTools[index], expectedTool);
    }
  } finally { session.close(); }
});

test('Gemini omits whitespace-only completed messages and preserves newlines in streamed text', { timeout: 8000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'mindeck-agy-reply-'));
  const { stdin, write } = mockAcpChild(t, root);
  const sessionId = 'new';
  const config = new Map<string, string>();
  createInterface({ input: stdin }).on('line', (line) => {
    const { id, method, params } = JSON.parse(line);
    let result;
    switch (method) {
      case 'initialize': result = { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } }; break;
      case 'session/new': result = { sessionId }; break;
      case 'session/set_config_option':
        config.set(params.configId, params.value);
        result = { configOptions: [...config].map(([id, currentValue]) => ({ id, name: id, type: 'select', currentValue, options: [{ name: currentValue, value: currentValue }] })) };
        break;
      case 'session/prompt':
        for (const text of params.prompt[0].text === 'blank' ? ['\n'] : ['\n', 'First line', '\n', 'Second line']) {
          write({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
        }
        result = { stopReason: 'end_turn' };
        break;
      default: throw new Error('Unexpected ACP request: ' + method);
    }
    write({ id, result });
  });

  const turns = new EventEmitter();
  const chunks: string[] = [];
  const replies: string[] = [];
  const session = startGeminiSession({
    cwd: root, permissionMode: 'approval', mindeckMcp: { url: 'http://localhost/mcp', headers: {}, timeoutSec: 1, autoApprove: [] },
    onPending: async () => null, onExit: (error) => { if (error) turns.emit('error', error); },
    onEvent: (event) => {
      if (event.type === 'message.delta') chunks.push(event.text);
      if (event.type === 'message.completed') replies.push(event.payload.text);
      if (event.type === 'turn.completed') turns.emit('completed');
      if (event.type === 'turn.failed') turns.emit('error', new Error(event.payload.message));
    },
  });
  try {
    const blankDone = once(turns, 'completed');
    session.send({ text: 'blank', images: [] });
    await blankDone;
    assert.deepEqual(replies, []);

    chunks.length = 0;
    const textDone = once(turns, 'completed');
    session.send({ text: 'text', images: [] });
    await textDone;
    assert.deepEqual(chunks, ['\n', 'First line', '\n', 'Second line']);
    assert.deepEqual(replies, ['\nFirst line\nSecond line']);
  } finally { session.close(); }
});

for (const resume of [undefined, 'restored']) {
  test(`Gemini matches manual skills with the catalog published ${resume ? 'after resume' : 'before the new session response'}`, { timeout: 8000 }, async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'mindeck-agy-skills-'));
    const disk = ['new-builtin', 'compact', 'disk-only', 'disabled'];
    for (const name of disk) {
      const dir = join(root, '.gemini/mindeck-approval/builtin/skills', name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: Test\ndisable-slash-command: ${name === 'disabled'}\n---\n`);
    }
    const { stdin, write } = mockAcpChild(t, root);
    const sessionId = resume ?? 'new';
    const publish = () => write({ method: 'session/update', params: { sessionId, update: {
      sessionUpdate: 'available_commands_update',
      availableCommands: ['new-builtin', 'compact', 'catalog-only', 'disabled'].map((name) => ({ name, description: name })),
    } } });
    const prompts: string[] = [];
    const sessionMeta: unknown[] = [];
    const config = new Map<string, string>();
    createInterface({ input: stdin }).on('line', (line) => {
      const { id, method, params } = JSON.parse(line);
      if (method === 'session/new' || method === 'session/resume') sessionMeta.push(params._meta);
      let result;
      switch (method) {
        case 'initialize': result = { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true }, _meta: { antigravity: { systemPrompt: { append: true } } } } }; break;
        case 'session/new': publish(); result = { sessionId }; break;
        case 'session/resume': assert.equal(params.sessionId, resume); result = {}; break;
        case 'session/set_config_option':
          config.set(params.configId, params.value);
          result = { configOptions: [...config].map(([id, currentValue]) => ({ id, name: id, type: 'select', currentValue, options: [{ name: currentValue, value: currentValue }] })) };
          break;
        case 'session/prompt': prompts.push(params.prompt[0].text); result = { stopReason: 'end_turn' }; break;
        default: throw new Error('Unexpected ACP request: ' + method);
      }
      write({ id, result });
    });

    const turns = new EventEmitter();
    const done = once(turns, 'completed');
    const session = startGeminiSession({
      cwd: root, resume, sessionInstructions: 'Use project conventions.', permissionMode: 'approval', mindeckMcp: { url: 'http://localhost/mcp', headers: {}, timeoutSec: 1, autoApprove: [] },
      onPending: async () => null, onExit: (error) => { if (error) turns.emit('error', error); },
      onEvent: (event) => {
        if (event.type === 'session.resumed') setImmediate(publish);
        if (event.type === 'turn.completed') turns.emit('completed');
        if (event.type === 'turn.failed') turns.emit('error', new Error(event.payload.message));
      },
    });
    try {
      for (const name of [...disk, 'catalog-only']) session.send({ text: '$' + name, images: [] });
      await done;
      assert.deepEqual(sessionMeta, [{ antigravity: { systemPrompt: { append: 'Use project conventions.' } } }]);
      assert.deepEqual(prompts, ['/new-builtin', '$compact', '$disk-only', '$disabled', '$catalog-only']);
    } finally { session.close(); }
  });
}
