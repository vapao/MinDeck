export type UploadFile = { path: string; file: File }

async function collect(entry: FileSystemEntry, parent: string, files: UploadFile[]) {
  const path = parent + entry.name
  if (entry.isFile) {
    const file = await new Promise<File>((ok, fail) => (entry as FileSystemFileEntry).file(ok, fail))
    files.push({ path, file })
    return
  }
  const reader = (entry as FileSystemDirectoryEntry).createReader()
  while (true) {
    const children = await new Promise<FileSystemEntry[]>((ok, fail) => reader.readEntries(ok, fail))
    if (!children.length) return
    for (const child of children) await collect(child, path + '/', files)
  }
}

export async function droppedProjectFiles(data: DataTransfer): Promise<UploadFile[]> {
  // 浏览器在 drop 回调结束后保护 DataTransfer，先同步取出所有句柄。
  const entries = Array.from(data.items).filter(item => item.kind === 'file').map(item => item.webkitGetAsEntry?.())
  if (!entries.length || entries.some(entry => !entry)) return Array.from(data.files, file => ({ path: file.name, file }))
  const files: UploadFile[] = []
  for (const entry of entries) if (entry) await collect(entry, '', files)
  return files
}
