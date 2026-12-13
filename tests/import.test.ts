import { preview } from '../knowledge/parse.ts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { crc32, deflateRawSync } from 'node:zlib'
import { parseDocument } from '../knowledge/import.ts'
import { Problem } from '../platform/validation.ts'

const encode = (s: string) => Buffer.from(s).toString('base64')
const invalid = { code: 'INVALID_DOCUMENT', status: 400 }
const large = { code: 'DOCUMENT_TOO_LARGE', status: 413 }
const docx = (file: Buffer) => parseDocument('入职说明.docx', file.toString('base64'))

test('UTF-8 文档只保留正文，不展开 HTML、链接或表格公式', () => {
  const text = '表头,说明\n=2+2,<i>示例</i>\n[链接](https://example.test)'
  for (const ext of ['TXT', 'MD', 'markdown', 'Csv']) {
    assert.deepEqual(parseDocument('培训.2026.' + ext, encode('\ufeff' + text.replaceAll('\n', '\r\n') + '\r')),
      { title: '培训.2026', sections: [text] })
  }
})

test('优先在段落边界切分，保留全文，长行与文件名都不会截断代理对', () => {
  const sample = '入'.repeat(6021) + '\n' + '甲'.repeat(11999) + '🚗' + '乙'.repeat(61000)
  const { title, sections } = parseDocument('早'.repeat(105) + '🌲.txt', encode(sample))
  assert.equal(title, '早'.repeat(105))
  assert.equal(sections[0], '入'.repeat(6021) + '\n')
  assert.equal(sections[1], '甲'.repeat(11999))
  assert.equal(sections.join(''), sample)
  assert.ok(sections.every(x => x.isWellFormed() && x.trim().length && x.length <= 12000))
  const longest = '甲'.repeat(120000)
  assert.equal(parseDocument('内容.txt', encode(longest)).sections.join(''), longest)
  assert.throws(() => parseDocument('内容.txt', encode(longest + '甲')), large)
})

test('输入限额、编码和文件名同时在服务端校验，错误不包含原文', () => {
  for (const filename of ['../人事.txt', 'f\\a.txt', '.md', 'a.pdf', 'a.zip', 'a\u202etxt.md', 'a.docm', 'a.doc']) {
    assert.throws(() => parseDocument(filename, encode('机密')), invalid)
  }
  for (const data of ['', 'AB==', 'a=b', 'AA== ', 'AA', '/w==', encode('机密\0'), encode('\n\t')]) {
    assert.throws(() => parseDocument('内容.txt', data), e =>
      e instanceof Problem && e.status === 400 && !e.message.includes('机密'))
  }
  for (const overflow of [1, 2]) {
    assert.throws(() => parseDocument('内容.txt', Buffer.alloc(2 ** 21 + overflow).toString('base64')), large)
  }
})

// In-memory archives only. The fixtures do not depend on Word, a zip binary or
// third-party example files. A single entry can lie about its expanded size.
type Entry = [name: string, text: string, declared?: number]
function zip(entries: Entry[], method = 8) {
  const data: Buffer[] = []
  const index: Buffer[] = []
  let offset = 0
  for (const [name, text, declared] of entries) {
    const path = Buffer.from(name)
    const raw = Buffer.from(text)
    const content = method === 8 ? deflateRawSync(raw) : raw
    const head = Buffer.alloc(30)
    head.writeUInt32LE(0x04034b50)
    head.writeUInt16LE(20, 4)
    head.writeUInt16LE(method, 8)
    head.writeUInt32LE(crc32(raw), 14)
    head.writeUInt32LE(content.length, 18)
    head.writeUInt32LE(declared ?? raw.length, 22)
    head.writeUInt16LE(path.length, 26)
    data.push(head, path, content)
    const entry = Buffer.alloc(46)
    entry.writeUInt32LE(0x02014b50)
    head.copy(entry, 6, 4, 30)
    entry.writeUInt32LE(offset, 42)
    index.push(entry, path)
    offset += head.length + path.length + content.length
  }
  const central = Buffer.concat(index)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(central.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...data, central, end])
}

