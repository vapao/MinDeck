import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { on, once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { test, type TestContext } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import type { EntriesResponse, RoomServerMessage, ServerMessage, Session } from '@mindeck/shared';
import { openStore } from '../store/db';

const json = (method: string, body: unknown) => ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
async function fixture(t: TestContext, seed?: (path: string) => void) {
  const root = mkdtempSync(join(tmpdir(), 'mindeck-room-http-'));
  const path = join(root, 'hub.db');
  seed?.(path);
  const store = openStore(path);
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts'], {
    cwd: resolve(import.meta.dirname, '../..'), stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, HOME: root, MINDECK_PORT: '0', MINDECK_DB: path, MINDECK_UPLOADS: join(root, 'uploads'), MINDECK_SEED_WORKSPACE: '0' },
  });
  const exited = once(child, 'exit');
  t.after(async () => { child.kill(); await exited; store.close(); rmSync(root, { recursive: true, force: true }); });
  let url = '';
  for await (const line of createInterface({ input: child.stdout })) {
    const match = /Server listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(line);
    if (match) { url = match[1]; break; }
  }
  assert.ok(url, 'isolated Hub started');
  return { url, root, path, store };
}

// 走生产路由：保证空闲更新拿到 Room 正在跑的会话，分页和 WS 重放都保留任务关联。
test('Room HTTP and WS preserve running sessions and replay task completion by its own seq', { timeout: 15_000 }, async (t) => {
  const { url, root, path, store } = await fixture(t);
  const now = new Date().toISOString();
  const s: Session = { id: 'worker', provider: 'codex', cwd: root, roomKind: 'execute', parentId: null, providerSessionId: null, status: 'running', model: 'gpt-6.2-sol', effort: 'high', permissionMode: 'approval', title: null, archivedAt: null, createdAt: now, updatedAt: now };
  store.createSession(s);
  const sessions: Session[] = await (await fetch(url + '/api/sessions')).json();
  assert.ok(sessions.some((x) => x.id === s.id && x.roomKind === 'execute' && x.status === 'running'));

  const form = new FormData();
  form.append('file', new Blob(['test'], { type: 'text/plain' }), 'note.txt');
  const upload = await fetch(url + '/api/room/attachments', { method: 'POST', body: form });
  assert.equal(upload.status, 201);
  const attachment = await upload.json();
  assert.equal(attachment.sessionId, 'room');
  assert.equal(await (await fetch(url + '/api/attachments/' + attachment.id)).text(), 'test');

  const task = { mode: 'execute' as const, workspace: root, alias: 'project' };
  const start = store.appendRoomEntry('global', 'task.started', { ...task, title: 'Check', goal: 'Check' }, s);
  const end = store.appendRoomEntry('global', 'task.completed', { ...task, startedSeq: start.seq, outcome: 'completed', summary: 'verified' }, s, 'gpt-6.3-astra');
  assert.equal(start.payload.effort, 'high');
  assert.equal(end.payload.effort, 'high');
  const db = new DatabaseSync(path);
  try {
    assert.throws(() => db.prepare('UPDATE room_entries SET payload = ? WHERE seq = ?').run('{}', start.seq), /append-only/);
  } finally { db.close(); }
  const latest = await (await fetch(url + '/api/room/entries?limit=1')).json();
  assert.deepEqual(latest, { entries: [end], hasMore: true });
  const older = await (await fetch(url + '/api/room/entries?limit=1&beforeSeq=' + end.seq)).json();
  assert.deepEqual(older, { entries: [start], hasMore: false });
  const view = await (await fetch(url + '/api/room')).json();
  assert.deepEqual(view.config, { lead: 'codex', enabled: ['codex'] });
  assert.deepEqual(view.entries, [start, end]);
  assert.deepEqual(await (await fetch(url + '/api/rooms/global/tasks')).json(), [{ start, end, sessionAvailable: true }]);
  const invalid = await fetch(url + '/api/room/messages', json('POST', { text: 'check', attachmentIds: ['missing'] }));
  assert.equal(invalid.status, 400);
  assert.deepEqual(store.roomPage('global', Number.MAX_SAFE_INTEGER, 80).entries, [start, end]);
  const patch = await fetch(url + '/api/room/config', json('PATCH', { enabled: ['claude'] }));
  assert.deepEqual(await patch.json(), { lead: 'codex', enabled: ['claude'] });
  assert.deepEqual(store.getState('room.enabled'), ['claude']);
  const change = (body: unknown) => fetch(url + '/api/room/config', json('PATCH', body));
  for (const body of [{}, { lead: 'deepseek' }, { lead: 'gemini', enabled: ['deepseek'] }, { lead: 'unknown' }]) {
    assert.equal((await change(body)).status, 400);
  }
  assert.deepEqual(await (await change({ lead: 'gemini' })).json(), { lead: 'gemini', enabled: ['claude'] });
  assert.equal(store.getState('room.lead'), 'gemini');
  assert.deepEqual((await (await fetch(url + '/api/room')).json()).config, { lead: 'gemini', enabled: ['claude'] });
  await change({ enabled: [] });
  for (const [body, reason] of [
    [{ text: 'hello @unknown', speakers: [] }, /Select or mention/],
    [{ text: '@deepseek' }, /DeepSeek API key/],
    [{ text: '@all', speakers: ['deepseek'] }, /DeepSeek API key/],
  ] as const) {
    const response = await fetch(url + '/api/room/messages', json('POST', body));
    assert.equal(response.status, 400);
    assert.match((await response.json()).message, reason);
  }
  assert.deepEqual(store.roomPage('global', Number.MAX_SAFE_INTEGER, 80).entries, [start, end]);
  assert.deepEqual(await (await fetch(url + '/api/room/interrupt', json('POST', {}))).json(), { ok: true });
  const socket = new WebSocket(url.replace('http:', 'ws:') + '/ws');
  try {
    const frames: RoomServerMessage[] = [];
    const replayed = new Promise<void>((done, reject) => {
      socket.onopen = () => socket.send(JSON.stringify({ type: 'room.subscribe', afterSeq: start.seq }));
      socket.onerror = reject;
      socket.onmessage = ({ data }) => {
        const frame: RoomServerMessage = JSON.parse(data);
        frames.push(frame);
        if (frame.type === 'room.state') done();
      };
    });
    await replayed;
    assert.deepEqual(frames.map((m) => m.type), ['room.entry', 'room.state']);
    assert.deepEqual(frames[0], { type: 'room.entry', entry: end });
  } finally { socket.close(); }
});

