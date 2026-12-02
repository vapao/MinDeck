import { globalRoomId, type RoomKind } from '@mindeck/shared';

export const serviceManagementTools = ['create_service', 'update_service', 'start_service', 'stop_service', 'restart_service'];
const advisorTools = ['search_room_history'];
const globalLeadTools = [...advisorTools, 'add_todo'];
const leadTools = [...advisorTools, 'get_skill', 'room_dispatch', 'list_workspaces', 'get_session', ...serviceManagementTools, 'interrupt', 'list_services', 'get_service_log', 'add_todo',
  'list_schedules', 'create_schedule', 'update_schedule', 'delete_schedule'];

const projectLeadTools = [...leadTools, 'read_doc', 'write_doc', 'edit_doc', 'remember', 'forget'];

// undefined 表示普通工具策略。受限角色的注册和 Provider 授权共用同一份名单。
export function roomMcpTools(kind?: RoomKind | null, roomId?: string | null): readonly string[] | undefined {
  if (kind === 'lead') return roomId && roomId !== globalRoomId ? projectLeadTools : globalLeadTools;
  if (kind === 'advisor') return advisorTools;
  if (kind === 'scout') return ['get_skill'];
}
