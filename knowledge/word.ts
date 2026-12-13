import { createRequire } from 'node:module'
import type { SaxesTagNS } from 'saxes'
import { Problem } from '../platform/validation.ts'
import { archive } from './archive.ts'

const word = new Set([
  'http://schemas.openxmlformats.org/wordprocessingml/2006/main',
  'http://purl.oclc.org/ooxml/wordprocessingml/main',
])
const packageNs = 'http://schemas.openxmlformats.org/package/2006/'
const mainType = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml'
const xml = createRequire(import.meta.url)

function check(value: unknown): asserts value {
  if (!value) throw new Error('Unsupported Word document')
}

type Visitor = {
  open: (tag: SaxesTagNS, depth: number) => void
  close?: (tag: SaxesTagNS, depth: number) => void
  text?: (value: string) => void
}

function visit(content: string, visitor: Visitor) {
  let SaxesParser: typeof import('saxes').SaxesParser
  try { SaxesParser = xml('saxes').SaxesParser }
  catch { throw new Problem(503, 'PARSER_MISSING', 'Word 解析组件未就绪，请联系部署管理员。') }
  const parser = new SaxesParser({ xmlns: true })
  let depth = 0
  let events = 0
  let attributes = 0
  parser.on('doctype', () => check(false))
  parser.on('processinginstruction', () => check(false))
  parser.on('xmldecl', decl => check(!decl.encoding || /^utf-8$/i.test(decl.encoding)))
  parser.on('attribute', () => check(++attributes <= 128))
  parser.on('opentag', tag => {
    attributes = 0
    check(++depth <= 96 && ++events <= 120000)
    visitor.open(tag, depth)
  })
  parser.on('closetag', tag => { visitor.close?.(tag, depth); depth-- })
  if (visitor.text) {
    parser.on('text', visitor.text)
    parser.on('cdata', visitor.text)
  }
  parser.write(content).close()
}

function verify(parts: ReturnType<typeof archive>) {
  let main = false
  let linked = false
  check(parts.has('[Content_Types].xml') && parts.has('word/document.xml') && parts.has('_rels/.rels'))
  let bytes = 0
  for (const [name, read] of parts) {
    if (name === 'word/document.xml') continue
    const content = read()
    bytes += content.length
    check(bytes <= 1024 * 1024)
    const types = name === '[Content_Types].xml'
    visit(content, {
      open({ uri, local, attributes }, depth) {
        check(uri === packageNs + (types ? 'content-types' : 'relationships') && depth <= 2)
        if (depth === 1) return check(local === (types ? 'Types' : 'Relationships'))
        if (types) {
          const type = attributes.ContentType?.value
          check((local === 'Override' || local === 'Default') && type && !/macro|vba|activex|oleObject/i.test(type))
          if (attributes.PartName?.value === '/word/document.xml') {
            check(!main && local === 'Override' && type === mainType)
            main = true
          }
        } else {
          const target = attributes.Target?.value
          const type = attributes.Type?.value
          check(local === 'Relationship' && target && type)
          if ((attributes.TargetMode && attributes.TargetMode.value !== 'Internal') ||
              /[:\\]|^\/\//.test(target) || /\/(?:vbaProject|oleObject|package|aFChunk)$/i.test(type)) {
            throw new Problem(400, 'INVALID_DOCUMENT', 'Word 文档含外部链接或嵌入对象，请移除后重试。')
          }
          if (name === '_rels/.rels' && type.endsWith('/officeDocument')) {
            check(!linked && /^\/?word\/document\.xml$/.test(target))
            linked = true
          }
        }
      },
    })
  }
  check(main && linked)
}

// Only gather WordprocessingML text nodes inside the main document body.
// Do not traverse links or interpret fields, images, metadata or HTML.
export function wordText(data: Buffer): string {
  const parts = archive(data)
  verify(parts)
  const chunks: string[] = []
  let found = false
  let body = false
  let text = false
  let skip = 0
  visit(parts.get('word/document.xml')!(), {
    open({ uri, local }, depth) {
      if (depth === 1) return check(word.has(uri) && local === 'document')
      if (skip) return
      check(!text)
      if (!word.has(uri)) {
        if (local === 'Fallback') skip = depth
        return
      }
      if (local === 'body') {
        check(depth === 2 && !found)
        found = body = true
      }
      if (!body) return
      if (['drawing', 'pict'].includes(local)) skip = depth
      if (['ins', 'del', 'moveFrom', 'moveTo', 'vanish', 'webHidden', 'altChunk', 'object',
        'fldSimple', 'instrText', 'fldChar'].includes(local)) {
        throw new Problem(400, 'INVALID_DOCUMENT', 'Word 文档含修订、隐藏文字或动态域，请先保存为干净的正文版本。')
      }
      if (local === 't') text = true
      if (local === 'br' || local === 'cr') chunks.push('\n')
      if (local === 'tab') chunks.push('\t')
      if (local === 'noBreakHyphen') chunks.push('\u2011')
    },
    text(value) { if (text) chunks.push(value) },
    close({ uri, local }, depth) {
      if (skip) {
        if (skip === depth) skip = 0
        return
      }
      if (!word.has(uri) || !body) return
      if (local === 'body') body = false
      if (local === 't') text = false
      if (local === 'p') chunks.push('\n')
      if (local === 'tc' || local === 'tr') {
        if (chunks.at(-1) === (local === 'tc' ? '\n' : '\t')) chunks.pop()
        chunks.push(local === 'tc' ? '\t' : '\n')
      }
    },
  })
  check(found)
  return chunks.join('')
}
