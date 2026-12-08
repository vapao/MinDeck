import { roomMcpTools } from '../room-tools';
import { acpDefaults, type AcpProvider, skillToken } from '@mindeck/shared';
import { setTimeout as delay } from 'node:timers/promises';
import { hasGeminiSkill } from './skills';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { ClientApp, ndJsonStream, type AvailableCommand, type ContentBlock, type McpServer, type NewSessionRequest, type NewSessionResponse, type SessionConfigOption } from '@agentclientprotocol/sdk';
import type { ProviderSession, StartOptions } from '../types';

export function prepareGeminiProfile(geminiDir: string, permissionMode: StartOptions['permissionMode'], kind?: StartOptions['roomKind']) {
  // ACP 的 worker 没有继承外层 --settings；用原生独立目录固定审批策略，保留个人 CLI 的拒绝规则。
  const restricted = !!roomMcpTools(kind);
  const profile = restricted ? `mindeck-room-${kind}` : 'mindeck-' + permissionMode;
  const dir = join(geminiDir, profile);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const personalPath = join(geminiDir, 'antigravity-cli', 'settings.json');
  const personal = existsSync(personalPath) ? JSON.parse(readFileSync(personalPath, 'utf8')) : {};
  const settingsPath = join(dir, 'settings.json');
  const saved = existsSync(settingsPath) ? JSON.parse(readFileSync(settingsPath, 'utf8')) : {};
  const localChangesAndNetwork = ['write_file(*)', 'command(*)', 'unsandboxed(*)', 'read_url(*)', 'execute_url(*)'];
  const settings = restricted ? {
    toolPermission: 'request-review',
    permissions: {
      deny: [...(personal.permissions?.deny ?? []), ...localChangesAndNetwork, ...(kind === 'scout' ? [] : ['read_file(*)'])],
      ask: ['mcp(*)'],
      allow: [],
    },
  } : {
    ...saved,
    toolPermission: permissionMode === 'bypass' ? 'always-proceed' : personal.toolPermission === 'strict' ? 'strict' : 'request-review',
    permissions: {
      deny: personal.permissions?.deny ?? [],
      ask: permissionMode === 'approval' ? [...localChangesAndNetwork, ...(personal.permissions?.ask ?? [])] : [],
      allow: [],
    },
  };
  if (JSON.stringify(saved) === JSON.stringify(settings)) return profile;
  const temporary = join(dir, `settings-${randomUUID()}.tmp`);
  writeFileSync(temporary, JSON.stringify(settings), { mode: 0o600 });
  renameSync(temporary, settingsPath);
  return profile;
}

export function geminiRoomPermission(kind: StartOptions['roomKind'], name?: string | null, roomId?: string | null) {
  if (kind === 'scout' && ['read_file', 'view_file', 'list_dir', 'list_directory', 'grep_search', 'find_by_name'].includes(name ?? '')) return true;
  return roomMcpTools(kind, roomId)?.some((t) => name === `mcp_mindeck_${t}`);
}

function geminiToolName(name: string | null | undefined, input: unknown) {
  // agy 1.5.26 用通用 MCP 工具名，通过 rawInput 提供实际调用目标。
  if (name === 'call_mcp_tool' && typeof input === 'object' && input !== null &&
      'ServerName' in input && input.ServerName === 'mindeck' &&
      'ToolName' in input && typeof input.ToolName === 'string') {
    return `mcp_mindeck_${input.ToolName}`;
  }
  return name;
}

export function geminiEnv() {
  // 使用 agy 的本机登录，不让 Hub 环境里的 API Key / ADC 切换计费方式。
  const env = { ...process.env };
  for (const key of ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'AGY_ADC_AUTH', 'GOOGLE_GENAI_USE_VERTEXAI', 'GOOGLE_APPLICATION_CREDENTIALS']) delete env[key];
  return env;
}

