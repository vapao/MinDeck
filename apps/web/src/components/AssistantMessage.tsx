import { createContext, useContext, useRef, useState, type ComponentProps, type MouseEvent } from 'react'
import { ArrowRight, Check, Copy } from 'lucide-react'
import Markdown, { defaultUrlTransform } from 'react-markdown'
import { api } from '../api'
import { navigate } from '../router'
import { fileReference, isOutputImagePath, showFile, showImages } from './FilePreview'
import remarkDirective from 'remark-directive'
import remarkGfm from 'remark-gfm'
import { fillComposer } from '../session/drafts'
import styles from './AssistantMessage.module.css'

type MdNode = { type: string; name?: string; value?: string; url?: string; attributes?: Record<string, string | null | undefined> | null; children?: MdNode[]; data?: object; position?: { start: { offset?: number }; end: { offset?: number } } }

/** Codex 回复里的 :codex-file-citation / :codex-followup 指令：引用转成文件链接，后续建议转成按钮；
 * 其它指令（含正文里被误认的 a:b）还原成原文，避免吞字 */
function codexDirectives() {
  return (tree: MdNode, file: { value: unknown }) => {
    const source = String(file.value)
    const walk = (node: MdNode) => {
      node.children = node.children?.map((child): MdNode => {
        if (!child.type.endsWith('Directive')) {
          walk(child)
          return child
        }
        const attrs = child.attributes ?? {}
        if (child.name === 'codex-file-citation' && attrs.path) {
          const place = [attrs.sheet, attrs.range].filter(Boolean).join('!')
          const lines = [attrs.line_range_start, attrs.line_range_end].filter(Boolean).join('-')
          // 行号拼成 path:行 交给 fileReference，预览直接跳到起始行
          const url = attrs.line_range_start ? `${attrs.path}:${attrs.line_range_start}` : attrs.path
          return { type: 'link', url, children: [{ type: 'text', value: `${attrs.path.split('/').pop()}${lines ? `:${lines}` : ''}${place ? ` · ${place}` : ''}` }] }
        }
        if (child.name === 'codex-followup' && attrs.prompt) {
          walk(child)
          return { type: 'followup', children: child.children, data: { hName: 'button', hProperties: { type: 'button', dataFollowup: attrs.prompt } } }
        }
        const raw: MdNode = { type: 'text', value: source.slice(child.position!.start.offset, child.position!.end.offset) }
        return child.type === 'textDirective' ? raw : { type: 'paragraph', children: [raw] }
      })
    }
    walk(tree)
  }
}

function visualizeReferences() {
  return (tree: MdNode, file: { value: unknown }) => {
    const source = String(file.value)
    const walk = (node: MdNode) => {
      if (node.type === 'paragraph' && node.position) {
        // 只认独立成段的内容引用；从原文读取，避免路径里的 Markdown 字符改变 JSON。
        const raw = source.slice(node.position.start.offset, node.position.end.offset).trim()
        const match = raw.match(/^\uE200visualize\uE202([^\uE201]*)\uE201$/)
        if (match) {
          let value: unknown
          try { value = JSON.parse(match[1]) } catch { return }
          if (!value || typeof value !== 'object' || !('path' in value) || typeof value.path !== 'string') return
          const ref = fileReference(value.path)
          if (!ref || !/\.html?$/i.test(ref.path)) return
          node.children = [{ type: 'link', url: value.path, children: [{ type: 'text', value: ref.path.split('/').pop()! }] }]
          return
        }
      }
      node.children?.forEach(walk)
    }
    walk(tree)
  }
}

const plugins = [remarkGfm, remarkDirective, codexDirectives, visualizeReferences]
const components = {
  pre({ node, ...props }: ComponentProps<'pre'> & { node?: unknown }) {
    void node
    return <CodeBlock {...props} />
  },
  // 表格外包一层：圆角 + 外框 + 横向滚动都挂在包裹层上，table 本身只管格子线
  table({ node, ...props }: ComponentProps<'table'> & { node?: unknown }) {
    void node
    return (
      <div className={styles.table}>
        <table {...props} />
      </div>
    )
  },
}