test('Room opens with 30 entries and pages backward by 40 without gaps or duplicates', async (t) => {
  const { url, store } = await fixture(t);
  const entries = Array.from({ length: 75 }, (_, i) => store.appendRoomEntry('global', 'user', { text: String(i), attachments: [] }));
  const base = url + '/api/rooms/global';
  const snapshot = await (await fetch(base)).json();
  assert.deepEqual(snapshot.entries, entries.slice(45));
  assert.equal(snapshot.hasMore, true);
  const older = async (before: number) => (await fetch(base + '/entries?beforeSeq=' + before)).json();
  const page = await older(snapshot.entries[0].seq);
  assert.deepEqual(page, { entries: entries.slice(5, 45), hasMore: true });
  assert.deepEqual(await older(page.entries[0].seq), { entries: entries.slice(0, 5), hasMore: false });
});

test('Room HTTP summaries, reset conflicts and WS replay and live events stay scoped when switching projects', { timeout: 15_000 }, async (t) => {
  const { url, root, store } = await fixture(t);
  const now = new Date().toISOString();
  const global = store.appendRoomEntry('global', 'user', { text: 'global only', attachments: [] });
  const project = { id: 'local', alias: 'Local', path: root, createdAt: now };
  store.createWorkspace(project);
  const base = url + '/api/rooms/local';
  const reset = () => fetch(base + '/reset', { method: 'POST' });
  const member: Session = { id: 'local-lead', provider: 'codex', cwd: root, roomKind: 'lead', roomId: project.id, parentId: null,
    providerSessionId: null, status: 'idle', model: null, effort: null, permissionMode: 'approval', title: null, archivedAt: null, createdAt: now, updatedAt: now };
  store.createSession(member);
  store.syncRoomMember(project.id, 'codex', member.id, 0);
  for (const status of ['running', 'waiting_user'] as const) {
    store.setSessionStatus(member.id, status);
    assert.equal((await reset()).status, 409);
    assert.equal((await fetch(url + '/api/workspaces/local', { method: 'DELETE' })).status, 409);
  }
  const summaries = await (await fetch(url + '/api/rooms')).json();
  const activity = { approvals: 0, questions: 0, pendingTaskTitle: null, taskCount: 0, firstTask: null, lead: 'codex', leadReplying: false };
  assert.deepEqual(summaries.map(({ topics, unread, ...rest }: import('@mindeck/shared').RoomSummary) => rest), [
    { ...activity, roomId: 'global', workspace: null, running: false, pendingCount: 0, lastEntryAt: global.createdAt,
      lastSeq: global.seq, lastNonUserSeq: 0, lastPreview: 'global only' },
    { ...activity, roomId: 'local', workspace: project, running: true, pendingCount: 0, lastEntryAt: null,
      lastSeq: 0, lastNonUserSeq: 0, lastPreview: null },
  ]);
  store.setSessionStatus(member.id, 'idle');
  const localView = await (await fetch(base)).json();
  assert.deepEqual(localView.entries, []);
  assert.deepEqual(localView.workspace, project);
  assert.deepEqual(localView.config, { lead: 'codex', enabled: ['codex'] });
  const firstReset = await (await reset()).json();

  const ws = new WebSocket(url.replace('http:', 'ws:') + '/ws');
  const messages = on(ws, 'message');
  const next = async (): Promise<ServerMessage> => JSON.parse((await messages.next()).value![0].data);
  const send = (message: object) => ws.send(JSON.stringify(message));
  try {
    await once(ws, 'open');
    send({ type: 'room.subscribe', roomId: 'local', topicId: firstReset.id, afterSeq: 0 });
    const state = await next();
    assert.ok(state.type === 'room.state' && state.state.topicId === firstReset.id);
    await fetch(base + '/topics', { method: 'POST' });
    assert.equal((await next()).type, 'room.topics');
    send({ type: 'ping' });
    assert.equal((await next()).type, 'pong');
    send({ type: 'room.subscribe', roomId: 'global', afterSeq: 0 });
    const replay = await next();
    assert.ok(replay.type === 'room.entry' && replay.entry.seq === global.seq);
    assert.equal((await next()).type, 'room.state');
    send({ type: 'room.unsubscribe' });
    send({ type: 'ping' });
    assert.equal((await next()).type, 'pong');
    await fetch(url + '/api/rooms/global/reset', { method: 'POST' });
    send({ type: 'ping' });
    assert.equal((await next()).type, 'pong');

    assert.equal((await fetch(url + '/api/workspaces/local', { method: 'DELETE' })).status, 200);
    for (const [path, options] of [
      ['', {}], ['/entries', {}], ['/reset', { method: 'POST' }],
      ['/config', json('PATCH', { enabled: [] })], ['/messages', json('POST', { text: 'removed' })],
      ['/interrupt', json('POST', {})],
    ] as const) assert.equal((await fetch(base + path, options)).status, 404);
    send({ type: 'room.subscribe', roomId: 'local', afterSeq: 0 });
    const error = await next();
    assert.ok(error.type === 'error' && error.code === 'not_found');
  } finally { await messages.return!(); ws.close(); }
});

