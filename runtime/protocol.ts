// Only the SDK's queued text path is supported. No command routing or session resumption.
import { randomUUID } from 'node:crypto'
import type { Readable, Writable } from 'node:stream'
import type { AnswerControl } from '../contracts.ts'

type Fields = Record<string, unknown>

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error('Invalid DSH exchange')
}

function fields(value: unknown): Fields {
  check(value !== null && typeof value === 'object' && !Array.isArray(value))
  return value as Fields
}

async function* frames(stdout: Readable) {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let bytes = 0
  let count = 0
  let pending = ''
  for await (const chunk of stdout) {
    bytes += chunk.length
    check(bytes <= 2 * 1024 * 1024)
    const lines = (pending + decoder.decode(chunk, { stream: true })).split('\n')
    pending = lines.pop()!
    for (const line of lines) {
      check(++count <= 4096)
      const frame = fields(JSON.parse(line))
      check(frame.jsonrpc === '2.0')
      yield frame
    }
  }
  check(pending + decoder.decode() === '')
}

// The server may publish events before replying to session/prompt. Correlate
// the receipt at the wait barrier, but never accept text before its insertion.
class Turn {
  insertedId?: string
  queuedId?: string
  turn?: number
  step?: number
  text = ''
  completed = false
  idle = false
  private partial = ''
  private delivered = 0
  private nextIndex = 0

  // A true live frame may arrive before the RPC receipt. Hold it until the
  // server has confirmed the exact inserted prompt, then deliver in order.
  async publish(control?: AnswerControl) {
    if (!this.partial || !this.queuedId || !control?.onText) return
    check(this.queuedId === this.insertedId)
    const visible = this.partial.trim()
    const delta = visible.slice(this.delivered)
    if (!delta) return
    control.signal.throwIfAborted()
    await control.onText(delta)
    control.signal.throwIfAborted()
    this.delivered = visible.length
  }

  observe(method: unknown, params: Fields) {
    if (method === 'sispace.text') {
      check(this.insertedId && !this.completed && !this.text && this.step === 1)
      check(Object.keys(params).length === 6)
      check(this.turn === params.turn && this.step === params.step && params.index === this.nextIndex++)
      check(params.type === 'text-delta' && typeof params.text === 'string' && params.text.length > 0)
      check(params.text.isWellFormed() && !params.text.includes('\0') && this.partial.length + params.text.length <= 12000)
      this.partial += params.text
      return
    }
    if (method === 'session.status') {
      check(params.status === 'running' || params.status === 'idle')
      if (params.status === 'idle' && this.insertedId) {
        check(this.completed)
        this.idle = true
      } else {
        check(!this.idle)
      }
      return
    }
    check(method === 'session.event')
    const event = fields(params.event)
    const data = fields(event.data)
    check(typeof event.type === 'string' && event.type.length > 0)
    check(!/^(tool|command|subagent)\//.test(event.type))
    switch (event.type) {
      case 'agent/inbox/spliced': {
        check(Array.isArray(data.inserted))
        if (data.inserted.length === 0) break // removal when claimed
        check(!this.insertedId && data.inserted.length === 1)
        const id = fields(data.inserted[0]).id
        check(typeof id === 'string' && id.trim())
        this.insertedId = id
        break
      }
      case 'turn/start':
        check(this.insertedId && this.turn === undefined)
        check(typeof data.turn === 'number' && Number.isSafeInteger(data.turn) && data.turn > 0)
        this.turn = data.turn
        break
      case 'step/start':
        check(this.turn !== undefined && this.turn === data.turn && data.step === 1 && !this.step)
        this.step = data.step
        break
      case 'step/end':
        check(this.step !== undefined && this.step === data.step && this.turn === data.turn)
        this.step = undefined
        break
      case 'assistant/message': {
        check(this.turn !== undefined && data.turn === this.turn && !this.completed && !data.interrupted)
        const message = fields(data.message)
        check(message.role === 'assistant' && Array.isArray(message.content))
        check(message.toolCalls === undefined || (Array.isArray(message.toolCalls) && !message.toolCalls.length))
        const committed = message.content.map(value => {
          const block = fields(value)
          check(block.type === 'text' || block.type === 'reasoning')
          if (block.type !== 'text') return '' // never expose model reasoning
          check(typeof block.text === 'string')
          return block.text
        }).join('')
        if (this.partial) check(!this.text && this.step === 1 && data.step === 1 && this.partial === committed)
        this.text = committed.trim()
        break
      }
      case 'turn/end':
        check(this.turn !== undefined && data.turn === this.turn && !this.completed && this.text)
        check(fields(data.reason).kind === 'completed')
        this.completed = true
        break
    }
  }
}

export async function exchange(stdin: Writable, stdout: Readable, cwd: string, prompt: string,
  provider: string, model: string, control?: AnswerControl): Promise<string> {
  const sessionId = 'session-' + randomUUID().replaceAll('-', '')
  const input = frames(stdout)
  const turn = new Turn()
  const send = (frame: Fields) => stdin.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')

  async function request(id: number, method: string, params?: Fields) {
    control?.signal.throwIfAborted()
    send({ id, method, params })
    while (true) {
      const { done, value } = await input.next()
      control?.signal.throwIfAborted()
      check(!done && !('error' in value))
      if (!('method' in value)) {
        check(value.id === id && !('params' in value))
        return fields(value.result)
      }
      check((id === 2 || id === 3) && !('result' in value))
      const body = fields(value.params)
      check(body.sessionId === sessionId)
      if ('id' in value) {
        check(typeof value.id === 'string' || Number.isSafeInteger(value.id))
        check(value.method === 'approval/request' || value.method === 'user-question/ask')
        const result = value.method === 'approval/request' ? { outcome: 'rejected' } : { cancelled: true }
        send({ id: value.id, result })
        throw new Error('Interactive request refused')
      }
      turn.observe(value.method, body)
      if (value.method === 'sispace.text') await turn.publish(control)
    }
  }

  const hello = await request(1, 'initialize', {
    cwd, provider, model, maxTokens: 2048, approvalRequests: true, capabilities: { userQuestions: true },
  })
  const server = fields(hello.serverInfo)
  check(server.name === 'deepseek-harness-sdk-runtime' && server.version === '0.0.1')
  // A grant can expire while the process starts. Do not release the prompt
  // until the caller has revalidated the exact context, even in non-streaming mode.
  await control?.beforeSend?.()
  control?.signal.throwIfAborted()
  const queued = await request(2, 'session/prompt', {
    sessionId, contentBlocks: [{ type: 'text', text: prompt }],
  })
  check(typeof queued.messageId === 'string' && queued.messageId.trim())
  turn.queuedId = queued.messageId
  await turn.publish(control)
  const waited = await request(3, 'session/wait', { sessionId })
  check(!Object.keys(waited).length && turn.insertedId === queued.messageId && turn.completed && turn.idle)
  const stopped = await request(4, 'shutdown')
  check(!Object.keys(stopped).length && (await input.next()).done)
  return turn.text
}
