import { useQuery } from '@tanstack/react-query'
import type { RoomState } from '@mindeck/shared'
import { api } from '../api'
import { RoomTaskCard } from './RoomTaskCard'
import panel from './ChangesPanel.module.css'
import styles from '../pages/RoomPage.module.css'

export function RoomTasksPanel({ room, draftKey }: { room: RoomState; draftKey: string }) {
  const tasks = useQuery({ queryKey: ['roomTasks', room.roomId], queryFn: () => api.roomTasks(room.roomId) })
  return <section className={panel.body} aria-label="Room tasks">
    {tasks.error ? <div className={panel.empty}>{tasks.error.message}</div> : !tasks.data ? <div className={panel.empty}>Loading tasks…</div> :
      !tasks.data.length ? <div className={panel.empty}>No tasks dispatched yet</div> :
      <div className={styles.taskList}>{tasks.data.map(({ start, end, sessionAvailable }) =>
        <RoomTaskCard key={start.seq} sidebar draftKey={draftKey} start={start} end={end} sessionAvailable={sessionAvailable}
          worker={room.tasks.find((s) => s.id === start.sessionId)} pending={room.pendingRequests.some((r) => r.sessionId === start.sessionId)} />
      )}</div>}
  </section>
}
