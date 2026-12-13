import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type RequestListener } from 'node:http'
import { createServer as createTls, type ServerOptions } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { createAnswer } from '../runtime/index.ts'

type Mode = 'ok' | 'tool' | 'truncated' | 'timeout' | 'redirect' | 'badStream' | 'live' | 'held'
type Exchange = {
  url?: string
  method?: string
  session?: string | string[]
  hasCredential: boolean
  body: {
    model: string
    messages: { role: string; content: { type: string; text: string }[] }[]
    tools?: unknown[]
    max_tokens: number
    stream_options?: { include_usage?: boolean }
  }
}

function encode(events: { type: string }[]) {
  return events.map(event => 'event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n').join('')
}

function stream(mode: Mode) {
  const tool = mode === 'tool'
  const block = tool ? { type: 'tool_use', id: 'unexpected', name: 'unregistered', input: {} }
    : { type: 'text', text: '' }
  const delta = tool ? { type: 'input_json_delta', partial_json: '{}' }
    : { type: 'text_delta', text: '按最新制度，当前为 8 天 [1]。' }
  const events = [
    { type: 'message_start', message: { id: 'local', model: 'deepseek-v4-flash',
      usage: { input_tokens: 120, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: block },
    { type: 'content_block_delta', index: 0, delta },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: tool ? 'tool_use' : mode === 'truncated' ? 'max_tokens' : 'end_turn' },
      usage: { output_tokens: 23 } },
    { type: 'message_stop' },
  ]
  if (mode === 'badStream') events.length = 3
  return encode(events)
}

export async function local(t: TestContext, mode: Mode, tls?: ServerOptions) {
  const requests: Exchange[] = []
  const second = Promise.withResolvers<void>()
  const closed = Promise.withResolvers<void>()
  const respond: RequestListener = async (req, res) => {
    res.once('close', () => closed.resolve())
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    requests.push({
      url: req.url, method: req.method, session: req.headers['x-deepseek-harness-session-id'],
      hasCredential: 'authorization' in req.headers || 'x-api-key' in req.headers,
      body: JSON.parse(Buffer.concat(chunks).toString()),
    })
    if (mode === 'timeout') return
    if (mode === 'redirect') {
      res.writeHead(307, { location: '/unexpected' }).end()
      return
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    if (req.url === '/v1/chat/completions') {
      const model = requests.at(-1)!.body.model
      const chunk = (delta: object, finish_reason: null | 'stop') =>
        'data: ' + JSON.stringify({ id: 'chat', model, object: 'chat.completion.chunk',
          choices: [{ index: 0, delta, finish_reason }] }) + '\n\n'
      return res.end(chunk({ role: 'assistant', content: '按最新制度，当前为 8 天 [1]。' }, null) +
        chunk({}, 'stop') + (requests.at(-1)!.body.stream_options?.include_usage ?
          'data: {"choices":[],"usage":{"prompt_tokens":120,"completion_tokens":23}}\n\n' : '') + 'data: [DONE]\n\n')
    }
    if (mode === 'held') {
      // A complete Messages stream need not be followed by an immediate TCP EOF.
      res.write(stream('ok'))
      return
    }
    if (mode !== 'live') return res.end(stream(mode))
    const first = [
      { type: 'message_start', message: { id: 'local', model: 'deepseek-v4-flash',
        usage: { input_tokens: 120, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '隐藏推理 SECRET' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '  按最新制度，' } },
    ]
    res.write(encode(first))
    await Promise.race([second.promise, closed.promise])
    if (res.destroyed) return
    const rest = [
      { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '当前为 8 天 ' } },
      { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '[1]。  ' } },
      { type: 'content_block_stop', index: 1 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 23 } },
      { type: 'message_stop' },
    ]
    res.end(encode(rest))
  }
  const server = tls ? createTls(tls, respond) : createServer(respond)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  t.after(() => { server.closeAllConnections(); server.close() })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const dir = await mkdtemp(join(tmpdir(), 'sispace-dsh-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const executable = join(dir, 'local.mjs')
  const module = new URL('../runtime/official/serve.mjs', import.meta.url)
  const script = `#!${process.execPath}\nimport { serveText } from ${JSON.stringify(module.href)}\nconst send = globalThis.fetch\nawait serveText('deepseek-v4-flash', (_url, init) => send('http://127.0.0.1:${address.port}/v1/messages', init))\n`
  await writeFile(executable, script, { mode: 0o700 })
  const answer = createAnswer({ executable, timeoutMs: mode === 'timeout' ? 2500 : 10_000 })
  const endpoint = 'http://127.0.0.1:' + address.port + '/v1/messages'
  const keyFile = join(dir, 'synthetic.key')
  await writeFile(keyFile, 'synthetic-secret', { mode: 0o600 })
  const domain = tls ? 'synthetic-tls.example.test' : 'synthetic-http.example.test'
  const apiEndpoint = 'https://' + domain + ':' + address.port + '/v1/messages'
  return { answer, requests, executable, endpoint, apiEndpoint, keyFile, resume: second.resolve, closed: closed.promise }
}
