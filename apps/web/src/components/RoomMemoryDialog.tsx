import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Pencil, Trash2 } from 'lucide-react'
import type { RoomMemory } from '@mindeck/shared'
import { api } from '../api'
import { ContentDialog, dialog } from './Dialog'
import manage from '../pages/Manage.module.css'
import styles from './RoomMemoryDialog.module.css'

export function RoomMemoryDialog({ roomId, onClose }: { roomId: string; onClose: () => void }) {
  const client = useQueryClient()
  const memories = useQuery({ queryKey: ['roomMemories', roomId], queryFn: () => api.roomMemories(roomId), refetchInterval: 5000 })
  const [text, setText] = useState('')
  const refresh = () => client.invalidateQueries({ queryKey: ['roomMemories', roomId] })
  const add = useMutation({
    mutationFn: () => api.createMemory(roomId, text.trim()),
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
  return <ContentDialog title="Project memory" onClose={onClose}>
    <div className={styles.body}>
      {memories.isPending && <p>Loading memories…</p>}
      {memories.data?.length === 0 && <p>No project memories yet.</p>}
      {memories.data?.map((m) => <div key={m.id} className={styles.row}>
        <span>{m.text}</span>
        <button type="button" className={manage.rowButton} aria-label="Edit memory" title="Edit memory" disabled={edit.isPending} onClick={() => void editMemory(m)}><Pencil size={14} /></button>
        <button type="button" className={manage.rowButton} data-danger aria-label="Delete memory" title="Delete memory" disabled={remove.isPending} onClick={() => void deleteMemory(m)}><Trash2 size={14} /></button>
      </div>)}
      <form className={styles.form} onSubmit={(e) => { e.preventDefault(); if (text.trim() && !add.isPending) add.mutate() }}>
        <input className={manage.input} aria-label="New memory" placeholder="Add a memory…" value={text} disabled={add.isPending} onChange={(e) => setText(e.target.value)} />
        <button type="submit" className={manage.primary} disabled={!text.trim() || add.isPending}>Add</button>
      </form>
      {error && <p role="alert" className={manage.error}>{error.message}</p>}
    </div>
  </ContentDialog>
}
