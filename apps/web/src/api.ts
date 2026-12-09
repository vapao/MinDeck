import type { SessionHistoryPage, PatchSettingsBody, TtsRequest, TtsResponse, LocalSkillCandidate, SkillDetail, SkillImportResult, SkillInput } from '@mindeck/shared'
import type { ProjectFilesResponse, CreateServiceBody, ListServicesResponse, Service, ServiceLogResponse, UpdateServiceBody, CreateSessionBody, CreateSessionResponse, CreateWorkspaceBody, DeleteSessionResponse, DiffResponse, EntriesResponse, ForkSessionBody, ForkSessionResponse, InterruptResponse, ListChangesResponse, ListDirsResponse, ListSessionsResponse, ListWorkspacesResponse, ResolvePendingBody, ResolvePendingResponse, SendMessageBody, SendMessageResponse, SettingsResponse, SkillsResponse, UpdateSessionBody, UpdateSessionResponse, UpdateSettingsBody, UpdateWorkspaceBody, UploadAttachmentResponse, UsageResponse, Workspace } from '@mindeck/shared'
import type { CreateTodoBody, InboxResponse, ListTodosResponse, Todo, UpdateTodoBody, ListSchedulesResponse, ListWakeupsResponse, RunScheduleResponse, Schedule, ScheduleConfig, UpdateStatusResponse } from '@mindeck/shared'
import type { ClosedRoomTopic, ForkTopicBody, ForkTopicResponse, RoomReviewBody, RoomReviewStatus, RoomConfig, UpdateRoomConfigBody, RoomPage, RoomMessageBody, RoomMessageResponse, RoomProvider, RoomResponse, RoomSummary } from '@mindeck/shared'
import type { RoomMemory } from '@mindeck/shared'
import type { ListTerminalsResponse } from '@mindeck/shared'
import type { StartReviewBody, StartReviewResponse } from '@mindeck/shared'
import type { SaveSecretBody, Secret, SecretValueResponse, UpdateSecretBody } from '@mindeck/shared'
import type { CreateProjectEntryBody, DeleteProjectEntryBody, DiscardChangeBody, SaveProjectFileBody } from '@mindeck/shared'

type ReadOptions = { signal?: AbortSignal; timeoutMs?: number }

let redirectingToLogin = false

export const retryUnlessUnauthorized = (limit: number) => (count: number, error: Error) =>
  count < limit && !('status' in error && error.status === 401)

function redirectToLogin(header: string | null) {
  if (redirectingToLogin || !header) return
  let loginUrl: URL
  try {
    loginUrl = new URL(header)
  } catch {
    return
  }
  if (loginUrl.protocol !== 'https:' && loginUrl.protocol !== 'http:') return
  loginUrl.searchParams.set('redirect_uri', window.location.href)
  redirectingToLogin = true
  window.location.replace(loginUrl.href)
}

export const readRetry = {
  retry: (count: number, error: Error) => count < 2 && !('status' in error && Number(error.status) < 500),
  retryDelay: (count: number) => count === 0 ? 500 : 1500,
}

async function request<T>(path: string, { timeoutMs = 8000, ...init }: RequestInit & { timeoutMs?: number } = {}): Promise<T> {
  // 只有 JSON body 才声明 content-type：FormData 由浏览器自己设 multipart boundary；无 body 的 DELETE 带上会被 Fastify 按空 JSON 拒绝
  const headers = typeof init.body === 'string' ? { 'content-type': 'application/json', ...init.headers } : init.headers
  const controller = (init.method ?? 'GET').toUpperCase() === 'GET' ? new AbortController() : undefined
  const abort = () => controller?.abort(init.signal?.reason)
  let timer: ReturnType<typeof setTimeout> | undefined
  if (controller) {
    if (init.signal?.aborted) abort()
    else init.signal?.addEventListener('abort', abort, { once: true })
    timer = setTimeout(() => controller.abort(new DOMException('Request timed out', 'TimeoutError')), timeoutMs)
  }
  try {
    const res = await fetch(path, { ...init, headers, signal: controller?.signal ?? init.signal })
    if (res.status === 401) redirectToLogin(res.headers.get('X-Auth-Login-Url'))
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { message?: string } | null
      throw Object.assign(new Error(body?.message ?? `${res.status} ${res.statusText}`), { status: res.status })
    }
    return await res.json() as T
  } finally {
    clearTimeout(timer)
    if (controller) init.signal?.removeEventListener('abort', abort)
  }
}