test('removing a project protects schedules and reconnects Room history only at the same path', async t => {
  const { url, root, store } = await fixture(t);
  const add = async (path: string) => {
    const res = await fetch(url + '/api/workspaces', json('POST', { path, alias: 'Project' }));
    assert.equal(res.status, 201);
    return (await res.json()).id as string;
  };
  const id = await add(root);
  const remove = () => fetch(url + '/api/workspaces/' + id, { method: 'DELETE' });
  const room = url + '/api/rooms/' + id;
  const file = join(root, 'keep.txt');
  writeFileSync(file, 'keep');
  const session = await (await fetch(url + '/api/sessions', json('POST', { provider: 'codex', cwd: root }))).json();
  const privateKey = store.saveSecret(id, 'KEY', null, '', 'private');
  const shared = store.saveSecret(null, 'KEY', null, '', 'shared');
  store.createService({ id: 'svc', workspaceId: id, name: 'Service', command: 'true', subdir: '', url: '', pid: null, startedAt: null, createdAt: 'now' });
  store.createMemory(id, 'remember');
  store.appendRoomEntry(id, 'user', { text: 'closed', attachments: [] });
  const topic = await (await fetch(room + '/reset', { method: 'POST' })).json();
  store.appendRoomEntry(topic.id, 'user', { text: 'active', attachments: [] });
  const task = await (await fetch(url + '/api/schedules', json('POST', {
    name: 'Daily', provider: 'codex', workspaceId: id, model: '', effort: '', permissionMode: 'approval',
    prompt: 'Report', kind: 'daily', time: '09:00', enabled: false,
  }))).json();
  const blocked = await remove();
  assert.equal(blocked.status, 409);
  assert.match((await blocked.json()).message, /Automations.*move or delete/);
  assert.equal(store.getSchedule(task.id)?.workspaceId, id);
  assert.equal(store.getSecretValue(privateKey.id), 'private');
  assert.ok(store.getService('svc'));
  assert.ok(store.getWorkspace(id));
  assert.equal((await fetch(url + '/api/schedules/' + task.id, { method: 'DELETE' })).status, 200);
  assert.equal((await remove()).status, 200);
  assert.equal((await remove()).status, 404);
  assert.equal(store.getService('svc'), undefined);
  assert.equal(store.getSecretValue(privateKey.id), undefined);
  assert.equal(store.getSecretValue(shared.id), 'shared');
  assert.equal(store.getSession(session.id)?.cwd, root);
  assert.ok(existsSync(file));
  assert.equal((await fetch(room)).status, 404);
  const other = join(root, 'other');
  mkdirSync(other);
  assert.notEqual(await add(other), id);
  assert.equal(await add(root), id);
  assert.equal((await (await fetch(room)).json()).entries[0].payload.text, 'active');
  assert.equal((await (await fetch(room + '/topics/closed')).json())[0].title, 'closed');
  assert.equal(store.listMemories(id)[0].text, 'remember');
  assert.equal(store.getSecretValue(privateKey.id), undefined);
});

test('project Room file completions search by name within the registered workspace', async (t) => {
  const { store, root, url } = await fixture(t);
  const project = join(root, 'project');
  const web = join(project, 'apps/web');
  for (const dir of ['ComposerDir', 'AComposerDir', 'src/components', 'node_modules', 'dist', '.hidden']) {
    mkdirSync(join(web, dir), { recursive: true });
  }
  for (const file of ['ComposerB.ts', 'ComposerA.ts', 'AComposer.ts', 'src/components/Composer.tsx',
    'node_modules/Composer.js', 'dist/Composer.js', '.hidden/Composer.ts', '.env']) {
    writeFileSync(join(web, file), '');
  }
  symlinkSync(root, join(project, 'outside'));
  symlinkSync(join(web, 'ComposerA.ts'), join(project, 'inside'));
  store.createWorkspace({ id: 'project', path: project, alias: 'Project', createdAt: new Date().toISOString() });
  const base = url + '/api/workspaces/project';
  const search = (q: string) => fetch(base + '/entries?q=' + encodeURIComponent(q));
  const paths = async (q: string) => {
    const res = await search(q);
    assert.equal(res.status, 200);
    return ((await res.json()) as EntriesResponse).entries.map((entry) => entry.path);
  };
  assert.deepEqual(await paths('apps/web/cOmPoSeR'), ['ComposerDir/', 'AComposerDir/', 'ComposerA.ts', 'ComposerB.ts',
    'AComposer.ts', 'src/components/Composer.tsx'].map((path) => 'apps/web/' + path));
  assert.deepEqual(await paths('apps/web/'), ['AComposerDir/', 'ComposerDir/', 'src/', 'AComposer.ts', 'ComposerA.ts', 'ComposerB.ts'].map((path) => 'apps/web/' + path));
  assert.ok((await paths('apps/web/.')).includes('apps/web/.env'));
  assert.deepEqual(await paths('apps/web/missing/'), []);
  assert.deepEqual(await paths(''), ['apps/', 'inside']);
  for (const q of ['~', '~/Documents/', '../', 'apps/web/../../../', '/tmp/', 'outside/']) {
    assert.equal((await search(q)).status, 400, q);
  }
  assert.equal((await fetch(url + '/api/workspaces/missing/entries')).status, 404);
  const panel = await (await fetch(base + '/files?q=dist%2FComposer')).json();
  assert.deepEqual(panel.entries.map((e: { path: string }) => e.path), ['apps/web/dist/Composer.js']);
});

