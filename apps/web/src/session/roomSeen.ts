import { useEffect, useSyncExternalStore } from 'react'
import type { RoomSummary } from '@mindeck/shared'

const key = (id: string) => 'mindeck.roomSeen:' + id
const change = 'mindeck:room-seen'

export function markRoomSeen(id: string, seq: number) {
  const previous = localStorage.getItem(key(id))
  if (previous !== null && Number(previous) >= seq) return
  localStorage.setItem(key(id), String(seq))
  window.dispatchEvent(new Event(change))
}

function subscribe(listener: () => void) {
  window.addEventListener(change, listener)
  window.addEventListener('storage', listener)
  return () => {
    window.removeEventListener(change, listener)
    window.removeEventListener('storage', listener)
  }
}

export function useRoomSeen(id: string) {
  return useSyncExternalStore(subscribe, () => localStorage.getItem(key(id)))
}

export function useMarkRoomsSeen(rooms: RoomSummary[] | undefined, active?: string) {
  useEffect(() => {
    if (!rooms) return
    const mark = () => {
      for (const room of rooms) {
        if (localStorage.getItem(key(room.roomId)) === null ||
            (room.roomId === active && document.visibilityState === 'visible')) {
          markRoomSeen(room.roomId, room.lastNonUserSeq)
        }
      }
    }
    mark()
    document.addEventListener('visibilitychange', mark)
    return () => document.removeEventListener('visibilitychange', mark)
  }, [rooms, active])
}