export type OutputFile = { path: string; name: string; size: number; mime: string; kind: string; content: string | null; truncated: boolean; editable?: boolean }
export type FileTarget = { sessionId: string } | { workspaceId: string }
export const fileTargetUrl = (target: FileTarget) => 'sessionId' in target
  ? '/api/sessions/' + encodeURIComponent(target.sessionId)
  : '/api/workspaces/' + encodeURIComponent(target.workspaceId)
const roomUrl = (roomId: string) => '/api/rooms/' + encodeURIComponent(roomId)
const topicUrl = (id: string, topicId: string) => roomUrl(id) + '/topics/' + encodeURIComponent(topicId)

export const api = {
  sessionHistory: (id: string, beforeSeq: number) => request<SessionHistoryPage>(`/api/sessions/${encodeURIComponent(id)}/history?beforeSeq=${beforeSeq}`),
  listRooms: ({ signal, timeoutMs }: ReadOptions = {}) => request<RoomSummary[]>('/api/rooms', { signal, timeoutMs }),
  addTopic: (id: string) => request<{ id: string }>(roomUrl(id) + '/topics', { method: 'POST' }),
  forkTopic: (id: string, topicId: string, body: ForkTopicBody) => request<ForkTopicResponse>(topicUrl(id, topicId) + '/fork', { method: 'POST', body: JSON.stringify(body) }),
  closeTopic: (id: string, topicId: string) => request<{ id: string }>(topicUrl(id, topicId), { method: 'DELETE' }),
  getClosedTopics: (roomId: string, options?: ReadOptions) => request<ClosedRoomTopic[]>(roomUrl(roomId) + '/topics/closed', options),
  restoreTopic: (roomId: string, topicId: string) => request<{ id: string }>(topicUrl(roomId, topicId) + '/restore', { method: 'POST' }),
  readTopic: (id: string, topicId: string, seq: number) => request(topicUrl(id, topicId) + '/read', { method: 'POST', body: JSON.stringify({ seq }) }),
  resetRoom: (id: string, topicId: string) => request<{ id: string }>(topicUrl(id, topicId) + '/reset', { method: 'POST' }),
  room: (id: string, topicId: string, options?: ReadOptions) => request<RoomResponse>(topicUrl(id, topicId), options),
  roomMemories: (roomId: string) => request<RoomMemory[]>(roomUrl(roomId) + '/memories'),
  createMemory: (roomId: string, text: string) => request<RoomMemory>(roomUrl(roomId) + '/memories', { method: 'POST', body: JSON.stringify({ text }) }),
  updateMemory: (roomId: string, id: string, text: string) => request<{ ok: true }>(roomUrl(roomId) + '/memories/' + encodeURIComponent(id), { method: 'PATCH', body: JSON.stringify({ text }) }),
  deleteMemory: (roomId: string, id: string) => request<{ ok: true }>(roomUrl(roomId) + '/memories/' + encodeURIComponent(id), { method: 'DELETE' }),
  roomEntries: (roomId: string, topicId: string, before: number) => request<RoomPage>(`${topicUrl(roomId, topicId)}/entries?beforeSeq=${before}`),
  configureRoom: (roomId: string, topicId: string, body: UpdateRoomConfigBody) => request<RoomConfig>(topicUrl(roomId, topicId) + '/config', { method: 'PATCH', body: JSON.stringify(body) }),
  roomReviewStatus: (roomId: string, topicId: string) => request<RoomReviewStatus>(topicUrl(roomId, topicId) + '/reviews/status'),
  startRoomReview: (roomId: string, topicId: string, body: RoomReviewBody) => request(topicUrl(roomId, topicId) + '/reviews', { method: 'POST', body: JSON.stringify(body) }),
  roomMessage: (roomId: string, topicId: string, body: RoomMessageBody) => request<RoomMessageResponse>(topicUrl(roomId, topicId) + '/messages', { method: 'POST', body: JSON.stringify(body) }),
  interruptRoom: (roomId: string, topicId: string, provider?: RoomProvider) => request<InterruptResponse>(topicUrl(roomId, topicId) + '/interrupt', { method: 'POST', body: JSON.stringify({ provider }) }),
  uploadRoomAttachment: (file: File) => {
    const form = new FormData()
    form.append('file', file)
    return request<UploadAttachmentResponse>('/api/room/attachments', { method: 'POST', body: form })
  },
  updateStatus: ({ signal, timeoutMs }: ReadOptions = {}) => request<UpdateStatusResponse>('/api/update-status', { signal, timeoutMs }),
  outputFile: (target: FileTarget, path: string) => request<OutputFile>(`${fileTargetUrl(target)}/output?path=${encodeURIComponent(path)}`),
  outputUrl: (target: FileTarget, path: string, download = false) => `${fileTargetUrl(target)}/output/content?path=${encodeURIComponent(path)}${download ? '&download=1' : ''}`,
  previewUrl: (target: FileTarget, path: string) => `${fileTargetUrl(target)}/preview${path.split('/').map(encodeURIComponent).join('/')}`,
  listWorkspaces: ({ signal, timeoutMs }: ReadOptions = {}) => request<ListWorkspacesResponse>('/api/workspaces', { signal, timeoutMs }),
  listTerminals: ({ signal }: ReadOptions = {}) => request<ListTerminalsResponse>('/api/terminals', { signal }),
  createWorkspace: (body: CreateWorkspaceBody) => request<Workspace>('/api/workspaces', { method: 'POST', body: JSON.stringify(body) }),
  updateWorkspace: (id: string, body: UpdateWorkspaceBody) => request<Workspace>(`/api/workspaces/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  deleteWorkspace: (id: string) => request<{ ok: true }>(`/api/workspaces/${id}`, { method: 'DELETE' }),
  listServices: () => request<ListServicesResponse>('/api/services'),
  createService: (body: CreateServiceBody) => request<Service>('/api/services', { method: 'POST', body: JSON.stringify(body) }),
  updateService: (id: string, body: UpdateServiceBody) => request<Service>(`/api/services/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  deleteService: (id: string) => request<{ ok: true }>(`/api/services/${id}`, { method: 'DELETE' }),
  serviceAction: (id: string, action: 'start' | 'stop' | 'restart') => request<{ ok: true }>(`/api/services/${id}/${action}`, { method: 'POST' }),
  serviceLog: (id: string, cursor: string) => request<ServiceLogResponse>(`/api/services/${id}/log?cursor=${encodeURIComponent(cursor)}`),
  listSchedules: ({ signal, timeoutMs }: ReadOptions = {}) => request<ListSchedulesResponse>('/api/schedules', { signal, timeoutMs }),
  createSchedule: (body: ScheduleConfig) => request<Schedule>('/api/schedules', { method: 'POST', body: JSON.stringify(body) }),
  updateSchedule: (id: string, body: ScheduleConfig) => request<Schedule>(`/api/schedules/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  deleteSchedule: (id: string) => request<{ ok: true }>(`/api/schedules/${id}`, { method: 'DELETE' }),
  runSchedule: (id: string) => request<RunScheduleResponse>(`/api/schedules/${id}/run`, { method: 'POST' }),
  listDirs: (path?: string) => request<ListDirsResponse>(`/api/fs/dirs${path ? `?path=${encodeURIComponent(path)}` : ''}`),
  getSettings: ({ signal, timeoutMs }: ReadOptions = {}) => request<SettingsResponse>('/api/settings', { signal, timeoutMs }),
  patchSettings: (body: PatchSettingsBody) => request<SettingsResponse>('/api/settings', { method: 'PATCH', body: JSON.stringify(body) }),
  updateSettings: (body: UpdateSettingsBody) => request<SettingsResponse>('/api/settings', { method: 'PUT', body: JSON.stringify(body) }),
  synthesize: (body: TtsRequest) => request<TtsResponse>('/api/tts', { method: 'POST', body: JSON.stringify(body) }),
  revealTtsKey: () => request<{ apiKey: string }>('/api/settings/tts/reveal-key', { method: 'POST', cache: 'no-store' }),
  testDeepseek: () => request<{ baseUrl: string; model: string }>('/api/settings/deepseek/test', { method: 'POST' }),
  revealDeepseekKey: () => request<{ apiKey: string }>('/api/settings/deepseek/reveal-key', { method: 'POST', cache: 'no-store' }),
  // keepalive：离开前台时页面可能马上被冻结或关掉，请求仍要发出去
  listSecrets: () => request<Secret[]>('/api/secrets'),
  getSecretValue: (id: string) => request<SecretValueResponse>(`/api/secrets/${id}/value`, { cache: 'no-store' }),
  saveSecret: (body: SaveSecretBody) => request<Secret>('/api/secrets', { method: 'POST', body: JSON.stringify(body) }),
  updateSecret: (id: string, body: UpdateSecretBody) => request<Secret>(`/api/secrets/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  deleteSecret: (id: string) => request<{ ok: true }>(`/api/secrets/${id}`, { method: 'DELETE' }),
  getUsage: ({ signal, timeoutMs }: ReadOptions = {}) => request<UsageResponse>('/api/usage', { signal, timeoutMs }),
  listSessions: ({ signal, timeoutMs }: ReadOptions = {}) => request<ListSessionsResponse>('/api/sessions', { signal, timeoutMs }),
  listEntries: (target: FileTarget, q: string, signal: AbortSignal) => request<EntriesResponse>(`${fileTargetUrl(target)}/entries?q=${encodeURIComponent(q)}`, { signal }),
  skills: ({ signal, timeoutMs }: ReadOptions = {}) => request<SkillsResponse>('/api/skills', { signal, timeoutMs }),
  skill: (name: string) => request<SkillDetail>('/api/skills/' + encodeURIComponent(name)),
  saveSkill: (input: SkillInput, existing?: string) => request<SkillDetail>(existing ? '/api/skills/' + encodeURIComponent(existing) : '/api/skills', {
    method: existing ? 'PUT' : 'POST', body: JSON.stringify(input),
  }),
  deleteSkill: (name: string) => request('/api/skills/' + encodeURIComponent(name), { method: 'DELETE' }),
  localSkills: () => request<LocalSkillCandidate[]>('/api/skills/local-candidates'),
  importSkills: (sourcePaths: string[]) => request<SkillImportResult[]>('/api/skills/import', { method: 'POST', body: JSON.stringify({ sourcePaths }) }),
  listProjectFiles: (target: FileTarget, path: string, q: string, hidden: boolean) => request<ProjectFilesResponse>(`${fileTargetUrl(target)}/files?${new URLSearchParams({ path, q, hidden: String(hidden) })}`),
  uploadProjectFile: (target: FileTarget, path: string, file: File, overwrite = false) => {
    const body = new FormData()
    body.append('file', file, encodeURIComponent(path))
    return request<{ ok: true }>(`${fileTargetUrl(target)}/files/upload${overwrite ? '?overwrite=1' : ''}`, { method: 'PUT', body })
  },
  createProjectEntry: (target: FileTarget, body: CreateProjectEntryBody) => request<{ ok: true }>(`${fileTargetUrl(target)}/files`, { method: 'POST', body: JSON.stringify(body) }),
  deleteProjectEntry: (target: FileTarget, body: DeleteProjectEntryBody) => request<{ ok: true }>(`${fileTargetUrl(target)}/files`, { method: 'DELETE', body: JSON.stringify(body) }),
  saveProjectFile: (target: FileTarget, body: SaveProjectFileBody) => request<{ ok: true }>(`${fileTargetUrl(target)}/files/content`, { method: 'PUT', body: JSON.stringify(body) }),
  listChanges: (target: FileTarget) => request<ListChangesResponse>(`${fileTargetUrl(target)}/changes`),
  discardChange: (target: FileTarget, body: DiscardChangeBody) => request<{ ok: true }>(`${fileTargetUrl(target)}/changes/discard`, { method: 'POST', body: JSON.stringify(body) }),
  fileDiff: (target: FileTarget, path: string) => request<DiffResponse>(`${fileTargetUrl(target)}/diff?path=${encodeURIComponent(path)}`),
  updateSession: (sessionId: string, body: UpdateSessionBody) => request<UpdateSessionResponse>(`/api/sessions/${sessionId}`, { method: 'PATCH', body: JSON.stringify(body) }),
  forkSession: (sessionId: string, body: ForkSessionBody) => request<ForkSessionResponse>(`/api/sessions/${sessionId}/fork`, { method: 'POST', body: JSON.stringify(body) }),
  startReview: (sessionId: string, body: StartReviewBody) => request<StartReviewResponse>(`/api/sessions/${sessionId}/reviews`, { method: 'POST', body: JSON.stringify(body) }),
  deleteSession: (sessionId: string, descendants = false) => request<DeleteSessionResponse>(`/api/sessions/${sessionId}${descendants ? '?descendants=true' : ''}`, { method: 'DELETE' }),
  interrupt: (sessionId: string) => request<InterruptResponse>(`/api/sessions/${sessionId}/interrupt`, { method: 'POST' }),
  createSession: (body: CreateSessionBody) =>
    request<CreateSessionResponse>('/api/sessions', { method: 'POST', body: JSON.stringify(body) }),
  sendMessage: (sessionId: string, body: SendMessageBody) =>
    request<SendMessageResponse>(`/api/sessions/${sessionId}/messages`, { method: 'POST', body: JSON.stringify(body) }),
  resolvePending: (requestId: string, body: ResolvePendingBody) =>
    request<ResolvePendingResponse>(`/api/pending/${requestId}/resolve`, { method: 'POST', body: JSON.stringify(body) }),
  dismissPending: (requestId: string) => request<{ ok: true }>(`/api/pending/${requestId}/dismiss`, { method: 'POST' }),
  listWakeups: () => request<ListWakeupsResponse>('/api/wakeups'),
  cancelWakeup: (id: string) => request<{ ok: true }>(`/api/wakeups/${id}`, { method: 'DELETE' }),
  inbox: (done: boolean, options?: ReadOptions) => request<InboxResponse>(`/api/inbox${done ? '?done=true' : ''}`, options),
  listTodos: (done: boolean) => request<ListTodosResponse>(`/api/todos?done=${done}`),
  createTodo: (body: CreateTodoBody) => request<Todo>('/api/todos', { method: 'POST', body: JSON.stringify(body) }),
  updateTodo: (id: string, body: UpdateTodoBody) => request<Todo>(`/api/todos/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  deleteTodo: (id: string) => request<{ ok: true }>(`/api/todos/${id}`, { method: 'DELETE' }),
  markReportRead: (id: string) => request<{ ok: true }>(`/api/reports/${id}/read`, { method: 'POST' }),
  uploadAttachment: (sessionId: string, file: File) => {
    const form = new FormData()
    form.append('file', file)
    return request<UploadAttachmentResponse>(`/api/sessions/${sessionId}/attachments`, { method: 'POST', body: form })
  },
  attachmentPreview: (id: string) => request<OutputFile>(`/api/attachments/${id}/preview`),
  attachmentUrl: (id: string, download = false) => `/api/attachments/${id}${download ? '?download=1' : ''}`,
}
