import { useRef, useState, type PointerEvent } from 'react'
import styles from './Resizer.module.css'

// 把手贴在面板内缘，松手时记住尺寸。底部面板的上限随视口高度变化。
export function useResizable(key: string, fallback: number, min: number, max: number | (() => number), side: 'left' | 'right' | 'bottom') {
  const vertical = side === 'bottom'
  const storageKey = `${vertical ? 'height' : 'width'}:${key}`
  const limit = () => typeof max === 'number' ? max : max()
  const [size, setSize] = useState(() => {
    const saved = Number(localStorage.getItem(storageKey))
    return Number.isFinite(saved) && saved >= min && (vertical || saved <= limit()) ? saved : fallback
  })
  const drag = useRef<{ start: number; size: number; next: number } | null>(null)
  const coordinate = (e: PointerEvent<HTMLDivElement>) => vertical ? e.clientY : e.clientX
  const handle = {
    className: styles.handle,
    'data-side': side,
    onPointerDown(e: PointerEvent<HTMLDivElement>) {
      if (!e.isPrimary || e.button !== 0) return
      e.preventDefault()
      e.currentTarget.setPointerCapture(e.pointerId)
      const visibleSize = Math.min(size, limit())
      drag.current = { start: coordinate(e), size: visibleSize, next: visibleSize }
    },
    onPointerMove(e: PointerEvent<HTMLDivElement>) {
      if (!drag.current || !e.currentTarget.hasPointerCapture(e.pointerId)) return
      const delta = coordinate(e) - drag.current.start
      drag.current.next = Math.min(limit(), Math.max(min, drag.current.size + (side === 'left' ? delta : -delta)))
      setSize(drag.current.next)
    },
    onLostPointerCapture() {
      if (!drag.current) return
      localStorage.setItem(storageKey, String(drag.current.next))
      drag.current = null
    },
  }
  return { size, handle }
}
