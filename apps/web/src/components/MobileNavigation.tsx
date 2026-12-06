import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { navigation, useNavigationKind } from '../router'
import { Menu, X } from 'lucide-react'
import styles from './MobileNavigation.module.css'

const Navigation = createContext<{ show: () => void; open: boolean; pending: boolean } | null>(null)

export function trapDrawerTab(e: KeyboardEvent<HTMLElement>, title: HTMLElement | null) {
  if (e.key !== 'Tab') return
  const controls = e.currentTarget.querySelectorAll<HTMLElement>('button:enabled, a[href]')
  const first = controls[0]
  const last = controls[controls.length - 1]
  if (e.shiftKey && (e.target === title || e.target === first)) {
    e.preventDefault()
    last.focus()
  } else if (!e.shiftKey && e.target === last) {
    e.preventDefault()
    first.focus()
  }
}

export function NavigationTitle({ children }: { children: string }) {
  const nav = useContext(Navigation)
  if (!nav) return children
  return (
    <button type="button" className={styles.trigger} aria-haspopup="dialog" aria-controls="mobile-navigation" aria-expanded={nav.open}
      aria-label={`${children}, open navigation${nav.pending ? ', items need attention' : ''}`} onClick={nav.show}>
      <span className={styles.icon}><Menu size={20} />{nav.pending && <i className={styles.dot} />}</span>
      <span className={styles.title}>{children}</span>
    </button>
  )
}

export function MobileNavigation({ pending, menu, children }: { pending: boolean; menu: ReactNode; children: ReactNode }) {
  const kind = useNavigationKind()
  const open = !!menu && (kind === 'drawer' || kind === 'exit-guard')
  const titleRef = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    if (!open) return
    const previous = document.activeElement
    const root = document.getElementById('root')!
    root.inert = true
    titleRef.current!.focus({ preventScroll: true })
    return () => {
      root.inert = false
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true })
    }
  }, [open])
  return (
    <Navigation.Provider value={menu ? { pending, open, show: navigation.openDrawer } : null}>
      {children}
      {open && createPortal(<div id="mobile-navigation" className={styles.drawer} role="dialog" aria-modal="true" aria-label="MinDeck navigation"
        onClick={(e) => { if (e.target === e.currentTarget) navigation.closeDrawer() }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') { e.preventDefault(); navigation.closeDrawer() }
          trapDrawerTab(e, titleRef.current)
        }}>
        <div className={styles.panel}>
          <header className={styles.brand}>
            <img src="/favicon.svg" width="28" height="28" alt="" />
            <span ref={titleRef} tabIndex={-1} className={styles.drawerTitle}>MinDeck</span>
            <button type="button" className={styles.close} aria-label="Close navigation" onClick={navigation.closeDrawer}><X size={20} /></button>
          </header>
          {menu}
        </div>
        {kind === 'exit-guard' && <ExitHint />}
      </div>, document.body)}
    </Navigation.Provider>
  )
}

function ExitHint() {
  const [visible, setVisible] = useState(true)
  useEffect(() => {
    const timer = setTimeout(() => setVisible(false), 2500)
    return () => clearTimeout(timer)
  }, [])
  return visible && <div role="status" className={styles.toast}>Back again to exit</div>
}
