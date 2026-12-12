import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { markdownPreview } from '../markdown-preview';
import { baseMimeType, globalRoomId } from '@mindeck/shared';
import type { ClosedRoomTopic } from '@mindeck/shared';
import type { AgentEvent, Attachment, EventType, PendingRequest, PendingRequestBody, PermissionMode, ProviderEvent, Report, Resolution, RoomEntry, RoomPayloads, RoomProvider, Schedule, ScheduleConfig, Secret, ServiceConfig, Session, SessionStatus, Settings, TtsMode, TtsPreferences, TtsReference, RoomMemory, Todo, Wakeup, Workspace } from '@mindeck/shared';

type StoredSettings = Omit<Settings, 'tts'> & { tts?: Omit<TtsPreferences, 'mode'> & { mode?: TtsMode } };
export type Store = ReturnType<typeof openStore>;
/** pid 是服务进程组的组长；startedAt 是它在 ps 里的启动时间，用来识别 pid 是否已被别的进程复用 */
export type ServiceRow = ServiceConfig & { id: string; workspaceId: string; pid: number | null; startedAt: string | null; createdAt: string };

const conversationTypes = "('message.user','message.completed','turn.started','turn.completed','turn.failed','error','workflow.started','workflow.completed')";
const turnBoundaryTypes = "('turn.started','turn.completed','turn.failed')";

const nonUserRoomKinds = "('assistant'),('task.started'),('task.completed'),('error')";

function roomPreview(entry: RoomEntry): string | null {
  let text: string;
  switch (entry.kind) {
    case 'user': text = entry.payload.text.trim() || entry.payload.attachments.map((a) => a.name).join(', '); break;
    case 'assistant': text = entry.payload.text; break;
    case 'task.started': text = entry.payload.title || entry.payload.goal; break;
    case 'task.completed': text = entry.payload.summary || entry.payload.outcome; break;
    case 'error': text = entry.payload.message; break;
  }
  return markdownPreview(text.trimStart().slice(0, 2048)) || null;
}

export const scheduleConfig = ({ name, provider, workspaceId, model, effort, permissionMode, prompt, kind, time, interval, anchorDate, enabled, allowChildSessions = false }: ScheduleConfig) =>
  ({ name, provider, workspaceId, model, effort, permissionMode, prompt, kind, time, enabled, allowChildSessions,
    ...(kind === 'interval_days' || kind === 'interval_hours' ? { interval } : {}),
    ...(kind === 'interval_days' ? { anchorDate } : {}),
  });