test('workspace file routes enforce registration, preview boundaries and overlapping Room worker locks', { timeout: 15_000 }, async (t) => {
  const { store, root, url } = await fixture(t);
  const project = join(root, 'project');
  const child = join(project, 'child');
  mkdirSync(child, { recursive: true });
  writeFileSync(join(root, 'outside.txt'), 'outside');
  symlinkSync(join(root, 'outside.txt'), join(project, 'linked.txt'));
  const now = new Date().toISOString();
  store.createWorkspace({ id: 'project', path: project, alias: 'Project', createdAt: now });
  const base = url + '/api/workspaces/project';
  assert.equal((await fetch(url + '/api/workspaces/missing/files')).status, 404);
  for (const endpoint of ['/file', '/diff', '/output', '/output/content']) {
    for (const path of ['../outside.txt', 'linked.txt']) {
      assert.equal((await fetch(base + endpoint + '?path=' + encodeURIComponent(path))).status, 400);
    }
  }
  assert.equal((await fetch(base + '/preview' + project + '/linked.txt')).status, 400);
  const entry = { path: 'note.txt', dir: false };
  assert.equal((await fetch(base + '/files', json('POST', entry))).status, 200);
  store.createSession({ id: 'child-worker', provider: 'codex', cwd: child, roomKind: 'execute', roomId: 'global', parentId: null,
    providerSessionId: null, status: 'waiting_user', model: null, effort: null, permissionMode: 'approval', title: null, archivedAt: null, createdAt: now, updatedAt: now });
  assert.ok((await (await fetch(base + '/files')).json()).writeDisabled);
  assert.equal((await fetch(base + '/files/content', json('PUT', { path: join(project, entry.path), content: 'edited' }))).status, 409);
  assert.equal((await fetch(base + '/files', json('DELETE', entry))).status, 409);
  assert.equal((await (await fetch(base + '/output/content?path=note.txt')).text()), '');
  store.setSessionStatus('child-worker', 'idle');
  assert.equal((await fetch(base + '/files', json('DELETE', entry))).status, 200);
  store.deleteWorkspace('project');
  assert.equal((await fetch(base + '/changes')).status, 404);
});

test('Room auto-review defaults on for legacy reviewers and accepts only boolean changes', async (t) => {
  const { url, store } = await fixture(t);
  const role = { provider: 'claude', model: 'claude-sonnet-5-5', effort: 'high' };
  store.setState('defaults', { reviewer: role });
  const endpoint = url + '/api/settings';
  const legacy = await (await fetch(endpoint)).json();
  assert.deepEqual(legacy.reviewer, { ...role, autoReview: true });
  const patch = (autoReview: unknown) => fetch(endpoint, json('PATCH', { reviewer: { autoReview } }));
  const saved = await patch(false);
  assert.equal(saved.status, 200);
  assert.deepEqual((await saved.json()).reviewer, { ...role, autoReview: false });
  for (const value of ['false', 0, null, [], {}]) {
    assert.equal((await patch(value)).status, 400);
    assert.equal((await fetch(endpoint, json('PUT', { ...legacy, reviewer: { ...role, autoReview: value } }))).status, 400);
  }
  assert.deepEqual(store.getSettings()?.reviewer, { ...role, autoReview: false });
  const oldClient = await fetch(endpoint, json('PUT', { ...legacy, reviewer: { provider: 'codex' } }));
  assert.deepEqual((await oldClient.json()).reviewer, { provider: 'codex', autoReview: false });
  assert.deepEqual((await (await patch(true)).json()).reviewer, { provider: 'codex', autoReview: true });
});

test('legacy PUT preserves omitted overrides and distinguishes explicit clearing and provider changes', async (t) => {
  const { url } = await fixture(t);
  const endpoint = url + '/api/settings';
  const defaults = await (await fetch(endpoint)).json();
  const put = async (fields: object) => {
    const res = await fetch(endpoint, json('PUT', { ...defaults, ...fields }));
    assert.equal(res.status, 200);
    return res.json();
  };
  const role = { provider: 'codex', model: 'gpt-6.2-sol', effort: 'high' };
  const room = { defaultLead: role.provider, leadModel: role.model, leadEffort: role.effort, worker: role };
  const assigned = { room, reviewer: { ...role, autoReview: false } };
  await put(assigned);
  const providersOnly = (provider: string) => ({
    room: { defaultLead: provider, worker: { provider } }, reviewer: { provider },
  });
  const retained = await put(providersOnly('codex'));
  assert.deepEqual(retained.room, room);
  assert.deepEqual(retained.reviewer, assigned.reviewer);
  for (const empty of [null, '']) {
    const cleared = await put({ room: { defaultLead: 'codex', leadModel: empty, worker: { provider: 'codex', effort: empty } },
      reviewer: { provider: 'codex', model: empty } });
    assert.deepEqual(cleared.room, { defaultLead: 'codex', leadEffort: role.effort, worker: { provider: 'codex', model: role.model } });
    assert.deepEqual(cleared.reviewer, { provider: 'codex', effort: role.effort, autoReview: false });
    await put(assigned);
  }
  const changed = await put(providersOnly('claude'));
  assert.deepEqual(changed.room, { defaultLead: 'claude', worker: { provider: 'claude' } });
  assert.deepEqual(changed.reviewer, { provider: 'claude', autoReview: false });
});

