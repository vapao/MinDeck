import { useState, type ReactNode } from 'react'
import { ListChecks } from 'lucide-react'
import { useResizable } from './Resizer'
import styles from './ChangesPanel.module.css'

export function useSidebarToggle(key: string) {
  const [visible, setVisible] = useState(() => localStorage.getItem(key) !== 'off')
  function toggle() {
    localStorage.setItem(key, visible ? 'off' : 'on')
    setVisible(!visible)
  }
  return [visible, toggle] as const
}

export function ProjectSidebar({ room, tabs, children }: { room?: boolean; tabs: ReactNode; children: ReactNode }) {
  const { width, handle } = useResizable(room ? 'room' : 'changes', 380, 280, 720, 'right')
  return <aside className={styles.panel} style={{ width }} aria-label={room ? 'Room sidebar' : 'Project sidebar'}>
    <div {...handle} />
    <header className={styles.head}>{tabs}</header>
    {children}
  </aside>
}

export function TasksTab({ count, active, onClick }: { count: number; active: boolean; onClick?: () => void }) {
  return <button type="button" className={styles.tab} aria-pressed={active} onClick={onClick}>
    <ListChecks size={14} />Tasks{count > 0 && <code className={styles.count}>{count}</code>}
  </button>
}
