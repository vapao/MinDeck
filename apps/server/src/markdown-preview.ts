export function markdownPreview(markdown: string): string {
  const plain = markdown.replace(/^[ \t]*(?:`{3,}|~{3,}).*$/gm, '')
    .replace(/^[ \t]*-{3,}[ \t]*$/gm, '')
    .replace(/^[ \t]*(?:#{1,6}|>|[-*+]|\d+[.)])\s+/gm, '')
    .replace(/!?\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/(\*{1,3}|~~|`+)(.+?)\1/g, '$2')
    .replace(/(?<!\w)(_{1,3})(.+?)\1(?!\w)/g, '$2')
    .replace(/\s+/g, ' ').trim();
  const characters = Array.from(plain);
  return characters.length > 120 ? characters.slice(0, 119).join('') + '…' : plain;
}
