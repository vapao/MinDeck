import { createContext, useContext } from 'react'
import { SquareTerminal } from 'lucide-react'
import type { Workspace } from '@mindeck/shared'
import styles from './TerminalButton.module.css'

export type TerminalWorkspace = Pick<Workspace, 'id' | 'alias'>

export const TerminalContext = createContext<{
  visibleWorkspaceId?: string
  runningWorkspaceIds: string[]
  toggle: (workspace: TerminalWorkspace) => void
} | null>(null)

export function TerminalButton({ workspace, className, size = 16 }: { workspace: TerminalWorkspace; className: string; size?: number }) {
  const terminal = useContext(TerminalContext)
  if (!terminal) return null
  const open = terminal.visibleWorkspaceId === workspace.id
  const running = !open && terminal.runningWorkspaceIds.includes(workspace.id)
  const label = `${open ? 'Hide' : 'Open'} terminal for ${workspace.alias}${running ? ' (running)' : ''}`
  return <button type="button" className={`${className} ${styles.trigger}`} aria-label={label} title={label} aria-expanded={open}
    onClick={() => terminal.toggle(workspace)}>
    <span className={styles.icon} data-running={running || undefined}><SquareTerminal size={size} /></span>
  </button>
}