export function openStore(path: string, uploadsDir = join(dirname(path), 'uploads')) {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS sessions (
      id                  TEXT PRIMARY KEY,
      provider            TEXT NOT NULL,
      cwd                 TEXT NOT NULL,
      provider_session_id TEXT,
      status              TEXT NOT NULL,
      created_at          TEXT NOT NULL,
      updated_at          TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS events (
      session_id TEXT    NOT NULL REFERENCES sessions(id),
      seq        INTEGER NOT NULL,
      type       TEXT    NOT NULL,
      payload    TEXT    NOT NULL,
      created_at TEXT    NOT NULL,
      PRIMARY KEY (session_id, seq)
    );
    CREATE TABLE IF NOT EXISTS pending_requests (
      id          TEXT PRIMARY KEY,
      session_id  TEXT NOT NULL REFERENCES sessions(id),
      status      TEXT NOT NULL,
      request     TEXT NOT NULL,
      resolution  TEXT,
      created_at  TEXT NOT NULL,
      resolved_at TEXT
    );
    CREATE INDEX IF NOT EXISTS pending_by_session ON pending_requests(session_id,created_at) WHERE status='pending';
    CREATE TABLE IF NOT EXISTS attachments (
      id         TEXT PRIMARY KEY,
      session_id TEXT    NOT NULL REFERENCES sessions(id),
      name       TEXT    NOT NULL,
      mime_type  TEXT    NOT NULL,
      ext        TEXT,
      size       INTEGER NOT NULL,
      created_at TEXT    NOT NULL
    );
    -- Room 附件归永久时间线所有，不能随任一成员换线程或删除会话而消失。
    CREATE TABLE IF NOT EXISTS room_attachments (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL CHECK(session_id = 'room'),
      name TEXT NOT NULL, mime_type TEXT NOT NULL, ext TEXT, size INTEGER NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS workspaces (
      id         TEXT PRIMARY KEY,
      path       TEXT NOT NULL UNIQUE,
      alias      TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS workspace_services (
      id           TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id),
      name         TEXT NOT NULL,
      command      TEXT NOT NULL,
      subdir       TEXT NOT NULL,
      url          TEXT NOT NULL,
      pid          INTEGER,
      started_at   TEXT,
      created_at   TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS settings (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS schedules (
      id              TEXT PRIMARY KEY,
      config          TEXT NOT NULL,
      next_run_at     TEXT,
      last_run_at     TEXT,
      last_session_id TEXT,
      last_error      TEXT,
      created_at      TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS wakeups (
      id         TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id),
      at         TEXT NOT NULL,
      note       TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS reports (
      id         TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id),
      title      TEXT NOT NULL,
      summary    TEXT NOT NULL,
      body       TEXT NOT NULL,
      created_at TEXT NOT NULL,
      read_at    TEXT
    );
    CREATE TABLE IF NOT EXISTS todos (
      id         TEXT PRIMARY KEY,
      title      TEXT NOT NULL,
      note       TEXT NOT NULL,
      cwd        TEXT,
      session_id TEXT,
      remind_on  TEXT,
      created_at TEXT NOT NULL,
      done_at    TEXT
    );
    -- workspace_id 为 '' 是 Shared（NULL 在 UNIQUE 里互不相等，挡不住重名）
    CREATE TABLE IF NOT EXISTS secrets (
      id           TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      name         TEXT NOT NULL,
      value        TEXT NOT NULL,
      description  TEXT NOT NULL,
      updated_at   TEXT NOT NULL,
      UNIQUE (workspace_id, name)
    );
  `);
  const sessionCols = new Set((db.prepare(`PRAGMA table_info(sessions)`).all() as { name: string }[]).map((c) => c.name));
  for (const col of ['model', 'effort', 'permission_mode', 'archived_at', 'title', 'parent_id', 'spawn_granted_at', 'schedule_id', 'forked_from_id']) if (!sessionCols.has(col)) db.exec(`ALTER TABLE sessions ADD COLUMN ${col} TEXT`);
  if (sessionCols.has('codex_instructions')) db.exec('ALTER TABLE sessions RENAME COLUMN codex_instructions TO global_instructions');
  else if (!sessionCols.has('global_instructions')) db.exec('ALTER TABLE sessions ADD COLUMN global_instructions TEXT');
  if (!sessionCols.has('forked_at_seq')) db.exec('ALTER TABLE sessions ADD COLUMN forked_at_seq INTEGER');
  if (!sessionCols.has('room_kind')) db.exec("ALTER TABLE sessions ADD COLUMN room_kind TEXT CHECK (room_kind IN ('lead','advisor','scout','execute'))");
  if (!sessionCols.has('room_started_seq')) db.exec('ALTER TABLE sessions ADD COLUMN room_started_seq INTEGER');
  function transaction<T>(write: () => T): T {
    db.exec('BEGIN');
    try {
      const result = write();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  // 旧 Room 时间线及成员游标在同一事务内重建，项目记忆和普通会话独立保存。
  transaction(() => {
    if (!sessionCols.has('room_id')) db.exec(`
      ALTER TABLE sessions ADD COLUMN room_id TEXT;
      UPDATE sessions SET room_id='global' WHERE room_kind IS NOT NULL;
    `);
    const legacy = (table: string) => {
      const columns = db.prepare(`PRAGMA table_info(${table})`).all();
      return columns.length > 0 && !columns.some((c) => c.name === 'room_id');
    };
    if (db.prepare('PRAGMA table_info(steward_memories)').all().length) {
      db.exec('ALTER TABLE steward_memories RENAME TO room_memories');
      if (legacy('room_memories')) db.exec('ALTER TABLE room_memories ADD COLUMN room_id TEXT');
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS room_memories (
        id TEXT PRIMARY KEY, text TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, room_id TEXT
      );
    `);
    // 早期共享记忆没有 room_id。只更新 defaults 的目标字段，与清理旧行一起提交。
    const shared = db.prepare('SELECT text FROM room_memories WHERE room_id IS NULL ORDER BY created_at, id').all();
    if (shared.length) {
      const current = db.prepare("SELECT json_extract(value, '$.roomInstructions') AS instructions FROM settings WHERE key='defaults'").get();
      if (!(current?.instructions as string | null | undefined)?.trim()) {
        db.prepare(`INSERT INTO settings(key,value) VALUES ('defaults',json_object('roomInstructions',?))
          ON CONFLICT(key) DO UPDATE SET value=json_set(settings.value,'$.roomInstructions',excluded.value->>'$.roomInstructions')`)
          .run(shared.map((row) => row.text).join('\n\n'));
      }
      db.exec('DELETE FROM room_memories WHERE room_id IS NULL');
    }
    if (!sessionCols.has('topic_id')) db.exec('ALTER TABLE sessions ADD COLUMN topic_id TEXT');
    const entryColumns = db.prepare('PRAGMA table_info(room_entries)').all();
    if (entryColumns.length && !entryColumns.some(c => c.name === 'topic_id')) db.exec(`
      DROP VIEW IF EXISTS room_search_text;
      DROP TABLE IF EXISTS room_fts;
      DROP TABLE room_entries;
      DROP TABLE IF EXISTS room_members;
      DELETE FROM settings WHERE key GLOB 'room.*independentChallenge' OR key GLOB 'room.*lastDeliveredResult' OR key GLOB 'room.*lastDispatch.*';
    `);
    db.exec(`
      CREATE TABLE IF NOT EXISTS room_topics (
        id TEXT PRIMARY KEY, room_id TEXT NOT NULL, title TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','closed')),
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, closed_at TEXT, read_seq INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS room_active_topics ON room_topics(room_id,status);
      CREATE TABLE IF NOT EXISTS room_entries (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        room_id TEXT NOT NULL, topic_id TEXT NOT NULL REFERENCES room_topics(id),
        kind TEXT NOT NULL CHECK (kind IN ('user','assistant','task.started','task.completed','error')),
        provider TEXT, model TEXT, session_id TEXT, payload TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS room_members (
        room_id TEXT NOT NULL, topic_id TEXT NOT NULL REFERENCES room_topics(id), provider TEXT NOT NULL, session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
        last_synced_seq INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL, PRIMARY KEY(topic_id,provider)
      );
    `);
    const memberColumns = db.prepare('PRAGMA table_info(room_members)').all();
    if (!memberColumns.some((c) => c.name === 'auto_review_sent')) {
      db.exec('ALTER TABLE room_members ADD COLUMN auto_review_sent INTEGER NOT NULL DEFAULT 0');
    }
    if (!memberColumns.some((c) => c.name === 'instructions_hash')) {
      db.exec('ALTER TABLE room_members ADD COLUMN instructions_hash TEXT');
    }
    db.exec(`
      CREATE INDEX IF NOT EXISTS room_timeline ON room_entries(topic_id,seq);
      CREATE INDEX IF NOT EXISTS idx_room_timeline_room_kind_seq ON room_entries(topic_id,kind,seq);
      CREATE TRIGGER IF NOT EXISTS room_entries_no_update BEFORE UPDATE ON room_entries
        BEGIN SELECT RAISE(ABORT, 'room_entries is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS room_entries_no_delete BEFORE DELETE ON room_entries
        BEGIN SELECT RAISE(ABORT, 'room_entries is append-only'); END;
      CREATE UNIQUE INDEX IF NOT EXISTS room_reply ON room_entries(session_id, json_extract(payload,'$.messageId')) WHERE kind = 'assistant';
      CREATE UNIQUE INDEX IF NOT EXISTS room_task_end ON room_entries(json_extract(payload,'$.startedSeq')) WHERE kind = 'task.completed';
      CREATE VIRTUAL TABLE IF NOT EXISTS room_fts USING fts5(body, tokenize='trigram');
      CREATE VIEW IF NOT EXISTS room_search_text AS
        SELECT seq, CASE kind
          WHEN 'user' THEN json_extract(payload,'$.text') || char(10) || coalesce((
            SELECT group_concat(json_extract(value,'$.name'),char(10)) FROM json_each(payload,'$.attachments')
          ),'')
          WHEN 'assistant' THEN json_extract(payload,'$.text')
          WHEN 'task.completed' THEN json_extract(payload,'$.alias') || char(10) ||
            json_extract(payload,'$.workspace') || char(10) || json_extract(payload,'$.summary')
        END AS body FROM room_entries WHERE kind IN ('user','assistant','task.completed');
      CREATE TRIGGER IF NOT EXISTS room_index_entry AFTER INSERT ON room_entries BEGIN
        INSERT INTO room_fts(rowid,body) SELECT seq,body FROM room_search_text WHERE seq=NEW.seq;
      END;
      INSERT INTO room_fts(rowid,body) SELECT seq,body FROM room_search_text
        WHERE NOT EXISTS (SELECT 1 FROM room_fts WHERE rowid=room_search_text.seq);
    `);
  });

  if (!(db.prepare(`PRAGMA table_info(secrets)`).all() as { name: string }[]).some((c) => c.name === 'username')) db.exec('ALTER TABLE secrets ADD COLUMN username TEXT');

  if (!db.prepare('PRAGMA table_info(attachments)').all().some((c) => c.name === 'ext')) db.exec('ALTER TABLE attachments ADD COLUMN ext TEXT');

  // 修正旧版下拉框保存的 Codex effort 拼写，不改变模型、会话排序或其他 Provider。
  for (const [oldEffort, effort] of [['light', 'low'], ['extra-high', 'xhigh']]) {
    db.prepare(`UPDATE sessions SET effort = ? WHERE provider = 'codex' AND effort = ?`).run(effort!, oldEffort!);
    db.prepare(`UPDATE settings SET value = json_set(value, '$.codex.effort', ?)
      WHERE key = 'defaults' AND json_extract(value, '$.codex.effort') = ?`).run(effort!, oldEffort!);
  }

  // Claude 设置从 SDK 别名改为具体 ID（换算到当前下拉框里的对应 ID），否则设置页选不中、保存会被校验拒绝。
  // 已有会话的 model 不动：resume 时别名仍被 SDK 接受。
  for (const [alias, model] of [['fable', 'claude-fable-5-1'], ['opus', 'claude-opus-5-5'], ['sonnet', 'claude-sonnet-5-5'], ['haiku', 'claude-haiku-4-5']]) {
    db.prepare(`UPDATE settings SET value = json_set(value, '$.claude.model', ?)
      WHERE key = 'defaults' AND json_extract(value, '$.claude.model') = ?`).run(model!, alias!);
  }

  // 移除旧模型选项后，默认设置和定时任务必须同步迁移，否则下一次创建会话会被模型校验拒绝。
  // 历史会话保留原模型，避免恢复上下文时自动换代。
  for (const [oldModel, model] of [['gpt-6-astra', 'gpt-6.2-astra'], ['gpt-6-sol', 'gpt-6.2-sol'], ['gpt-6.1-sol', 'gpt-6.2-sol']]) {
    db.prepare(`UPDATE settings SET value = json_set(value, '$.codex.model', ?)
      WHERE key = 'defaults' AND json_extract(value, '$.codex.model') = ?`).run(model!, oldModel!);
    db.prepare(`UPDATE schedules SET config = json_set(config, '$.model', ?)
      WHERE json_extract(config, '$.provider') = 'codex' AND json_extract(config, '$.model') = ?`).run(model!, oldModel!);
  }

  const insertSession = db.prepare(
    `INSERT INTO sessions (id, provider, cwd, provider_session_id, status, model, effort, permission_mode, parent_id, schedule_id, global_instructions, room_kind, room_id, topic_id, room_started_seq, spawn_granted_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  // 已保存的标题优先，缺省时在读取时取首条用户消息。
  const sessionColumns = `sessions.*, (
    SELECT json_extract(payload, '$.text') FROM events
    WHERE events.session_id = sessions.id AND type = 'message.user' ORDER BY seq LIMIT 1
  ) AS fallback_title,
  CASE WHEN schedule_id IS NOT NULL AND status IN ('idle','error') THEN (
    SELECT CASE WHEN type = 'turn.completed' THEN json_extract(payload, '$.reason')
                WHEN type IN ('turn.failed', 'error') THEN 'failed' END
    FROM events WHERE session_id = sessions.id
      AND type IN ('message.user', 'turn.started', 'turn.completed', 'turn.failed', 'error')
    ORDER BY seq DESC LIMIT 1
  ) END AS run_outcome`;
  const selectSession = db.prepare(`SELECT ${sessionColumns} FROM sessions WHERE id = ?`);
  const selectSessions = db.prepare(`SELECT ${sessionColumns} FROM sessions ORDER BY updated_at DESC`);
  const updateStatus = db.prepare(`UPDATE sessions SET status = ?, updated_at = ? WHERE id = ?`);
  // 归档不动 updated_at：它不是会话活动，取消归档后仍按原来的活动时间排
  const updateArchivedAt = db.prepare(`UPDATE sessions SET archived_at = ? WHERE id = ?`);
  // 换 Provider 不动 updated_at：跟归档一样不算会话活动
  const updateProvider = db.prepare(`UPDATE sessions SET provider = ?, model = ?, effort = ? WHERE id = ?`);
  const updateProviderSessionId = db.prepare(
    `UPDATE sessions SET provider_session_id = ?, updated_at = ? WHERE id = ?`,
  );
  // seq 在同一条 INSERT 里由子查询分配：SQLite 单写者，保证每个 session 内严格单调递增
  const insertEvent = db.prepare(
    `INSERT INTO events (session_id, seq, type, payload, created_at)
     VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM events WHERE session_id = ?), ?, ?, ?)
     RETURNING seq`,
  );
  const selectEventsAfter = db.prepare(
    `SELECT * FROM events WHERE session_id = ? AND seq > ? ORDER BY seq`,
  );
  const selectLastSeq = db.prepare(`SELECT COALESCE(MAX(seq), 0) AS seq FROM events WHERE session_id = ?`);
  // 删除会话连同它的全部记录；几张表在一个事务里，不留半截
  const deleteSessionRows = [
    db.prepare(`UPDATE todos SET session_id = NULL WHERE session_id = ?`),
    db.prepare(`DELETE FROM wakeups WHERE session_id = ?`),
    db.prepare(`DELETE FROM events WHERE session_id = ?`),
    db.prepare(`DELETE FROM reports WHERE session_id = ?`),
    db.prepare(`DELETE FROM pending_requests WHERE session_id = ?`),
    db.prepare(`DELETE FROM attachments WHERE session_id = ?`),
    db.prepare(`DELETE FROM sessions WHERE id = ?`),
  ];
  if (sessionCols.has('steward')) transaction(() => {
    db.exec(`
      CREATE TABLE retired_session_uploads (id TEXT PRIMARY KEY);
      INSERT INTO retired_session_uploads SELECT id FROM sessions WHERE steward = 1;
      DROP TABLE IF EXISTS steward_briefs;
      DELETE FROM settings WHERE key = 'steward_auto_brief';
      UPDATE settings SET value = json_remove(value, '$.steward')
        WHERE key = 'defaults' AND json_type(value, '$.steward') IS NOT NULL;
      UPDATE sessions SET parent_id = NULL WHERE parent_id IN (SELECT id FROM retired_session_uploads);
      UPDATE sessions SET forked_from_id = NULL, forked_at_seq = NULL WHERE forked_from_id IN (SELECT id FROM retired_session_uploads);
      UPDATE schedules SET last_session_id = NULL WHERE last_session_id IN (SELECT id FROM retired_session_uploads);
    `);
    for (const { id } of db.prepare('SELECT id FROM retired_session_uploads').all()) {
      for (const stmt of deleteSessionRows) stmt.run(id);
    }
    db.exec('ALTER TABLE sessions DROP COLUMN steward');
  });
  // 文件删除不能随 SQLite 回滚。提交后才清目录，若中途退出，下次启动按同一份 ID 清单续跑。
  if (db.prepare('PRAGMA table_info(retired_session_uploads)').all().length) transaction(() => {
    for (const { id } of db.prepare('SELECT id FROM retired_session_uploads').all()) {
      if (typeof id !== 'string' || !/^[a-z0-9_-]+$/i.test(id) || id.toLowerCase() === 'room') throw new Error('Invalid retired session upload directory');
      rmSync(join(uploadsDir, id), { recursive: true, force: true });
    }
    db.exec('DROP TABLE retired_session_uploads');
  });
  const insertPending = db.prepare(
    `INSERT INTO pending_requests (id, session_id, status, request, created_at) VALUES (?, ?, 'pending', ?, ?)`,
  );
  const selectPending = db.prepare(`SELECT * FROM pending_requests WHERE id = ?`);
  const selectPendingBySession = db.prepare(
    `SELECT * FROM pending_requests WHERE session_id = ? AND status = 'pending' ORDER BY created_at`,
  );
  // 只有仍是 pending 的行才会被改：多端同时 resolve 时恰好一个成功（方案 §10.1）
  const settlePending = db.prepare(
    `UPDATE pending_requests SET status = ?, resolution = ?, resolved_at = ? WHERE id = ? AND status = 'pending'`,
  );
  // Inbox 里的待决定事项不挂着 Provider 回调，答案走普通消息，重启后照样能答
  const expireAllPending = db.prepare(`UPDATE pending_requests SET status = 'expired', resolved_at = ? WHERE status = 'pending' AND json_extract(request, '$.filed') IS NOT 1`);
  const insertAttachment = db.prepare(
    `INSERT INTO attachments (id, session_id, name, mime_type, size, created_at, ext) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  const selectAttachment = db.prepare(`SELECT id, session_id, name, mime_type, ext, size, created_at FROM attachments WHERE id = ? UNION ALL SELECT id, session_id, name, mime_type, ext, size, created_at FROM room_attachments WHERE id = ?`);
  // Room 话题、记忆和成员都由项目 ID 关联。只在项目移除期间保留同路径重加所需的 ID。
  const removedProjectKey = (path: string) => `removedProject:${path}`;
  const insertWorkspace = db.prepare(`INSERT INTO workspaces (id, path, alias, created_at) VALUES (?, ?, ?, ?)`);
  const selectWorkspaces = db.prepare(`SELECT * FROM workspaces ORDER BY created_at`);
  const selectWorkspace = db.prepare(`SELECT * FROM workspaces WHERE id = ?`);
  const selectWorkspaceByPath = db.prepare(`SELECT * FROM workspaces WHERE path = ?`);
  const updateWorkspaceAlias = db.prepare(`UPDATE workspaces SET alias = ? WHERE id = ?`);
  const deleteWorkspace = db.prepare(`DELETE FROM workspaces WHERE id = ?`);
  const insertService = db.prepare(`INSERT INTO workspace_services (id, workspace_id, name, command, subdir, url, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const selectServices = db.prepare(`SELECT * FROM workspace_services ORDER BY created_at`);
  const selectService = db.prepare(`SELECT * FROM workspace_services WHERE id = ?`);
  const updateService = db.prepare(`UPDATE workspace_services SET name = ?, command = ?, subdir = ?, url = ? WHERE id = ?`);
  const updateServiceProcess = db.prepare(`UPDATE workspace_services SET pid = ?, started_at = ? WHERE id = ?`);
  const deleteService = db.prepare(`DELETE FROM workspace_services WHERE id = ?`);
  const deleteWorkspaceServices = db.prepare(`DELETE FROM workspace_services WHERE workspace_id = ?`);
  const deleteWorkspaceSecrets = db.prepare(`DELETE FROM secrets WHERE workspace_id = ?`);
  const selectDefaults = db.prepare("SELECT json_remove(value, '$.codex.customInstructions') AS value FROM settings WHERE key = 'defaults'");
  const selectSetting = db.prepare(`SELECT value FROM settings WHERE key = ?`);
  const upsertSetting = db.prepare(`INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`);

  const rowToSession = (r: Record<string, unknown>): Session => ({
    id: r.id as string,
    provider: r.provider as Session['provider'],
    cwd: r.cwd as string,
    providerSessionId: (r.provider_session_id as string | null) ?? null,
    status: r.status as SessionStatus,
    title: (r.title as string | null) || (r.fallback_title as string | null)?.trim().split('\n')[0].slice(0, 80) || null,
    model: (r.model as string | null) ?? null,
    effort: (r.effort as string | null) ?? null,
    // 旧行没有这一列：一直以来的实际行为就是审批，落库时按这个兜底
    permissionMode: (r.permission_mode as PermissionMode | null) ?? 'approval',
    archivedAt: (r.archived_at as string | null) ?? null,
    parentId: (r.parent_id as string | null) ?? null,
    scheduleId: (r.schedule_id as string | null) ?? null,
    ...(r.schedule_id ? { runOutcome: (r.run_outcome ?? 'unknown') as Session['runOutcome'] } : {}),
    topicId: r.topic_id as string | null,
    roomId: r.room_id as string | null,
    roomKind: r.room_kind as Session['roomKind'],
    roomStartedSeq: r.room_started_seq as number | null,
    forkedFrom: r.forked_from_id ? { id: r.forked_from_id as string, seq: Number(r.forked_at_seq) } : null,
    spawnGranted: r.spawn_granted_at != null,
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
  });
  const rowToPending = (r: Record<string, unknown>): PendingRequest => ({
    ...(JSON.parse(r.request as string) as PendingRequestBody),
    id: r.id as string,
    sessionId: r.session_id as string,
    status: r.status as PendingRequest['status'],
    createdAt: r.created_at as string,
    resolvedAt: (r.resolved_at as string | null) ?? null,
  });
  const rowToReport = (r: Record<string, unknown>): Report => ({
    id: r.id as string,
    sessionId: r.session_id as string,
    title: r.title as string,
    summary: r.summary as string,
    body: r.body as string,
    createdAt: r.created_at as string,
    readAt: (r.read_at as string | null) ?? null,
  });
  const rowToTodo = (r: Record<string, unknown>): Todo => ({
    id: r.id as string,
    title: r.title as string,
    note: r.note as string,
    cwd: (r.cwd as string | null) ?? null,
    sessionId: (r.session_id as string | null) ?? null,
    remindOn: (r.remind_on as string | null) ?? null,
    createdAt: r.created_at as string,
    doneAt: (r.done_at as string | null) ?? null,
  });
  const rowToAttachment = (r: Record<string, unknown>): Attachment => ({
    id: r.id as string,
    sessionId: r.session_id as string,
    name: r.name as string,
    mimeType: baseMimeType(r.mime_type as string),
    size: r.size as number,
    createdAt: r.created_at as string,
  });
  const rowToWorkspace = (r: Record<string, unknown>): Workspace => ({ id: r.id as string, path: r.path as string, alias: r.alias as string, createdAt: r.created_at as string });
  const rowToService = (r: Record<string, unknown>): ServiceRow => ({
    id: r.id as string,
    workspaceId: r.workspace_id as string,
    name: r.name as string,
    command: r.command as string,
    subdir: r.subdir as string,
    url: r.url as string,
    pid: (r.pid as number | null) ?? null,
    startedAt: (r.started_at as string | null) ?? null,
    createdAt: r.created_at as string,
  });
  const rowToSchedule = (r: Record<string, unknown>): Schedule => ({
    ...scheduleConfig(JSON.parse(r.config as string) as ScheduleConfig),
    id: r.id as string,
    nextRunAt: (r.next_run_at as string | null) ?? null,
    lastRunAt: (r.last_run_at as string | null) ?? null,
    lastSessionId: (r.last_session_id as string | null) ?? null,
    lastError: (r.last_error as string | null) ?? null,
    createdAt: r.created_at as string,
  });
  const rowToEvent =(r: Record<string, unknown>): AgentEvent =>
    ({
      sessionId: r.session_id,
      seq: r.seq,
      type: r.type,
      payload: JSON.parse(r.payload as string),
      createdAt: r.created_at,
    }) as AgentEvent;

  function createSession(session: Session, sessionInstructions: string | null = null) {
    insertSession.run(
      session.id, session.provider, session.cwd, session.providerSessionId,
      session.status, session.model, session.effort, session.permissionMode,
      session.parentId, session.scheduleId ?? null, sessionInstructions,
      session.roomKind ?? null, session.roomId ?? (session.roomKind ? globalRoomId : null), session.topicId ?? null, session.roomStartedSeq ?? null, session.roomKind === 'lead' && session.spawnGranted ? session.createdAt : null, session.createdAt, session.updatedAt,
    );
  }

  // 分叉保留原会话链接，续派复用会话。只按事件的 session_id 读取配置，不改历史 payload。
  const roomTimeline = `SELECT s.*, worker.id AS worker_id, worker.effort FROM room_entries s LEFT JOIN sessions worker ON worker.id=s.session_id`;
  function roomEntry(r: Record<string, unknown>): RoomEntry {
    const payload = JSON.parse(r.payload as string);
    if ((r.kind === 'task.started' || r.kind === 'task.completed') && r.effort) payload.effort = r.effort;
    return {
      roomId: r.room_id, topicId: r.topic_id, seq: r.seq, kind: r.kind, provider: r.provider, model: r.model, sessionId: r.session_id,
      payload, createdAt: r.created_at,
    } as RoomEntry;
  }
  function newTopic(roomId: string, id: string = randomUUID()) {
    const now = new Date().toISOString();
    db.prepare('INSERT INTO room_topics(id,room_id,created_at,updated_at) VALUES (?,?,?,?)').run(id, roomId, now, now);
    return id;
  }
  function activeTopics(roomId: string) {
    const query = db.prepare("SELECT id,title,read_seq AS readSeq FROM room_topics WHERE room_id=? AND status='active' ORDER BY rowid ASC");
    if (!query.get(roomId)) newTopic(roomId, db.prepare("SELECT 1 FROM room_topics WHERE id=?").get(roomId) ? randomUUID() : roomId);
    return query.all(roomId) as { id: string; title: string; readSeq: number }[];
  }
  function topicRoomId(topicId: string) {
    const row = db.prepare("SELECT room_id FROM room_topics WHERE id=? AND status='active'").get(topicId);
    if (row) return row.room_id as string;
    // 直接写入首个话题的调用方也走懒初始化。
    newTopic(topicId, topicId);
    return topicId;
  }
  return {
    transaction, newTopic, activeTopics,
    closedTopics(roomId: string) {
      const since = new Date(Date.now() - 7 * 24 * 3600_000).toISOString();
      return db.prepare(`SELECT t.id, t.title, t.closed_at AS closedAt FROM room_topics t
        WHERE t.room_id=? AND t.status='closed' AND t.closed_at>=?
        AND EXISTS (SELECT 1 FROM room_entries e WHERE e.topic_id=t.id AND e.kind IN ('user','assistant'))
        ORDER BY t.closed_at DESC, t.rowid DESC LIMIT 20`).all(roomId, since) as ClosedRoomTopic[];
    },
    topicStatus(roomId: string, id: string) {
      return db.prepare('SELECT status FROM room_topics WHERE room_id=? AND id=?').get(roomId, id)?.status;
    },
    restoreTopic(roomId: string, id: string) {
      db.prepare("UPDATE room_topics SET status='active', closed_at=NULL, updated_at=? WHERE room_id=? AND id=?")
        .run(new Date().toISOString(), roomId, id);
    },
    forkTopic(roomId: string, topicId: string, seq: number) {
      const source = db.prepare(`SELECT t.title FROM room_topics t JOIN room_entries e ON e.topic_id=t.id
        WHERE t.room_id=? AND t.id=? AND t.status='active' AND e.seq=? AND e.kind IN ('user','assistant')`).get(roomId, topicId, seq);
      if (!source) return;
      const id = newTopic(roomId);
      const entries = db.prepare('SELECT * FROM room_entries WHERE topic_id=? AND seq<=? ORDER BY seq').all(topicId, seq).map(roomEntry);
      const settled = new Set(entries.flatMap(e => e.kind === 'task.completed' ? [e.payload.startedSeq] : []));
      const starts = new Map<number, number>();
      const insert = db.prepare('INSERT INTO room_entries(room_id,topic_id,kind,payload,session_id,provider,model,created_at) VALUES (?,?,?,?,?,?,?,?)');
      let lastSeq = 0;
      for (const entry of entries) {
        if (entry.kind === 'task.started' && !settled.has(entry.seq)) continue;
        let payload = entry.payload;
        if (entry.kind === 'task.completed') {
          const startedSeq = starts.get(entry.payload.startedSeq);
          if (startedSeq === undefined) continue;
          payload = { ...entry.payload, startedSeq };
        }
        // 保留历史会话链接；副本使用自己的消息 ID，避免占用原生回复的去重键。
        if (entry.kind === 'assistant') payload = { ...entry.payload, messageId: randomUUID() };
        lastSeq = Number(insert.run(roomId, id, entry.kind, JSON.stringify(payload), entry.sessionId, entry.provider, entry.model, entry.createdAt).lastInsertRowid);
        if (entry.kind === 'task.started') starts.set(entry.seq, lastSeq);
      }
      db.prepare('UPDATE room_topics SET title=?, read_seq=? WHERE id=?').run((source.title || 'Topic') + ' (fork)', lastSeq, id);
      return id;
    },
    topicUnread(id: string, seq: number) { return Number(db.prepare("SELECT count(*) AS n FROM room_entries WHERE topic_id=? AND seq>? AND kind!='user'").get(id, seq)!.n); },
    markTopicRead(id: string, seq: number) {
      db.prepare('UPDATE room_topics SET read_seq=max(read_seq,?) WHERE id=?').run(seq, id);
    },
    closeTopic(id: string) {
      const now = new Date().toISOString();
      db.prepare("UPDATE room_topics SET status='closed',closed_at=?,updated_at=? WHERE id=?").run(now, now, id);
      db.prepare('DELETE FROM room_members WHERE topic_id=?').run(id);
      db.prepare('DELETE FROM settings WHERE key=? OR instr(key,?)=1').run(`room.${id}.lastDeliveredResult`, `room.${id}.lastDispatch.`);
    },
    appendRoomEntry<K extends keyof RoomPayloads>(topicId: string, kind: K, payload: RoomPayloads[K], session?: Session, model = session?.model ?? null): RoomEntry<K> {
      const append = () => {
        const row = db.prepare('INSERT INTO room_entries (room_id,topic_id,kind,payload,session_id,provider,model,created_at) VALUES (?,?,?,?,?,?,?,?) RETURNING *')
          .get(topicRoomId(topicId), topicId, kind, JSON.stringify(payload), session?.id ?? null, session?.provider ?? null, model, new Date().toISOString())!;
        const entry = roomEntry({ ...row, effort: session?.effort });
        const title = entry.kind === 'user' ? (markdownPreview(entry.payload.text.trim().split(/[。！？!?\n]|\.\s/)[0] ?? '') || entry.payload.attachments[0]?.name || '').replace(/\s+/g, ' ').slice(0, 48) : '';
        db.prepare("UPDATE room_topics SET updated_at=?,title=CASE WHEN title='' THEN ? ELSE title END WHERE id=?").run(entry.createdAt, title, topicId);
        return entry as RoomEntry<K>;
      };
      return db.isTransaction ? append() : transaction(append);
    },
    hasRoomReply(topicId: string, id: string, messageId: string) {
      return !!db.prepare("SELECT 1 FROM room_entries WHERE topic_id=? AND kind='assistant' AND session_id=? AND json_extract(payload,'$.messageId')=?").get(topicId, id, messageId);
    },
    roomResults(topicId: string, after: number, through: number) {
      return db.prepare("SELECT * FROM room_entries WHERE topic_id=? AND kind='task.completed' AND seq>? AND seq<=? ORDER BY seq")
        .all(topicId, after, through).map(row => roomEntry(row) as RoomEntry<'task.completed'>);
    },
    lastRoomResultSeq(topicId: string) {
      return Number(db.prepare("SELECT max(seq) AS seq FROM room_entries WHERE topic_id=? AND kind='task.completed'").get(topicId)!.seq);
    },
    roomHistorySummary(topicId: string) {
      const row = db.prepare('SELECT * FROM room_entries WHERE topic_id=? ORDER BY seq DESC LIMIT 1').get(topicId);
      if (!row) return { lastSeq: 0, lastEntryAt: null, lastNonUserSeq: 0, lastPreview: null };
      const last = roomEntry(row);
      // 各 kind 只取索引末尾的一条，避免沿时间线倒扫连续的用户消息。
      const nonUser = last.kind === 'user'
        ? db.prepare(`WITH kinds(kind) AS (VALUES ${nonUserRoomKinds})
            SELECT max((SELECT max(seq) FROM room_entries e WHERE e.topic_id=? AND e.kind=kinds.kind)) AS seq FROM kinds`).get(topicId)!.seq
        : last.seq;
      return { lastSeq: last.seq, lastEntryAt: last.createdAt, lastNonUserSeq: Number(nonUser ?? 0),
        lastPreview: roomPreview(last)       };
    },
    firstRoomUser(topicId: string, through: number) {
      const row = db.prepare("SELECT * FROM room_entries WHERE topic_id=? AND kind='user' AND seq<=? ORDER BY seq LIMIT 1").get(topicId, through);
      return row && roomEntry(row);
    },
    lastRoomResponder(topicId: string) {
      return db.prepare("SELECT provider FROM room_entries WHERE topic_id=? AND kind='assistant' ORDER BY seq DESC LIMIT 1").get(topicId)?.provider as RoomProvider | undefined;
    },
    roomHasConversation(topicId: string) {
      return !!db.prepare("SELECT 1 FROM room_entries WHERE topic_id=? AND kind IN ('user','assistant') LIMIT 1").get(topicId);
    },
    roomPage(topicId: string, before: number, limit: number) {
      const rows = db.prepare(`${roomTimeline} WHERE s.topic_id=? AND s.seq < ? ORDER BY s.seq DESC LIMIT ?`).all(topicId, before, limit + 1);
      return { entries: rows.slice(0, limit).reverse().map(roomEntry), hasMore: rows.length > limit };
    },
    searchRoomHistory(roomId: string, query: string, limit: number) {
      if (Array.from(query).length >= 3) {
        return db.prepare(`SELECT room_fts.rowid AS seq, snippet(room_fts,0,'','','…',48) AS snippet FROM room_fts JOIN room_entries e ON e.seq=room_fts.rowid
          WHERE e.room_id=? AND room_fts MATCH ? ORDER BY rank,room_fts.rowid DESC LIMIT ?`).all(roomId, '"' + query.replaceAll('"', '""') + '"', limit);
      }
      const literal = query.replace(/[\\%_]/g, '\\$&');
      return db.prepare(`SELECT room_fts.rowid AS seq, substr(body,max(1,instr(lower(body),lower(?))-40),100) AS snippet
        FROM room_fts JOIN room_entries e ON e.seq=room_fts.rowid WHERE e.room_id=? AND body LIKE ? ESCAPE '\\' ORDER BY room_fts.rowid DESC LIMIT ?`).all(query, roomId, `%${literal}%`, limit);
    },
    roomAround(roomId: string, seq: number, limit: number) {
      const before = Math.floor((limit - 1) / 2);
      const older = db.prepare('SELECT * FROM room_entries WHERE room_id=? AND seq < ? ORDER BY seq DESC LIMIT ?').all(roomId, seq, before);
      const newer = db.prepare('SELECT * FROM room_entries WHERE room_id=? AND seq >= ? ORDER BY seq LIMIT ?').all(roomId, seq, limit - before);
      return [...older.reverse(), ...newer].map(roomEntry);
    },
    *roomAfter(topicId: string, seq: number) {
      for (const row of db.prepare(`${roomTimeline} WHERE s.topic_id=? AND s.seq > ? ORDER BY s.seq`).iterate(topicId, seq)) yield roomEntry(row);
    },
    *roomContext(topicId: string, after: number, through: number) {
      // 按 seq 归并三段索引，调用方取够上下文后即可停止，不必排序整个话题。
      const rows = db.prepare(`WITH entries AS (
          SELECT * FROM room_entries INDEXED BY idx_room_timeline_room_kind_seq WHERE topic_id=? AND seq > ? AND seq <= ?
        )
        SELECT * FROM entries WHERE kind='user'
        UNION ALL SELECT * FROM entries WHERE kind='assistant'
        UNION ALL SELECT * FROM entries WHERE kind='task.completed'
        ORDER BY seq DESC`);
      for (const row of rows.iterate(topicId, after, through)) yield roomEntry(row);
    },
    roomMembers(topicId?: string) {
      const sql = 'SELECT room_id AS roomId,provider,session_id AS sessionId,last_synced_seq AS lastSyncedSeq,instructions_hash AS instructionsHash,auto_review_sent AS autoReviewSent FROM room_members WHERE session_id IS NOT NULL';
      return (topicId === undefined ? db.prepare(sql).all() : db.prepare(sql + ' AND topic_id=?').all(topicId)) as
        { roomId: string; provider: RoomProvider; sessionId: string; lastSyncedSeq: number; instructionsHash: string | null; autoReviewSent: number }[];
    },
    detachRoomMember(sessionId: string) {
      db.prepare('DELETE FROM room_members WHERE session_id=?').run(sessionId);
    },
    syncRoomMember(topicId: string, provider: RoomProvider, id: string, seq: number, instructionsHash: string | null = null, autoReviewSent = false) {
      db.prepare(`INSERT INTO room_members (room_id,topic_id,provider,session_id,last_synced_seq,updated_at,instructions_hash,auto_review_sent) VALUES (?,?,?,?,?,?,?,?)
        ON CONFLICT(topic_id,provider) DO UPDATE SET session_id=excluded.session_id,last_synced_seq=excluded.last_synced_seq,updated_at=excluded.updated_at,instructions_hash=excluded.instructions_hash,auto_review_sent=excluded.auto_review_sent`)
        .run(topicRoomId(topicId), topicId, provider, id, seq, new Date().toISOString(), instructionsHash, Number(autoReviewSent));
    },
    openRoomTasks(topicId: string) {
      // startedSeq 写入 JSON 时是整数。+ 保留 seq 的整数值，去掉列亲和性，让 SQLite 能按 room_task_end 点查。
      return db.prepare(`${roomTimeline} WHERE s.topic_id=? AND s.kind='task.started' AND NOT EXISTS
        (SELECT 1 FROM room_entries e WHERE e.kind='task.completed' AND json_extract(e.payload,'$.startedSeq') = +s.seq) ORDER BY s.seq`)
        .all(topicId).map((r) => roomEntry(r) as RoomEntry<'task.started'>);
    },
    openRoomTaskPaths(mode: 'review' | 'execute'): string[] {
      return db.prepare(`SELECT DISTINCT s.cwd FROM sessions s JOIN room_entries r ON r.seq=s.room_started_seq AND r.topic_id=s.topic_id
        WHERE json_extract(r.payload,'$.mode')=? AND NOT EXISTS
        (SELECT 1 FROM room_entries e WHERE e.kind='task.completed' AND json_extract(e.payload,'$.startedSeq') = +r.seq)`)
        .all(mode).map(row => row.cwd as string);
    },
    completedWorkerTask(topicId: string, sessionId: string, startedSeq: number) {
      const row = db.prepare(`SELECT s.payload, e.created_at FROM room_entries s JOIN room_entries e
        ON json_extract(e.payload,'$.startedSeq') = +s.seq AND e.kind='task.completed'
        WHERE s.seq=? AND s.kind='task.started' AND s.topic_id=? AND s.session_id=? AND e.session_id=s.session_id
        ORDER BY e.seq DESC LIMIT 1`).get(startedSeq, topicId, sessionId);
      return row && { mode: (JSON.parse(row.payload as string) as RoomEntry<'task.started'>['payload']).mode, createdAt: row.created_at as string };
    },
    recentRoomTasks(topicId: string) {
      const ends = db.prepare(`${roomTimeline} WHERE s.topic_id=? AND s.kind='task.completed' ORDER BY s.seq DESC LIMIT 20`).all(topicId);
      const startBySeq = db.prepare(`${roomTimeline} WHERE s.topic_id=? AND s.seq=? AND s.kind='task.started'`);
      return ends.map((row) => {
        const end = roomEntry(row) as RoomEntry<'task.completed'>;
        const startRow = startBySeq.get(topicId, end.payload.startedSeq)!;
        const start = roomEntry(startRow) as RoomEntry<'task.started'>;
        return { start, end, sessionAvailable: !!startRow.worker_id };
      });
    },
    linkRoomTask(id: string, seq: number) {
      db.prepare('UPDATE sessions SET room_started_seq=? WHERE id=?').run(seq, id);
    },
    latestEvent<T extends EventType>(id: string, type: T) {
      const row = db.prepare('SELECT * FROM events WHERE session_id=? AND type=? ORDER BY seq DESC LIMIT 1').get(id, type);
      return row ? rowToEvent(row) as AgentEvent<T> : undefined;
    },
    createSession,
    getSessionInstructions(id: string): string | null {
      return db.prepare('SELECT global_instructions FROM sessions WHERE id = ?').get(id)!.global_instructions as string | null;
    },
    getSession(id: string): Session | undefined {
      const row = selectSession.get(id);
      return row && rowToSession(row);
    },
    listSessions(): Session[] {
      return selectSessions.all().map(rowToSession);
    },
    deleteSession(id: string) {
      db.exec('BEGIN');
      try {
        for (const stmt of deleteSessionRows) stmt.run(id);
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
    /** 分叉：新会话、复制过来的事件（seq 从 1 重排，保留原时间）和附件行在一个事务里写入 */
    copySession(session: Session, events: (ProviderEvent & { createdAt: string })[], attachments: { attachment: Attachment; ext: string }[], sessionInstructions: string | null = null) {
      db.exec('BEGIN');
      try {
        createSession(session, sessionInstructions);
        if (session.title) db.prepare('UPDATE sessions SET title = ? WHERE id = ?').run(session.title, session.id);
        if (session.forkedFrom) db.prepare('UPDATE sessions SET forked_from_id = ?, forked_at_seq = ? WHERE id = ?').run(session.forkedFrom.id, session.forkedFrom.seq, session.id);
        for (const { attachment: a, ext } of attachments) insertAttachment.run(a.id, a.sessionId, a.name, a.mimeType, a.size, a.createdAt, ext);
        for (const e of events) insertEvent.get(session.id, session.id, e.type, JSON.stringify(e.payload), e.createdAt);
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
    hasNonWorkflowEvents(id: string): boolean {
      return !!db.prepare("SELECT 1 FROM events WHERE session_id = ? AND type NOT IN ('workflow.started', 'workflow.completed') LIMIT 1").get(id);
    },
    hasConversation(id: string): boolean {
      return !!db.prepare("SELECT 1 FROM events WHERE session_id = ? AND type IN ('message.user', 'message.completed') LIMIT 1").get(id);
    },
    *conversationBefore(sessionId: string, upToSeq: number) {
      const rows = db.prepare(`SELECT * FROM events WHERE session_id = ? AND seq <= ?
        AND type IN ('message.user', 'message.completed', 'turn.completed', 'turn.failed', 'error') ORDER BY seq DESC`);
      for (const row of rows.iterate(sessionId, upToSeq)) yield rowToEvent(row);
    },
    setSessionTitle(id: string, title: string) {
      // 元数据更新不改变最近活动时间；删除后的迟到结果不会重建会话。
      db.prepare('UPDATE sessions SET title = ? WHERE id = ? AND title IS NULL').run(title, id);
    },
    setSessionStatus(id: string, status: SessionStatus) {
      updateStatus.run(status, new Date().toISOString(), id);
    },
    setSessionArchivedAt(id: string, archivedAt: string | null) {
      updateArchivedAt.run(archivedAt, id);
    },
    setSessionParent(id: string, parentId: string | null) {
      db.prepare('UPDATE sessions SET parent_id = ? WHERE id = ?').run(parentId, id);
    },
    /** 派生授权落库：用户离开时 Hub 可能被 update-when-idle 重启，只放内存会让夜里的下一次 create_session 卡在审批上 */
    setSpawnGranted(id: string, granted: boolean) {
      if (granted) db.prepare('UPDATE sessions SET spawn_granted_at = ? WHERE id = ? AND spawn_granted_at IS NULL').run(new Date().toISOString(), id);
      else db.prepare('UPDATE sessions SET spawn_granted_at = NULL WHERE id = ?').run(id);
    },
    canSpawn(id: string): boolean {
      return !!db.prepare('SELECT 1 FROM sessions WHERE id = ? AND spawn_granted_at IS NOT NULL').get(id);
    },
    setSessionProvider(id: string, provider: Session['provider'], model: string | null, effort: string | null) {
      updateProvider.run(provider, model, effort, id);
    },
    setProviderSessionId(id: string, providerSessionId: string) {
      updateProviderSessionId.run(providerSessionId, new Date().toISOString(), id);
    },
    appendEvent<T extends EventType>(sessionId: string, event: ProviderEvent<T>): AgentEvent<T> {
      const createdAt = new Date().toISOString();
      const row = insertEvent.get(sessionId, sessionId, event.type, JSON.stringify(event.payload), createdAt)!;
      return { sessionId, seq: row.seq as number, type: event.type, payload: event.payload, createdAt } as AgentEvent<T>;
    },
    unfinishedWorkflows(): AgentEvent<'workflow.started'>[] {
      return db.prepare(`SELECT start.* FROM events start
        WHERE start.type = 'workflow.started' AND NOT EXISTS (
          SELECT 1 FROM events done WHERE done.session_id = start.session_id AND done.type = 'workflow.completed'
            AND json_extract(done.payload, '$.childSessionId') = json_extract(start.payload, '$.childSessionId')
        )`).all().map((row) => rowToEvent(row) as AgentEvent<'workflow.started'>);
    },
    sessionHistory(id: string, before: number, limit = 40) {
      const events = db.prepare(`SELECT * FROM events WHERE session_id=? AND seq<? AND type IN ${conversationTypes}
        ORDER BY seq DESC LIMIT ?`).all(id, before, limit + 1).map(rowToEvent);
      const hasOlder = events.length > limit;
      if (hasOlder) events.pop();
      events.reverse();
      const first = events[0]?.seq ?? before;
      const previous = db.prepare(`SELECT type, json_extract(payload,'$.anchor') AS anchor FROM events
        WHERE session_id=? AND seq<? AND type IN ${turnBoundaryTypes} ORDER BY seq DESC LIMIT 1`).get(id, first);
      return { events, beforeSeq: hasOlder ? first : null, nextForkable: !previous || !!previous.anchor };
    },
    sessionModel(id: string) {
      const row = db.prepare(`SELECT json_extract(payload,'$.model') AS model FROM events WHERE session_id=?
        AND type IN ('session.started','session.resumed') ORDER BY seq DESC LIMIT 1`).get(id);
      return row?.model as string | undefined;
    },
    activeTurnStart(id: string) {
      const row = db.prepare(`SELECT seq,type FROM events WHERE session_id=? AND type IN ${turnBoundaryTypes} ORDER BY seq DESC LIMIT 1`).get(id);
      // 开轮的用户消息紧邻 turn.started，一起恢复以保留分叉入口。
      if (row?.type !== 'turn.started') return null;
      const seq = Number(row.seq);
      const previous = db.prepare('SELECT type FROM events WHERE session_id=? AND seq=?').get(id, seq - 1);
      return previous?.type === 'message.user' ? seq - 1 : seq;
    },
    sessionReplay(id: string, after: number, activeStart: number | null) {
      return db.prepare(`SELECT * FROM events WHERE session_id=? AND seq>? AND
        (type IN ${conversationTypes} OR seq>=?) ORDER BY seq`).all(id, after, activeStart).map(rowToEvent);
    },
    eventsAfter(sessionId: string, afterSeq: number): AgentEvent[] {
      return selectEventsAfter.all(sessionId, afterSeq).map(rowToEvent);
    },
    lastSeq(sessionId: string): number {
      return selectLastSeq.get(sessionId)!.seq as number;
    },
    createPending(request: PendingRequest) {
      const { id, sessionId, status: _s, createdAt, resolvedAt: _r, ...body } = request;
      insertPending.run(id, sessionId, JSON.stringify(body), createdAt);
    },
    getPending(id: string): PendingRequest | undefined {
      const row = selectPending.get(id);
      return row && rowToPending(row);
    },
    pendingBySession(sessionId: string): PendingRequest[] {
      return selectPendingBySession.all(sessionId).map(rowToPending);
    },
    /** 原子 resolve：返回 false 表示已被别处处理（或已过期） */
    resolvePending(id: string, resolution: Resolution | null, status: 'resolved' | 'expired' = 'resolved'): boolean {
      return settlePending.run(status, resolution && JSON.stringify(resolution), new Date().toISOString(), id).changes === 1;
    },
    allPending(): PendingRequest[] {
      return db.prepare(`SELECT * FROM pending_requests WHERE status = 'pending' ORDER BY created_at`).all().map(rowToPending);
    },
    /** Inbox 的 Done：已答或作废的异步提问；同步审批 / 提问是在会话里当场处理的，不进 Done */
    settledAsyncQuestions(limit: number): (PendingRequest & { resolution: Resolution | null })[] {
      return db.prepare(`SELECT * FROM pending_requests WHERE status != 'pending' AND json_extract(request, '$.delivery') = 'async' ORDER BY resolved_at DESC LIMIT ?`).all(limit)
        .map((r) => ({ ...rowToPending(r), resolution: r.resolution ? JSON.parse(r.resolution as string) as Resolution : null }));
    },
    createWakeup(w: Wakeup) {
      db.prepare(`INSERT INTO wakeups (id, session_id, at, note, created_at) VALUES (?, ?, ?, ?, ?)`).run(w.id, w.sessionId, w.at, w.note, w.createdAt);
    },
    listWakeups(): Wakeup[] {
      return db.prepare(`SELECT * FROM wakeups ORDER BY at`).all().map((r) => ({ id: r.id as string, sessionId: r.session_id as string, at: r.at as string, note: r.note as string, createdAt: r.created_at as string }));
    },
    /** 返回 false 表示已被触发或取消：触发前先删，同一个唤醒最多发一次 */
    deleteWakeup(id: string): boolean {
      return db.prepare(`DELETE FROM wakeups WHERE id = ?`).run(id).changes === 1;
    },
    createReport(r: Report) {
      db.prepare(`INSERT INTO reports (id, session_id, title, summary, body, created_at) VALUES (?, ?, ?, ?, ?, ?)`).run(r.id, r.sessionId, r.title, r.summary, r.body, r.createdAt);
    },
    listReports(read: boolean, limit: number): Report[] {
      return db.prepare(`SELECT * FROM reports WHERE (read_at IS NOT NULL) = ? ORDER BY ${read ? 'read_at' : 'created_at'} DESC LIMIT ?`).all(read ? 1 : 0, limit).map(rowToReport);
    },
    markReportRead(id: string): boolean {
      return db.prepare(`UPDATE reports SET read_at = ? WHERE id = ? AND read_at IS NULL`).run(new Date().toISOString(), id).changes === 1;
    },
    getReport(id: string): Report | undefined {
      const row = db.prepare(`SELECT * FROM reports WHERE id = ?`).get(id);
      return row && rowToReport(row);
    },
    createTodo(t: Todo) {
      db.prepare(`INSERT INTO todos (id, title, note, cwd, session_id, remind_on, created_at, done_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(t.id, t.title, t.note, t.cwd, t.sessionId, t.remindOn, t.createdAt, t.doneAt);
    },
    getTodo(id: string): Todo | undefined {
      const row = db.prepare(`SELECT * FROM todos WHERE id = ?`).get(id);
      return row && rowToTodo(row);
    },
    updateTodo(t: Todo) {
      db.prepare(`UPDATE todos SET title = ?, note = ?, cwd = ?, remind_on = ?, done_at = ? WHERE id = ?`).run(t.title, t.note, t.cwd, t.remindOn, t.doneAt, t.id);
    },
    deleteTodo(id: string): boolean {
      return db.prepare(`DELETE FROM todos WHERE id = ?`).run(id).changes === 1;
    },
    listTodos(done: boolean): Todo[] {
      return (done
        ? db.prepare(`SELECT * FROM todos WHERE done_at IS NOT NULL ORDER BY done_at DESC LIMIT 100`).all()
        : db.prepare(`SELECT * FROM todos WHERE done_at IS NULL ORDER BY remind_on IS NULL, remind_on, created_at DESC`).all()).map(rowToTodo);
    },
    /** 提醒日期已到（today 为本地日期 YYYY-MM-DD）的未完成待办 */
    dueTodos(today: string): Todo[] {
      return db.prepare(`SELECT * FROM todos WHERE done_at IS NULL AND remind_on <= ? ORDER BY remind_on, created_at`).all(today).map(rowToTodo);
    },
    /** Hub 重启后没有任何 Provider 回调在等这些请求，全部作废（Inbox 的待决定事项除外） */
    expireAllPending() {
      expireAllPending.run(new Date().toISOString());
    },
    createAttachment(a: Attachment, ext: string) {
      const insert = a.sessionId === 'room'
        ? db.prepare('INSERT INTO room_attachments (id, session_id, name, mime_type, size, created_at, ext) VALUES (?, ?, ?, ?, ?, ?, ?)')
        : insertAttachment;
      insert.run(a.id, a.sessionId, a.name, a.mimeType, a.size, a.createdAt, ext);
    },
    getAttachmentExt(id: string) {
      return (selectAttachment.get(id, id)?.ext as string | null | undefined) ?? null;
    },
    getAttachment(id: string): Attachment | undefined {
      const row = selectAttachment.get(id, id);
      return row && rowToAttachment(row);
    },
    createWorkspace(w: Workspace): Workspace {
      return transaction(() => {
        const key = removedProjectKey(w.path);
        const previous = selectSetting.get(key);
        const id = previous ? JSON.parse(previous.value as string) as string : w.id;
        insertWorkspace.run(id, w.path, w.alias, w.createdAt);
        if (previous) db.prepare('DELETE FROM settings WHERE key = ?').run(key);
        return { ...w, id };
      });
    },
    listWorkspaces(): Workspace[] {
      return selectWorkspaces.all().map(rowToWorkspace);
    },
    getWorkspace(id: string): Workspace | undefined {
      const row = selectWorkspace.get(id);
      return row && rowToWorkspace(row);
    },
    getWorkspaceByPath(path: string): Workspace | undefined {
      const row = selectWorkspaceByPath.get(path);
      return row && rowToWorkspace(row);
    },
    setWorkspaceAlias(id: string, alias: string): boolean {
      return updateWorkspaceAlias.run(alias, id).changes === 1;
    },
    deleteWorkspace(id: string): 'missing' | 'scheduled' | 'removed' {
      return transaction(() => {
        const workspace = selectWorkspace.get(id);
        if (!workspace) return 'missing';
        if (db.prepare("SELECT 1 FROM schedules WHERE json_extract(config, '$.workspaceId') = ? LIMIT 1").get(id)) return 'scheduled';
        upsertSetting.run(removedProjectKey(workspace.path as string), JSON.stringify(id));
        deleteWorkspaceServices.run(id);
        deleteWorkspaceSecrets.run(id);
        deleteWorkspace.run(id);
        return 'removed';
      });
    },
    createService(s: ServiceRow) {
      insertService.run(s.id, s.workspaceId, s.name, s.command, s.subdir, s.url, s.createdAt);
    },
    listServices(): ServiceRow[] {
      return selectServices.all().map(rowToService);
    },
    getService(id: string): ServiceRow | undefined {
      const row = selectService.get(id);
      return row && rowToService(row);
    },
    updateService(id: string, c: ServiceConfig): boolean {
      return updateService.run(c.name, c.command, c.subdir, c.url, id).changes === 1;
    },
    setServiceProcess(id: string, pid: number | null, startedAt: string | null) {
      updateServiceProcess.run(pid, startedAt, id);
    },
    deleteService(id: string): boolean {
      return deleteService.run(id).changes === 1;
    },
    createSchedule(s: Schedule) {
      db.prepare(`INSERT INTO schedules (id, config, next_run_at, created_at) VALUES (?, ?, ?, ?)`).run(s.id, JSON.stringify(scheduleConfig(s)), s.nextRunAt, s.createdAt);
    },
    listSchedules(): Schedule[] {
      return db.prepare(`SELECT * FROM schedules ORDER BY created_at`).all().map(rowToSchedule);
    },
    getSchedule(id: string): Schedule | undefined {
      const row = db.prepare(`SELECT * FROM schedules WHERE id = ?`).get(id);
      return row && rowToSchedule(row);
    },
    updateSchedule(id: string, config: ScheduleConfig, nextRunAt: string | null): boolean {
      return db.prepare(`UPDATE schedules SET config = ?, next_run_at = ? WHERE id = ?`).run(JSON.stringify(scheduleConfig(config)), nextRunAt, id).changes === 1;
    },
    /** 只有 next_run_at 仍是 expected 时才推进：先认领再执行，同一次到期最多执行一次 */
    claimScheduleRun(id: string, expected: string, nextRunAt: string | null, enabled: boolean): boolean {
      return db.prepare(`UPDATE schedules SET next_run_at = ?, config = json_set(config, '$.enabled', json(?)) WHERE id = ? AND next_run_at = ?`)
        .run(nextRunAt, String(enabled), id, expected).changes === 1;
    },
    recordScheduleRun(id: string, at: string, sessionId: string | null, error: string | null) {
      db.prepare(`UPDATE schedules SET last_run_at = ?, last_session_id = COALESCE(?, last_session_id), last_error = ? WHERE id = ?`).run(at, sessionId, error, id);
    },
    deleteSchedule(id: string): boolean {
      return db.prepare(`DELETE FROM schedules WHERE id = ?`).run(id).changes === 1;
    },
    listMemories(projectId: string): RoomMemory[] {
      return db.prepare('SELECT * FROM room_memories WHERE room_id = ? ORDER BY created_at, id').all(projectId)
        .map((r) => ({ id: r.id as string, text: r.text as string, createdAt: r.created_at as string, updatedAt: r.updated_at as string }));
    },
    createMemory(projectId: string, text: string): RoomMemory {
      const now = new Date().toISOString();
      const id = randomUUID();
      db.prepare('INSERT INTO room_memories (id, room_id, text, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(id, projectId, text, now, now);
      return { id, text, createdAt: now, updatedAt: now };
    },
    updateMemory(projectId: string, id: string, text: string) {
      return db.prepare('UPDATE room_memories SET text = ?, updated_at = ? WHERE id = ? AND room_id = ?').run(text, new Date().toISOString(), id, projectId).changes === 1;
    },
    deleteMemory(projectId: string, id: string) {
      return db.prepare('DELETE FROM room_memories WHERE id = ? AND room_id = ?').run(id, projectId).changes === 1;
    },
    getState<T>(key: string): T | null {
      const row = selectSetting.get(key);
      return row ? (JSON.parse(row.value as string) as T) : null;
    },
    deleteState(key: string) {
      db.prepare('DELETE FROM settings WHERE key = ?').run(key);
    },
    setState(key: string, value: unknown) {
      upsertSetting.run(key, JSON.stringify(value));
    },
    /** 应用级默认值整份存一行 JSON；没存过时返回 null */
    getSettings(): StoredSettings | null {
      const row = selectDefaults.get();
      if (!row) return null;
      const { globalInstructions, ...stored } = JSON.parse(row.value as string) as StoredSettings & { globalInstructions?: string };
      if (!stored.sessionInstructions?.trim() && globalInstructions) stored.sessionInstructions = globalInstructions;
      return stored;
    },
    getTtsKey(): string {
      return (selectSetting.get('tts_minimax_api_key')?.value as string | undefined) ?? '';
    },
    setTtsKey(value: string) {
      upsertSetting.run('tts_minimax_api_key', value);
    },
    getTtsText(ref: TtsReference): string | undefined {
      const row = ref.source === 'session'
        ? db.prepare("SELECT json_extract(payload,'$.text') AS text FROM events WHERE session_id=? AND seq=? AND type='message.completed'").get(ref.sessionId, ref.eventSeq)
        : db.prepare("SELECT json_extract(payload,'$.text') AS text FROM room_entries WHERE room_id=? AND topic_id=? AND seq=? AND kind='assistant'").get(ref.roomId, ref.topicId, ref.entrySeq);
      return row?.text as string | undefined;
    },
    getDeepseekApiKey(): string {
      return (selectSetting.get('deepseek_api_key')?.value as string | undefined) ?? '';
    },
    setDeepseekApiKey(apiKey: string) {
      upsertSetting.run('deepseek_api_key', apiKey);
    },
    setSettings(settings: StoredSettings) {
      upsertSetting.run('defaults', JSON.stringify(settings));
    },
    listSecrets(): Secret[] {
      return db.prepare(`SELECT id, workspace_id, name, username, description, updated_at FROM secrets ORDER BY name, workspace_id`).all().map(rowToSecret);
    },
    getSecretValue(id: string): string | undefined {
      return db.prepare(`SELECT value FROM secrets WHERE id = ?`).get(id)?.value as string | undefined;
    },
    /** 同一作用域同名即覆盖，id 不变 */
    saveSecret(workspaceId: string | null, name: string, username: string | null, description: string, value: string): Secret {
      const row = db.prepare(`INSERT INTO secrets (id, workspace_id, name, username, value, description, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (workspace_id, name) DO UPDATE SET username = excluded.username, value = excluded.value, description = excluded.description, updated_at = excluded.updated_at
        RETURNING id, workspace_id, name, username, description, updated_at`).get(randomUUID(), workspaceId ?? '', name, username, value, description, new Date().toISOString())!;
      return rowToSecret(row);
    },
    /** 改到的作用域已有同名时返回 'conflict' */
    updateSecret(id: string, workspaceId: string | null, username: string | null, description: string, value: string | undefined): Secret | undefined | 'conflict' {
      try {
        const row = db.prepare(`UPDATE secrets SET workspace_id = ?, username = ?, description = ?, value = COALESCE(?, value), updated_at = ? WHERE id = ?
          RETURNING id, workspace_id, name, username, description, updated_at`).get(workspaceId ?? '', username, description, value ?? null, new Date().toISOString(), id);
        return row && rowToSecret(row);
      } catch (err) {
        if ((err as { errcode?: number }).errcode === 2067) return 'conflict'; // SQLITE_CONSTRAINT_UNIQUE
        throw err;
      }
    },
    deleteSecret(id: string): boolean {
      return db.prepare(`DELETE FROM secrets WHERE id = ?`).run(id).changes === 1;
    },
    close() {
      db.close();
    },
  };
}

const rowToSecret = (r: Record<string, unknown>): Secret => ({
  id: r.id as string,
  workspaceId: (r.workspace_id as string) || null,
  name: r.name as string,
  username: (r.username as string | null) ?? null,
  description: r.description as string,
  updatedAt: r.updated_at as string,
});
