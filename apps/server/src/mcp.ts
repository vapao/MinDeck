import { documentPath, readDocument, writeDocument } from './files';
import { isBlindReviewer } from './room-workflows';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { FastifyInstance } from 'fastify';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { describeSchedule, scheduleKinds, globalRoomId, providerIds, effortOptions, modelOptions, secretNamePattern, skillNamePattern, type Schedule, type ScheduleConfig, type ServiceConfig } from '@mindeck/shared';
import { toEntry } from './conversation';
import { HubError, type createHub } from './hub';
import { scheduleConfig, type Store } from './store/db';
import type { Services } from './services';
import type { createScheduler } from './schedules';
import type { MindeckMcp } from './providers/types';
import { roomMcpTools, serviceManagementTools } from './providers/room-tools';
import type { Rooms } from './room';

// 会话编排 MCP：只给 Hub 自己拉起的 Provider 会话用，调用方靠按会话注入的请求头识别（外部客户端不支持，没有会话可挂派生审批卡）。
// 请求头不是安全边界：REST 本身无鉴权，bypass 会话照样能 curl。派生审批拦的是 Agent 经由这个工具自主派生。

type Hub = ReturnType<typeof createHub>;
type Scheduler = ReturnType<typeof createScheduler>;

const callerHeader = 'x-mindeck-session';
// 派生要等人审批，可能挂很久；超时由 Provider 侧断开请求，审批卡随之作废
const toolTimeoutSec = 24 * 3600;
const maxWaitSec = 600;
const maxEntries = 40;
const notifyDescription = 'Default false. Set true only when you need the result to continue your work. MinDeck forwards the final reply when the recipient ends its turn and tells it to avoid a duplicate completion message. A turn ending is not proof that the task met its delivery conditions. Do not wait or poll; do other independent work, or end your turn to await the callback.';
const notifyInstructions = `[MinDeck result delivery]
At the end of this turn, MinDeck will automatically forward your final reply to the sending session identified above. Put the outcome in your final reply; do not also send that session a completion message. Use send_message before then only for information it needs immediately, such as a blocker, coordination or a finding that affects ongoing work.
Before ending, check the agreed delivery conditions. State what was delivered or concluded, the relevant evidence or checks actually completed, and anything unfinished, unverified or blocked. Keep the detail proportionate to the task. If the conditions are unmet and you can proceed within scope, continue working; otherwise explain what is needed. Starting work or a background check is not evidence of completion.`;
const defaultLogLines = 100;
const maxLogLines = 1000;
const secretScript = resolve(import.meta.dirname, '../../../scripts/secret.mjs');
const secretCommand = `node ${secretScript} get`;

/** 名单只控制 Provider 审批。工具按角色注册，派生与定时任务写操作由 Hub 独立审批。 */
const autoApprove = ['get_skill', 'search_room_history', 'room_dispatch', 'read_doc', 'write_doc', 'edit_doc', 'remember', 'forget', 'list_workspaces', 'list_sessions', 'get_session', 'create_session', 'send_message', 'interrupt', 'list_services', 'get_service_log', 'compact_after_turn', 'ask_user', 'submit_review_result', 'report_to_user', 'wake_later', 'add_todo', 'request_secret', 'list_secrets', 'list_schedules', 'create_schedule', 'update_schedule', 'delete_schedule'];

export function mindeckMcpFor(url: string, sessionId: string): MindeckMcp {
  return { url, headers: { [callerHeader]: sessionId }, timeoutSec: toolTimeoutSec, autoApprove };
}

export function registerMcpRoute(app: FastifyInstance, hub: Hub, store: Store, services: Services, scheduler: Scheduler, rooms: Rooms) {
  app.post('/mcp', async (req, reply) => {
    const callerId = req.headers[callerHeader];
    if (typeof callerId !== 'string' || !store.getSession(callerId)) return reply.code(403).send({ message: 'MinDeck MCP is only available to MinDeck sessions' });
    // 调用方断开（工具超时、轮被中断）时作废还在等的审批 / 等待
    const controller = new AbortController();
    reply.raw.on('close', () => controller.abort());
    const server = createMcpServer(hub, store, services, scheduler, callerId, controller.signal, rooms);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    reply.raw.on('close', () => void server.close());
    reply.hijack();
    await server.connect(transport);
    await transport.handleRequest(req.raw, reply.raw, req.body);
  });
  // 无状态模式没有服务端推送流，也没有会话可删
  app.get('/mcp', (_req, reply) => reply.code(405).send({ message: 'Method Not Allowed' }));
  app.delete('/mcp', (_req, reply) => reply.code(405).send({ message: 'Method Not Allowed' }));
}

function documentPreview(text: string, budget: number) {
  const bytes = Buffer.from(text);
  if (bytes.length <= budget) return text;
  const suffix = '\n… [truncated]';
  const prefix = bytes.subarray(0, budget - Buffer.byteLength(suffix));
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(prefix, { stream: true }) + suffix;
}

const json = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }] });

