import { Worker } from 'node:worker_threads'
import { Problem } from '../platform/validation.ts'
import { parseDocument } from './import.ts'

type Preview = ReturnType<typeof parseDocument>
type Message = { result?: Preview; error?: Pick<Problem, 'code' | 'message' | 'status'> }
let busy = 0
const failed = () => new Problem(422, 'PARSE_FAILED', '解析未完成，请简化文档或另存为 UTF-8 文本。')

// Keep ZIP inflation and XML parsing off the request loop. No credentials,
// network client or persistence are supplied to the worker.
export async function preview(filename: string, base64: string, signal: AbortSignal): Promise<Preview> {
  signal.throwIfAborted()
  if (typeof filename !== 'string' || !/\.docx$/i.test(filename)) return parseDocument(filename, base64)
  if (busy >= 2) throw new Problem(429, 'PARSER_BUSY', '正在处理其他 Word 文档，请稍后重试。')
  busy++
  let worker: Worker | undefined
  try {
    worker = new Worker(new URL('./parser-worker.ts', import.meta.url), {
      workerData: { filename, base64 }, env: {}, execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 96, stackSizeMb: 4 },
    })
    const result = Promise.withResolvers<Preview>()
    const cancelled = () => result.reject(failed())
    const timer = setTimeout(cancelled, 8_000)
    signal.addEventListener('abort', cancelled, { once: true })
    worker.once('error', cancelled)
    worker.once('exit', cancelled)
    worker.once('message', ({ result: data, error }: Message) => {
      if (data) result.resolve(data)
      else if (error) result.reject(new Problem(error.status, error.code, error.message))
      else cancelled()
    })
    try { return await result.promise }
    finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', cancelled)
    }
  } finally {
    try { await worker?.terminate() }
    finally { busy-- }
  }
}
