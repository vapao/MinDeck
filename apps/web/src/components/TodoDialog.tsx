import { useModal } from './useOverlay'
import { useState, useSyncExternalStore } from 'react'
import { X } from 'lucide-react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { Todo } from '@mindeck/shared'
import { api } from '../api'
import { useSessions } from '../session/useSessions'
import { Select } from './Select'
import { dialog } from './Dialog'
import modal from './Dialog.module.css'
import form from './NewSessionDialog.module.css'
import manage from '../pages/Manage.module.css'
import styles from './TodoDialog.module.css'

// 待办的新建 / 编辑是全局弹窗：Todos 页、Inbox 提醒都从这里开。<TodoHost /> 在根部挂一次
type Init = { todo?: Todo }
let request: (Init & { id: number }) | null = null
let seq = 0
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((l) => l())
export function openTodo(init: Init = {}) {
  request = { ...init, id: ++seq }
  emit()
}
const closeTodo = () => {
  request = null
  emit()
}

export function TodoHost() {
  const current = useSyncExternalStore(
    (l) => {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    () => request,
  )
  return current && <TodoDialog key={current.id} init={current} />
}

/** 本地日期 YYYY-MM-DD，offset 天后 */
export const localDay = (offset = 0) => {
  const d = new Date()
  d.setDate(d.getDate() + offset)
  return d.toLocaleDateString('sv')
}

function TodoDialog({ init }: { init: Init }) {
  const todo = init.todo
  const [title, setTitle] = useState(todo?.title ?? '')
  const [note, setNote] = useState(todo?.note ?? '')
  const [cwd, setCwd] = useState(todo?.cwd ?? null)
  const [remindOn, setRemindOn] = useState(todo?.remindOn ?? null)
  const dirty = title !== (todo?.title ?? '') || note !== (todo?.note ?? '') ||
    cwd !== (todo?.cwd ?? null) || remindOn !== (todo?.remindOn ?? null)
  async function dismiss() {
    if (!dirty || await dialog.confirm({ title: 'Discard unsaved changes?', ok: 'Discard', danger: true })) closeTodo()
  }
  const el = useModal(closeTodo, () => {
    if (!dirty) return false
    void dismiss()
    return true
  })
  const sessionId = todo?.sessionId ?? null
  const workspaces = useQuery({ queryKey: ['workspaces'], queryFn: api.listWorkspaces })
  const queryClient = useQueryClient()
  const done = () => {
    queryClient.invalidateQueries({ queryKey: ['todos'] })
    queryClient.invalidateQueries({ queryKey: ['inbox'] })
    closeTodo()
  }
  const save = useMutation({
    mutationFn: () => {
      const body = { title: title.trim(), note: note.trim(), cwd, remindOn }
      return todo ? api.updateTodo(todo.id, body) : api.createTodo({ ...body, sessionId })
    },
    onSuccess: done,
  })
  const remove = useMutation({ mutationFn: () => api.deleteTodo(todo!.id), onSuccess: done })
  const session = useSessions().data?.find((s) => s.id === sessionId)
  // 项目下拉的值是路径；待办上的项目已被移除时也照样显示出来
  const projects = [{ value: '', label: 'None' }, ...(workspaces.data ?? []).map((w) => ({ value: w.path, label: w.alias, hint: w.path }))]
  if (cwd && !projects.some((p) => p.value === cwd)) projects.push({ value: cwd, label: cwd.split('/').pop() ?? cwd, hint: cwd })
  const quick = [
    { label: 'Tomorrow', value: localDay(1) },
    { label: 'In 3 days', value: localDay(3) },
    { label: 'Next week', value: localDay(7) },
  ]

  return (
    <dialog data-form-sheet ref={el} className={`${modal.dialog} ${modal.editorWidth}`} onClick={(e) => e.target === el.current && dismiss()}>
      <div className={modal.box}>
        <div className={modal.head}>
          <div className={modal.title}>{todo ? 'Edit todo' : 'New todo'}</div>
          <button type="button" className={modal.close} onClick={dismiss} aria-label="Close">
            <X size={16} />
          </button>
        </div>
        <div data-sheet-body className={form.body}>
          <label className={form.field}>
            <span>Title</span>
            <input className={manage.input} value={title} autoFocus placeholder="What needs doing" onChange={(e) => setTitle(e.target.value)} />
          </label>
          <label className={form.field}>
            <span>Note</span>
            <textarea className={`${manage.input} ${styles.note}`} value={note} rows={4} placeholder="Context to pick it up again" onChange={(e) => setNote(e.target.value)} />
          </label>
          <div className={form.field}>
            <span>Project</span>
            <Select ariaLabel="Project" searchable value={cwd ?? ''} onChange={(v) => setCwd(v || null)} options={projects} />
          </div>
          <div className={form.field}>
            <span>Remind me on</span>
            <div className={styles.remind}>
              <input className={`${manage.input} ${styles.date}`} type="date" value={remindOn ?? ''} onChange={(e) => setRemindOn(e.target.value || null)} />
              {quick.map((q) => (
                <button key={q.label} type="button" className={styles.chip} data-on={remindOn === q.value || undefined} onClick={() => setRemindOn(q.value)}>{q.label}</button>
              ))}
              {remindOn && <button type="button" className={styles.chip} onClick={() => setRemindOn(null)}>No reminder</button>}
            </div>
            <div className={styles.hint}>It shows up in your Inbox from that day.</div>
          </div>
          {sessionId && <div className={styles.hint}>Linked to session: {session?.title ?? 'Session'}</div>}
          {(save.error ?? remove.error) && <div className={form.error}>{(save.error ?? remove.error)!.message}</div>}
        </div>
        <div className={modal.actions}>
          {todo && (
            <button
              type="button"
              className={`${modal.secondary} ${styles.delete}`}
              disabled={remove.isPending}
              onClick={async () => {
                if (await dialog.confirm({ title: 'Delete this todo?', ok: 'Delete', danger: true })) remove.mutate()
              }}
            >
              Delete
            </button>
          )}
          <button type="button" className={modal.secondary} onClick={dismiss}>
            Cancel
          </button>
          <button type="button" className={modal.primary} disabled={!title.trim() || save.isPending} onClick={() => save.mutate()}>
            {todo ? 'Save' : 'Add'}
          </button>
        </div>
      </div>
    </dialog>
  )
}
