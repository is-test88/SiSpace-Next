import { Problem } from '../platform/validation.ts'
import { wordText } from './word.ts'

const maxBytes = 2 * 1024 * 1024
const sectionLength = 12000

function invalid(message: string): never {
  throw new Problem(400, 'INVALID_DOCUMENT', message)
}

function sections(raw: string) {
  const text = raw.replace(/\r\n?/g, '\n').trim()
  if (text.length > 120000) {
    throw new Problem(413, 'DOCUMENT_TOO_LARGE', '正文超过 12 万个字符，请拆成多个文件。')
  }
  if (!text || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) {
    invalid('没有可导入的正文或包含控制字符，请检查文件内容。')
  }

  // Prefer complete paragraphs, then sentences, then words. Keep the delimiter
  // with its paragraph and never break a surrogate pair at the hard limit.
  const result: string[] = []
  let from = 0
  while (from < text.length) {
    let end = Math.min(from + sectionLength, text.length)
    if (end < text.length) {
      const tail = text.slice(from + sectionLength / 2, end)
      for (const breaks of ['\n', '。！？；.!?', ' \t']) {
        let split = -1
        for (const delimiter of breaks) split = Math.max(split, tail.lastIndexOf(delimiter))
        if (split >= 0) {
          end -= tail.length - split - 1
          break
        }
      }
      if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--
    }
    const section = text.slice(from, end)
    if (!section.trim() || result.length >= 24) invalid('分段过多或空白过长，请整理正文后重试。')
    result.push(section)
    from = end
  }
  return result
}

// Preview and commit use exactly the same bytes and parser. No client-supplied
// markup, extracted sections, filesystem paths or URLs are accepted as input.
export function parseDocument(filename: string, base64: string): { title: string; sections: string[] } {
  if (typeof filename !== 'string' || !filename.isWellFormed() || filename.length > 255 ||
      /[/\\\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(filename)) invalid('文件名无效，请重命名后重试。')
  const extension = /\.(txt|md|markdown|csv|docx)$/i.exec(filename)
  if (!extension) invalid('仅支持 TXT、Markdown、CSV 和 DOCX 文件。')
  const title = filename.slice(0, extension.index).trim().slice(0, 106).replace(/[\uD800-\uDBFF]$/, '').trim()
  if (!title) invalid('文件名不能为空，请重命名后重试。')
  if (!base64 || typeof base64 !== 'string') invalid('文件为空或上传不完整，请重新选择。')
  const tooLarge = () => new Problem(413, 'DOCUMENT_TOO_LARGE', '文件超过 2 MiB，请缩小或拆分后再导入。')
  if (base64.length > 4 * Math.ceil(maxBytes / 3)) throw tooLarge()
  const data = Buffer.from(base64, 'base64')
  if (data.length > maxBytes) throw tooLarge()
  if (data.toString('base64') !== base64) invalid('文件上传不完整，请重新选择。')
  let text: string
  if (extension[1].toLowerCase() === 'docx') {
    try { text = wordText(data) }
    catch (error) {
      if (error instanceof Problem) throw error
      invalid('无法安全读取此 Word 文档，请检查格式、移除受保护内容，或另存为 UTF-8 文本。')
    }
  } else {
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(data) }
    catch { invalid('无法读取文件，请另存为 UTF-8 编码后重试。') }
  }
  return { title, sections: sections(text) }
}