export function startGeminiSession({ cwd, roomKind, roomId, resume, sessionInstructions, model, effort, permissionMode, mindeckMcp, onEvent, onPending, onExit }: StartOptions, provider: AcpProvider = 'gemini'): ProviderSession {
  const restricted = !!roomMcpTools(roomKind);
  const profile = prepareGeminiProfile(join(homedir(), '.gemini'), permissionMode, roomKind);
  const args = ['acp', '--process-per-session', '--app-data-dir', profile, '--include-default-customizations=false'];
  if (!restricted && permissionMode === 'bypass') args.push('--dangerously-skip-permissions');
  const child = spawn('agy', args, { cwd, env: geminiEnv(), stdio: ['pipe', 'pipe', 'inherit'] });
  let sessionId: string | undefined;
  let stopped = false;
  let outstanding = 0;
  let pendingPermissions = 0;
  let startedAt = 0;
  let turn = new AbortController();
  let message: { messageId: string; text: string } | undefined;

  function finishMessage() {
    if (message?.text.trim()) onEvent({ type: 'message.completed', payload: message });
    message = undefined;
  }

  let markCatalogReady!: () => void;
  const catalogReady = new Promise<void>((resolve) => { markCatalogReady = resolve; });
  let commands: AvailableCommand[] | undefined;
  const app = new ClientApp();
  app.onNotification('session/update', ({ params: { update } }) => {
    if (stopped) return;
    switch (update.sessionUpdate) {
      case 'available_commands_update':
        commands = update.availableCommands;
        markCatalogReady();
        break;
      case 'agent_message_chunk':
        if (update.content.type !== 'text' || !update.content.text) return;
        if (update.messageId && message?.messageId !== update.messageId) finishMessage();
        message ??= { messageId: update.messageId ?? randomUUID(), text: '' };
        message.text += update.content.text;
        onEvent({ type: 'message.delta', messageId: message.messageId, text: update.content.text });
        break;
      case 'tool_call':
        finishMessage();
        onEvent({ type: 'tool.started', payload: { toolUseId: update.toolCallId, name: geminiToolName(update.name, update.rawInput) || update.kind || 'tool', summary: update.title.split('\n')[0]!.slice(0, 200) } });
        // ACP 允许首次通知就带最终状态。
        if (update.status !== 'completed' && update.status !== 'failed') break;
        onEvent({ type: 'tool.completed', payload: { toolUseId: update.toolCallId, isError: update.status === 'failed' } });
        break;
      case 'tool_call_update':
        if (update.status === 'completed' || update.status === 'failed') onEvent({ type: 'tool.completed', payload: { toolUseId: update.toolCallId, isError: update.status === 'failed' } });
        break;
      case 'usage_update':
        onEvent({ type: 'context.updated', payload: { tokens: update.used } });
        break;
    }
  });
  app.onRequest('session/request_permission', async ({ params: { options, toolCall }, signal }) => {
    // allow_always 可能写进个人 CLI 配置；Hub 的单次授权只回传 allow_once。
    const once = options.find((o) => o.kind === 'allow_once');
    const name = geminiToolName(toolCall.name, toolCall.rawInput);
    const allowed = geminiRoomPermission(roomKind, name, roomId);
    if (signal.aborted || turn.signal.aborted) return { outcome: { outcome: 'cancelled' } };
    if (allowed === false) {
      const reject = options.find((o) => o.kind === 'reject_once');
      return { outcome: reject ? { outcome: 'selected', optionId: reject.optionId } : { outcome: 'cancelled' } };
    }
    const autoApprove = allowed === true || roomKind === 'scout' || mindeckMcp.autoApprove.some((tool) => name === `mcp_mindeck_${tool}`);
    if (once && autoApprove) {
      return { outcome: { outcome: 'selected', optionId: once.optionId } };
    }
    if (allowed && autoApprove) return { outcome: { outcome: 'cancelled' } };
    pendingPermissions++;
    const resolution = await onPending({
      kind: 'approval', toolName: name || toolCall.kind || 'tool', toolUseId: toolCall.toolCallId,
      title: toolCall.title ?? undefined, input: toolCall.rawInput ?? {}, suggestions: [], sessionAllowPatterns: [],
    }, AbortSignal.any([signal, turn.signal])).finally(() => { pendingPermissions--; });
    const kind = resolution?.kind === 'approval' && resolution.decision === 'allow_once' ? 'allow_once' : 'reject_once';
    const option = resolution && options.find((o) => o.kind === kind);
    return { outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } };
  });
  const connection = app.connect(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>));
  const { agent } = connection;

  function close(error?: unknown) {
    if (stopped) return;
    stopped = true;
    markCatalogReady();
    turn.abort();
    finishMessage();
    connection.close();
    child.stdin.end();
    child.kill();
    if (error && outstanding) {
      onEvent({ type: 'turn.failed', payload: { message: error instanceof Error ? error.message : String(error) } });
      onExit();
    } else onExit(error);
  }
  child.once('error', (error: NodeJS.ErrnoException) => close(error.code === 'ENOENT'
    ? new Error('Antigravity CLI (agy) was not found on the Hub. Install it and run agy acp --login.') : error));
  child.once('close', (code, signal) => close(new Error(`Antigravity CLI exited (${signal ?? code})`)));

  async function initialize() {
    const init = await agent.request('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'MinDeck', version: '1' } });
    if (init.protocolVersion !== 1 || !init.agentCapabilities?.mcpCapabilities?.http) throw new Error('Install Antigravity CLI with ACP v1 and HTTP MCP support');
    const mcp: McpServer = { name: 'mindeck', type: 'http', url: mindeckMcp.url, headers: Object.entries(mindeckMcp.headers).map(([name, value]) => ({ name, value })) };
    const extension = init.agentCapabilities._meta?.antigravity as { systemPrompt?: { append?: boolean } } | undefined;
    if (sessionInstructions && extension?.systemPrompt?.append !== true) throw new Error('Update Antigravity CLI to use Session Instructions (ACP systemPrompt.append required)');
    const params = { cwd, mcpServers: [mcp], ...(sessionInstructions && { _meta: { antigravity: { systemPrompt: { append: sessionInstructions } } } }) };
    let config: SessionConfigOption[];
    if (resume) {
      const restored = await agent.request('session/resume', { ...params, sessionId: resume });
      config = restored.configOptions ?? [];
      sessionId = resume;
    } else {
      const created = await agent.request<NewSessionResponse, NewSessionRequest>('session/new', params);
      config = created.configOptions ?? [];
      sessionId = created.sessionId;
    }
    const target = { model: model || acpDefaults[provider].model, thought_level: effort || acpDefaults[provider].effort };
    if (!target.model.startsWith(provider === 'gemini' ? 'gemini-' : 'claude-')) throw new Error(`Invalid ${provider} model: ${target.model}`);
    const current = (id: string) => config.find((o) => o.id === id)?.currentValue;
    for (const [configId, value] of [['mode', 'default'], ['model', target.model], ['thought_level', target.thought_level]] as const) {
      if (configId === 'mode' && current(configId) === value) continue;
      config = (await agent.request('session/set_config_option', { sessionId, configId, value })).configOptions;
      if (current(configId) !== value) throw new Error(`Antigravity did not apply ${configId}=${value}`);
    }
    const actualModel = current('model');
    if (actualModel !== target.model || current('thought_level') !== target.thought_level) throw new Error('Antigravity returned inconsistent model or thought level');
    onEvent({ type: resume ? 'session.resumed' : 'session.started', payload: { providerSessionId: sessionId, model: actualModel } });
  }

  // 只串行准备输入，不能等上一条 prompt 回复才发送：ACP 用并发 prompt 表示轮中追加。
  let submitting = initialize();
  let processed = Promise.resolve();
  return {
    send({ text, images }) {
      if (outstanding++ === 0) {
        startedAt = Date.now();
        turn = new AbortController();
      }
      const signal = turn.signal;
      const earlier = processed;
      let reply: Promise<void> | undefined;
      submitting = submitting.then(async () => {
        const prompt: ContentBlock[] = await Promise.all(images.map(async ({ path, mimeType }) => ({
          type: 'image' as const, mimeType, data: await readFile(path, 'base64'),
        })));
        const skill = !restricted && skillToken(text);
        if (skill) {
          if (!commands) await Promise.race([catalogReady, delay(5000, undefined, { ref: false })]);
          if (signal.aborted || stopped) return;
          if (!commands) throw new Error('Antigravity did not publish its skill catalog');
          if (commands.some((c) => c.name === skill) && await hasGeminiSkill(cwd, permissionMode, skill)) {
            text = '/' + text.slice(1);
          }
        }
        if (text) prompt.unshift({ type: 'text', text });
        // 审批中的原生请求不能 steer，等前面的 prompt 收尾再送；interrupt 也会丢弃这里等着的输入。
        const waitForEarlierReply = async () => {
          await earlier;
          if (signal.aborted || stopped) return;
          finishMessage();
          onEvent({ type: 'reply.completed', payload: {} });
        };
        if (pendingPermissions) await waitForEarlierReply();
        const submit = async () => {
          if (signal.aborted || stopped) return;
          const { stopReason } = await agent.request('session/prompt', { sessionId: sessionId!, prompt });
          if (stopReason === 'cancelled') turn.abort();
          else if (stopReason !== 'end_turn') throw new Error(`Antigravity stopped: ${stopReason}`);
        };
        reply = submit().catch(async (error) => {
          // 审批可能在发出 prompt 后、CLI 接收前到达。只有明确拒收的输入才可重发。
          if (!(error instanceof Error) || !error.message.includes('the running prompt is waiting for a permission or question answer')) throw error;
          await waitForEarlierReply();
          await submit();
        });
      });
      const done = submitting.then(() => reply).then(() => {
        if (--outstanding || stopped) return;
        finishMessage();
        onEvent({ type: 'turn.completed', payload: { reason: signal.aborted ? 'interrupted' : 'completed', durationMs: Date.now() - startedAt, costUsd: 0 } });
      }).catch(close);
      processed = Promise.all([earlier, done]).then(() => {});
    },
    async interrupt() {
      turn.abort();
      if (sessionId && outstanding) await agent.notify('session/cancel', { sessionId });
    },
    close,
  };
}
