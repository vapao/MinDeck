import { startHeartbeat } from './ws-heartbeat';
import { registerTerminalRoute } from './terminal-route';
import { registerTtsRoutes } from './tts';
import { outputFile } from './output-files';
import { registerProjectRoutes, workspaceOutputFile } from './project-routes';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, resolve } from 'node:path';
import Fastify from 'fastify';
import { z } from 'zod';
import websocket from '@fastify/websocket';
import { registerAttachmentRoutes } from './attachment-routes';
import fastifyStatic from '@fastify/static';
import { scheduleKinds, ttsModels, maxAttachmentsPerMessage, providerIds, roomProviders, secretNamePattern } from '@mindeck/shared';
import type { ForkTopicBody, RoomReviewBody, RoomMessageBody, RoomInterruptBody, UpdateRoomConfigBody } from '@mindeck/shared';
import type { StartReviewBody } from '@mindeck/shared';
import type { ClientMessage, CreateServiceBody, CreateSessionBody, CreateTodoBody, UpdateTodoBody, CreateWorkspaceBody, ForkSessionBody, ForkSessionResponse, ListDirsResponse, ResolvePendingBody, SaveSecretBody, ScheduleInput, UpdateSecretBody, SendMessageBody, ServerMessage, SkillInput, SkillImportBody, UpdateServiceBody, UpdateSessionBody, UpdateSettingsBody, UpdateWorkspaceBody, UsageResponse, Workspace } from '@mindeck/shared';
import { openStore } from './store/db';
import { createAttachmentStore } from './store/attachments';
import { createHub, HubError } from './hub';
import { coordinateConfigSchema } from './review';
import { verifyDeepseekConnection } from './providers/claude';
import { createSkillLibrary } from './skills';
import { listEntries } from './changes';
import { createServices } from './services';
import { mindeckMcpFor, registerMcpRoute } from './mcp';
import { readUpdateStatus } from './update-status';
import { createScheduler } from './schedules';
import { createRooms } from './room';
import { createPush } from './push';

const repoRoot = resolve(import.meta.dirname, '../../..');
// 8004 只监听本机；开发时由 vite dev server 代理，生产由 Tailscale Serve 8450 映射到这里
const port = Number(process.env.MINDECK_PORT ?? 8004);
const dbPath = process.env.MINDECK_DB ?? resolve(repoRoot, 'data/mindeck.db');
const uploadsDir = process.env.MINDECK_UPLOADS ?? resolve(repoRoot, 'data/uploads');
// 工作区（方案 §11.3 allowlist）由 UI 从家目录内浏览添加，存 workspaces 表；目录浏览也限定在家目录内
const home = homedir();
// 生产模式由 Hub 直接托管前端构建产物（方案 §11.2：只监听本机，Tailscale Serve 映射到这个端口）；目录不存在则只提供 API，前端走 vite dev server
const webDist = process.env.MINDECK_WEB_DIST ?? resolve(repoRoot, 'apps/web/dist');

mkdirSync(dirname(dbPath), { recursive: true });
const store = openStore(dbPath, uploadsDir);
const attachments = createAttachmentStore(store, uploadsDir);
const push = createPush(store);
const skills = createSkillLibrary(resolve(dirname(dbPath), 'skills'));
const hub = createHub(store, attachments, (sessionId) => mindeckMcpFor(`http://127.0.0.1:${port}/mcp`, sessionId), push, undefined, undefined, skills);
const services = createServices(store, resolve(dirname(dbPath), 'logs/services'));
const rooms = createRooms(store, hub, attachments, resolve(dirname(dbPath), 'room'));
const scheduler = createScheduler(store, hub);
// 源码运行保留默认项目；安装版通过环境变量跳过，让用户在 Projects 添加目录。
if (process.env.MINDECK_SEED_WORKSPACE !== '0' && store.listWorkspaces().length === 0) store.createWorkspace({ id: randomUUID(), path: repoRoot, alias: basename(repoRoot), createdAt: new Date().toISOString() });

const app = Fastify({ logger: true });
const instanceId = randomUUID();
await app.register(websocket, {
  async preClose() {
    // 静默掉线的客户端无法完成 WS 关闭握手，不能让它拖住后续 onClose。
    for (const socket of app.websocketServer.clients) socket.terminate();
    await new Promise<void>((resolve, reject) => app.websocketServer.close((error?: Error) => error ? reject(error) : resolve()));
  },
});

app.setErrorHandler((err: Error & { statusCode?: number }, _req, reply) => {
  if (!(err instanceof HubError)) app.log.error(err);
  return reply.code(err.statusCode ?? 500).send({ message: err.message });
});

