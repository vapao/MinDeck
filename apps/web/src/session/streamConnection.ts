import type { ServerMessage } from '@mindeck/shared'

export function onStreamResume(resume: () => void) {
  let last = -Infinity
  const wake = (event: Event) => {
    if (event.type !== 'online' && document.visibilityState !== 'visible') return
    const now = Date.now()
    if (now - last < 400) return
    last = now
    resume()
  }
  const events = ['pageshow', 'online', 'focus']
  for (const event of events) window.addEventListener(event, wake)
  document.addEventListener('visibilitychange', wake)
  return () => {
    for (const event of events) window.removeEventListener(event, wake)
    document.removeEventListener('visibilitychange', wake)
  }
}

// 横幅只作用于当前标签页，同时恢复会话 / Room 订阅和该页的通知连接。
const retryEvent = 'mindeck:retry-streams'
export function retryStreams() {
  window.dispatchEvent(new Event(retryEvent))
}

export function openStream(handlers: {
  onOpen: (ws: WebSocket) => void
  onMessage: (msg: ServerMessage) => void
  onDisconnect?: () => void
}) {
  let current: WebSocket | undefined
  let stopped = false
  let attempts = 0
  let started = 0
  let deadline = 0
  let timeout: ReturnType<typeof setTimeout>
  let heartbeat: ReturnType<typeof setInterval>
  let backoff: ReturnType<typeof setTimeout>

  function retire() {
    clearTimeout(timeout)
    clearTimeout(backoff)
    clearInterval(heartbeat)
    deadline = 0
    const ws = current
    current = undefined
    if (!ws) return
    ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null
    ws.close()
  }

  function replace(immediately: boolean) {
    retire()
    handlers.onDisconnect?.()
    if (immediately) connect()
    else backoff = setTimeout(connect, Math.min(5000, 500 * 2 ** attempts++))
  }

  function probe(ws: WebSocket, wait: number) {
    if (ws !== current || ws.readyState !== WebSocket.OPEN) return
    const now = Date.now()
    // 后台计时器可能被冻结，按原截止时间重算剩余等待；连续 focus 不能延后接管。
    if (!deadline) ws.send(JSON.stringify({ type: 'ping' }))
    deadline = Math.min(deadline || Infinity, now + wait)
    clearTimeout(timeout)
    timeout = setTimeout(() => { if (ws === current) replace(true) }, Math.max(0, deadline - now))
  }

  function connect() {
    if (stopped) return
    const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`)
    current = ws
    started = Date.now()
    const failed = () => { if (ws === current) replace(false) }
    timeout = setTimeout(failed, 4500)
    ws.onclose = ws.onerror = failed
    ws.onopen = () => {
      if (ws !== current) return
      clearTimeout(timeout)
      attempts = 0
      heartbeat = setInterval(() => probe(ws, 5000), 25_000)
      handlers.onOpen(ws)
    }
    ws.onmessage = (event) => {
      if (ws !== current) return
      clearTimeout(timeout)
      deadline = 0
      const msg = JSON.parse(event.data) as ServerMessage
      if (msg.type !== 'pong') handlers.onMessage(msg)
    }
  }

  function retry() {
    if (stopped) return
    attempts = 0
    replace(true)
  }
  const removeResume = onStreamResume(() => {
    attempts = 0
    clearTimeout(backoff)
    if (current?.readyState === WebSocket.OPEN) probe(current, 2800)
    else if (current?.readyState !== WebSocket.CONNECTING || Date.now() - started >= 1500) replace(true)
  })
  window.addEventListener(retryEvent, retry)
  connect()
  return {
    stop() {
      stopped = true
      window.removeEventListener(retryEvent, retry)
      removeResume()
      retire()
    },
  }
}
