import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Pencil, Trash2 } from 'lucide-react'
import { globalRoomId, type MemoryScope, type RoomMemory } from '@mindeck/shared'
import { api } from '../api'
import { ContentDialog, dialog } from './Dialog'
import manage from '../pages/Manage.module.css'
import styles from './RoomMemoryDialog.module.css'

export function RoomMemoryDialog({ roomId, onClose }: { roomId: string; onClose: () => void }) {
  const client = useQueryClient()
  const memories = useQuery({ queryKey: ['roomMemories', roomId], queryFn: () => api.roomMemories(roomId), refetchInterval: 5000 })
  const project = roomId !== globalRoomId
  const [scope, setScope] = useState<MemoryScope>(project ? 'project' : 'global')
  const [text, setText] = useState('')
  const refresh = () => client.invalidateQueries({ queryKey: ['roomMemories'] })
  const add = useMutation({
    mutationFn: () => api.createMemory(roomId, text.trim(), scope),
    onSuccess: () => { setText(''); return refresh() },
  })
  const edit = useMutation({ mutationFn: ({ id, text }: { id: string; text: string }) => api.updateMemory(roomId, id, text), onSuccess: refresh })
  const remove = useMutation({ mutationFn: (id: string) => api.deleteMemory(roomId, id), onSuccess: refresh })
  async function editMemory(memory: RoomMemory) {
    const value = await dialog.prompt({ title: 'Edit memory', initial: memory.text, ok: 'Save' })
    if (value?.trim() && value.trim() !== memory.text) edit.mutate({ id: memory.id, text: value.trim() })
  }
  async function deleteMemory(memory: RoomMemory) {
    if (await dialog.confirm({ title: 'Delete memory?', message: memory.text, ok: 'Delete', danger: true })) remove.mutate(memory.id)
  }
  const error = memories.error ?? add.error ?? edit.error ?? remove.error
  const groups: MemoryScope[] = project ? ['project', 'global'] : ['global']
  return <ContentDialog title="Room memory" onClose={onClose}>
    <div className={styles.body}>
      {memories.isPending && <p>Loading memories…</p>}
      {memories.data && groups.map((group) => {
        const rows = memories.data.filter((m) => m.scope === group)
        return <section key={group} aria-label={group === 'project' ? 'Project memories' : 'Global memories'}>
          <h3>{group === 'project' ? 'Project' : 'Global'}</h3>
          {rows.length === 0 && <p>No memories yet.</p>}
          {rows.map((m) => <div key={m.id} className={styles.row}>
            <span>{m.text}</span>
            <button type="button" className={manage.rowButton} aria-label="Edit memory" title="Edit memory" disabled={edit.isPending} onClick={() => void editMemory(m)}><Pencil size={14} /></button>
            <button type="button" className={manage.rowButton} data-danger aria-label="Delete memory" title="Delete memory" disabled={remove.isPending} onClick={() => void deleteMemory(m)}><Trash2 size={14} /></button>
          </div>)}
        </section>
      })}
      <form className={styles.form} onSubmit={(e) => { e.preventDefault(); if (text.trim() && !add.isPending) add.mutate() }}>
        <input className={manage.input} aria-label="New memory" placeholder="Add a memory…" value={text} disabled={add.isPending} onChange={(e) => setText(e.target.value)} />
        <div className={styles.actions}>
          {project && <div role="group" aria-label="New memory scope">{groups.map((group) => <button type="button" className={styles.scope} key={group} aria-pressed={scope === group} onClick={() => setScope(group)}>{group === 'project' ? 'Project' : 'Global'}</button>)}</div>}
          <button type="submit" className={manage.primary} disabled={!text.trim() || add.isPending}>Add</button>
        </div>
      </form>
      {error && <p role="alert" className={manage.error}>{error.message}</p>}
    </div>
  </ContentDialog>
}