const types = '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
  '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'
const links = '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  '<Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'
const main = (body: string) => '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
  '<w:body>' + body + '</w:body></w:document>'
const para = (text: string) => '<w:p><w:r><w:t>' + text + '</w:t></w:r></w:p>'
const entries = (body: string, declared?: number): Entry[] => [
  ['[Content_Types].xml', types], ['_rels/.rels', links], ['word/document.xml', body, declared],
]

test('DOCX 读取段落、表格、换行与 XML 转义，只提取正文', () => {
  const body = main(para('试用期 &amp; 转正') + '<w:p><w:r><w:t>流程</w:t><w:br/><w:t>说明</w:t></w:r></w:p>' +
    '<w:tbl><w:tr><w:tc>' + para('城市') + '</w:tc><w:tc>' + para('北京') + '</w:tc></w:tr></w:tbl>')
  for (const method of [0, 8]) {
    const archive = zip([...entries(body), ['word/header1.xml', '忽略页眉']], method)
    assert.deepEqual(docx(archive), { title: '入职说明', sections: ['试用期 & 转正\n流程\n说明\n城市\t北京'] })
  }
})

test('DOCX 拒绝外部关系、宏、修订、动态域、实体、错误命名空间、畸形与深度超限 XML', () => {
  const body = main(para('机密'))
  const external = links.replace('Target="word/document.xml"', 'TargetMode="External" Target="https://example.test"')
  const deep = main('<w:p>'.repeat(130) + para('机密') + '</w:p>'.repeat(130))
  for (const data of [
    [...entries(body), ['word/_rels/document.xml.rels', external] as Entry],
    [...entries(body), ['word/vbaProject.bin', 'invalid'] as Entry],
    [...entries(body), ['word/embeddings/file', 'invalid'] as Entry],
    entries('<!DOCTYPE foo [<!ENTITY d SYSTEM "file:///forbidden">]>' + body),
    entries(main('<w:ins>' + para('机密') + '</w:ins>')),
    entries(main('<w:instrText>INCLUDETEXT</w:instrText>' + para('机密'))),
    entries(body.replace('wordprocessingml', 'not-docx')), entries(body.slice(0, -2)), entries(deep),
  ]) assert.throws(() => docx(zip(data)), invalid)
})

test('DOCX 拒绝损坏、重复、路径穿越、加密与虚假展开大小，不能部分导入', () => {
  const parts = entries(main(para('机密')))
  const broken = zip(parts, 0)
  broken[broken.indexOf('机密')] ^= 1
  const encrypted = zip(parts)
  encrypted[6] |= 1
  const bomb = zip(entries(main(para('A'.repeat(5 * 1024 * 1024))), 1000))
  for (const data of [
    broken, encrypted, bomb, zip(parts, 3), zip([...parts, parts[2]]), zip(parts.slice(1)),
    zip([...parts, ['../outside.xml', 'invalid']]), zip(parts).subarray(0, -2), Buffer.from('BAD'),
    zip(entries(main(para('机密')), 20 * 1024 * 1024)),
  ]) assert.throws(() => docx(data), invalid)
})

test('Word 解析与服务线程隔离，限制同时运行数量，取消后释放名额并保留格式错误', async () => {
  const file = zip(entries(main(para('合成制度')))).toString('base64')
  const stop = new AbortController()
  const run = (signal = new AbortController().signal) => preview('制度.docx', file, signal)
  const first = run(stop.signal)
  const second = run()
  await assert.rejects(run(), { status: 429, code: 'PARSER_BUSY' })
  stop.abort()
  await assert.rejects(first, { code: 'PARSE_FAILED' })
  assert.deepEqual(await second, { title: '制度', sections: ['合成制度'] })
  await assert.rejects(preview('制度.docx', 'AAAA', new AbortController().signal), { code: 'INVALID_DOCUMENT' })
  assert.deepEqual(await run(), { title: '制度', sections: ['合成制度'] })
})
