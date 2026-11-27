import { type RoomSummary, type Attachment } from '@mindeck/shared'
import { useQuery } from '@tanstack/react-query'
import { useSyncExternalStore } from 'react'

export const roomDraftKey = (topicId: string) => 'room-topic:' + topicId

export const readDraft = (sessionId: string) => localStorage.getItem(`draft:${sessionId}`) ?? ''

export function saveDraft(sessionId: string, text: string) {
  if (text) localStorage.setItem(`draft:${sessionId}`, text)
  else localStorage.removeItem(`draft:${sessionId}`)
  // storage 事件只发给其它标签页，当前页面的列表需要单独通知。
  window.dispatchEvent(new Event('mindeck:draft-changed'))
}

export function saveDraftAttachments(key: string, attachments: Attachment[]) {
  if (attachments.length) localStorage.setItem(key, JSON.stringify(attachments))
  else localStorage.removeItem(key)
  window.dispatchEvent(new Event('mindeck:draft-changed'))
}

export function useRoomDraft(roomId: string) {
  const { data: rooms } = useQuery<RoomSummary[]>({ queryKey: ['rooms'], enabled: false })
  const topics = rooms?.find(room => room.roomId === roomId)?.topics
  return useSyncExternalStore(subscribe, () => {
    for (const topic of topics ?? []) {
      const key = roomDraftKey(topic.id)
      const text = readDraft(key).trim()
      if (text) return text.replace(/\s+/g, ' ').slice(0, 120)
      const files: Attachment[] = JSON.parse(readDraft(key + ':attachments') || '[]')
      if (files.length) return files.length > 1 ? `${files.length} attachments` : files[0]!.name
    }
    return ''
  })
}

/** 从消息里把一段文字放进某会话的输入框（Codex 后续建议），由 Composer 接收 */
export function fillComposer(sessionId: string, text: string) {
  window.dispatchEvent(new CustomEvent('mindeck:fill-composer', { detail: { sessionId, text } }))
}

function subscribe(callback: () => void) {
  const onStorage = (event: StorageEvent) => {
    if (event.storageArea === localStorage && (event.key === null || event.key.startsWith('draft:'))) callback()
  }
  window.addEventListener('storage', onStorage)
  window.addEventListener('mindeck:draft-changed', callback)
  return () => {
    window.removeEventListener('storage', onStorage)
    window.removeEventListener('mindeck:draft-changed', callback)
  }
}

export function useDraftSessions(sessions: { id: string }[]): Set<string> {
  const snapshot = useSyncExternalStore(subscribe, () => JSON.stringify(sessions.filter((s) => readDraft(s.id).trim()).map((s) => s.id)))
  return new Set<string>(JSON.parse(snapshot))
}