/** 代码块右上角挂一个复制按钮；文本直接取渲染后的 textContent，不用再从 AST 里拼 */
function CodeBlock(props: ComponentProps<'pre'>) {
  const pre = useRef<HTMLPreElement>(null)
  const [copied, setCopied] = useState(false)
  const copy = async () => {
    await navigator.clipboard.writeText(pre.current!.textContent ?? '')
    setCopied(true)
    setTimeout(() => setCopied(false), 1500)
  }
  return (
    <div className={styles.code}>
      <pre ref={pre} {...props} />
      <button type="button" className={styles.copy} onClick={copy} aria-label="Copy code" title="Copy">
        {copied ? <Check size={13} /> : <Copy size={13} />}
      </button>
    </div>
  )
}

/** 整条消息复制原文（Markdown），方便转贴给别的会话；样式由调用方给 */
export function CopyMessage({ text, className }: { text: string; className: string }) {
  const [copied, setCopied] = useState(false)
  const copy = async () => {
    await navigator.clipboard.writeText(text)
    setCopied(true)
    setTimeout(() => setCopied(false), 1500)
  }
  return (
    <button type="button" className={className} onClick={copy} title="Copy this message" aria-label={copied ? 'Copied' : 'Copy this message'}>
      {copied ? <Check size={12} /> : <Copy size={12} />} <span>{copied ? 'Copied' : 'Copy'}</span>
    </button>
  )
}

type Props = { text: string; streaming: boolean; sessionId: string; draftKey?: string }
const InsideLink = createContext(false)

function MessageImage({ src, alt, sessionId, open }: { src?: string; alt?: string; sessionId: string; open: (event: MouseEvent<HTMLAnchorElement>) => void }) {
  const insideLink = useContext(InsideLink)
  const file = fileReference(src ?? '')
  if (!file) return <img src={src} alt={alt} loading="lazy" />
  const url = api.outputUrl({ sessionId }, file.path)
  const image = <img src={url} alt={alt} loading="lazy" style={{ maxHeight: 240 }} />
  return insideLink ? image : <a href={url} data-image-path={file.path} onClick={open}>{image}</a>
}

// 不带发送者 / 时间头部：一轮的落款（TurnRow）已经记了时间，回复段落直接接在用户消息后
export function AssistantMessage({ text, streaming, sessionId, draftKey = sessionId }: Props) {
  const body = useRef<HTMLDivElement>(null)
  const target = { sessionId }
  const openImage = (event: MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault()
    // 从已渲染的链接取顺序，Markdown 引用、表格和指令生成的链接也沿用同一顺序。
    const links = Array.from(body.current!.querySelectorAll<HTMLAnchorElement>('a[data-image-path]'))
    showImages(links.map((link) => ({ target, path: link.dataset.imagePath! })), links.indexOf(event.currentTarget))
  }
  return (
    <div className={styles.row}>
      <div ref={body} className={styles.body} data-streaming={streaming || undefined}>
        <Markdown remarkPlugins={plugins} urlTransform={(url) => fileReference(url) || url.startsWith('session:') ? url : defaultUrlTransform(url)} components={{ ...components,
          button: ({ node, children, ...props }: ComponentProps<'button'> & { node?: unknown; 'data-followup'?: string }) => {
            void node
            const prompt = props['data-followup']
            if (!prompt) return <button {...props}>{children}</button>
            return <button type="button" className={styles.followup} title={prompt} onClick={() => fillComposer(draftKey, prompt)}>{children}<ArrowRight size={13} /></button>
          },
          a: ({ href, children }) => {
            const label = <InsideLink value>{children}</InsideLink>
            // [标题](session:ID)：编排会话引用别的会话，点了进会话页
            const session = href?.match(/^session:([\w-]+)$/)?.[1]
            if (session) return <a href={`/s/${session}`} onClick={(e) => { e.preventDefault(); navigate(`/s/${session}`) }}>{label}</a>
            const file = fileReference(href ?? '')
            if (!file) return <a href={href} target="_blank" rel="noreferrer">{label}</a>
            const url = api.outputUrl(target, file.path)
            if (isOutputImagePath(file.path)) return <a href={url} data-image-path={file.path} onClick={openImage}>
              {label}<img src={url} alt="" loading="lazy" style={{ display: 'block', maxHeight: 240 }} />
            </a>
            return <a href={url} onClick={(e) => { e.preventDefault(); showFile(target, file.path, file.line) }}>{label}</a>
          },
          img: ({ src, alt }) => <MessageImage src={src} alt={alt} sessionId={sessionId} open={openImage} />,
        }}>{text}</Markdown>
      </div>
    </div>
  )
}
