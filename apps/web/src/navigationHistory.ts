// depth 是相对本应用入口的位置，浏览器仍持有真正的前进 / 后退栈。
type Entry = {
  __mindeck: true
  kind: 'exit-guard' | 'drawer' | 'page' | 'overlay'
  depth: number
  rooted: boolean
  root: string
  layers?: string[]
}
type Layer = { dismiss: () => void; intercept: () => boolean }
type Browser = {
  history: Pick<History, 'state' | 'pushState' | 'replaceState' | 'go' | 'back'>
  url: () => string
  mobile: () => boolean
  changed: () => void
}

export const isTabPath = (path: string) => /^\/(?:todos|sessions|schedules|room(?:\/[^/]+)?)?$/.test(path.split(/[?#]/)[0])

export function createNavigation({ history, url, mobile, changed }: Browser) {
  const read = (): Entry => history.state?.__mindeck ? history.state : {
    __mindeck: true, kind: 'page', depth: 0, rooted: false, root: isTabPath(url()) ? url() : '/',
  }
  let current = read()
  let currentUrl = url()
  const layers = new Map<string, Layer>()
  let afterPop: (() => void) | undefined
  const waiting: (() => void)[] = []

  function write(entry: Entry, path: string, replace = false) {
    history[replace ? 'replaceState' : 'pushState'](entry, '', path)
    current = entry
    currentUrl = path
  }
  function push(kind: Entry['kind'], path: string, root = current.root) {
    write({ ...current, kind, depth: current.depth + 1, root }, path)
  }
  function prepare() {
    if (current.kind !== 'page' || current.rooted || !mobile() || (current.depth > 0 && !isTabPath(url()))) return
    const path = url()
    const root = isTabPath(path) ? path : current.root
    write({ ...current, kind: 'exit-guard', depth: 0, rooted: true, root }, root, true)
    push('drawer', root)
    // 深链当前位置仍没有应用内父页。页内返回可原位替换为调用方的 fallback。
    push('page', path)
  }
  function travel(steps: number, then = () => {}) {
    afterPop = then
    if (steps === -1) history.back()
    else history.go(steps)
  }
  function onPage(action: () => void) {
    const resume = () => onPage(action)
    if (afterPop) waiting.push(resume)
    else if (current.layers?.length) travel(-current.layers.length, resume)
    else action()
  }

  // React 可在同一次提交里替换预览、切换面板，StrictMode 也会重挂载。
  // 比较实际可见层与历史前缀，只为最终挂载的层写历史。
  function syncLayers() {
    if (afterPop) return
    const active = [...layers.keys()]
    const stored = current.layers ?? []
    let shared = 0
    while (shared < stored.length && stored[shared] === active[shared]) shared++
    if (shared < stored.length) {
      travel(shared - stored.length, syncLayers)
      return
    }
    if (active.length > shared) prepare()
    for (let i = shared; i < active.length; i++) {
      write({ ...current, kind: 'overlay', depth: current.depth + 1, layers: active.slice(0, i + 1) }, url())
    }
  }

  function register(id: string, layer: Layer) {
    layers.set(id, layer)
    queueMicrotask(syncLayers)
    return () => { layers.delete(id); queueMicrotask(syncLayers) }
  }
  function dismissTop() {
    const top = [...layers.values()].at(-1)
    if (top && !top.intercept()) top.dismiss()
  }

  function popped() {
    const previous = current
    const directDetail = previous.kind === 'page' && previous.depth === 2 && previous.rooted && !isTabPath(currentUrl)
    current = read()
    currentUrl = url()
    const then = afterPop
    afterPop = undefined
    // 内部对齐层级时，已卸载的层没有回调；系统返回只关闭越过的层。
    const removed = then === syncLayers ? [] : (previous.layers ?? []).filter(id => !current.layers?.includes(id)).reverse()
    for (const id of removed) {
      const layer = layers.get(id)
      if (!layer) continue
      if (layer.intercept()) {
        waiting.length = 0
        syncLayers()
        changed()
        return
      }
      layers.delete(id)
      layer.dismiss()
    }
    if ((current.kind === 'drawer' || current.kind === 'exit-guard') && previous.rooted) {
      // guard 在同级切换时位于指针后方，只能在再次抵达时更新背景 URL。
      write({ ...current, root: previous.root }, previous.root, true)
      // 窗口已放宽时，浏览器后退跨过旧的移动抽屉与退出提示。
      // 栈外没有上一页时浏览器会留在这里，因此不挂起后续的导航。
      if (!mobile() && !then) {
        history.go(-current.depth - 1)
        changed()
        return
      }
    }
    if (directDetail && current.kind === 'drawer' && !then) fromDrawer(current.root)
    then?.()
    syncLayers()
    while (!afterPop && waiting.length) waiting.shift()!()
    changed()
  }

  function fromDrawer(path: string) {
    const root = isTabPath(path) ? path : current.root
    // 冷启动抽屉占用入口本身，离开抽屉时才建立常规移动导航栈。
    if (current.kind === 'drawer' && !current.rooted) {
      write({ ...current, kind: 'exit-guard', rooted: true, root }, root, true)
    }
    if (current.kind === 'exit-guard') push('drawer', root, root)
    else write({ ...current, root }, root, true)
    push('page', root, root)
    if (path !== root) push('page', path)
  }
  function navigate(path: string, { replace = false } = {}) {
    onPage(() => {
      prepare()
      if (!mobile() && (current.kind === 'drawer' || current.kind === 'exit-guard')) fromDrawer(current.root)
      if (current.kind === 'drawer' || current.kind === 'exit-guard') {
        fromDrawer(path)
      } else if (mobile() && current.rooted && isTabPath(path) && current.depth > 2) {
        travel(1 - current.depth, () => fromDrawer(path))
      } else if (path !== url()) {
        const root = isTabPath(path) ? path : current.root
        if (replace || (mobile() && current.rooted && isTabPath(path))) write({ ...current, root }, path, true)
        else push('page', path, root)
      }
      changed()
    })
  }
  function goBack(fallback: string) {
    if (afterPop && current.kind !== 'overlay') return
    onPage(() => {
      if (current.depth > (current.rooted ? 2 : 0)) travel(-1)
      else {
        write({ ...current, root: isTabPath(fallback) ? fallback : current.root }, fallback, true)
        prepare()
        changed()
      }
    })
  }
  function openDrawer() {
    if (afterPop) return
    prepare()
    if (current.kind !== 'page') return
    travel(1 - current.depth)
  }
  function closeDrawer() {
    if (!afterPop && (current.kind === 'exit-guard' || current.kind === 'drawer')) navigate(current.root)
  }
  if (!history.state?.__mindeck && mobile() && currentUrl === '/') {
    write({ ...current, kind: 'drawer' }, currentUrl, true)
  }
  // 刷新或前进到旧弹层时，表单、预览与回调已卸载，回到所属页面。
  if (current.kind === 'overlay') syncLayers()
  return { prepare, navigate, goBack, openDrawer, closeDrawer, popped, register, dismissTop, state: () => current }
}
