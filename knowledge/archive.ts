import { crc32, inflateRawSync } from 'node:zlib'

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('Invalid document archive')
}

// A small read-only subset of ZIP for OPC documents. Nothing is extracted to
// disk. Unused parts (including images) are never inflated or interpreted.
export function archive(input: Buffer) {
  const u16 = (at: number) => input.readUInt16LE(at)
  const u32 = (at: number) => input.readUInt32LE(at)
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  const eocd = input.length - 22
  check(u32(eocd) === 0x06054b50 && !u32(eocd + 4) && u16(eocd + 20) === 0)
  const count = u16(eocd + 10)
  const directory = u32(eocd + 16)
  check(count >= 3 && count <= 256 && u16(eocd + 8) === count && directory + u32(eocd + 12) === eocd)
  const parts = new Map<string, () => string>()
  const names = new Set<string>()
  const ranges: [number, number][] = []
  let at = directory
  let total = 0

  for (let i = 0; i < count; i++) {
    check(u32(at) === 0x02014b50 && u16(at + 34) === 0)
    const flags = u16(at + 8)
    const method = u16(at + 10)
    const crc = u32(at + 16)
    const bytes = u32(at + 20)
    const size = u32(at + 24)
    const length = u16(at + 28)
    const offset = u32(at + 42)
    total += size
    check(total <= 16 * 1024 * 1024 && length > 0 && length <= 512)
    check(!(flags & ~0x80e) && (method === 0 || method === 8) && (u16(at + 40) & 0xf000) !== 0xa000)
    const raw = input.subarray(at + 46, at + 46 + length)
    const name = decoder.decode(raw)
    const lower = name.toLowerCase()
    check(!names.has(lower) && !/[\0-\x1f\\:%]/.test(name) && !name.startsWith('/') &&
      !name.split('/').some(segment => segment === '..' || segment === '.'))
    check(!/vba|activex|embeddings\/|\.bin$/.test(lower))
    names.add(lower)
    check(u32(offset) === 0x04034b50 && u16(offset + 6) === flags && u16(offset + 8) === method)
    check(u16(offset + 26) === length && raw.equals(input.subarray(offset + 30, offset + 30 + length)))
    const start = offset + 30 + length + u16(offset + 28)
    let end = start + bytes
    let values = offset + 14
    if (flags & 8) {
      values = end + (u32(end) === 0x08074b50 ? 4 : 0)
      end = values + 12
    }
    check(end <= directory && u32(values) === crc && u32(values + 4) === bytes && u32(values + 8) === size)
    ranges.push([offset, end])

    if (name === 'word/document.xml' || name === '[Content_Types].xml' || lower.endsWith('.rels')) {
      check(size > 0 && size <= (name === 'word/document.xml' ? 4 * 1024 * 1024 : 256 * 1024))
      parts.set(name, () => {
        const data = input.subarray(start, start + bytes)
        const decoded = method === 8 ? inflateRawSync(data, { maxOutputLength: size }) : data
        check(decoded.length === size && crc32(decoded) === crc)
        return new TextDecoder('utf-8', { fatal: true }).decode(decoded)
      })
    }
    at += 46 + length + u16(at + 30) + u16(at + 32)
  }
  check(at === eocd)
  let cursor = 0
  for (const [start, end] of ranges.sort((a, b) => a[0] - b[0])) {
    check(start === cursor)
    cursor = end
  }
  check(cursor === directory)
  return parts
}
