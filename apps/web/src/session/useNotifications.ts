import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import type { Notice } from '@mindeck/shared'
import { navigate, roomIdFromPath } from '../router'
import { openStream } from './streamConnection'

export const notificationsSupported = 'Notification' in window

const isForeground = () => document.visibilityState === 'visible' && document.hasFocus()

const tabId = Math.random()
type RecentNotice = { hash: string; at: number; tabs: number[]; shown: boolean }

// 同源各页的读写事务串行执行。在事务内弹出，关页前不提前占位。
async function updateRecentNotices(update: (saved: RecentNotice[]) => RecentNotice[]) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open('mindeck.notifications')
    open.onupgradeneeded = () => open.result.createObjectStore('notices')
    open.onerror = () => reject(open.error)
    open.onsuccess = () => resolve(open.result)
  })
  const tx = db.transaction('notices', 'readwrite')
  db.close()
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onabort = () => reject(tx.error)
    const store = tx.objectStore('notices')
    const read = store.get('recent')
    read.onsuccess = () => store.put(update(read.result ?? []), 'recent')
  })
}

// presence 按顺序广播，没有事件 ID。相同内容按到达顺序逐条配对，每页只能参与一次。
// 前台页也记录收到的次数，切到后台后不会把下一条相同通知误配给上一条。
let notificationQueue = Promise.resolve()
function notifyOnce(notice: Notice, show?: () => void) {
  const at = Date.now()
  const display = () => {
    if (!show || isForeground() || Notification.permission !== 'granted') return false
    show()
    return true
  }
  let handled = false
  notificationQueue = notificationQueue.then(async () => {
    // tag 会复用。只保存完整帧的摘要，不保存标题、正文或路径。
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(notice)))
    const hash = btoa(String.fromCharCode(...new Uint8Array(digest)))
    await updateRecentNotices(saved => {
      const recent = saved.filter(item => Math.abs(at - item.at) < 5000)
      let entry = recent.find(item => item.hash === hash && item.at >= performance.timeOrigin && !item.tabs.includes(tabId))
      if (!entry) {
        entry = { hash, at, tabs: [], shown: false }
        recent.push(entry)
      }
      entry.tabs.push(tabId)
      handled = true
      entry.shown ||= display()
      return recent
    })
  }).catch(error => {
    // 协调不可用时保留单页通知。写入失败时不能重发已处理的通知。
    console.warn('Notification coordination failed', error)
    if (!handled) display()
  })
}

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
    const foreground = isForeground()
    if (foreground) {
      if (!atTarget(notice, location.pathname)) setNotices((items) => [...items.filter((item) => item.key !== notice.key), notice])
    } else dismiss(notice.key)
    if (!notificationsSupported || Notification.permission !== 'granted') return
    notifyOnce(notice, foreground ? undefined : () => {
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