test('Settings field patches preserve edits from another tab across instructions, roles and auto-review', async (t) => {
  const { url } = await fixture(t);
  const endpoint = url + '/api/settings';
  const patch = async (fields: object) => {
    const response = await fetch(endpoint, json('PATCH', fields));
    assert.equal(response.status, 200);
    return response.json();
  };
  const worker = { provider: 'codex', model: 'gpt-6.2-astra', effort: 'ultra' };
  await patch({ room: { worker } });
  await patch({ sessionInstructions: 'Verify changes' });
  await patch({ room: { defaultLead: 'gemini', leadModel: 'gemini-4-carbon' } });
  await patch({ reviewer: { autoReview: false } });
  await patch({ reviewer: { provider: 'claude', model: 'claude-sonnet-5-5' } });
  const saved = await patch({ roomInstructions: 'Discuss first' });
  assert.equal(saved.sessionInstructions, 'Verify changes');
  assert.equal(saved.roomInstructions, 'Discuss first');
  assert.deepEqual(saved.room, { defaultLead: 'gemini', leadModel: 'gemini-4-carbon', worker });
  assert.deepEqual(saved.reviewer, { provider: 'claude', model: 'claude-sonnet-5-5', autoReview: false });
});

test('session model patches reject null fields and preserve the saved selection', async (t) => {
  const { url, root, store } = await fixture(t);
  store.createWorkspace({ id: 'w', path: root, alias: 'Project', createdAt: 'now' });
  const created = await fetch(url + '/api/sessions', json('POST', { provider: 'codex', cwd: root, model: 'gpt-6.2-sol', effort: 'high' }));
  assert.equal(created.status, 201);
  const { id } = await created.json();
  const patch = (fields: object) => fetch(url + '/api/sessions/' + id, json('PATCH', fields));
  for (const fields of [{ model: null, effort: 'high' }, { model: 'gpt-6-luna', effort: null }, { model: null, effort: null }]) {
    assert.equal((await patch(fields)).status, 400);
    assert.equal(store.getSession(id)?.model, 'gpt-6.2-sol');
    assert.equal(store.getSession(id)?.effort, 'high');
  }
  assert.equal((await patch({ model: '', effort: '' })).status, 200);
});

test('only GPT-6.3 Astra accepts persistent effort and switching away clears it', async (t) => {
  const { url, root, store } = await fixture(t);
  store.createWorkspace({ id: 'w', path: root, alias: 'Project', createdAt: 'now' });
  const create = (model: string) => fetch(url + '/api/sessions', json('POST', { provider: 'codex', cwd: root, model, effort: 'persistent' }));
  for (const model of ['gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6-luna', '']) {
    assert.equal((await create(model)).status, 400);
  }
  const created = await create('gpt-6.3-astra');
  assert.equal(created.status, 201);
  const { id } = await created.json();
  assert.equal(store.getSession(id)?.effort, 'persistent');
  const changed = await fetch(url + '/api/sessions/' + id, json('PATCH', { model: 'gpt-6.2-astra', effort: 'persistent' }));
  assert.equal(changed.status, 200);
  assert.equal(store.getSession(id)?.effort, null);
});

test('model-only role patches keep the latest compatible effort and clear incompatible overrides', async (t) => {
  const { url, store } = await fixture(t);
  const endpoint = url + '/api/settings';
  const patchRoles = async (model?: string, effort?: string | null) => {
    const role = { model, effort };
    const response = await fetch(endpoint, json('PATCH', {
      room: { leadModel: model, leadEffort: effort, worker: role }, reviewer: role,
    }));
    assert.equal(response.status, 200);
    const saved = store.getSettings()!;
    return [saved.room?.leadEffort, saved.room?.worker?.effort, saved.reviewer?.effort];
  };
  const wide = 'gpt-6.2-sol', narrow = 'gpt-6-luna';
  await patchRoles(wide, 'ultra');
  await patchRoles(undefined, 'high'); // 另一标签页刚写入的值。
  assert.deepEqual(await patchRoles(narrow), ['high', 'high', 'high']);
  await patchRoles(wide, 'ultra');
  assert.deepEqual(await patchRoles(narrow), [undefined, undefined, undefined]);
  for (const empty of ['', null]) {
    await patchRoles(wide, 'high');
    assert.deepEqual(await patchRoles(narrow, empty), [undefined, undefined, undefined]);
  }
});

test('Settings upgrades legacy instructions and saves the two instruction fields independently', async (t) => {
  const original = '工程规范\n'.padEnd(1659, '字');
  const { url, store } = await fixture(t, (path) => {
    const db = new DatabaseSync(path);
    db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    db.prepare('INSERT INTO settings VALUES (?, ?)').run('defaults', JSON.stringify({ globalInstructions: original }));
    db.close();
  });
  const endpoint = url + '/api/settings';
  const defaults = await (await fetch(endpoint)).json();
  assert.equal(defaults.sessionInstructions, original);
  assert.equal(defaults.roomInstructions, '');
  assert.ok(!('globalInstructions' in defaults));
  const { sessionInstructions, roomInstructions, ...other } = defaults;
  const put = (patch: object) => fetch(endpoint, json('PUT', { ...other, ...patch }));

  const saved = await put({ roomInstructions: '  Discuss first.\nThen delegate.  ' });
  assert.equal(saved.status, 200);
  const current = await saved.json();
  assert.equal(current.sessionInstructions, original);
  assert.equal(current.roomInstructions, 'Discuss first.\nThen delegate.');
  const raw = store.getState<Record<string, unknown>>('defaults')!;
  assert.ok(!('globalInstructions' in raw));
  assert.equal(raw.sessionInstructions, original);
  assert.equal(raw.roomInstructions, current.roomInstructions);

  const legacy = await put({ room: { defaultLead: 'claude' }, codex: { ...defaults.codex, customInstructions: 'Codex only' } });
  assert.equal(legacy.status, 200);
  const changed = await legacy.json();
  assert.equal('customInstructions' in changed.codex, false);
  assert.equal(changed.room.defaultLead, 'claude');
  assert.equal(changed.sessionInstructions, original);
  assert.equal(changed.roomInstructions, current.roomInstructions);
  for (const key of ['sessionInstructions', 'roomInstructions']) {
    for (const invalid of [null, 42, ['text'], {}]) assert.equal((await put({ [key]: invalid })).status, 400);
  }
  assert.deepEqual(await (await fetch(endpoint)).json(), changed);
  const cleared = await (await put({ sessionInstructions: ' \n ' })).json();
  assert.equal(cleared.sessionInstructions, '');
  assert.equal(cleared.roomInstructions, current.roomInstructions);
  assert.equal((await (await put({ roomInstructions: '  ' })).json()).roomInstructions, '');
});

