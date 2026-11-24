import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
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
  const ref = useRef<HTMLDialogElement>(null)
  const [open, setOpen] = useState(false)
  useEffect(() => {
    const close = () => ref.current?.close()
    window.addEventListener('popstate', close)
    return () => window.removeEventListener('popstate', close)
  }, [])

  function show() {
    ref.current?.showModal()
    setOpen(true)
  }
  return (
    <Navigation.Provider value={menu ? { pending, open, show } : null}>
      {children}
      <dialog ref={ref} id="mobile-navigation" className={styles.drawer} aria-label="MinDeck navigation"
        onClose={() => setOpen(false)} onClick={(e) => { if (e.target === e.currentTarget) e.currentTarget.close() }}>
        <div className={styles.panel}>
          <header className={styles.brand}>
            <img src="/favicon.svg" width="28" height="28" alt="" /> MinDeck
            <button type="button" className={styles.close} aria-label="Close navigation" onClick={() => ref.current?.close()}><X size={20} /></button>
          </header>
          {open && menu}
        </div>
      </dialog>
    </Navigation.Provider>
  )
}
