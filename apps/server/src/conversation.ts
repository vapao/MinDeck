import type { AgentEvent, Attachment } from '@mindeck/shared';

// 只给调用方看对话本身：状态切换、额度、审批往返这些 UI 事件不占它的上下文
export function toEntry(e: AgentEvent, attachmentPath: (attachment: Attachment) => string): ({ seq: number } & Record<string, unknown>)[] {
  switch (e.type) {
    case 'message.user': {
      const { text, source, workflow, attachments } = e.payload;
      return [{
        seq: e.seq, role: 'user', text,
        ...(source && { source }),
        ...(workflow && { workflow }),
        ...(attachments?.length && { attachments: attachments.map((a) => ({ name: a.name, path: attachmentPath(a) })) }),
      }];
    }
    case 'message.completed': return [{ seq: e.seq, role: 'assistant', text: e.payload.text }];
    case 'turn.completed': return e.payload.reason === 'interrupted' ? [{ seq: e.seq, turn: 'interrupted' }] : [];
    case 'turn.failed':
    case 'error': return [{ seq: e.seq, error: e.payload.message }];
    case 'workflow.started':
    case 'workflow.completed': return [];
    default: return [];
  }
}