test('legacy shared memory migrates to Room Instructions across repeated startups while retired sessions, briefs and uploads are removed', async (t) => {
  const { url, root, store, path } = await fixture(t, (path) => {
    for (const id of ['old', 'room']) {
      const dir = join(dirname(path), 'uploads', id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'note.txt'), id);
    }
    const db = new DatabaseSync(path);
    db.exec(`
      CREATE TABLE steward_memories (id TEXT PRIMARY KEY, text TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      INSERT INTO steward_memories VALUES ('legacy', 'Original', 'before', 'before');
      CREATE TABLE steward_briefs (id TEXT PRIMARY KEY, session_id TEXT, body TEXT, created_at TEXT);
      INSERT INTO steward_briefs VALUES ('brief', 'old', 'History', 'before');
      CREATE TABLE sessions (id TEXT PRIMARY KEY, provider TEXT, cwd TEXT, provider_session_id TEXT, status TEXT, created_at TEXT, updated_at TEXT, steward INTEGER, review_state TEXT);
      INSERT INTO sessions VALUES ('old', 'codex', '/old', NULL, 'idle', 'before', 'before', 1, 'open');
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO settings VALUES ('defaults','{"titles":{"provider":"removed"},"steward":{"briefTime":"invalid"},"codex":{"permissionMode":"bypass","customInstructions":"retired"}}');
    `);
    db.close();
  });
  const get = async (route: string) => {
    const response = await fetch(url + '/api/' + route);
    assert.equal(response.status, 200);
    return response.json();
  };
  const settings = await get('settings');
  assert.equal(settings.codex.permissionMode, 'bypass');
  assert.equal('customInstructions' in settings.codex, false);
  assert.equal(settings.sessionInstructions, '');
  assert.ok(!('steward' in settings) && !('titles' in settings));
  assert.deepEqual(await get('sessions'), []);
  assert.deepEqual(await get('inbox'), { requests: [], reports: [], todos: [] });
  const history = new DatabaseSync(path);
  try {
    assert.equal(history.prepare("SELECT id FROM sessions WHERE id = 'old'").get(), undefined);
    assert.equal(history.prepare("SELECT name FROM sqlite_schema WHERE name = 'steward_briefs'").get(), undefined);
    assert.deepEqual(history.prepare('PRAGMA foreign_key_check').all(), []);
    assert.ok(!existsSync(join(root, 'uploads/old')));
    assert.ok(existsSync(join(root, 'uploads/room/note.txt')));
  } finally { history.close(); }
  assert.equal(settings.roomInstructions, 'Original');
  for (const id of ['a', 'b']) store.createWorkspace({ id, path: join(root, id), alias: id, createdAt: 'now' });
  const endpoint = url + '/api/rooms/a/memories';
  const created = await fetch(endpoint, json('POST', { text: 'Private' }));
  assert.equal(created.status, 201);
  const memory = await created.json();
  assert.ok(!('scope' in memory));
  assert.deepEqual(await get('rooms/a/memories'), [memory]);
  assert.deepEqual(await get('rooms/b/memories'), []);
  const otherItem = url + '/api/rooms/b/memories/' + memory.id;
  assert.equal((await fetch(otherItem, json('PATCH', { text: 'Changed' }))).status, 404);
  assert.equal((await fetch(otherItem, { method: 'DELETE' })).status, 404);
  const global = url + '/api/rooms/global/memories';
  for (const response of [
    await fetch(global), await fetch(global, json('POST', { text: 'Invalid' })),
    await fetch(global + '/' + memory.id, json('PATCH', { text: 'Invalid' })),
    await fetch(global + '/' + memory.id, { method: 'DELETE' }),
  ]) {
    assert.equal(response.status, 400);
    assert.match((await response.json()).message, /only available in project Rooms/);
  }
  assert.equal((await fetch(endpoint, json('POST', { text: 'Invalid', scope: 'global' }))).status, 400);
  assert.deepEqual(await get('rooms/a/memories'), [memory]);
  const item = endpoint + '/' + memory.id;
  assert.equal((await fetch(item, json('PATCH', { text: 'Changed' }))).status, 200);
  assert.equal((await get('rooms/a/memories'))[0].text, 'Changed');
  assert.equal((await fetch(item, { method: 'DELETE' })).status, 200);
  assert.deepEqual(await get('rooms/a/memories'), []);
});

