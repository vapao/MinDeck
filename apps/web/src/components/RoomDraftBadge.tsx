import { useRoomDraft } from '../session/drafts'
import styles from './SessionList.module.css'

export function RoomDraftBadge({ roomId }: { roomId: string }) {
  return useRoomDraft(roomId) ? <span className={styles.draft} title="Unsent draft">Draft</span> : null
}
