import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import type { RoomServerMessage, Session } from '@mindeck/shared';
import { openStore } from '../store/db';

// 走生产路由：保证空闲更新拿到 Room 正在跑的会话，分页和 WS 重放都保留任务关联。
test('Room HTTP and WS preserve running sessions and replay task completion by its own seq', { timeout: 15_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'mindeck-room-http-'));
  const path = join(root, 'hub.db');
  const store = openStore(path);
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts'], {
    cwd: resolve(import.meta.dirname, '../..'), stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, MINDECK_PORT: '0', MINDECK_DB: path, MINDECK_UPLOADS: join(root, 'uploads'), MINDECK_SEED_WORKSPACE: '0' },
  });
  const exited = once(child, 'exit');
  t.after(async () => { child.kill(); await exited; store.close(); rmSync(root, { recursive: true, force: true }); });
  let url = '';
  for await (const line of createInterface({ input: child.stdout })) {
    const match = /Server listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(line);
    if (match) { url = match[1]; break; }
  }
  assert.ok(url, 'isolated Hub started');
  const now = new Date().toISOString();
  const s: Session = { id: 'worker', provider: 'codex', cwd: root, roomKind: 'execute', parentId: null, providerSessionId: null, status: 'running', model: null, effort: null, permissionMode: 'approval', title: null, archivedAt: null, createdAt: now, updatedAt: now };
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
  const start = store.appendRoomEntry('task.started', { ...task, title: 'Check', goal: 'Check' }, s);
  const end = store.appendRoomEntry('task.completed', { ...task, startedSeq: start.seq, outcome: 'completed', summary: 'verified' }, s);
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
  const json = (method: string, body: unknown) => ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const invalid = await fetch(url + '/api/room/messages', json('POST', { text: 'check', attachmentIds: ['missing'] }));
  assert.equal(invalid.status, 400);
  assert.deepEqual(store.roomPage(Number.MAX_SAFE_INTEGER, 80).entries, [start, end]);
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
  assert.deepEqual(store.roomPage(Number.MAX_SAFE_INTEGER, 80).entries, [start, end]);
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
