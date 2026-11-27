import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import type { Notice } from '@mindeck/shared'
import { navigate, roomIdFromPath } from '../router'
import { openStream } from './streamConnection'

export const notificationsSupported = 'Notification' in window

const isForeground = () => document.visibilityState === 'visible' && document.hasFocus()

function atTarget(notice: Notice, pathname: string) {
  if (notice.roomId) {
    const topic = new URL(notice.path, location.origin).searchParams.get('topic')
    const selected = new URLSearchParams(location.search).get('topic') ?? localStorage.getItem('mindeck.activeTopic:' + notice.roomId)
    return notice.roomId === roomIdFromPath(pathname) && (!topic || topic === selected)
  }
  return pathname === notice.path || (!!notice.sessionId && pathname === `/s/${notice.sessionId}`)
}

/** 通知权限；requestPermission 必须由用户手势触发，所以由按钮调用 */
export function useNotificationPermission() {
  const [permission, setPermission] = useState<NotificationPermission>(() => (notificationsSupported ? Notification.permission : 'denied'))
  const request = () => Notification.requestPermission().then(setPermission)
  return { permission, request }
}

// 页面放在后台时，电脑只要醒着且没锁屏就算人在；锁屏靠 IdleDetector（Chromium 才有，要授权一次），合盖由 Hub 的 WS 心跳发现
const device = window.matchMedia('(pointer: fine)').matches ? 'desktop' : 'mobile'

// IdleDetector 不在 TS 的 DOM 类型里
type IdleDetectorInstance = EventTarget & { screenState: 'locked' | 'unlocked' | null; start(options: { threshold: number; signal: AbortSignal }): Promise<void> }
const IdleDetectorApi = device === 'desktop' ? (window as unknown as { IdleDetector?: { new (): IdleDetectorInstance; requestPermission(): Promise<PermissionState> } }).IdleDetector : undefined

/** 电脑上的锁屏检测；requestPermission 必须由用户手势触发，所以由按钮调用 */
export function useScreenLock() {
  const [permission, setPermission] = useState<PermissionState | 'unsupported'>(IdleDetectorApi ? 'prompt' : 'unsupported')
  const [locked, setLocked] = useState(false)

  useEffect(() => {
    if (!IdleDetectorApi) return
    void navigator.permissions.query({ name: 'idle-detection' as PermissionName }).then((status) => setPermission(status.state))
  }, [])

  useEffect(() => {
    if (!IdleDetectorApi || permission !== 'granted') return
    const controller = new AbortController()
    const detector = new IdleDetectorApi()
    detector.addEventListener('change', () => setLocked(detector.screenState === 'locked'))
    // threshold 是"没操作多久算 idle"，最小 60 秒；这里只用锁屏状态
    void detector.start({ threshold: 60_000, signal: controller.signal })
    return () => controller.abort()
  }, [permission])

  const request = () => IdleDetectorApi?.requestPermission().then(setPermission)
  return { permission, locked, request }
}

/** 单独一条 WS 告诉 Hub 这个页面的在线状态，变了就报；连接断开（含合盖后被 Hub 心跳断开）即算离开，见 push.ts */
export function useNotifications(locked: boolean) {
  const queryClient = useQueryClient()
  const [notices, setNotices] = useState<Notice[]>([])
  const dismiss = useCallback((key: string) => setNotices((items) => items.filter((item) => item.key !== key)), [])

  const receive = useEffectEvent((notice: Notice) => {
    // 点击提醒时即可打开新条目，不必等 Inbox 下一次刷新。
    if (notice.path.startsWith('/inbox/')) void queryClient.invalidateQueries({ queryKey: ['inbox', false] })
    if (isForeground()) {
      if (!atTarget(notice, location.pathname)) setNotices((items) => [...items.filter((item) => item.key !== notice.key), notice])
      return
    }
    dismiss(notice.key)
    if (!notificationsSupported || Notification.permission !== 'granted') return
    // 同 tag 替换时仍显示横幅。TS 的 DOM 类型暂缺 renotify。
    const n = new Notification(notice.title, { body: notice.body, tag: notice.key, renotify: true } as NotificationOptions)
    shown.current.add(n)
    n.onclose = () => shown.current.delete(n)
    n.onclick = () => {
      window.focus()
      navigate(notice.path)
      n.close()
    }
  })
  const lockedRef = useRef(locked)
  const report = useRef(() => {})
  // 回到前台时撤掉已弹出的系统通知：macOS 设为"提醒"样式时会一直停在屏幕上
  const shown = useRef(new Set<Notification>())

  useEffect(() => {
    const stream = openStream({
      onOpen(ws) {
        report.current = () => {
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'presence', device, foreground: isForeground(), locked: lockedRef.current }))
        }
        report.current()
      },
      onMessage(msg) {
        if (msg.type === 'notice') receive(msg)
      },
      onDisconnect() { report.current = () => {} },
    })
    const dismissActive = () => {
      if (!isForeground()) return
      const pathname = location.pathname
      setNotices((items) => {
        const remaining = items.filter((item) => !atTarget(item, pathname))
        return remaining.length === items.length ? items : remaining
      })
    }
    const changed = () => {
      report.current()
      dismissActive()
      if (isForeground()) for (const n of shown.current) n.close()
    }
    window.addEventListener('mindeck:navigation', dismissActive)
    window.addEventListener('focus', changed)
    window.addEventListener('blur', changed)
    window.addEventListener('online', changed)
    document.addEventListener('visibilitychange', changed)
    return () => {
      report.current = () => {}
      window.removeEventListener('mindeck:navigation', dismissActive)
      window.removeEventListener('focus', changed)
      window.removeEventListener('blur', changed)
      window.removeEventListener('online', changed)
      document.removeEventListener('visibilitychange', changed)
      stream.stop()
    }
  }, [])

  useEffect(() => {
    lockedRef.current = locked
    report.current()
  }, [locked])
  return { notices, dismiss }
}