for (const initial of [undefined, ' \n ', 'Already set']) {
  test(`global memories migrate in creation order with initial Room Instructions ${JSON.stringify(initial)}`, (t) => {
    const root = mkdtempSync(join(tmpdir(), 'mindeck-memory-migration-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const path = join(root, 'copy.db');
    const db = new DatabaseSync(path);
    const defaults = { globalInstructions: 'Legacy', sessionInstructions: 'Engineering', custom: { nested: [1, 2] }, roomInstructions: initial };
    db.exec(`
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE room_memories (id TEXT PRIMARY KEY, text TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, room_id TEXT);
      INSERT INTO room_memories VALUES ('a','Second','02','03',NULL),('p','Project','02','04','w'),('z','First','01','05',NULL);
    `);
    if (initial !== undefined) db.prepare("INSERT INTO settings VALUES ('defaults',?)").run(JSON.stringify(defaults));
    t.after(() => db.close());
    for (let run = 0; run < 2; run++) {
      openStore(path).close();
      const row = db.prepare("SELECT value FROM settings WHERE key='defaults'").get()!;
      assert.deepEqual(JSON.parse(row.value as string), { ...(initial === undefined ? {} : defaults), roomInstructions: initial?.trim() || 'First\n\nSecond' });
      assert.deepEqual(db.prepare('SELECT * FROM room_memories').all().map(r => ({ ...r })), [
        { id: 'p', text: 'Project', created_at: '02', updated_at: '04', room_id: 'w' },
      ]);
    }
  });
}

test('schedule POST and PATCH validate interval rules and persist only the active timing fields', async (t) => {
  const { url, root, path, store } = await fixture(t);
  store.createWorkspace({ id: 'w', path: root, alias: 'Project', createdAt: new Date().toISOString() });
  const base = { name: 'Test', provider: 'codex', workspaceId: 'w', model: '', effort: '', permissionMode: 'approval', prompt: 'Report', enabled: false };
  const create = (fields: object) => fetch(url + '/api/schedules', json('POST', { ...base, ...fields }));
  const days = { kind: 'interval_days', time: '09:00', interval: 2 };
  for (const fields of [
    { ...days, interval: undefined }, { ...days, interval: true }, { ...days, interval: '2' }, { ...days, interval: 0 }, { ...days, interval: 1.5 }, { ...days, interval: 366 },
    { ...days, anchorDate: '2025-02-29' }, { ...days, time: '24:00' }, { ...days, time: undefined },
    { kind: 'interval_hours', interval: 169 }, { kind: 'interval_hours', interval: 4, time: '2026-02-31T09:00' },
    { kind: 'daily' },
  ]) assert.equal((await create(fields)).status, 400, JSON.stringify(fields));
  const res = await create(days);
  assert.equal(res.status, 201);
  const task = await res.json();
  assert.match(task.anchorDate, /^\d{4}-\d{2}-\d{2}$/);
  const patch = (fields: object) => fetch(url + '/api/schedules/' + task.id, json('PATCH', { ...base, ...fields }));
  assert.equal((await patch({ kind: 'interval_hours' })).status, 400);
  assert.equal(store.getSchedule(task.id)?.kind, 'interval_days');
  const hourly = await (await patch({ kind: 'interval_hours', interval: 168 })).json();
  assert.match(hourly.time, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
  assert.equal((await patch({ ...days, kind: 'daily', anchorDate: task.anchorDate })).status, 200);
  const db = new DatabaseSync(path);
  try {
    const row = db.prepare('SELECT config FROM schedules WHERE id = ?').get(task.id)!;
    assert.deepEqual(JSON.parse(row.config as string), { ...base, kind: 'daily', time: '09:00', allowChildSessions: false });
  } finally { db.close(); }
});

test('Room HTTP lists archived topics and restores only topics owned by the requested Room', async t => {
  const { url, root, store } = await fixture(t);
  store.createWorkspace({ id: 'w', path: root, alias: 'Project', createdAt: new Date().toISOString() });
  const base = url + '/api/rooms/global/topics';
  store.appendRoomEntry('global', 'user', { text: 'Archived discussion', attachments: [] });
  assert.equal((await fetch(base + '/global', { method: 'DELETE' })).status, 200);
  const [closed] = await (await fetch(base + '/closed')).json();
  assert.equal(closed.id, 'global');
  assert.equal(closed.title, 'Archived discussion');
  assert.equal((await fetch(url + '/api/rooms/missing/topics/closed')).status, 404);
  const restore = (roomId: string) => fetch(url + '/api/rooms/' + roomId + '/topics/global/restore', { method: 'POST' });
  assert.equal((await restore('w')).status, 404);
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await restore('global');
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { id: 'global' });
  }
  assert.deepEqual(await (await fetch(base + '/closed')).json(), []);
});

test('Topic fork copies an inclusive settled history with Room-owned attachments', async t => {
  const { url, root, store } = await fixture(t);
  const source = 'global';
  const form = new FormData();
  form.append('file', new Blob(['fork evidence']), 'note.txt');
  const upload = await fetch(url + '/api/room/attachments', { method: 'POST', body: form });
  assert.equal(upload.status, 201);
  const attachment = await upload.json();
  const user = store.appendRoomEntry(source, 'user', { text: 'Plan', attachments: [attachment] });
  const task = { mode: 'execute' as const, workspace: root, alias: 'Project', title: 'Task', goal: 'Inspect' };
  const running = store.appendRoomEntry(source, 'task.started', task);
  const start = store.appendRoomEntry(source, 'task.started', task);
  const end = store.appendRoomEntry(source, 'task.completed', { ...task, startedSeq: start.seq, outcome: 'completed', summary: 'Done' });
  const now = new Date().toISOString();
  const member: Session = { id: 'lead', provider: 'codex', cwd: root, providerSessionId: null, status: 'idle', model: null, effort: null, permissionMode: 'approval', parentId: null, title: null, archivedAt: null, createdAt: now, updatedAt: now };
  store.createSession(member);
  store.syncRoomMember(source, member.provider, member.id, end.seq);
  const reply = store.appendRoomEntry(source, 'assistant', { text: 'Ready', messageId: 'reply', durationMs: null, costUsd: null }, member);
  store.appendRoomEntry(source, 'task.completed', { ...task, startedSeq: running.seq, outcome: 'completed', summary: 'Late' });
  const original = [...store.roomAfter(source, 0)];
  const fork = (seq: unknown, topic = source, room = source) => fetch(url + '/api/rooms/' + room + '/topics/' + topic + '/fork', json('POST', { seq }));
  const other = store.newTopic(source);
  for (const seq of [true, String(user.seq), null, 0, -1, 1.5, start.seq, end.seq, reply.seq + 100]) assert.equal((await fork(seq)).status, 400);
  assert.equal((await fork(user.seq, other)).status, 400);
  assert.equal((await fork(user.seq, source, 'missing')).status, 404);
  assert.equal(store.activeTopics(source).length, 2);
  const response = await fork(reply.seq);
  assert.equal(response.status, 200);
  const { id } = await response.json();
  const entries = [...store.roomAfter(id, 0)];
  assert.deepEqual(entries.map(e => e.kind), ['user', 'task.started', 'task.completed', 'assistant']);
  assert.ok(entries[0].kind === 'user' && entries[2].kind === 'task.completed');
  assert.deepEqual(entries[0].payload, user.payload);
  assert.equal(await (await fetch(url + '/api/attachments/' + entries[0].payload.attachments[0].id)).text(), 'fork evidence');
  assert.equal(entries[2].payload.startedSeq, entries[1].seq);
  assert.equal(store.getState('room.' + id + '.lastDeliveredResult'), entries[2].seq);
  assert.deepEqual(store.openRoomTasks(id), []);
  assert.deepEqual(store.roomMembers(id), []);
  assert.equal(store.roomMembers(source)[0].sessionId, member.id);
  assert.deepEqual([...store.roomAfter(source, 0)], original);
  const firstOnly = await fork(user.seq);
  assert.equal(firstOnly.status, 200);
  assert.deepEqual([...store.roomAfter((await firstOnly.json()).id, 0)].map(e => e.kind), ['user']);
});

test('session WS snapshot paginates history, restores active tools and advances past a filtered tail', { timeout: 15_000 }, async t => {
  const { url, root, store } = await fixture(t);
  const id = 'stream';
  const now = new Date().toISOString();
  store.createSession({ id, provider: 'codex', cwd: root, status: 'running', title: null, archivedAt: null, parentId: null,
    model: null, effort: null, permissionMode: 'approval', providerSessionId: null, createdAt: now, updatedAt: now });
  store.appendEvent(id, { type: 'session.started', payload: { providerSessionId: 'native', model: 'first' } });
  store.appendEvent(id, { type: 'session.resumed', payload: { providerSessionId: 'native', model: 'latest' } });
  for (let i = 0; i < 45; i++) store.appendEvent(id, { type: 'message.completed', payload: { messageId: String(i), text: 'reply' } });
  store.appendEvent(id, { type: 'context.updated', payload: { tokens: 123 } });
  store.appendEvent(id, { type: 'message.user', payload: { text: 'next', attachments: [] } });
  store.appendEvent(id, { type: 'turn.started', payload: {} });
  store.appendEvent(id, { type: 'tool.started', payload: { toolUseId: 'tool', name: 'read', summary: 'file' } });
  const ws = new WebSocket(url.replace('http:', 'ws:') + '/ws');
  const messages = on(ws, 'message');
  const next = async (): Promise<ServerMessage> => JSON.parse((await messages.next()).value![0].data);
  const subscribe = (afterSeq: number | null) => ws.send(JSON.stringify({ type: 'subscribe', sessionId: id, afterSeq }));
  try {
    await once(ws, 'open');
    for (const cursor of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      subscribe(cursor);
      assert.deepEqual(await next(), { type: 'error', code: 'bad_cursor', message: 'Invalid session cursor' });
    }
    subscribe(null);
    const snapshot = await next();
    assert.ok(snapshot.type === 'snapshot' && snapshot.history);
    assert.equal(snapshot.model, 'latest');
    assert.equal(snapshot.context, 123);
    assert.equal(snapshot.history.events.length, 40);
    assert.equal(snapshot.history.beforeSeq, 8);
    const older = await (await fetch(url + '/api/sessions/stream/history?beforeSeq=8')).json();
    assert.deepEqual(older.events.map((e: { seq: number }) => e.seq), [3, 4, 5, 6, 7]);
    for (const type of ['message.user', 'turn.started', 'tool.started']) {
      const frame = await next();
      assert.ok(frame.type === 'event' && frame.event.type === type);
    }
    assert.deepEqual(await next(), { type: 'replay.completed', lastSeq: 51 });
    store.appendEvent(id, { type: 'turn.completed', payload: { reason: 'completed', durationMs: 1, costUsd: 0 } });
    store.setSessionStatus(id, 'idle');
    store.appendEvent(id, { type: 'session.status', payload: { status: 'idle' } });
    subscribe(52);
    const resumed = await next();
    assert.ok(resumed.type === 'snapshot' && resumed.history === null && resumed.session.status === 'idle');
    assert.deepEqual(await next(), { type: 'replay.completed', lastSeq: 53 });
  } finally { ws.close(); }
});
