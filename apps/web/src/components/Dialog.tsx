import { useLayoutEffect, useRef, useState, useSyncExternalStore, type FormEvent, type ReactNode } from 'react'
import { useModal } from './useOverlay'
import { X } from 'lucide-react'
import styles from './Dialog.module.css'

type Base = { title: string; message?: string; ok?: string; cancel?: string }
type Confirm = Base & { danger?: boolean; okDisabled?: boolean; cancelDisabled?: boolean }
type Request = { id: number } & (
  | (Base & { kind: 'alert'; resolve: (v: undefined) => void })
  | (Confirm & { kind: 'confirm'; resolve: (v: boolean | null) => void })
  | (Base & { kind: 'prompt'; initial?: string; placeholder?: string; resolve: (v: string | null) => void })
)

// 原生 confirm / alert / prompt 不跟随主题，这里用 <dialog> 自绘，API 仍是"调用返回 Promise"，调用方不用管状态。
// 右上角 ×、Escape、点遮罩都是"关掉，什么也不做"：confirm 回 null（区别于点「取消」按钮的 false），prompt 回 null
// 请求排队，一次只显示一个；<DialogHost /> 在根部挂一次
let queue: Request[] = []
let seq = 0
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((l) => l())
const push = (r: Omit<Request, 'id'>) => {
  queue = [...queue, { id: ++seq, ...r } as Request]
  emit()
}

export const dialog = {
  alert: (opts: Base) => new Promise<undefined>((resolve) => push({ kind: 'alert', ...opts, resolve })),
  confirm: (opts: Confirm) => new Promise<boolean | null>((resolve) => push({ kind: 'confirm', ...opts, resolve })),
  prompt: (opts: Base & { initial?: string; placeholder?: string }) => new Promise<string | null>((resolve) => push({ kind: 'prompt', ...opts, resolve })),
}

export function DialogHost() {
  const current = useSyncExternalStore(
    (l) => {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    () => queue[0],
  )
  if (!current) return null
  // key 让每个请求都挂一个新的 <dialog>，showModal 只需在挂载时调一次
  return <Modal key={current.id} request={current} />
}

function Modal({ request }: { request: Request }) {
  const [text, setText] = useState(request.kind === 'prompt' ? (request.initial ?? '') : '')
  const settled = useRef(false)

  const finish = (value: boolean | string | null | undefined) => {
    if (settled.current) return
    settled.current = true
    ;(request.resolve as (v: unknown) => void)(value)
    queue = queue.filter((r) => r !== request)
    emit()
  }
  const dismiss = () => finish(request.kind === 'alert' ? undefined : null)
  const el = useModal(dismiss)
  const safeFocus = useRef<HTMLButtonElement>(null)
  const danger = request.kind === 'confirm' && request.danger
  const focusClose = danger && (request.cancelDisabled || (request.cancel && request.cancel !== 'Cancel'))
  useLayoutEffect(() => { safeFocus.current?.focus() }, [])
  const cancel = () => {
    finish(request.kind === 'confirm' ? false : null)
  }
  const onSubmit = (e: FormEvent) => {
    e.preventDefault()
    finish(request.kind === 'confirm' ? true : request.kind === 'prompt' ? text : undefined)
  }

  return (
    <dialog
      ref={el}
      className={styles.dialog}
      // 遮罩区域就是 dialog 自身（内容在 .box 里），点到它等于关闭
      onClick={(e) => e.target === el.current && dismiss()}
    >
      <form className={styles.box} onSubmit={onSubmit}>
        <div className={styles.head}>
          <div className={styles.title}>{request.title}</div>
          <button type="button" ref={focusClose ? safeFocus : undefined} className={styles.close} onClick={dismiss} aria-label="Close">
            <X size={16} />
          </button>
        </div>
        {request.message && <div className={styles.message}>{request.message}</div>}
        {request.kind === 'prompt' && (
          <input
            className={styles.input}
            value={text}
            placeholder={request.placeholder}
            onChange={(e) => setText(e.target.value)}
            autoFocus
            onFocus={(e) => e.target.select()}
          />
        )}
        <div className={styles.actions}>
          {request.kind !== 'alert' && (
            <button type="button" ref={danger && !focusClose ? safeFocus : undefined} className={styles.secondary} onClick={cancel} disabled={request.kind === 'confirm' && request.cancelDisabled} autoFocus={request.kind === 'confirm' && request.okDisabled}>
              {request.cancel ?? 'Cancel'}
            </button>
          )}
          <button type="submit" className={styles.primary} data-danger={(request.kind === 'confirm' && request.danger) || undefined} disabled={request.kind === 'confirm' && request.okDisabled} autoFocus={!danger && request.kind !== 'prompt' && !(request.kind === 'confirm' && request.okDisabled)}>
            {request.ok ?? 'OK'}
          </button>
        </div>
      </form>
    </dialog>
  )
}

export function ContentDialog({ title, children, onClose, className, interceptDismiss, formSheet }: { title: string; children: ReactNode; onClose: () => void; className?: string; formSheet?: boolean; interceptDismiss?: () => boolean }) {
  const ref = useModal(onClose, interceptDismiss)
  return <dialog ref={ref} data-form-sheet={formSheet || undefined} className={`${styles.dialog} ${className ?? ''}`} aria-label={title} onClick={(e) => { if (e.target === ref.current) onClose() }}>
    <div className={styles.box}>
      <div className={styles.head}><span className={styles.title}>{title}</span><button type="button" className={styles.close} aria-label="Close" onClick={onClose}><X size={16} /></button></div>
      {children}
    </div>
  </dialog>
}
