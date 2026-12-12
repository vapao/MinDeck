import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type PointerEvent } from 'react'
import { baseMimeType, fileContentConflict } from '@mindeck/shared'
import { flushSync } from 'react-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Check, ChevronLeft, ChevronRight, Copy, Download, LoaderCircle, Paperclip } from 'lucide-react'
import Markdown, { defaultUrlTransform } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { api, fileTargetUrl, type FileTarget, type OutputFile } from '../api'
import { overlayEscape, useModal } from './useOverlay'
import { dialog } from './Dialog'
import { PreviewCode } from './PreviewCode'
import { CodeDiff, CodeView } from './CodeView'
import styles from './FilePreview.module.css'
import modal from './Dialog.module.css'
import loading from './Loading.module.css'

// 从 Changes 打开时传入 discard；返回 true 表示已丢弃。
type ImageSource = { url: string; name: string; downloadUrl?: string; uploadName?: string }
type OutputSource = { target: FileTarget; path: string; line?: number }
type PreviewFile = OutputSource & { attachmentId?: string; image?: ImageSource; draft?: boolean; discard?: (path: string) => Promise<boolean> }
type Gallery = { images: readonly (ImageSource | OutputSource)[]; index: number }
type RoomImageUpload = (url: string, name: string) => Promise<void>
let state: { selected: PreviewFile | Gallery | null; roomImageUpload?: RoomImageUpload } = { selected: null }
const listeners = new Set<() => void>()
function update(next: Partial<typeof state>) {
  state = { ...state, ...next }
  listeners.forEach((l) => l())
}
const usePreviewState = () => useSyncExternalStore((l) => { listeners.add(l); return () => { listeners.delete(l) } }, () => state)
const previewKey = (s: PreviewFile) => `${s.attachmentId ?? fileTargetUrl(s.target)}:${s.path}:${s.line}:${!!s.discard}:${!!s.draft}`
const imageFile = (image: ImageSource): PreviewFile => ({ target: { sessionId: '' }, path: image.url, image })
// 当前预览有未保存的编辑时，切到别的文件前先确认放弃
let confirmLeave: (() => Promise<boolean>) | null = null
async function select(next: PreviewFile | Gallery) {
  const current = state.selected
  if (current && !('images' in current) && !('images' in next) && previewKey(current) === previewKey(next)) return
  if (confirmLeave && !(await confirmLeave())) return
  update({ selected: next })
}
export function showFile(target: FileTarget, path: string, line?: number) {
  void select({ target, path, line })
}
export function showDiff(target: FileTarget, path: string, discard: (path: string) => Promise<boolean>) {
  void select({ target, path, discard })
}
// 不属于会话输出目录的图片（聊天附件、待发送草稿）：直接给 URL，不走 output 接口
export function showImage(url: string, name: string, downloadUrl?: string) {
  void select(imageFile({ url, name, downloadUrl }))
}
export function showImages(images: Gallery['images'], index: number) {
  void select({ images, index })
}
export function showAttachment(id: string, name: string, draft = false) {
  void select({ target: { sessionId: '' }, path: name, attachmentId: id, draft })
}
/** 正在预览的路径，供文件树高亮 */
export function usePreviewPath(target: FileTarget) {
  const { selected } = usePreviewState()
  return selected && !('images' in selected) && fileTargetUrl(selected.target) === fileTargetUrl(target) ? selected.path : undefined
}
export const isOutputImagePath = (path: string) => /\.(png|jpe?g|gif|webp|avif|svg)$/i.test(path)
export function fileReference(href: string) {
  if (!href || href.startsWith('#') || href.startsWith('//')) return null
  if (/^[a-z][a-z\d+.-]*:/i.test(href) && !href.startsWith('file://') && !href.startsWith('sandbox:')) return null
  let value = href
  if (value.startsWith('file://')) {
    try { const url = new URL(value); if (url.hostname && url.hostname !== 'localhost') return null; value = url.pathname + url.hash } catch { return null }
  }
  value = value.replace(/^sandbox:/, '')
  const match = value.match(/(?::(\d+)(?::\d+)?|#L(\d+)(?:C\d+)?(?:-L?\d+)?)$/)
  if (match) value = value.slice(0, match.index)
  try { return { path: decodeURIComponent(value), line: match ? Number(match[1] ?? match[2]) : undefined } } catch { return null }
}
export function FilePreviewHost() {
  const { selected, roomImageUpload } = usePreviewState()
  if (!selected) return null
  if ('images' in selected) return <ImageGallery {...selected} roomImageUpload={roomImageUpload} />
  return <Preview key={previewKey(selected)} {...selected} roomImageUpload={roomImageUpload} />
}

export function useRoomImageUpload(addFile: (file: File) => Promise<void>) {
  const latest = useRef(addFile)
  useLayoutEffect(() => { latest.current = addFile })
  useLayoutEffect(() => {
    const pending = new Map<string, Promise<void>>()
    async function readAndAdd(url: string, name: string) {
      const response = await fetch(url, { mode: 'same-origin' })
      if (!response.ok) throw new Error(`Could not read the image (HTTP ${response.status}).`)
      const blob = await response.blob()
      const mime = baseMimeType(blob.type)
      if (!mime.startsWith('image/')) throw new Error('The preview URL did not return an image.')
      if (state.roomImageUpload !== upload) throw new Error('The Room topic changed. Open the image again to add it.')
      await latest.current(new File([blob], name, { type: mime }))
    }
    const upload: RoomImageUpload = (url, name) => {
      const active = pending.get(url)
      if (active) return active
      const task = readAndAdd(url, name).finally(() => pending.delete(url))
      pending.set(url, task)
      return task
    }
    update({ roomImageUpload: upload })
    return () => { if (state.roomImageUpload === upload) update({ roomImageUpload: undefined }) }
  }, [])
}

function isSameOriginContent(src: string) {
  try {
    const url = new URL(src, location.href)
    return url.origin === location.origin && url.protocol === location.protocol
  } catch {
    return false
  }
}

function AddToRoom({ upload, url, name }: { upload: RoomImageUpload; url: string; name: string }) {
  const [status, setStatus] = useState<'idle' | 'adding' | 'added'>('idle')
  const [error, setError] = useState('')
  useEffect(() => {
    if (status !== 'added') return
    const timer = setTimeout(() => setStatus('idle'), 1800)
    return () => clearTimeout(timer)
  }, [status])
  const add = async () => {
    if (status !== 'idle') return
    setStatus('adding')
    setError('')
    try {
      await upload(url, name)
      setStatus('added')
    } catch (error) {
      setStatus('idle')
      setError(error instanceof Error ? error.message : 'Image upload failed.')
    }
  }
  return <div className={styles.roomImageAction}>
    <button type="button" className={`${modal.secondary} ${styles.viewButton} ${styles.addToRoom}`} aria-disabled={status !== 'idle'} aria-busy={status === 'adding'} onClick={() => void add()}>
      {status === 'adding' ? <LoaderCircle size={14} className={loading.spinner} /> : status === 'added' ? <Check size={14} /> : <Paperclip size={14} />}
      <span aria-live="polite">{status === 'adding' ? 'Adding…' : status === 'added' ? 'Added' : 'Add to Room'}</span>
    </button>
    {error && <p role="alert" className={styles.addImageError}>{error}</p>}
  </div>
}

type ImageNavigation = { index: number; count: number; step: (offset: number) => void }
type PreviewOptions = { onDismiss?: () => void; roomImageUpload?: RoomImageUpload }
function ImageGallery({ images, index: initialIndex, onDismiss, roomImageUpload }: Gallery & PreviewOptions) {
  const [index, setIndex] = useState(initialIndex)
  const item = images[index]
  return <Preview {...('url' in item ? imageFile(item) : item)} onDismiss={onDismiss} roomImageUpload={roomImageUpload}
    navigation={{
      index, count: images.length,
      step: (offset) => setIndex((current) => Math.max(0, Math.min(images.length - 1, current + offset))),
    }} />
}
function formatJson(text: string): string | null {
  try { JSON.parse(text) } catch (error) {
    if (error instanceof SyntaxError) return null
    throw error
  }
  // 只改字符串之外的空白，保留大整数精度、键顺序与原始转义。
  const tokens = text.match(/"(?:[^"\\]|\\.)*"|[^\s{}[\],:]+|[{}[\],:]/g)!
  let depth = 0
  return tokens.map((token, index) => {
    if (token === '{' || token === '[') {
      depth++
      return token + (tokens[index + 1] === '}' || tokens[index + 1] === ']' ? '' : '\n' + '  '.repeat(depth))
    }
    if (token === '}' || token === ']') {
      depth--
      return (tokens[index - 1] === '{' || tokens[index - 1] === '[' ? '' : '\n' + '  '.repeat(depth)) + token
    }
    if (token === ',') return ',\n' + '  '.repeat(depth)
    if (token === ':') return ': '
    return token
  }).join('')
}
function Preview({ target, path, line, attachmentId, image, draft: draftAttachment, discard, onDismiss, roomImageUpload, navigation }: PreviewFile & PreviewOptions & { navigation?: ImageNavigation }) {
  const [selectedMode, setMode] = useState<'diff' | 'file'>()
  const [source, setSource] = useState(!!line)
  const [gallery, setGallery] = useState<Gallery | null>(null)
  // null = fit to the preview; otherwise a multiple of the image's natural size
  const [scale, setScale] = useState<number | null>(null)
  const [natural, setNatural] = useState(0)
  const [imageError, setImageError] = useState(false)
  const [copied, setCopied] = useState(false)
  const imageRef = useRef<HTMLImageElement>(null)
  const frameRef = useRef<HTMLIFrameElement>(null)
  const [dragging, setDragging] = useState(false)
  const drag = useRef<{ id: number; x: number; y: number; left: number; top: number } | null>(null)
  const dragged = useRef(false)
  const imageIndex = navigation?.index
  useLayoutEffect(() => {
    setScale(null)
    setNatural(0)
    setImageError(false)
    setDragging(false)
    drag.current = null
    dragged.current = false
  }, [imageIndex])
  const endDrag = () => { drag.current = null; setDragging(false) }
  const pan = {
    onPointerDown(e: PointerEvent<HTMLDivElement>) {
      if (e.pointerType !== 'mouse' || e.button !== 0 || e.target !== imageRef.current) return
      dragged.current = false
      const box = e.currentTarget
      if (box.scrollWidth <= box.clientWidth && box.scrollHeight <= box.clientHeight) return
      e.preventDefault()
      imageRef.current!.setPointerCapture(e.pointerId)
      drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY, left: box.scrollLeft, top: box.scrollTop }
      setDragging(true)
    },
    onPointerMove(e: PointerEvent<HTMLDivElement>) {
      const start = drag.current
      if (!start || start.id !== e.pointerId) return
      const dx = e.clientX - start.x, dy = e.clientY - start.y
      if (Math.abs(dx) + Math.abs(dy) > 4) dragged.current = true
      e.currentTarget.scrollLeft = start.left - dx
      e.currentTarget.scrollTop = start.top - dy
    },
    onPointerUp: endDrag,
    onPointerCancel: endDrag,
    onLostPointerCapture: endDrag,
  }
  // 可编辑文件直接可输入：null = 没有未保存改动；否则是编辑器文本。
  // base 是开始改动时读到的磁盘内容，保存时交给服务端做冲突检查
  const [draft, setDraft] = useState<string | null>(null)
  const base = useRef('')
  const [saving, setSaving] = useState(false)
  const client = useQueryClient()
  const q = useQuery({ queryKey: attachmentId ? ['attachment', attachmentId] : ['output', target, path], queryFn: () => attachmentId ? api.attachmentPreview(attachmentId) : api.outputFile(target, path), staleTime: 0, retry: false, enabled: !image })
  const hiddenFiles = localStorage.getItem('files:showHidden') === 'true'
  const projectFiles = useQuery({
    queryKey: ['projectFiles', fileTargetUrl(target), 'dir', '', hiddenFiles],
    queryFn: () => api.listProjectFiles(target, '', '', hiddenFiles),
    enabled: 'workspaceId' in target && !!q.data?.editable,
  })
  const writeDisabled = 'workspaceId' in target ? projectFiles.data?.writeDisabled : undefined
  const mode = selectedMode ?? (discard && !q.isPending && (q.isError || q.data?.kind !== 'image') ? 'diff' : 'file')
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 2000)
    return () => clearTimeout(timer)
  }, [copied])
  // Keeps the point under (x, y) in place; flushSync so the next pinch event measures the new size
  const zoomTo = (next: number | null, x?: number, y?: number) => {
    const img = imageRef.current!
    const box = img.parentElement!
    const view = box.getBoundingClientRect()
    if (x === undefined || y === undefined || x < view.left || x > view.right || y < view.top || y > view.bottom) {
      x = view.left + box.clientWidth / 2
      y = view.top + box.clientHeight / 2
    }
    const before = img.getBoundingClientRect()
    flushSync(() => setScale(next === null ? null : Math.min(10, Math.max(0.1, next))))
    const after = img.getBoundingClientRect()
    box.scrollLeft += after.left + (x - before.left) / before.width * after.width - x
    box.scrollTop += after.top + (y - before.top) / before.height * after.height - y
  }
  const currentScale = () => imageRef.current!.getBoundingClientRect().width / imageRef.current!.naturalWidth
  const latest = useRef({ scale, navigation })
  useLayoutEffect(() => { latest.current = { scale, navigation } })
  useEffect(() => {
    const surface = imageRef.current?.closest('dialog')
    if (!natural || !surface) return
    // Trackpad pinch arrives as ctrl+wheel in Chrome / Firefox and as gesture events in Safari
    const wheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return
      e.preventDefault()
      zoomTo(currentScale() * Math.exp(-Math.max(-50, Math.min(50, e.deltaY)) / 100), e.clientX, e.clientY)
    }
    let start = 1
    // iOS 触屏双指同时发 touch 与 gesture 事件，缩放由下面的 touch 处理；gesture 只负责 Mac 触控板
    let touches = 0
    const gestureStart = (e: Event) => { e.preventDefault(); start = currentScale() }
    const gestureChange = (e: Event) => {
      e.preventDefault()
      if (touches) return
      const g = e as Event & { scale: number; clientX: number; clientY: number }
      zoomTo(start * g.scale, g.clientX, g.clientY)
    }
    const gestureEnd = (e: Event) => e.preventDefault()
    // 手机：双指缩放只作用于图片（以双指中点为基点，中点移动时同时平移）；单指交给原生滚动平移，
    // 图片未超出视口时左右滑切换，双击在适应视口与原尺寸间切换
    const box = imageRef.current!.parentElement!
    let pinch: { distance: number; scale: number; x: number; y: number } | null = null
    let swipe: { x: number; y: number } | null = null
    let lastTap = { time: 0, x: 0, y: 0 }
    const spread = (t: TouchList) => ({ distance: Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY), x: (t[0].clientX + t[1].clientX) / 2, y: (t[0].clientY + t[1].clientY) / 2 })
    const touchStart = (e: TouchEvent) => {
      touches = e.touches.length
      if (touches >= 2) {
        e.preventDefault()
        swipe = null
        pinch = { ...spread(e.touches), scale: currentScale() }
      } else if (box.contains(e.target as Node)) {
        swipe = { x: e.touches[0].clientX, y: e.touches[0].clientY }
      }
    }
    const touchMove = (e: TouchEvent) => {
      if (e.touches.length < 2 || !pinch) return
      e.preventDefault()
      const now = spread(e.touches)
      box.scrollLeft -= now.x - pinch.x
      box.scrollTop -= now.y - pinch.y
      pinch.x = now.x
      pinch.y = now.y
      zoomTo(pinch.scale * now.distance / pinch.distance, now.x, now.y)
    }
    const touchEnd = (e: TouchEvent) => {
      touches = e.touches.length
      if (touches) return
      if (pinch) {
        pinch = null
        // 缩到比视口还小时回到适应视口，避免图片缩成一角
        const img = imageRef.current!
        if (img.offsetWidth <= box.clientWidth && img.offsetHeight <= box.clientHeight) zoomTo(null)
        return
      }
      if (!swipe) return
      const { clientX: x, clientY: y } = e.changedTouches[0]
      const dx = x - swipe.x, dy = y - swipe.y
      swipe = null
      const nav = latest.current.navigation
      if (nav && box.scrollWidth <= box.clientWidth && Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) {
        nav.step(dx < 0 ? 1 : -1)
        return
      }
      if (Math.abs(dx) + Math.abs(dy) > 10 || e.target !== imageRef.current) return
      if (e.timeStamp - lastTap.time < 300 && Math.abs(x - lastTap.x) + Math.abs(y - lastTap.y) < 30) {
        // 阻止随后合成的 dblclick，避免与桌面双击处理重复切换
        e.preventDefault()
        lastTap.time = 0
        zoomTo(latest.current.scale === null ? 1 : null, x, y)
      } else {
        lastTap = { time: e.timeStamp, x, y }
      }
    }
    // 包括工具栏与遮罩，避免指针离开图片时缩放整页；不拦截普通滚动。
    surface.addEventListener('wheel', wheel as EventListener, { passive: false, capture: true })
    surface.addEventListener('gesturestart', gestureStart, { passive: false, capture: true })
    surface.addEventListener('gesturechange', gestureChange, { passive: false, capture: true })
    surface.addEventListener('gestureend', gestureEnd, { passive: false, capture: true })
    surface.addEventListener('touchstart', touchStart, { passive: false, capture: true })
    surface.addEventListener('touchmove', touchMove, { passive: false, capture: true })
    surface.addEventListener('touchend', touchEnd, { passive: false, capture: true })
    surface.addEventListener('touchcancel', touchEnd, { passive: false, capture: true })
    return () => {
      surface.removeEventListener('wheel', wheel as EventListener, true)
      surface.removeEventListener('gesturestart', gestureStart, true)
      surface.removeEventListener('gesturechange', gestureChange, true)
      surface.removeEventListener('gestureend', gestureEnd, true)
      surface.removeEventListener('touchstart', touchStart, true)
      surface.removeEventListener('touchmove', touchMove, true)
      surface.removeEventListener('touchend', touchEnd, true)
      surface.removeEventListener('touchcancel', touchEnd, true)
    }
  }, [natural, mode, imageError, imageIndex])
  const dismiss = () => onDismiss ? onDismiss() : update({ selected: null })
  const content = q.data?.content?.replace(/\r\n/g, '\n')
  const dirty = draft !== null
  const edit = (value: string) => {
    if (value === content) return setDraft(null)
    if (draft === null) base.current = q.data!.content!
    setDraft(value)
  }
  const confirmDiscard = async () => !dirty || await dialog.confirm({ title: 'Discard unsaved changes?', message: 'Your edits to this file will be lost.', ok: 'Discard', danger: true }) === true
  const leave = useRef(confirmDiscard)
  useLayoutEffect(() => { leave.current = confirmDiscard })
  useEffect(() => {
    if (onDismiss) return
    confirmLeave = () => leave.current()
    return () => { confirmLeave = null }
  }, [onDismiss])
  const requestClose = async () => { if (await confirmDiscard()) dismiss() }
  const ref = useModal(dismiss, () => {
    if (!dirty) return false
    void requestClose()
    return true
  })
  useLayoutEffect(() => {
    // 切图后聚焦的按钮可能被禁用或卸载，让后续方向键及 Esc 仍留在这个弹窗。
    const surface = ref.current!
    if (imageIndex !== undefined && !surface.contains(document.activeElement)) surface.focus({ preventScroll: true })
  }, [imageIndex, ref])
  const save = async () => {
    if (draft === null || saving || writeDisabled) return
    setSaving(true)
    try {
      // 编辑器内统一为 LF，按原文件换行写回，避免整份文件出现在 diff 里。
      const body = { path: q.data!.path, content: base.current.includes('\r\n') ? draft.replace(/\n/g, '\r\n') : draft }
      try {
        await api.saveProjectFile(target, { ...body, expected: base.current })
      } catch (err) {
        if (!(err instanceof Error) || err.message !== fileContentConflict) throw err
        if (!await dialog.confirm({ title: 'File changed on disk', message: 'It was modified after you started editing, possibly by the agent. Overwrite it with your version?', ok: 'Overwrite', danger: true })) return
        await api.saveProjectFile(target, body)
      }
      await Promise.all(['projectFiles', 'changes', 'diff', 'output'].map((key) => client.invalidateQueries({ queryKey: [key] })))
      setDraft(null)
    } catch (err) {
      await dialog.alert({ title: 'Could not save file', message: (err as Error).message })
    } finally {
      setSaving(false)
    }
  }
  const file: OutputFile | undefined = image ? { path: image.name, name: image.name, size: 0, mime: '', kind: 'image', content: null, truncated: false } : q.data
  const html = !attachmentId && file?.kind === 'text' && /\.html?$/i.test(file.name)
  const json = useMemo(() => file?.kind === 'text' && (/\.json$/i.test(file.name) || /(?:[/+]json)$/.test(file.mime)) && !file.truncated && content !== undefined
    ? formatJson(content) : null, [file?.kind, file?.name, file?.mime, file?.truncated, content])
  const htmlUrl = html ? api.previewUrl(target, file!.path) : undefined
  const url = attachmentId ? api.attachmentUrl(attachmentId) : image?.url ?? api.outputUrl(target, path)
  const downloadUrl = attachmentId ? api.attachmentUrl(attachmentId, true) : image?.downloadUrl ?? image?.url ?? api.outputUrl(target, path, true)
  const relativeToFile = (target: string) => target.startsWith('/') || target.startsWith('~/') ? target : `${file!.path.slice(0, file!.path.lastIndexOf('/') + 1)}${target}`
  const bindHtmlImages = (frame: HTMLIFrameElement) => {
    const doc = frame.contentDocument
    if (!doc) return
    doc.addEventListener('keydown', overlayEscape)
    const isImageLink = (link: HTMLAnchorElement) => /\.(png|jpe?g|gif|webp|avif|svg|bmp|ico)$/i.test(new URL(link.href).pathname)
    const imageUrl = (img: HTMLImageElement) => {
      const link = img.closest<HTMLAnchorElement>('a[href]')
      return link && isImageLink(link) ? link.href : img.currentSrc || img.src
    }
    const imageName = (src: string, fallback: string) => {
      if (!isSameOriginContent(src)) return fallback
      const basename = new URL(src, doc.baseURI).pathname.split('/').pop()
      if (!basename) return fallback
      try { return decodeURIComponent(basename) } catch { return basename }
    }
    // 接管图片链接的默认新窗口行为，报告本身和滚动位置留在下面。
    doc.addEventListener('click', (event) => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.defaultPrevented) return
      const target = event.target as Element
      const link = target.closest<HTMLAnchorElement>('a[href]')
      const img = target.closest<HTMLImageElement>('img')
      if (link ? !isImageLink(link) : !img || img.closest('button, [role="button"]')) return
      const url = link ? link.href : imageUrl(img!)
      const images = [...doc.images]
        .filter((item) => !item.closest('button, [role="button"]') && (!item.closest('a[href]') || isImageLink(item.closest<HTMLAnchorElement>('a[href]')!)))
        .map((item) => {
          const src = imageUrl(item)
          const name = item.alt || 'Image'
          return { url: src, name, uploadName: imageName(src, name) }
        })
        .filter((item, index, items) => item.url && items.findIndex((other) => other.url === item.url) === index)
      let index = images.findIndex((item) => item.url === url)
      if (index < 0) {
        const name = link?.textContent?.trim() || 'Image'
        index = images.push({ url, name, uploadName: imageName(url, name) }) - 1
      }
      event.preventDefault()
      event.stopPropagation()
      setGallery({ images, index })
    }, true)
  }
  const fullPath = discard ? path : file?.path ?? path
  const discardButton = discard && <button className={modal.primary} data-danger onClick={async () => { if (await discard(path)) dismiss() }}>Discard changes</button>
  const body = <>
    <header className={modal.head}>
      <strong className={`${modal.title} ${styles.fileTitle}`}>{!image && !attachmentId && <span className={styles.fileDir}>{fullPath.slice(0, fullPath.lastIndexOf('/') + 1)}</span>}{file?.name ?? (attachmentId ? path : fullPath.slice(fullPath.lastIndexOf('/') + 1))}</strong>
      {navigation && navigation.count > 1 && <div className={styles.imageNavigation}>
        <button className={`${modal.secondary} ${styles.viewButton}`} disabled={navigation.index === 0} onClick={() => navigation.step(-1)} aria-label="Previous image" title="Previous image (←)"><ChevronLeft size={16} /></button>
        <span aria-live="polite">{navigation.index + 1} / {navigation.count}</span>
        <button className={`${modal.secondary} ${styles.viewButton}`} disabled={navigation.index === navigation.count - 1} onClick={() => navigation.step(1)} aria-label="Next image" title="Next image (→)"><ChevronRight size={16} /></button>
      </div>}
      {discard && !q.isPending && !dirty && <button className={`${modal.secondary} ${styles.viewButton}`} onClick={() => setMode(mode === 'diff' ? 'file' : 'diff')}>{mode === 'diff' ? 'File' : 'Diff'}</button>}
      {mode === 'file' && (file?.kind === 'markdown' || html || json !== null) && !dirty && <button className={`${modal.secondary} ${styles.viewButton}`} onClick={() => setSource(!source)}>{source ? 'Preview' : 'Source'}</button>}
      {mode === 'file' && file?.kind === 'image' && natural > 0 && !imageError && <div className={styles.zoomControls}>
        <button className={`${modal.secondary} ${styles.viewButton}`} onClick={() => zoomTo(currentScale() / 1.25)} aria-label="Zoom out">−</button>
        <button className={`${modal.secondary} ${styles.viewButton} ${styles.zoomValue}`} onClick={() => zoomTo(null)} title="Fit image">{scale === null ? 'Fit' : `${Math.round(scale * 100)}%`}</button>
        <button className={`${modal.secondary} ${styles.viewButton}`} onClick={() => zoomTo(currentScale() * 1.25)} aria-label="Zoom in">+</button>
      </div>}
      {roomImageUpload && !draftAttachment && mode === 'file' && file?.kind === 'image' && isSameOriginContent(url) &&
        <AddToRoom key={`${imageIndex}:${url}`} upload={roomImageUpload} url={url} name={image?.uploadName ?? file.name} />}
      {file?.kind === 'image' && <a className={`${modal.close} ${styles.headerDownload}`} href={downloadUrl} download={file.name} aria-label="Download"><Download size={18} /></a>}
      <button className={modal.close} onClick={() => void requestClose()} aria-label="Close">×</button>
    </header>
    {mode === 'diff' && <>
      <div className={styles.content}><DiffBody target={target} path={path} /></div>
      <footer className={`${modal.actions} ${styles.footer}`}>
        {discardButton}
      </footer>
    </>}
    {mode === 'file' && <><div className={`${styles.content} ${file?.kind === 'image' ? styles.imageContent : ''}`} onClick={(e) => { if (navigation && e.target === e.currentTarget) dismiss() }}>
      {q.error && <p role="alert">{q.error.message}</p>}
      {!file && !q.error && <p>Loading…</p>}
      {file && <>
        {file.kind === 'image' && <>{imageError ? <p>Image preview unavailable. Download the file to open it.</p> : <div key={imageIndex} className={styles.image} {...pan} data-dragging={dragging || undefined} onClickCapture={(e) => { if (dragged.current) { dragged.current = false; e.preventDefault(); e.stopPropagation() } }} onClick={(e) => { if (navigation && e.target === e.currentTarget) dismiss() }}><img ref={imageRef} draggable={false} style={scale === null ? undefined : { width: natural * scale, maxWidth: 'none', maxHeight: 'none' }} src={url} alt={file.name} onLoad={(e) => setNatural(e.currentTarget.naturalWidth)} onDoubleClick={(e) => zoomTo(scale === null ? 1 : null, e.clientX, e.clientY)} onError={() => setImageError(true)} /></div>}</>}
        {file.kind === 'pdf' && <><object className={styles.pdf} data={url} type="application/pdf"><p>PDF preview is unavailable on this device.</p></object></>}
        {file.kind === 'audio' && <audio controls src={url} />}
        {file.kind === 'video' && <video className={styles.video} controls src={url} />}
        {html && !source && !dirty && <iframe ref={frameRef} key={q.dataUpdatedAt} className={styles.html} src={htmlUrl} title={file.name} onLoad={(e) => bindHtmlImages(e.currentTarget)} />}
        {file.content !== null && (!html || source || dirty) && <>
          {file.kind === 'markdown' && !source && !dirty ? <div className={styles.markdown}><Markdown remarkPlugins={[remarkGfm]} urlTransform={(value) => fileReference(value) ? (attachmentId ? '' : value) : defaultUrlTransform(value)} components={{ code: ({ className, children }) => {
            const language = /language-([^\s]+)/.exec(className ?? '')?.[1]
            return language ? <PreviewCode text={String(children)} language={language} /> : <code className={className}>{children}</code>
          }, table: ({ node: _, ...props }) => <div className={styles.table}><table {...props} /></div>, img: ({ src, alt }) => { const f = fileReference(src ?? ''); return <img src={!attachmentId && f ? api.outputUrl(target, relativeToFile(f.path)) : src || undefined} alt={alt} loading="lazy" /> }, a: ({ href, children }) => <a href={href || undefined} onClick={(e) => { const f = fileReference(href ?? ''); if (!attachmentId && f) { e.preventDefault(); showFile(target, relativeToFile(f.path), f.line) } }} target="_blank" rel="noreferrer">{children}</a> }}>{file.content}</Markdown></div> : json !== null && !source && !dirty ? <CodeView key="json-preview" className={styles.code} text={json} path={file.name} mime={file.mime} /> : <CodeView key="source" className={styles.code} text={content!} path={file.name} mime={file.mime} line={line} editable={!!file.editable && !writeDisabled} dirty={dirty} onChange={edit} onSave={() => void save()} />}
          {file.truncated && <p>Showing the first 512 KiB. Download for the complete file.</p>}
        </>}
        {file.kind === 'directory' && <p>This path points to a folder.</p>}
        {file.kind === 'binary' && <p>No inline preview for this file. Download a copy to open it.</p>}
      </>}
    </div>
    {file?.editable && writeDisabled && <p className={styles.writeDisabled}>{writeDisabled}</p>}
    {file && dirty && <footer className={`${modal.actions} ${styles.footer}`}>
      <button className={modal.secondary} onClick={() => { void confirmDiscard().then((ok) => { if (ok) { setDraft(null); void q.refetch() } }) }}>Cancel</button>
      <button className={modal.primary} onClick={() => void save()} disabled={saving || !!writeDisabled}>{saving ? 'Saving…' : 'Save'}</button>
    </footer>}
    {file && !dirty && file.kind !== 'directory' && <footer className={`${modal.actions} ${styles.footer}`}>
      {file.kind === 'image' && discardButton}
      {html && <a className={`${modal.secondary} ${styles.action}`} href={htmlUrl} target="_blank" rel="noreferrer">Open in new tab</a>}
      {file.content !== null && <button className={`${modal.secondary} ${styles.copyButton}`} onClick={() => { void navigator.clipboard.writeText(file.content!).then(() => setCopied(true)) }}>{copied ? <Check size={14} /> : <Copy size={14} />}{copied ? 'Copied' : 'Copy text'}</button>}
      <a className={`${modal.secondary} ${styles.action}`} onClick={dismiss} href={downloadUrl} download={file.name}>Download</a>
    </footer>}
    </>}
  </>
  const preview = <dialog ref={ref} className={`${modal.dialog} ${styles.preview} ${mode === 'file' && file?.kind === 'image' ? styles.imagePreview : ''}`} onClick={(e) => { if (e.target === ref.current) void requestClose() }} onKeyDown={(e) => {
      if (!navigation || e.altKey || e.ctrlKey || e.metaKey || !['ArrowLeft', 'ArrowRight'].includes(e.key)) return
      e.preventDefault()
      navigation.step(e.key === 'ArrowLeft' ? -1 : 1)
    }} aria-label={navigation ? 'Image preview' : 'File preview'}>{body}</dialog>
  return <>{preview}{gallery && <ImageGallery {...gallery} roomImageUpload={roomImageUpload} onDismiss={() => {
    setGallery(null)
    // Android Chrome：图片弹窗 showModal 期间报告 iframe 为 inert，关闭后 iframe 的滚动命中区域不刷新，滑动落到外层页面（下拉触发整页刷新）。
    // 等图片弹窗从 DOM 移除后把 iframe 隐藏两帧再恢复，迫使重建；在 close 当下做或只隐藏一帧，真机验证均无效
    setTimeout(() => {
      const frame = frameRef.current
      if (!frame) return
      frame.style.visibility = 'hidden'
      requestAnimationFrame(() => requestAnimationFrame(() => { frame.style.visibility = '' }))
    })
  }} />}</>
}

function DiffBody({ target, path }: { target: FileTarget; path: string }) {
  const q = useQuery({ queryKey: ['diff', target, path], queryFn: () => api.fileDiff(target, path), staleTime: 0, retry: false })
  if (q.error) return <p role="alert">Can’t load changes right now. <button type="button" className={modal.secondary} onClick={(e) => {
    e.currentTarget.closest('dialog')?.focus()
    void q.refetch()
  }}>Try again</button></p>
  if (!q.data) return <p>Loading…</p>
  if (q.data.binary) return <p>Binary file; no inline diff.</p>
  if (q.data.tooLarge) return <p>File too large to diff (over 512 KB).</p>
  if (q.data.original === q.data.current) return <p>No differences</p>
  return <CodeDiff className={styles.code} original={q.data.original} current={q.data.current} path={path} />
}