await app.register(fastifyStatic, {
  root: webDist,
  serve: existsSync(webDist),
  // 预览文件自行设置 no-store；只有 vite 的哈希产物可永久缓存。
  setHeaders: (reply, path) => {
    if (!reply.hasHeader('cache-control')) reply.header('cache-control', path.includes('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache');
  },
});
if (existsSync(webDist)) {
  // SPA 路由（/new、/s/:id）直接打开或刷新时回 index.html
  app.setNotFoundHandler((req, reply) => {
    if (req.method === 'GET' && !req.url.startsWith('/api/') && !req.url.startsWith('/ws')) return reply.sendFile('index.html');
    return reply.code(404).send({ message: 'Not Found' });
  });
  app.log.info({ webDist }, 'serving web build');
}

const insideHome = (p: string) => p === home || p.startsWith(`${home}/`);

app.get('/api/update-status', (_req, reply) => reply.header('cache-control', 'no-store').send({
  instanceId, update: readUpdateStatus(resolve(dirname(dbPath), 'update-status.json')),
}));

app.get('/api/workspaces', () => store.listWorkspaces());

app.post<{ Body: CreateWorkspaceBody }>(
  '/api/workspaces',
  { schema: { body: { type: 'object', required: ['path', 'alias'], properties: { path: { type: 'string' }, alias: { type: 'string', minLength: 1 } } } } },
  (req, reply) => {
    const path = resolve(req.body.path);
    if (!insideHome(path)) throw new HubError(400, 'Only directories inside the home folder can be added');
    if (!existsSync(path) || !statSync(path).isDirectory()) throw new HubError(400, 'Directory not found');
    if (store.getWorkspaceByPath(path)) throw new HubError(409, 'Directory already added');
    const w: Workspace = { id: randomUUID(), path, alias: req.body.alias.trim(), createdAt: new Date().toISOString() };
    return reply.code(201).send(store.createWorkspace(w));
  },
);

app.patch<{ Params: { id: string }; Body: UpdateWorkspaceBody }>(
  '/api/workspaces/:id',
  { schema: { body: { type: 'object', required: ['alias'], properties: { alias: { type: 'string', minLength: 1 } } } } },
  (req) => {
    if (!store.setWorkspaceAlias(req.params.id, req.body.alias.trim())) throw new HubError(404, 'Workspace not found');
    return store.getWorkspace(req.params.id);
  },
);

app.delete<{ Params: { id: string } }>('/api/workspaces/:id', async (req) => {
  const { id } = req.params;
  if (services.anyRunning(id)) throw new HubError(409, 'Stop the project services first');
  rooms.requireIdle(id);
  const result = store.deleteWorkspace(id);
  if (result === 'missing') throw new HubError(404, 'Workspace not found');
  if (result === 'scheduled') throw new HubError(409, 'In Automations, move or delete all scheduled tasks for this project, including disabled tasks.');
  rooms.releaseWorkspace(id);
  await terminals.stop(id);
  return { ok: true };
});

// 密钥：值只在 GET /api/secrets/:id/value 下发，列表不带
const secretScope = (workspaceId: string | null) => {
  if (workspaceId !== null && !store.getWorkspace(workspaceId)) throw new HubError(400, 'Workspace not found');
  return workspaceId;
};
const secretFields = { workspaceId: { type: ['string', 'null'] }, username: { type: ['string', 'null'] }, description: { type: 'string' }, value: { type: 'string', minLength: 1 } };
const secretUsername = (username: string | null) => username?.trim() || null;
app.get('/api/secrets', (_req, reply) => reply.header('cache-control', 'no-store').send(store.listSecrets()));
app.get<{ Params: { id: string } }>('/api/secrets/:id/value', (req, reply) => {
  const value = store.getSecretValue(req.params.id);
  if (value === undefined) throw new HubError(404, 'Secret not found');
  return reply.header('cache-control', 'no-store').send({ value });
});
app.post<{ Body: SaveSecretBody }>(
  '/api/secrets',
  { schema: { body: { type: 'object', additionalProperties: false, required: ['workspaceId', 'name', 'username', 'description', 'value'], properties: { ...secretFields, name: { type: 'string', pattern: secretNamePattern } } } } },
  (req, reply) => reply.code(201).send(store.saveSecret(secretScope(req.body.workspaceId), req.body.name, secretUsername(req.body.username), req.body.description.trim(), req.body.value)),
);
app.patch<{ Params: { id: string }; Body: UpdateSecretBody }>(
  '/api/secrets/:id',
  { schema: { body: { type: 'object', additionalProperties: false, required: ['workspaceId', 'username', 'description'], properties: secretFields } } },
  (req) => {
    const secret = store.updateSecret(req.params.id, secretScope(req.body.workspaceId), secretUsername(req.body.username), req.body.description.trim(), req.body.value);
    if (secret === 'conflict') throw new HubError(409, 'A secret with this name already exists in that scope');
    if (!secret) throw new HubError(404, 'Secret not found');
    return secret;
  },
);
app.delete<{ Params: { id: string } }>('/api/secrets/:id', (req) => {
  if (!store.deleteSecret(req.params.id)) throw new HubError(404, 'Secret not found');
  return { ok: true };
});

// 项目服务（切片 14）：命令由用户配置、Hub 以登录 shell 执行，风险等同 bypass 会话（§11.3）
const serviceConfig = { name: { type: 'string', minLength: 1 }, command: { type: 'string', minLength: 1 }, subdir: { type: 'string' }, url: { type: 'string' } };
app.get('/api/services', () => services.list());
app.post<{ Body: CreateServiceBody }>(
  '/api/services',
  { schema: { body: { type: 'object', required: ['workspaceId', 'name', 'command', 'subdir', 'url'], properties: { workspaceId: { type: 'string' }, ...serviceConfig } } } },
  (req, reply) => reply.code(201).send(services.create(req.body)),
);
app.patch<{ Params: { id: string }; Body: UpdateServiceBody }>(
  '/api/services/:id',
  { schema: { body: { type: 'object', required: ['name', 'command', 'subdir', 'url'], properties: serviceConfig } } },
  (req) => services.update(req.params.id, req.body),
);
app.delete<{ Params: { id: string } }>('/api/services/:id', (req) => {
  services.remove(req.params.id);
  return { ok: true };
});
for (const action of ['start', 'stop', 'restart'] as const) {
  app.post<{ Params: { id: string } }>(`/api/services/:id/${action}`, async (req) => {
    await services[action](req.params.id);
    return { ok: true };
  });
}
app.get<{ Params: { id: string }; Querystring: { cursor?: string } }>('/api/services/:id/log', (req, reply) => reply.header('cache-control', 'no-store').send(services.log(req.params.id, req.query.cursor)));

const scheduleBody = { schema: { body: { type: 'object', additionalProperties: false, required: ['name', 'provider', 'workspaceId', 'model', 'effort', 'permissionMode', 'prompt', 'kind', 'enabled'], properties: {
  name: { type: 'string' }, provider: { enum: providerIds }, workspaceId: { type: 'string' }, model: { type: 'string' }, effort: { type: 'string' },
  permissionMode: { type: 'string' }, prompt: { type: 'string' }, kind: { enum: scheduleKinds }, time: { type: 'string' }, enabled: { type: 'boolean' }, allowChildSessions: { type: 'boolean' },
  // 让调度器按周期校验原始间隔值，防止 Fastify 把 true 等输入转成整数。
  interval: { description: 'Integer from 1 to 365 days or 1 to 168 hours' }, anchorDate: { type: 'string' },
} } } };
app.get('/api/schedules', () => scheduler.list());
app.post<{ Body: ScheduleInput }>('/api/schedules', scheduleBody, (req, reply) => reply.code(201).send(scheduler.create(req.body)));
app.patch<{ Params: { id: string }; Body: ScheduleInput }>('/api/schedules/:id', scheduleBody, (req) => scheduler.update(req.params.id, req.body));
app.delete<{ Params: { id: string } }>('/api/schedules/:id', (req) => {
  scheduler.remove(req.params.id);
  return { ok: true };
});
app.post<{ Params: { id: string } }>('/api/schedules/:id/run', (req) => ({ sessionId: scheduler.runNow(req.params.id) }));

// 目录浏览（给添加工作区用）：只列家目录内的子目录，跳过隐藏目录；读不了的目录（权限）直接跳过
app.get<{ Querystring: { path?: string } }>('/api/fs/dirs', (req): ListDirsResponse => {
  const path = resolve(req.query.path ?? home);
  if (!insideHome(path)) throw new HubError(400, 'Only directories inside the home folder can be browsed');
  if (!existsSync(path) || !statSync(path).isDirectory()) throw new HubError(404, 'Directory not found');
  const dirs = readdirSync(path, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
    .map((d) => ({ name: d.name, path: resolve(path, d.name) }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return { path, parent: path === home ? null : dirname(path), dirs };
});

registerTtsRoutes(app, store, () => hub.settings().tts, resolve(dirname(dbPath), 'tts'));

app.get('/api/settings', (_req, reply) => reply.header('cache-control', 'no-store').send(hub.settings()));

// 密钥只在用户点眼睛时单独读取，不进入普通设置响应或客户端查询缓存。
app.post('/api/settings/deepseek/reveal-key', (_req, reply) => reply.header('cache-control', 'no-store').send({ apiKey: store.getDeepseekApiKey() }));

app.post('/api/settings/deepseek/test', async () => {
  hub.requireAvailable('deepseek');
  const { baseUrl, model } = hub.settings().deepseek;
  const apiKey = store.getDeepseekApiKey();
  try {
    return await verifyDeepseekConnection(repoRoot, { baseUrl, apiKey }, model);
  } catch (error) {
    // 上游错误可能包含认证信息，不写入日志或回传密钥。
    throw new HubError(502, (error instanceof Error ? error.message : String(error)).replaceAll(apiKey, '[redacted]'));
  }
});

const ttsSettings = {
  type: 'object', required: ['provider', 'region', 'model', 'voiceId'], additionalProperties: false,
  properties: { provider: { const: 'minimax' }, mode: { enum: ['summary', 'full'] }, region: { enum: ['cn', 'global'] }, model: { enum: ttsModels },
    voiceId: { type: 'string', minLength: 1 }, apiKey: { type: 'string' } },
};
const overrideValue = { type: ['string', 'null'] };
const roleSettings = {
  type: 'object', required: ['provider'], additionalProperties: false,
  properties: { provider: { enum: providerIds }, model: overrideValue, effort: overrideValue },
};
const roomSettings = {
  type: 'object', required: ['defaultLead'], additionalProperties: false,
  properties: { defaultLead: { enum: roomProviders }, leadModel: overrideValue, leadEffort: overrideValue, worker: roleSettings },
};
const providerDefaults = {
  type: 'object',
  required: ['model', 'effort', 'permissionMode'],
  properties: { enabled: { type: 'boolean' }, model: { type: 'string' }, effort: { type: 'string' }, permissionMode: { type: 'string' } },
};
app.put<{ Body: UpdateSettingsBody }>(
  '/api/settings',
  { schema: { body: { type: 'object', required: ['claude', 'codex', 'deepseek'], properties: { tts: ttsSettings, room: roomSettings, reviewer: { ...roleSettings, properties: { ...roleSettings.properties, autoReview: { description: 'Automatically review high-risk Room changes' } } }, claude: providerDefaults, 'agy-claude': providerDefaults, gemini: providerDefaults, codex: { ...providerDefaults, additionalProperties: false }, sessionInstructions: { description: 'Engineering instructions for new project sessions' }, roomInstructions: { description: 'Discussion and delegation instructions for Room leads and advisors' }, deepseek: { ...providerDefaults, required: [...providerDefaults.required, 'baseUrl'], properties: { ...providerDefaults.properties, baseUrl: { type: 'string' }, apiKey: { type: 'string' } } } } } } },
  (req) => {
    const wasPaused = rooms.get().config().lead === null;
    hub.updateSettings(req.body);
    rooms.settingsChanged(wasPaused);
    return hub.settings();
  },
);

const overridePatch = z.string().nullable().optional();
const rolePatch = z.strictObject({ provider: z.enum(providerIds).optional(), model: overridePatch, effort: overridePatch });
const providerPatch = z.strictObject({
  enabled: z.boolean(), model: z.string(), effort: z.string(), permissionMode: z.enum(['approval', 'bypass']),
}).partial();
const settingsPatch = z.strictObject({
  sessionInstructions: z.string(), roomInstructions: z.string(),
  reviewer: rolePatch.extend({ autoReview: z.boolean().optional() }),
  room: z.strictObject({ defaultLead: z.enum(roomProviders).optional(), leadModel: overridePatch, leadEffort: overridePatch, worker: rolePatch.optional() }),
  claude: providerPatch, codex: providerPatch, gemini: providerPatch, 'agy-claude': providerPatch,
  deepseek: providerPatch.extend({ baseUrl: z.string().optional(), apiKey: z.string().optional() }),
  tts: z.strictObject({ provider: z.literal('minimax'), mode: z.enum(['summary', 'full']), region: z.enum(['cn', 'global']),
    model: z.enum(ttsModels), voiceId: z.string(), apiKey: z.string() }).partial(),
}).partial();
app.patch('/api/settings', (req) => {
  const patch = settingsPatch.safeParse(req.body);
  if (!patch.success) throw new HubError(400, patch.error.issues.map(i => i.path.join('.') + ' ' + i.message).join(', '));
  const wasPaused = rooms.get().config().lead === null;
  hub.updateSettings(patch.data);
  rooms.settingsChanged(wasPaused);
  return hub.settings();
});

app.get<{ Params: { id: string }; Querystring: { beforeSeq: number } }>('/api/sessions/:id/history', {
  schema: { querystring: { type: 'object', required: ['beforeSeq'], properties: { beforeSeq: { type: 'integer', minimum: 1 } } } },
}, (req) => {
  hub.getSession(req.params.id);
  return store.sessionHistory(req.params.id, req.query.beforeSeq);
});
app.get('/api/usage', (): UsageResponse => hub.usage);

app.get('/api/sessions', () => hub.listSessions());

app.post<{ Body: CreateSessionBody }>(
  '/api/sessions',
  {
    schema: {
      body: {
        type: 'object',
        required: ['provider', 'cwd'],
        properties: { provider: { type: 'string' }, cwd: { type: 'string' }, model: { type: 'string' }, effort: { type: 'string' }, permissionMode: { type: 'string' } },
      },
    },
  },
  (req, reply) =>
    reply.code(201).send(hub.createSession(req.body.provider, req.body.cwd, { model: req.body.model, effort: req.body.effort, permissionMode: req.body.permissionMode })),
);

const sendMessageSchema = z.object({
  text: z.string(),
  attachmentIds: z.array(z.string()).max(maxAttachmentsPerMessage).optional(),
  workflow: z.discriminatedUnion('kind', [
    z.object({ kind: z.enum(['clarify', 'simplify']) }),
    z.strictObject({ kind: z.literal('coordinate'), config: coordinateConfigSchema }),
  ]).optional(),
});
app.post<{ Params: { id: string }; Body: SendMessageBody }>(
  '/api/sessions/:id/messages',
  {
    schema: { body: sendMessageSchema },
    validatorCompiler: () => (body) => {
      const parsed = sendMessageSchema.safeParse(body);
      return parsed.success ? { value: parsed.data } : { error: parsed.error };
    },
  },
  (req, reply) => reply.code(202).send(hub.sendUserMessage(req.params.id, req.body)),
);

app.post<{ Params: { id: string }; Body: StartReviewBody }>('/api/sessions/:id/reviews', {
  schema: { body: { type: 'object', additionalProperties: false, required: ['kind'], properties: {
    provider: { enum: providerIds }, autoNotify: { type: 'boolean' }, includeContext: { type: 'boolean' },
    kind: { enum: ['clarify', 'plan', 'code', 'simplify'] }, focus: { type: 'string', maxLength: 4000 },
  } } },
}, (req, reply) => {
  const session = hub.startReview(req.params.id, req.body);
  return reply.code(session.id === req.params.id ? 202 : 201).send(session);
});

registerProjectRoutes(app, '/api/sessions/:id', (id) => hub.getSession(id).cwd, outputFile, hub);
function workspaceCwd(id: string) {
  const workspace = store.getWorkspace(id);
  if (!workspace) throw new HubError(404, 'Workspace not found');
  return workspace.path;
}
const terminals = registerTerminalRoute(app, workspaceCwd);
registerProjectRoutes(app, '/api/workspaces/:id', workspaceCwd, workspaceOutputFile, hub);

app.get<{ Params: { id: string }; Querystring: { q?: string } }>('/api/sessions/:id/entries', (req) => listEntries(hub.getSession(req.params.id).cwd, req.query.q ?? ''));
app.get<{ Params: { id: string }; Querystring: { q?: string } }>('/api/workspaces/:id/entries', {
  schema: { querystring: { type: 'object', properties: { q: { type: 'string' } } } },
}, (req) => listEntries(workspaceCwd(req.params.id), req.query.q ?? '', 'project'));

const skillBody = { type: 'object', required: ['name', 'description', 'content'], properties: {
  name: { type: 'string' }, description: { type: 'string' }, trigger: { enum: ['manual', 'auto'] }, content: { type: 'string' },
} };
app.get('/api/skills', () => ({ skills: skills.list() }));
app.get('/api/skills/local-candidates', () => skills.candidates());
app.post<{ Body: SkillImportBody }>('/api/skills/import', { schema: { body: { type: 'object', required: ['sourcePaths'], properties: {
  sourcePaths: { type: 'array', items: { type: 'string' }, minItems: 1 }, overwrite: { type: 'boolean' },
} } } }, (req) => skills.importLocal(req.body));
app.get<{ Params: { name: string } }>('/api/skills/:name', (req) => skills.get(req.params.name));
app.post<{ Body: SkillInput }>('/api/skills', { schema: { body: skillBody } }, (req, reply) => reply.code(201).send(skills.save(req.body)));
app.put<{ Params: { name: string }; Body: Omit<SkillInput, 'name'> & { name?: string } }>('/api/skills/:name', {
  schema: { body: { ...skillBody, required: ['description', 'content'] } },
}, (req) => skills.save({ ...req.body, name: req.body.name ?? req.params.name }, req.params.name));
app.delete<{ Params: { name: string } }>('/api/skills/:name', (req) => { skills.remove(req.params.name); return { ok: true }; });
app.get<{ Params: { id: string } }>('/api/sessions/:id/skills', (req) => {
  hub.getSession(req.params.id);
  return { skills: skills.list() };
});

// Fastify 会把 null 强转为空字符串。先拒绝原始 null，再沿用普通会话的字符串校验。
const sessionString = { allOf: [{ not: { const: null } }, { type: 'string' }] };
app.patch<{ Params: { id: string }; Body: UpdateSessionBody }>(
  '/api/sessions/:id',
  { schema: { body: { type: 'object', properties: { archived: { type: 'boolean' }, provider: { enum: providerIds }, model: sessionString, effort: sessionString, spawnGranted: { type: 'boolean' } }, oneOf: [{ required: ['archived'] }, { required: ['provider'] }, { required: ['model', 'effort'] }, { required: ['spawnGranted'] }] } } },
  (req) =>
    'provider' in req.body ? hub.setProvider(req.params.id, req.body.provider)
    : 'model' in req.body ? hub.setModel(req.params.id, req.body.model, req.body.effort)
    : 'spawnGranted' in req.body ? hub.setSpawnGranted(req.params.id, req.body.spawnGranted)
    : hub.setArchived(req.params.id, req.body.archived),
);

app.post<{ Params: { id: string }; Body: ForkSessionBody }>(
  '/api/sessions/:id/fork',
  { schema: { body: { type: 'object', required: ['rewind'], properties: { beforeSeq: { type: 'integer' }, rewind: { type: 'boolean' } } } } },
  (req): Promise<ForkSessionResponse> => hub.forkSession(req.params.id, req.body.beforeSeq, req.body.rewind),
);

app.delete<{ Params: { id: string }; Querystring: { descendants?: boolean } }>(
  '/api/sessions/:id',
  { schema: { querystring: { type: 'object', properties: { descendants: { type: 'boolean' } } } } },
  (req) => {
    hub.deleteSession(req.params.id, req.query.descendants);
    return { ok: true };
  },
);

app.post<{ Params: { id: string } }>('/api/sessions/:id/interrupt', async (req) => {
  await hub.interrupt(req.params.id);
  return { ok: true };
});

await registerAttachmentRoutes(app, attachments, hub.getSession);

app.post<{ Params: { id: string }; Body: ResolvePendingBody }>(
  '/api/pending/:id/resolve',
  { schema: { body: { type: 'object', required: ['kind'], properties: { kind: { type: 'string', enum: ['approval', 'question'] } } } } },
  (req) => hub.resolvePending(req.params.id, req.body),
);

app.post<{ Params: { id: string } }>('/api/pending/:id/dismiss', (req) => {
  hub.dismissPending(req.params.id);
  return { ok: true };
});

app.get<{ Querystring: { done?: boolean } }>('/api/inbox', { schema: { querystring: { type: 'object', properties: { done: { type: 'boolean' } } } } }, (req, reply) =>
  reply.header('cache-control', 'no-store').send(hub.inbox(req.query.done ?? false)));
app.post<{ Params: { id: string } }>('/api/reports/:id/read', (req) => {
  hub.markReportRead(req.params.id);
  return { ok: true };
});

app.get<{ Querystring: { done?: boolean } }>('/api/todos', { schema: { querystring: { type: 'object', properties: { done: { type: 'boolean' } } } } }, (req, reply) =>
  reply.header('cache-control', 'no-store').send(hub.listTodos(req.query.done ?? false)));
app.post<{ Body: CreateTodoBody }>('/api/todos', { schema: { body: { type: 'object', required: ['title'], properties: { title: { type: 'string' } } } } }, (req) => hub.createTodo(req.body));
app.patch<{ Params: { id: string }; Body: UpdateTodoBody }>('/api/todos/:id', { schema: { body: { type: 'object' } } }, (req) => hub.updateTodo(req.params.id, req.body));
app.delete<{ Params: { id: string } }>('/api/todos/:id', (req) => {
  hub.deleteTodo(req.params.id);
  return { ok: true };
});

app.get('/api/wakeups', (_req, reply) => reply.header('cache-control', 'no-store').send(hub.listWakeups()));
app.delete<{ Params: { id: string } }>('/api/wakeups/:id', (req) => {
  hub.cancelWakeup(req.params.id);
  return { ok: true };
});


type MemoryParams = { roomId: string; id: string };
const memoryPath = '/api/rooms/:roomId/memories';
const memoryText = { type: 'string', minLength: 1 };
app.get<{ Params: MemoryParams }>(memoryPath, (req, reply) =>
  reply.header('cache-control', 'no-store').send(rooms.get(req.params.roomId).listMemories()));
app.post<{ Params: MemoryParams; Body: { text: string } }>(memoryPath, {
  schema: { body: { type: 'object', required: ['text'], additionalProperties: false, properties: { text: memoryText, scope: false } } },
}, (req, reply) => reply.code(201).send(rooms.get(req.params.roomId).remember(req.body.text)));
app.patch<{ Params: MemoryParams; Body: { text: string } }>(memoryPath + '/:id', {
  schema: { body: { type: 'object', required: ['text'], additionalProperties: false, properties: { text: memoryText } } },
}, (req) => {
  rooms.get(req.params.roomId).updateMemory(req.params.id, req.body.text);
  return { ok: true };
});
app.delete<{ Params: MemoryParams }>(memoryPath + '/:id', (req) => {
  rooms.get(req.params.roomId).forget(req.params.id);
  return { ok: true };
});

app.get('/api/rooms', () => rooms.list());
type RoomParams = { roomId?: string; topicId?: string };
const speakerList = { type: 'array', items: { type: 'string', enum: roomProviders }, uniqueItems: true };
for (const base of ['/api/room', '/api/rooms/:roomId', '/api/rooms/:roomId/topics/:topicId']) {
  app.get<{ Params: RoomParams }>(base, (req, reply) => {
    const room = rooms.get(req.params.roomId, req.params.topicId);
    return reply.header('cache-control', 'no-store').send({ ...room.state(), ...room.page(undefined, 30) });
  });
  app.get<{ Params: RoomParams }>(`${base}/tasks`, (req, reply) =>
    reply.header('cache-control', 'no-store').send(rooms.get(req.params.roomId, req.params.topicId).taskList()));
  app.get<{ Params: RoomParams; Querystring: { beforeSeq?: number; limit?: number } }>(`${base}/entries`, {
    schema: { querystring: { type: 'object', properties: { beforeSeq: { type: 'integer', minimum: 1 }, limit: { type: 'integer', minimum: 1, maximum: 200 } } } },
  }, (req) => rooms.get(req.params.roomId, req.params.topicId).page(req.query.beforeSeq, req.query.limit));
  app.patch<{ Params: RoomParams; Body: UpdateRoomConfigBody }>(`${base}/config`, {
    schema: { body: { type: 'object', anyOf: [{ required: ['lead'] }, { required: ['enabled'] }], properties: { lead: { type: 'string', enum: roomProviders }, enabled: speakerList } } },
  }, (req) => rooms.get(req.params.roomId, req.params.topicId).configure(req.body));
  app.post<{ Params: RoomParams; Body: RoomMessageBody }>(`${base}/messages`, {
    schema: { body: { type: 'object', required: ['text'], properties: { text: { type: 'string' }, speakers: speakerList, workflow: { const: 'clarify' },
      attachmentIds: { type: 'array', maxItems: maxAttachmentsPerMessage, items: { type: 'string' } } } } },
  }, async (req, reply) => reply.code(202).send(await rooms.get(req.params.roomId, req.params.topicId).send(req.body)));
  app.post<{ Params: RoomParams; Body: RoomReviewBody }>(`${base}/reviews`, async (req, reply) =>
    reply.code(202).send(await rooms.get(req.params.roomId, req.params.topicId).review(req.body)));
  app.post<{ Params: RoomParams; Body: RoomInterruptBody }>(`${base}/interrupt`, {
    schema: { body: { type: 'object', properties: { provider: { type: 'string', enum: roomProviders } } } },
  }, (req) => rooms.get(req.params.roomId, req.params.topicId).interrupt(req.body.provider));
}
for (const base of ['/api/rooms/:roomId', '/api/rooms/:roomId/topics/:topicId']) {
  app.get<{ Params: RoomParams }>(base + '/reviews/status', req => rooms.get(req.params.roomId, req.params.topicId).reviewStatus());
  app.post<{ Params: { roomId: string; topicId?: string } }>(base + '/reset', req => rooms.remove(req.params.roomId, req.params.topicId, true));
}
type TopicParams = { roomId: string; topicId: string };
app.get<{ Params: { roomId: string } }>('/api/rooms/:roomId/topics/closed', (req, reply) =>
  reply.header('cache-control', 'no-store').send(rooms.closedTopics(req.params.roomId)));
app.post<{ Params: TopicParams }>('/api/rooms/:roomId/topics/:topicId/restore', req => rooms.restore(req.params.roomId, req.params.topicId));
app.post<{ Params: TopicParams }>('/api/rooms/:roomId/topics', req => rooms.add(req.params.roomId));
app.post<{ Params: TopicParams; Body: ForkTopicBody }>('/api/rooms/:roomId/topics/:topicId/fork', req => {
  const seq = req.body?.seq;
  if (!Number.isSafeInteger(seq) || seq < 1) throw new HubError(400, 'Expected a positive integer message sequence');
  return rooms.fork(req.params.roomId, req.params.topicId, seq);
});
app.delete<{ Params: TopicParams }>('/api/rooms/:roomId/topics/:topicId', req => rooms.remove(req.params.roomId, req.params.topicId, false));
app.post<{ Params: TopicParams; Body: { seq: number } }>('/api/rooms/:roomId/topics/:topicId/read', {
  schema: { body: { type: 'object', required: ['seq'], properties: { seq: { type: 'integer', minimum: 0 } } } }
}, req => {
  const room = rooms.get(req.params.roomId, req.params.topicId);
  store.markTopicRead(room.topicId, Math.min(req.body.seq, store.roomHistorySummary(room.topicId).lastSeq));
  return { ok: true };
});

registerMcpRoute(app, hub, store, services, scheduler, rooms);

// 浏览器允许任意站点跨站发起 WebSocket（§11.3 Origin 检查）：Origin 存在时必须与访问的 Host 一致；非浏览器客户端没有 Origin，放行
const checkOrigin = (req: { headers: { origin?: string; host?: string } }) => !req.headers.origin || req.headers.origin.endsWith(`//${req.headers.host}`);

app.get('/ws', { websocket: true, preValidation: (req, reply, done) => (checkOrigin(req) ? done() : void reply.code(403).send({ message: 'Origin mismatch' })) }, (socket, req) => {
  const send = (m: ServerMessage) => socket.send(JSON.stringify(m));
  const subscriptions = new Map<string, () => void>();
  startHeartbeat(socket);

  socket.on('message', (data: { toString(): string }) => {
    let msg: ClientMessage;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return send({ type: 'error', code: 'bad_json', message: 'Message is not valid JSON' });
    }
    switch (msg.type) {
      case 'room.subscribe': {
        if (!Number.isSafeInteger(msg.afterSeq) || msg.afterSeq < 0) return send({ type: 'error', code: 'bad_cursor', message: 'Invalid Room cursor' });
        let room;
        try {
          room = rooms.get(msg.roomId, msg.topicId);
        } catch (error) {
          if (error instanceof HubError && error.statusCode === 404) return send({ type: 'error', code: 'not_found', message: error.message });
          throw error;
        }
        subscriptions.get('room')?.();
        subscriptions.set('room', room.subscribe(msg.afterSeq, send));
        return;
      }
      case 'room.unsubscribe':
        subscriptions.get('room')?.();
        subscriptions.delete('room');
        return;
      case 'ping':
        return send({ type: 'pong' });
      case 'presence':
        return push.presence(socket, { device: msg.device, foreground: msg.foreground, locked: msg.locked }, req.headers.host);
      case 'unsubscribe':
        subscriptions.get(msg.sessionId)?.();
        subscriptions.delete(msg.sessionId);
        return;
      case 'subscribe': {
        if (msg.afterSeq !== null && (!Number.isSafeInteger(msg.afterSeq) || msg.afterSeq < 0)) {
          return send({ type: 'error', code: 'bad_cursor', message: 'Invalid session cursor' });
        }
        subscriptions.get(msg.sessionId)?.();
        let session;
        try {
          session = hub.getSession(msg.sessionId);
        } catch (err) {
          return send({ type: 'error', code: 'not_found', message: (err as Error).message });
        }
        // 快照 → 从 afterSeq 重放 → 挂上 live 监听。全程同步，中间不会漏掉新事件。
        const id = session.id;
        const lastSeq = store.lastSeq(id);
        const activeStart = session.status === 'running' || session.status === 'waiting_user' ? store.activeTurnStart(id) : null;
        const history = msg.afterSeq === null ? store.sessionHistory(id, activeStart ?? lastSeq + 1) : null;
        send({ type: 'snapshot', session, pendingRequests: hub.pendingRequests(id), history, model: store.sessionModel(id) ?? null,
          context: store.latestEvent(id, 'context.updated')?.payload.tokens ?? null });
        const after = msg.afterSeq ?? (activeStart === null ? lastSeq : activeStart - 1);
        for (const event of store.sessionReplay(id, after, activeStart)) send({ type: 'event', event });
        send({ type: 'replay.completed', lastSeq });
        subscriptions.set(
          msg.sessionId,
          hub.subscribe(msg.sessionId, send, () => {
            send({ type: 'session.deleted' });
            subscriptions.delete(msg.sessionId);
          }),
        );
        return;
      }
    }
  });

  socket.on('close', () => {
    push.leave(socket);
    for (const unsubscribe of subscriptions.values()) unsubscribe();
  });
});

app.addHook('onClose', async () => {
  stopScheduler();
  try {
    await terminals.close();
  } finally {
    await rooms.close();
    hub.close();
    store.close();
  }
});

await app.listen({ port, host: '127.0.0.1' });
// 监听起来再开始执行：定时会话要连 /mcp
rooms.recover();
hub.deliverRecoveredCallbacks();
const stopScheduler = scheduler.start();

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  const timeout = setTimeout(() => {
    app.log.error('Hub shutdown timed out');
    process.exit(1);
  }, 5000);
  try {
    await app.close();
  } catch (error) {
    app.log.error(error);
    process.exitCode = 1;
  } finally {
    clearTimeout(timeout);
    process.exit(process.exitCode ?? 0);
  }
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