export function createMcpServer(hub: Hub, store: Store, services: Services, scheduler: Scheduler, callerId: string, signal: AbortSignal, rooms?: Rooms): McpServer {
  const server = new McpServer({ name: 'mindeck', version: '0.0.0' });
  const caller = store.getSession(callerId);
  const leadRoomId = caller?.roomKind === 'lead' ? caller.roomId ?? globalRoomId : undefined;
  const currentLead = () => leadRoomId !== undefined && rooms?.get(leadRoomId, caller?.topicId ?? undefined).currentLead()?.sessionId === callerId;
  const roomTools = roomMcpTools(caller?.roomKind, caller?.roomId);
  const tool = ((name: string, ...rest: unknown[]) => {
    if (roomTools && !roomTools.includes(name)) return;
    if (caller?.roomKind && serviceManagementTools.includes(name) && !currentLead()) return;
    return (server.registerTool as (...args: unknown[]) => unknown).call(server, name, ...rest);
  }) as typeof server.registerTool;
  const notSelf = (id: string) => {
    if (id === callerId) throw new HubError(400, 'This is your own session; target another session');
  };
  const project = (path?: string) => {
    const cwd = path ?? hub.getSession(callerId).cwd;
    const workspace = store.getWorkspaceByPath(cwd);
    if (!workspace) throw new HubError(400, `${cwd} is not a MinDeck project; see list_workspaces`);
    return workspace;
  };

  if (hub.isWorkflowSession(callerId)) {
    tool('submit_review_result', {
      description: 'Submit the final review summary and findings. Replaces any previous submission for this workflow. Use an empty list for no issues.',
      inputSchema: {
        summary: z.string().trim().min(1).max(500),
        items: z.array(z.object({
          id: z.string().trim().min(1), title: z.string().trim().min(1),
          severity: z.enum(['high', 'medium', 'low', 'question']), details: z.string(),
          selected: z.boolean().optional(),
        })).max(30).refine((items) => new Set(items.map((item) => item.id)).size === items.length, 'Finding IDs must be unique'),
      },
    }, (result) => {
      hub.submitReviewResult(callerId, result);
      return json({ submitted: true });
    });
  }

  if (hub.skills) tool('get_skill', {
    description: 'Read a MinDeck skill and its instructions by name. Skills with extra files include their directory path.',
    inputSchema: { name: z.string() },
  }, ({ name }) => json(hub.skills!.get(name)));

  if (caller?.roomKind === 'lead' || (caller?.roomKind === 'advisor' && !isBlindReviewer(store, caller))) tool('search_room_history', {
    description: 'Search this Room’s history across topics by literal text for matching excerpts and seq, or supply aroundSeq for original entries around that seq. aroundSeq takes precedence. limit caps the total entries returned.',
    inputSchema: { query: z.string().trim().min(1).refine((s) => !s.includes('\0'), 'Query contains a null character').optional(), aroundSeq: z.number().int().positive().optional(), limit: z.number().int().min(1).max(100).optional() },
  }, ({ query, aroundSeq, limit }) => {
    if (aroundSeq !== undefined) return json(store.roomAround(caller.roomId ?? globalRoomId, aroundSeq, limit ?? 21));
    if (!query) throw new HubError(400, 'Provide query or aroundSeq');
    return json(store.searchRoomHistory(caller.roomId ?? globalRoomId, query, limit ?? 20));
  });

  if (caller?.roomKind === 'lead' && rooms) tool('room_dispatch', {
    description: 'Delegate a Room task to a registered workspace path. A project Room defaults to its own workspace. Scout and execute default to the configured Worker. Use scout first for read-only investigation. Select Codex for online checks of APIs, databases and logs. Only if scout reports a specific sandbox blocker (e.g. a Unix socket, SSH agent or required temporary file), dispatch execute for the same check without asking again about network access. State the read-only limits in its goal: side-effect-free GET, SELECT or log reads only, with no changes to the project or service. Use review for an independent read-only assessment of workspace changes. It defaults to the configured Reviewer and works without user approvals. After dispatch succeeds, end your current turn immediately. The result returns to this Room and wakes its lead if the topic is still current. Do not wait or poll with get_session or search_room_history.',
    inputSchema: { mode: z.enum(['scout', 'execute', 'review']), sessionId: z.string().optional().describe('Continue an idle worker from this topic within 30 minutes of task completion. Requires the same mode; unavailable for review.'), skills: z.array(z.string().regex(new RegExp(skillNamePattern))).optional().describe('MinDeck skills to include in the first worker message'), workspace: z.string().optional(), goal: z.string().trim().min(1), title: z.string().optional(), provider: z.enum(providerIds).optional() },
  }, async (args) => json(await rooms.get(caller.roomId ?? globalRoomId, caller.topicId ?? undefined).dispatch(callerId, args)));

  tool('list_workspaces', {
    description: 'List MinDeck projects. New sessions can only be created in one of these paths.',
    inputSchema: {},
  }, () => json(store.listWorkspaces().map((w) => ({ path: w.path, alias: w.alias }))));

  tool('list_sessions', {
    description: 'List MinDeck sessions, most recently updated first (at most 50). Your own session is marked self: true.',
    inputSchema: {
      workspace: z.string().optional().describe('Only sessions in this project path'),
      status: z.enum(['idle', 'running', 'waiting_user', 'error']).optional(),
    },
  }, ({ workspace, status }) => json(hub.listSessions()
    .filter((s) => (caller?.roomKind || !s.roomKind) && (!workspace || s.cwd === workspace) && (!status || s.status === status))
    .slice(0, 50)
    .map((s) => ({ id: s.id, provider: s.provider, workspace: s.cwd, title: s.title, status: s.status, archived: !!s.archivedAt, updatedAt: s.updatedAt, ...(s.id === callerId ? { self: true } : {}) }))));

  tool('create_session', {
    description: 'Delegate a task to a new MinDeck session. Write a handoff brief from this conversation: the goal, agreed plan and decisions, scope boundaries, expected deliverable and delivery conditions, and open questions. Use the existing context; let the recipient do any needed investigation. For coding tasks, do not restate AGENTS.md / CLAUDE.md rules; the recipient loads them. Do not add work or acceptance requirements the user did not ask for. If notify is true, do not also request a completion message via send_message. The user must approve in MinDeck (unless they already allowed it for this session); the call blocks until they do. Model and effort default to MinDeck settings; permission mode always does. Returns the new session id.',
    inputSchema: {
      provider: z.enum(providerIds),
      prompt: z.string().min(1).describe('First message for the new session'),
      workspace: z.string().optional().describe('Project path from list_workspaces; defaults to your own project'),
      model: z.string().optional().describe(`Only when the user asked for a specific model; defaults to MinDeck settings. ${Object.entries(modelOptions).map(([p, options]) => `${p}: ${options.map((o) => o.value).join(', ')}`).join('; ')}`),
      effort: z.string().optional().describe(`Only when the user asked for a specific thinking effort; defaults to MinDeck settings. claude: ${effortOptions.claude.map((o) => o.value).join(', ')}; codex: ${effortOptions.codex.map((o) => o.value).join(', ')} (ultra not on every model); deepseek: none; gemini and agy-claude: ${effortOptions.gemini.map((o) => o.value).join(', ')}`),
      notify: z.boolean().optional().describe(notifyDescription),
    },
  }, async ({ provider, prompt, workspace, model, effort, notify = false }) => {
    const cwd = workspace ?? hub.getSession(callerId).cwd;
    // 先校验再弹卡，不让人批一张注定失败的请求
    if (!store.getWorkspaceByPath(cwd)) throw new HubError(400, `${cwd} is not a MinDeck project; see list_workspaces`);
    hub.requireAvailable(provider);
    // 解析成具体值再上审批卡：批准的就是实际要用的，审批期间改设置也不会换掉
    const config = hub.resolveSessionConfig(provider, { model, effort });
    if (!hub.canSpawn(callerId)) {
      const resolution = await hub.createPending(callerId, {
        kind: 'approval', toolName: 'MinDeck: create session', toolUseId: randomUUID(), input: { provider, workspace: cwd, model: config.model ?? 'Default', effort: config.effort ?? 'Default', prompt },
        description: 'Start a new session with the permission mode from Settings. Allowing this for the session also removes its automatic result callback limit.',
        sessionAllowPatterns: ['create_session'], suggestions: [],
      }, signal);
      if (resolution?.kind !== 'approval' || resolution.decision === 'deny') throw new HubError(403, 'The user did not approve creating the session');
      if (resolution.decision === 'allow_session') hub.setSpawnGranted(callerId, true);
      signal.throwIfAborted();
    }
    const session = hub.createSession(provider, cwd, { model: config.model ?? '', effort: config.effort ?? '', parentId: callerId });
    try {
      hub.sendMessage(session.id, prompt, [], { sessionId: callerId }, notify ? `${prompt}\n\n${notifyInstructions}` : prompt);
    } catch (error) {
      // 审批期间设置被改（如清掉 DeepSeek Key）导致首条消息发不出：删掉刚建的空会话，不留无法使用的会话
      if (hub.lastSeq(session.id) === 0) hub.deleteSession(session.id);
      throw error;
    }
    if (notify) hub.notifyWhenDone(session.id, callerId);
    return json({ sessionId: session.id });
  });

  tool('get_session', {
    description: `Read a session: current status, open approvals / questions, and conversation entries (user and assistant messages, errors, and interruptions; no tool calls) after afterSeq and before optional beforeSeq, at most ${maxEntries} latest. For role=user entries, source distinguishes actual user input from other sessions and system messages; absent source means legacy unknown origin, not confirmed user input. For older context, pass firstSeq as beforeSeq repeatedly until truncated is absent. For a fixed review cutoff, start with beforeSeq = cutoff + 1. A reference like #[title](session:ID) identifies a session; use that ID directly. Pass nextSeq as afterSeq only to read new entries. With waitSec, waits until the session stops running or time runs out; prefer notify over waiting.`,
    inputSchema: {
      id: z.string(),
      afterSeq: z.number().int().min(0).optional(),
      beforeSeq: z.number().int().min(1).optional(),
      waitSec: z.number().int().min(0).max(maxWaitSec).optional(),
    },
  }, async ({ id, afterSeq = 0, beforeSeq, waitSec = 0 }) => {
    const session = hub.getSession(id);
    if (waitSec > 0) {
      notSelf(id);
      if (session.status === 'running') await waitWhileRunning(hub, id, waitSec, signal);
    }
    const entries = hub.eventsAfter(id, afterSeq).filter((e) => beforeSeq === undefined || e.seq < beforeSeq).flatMap((e) => toEntry(e, hub.attachmentPath));
    const page = entries.slice(-maxEntries);
    return json({
      status: hub.getSession(id).status,
      pending: hub.pendingRequests(id).map((p) => p.kind === 'approval'
        ? { kind: 'approval', tool: p.toolName, input: p.input }
        : { kind: 'question', questions: p.questions.map((q) => q.question) }),
      nextSeq: hub.lastSeq(id),
      ...(entries.length > maxEntries ? { truncated: true } : {}),
      firstSeq: page[0]?.seq ?? null,
      entries: page,
    });
  });

  tool('send_message', {
    description: 'Send a message to another session; MinDeck identifies you to the recipient. If it is running, the message is delivered into the current turn and takes effect at its next step. For a new assignment, state its scope, expected deliverable and agreed delivery conditions. For progress messages, send only information needed before your final reply, such as blockers, coordination or findings affecting ongoing work. If MinDeck told you your final reply will be forwarded, do not also send a completion message to that recipient. Use notify only when you need a reply to continue, not for acknowledgments or routine progress.',
    inputSchema: {
      id: z.string(),
      text: z.string().min(1),
      notify: z.boolean().optional().describe(notifyDescription),
    },
  }, ({ id, text, notify = false }) => {
    notSelf(id);
    const result = hub.sendMessage(id, text, [], { sessionId: callerId }, notify ? `${text}\n\n${notifyInstructions}` : text);
    if (notify) hub.notifyWhenDone(id, callerId);
    return json(result);
  });

  tool('move_session', {
    description: 'Move a session under another parent session, or to the top level when parent is omitted. To split off a separate line of work: create_session for it (its brief names the sessions it will take over and that their results will come to it), move it to the top level, then move those sessions under it. A result its old parent was waiting for (notify) goes to the new parent instead, or is dropped at the top level.',
    inputSchema: {
      id: z.string(),
      parent: z.string().optional().describe('New parent session id; omit to make it a top-level session'),
    },
  }, ({ id, parent }) => {
    const session = hub.moveSession(id, parent ?? null);
    return json({ id: session.id, parentId: session.parentId });
  });

  tool('compact_after_turn', {
    description: 'Compact your own conversation context once your current turn ends, to drop exploration that is no longer needed. End your turn right after calling this. Results of sessions you are notified about that arrive during compaction are delivered after it. Claude and DeepSeek sessions only.',
    inputSchema: {
      instructions: z.string().min(1).describe('What the summary must keep verbatim (e.g. session IDs you will message later, the original request, decisions, changed files, pending steps) and what it may drop'),
      continueWith: z.string().min(1).optional().describe('Message sent to you right after compaction so you resume on your own, e.g. the next step to take. Omit it when a notified sub-session or the user will wake you'),
    },
  }, ({ instructions, continueWith }) => {
    hub.compactAfterTurn(callerId, instructions, continueWith);
    return json({ scheduled: true });
  });

  // Inbox：Agent 自主运行时找用户的唯一出口。提交即返回，不等用户，一轮不为等人挂着
  tool('ask_user', {
    description: 'File a decision or question for the user in the MinDeck Inbox, without waiting for the answer. Use it when you need a decision or information only the user has, especially in unattended runs where nobody watches this conversation. Then carry on with work that does not depend on the answer, or end your turn; do not wait or poll. The answer arrives later as a new message in this session. One question per call; do not file a question that is already open. Put the current status in details instead of also filing a report.',
    inputSchema: {
      question: z.string().min(1).describe('One line the user can answer without opening this session'),
      details: z.string().optional().describe('Markdown: what you found, the evidence, and what happens with each choice'),
      options: z.array(z.string().min(1)).max(6).optional().describe('Choices to pick from; the user can always reply in their own words instead'),
      multiSelect: z.boolean().optional(),
    },
  }, ({ question, details, options = [], multiSelect = false }) => json({ id: hub.fileQuestion(callerId, { question, details, options, multiSelect }).id, filed: true }));

  tool('report_to_user', {
    description: 'File a report in the MinDeck Inbox for the user to read later: the outcome when a scheduled or long-running task finishes or stops for good. The user reads it without opening this session, so make it self-contained and short. Not for questions or progress while waiting on the user: when you file ask_user, do not also report; put the status in its details.',
    inputSchema: {
      title: z.string().min(1),
      summary: z.string().min(1).describe('One line shown in the Inbox list, e.g. key numbers or the verdict'),
      body: z.string().min(1).describe('Markdown'),
    },
  }, ({ title, summary, body }) => json({ id: hub.fileReport(callerId, { title, summary, body }).id }));

  tool('wake_later', {
    description: 'Schedule this session to be woken up later, then end your turn instead of waiting, sleeping or polling (e.g. to check CI, a deploy or a reply in 30 minutes). At that time the note arrives as a new message in this session, with this conversation intact. Give exactly one of inMinutes or at. The user can see and cancel pending wake-ups in MinDeck.',
    inputSchema: {
      note: z.string().min(1).describe('What to check or do when woken up'),
      inMinutes: z.number().int().min(1).optional(),
      at: z.string().optional().describe('YYYY-MM-DDTHH:mm, local time of the MinDeck host'),
    },
  }, ({ note, inMinutes, at }) => {
    if ((inMinutes === undefined) === (at === undefined)) throw new HubError(400, 'Give exactly one of inMinutes or at');
    const when = inMinutes !== undefined ? new Date(Date.now() + inMinutes * 60_000) : localDateTime(at!);
    const wakeup = hub.setWakeup(callerId, when, note);
    return json({ id: wakeup.id, at: new Date(wakeup.at).toLocaleString('en-GB') });
  });

  tool('add_todo', {
    description: "Add an item to the user's MinDeck to-do list, for something the user should come back to later rather than decide now: e.g. the user asks you to note something down, or a follow-up that is not due yet. It is linked to this session and project. With remindOn it shows up in the user's Inbox from that date. For a decision needed now use ask_user; for something you will check yourself use wake_later.",
    inputSchema: {
      title: z.string().min(1).describe('The task, short enough for a list row'),
      note: z.string().optional().describe('Context needed to pick it up again'),
      remindOn: z.string().optional().describe('YYYY-MM-DD, local date of the MinDeck host'),
    },
  }, ({ title, note, remindOn }) => json({ id: hub.createTodo({ title, note, remindOn: remindOn ?? null, cwd: leadRoomId === undefined ? store.getSession(callerId)!.cwd : leadRoomId === globalRoomId ? null : serviceWorkspace(leadRoomId).path, sessionId: callerId }).id }));

  // 密钥值不经过 MCP：Agent 只拿到名字，用的时候在 shell 里由 secret.mjs 现取，值不进上下文
  // 浏览器脚本（如 ego-browser nodejs）不在 shell 里跑、cwd 不是项目，只能在脚本里起子进程取值并显式给 cwd
  const secretUsage = (cwd: string) => `Use a secret only by substituting it inside a shell command, e.g. curl -H "Authorization: Bearer $(${secretCommand} NAME)" ...; run it from inside this project so private secrets resolve. In a browser automation script (e.g. ego-browser nodejs), read it inside the script and pass it straight to the page: const { execFileSync } = await import("node:child_process"); await page.fill(selector, execFileSync("node", [${JSON.stringify(secretScript)}, "get", "NAME"], { cwd: ${JSON.stringify(cwd)} }).toString()). For a secret with a username, the value is the password and the username is listed here in plain text. Never print, echo, log, return from page.evaluate, or write the value to a file, and use a secret only for what its description says.`;

  tool('request_secret', {
    description: `Ask the user to enter a secret (API key, token, password, or a username with its password) in MinDeck instead of pasting it into the chat. First call list_secrets and reuse a matching one. Returns immediately; when the user saves it, a message arrives in this session, then use it as described in list_secrets. Never ask the user to paste a secret into the conversation.`,
    inputSchema: {
      name: z.string().regex(new RegExp(secretNamePattern)).describe('Environment-variable style, naming the service and, for private secrets, the project, e.g. GITHUB_TOKEN_MINDECK'),
      description: z.string().min(1).describe('What it is for and where it is used, e.g. "GitHub token for pushing to fizee/MinDeck"; the only hint for choosing it later'),
      shared: z.boolean().optional().describe('Default false: private to this project. True only for secrets every project may use'),
      withUsername: z.boolean().optional().describe('True for a login: the user enters a username and its password together; the secret value is the password'),
    },
  }, ({ name, description, shared = false, withUsername = false }) => {
    if (!shared) project();
    return json({ id: hub.fileSecretRequest(callerId, { name, description, shared, withUsername }).id, filed: true });
  });

  tool('list_secrets', {
    description: 'List secrets this project can use (its private ones and shared ones), with what each is for. Values are never returned here.',
    inputSchema: {},
  }, () => {
    const cwd = hub.getSession(callerId).cwd;
    const workspace = store.getWorkspaceByPath(cwd);
    const visible = store.listSecrets().filter((s) => s.workspaceId === null || s.workspaceId === workspace?.id);
    // 同名时项目私有的优先，和 secret.mjs 一致
    const secrets = visible.filter((s) => s.workspaceId !== null || !visible.some((o) => o.workspaceId !== null && o.name === s.name));
    return json({ secrets: secrets.map((s) => ({ name: s.name, ...(s.username ? { username: s.username } : {}), description: s.description, scope: s.workspaceId ? 'private' : 'shared' })), usage: secretUsage(cwd) });
  });

  tool('interrupt', {
    description: 'Stop the running turn of another session; messages it has not picked up yet are dropped.',
    inputSchema: { id: z.string() },
  }, async ({ id }) => {
    notSelf(id);
    if (leadRoomId !== undefined) {
      checkRoomLead();
      const worker = store.getSession(id);
      if (worker?.roomId !== leadRoomId || worker.topicId !== caller?.topicId ||
          !worker.roomStartedSeq || (worker.roomKind !== 'execute' && worker.roomKind !== 'scout')) {
        throw new HubError(403, 'Only workers dispatched by this Room topic can be interrupted');
      }
    }
    await hub.interrupt(id);
    return json({ ok: true });
  });

  tool('list_services', {
    description: 'List development services in a MinDeck project, including their ids, commands, working subdirectories, links, and running state.',
    inputSchema: { workspace: z.string().optional().describe('Project path from list_workspaces; defaults to your own project') },
  }, ({ workspace }) => {
    const { id } = project(workspace);
    return json(services.list().filter((s) => s.workspaceId === id)
      .map(({ id, name, command, subdir, url, running }) => ({ id, name, command, subdir, url, running })));
  });

  function serviceWorkspace(id: string) {
    const workspace = store.getWorkspace(id);
    if (!workspace || leadRoomId !== id) throw new HubError(403, 'Workspace is outside this Room');
    return workspace;
  }
  function serviceSnapshot(id: string) {
    const row = store.getService(id);
    if (!row) throw new HubError(404, 'Service not found');
    const { workspaceId, name, command, subdir, url } = row;
    return { workspaceId, workspace: serviceWorkspace(workspaceId).path, name, command, subdir, url };
  }
  function serviceDetails(workspaceId: string, config: ServiceConfig) {
    if (!config.name.trim() || !config.command.trim()) throw new HubError(400, 'Service name and command are required');
    return { name: config.name.trim(), runCommand: config.command, directory: services.workingDirectory(workspaceId, config.subdir.trim()), url: config.url.trim() };
  }
  async function approveExistingService(action: string, id: string, changes?: ServiceConfig) {
    checkRoomLead();
    const snapshot = serviceSnapshot(id);
    const input = { action, id, workspace: snapshot.workspace, ...serviceDetails(snapshot.workspaceId, snapshot),
      ...(changes && { proposed: serviceDetails(snapshot.workspaceId, changes) }) };
    await approve(action + '_service', input, action + ' service ' + snapshot.name);
    return () => {
      signal.throwIfAborted();
      checkRoomLead();
      if (!isDeepStrictEqual(snapshot, serviceSnapshot(id))) throw new HubError(409, 'Service changed while awaiting approval');
    };
  }

  tool('create_service', {
    description: 'Create a development service configuration without starting it. First call list_services; if a similar service exists, update it instead of creating a duplicate.',
    inputSchema: {
      name: z.string().min(1),
      command: z.string().min(1),
      subdir: z.string().optional().describe('Working directory relative to the project root; defaults to the root'),
      url: z.string().optional().describe('Link to display in MinDeck; defaults to empty'),
      workspace: z.string().optional().describe('Project path from list_workspaces; defaults to your own project'),
    },
  }, async ({ name, command, subdir = '', url = '', workspace }) => {
    checkRoomLead();
    const workspaceId = roomWorkspaceId(workspace);
    const config = { workspaceId, name, command, subdir, url };
    if (leadRoomId !== undefined) {
      const path = serviceWorkspace(workspaceId).path;
      await approve('create_service', { action: 'create', workspace: path, ...serviceDetails(workspaceId, config) }, 'Create service ' + name);
      checkRoomLead();
      if (serviceWorkspace(workspaceId).path !== path) throw new HubError(409, 'Workspace changed while awaiting approval');
      config.subdir = subdir.trim();
    }
    return json(services.create(config));
  });

  tool('update_service', {
    description: 'Update only the supplied fields of a service configuration. Changes to a running service take effect after restart_service.',
    inputSchema: {
      id: z.string(),
      name: z.string().min(1).optional(),
      command: z.string().min(1).optional(),
      subdir: z.string().optional(),
      url: z.string().optional(),
    },
  }, async ({ id, name, command, subdir, url }) => {
    checkRoomLead();
    const current = store.getService(id);
    if (!current) throw new HubError(404, 'Service not found');
    const config = {
      name: name ?? current.name,
      command: command ?? current.command,
      subdir: subdir ?? current.subdir,
      url: url ?? current.url,
    };
    if (leadRoomId !== undefined) {
      config.subdir = config.subdir.trim();
      const verify = await approveExistingService('update', id, config);
      verify();
    }
    return json(services.update(id, config));
  });

  for (const action of ['start', 'stop', 'restart'] as const) {
    tool(`${action}_service`, {
      description: action === 'start'
        ? 'Start a service and return immediately, without waiting for readiness. Use get_service_log to inspect its output.'
        : `${action === 'stop' ? 'Stop' : 'Restart'} a service.`,
      inputSchema: { id: z.string() },
    }, async ({ id }) => {
      if (leadRoomId !== undefined) {
        const verify = await approveExistingService(action, id);
        verify();
        if (action === 'restart') {
          await services.stop(id);
          verify();
          await services.start(id);
          return json({ ok: true });
        }
      }
      await services[action](id);
      return json({ ok: true });
    });
  }

  tool('get_service_log', {
    description: `Read a service log. Without cursor, return the last N lines (default ${defaultLogLines}, max ${maxLogLines}) and mark truncated when earlier output was omitted. Pass the returned cursor to read only new output; a restarted service resets the cursor and returns its latest lines.`,
    inputSchema: {
      id: z.string(),
      cursor: z.string().optional().describe('Opaque cursor returned by the previous call'),
      lines: z.number().int().min(1).max(maxLogLines).optional().describe('Number of tail lines on the first read; default 100, max 1000'),
    },
  }, ({ id, cursor, lines = defaultLogLines }) => {
    const log = services.log(id, cursor);
    if (cursor && !log.reset) return json({ ...log, truncated: false });
    const parts = log.text ? log.text.split('\n') : [];
    const trailingNewline = parts.at(-1) === '';
    if (trailingNewline) parts.pop();
    // services.log 首次只读末尾 64KB；即使不足 N 行，之前的字节也应标为截断。
    const byteOffset = Number(log.cursor.slice(log.cursor.lastIndexOf(':') + 1));
    const truncated = parts.length > lines || (log.reset && byteOffset > 64 * 1024);
    return json({ ...log, text: parts.slice(-lines).join('\n') + (trailingNewline ? '\n' : ''), truncated });
  });

  function checkRoomLead() {
    if (leadRoomId !== undefined && !currentLead()) {
      throw new HubError(403, 'Only the current Room lead can make this change');
    }
  }
  function roomWorkspaceId(path?: string) {
    if (leadRoomId === undefined) return project(path).id;
    if (path !== undefined && project(path).id !== leadRoomId) throw new HubError(403, 'Workspace is outside this Room');
    return leadRoomId;
  }
  const visibleSchedule = ({ workspaceId }: Schedule) => leadRoomId === undefined ||
    workspaceId === leadRoomId;
  function getSchedule(id: string) {
    const current = store.getSchedule(id);
    if (!current || !visibleSchedule(current)) throw new HubError(404, 'Scheduled task not found');
    return current;
  }
  // 定时任务会在无人值守时执行，写操作每次都由 Hub 弹卡，不提供"本会话允许"
  const approve = async (toolName: string, input: Record<string, unknown>, description: string, current?: Schedule) => {
    const resolution = await hub.createPending(callerId, { kind: 'approval', toolName, toolUseId: randomUUID(), input, description, sessionAllowPatterns: [], suggestions: [] }, signal);
    if (resolution?.kind !== 'approval' || resolution.decision === 'deny') throw new HubError(403, 'The user did not approve this change');
    signal.throwIfAborted();
    if (leadRoomId === undefined) return;
    if (resolution.decision !== 'allow_once') throw new HubError(403, 'This change requires one-time approval');
    checkRoomLead();
    // 等人审批时，Automations 页面仍可移动任务或修改它的执行权限。
    if (current && !isDeepStrictEqual(scheduleConfig(current), scheduleConfig(getSchedule(current.id)))) {
      throw new HubError(409, 'Scheduled task changed while awaiting approval; review the updated task');
    }
  };
  if (rooms && leadRoomId && leadRoomId !== globalRoomId && currentLead()) {
    const root = store.getWorkspace(leadRoomId)!.path;
    const requireDocumentLead = () => {
      signal.throwIfAborted();
      return rooms.get(leadRoomId, caller?.topicId ?? undefined).documentPermissionFor(callerId);
    };
    const pathSchema = z.string().describe('Markdown path relative to the bound project');
    tool('read_doc', {
      description: 'Read lines of a project Markdown document.',
      inputSchema: { path: pathSchema, startLine: z.number().int().positive().default(1), maxLines: z.number().int().min(1).max(400).default(200) },
    }, async ({ path, startLine, maxLines }) => {
      const { abs } = await documentPath(root, path);
      requireDocumentLead();
      const lines = readDocument(abs).content.toString('utf8').split(/\r?\n/);
      if (lines.at(-1) === '') lines.pop();
      const page = lines.slice(startLine - 1, startLine - 1 + maxLines);
      return json({ totalLines: lines.length, startLine: page.length ? startLine : null,
        endLine: page.length ? startLine + page.length - 1 : null, truncated: page.length < lines.length, content: page.join('\n') });
    });

    async function changeDocument(path: string, change: { content: string; overwrite: boolean } | { oldText: string; newText: string }) {
      const { abs, info } = await documentPath(root, path);
      const permission = requireDocumentLead();
      const requireCurrentPermission = () => {
        if (requireDocumentLead() !== permission) throw new HubError(403, 'The Room lead changed; request approval again');
      };
      const editing = 'oldText' in change;
      if (!editing && !change.overwrite && info) throw new HubError(409, 'Document already exists');
      const expected = info ? readDocument(abs) : null;
      let content: string;
      let preview: string;
      if (editing) {
        if (!expected) throw new HubError(404, 'Document not found');
        const original = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(expected.content);
        const index = original.indexOf(change.oldText);
        if (index < 0 || index !== original.lastIndexOf(change.oldText)) throw new HubError(409, 'oldText must match exactly once');
        content = original.slice(0, index) + change.newText + original.slice(index + change.oldText.length);
        preview = `Replace:\n${documentPreview(change.oldText, 2040)}\nWith:\n${documentPreview(change.newText, 2040)}`;
      } else {
        content = change.content;
        preview = documentPreview(content, 4096);
      }
      const action = editing ? 'edit' : expected ? 'overwrite' : 'create';
      if (!permission.granted) {
        const resolution = await hub.createPending(callerId, {
          kind: 'approval', toolName: editing ? 'edit_doc' : 'write_doc', toolUseId: randomUUID(),
          input: { workspace: root, path, action, preview }, description: `${action} ${path} in ${root}`,
          allowScope: 'topic', sessionAllowPatterns: ['Markdown changes'], suggestions: [],
        }, signal);
        if (resolution?.kind !== 'approval' || (resolution.decision !== 'allow_once' && resolution.decision !== 'allow_session')) {
          throw new HubError(403, 'The user did not approve this change');
        }
        requireCurrentPermission();
        if (resolution.decision === 'allow_session') permission.granted = true;
      }
      await hub.withIdleRepository(root, async () => {
        const target = await documentPath(root, path);
        requireCurrentPermission();
        if (target.abs !== abs) throw new HubError(409, 'Workspace changed while awaiting approval');
        hub.requireRoomExecuteIdle(root);
        writeDocument(target.root, target.abs, content, expected);
      }, 'Writing a Room document');
      return json({ path, action });
    }
    tool('write_doc', {
      description: 'Create or overwrite a Markdown document only at the user’s explicit request. The user can approve once or allow Markdown changes by the current lead for this topic.',
      inputSchema: { path: pathSchema, content: z.string(), overwrite: z.boolean().default(false) },
    }, ({ path, ...change }) => changeDocument(path, change));
    tool('edit_doc', {
      description: 'Replace a unique literal passage in Markdown only at the user’s explicit request. The user can approve once or allow Markdown changes by the current lead for this topic.',
      inputSchema: { path: pathSchema, oldText: z.string().min(1), newText: z.string() },
    }, ({ path, ...change }) => changeDocument(path, change));
  }
  const scheduleView = ({ workspaceId, ...s }: ScheduleConfig & Record<string, unknown>) => ({ ...s, workspace: store.getWorkspace(workspaceId)?.path ?? null, model: s.model || 'Default', effort: s.effort || 'Default' });

  const timingSchema = {
    kind: z.enum(scheduleKinds),
    time: z.string().optional().describe('Host local time. once: YYYY-MM-DDTHH:mm. daily, weekdays (Mon–Fri) and interval_days: HH:mm. interval_hours: starting YYYY-MM-DDTHH:mm, defaults to the current minute.'),
    interval: z.number().int().min(1).max(365).optional().describe('Required for interval_days (1–365 calendar days) and interval_hours (1–168 elapsed hours).'),
    anchorDate: z.string().optional().describe('First date for interval_days, YYYY-MM-DD. Defaults to today on the host.'),
  };

  tool('list_schedules', {
    description: 'List scheduled tasks. Each run starts a new session in the project and sends the prompt.',
    inputSchema: {},
  }, () => {
    checkRoomLead();
    return json(scheduler.list().filter(visibleSchedule).map(scheduleView));
  });

  tool('create_schedule', {
    description: 'Create a scheduled task that, at each run, starts a new session in a project and sends the prompt. Only when the user asked for it. Write the prompt as a self-contained brief: the run has no access to this conversation. The user must approve in MinDeck. Model and effort default to MinDeck settings; permission mode always does.',
    inputSchema: {
      name: z.string().min(1),
      provider: z.enum(providerIds),
      prompt: z.string().min(1).describe('First message of each run'),
      ...timingSchema,
      workspace: z.string().optional().describe('Registered project path. A project Room uses its bound project. Other sessions default to their own project.'),
      model: z.string().optional().describe(`Only when the user asked for a specific model. ${Object.entries(modelOptions).map(([p, options]) => `${p}: ${options.map((o) => o.value).join(', ')}`).join('; ')}`),
      effort: z.string().optional().describe(`Only when the user asked for a specific thinking effort. claude: ${effortOptions.claude.map((o) => o.value).join(', ')}; codex: ${effortOptions.codex.map((o) => o.value).join(', ')}; deepseek: none; gemini and agy-claude: ${effortOptions.gemini.map((o) => o.value).join(', ')}`),
    },
  }, async ({ name, provider, prompt, workspace, model, effort, ...timing }) => {
    checkRoomLead();
    const resolved = hub.resolveSessionConfig(provider, { model, effort });
    const config = scheduler.validate({ name, provider, workspaceId: roomWorkspaceId(workspace), model: resolved.model ?? '', effort: resolved.effort ?? '', permissionMode: resolved.permissionMode, prompt, ...timing, enabled: true, allowChildSessions: false });
    await approve('MinDeck: create scheduled task', scheduleView(config), `Create a scheduled task that runs unattended with the permission mode shown · ${describeSchedule(config, true)}`);
    return json(scheduleView(scheduler.create(config)));
  });

  tool('update_schedule', {
    description: 'Update only the supplied fields of a scheduled task. The user must approve in MinDeck. Changing provider resets model and effort to that provider\'s MinDeck settings unless supplied. Permission mode and automatic child session approval can only be changed in Automations.',
    inputSchema: {
      id: z.string(),
      name: z.string().min(1).optional(),
      provider: z.enum(providerIds).optional(),
      prompt: z.string().min(1).optional(),
      ...timingSchema,
      kind: timingSchema.kind.optional().describe('When switching, supply the timing fields required by the new kind.'),
      workspace: (leadRoomId === undefined ? z.string() : z.string().min(1)).optional().describe('Project path from list_workspaces'),
      model: z.string().optional(),
      effort: z.string().optional(),
      enabled: z.boolean().optional(),
    },
  }, async ({ id, workspace, provider, model, effort, ...rest }) => {
    checkRoomLead();
    const current = getSchedule(id);
    const switched = provider !== undefined && provider !== current.provider;
    const resolved = hub.resolveSessionConfig(provider ?? current.provider, { model: model ?? (switched ? undefined : current.model), effort: effort ?? (switched ? undefined : current.effort) });
    const kind = rest.kind ?? current.kind;
    const sameKind = kind === current.kind;
    const sameClock = [kind, current.kind].every((k) => k === 'daily' || k === 'weekdays');
    const config = scheduler.validate({
      name: rest.name ?? current.name, provider: provider ?? current.provider, workspaceId: workspace ? roomWorkspaceId(workspace) : current.workspaceId,
      model: resolved.model ?? '', effort: resolved.effort ?? '', permissionMode: current.permissionMode,
      prompt: rest.prompt ?? current.prompt, enabled: rest.enabled ?? current.enabled, kind,
      time: rest.time ?? (sameKind || sameClock ? current.time : undefined),
      interval: rest.interval ?? (sameKind ? current.interval : undefined), anchorDate: rest.anchorDate,
    }, current);
    await approve('MinDeck: update scheduled task', scheduleView(config), `Update scheduled task "${current.name}" · ${describeSchedule(config, true)}`, current);
    return json(scheduleView(scheduler.update(id, { ...config, allowChildSessions: undefined })));
  });

  tool('delete_schedule', {
    description: 'Delete a scheduled task. The user must approve in MinDeck.',
    inputSchema: { id: z.string() },
  }, async ({ id }) => {
    checkRoomLead();
    const current = getSchedule(id);
    await approve('MinDeck: delete scheduled task', scheduleView(current), `Delete scheduled task "${current.name}"`, current);
    scheduler.remove(id);
    return json({ ok: true });
  });

  if (leadRoomId && leadRoomId !== globalRoomId && rooms) {
    const memoryRoom = () => rooms.get(leadRoomId);
    tool('remember', {
      description: 'Save a lasting fact, preference or rule for the current project.',
      inputSchema: z.object({ text: z.string().min(1) }).strict(),
    }, ({ text }) => json({ id: memoryRoom().remember(text).id }));

    tool('forget', {
      description: 'Remove an outdated or incorrect memory from the current project.',
      inputSchema: { id: z.string().describe('The id shown in brackets in your memory list') },
    }, ({ id }) => {
      memoryRoom().forget(id);
      return json({ ok: true });
    });
  }

  return server;
}

function localDateTime(text: string): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(text);
  if (!m) throw new HubError(400, 'at must be YYYY-MM-DDTHH:mm');
  return new Date(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!);
}

function waitWhileRunning(hub: Hub, id: string, waitSec: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      unsubscribe();
      resolve();
    };
    const timer = setTimeout(done, waitSec * 1000);
    signal.addEventListener('abort', done, { once: true });
    const unsubscribe = hub.subscribe(id, (m) => {
      if (m.type === 'event' && m.event.type === 'session.status' && m.event.payload.status !== 'running') done();
    }, done);
  });
}
