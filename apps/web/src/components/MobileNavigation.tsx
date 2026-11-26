import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { navigation, useNavigationKind } from '../router'
import { Menu, X } from 'lucide-react'
import styles from './MobileNavigation.module.css'

const Navigation = createContext<{ show: () => void; open: boolean; pending: boolean } | null>(null)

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
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (!open) return
    const previous = document.activeElement
    const root = document.getElementById('root')!
    root.inert = true
    ref.current!.querySelector('button')!.focus()
    return () => {
      root.inert = false
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true })
    }
  }, [open])
  return (
    <Navigation.Provider value={menu ? { pending, open, show: navigation.openDrawer } : null}>
      {children}
      {open && createPortal(<div ref={ref} id="mobile-navigation" className={styles.drawer} role="dialog" aria-modal="true" aria-label="MinDeck navigation"
        onClick={(e) => { if (e.target === e.currentTarget) navigation.closeDrawer() }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') { e.preventDefault(); navigation.closeDrawer() }
          if (e.key !== 'Tab') return
          const links = e.currentTarget.querySelectorAll<HTMLElement>('button:enabled, a[href]')
          const edge = e.shiftKey ? links[0] : links[links.length - 1]
          if (document.activeElement === edge) { e.preventDefault(); (e.shiftKey ? links[links.length - 1] : links[0]).focus() }
        }}>
        <div className={styles.panel}>
          <header className={styles.brand}>
            <img src="/favicon.svg" width="28" height="28" alt="" /> MinDeck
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
