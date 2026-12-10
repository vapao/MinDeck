import { useEffect, useEffectEvent, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { WebLinksAddon } from '@xterm/addon-web-links'
import '@xterm/xterm/css/xterm.css'
import type { ListTerminalsResponse, TerminalInput, TerminalOutput } from '@mindeck/shared'
import { ChevronDown, Eraser, RotateCw, Trash2 } from 'lucide-react'
import { useResizable } from './Resizer'
import type { TerminalWorkspace } from './TerminalButton'
import icons from '../styles/IconButton.module.css'
import styles from './TerminalPanel.module.css'

export default function TerminalPanel({ workspace, onHide, onEnd }: {
  workspace: TerminalWorkspace; onHide: () => void; onEnd: () => void
}) {
  const queryClient = useQueryClient()
  const { size: height, handle } = useResizable('terminal', 300, 160, () => Math.floor(window.innerHeight * 0.65), 'bottom')
  const host = useRef<HTMLDivElement>(null)
  const terminal = useRef<Terminal | null>(null)
  const socket = useRef<WebSocket | null>(null)
  const endRequested = useRef(false)
  const confirmation = useRef<HTMLDivElement>(null)
  const [confirming, setConfirming] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [shellState, setShellState] = useState<'disconnected' | 'connected' | 'closing' | 'close-unconfirmed' | 'exited'>('disconnected')
  const [status, setStatus] = useState('Connecting…')
  const collapseEnded = useEffectEvent(onEnd)
  function send(message: TerminalInput) {
    if (socket.current?.readyState !== WebSocket.OPEN) return false
    socket.current.send(JSON.stringify(message))
    return true
  }
  useEffect(() => {
    if (!confirming) return
    let timer: ReturnType<typeof setTimeout>
    const resetTimer = () => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        if (confirmation.current?.contains(document.activeElement)) terminal.current?.focus()
        setConfirming(false)
      }, 5000)
    }
    const pointerDown = (event: PointerEvent) => {
      if (confirmation.current?.contains(event.target as Node)) resetTimer()
      else setConfirming(false)
    }
    const group = confirmation.current!
    resetTimer()
    group.addEventListener('keydown', resetTimer)
    document.addEventListener('pointerdown', pointerDown, true)
    return () => {
      clearTimeout(timer)
      group.removeEventListener('keydown', resetTimer)
      document.removeEventListener('pointerdown', pointerDown, true)
    }
  }, [confirming])
  useEffect(() => {
    const node = host.current!
    const tokens = getComputedStyle(node)
    const token = (name: string) => tokens.getPropertyValue(name).trim()
    const term = new Terminal({ fontFamily: token('--font-mono'), fontSize: 13, cursorBlink: true,
      theme: { background: token('--bg'), foreground: token('--text'), cursor: token('--accent') } })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.loadAddon(new WebLinksAddon())
    term.open(node)
    terminal.current = term
    term.focus()
    fit.fit()
    const resize = new ResizeObserver(() => fit.fit())
    resize.observe(node)
    term.onResize(({ cols, rows }) => send({ type: 'resize', cols, rows }))
    term.onData(data => {
      for (let offset = 0; offset < data.length; offset += 32768) send({ type: 'input', data: data.slice(offset, offset + 32768) })
    })
    let timer: ReturnType<typeof setTimeout>
    let disposed = false
    let failures = 0
    const refreshTerminals = () => { void queryClient.invalidateQueries({ queryKey: ['terminals'] }) }
    function connect() {
      const url = new URL('/ws/terminal', location.href)
      url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
      url.searchParams.set('workspaceId', workspace.id)
      const ws = new WebSocket(url)
      socket.current = ws
      let ended = false
      ws.onopen = () => {
        if (disposed) return
        failures = 0
        term.reset()
        refreshTerminals()
        setShellState('connected')
        setStatus('Connected')
        send({ type: 'resize', cols: term.cols, rows: term.rows })
      }
      ws.onmessage = event => {
        if (disposed) return
        const msg: TerminalOutput = JSON.parse(event.data)
        if (msg.type === 'data') term.write(msg.data)
        if (msg.type === 'reset') term.write('\x1bc')
        if (msg.type === 'error') {
          if (endRequested.current) {
            endRequested.current = false
            setShellState('connected')
          }
          setStatus(msg.message)
        }
        if (msg.type === 'exit') {
          ended = true
          setConfirming(false)
          queryClient.setQueryData<ListTerminalsResponse>(['terminals'], list => list && ({
            workspaceIds: list.workspaceIds.filter(id => id !== workspace.id),
          }))
          refreshTerminals()
          setShellState('exited')
          setStatus(`Shell exited (${msg.code})`)
          if (endRequested.current) {
            endRequested.current = false
            collapseEnded()
          }
        }
      }
      ws.onclose = event => {
        if (!ended) refreshTerminals()
        if (disposed || ended) return
        setConfirming(false)
        if (endRequested.current) {
          endRequested.current = false
          setShellState('close-unconfirmed')
          setStatus('Connection lost before shell exit was confirmed')
          return // 自动重连会重新创建可能已经结束的 shell。
        }
        setShellState('disconnected')
        if (event.code === 1011) return
        if (++failures > 5) { setStatus('Connection lost'); return }
        setStatus('Reconnecting…')
        timer = setTimeout(connect, Math.min(5000, failures * 800))
      }
    }
    connect()
    return () => {
      disposed = true
      clearTimeout(timer)
      resize.disconnect()
      socket.current?.close()
      socket.current = null
      terminal.current = null
      term.dispose()
    }
  }, [workspace.id, attempt, queryClient])

  function restart() {
    setShellState('disconnected')
    setStatus('Connecting…')
    setAttempt(n => n + 1)
  }
  return <section className={styles.panel} style={{ height }} aria-label={`Project terminal for ${workspace.alias}`}>
    <div {...handle} />
    <header className={styles.controls}>
      <strong className={styles.title} title={workspace.alias}>Terminal · {workspace.alias}</strong>
      <span role="status">{status}</span>
      {confirming ? <div key="confirm" ref={confirmation} className={`${icons.topbarActions} ${styles.confirm}`} role="group" aria-label="End shell for all connected tabs?">
        <span>End shell?</span>
        <button type="button" className={styles.end} title="End shell for all connected tabs" onClick={() => {
          if (endRequested.current || !send({ type: 'close' })) return
          endRequested.current = true
          setConfirming(false)
          setShellState('closing')
          setStatus('Ending shell…')
        }}>End</button>
        <button type="button" autoFocus onClick={() => {
          setConfirming(false)
          terminal.current?.focus()
        }}>Cancel</button>
      </div> : <div className={icons.topbarActions}>
        <button type="button" className={icons.button} aria-label="Clear terminal" title="Clear terminal" disabled={shellState !== 'connected'} onClick={() => {
          send({ type: 'clear' })
          terminal.current?.focus()
        }}><Eraser size={16} /></button>
        {shellState === 'exited' || shellState === 'close-unconfirmed'
          ? <button type="button" className={icons.button} aria-label={shellState === 'exited' ? 'Restart shell' : 'Reconnect terminal'} title={shellState === 'exited' ? 'Restart shell for this project' : 'Reconnect terminal'} onClick={restart}><RotateCw size={16} /></button>
          : <button type="button" className={icons.button} data-danger aria-label="Close shell" title="Close shell for all connected tabs" disabled={shellState !== 'connected'} onClick={() => setConfirming(true)}><Trash2 size={16} /></button>}
        <button type="button" className={icons.button} aria-label="Hide terminal" title="Hide terminal" disabled={shellState === 'closing'} onClick={onHide}><ChevronDown size={16} /></button>
      </div>}
    </header>
    <div className={styles.viewport} ref={host} />
  </section>
}
