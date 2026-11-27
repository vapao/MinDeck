import { useSyncExternalStore } from 'react'
import { globalRoomId } from '@mindeck/shared'
import { createNavigation } from './navigationHistory'

export { isTabPath } from './navigationHistory'
export { roomPath } from '@mindeck/shared'

export function roomIdFromPath(path: string) {
  if (path === '/room') return globalRoomId
  const segment = path.match(/^\/room\/([^/]+)$/)?.[1]
  if (!segment) return undefined
  try { return decodeURIComponent(segment) } catch { return segment }
}

const subscribe = (cb: () => void) => {
  window.addEventListener('mindeck:navigation', cb)
  return () => window.removeEventListener('mindeck:navigation', cb)
}
const desktop = matchMedia('(min-width: 1024px)')
export const navigation = createNavigation({
  history, url: () => location.pathname + location.search + location.hash,
  mobile: () => !desktop.matches,
  changed: () => dispatchEvent(new Event('mindeck:navigation')),
})
desktop.addEventListener('change', () => { if (desktop.matches) navigation.closeDrawer() })
window.addEventListener('popstate', navigation.popped)
// 触屏的激活发生在 pointerup；等浏览器认可手势后再插入基础历史。
for (const name of ['pointerdown', 'pointerup', 'click', 'keydown']) {
  window.addEventListener(name, (event) => {
    if (event.isTrusted && navigator.userActivation?.hasBeenActive !== false) navigation.prepare()
  }, true)
}
export const { goBack, navigate } = navigation
export const useRoomTopicParam = () => useSyncExternalStore(subscribe, () => new URLSearchParams(location.search).get('topic'))
export const usePathname = () => useSyncExternalStore(subscribe, () => location.pathname)
export const useNavigationKind = () => useSyncExternalStore(subscribe, () => navigation.state().kind)
