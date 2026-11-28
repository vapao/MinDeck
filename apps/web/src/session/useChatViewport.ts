import { useLayoutEffect, useRef } from 'react'

export function syncVisualViewport(el: HTMLElement) {
  const viewport = window.visualViewport
  if (!viewport) return
  const sync = () => {
    // 键盘和 Safari 工具栏会改变可见区域；首次进入就测量，不依赖聚焦触发 resize。
    // 手动缩放时保留布局，避免页面跟着缩放反复重排。
    if (viewport.scale !== 1) return
    el.style.setProperty('--viewport-height', `${viewport.height}px`)
    el.style.setProperty('--viewport-top', `${viewport.offsetTop}px`)
  }
  sync()
  viewport.addEventListener('resize', sync)
  viewport.addEventListener('scroll', sync)
  window.addEventListener('pageshow', sync)
  return () => {
    viewport.removeEventListener('resize', sync)
    viewport.removeEventListener('scroll', sync)
    window.removeEventListener('pageshow', sync)
    el.style.removeProperty('--viewport-height')
    el.style.removeProperty('--viewport-top')
  }
}

export function useChatViewport(desktop: boolean) {
  const page = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (!desktop) return syncVisualViewport(page.current!)
  }, [desktop])
  return page
}
