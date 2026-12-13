function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('Invalid event stream')
}

// Frame bytes before decoding so CR, LF, CRLF and UTF-8 can all span packets.
// A partial event at EOF is never a completion, even if it contains a sentinel.
export async function* dataEvents(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  const line = new Uint8Array(128 * 1024)
  const fields: string[] = []
  let name: string | undefined
  let pos = 0
  let bytes = 0
  let lines = 0
  let eventBytes = 0
  let afterCR = false
  try {
    for (;;) {
      const { value, done } = await reader.read()
      check(!done)
      bytes += value.byteLength
      check(bytes <= 2 * 1024 * 1024)
      for (const byte of value) {
        const skip = afterCR && byte === 10
        afterCR = byte === 13
        if (skip) continue
        if (byte !== 10 && byte !== 13) {
          check(pos < line.length)
          line[pos++] = byte
          continue
        }
        check(++lines <= 32768)
        let field = decoder.decode(line.subarray(0, pos))
        if (lines === 1) field = field.replace(/^\uFEFF/, '')
        eventBytes += pos
        check(eventBytes <= 256 * 1024)
        pos = 0
        if (!field) {
          if (fields.length) yield { name, data: fields.join('\n') }
          else check(!name)
          name = undefined
          fields.length = 0
          eventBytes = 0
        } else if (field === 'data' || field.startsWith('data:')) {
          fields.push(field.slice(5).replace(/^ /, ''))
        } else if (field.startsWith('event:')) {
          check(name === undefined)
          name = field.slice(6).replace(/^ /, '')
        } else {
          // Do not forward provider IDs, retry policy or comments.
          check(/^(:|id:|retry:)/.test(field))
        }
      }
    }
  } finally {
    // A server may keep the connection open indefinitely after its sentinel.
    void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}
