import type { StreamItem } from './useSessionStream'

export type ToolItem = Extract<StreamItem, { kind: 'tool' }>
export type Entry =
  | StreamItem
  | { kind: 'tools'; key: string; items: ToolItem[] }

export function layout(items: StreamItem[]): Entry[] {
  const out: Entry[] = []
  for (const it of items) {
    const last = out[out.length - 1]
    if (it.kind !== 'tool') out.push(it)
    else if (last?.kind === 'tools') last.items.push(it)
    else out.push({ kind: 'tools', key: `g${it.key}`, items: [it] })
  }
  return out
}
