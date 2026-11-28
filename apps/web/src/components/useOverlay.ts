import { syncVisualViewport } from '../session/useChatViewport'
import { useLayoutEffect, useRef } from 'react'
import { navigation } from '../router'

export function useOverlay(open: boolean, dismiss: () => void, intercept?: () => boolean) {
  const callbacks = useRef({ dismiss, intercept })
  useLayoutEffect(() => { callbacks.current = { dismiss, intercept } })
  useLayoutEffect(() => {
    if (!open) return
    return navigation.register(crypto.randomUUID(), {
      dismiss: () => callbacks.current.dismiss(),
      intercept: () => callbacks.current.intercept?.() ?? false,
    })
  }, [open])
}

export function overlayEscape(e: KeyboardEvent) {
  if (e.key !== 'Escape' || e.isComposing || e.defaultPrevented) return
  e.preventDefault()
  e.stopPropagation()
  navigation.dismissTop()
}

export function useModal(dismiss: () => void, intercept?: () => boolean) {
  const ref = useRef<HTMLDialogElement>(null)
  useOverlay(true, dismiss, intercept)
  useLayoutEffect(() => {
    const el = ref.current!
    // 同一手势打开的嵌套 dialog 可被 CloseWatcher 成组关闭。
    // 保留 top layer 和焦点隔离，系统返回交给历史；旧浏览器走 cancel。
    el.setAttribute('closedby', 'none')
    el.showModal()
    const phone = window.matchMedia('(max-width: 600px)')
    let stopSync: (() => void) | undefined
    const syncSheet = () => {
      stopSync?.()
      stopSync = phone.matches ? syncVisualViewport(el) : undefined
    }
    if (el.hasAttribute('data-form-sheet')) {
      syncSheet()
      phone.addEventListener('change', syncSheet)
    }
    el.addEventListener('keydown', overlayEscape)
    const cancel = (e: Event) => { e.preventDefault(); navigation.dismissTop() }
    el.addEventListener('cancel', cancel)
    return () => {
      el.removeEventListener('keydown', overlayEscape)
      el.removeEventListener('cancel', cancel)
      phone.removeEventListener('change', syncSheet)
      stopSync?.()
      el.close()
    }
  }, [])
  return ref
}
