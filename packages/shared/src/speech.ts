import { fromMarkdown } from 'mdast-util-from-markdown';

type MarkdownNode = { type: string; value?: string; children?: MarkdownNode[] };

export function cleanSpeechText(markdown: string): string {
  function read(node: MarkdownNode): string {
    switch (node.type) {
      case 'inlineCode': {
        const code = node.value ?? '';
        if (/^(?:~?\/|\.\.?\/|[A-Za-z]:\\)/.test(code) && !/:\/\//.test(code)) return code.split(/[/\\]/).at(-1) ?? '';
        return code.length <= 100 ? code : '';
      }
      case 'text': return node.value ?? '';
      case 'break': return '\n';
      case 'html': return (node.value ?? '').replace(/<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1>|<[^>]+>/gi, '');
      case 'code': case 'image': case 'imageReference': case 'definition': return '';
      default: {
        const children = node.children?.map(read).join('') ?? '';
        return ['heading', 'paragraph', 'listItem', 'blockquote'].includes(node.type) ? children + '\n\n' : children;
      }
    }
  }
  return read(fromMarkdown(markdown))
    .replace(/(?:https?:\/\/|www\.)[^\s<>，。！？；、）]+/gi, '')
    .replace(/(?<![\p{L}\p{N}_.~\/-])(?:[\p{L}\p{N}_.~-]*\/){2,}([\p{L}\p{N}_.@~-]+)(?::\d+)?/gu, '$1')
    .split(/\n\s*\n/).map(p => p.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n\n');
}

export function canSummarizeSpeech(cleanText: string): boolean {
  return Array.from(cleanText).length >= 250;
}
