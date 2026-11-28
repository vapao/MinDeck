import { useState, type KeyboardEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Pencil, Trash2 } from 'lucide-react'
import type { RoomMemory } from '@mindeck/shared'
import { api } from '../api'
import { ContentDialog, dialog } from './Dialog'
import manage from '../pages/Manage.module.css'
import styles from './RoomMemoryDialog.module.css'

function submitShortcut(e: KeyboardEvent<HTMLTextAreaElement>) {
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) {
    e.preventDefault()
    e.currentTarget.form?.requestSubmit()
  }
}

function focusEnd(input: HTMLTextAreaElement | null) {
  if (!input) return
  input.focus()
  input.setSelectionRange(input.value.length, input.value.length)
}

const confirmDiscard = () => dialog.confirm({ title: 'Discard unsaved changes?', ok: 'Discard', danger: true })

export function RoomMemoryDialog({ roomId, onClose }: { roomId: string; onClose: () => void }) {
  const client = useQueryClient()
  const memories = useQuery({ queryKey: ['roomMemories', roomId], queryFn: () => api.roomMemories(roomId), refetchInterval: 5000 })
  const [text, setText] = useState('')
  const [editing, setEditing] = useState<RoomMemory | null>(null)
  const [draft, setDraft] = useState('')
  const refresh = () => client.invalidateQueries({ queryKey: ['roomMemories', roomId] })
  const add = useMutation({
    mutationFn: () => api.createMemory(roomId, text.trim()),
    onSuccess: () => { setText(''); return refresh() },
  })
  const edit = useMutation({
    mutationFn: ({ id, text }: { id: string; text: string }) => api.updateMemory(roomId, id, text),
    onSuccess: async () => { await refresh(); setEditing(null) },
  })
  const remove = useMutation({ mutationFn: (id: string) => api.deleteMemory(roomId, id), onSuccess: refresh })
  const dirty = editing !== null && draft !== editing.text
  async function cancelEdit() {
    if (!edit.isPending && (!dirty || await confirmDiscard())) setEditing(null)
  }
  async function close() {
    if (add.isPending || edit.isPending) return
    if ((!text.trim() && !dirty) || await confirmDiscard()) onClose()
  }
  function interceptDismiss() {
    if (editing) void cancelEdit()
    else void close()
    return true
  }
  async function deleteMemory(memory: RoomMemory) {
    if (await dialog.confirm({ title: 'Delete memory?', message: memory.text, ok: 'Delete', danger: true })) remove.mutate(memory.id)
  }
  const rows = memories.data ?? []
  // 其他成员可能在轮询间删除此行，保留编辑器直到用户处理草稿。
  const visible = editing && !rows.some(m => m.id === editing.id) ? [...rows, editing] : rows
  const listError = memories.error ?? remove.error
  return <ContentDialog formSheet title="Project memory" className={styles.panel} onClose={close} interceptDismiss={interceptDismiss}>
    <div className={styles.body}>
      <div className={styles.list}>
        {memories.isPending && <p>Loading memories…</p>}
        {memories.isSuccess && !visible.length && <p>No project memories yet.</p>}
        {visible.map(m => editing?.id === m.id
          ? <form key={m.id} className={styles.editor} onSubmit={e => {
              e.preventDefault()
              if (draft.trim() && !edit.isPending) edit.mutate({ id: m.id, text: draft.trim() })
            }}>
              <textarea ref={focusEnd} className={manage.input} rows={4} aria-label="Edit memory" value={draft} disabled={edit.isPending}
                onChange={e => setDraft(e.target.value)} onKeyDown={submitShortcut} />
              {edit.error && <p role="alert">Could not save memory. {edit.error.message}</p>}
              <div className={styles.actions}>
                <button type="button" className={manage.secondary} disabled={edit.isPending} onClick={cancelEdit}>Cancel</button>
                <button className={manage.primary} disabled={!draft.trim() || edit.isPending}>Save</button>
              </div>
            </form>
          : <div key={m.id} className={styles.row}>
              <span>{m.text}</span>
              <button type="button" className={manage.compactRowButton} aria-label="Edit memory" title="Edit memory" disabled={!!editing} onClick={() => {
                edit.reset(); setEditing(m); setDraft(m.text)
              }}><Pencil size={14} /></button>
              <button type="button" className={manage.compactRowButton} data-danger aria-label="Delete memory" title="Delete memory" disabled={remove.isPending} onClick={() => void deleteMemory(m)}><Trash2 size={14} /></button>
            </div>)}
        {listError && <p role="alert">{listError.message}</p>}
      </div>
      <form data-editing={!!editing || undefined} className={styles.form} onSubmit={e => { e.preventDefault(); if (text.trim() && !add.isPending) add.mutate() }}>
        <textarea className={manage.input} rows={2} aria-label="New memory" placeholder="Add a memory…" value={text} disabled={add.isPending}
          onChange={e => setText(e.target.value)} onKeyDown={submitShortcut} />
        {add.error && <p role="alert">Could not add memory. {add.error.message}</p>}
        <button className={manage.primary} disabled={!text.trim() || add.isPending}>Add</button>
      </form>
    </div>
  </ContentDialog>
}
