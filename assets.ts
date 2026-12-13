import { readFileSync, readdirSync } from 'node:fs'

// 只公开构建产物。不要把客户端提交的路径拼入文件系统调用。
const types = { html: 'text/html', js: 'text/javascript', css: 'text/css', svg: 'image/svg+xml', md: 'text/plain' }
export function bundle() {
  const root = new URL('./dist/', import.meta.url)
  const files = new Map<string, { type: string; content: Buffer }>()
  const add = (file: string) => {
    const ext = file.split('.').at(-1) as keyof typeof types
    files.set('/' + file, { type: types[ext], content: readFileSync(new URL(file, root)) })
  }
  for (const file of ['index.html', 'brand.svg', 'THIRD-PARTY-NOTICES.md']) add(file)
  for (const item of readdirSync(new URL('assets/', root), { withFileTypes: true })) {
    if (item.isFile() && /^[a-zA-Z0-9_-]+\.(js|css)$/.test(item.name)) add('assets/' + item.name)
  }
  return files
}
