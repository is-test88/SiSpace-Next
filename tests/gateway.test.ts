import './fixtures/api-network.mjs'
import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { once } from 'node:events'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { messagesEvents, chatEvents } from '../gateway/chat.ts'
import type { Tokens } from '../gateway/ledger.ts'
import { runtimeFor } from '../gateway/index.ts'
import { apiTransport } from '../gateway/transport.ts'

const model = 'example/chat'
const prompt = '本轮授权的合成问题'
const input = {
  model, stream: true, max_tokens: 2048, metadata: { id: 'drop-this-id' }, system: 'do-not-forward',
  messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
}
const endpoint = 'https://synthetic-http.example.test:9099/v1/messages'
const destination = { protocol: 'messages' as const, keyFile: '/absent-api-key', endpoint, model, timeoutMs: 5000 }

const frame = (type: string, body = {}) => 'event: ' + type + '\ndata: ' + JSON.stringify({ type, ...body }) + '\n\n'
const start = frame('message_start', { message: {
  id: 'synthetic', model, role: 'assistant', content: [], usage: { input_tokens: 8, output_tokens: 0 },
} })
const block = frame('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
const delta = frame('content_block_delta', { index: 0, delta: { type: 'text_delta', text: '合成回答 🌱' } })
const close = frame('content_block_stop', { index: 0 })
const summary = (stop_reason: string) => frame('message_delta', { delta: { stop_reason }, usage: { output_tokens: 4 } })
const end = summary('end_turn')
const stop = frame('message_stop')
const text = start + block + delta + close

async function setup(t: TestContext, respond?: (res: ServerResponse) => void) {
  const root = await mkdtemp(join(tmpdir(), 'sispace-gateway-'))
  const keyFile = join(root, 'api.key')
  await writeFile(keyFile, 'first-test-key\n', { mode: 0o600 })
  t.after(() => rm(root, { recursive: true, force: true }))
  const requests: { auth?: string; apiKey?: string | string[]; path: string; body: string }[] = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const path = req.url ?? ''
    requests.push({ auth: req.headers.authorization, apiKey: req.headers['x-api-key'], path, body })
    if (path.startsWith('/redirect/')) return res.writeHead(307, { location: '/v1/messages' }).end()
    if (path.startsWith('/json/')) return res.writeHead(200, { 'content-type': 'application/json' }).end('sensitive')
    if (path.startsWith('/error/')) return res.writeHead(401).end('sensitive')
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
    if (path.startsWith('/empty/')) return res.end()
    if (path.startsWith('/huge/')) return res.end(Buffer.alloc(2 * 1024 * 1024 + 1))
    if (respond) return respond(res)
    res.end(text + end + stop)
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const base = 'https://synthetic-http.example.test:' + address.port
  const options = { ...destination, endpoint: base + '/v1/messages', keyFile }
  return { base, options, keyFile, requests }
}

async function run(send: ReturnType<typeof apiTransport>, extra = {}, receive?: (chunk: string) => void) {
  const output = new PassThrough()
  output.setEncoding('utf8')
  output.on('data', chunk => receive?.(chunk))
  await send(Readable.from([Buffer.from(JSON.stringify({ ...input, ...extra }))]), output, prompt)
}

test('模型入口禁止未完成配置、混合两条路由或错误降级，临时演示不读取模型配置', () => {
  const settings = { SISPACE_MESSAGES_URL: endpoint, SISPACE_MODEL: model }
  assert.equal(runtimeFor({}).mode, 'offline')
  assert.equal(runtimeFor(settings, true).mode, 'offline')
  for (const raw of [
    { SISPACE_MODEL: model }, { SISPACE_MESSAGES_URL: endpoint },
    { SISPACE_MODEL_KEY_FILE: 'missing' }, { SISPACE_MODEL_AUTH: 'bearer' },
    { SISPACE_MODEL_TIMEOUT_MS: '90' },
    { ...settings, SISPACE_DSH_LAUNCHER: '/opt/launcher' },
    { ...settings, SISPACE_MODEL_TIMEOUT_MS: '75001' },
    { ...settings, SISPACE_MODEL_AUTH: 'bearer' }, { ...settings, SISPACE_MODEL: 'm\n-n' },
  ]) assert.throws(() => runtimeFor(raw))
})

test('仅接受固定的 Messages 端点，拒绝 URL 凭据、明文外部连接、查询参数和无密钥外部配置', async t => {
  const { options, keyFile } = await setup(t)
  for (const endpoint of [
    'http://external.invalid:8080/v1/messages', 'https://user:token@example.org/v1/messages',
    'https://external.invalid/v1/messages?token=secret', 'http://localhost:8080/v1/messages',
    'http://127.0.0.1/v1/messages', 'http://127.0.0.1:9099/v1/messages',
    'https://127.0.0.1:9099/v1/messages', 'https://foo.localhost/v1/messages', 'https://[::1]/v1/messages', 'file:///v1/messages', 'http://127.0.0.1:8080/v1/chat/completions',
    'https://example.org/%2e%2e/v1/messages', 'http://0x7f000001:8080/v1/messages',
  ]) assert.throws(() => apiTransport({ ...options, endpoint }))
  assert.throws(() => apiTransport({ ...destination, endpoint: 'https://example.org/v1/messages' }))
  assert.doesNotThrow(() => apiTransport({ ...options, endpoint: 'https://api.deepseek.com/anthropic/v1/messages' }))
  await chmod(keyFile, 0o644)
  assert.throws(() => apiTransport(options))
  await chmod(keyFile, 0o600)
  await writeFile(keyFile, 'test\nforged: x')
  assert.throws(() => apiTransport(options))
})

test('父进程只转发授权文本，凭据逐轮读取，可在不重启应用时轮换', async t => {
  const { options, requests, keyFile } = await setup(t)
  const send = apiTransport(options)
  await run(send)
  await writeFile(keyFile, 'rotated-test-key')
  await run(send)
  await run(apiTransport({ ...options, auth: 'bearer' }))
  assert.deepEqual(requests.map(r => [r.apiKey, r.auth]), [
    ['first-test-key', undefined], ['rotated-test-key', undefined], [undefined, 'Bearer rotated-test-key'],
  ])
  for (const { body } of requests) {
    assert.deepEqual(JSON.parse(body).messages, input.messages)
    assert.doesNotMatch(body, /test-key|drop-this-id|do-not-forward/)
    assert.equal(JSON.parse(body).model, model)
  }
  await rm(keyFile)
  await assert.rejects(run(send), { message: 'Model API transport failed' })
  assert.equal(requests.length, 3)
})

test('拒绝越界模型请求，不允许子进程添加工具、更换模型或替换本轮输入', async t => {
  const { options, requests } = await setup(t)
  const send = apiTransport(options)
  for (const extra of [
    { tools: [{}] }, { tool_choice: 'any' }, { model: 'unapproved' }, { stream: false },
    { max_tokens: 4096 }, { messages: [...input.messages, ...input.messages] },
    { messages: [{ role: 'user', content: [{ type: 'text', text: '替换问题' }] }] },
  ]) await assert.rejects(run(send, extra))
  assert.equal(requests.length, 0)
})

test('拒绝重定向、非事件流、上游错误、空流与超大流，各请求只发一次', async t => {
  const { options, requests, base } = await setup(t)
  for (const route of ['redirect', 'json', 'error', 'empty', 'huge']) {
    const send = apiTransport({ ...options, endpoint: base + '/' + route + '/v1/messages' })
    await assert.rejects(run(send), { message: 'Model API transport failed' })
  }
  assert.equal(requests.length, 5)
})

test('Messages 正文先抵达，完整 message_stop 后主动断开，无需等上游 EOF', { timeout: 5000 }, async t => {
  const resume = Promise.withResolvers<void>()
  const closed = Promise.withResolvers<void>()
  const { options, requests } = await setup(t, async res => {
    res.once('close', () => closed.resolve())
    const first = ': event: message_stop\n\n' + start + frame('ping') + block +
      delta.replace('合成回答', 'event: message_stop').replace(',"index"', ',\ndata: "index"')
    res.write(first.replaceAll('\n', '\r\n'))
    await resume.promise
    // Leave the socket open until the client releases its reader.
    res.write(delta + close + end + stop.replaceAll('\n', '\r'))
  })
  let output = ''
  await run(apiTransport(options), {}, chunk => {
    output += chunk
    if (chunk.includes('text_delta')) resume.resolve()
  })
  await closed.promise
  assert.match(output, /event: message_stop 🌱/)
  assert.match(output, /合成回答 🌱/)
  assert.ok(output.endsWith(close + end + stop))
  assert.equal(requests.length, 1)
})

test('Messages 缺帧、伪造终帧、异常、工具、拒答或截断都不交付 message_stop', async t => {
  const cases = [
    'data: {}\n\n', stop, start + start + block + delta + close + end + stop,
    start + block + delta + end + stop, start + block + close + end + stop,
    text + stop, text + end, text + end + stop.trimEnd() + '\n',
    text + end + stop.replace('event: message_stop', 'event: ping'),
    text + end + frame('error', { error: { message: 'sensitive' } }) + stop,
    text + end + frame('message_stop', { error: 'sensitive' }),
    text + end + 'data: invalid-sensitive\n\n' + stop, text + end + end + stop,
    start + block.replace('"type":"text"', '"type":"tool_use"') + delta + close + end + stop,
    start + block + delta.replace('text_delta', 'input_json_delta') + close + end + stop,
    start + block + delta.replace('合成回答', '超'.repeat(12001)) + close + end + stop,
    ...['tool_use', 'refusal', 'max_tokens', 'pause_turn', 'error'].map(reason => text + summary(reason) + stop),
  ]
  let i = 0
  const { options, requests } = await setup(t, res => res.end(cases[i++]))
  const send = apiTransport(options)
  for (let j = 0; j < cases.length; j++) {
    let output = ''
    await assert.rejects(run(send, {}, chunk => { output += chunk }), { message: 'Model API transport failed' })
    assert.doesNotMatch(output, /^event: message_stop$|sensitive/m)
  }
  assert.equal(requests.length, cases.length)
})

test('合成 HTTPS 模型证书未获信任时中止，不能发送正文或凭据', async t => {
  const { local } = await import('./model.ts')
  const { testCertificate } = await import('./provider.ts')
  const { apiEndpoint, keyFile, requests } = await local(t, 'ok', testCertificate())
  const send = apiTransport({ ...destination, endpoint: apiEndpoint, keyFile })
  await assert.rejects(run(send), { message: 'Model API transport failed' })
  assert.deepEqual(requests, [])
})

async function collectUsage(events: (meter: (tokens: Tokens) => void) => AsyncGenerator<Uint8Array>) {
  const records: Tokens[] = []
  let body = ''
  for await (const event of events(tokens => records.push(tokens))) body += new TextDecoder().decode(event)
  assert.match(body, /合成回答/)
  assert.match(body, /event: message_stop\n/)
  return records
}

test('Messages 只计终止摘要中未倒退的累计输出，缺量仍交付回答', async () => {
  const partial = (output_tokens: number) => frame('message_delta', { delta: {}, usage: { output_tokens } })
  const terminal = (output_tokens: unknown) =>
    frame('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens } })
  const read = (suffix: string, prefix = text) =>
    collectUsage(meter => messagesEvents(new Response(prefix + suffix + stop).body!, meter))
  for (const value of [-1, 1.5, 1000000001, null, undefined, 4]) {
    assert.deepEqual(await read(partial(5) + terminal(value)), [], String(value))
  }
  assert.deepEqual(await read(partial(5) + frame('message_delta', { delta: { stop_reason: 'end_turn' } })), [])
  assert.deepEqual(await read(partial(5) + partial(4) + terminal(6)), [])
  assert.deepEqual(await read(terminal(4), text.replace('"output_tokens":0', '"output_tokens":5')), [])
  assert.deepEqual(await read(terminal(4) + partial(5)), [])
  assert.deepEqual(await read(terminal(null) + partial(5)), [])
  assert.deepEqual(await read(terminal(0)), [{ input: 8, output: 0 }])
  assert.deepEqual(await read(partial(5) + terminal(5)), [{ input: 8, output: 5 }])
  assert.deepEqual(await read(partial(5) + terminal(6)), [{ input: 8, output: 6 }])
})

test('Chat 可选合计和缓存计数矛盾时只放弃计量，独立核对两种缓存字段', async () => {
  const read = (fields: object) => {
    const chunk = { choices: [{ index: 0, delta: { content: '合成回答' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 11, completion_tokens: 3, ...fields } }
    return collectUsage(meter => chatEvents(new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n').body!, model, meter))
  }
  for (const total_tokens of [99, null, '14']) assert.deepEqual(await read({ total_tokens }), [])
  for (const value of [12, -1, 1.5, null, '0', false]) {
    assert.deepEqual(await read({ prompt_tokens_details: { cached_tokens: value }, prompt_cache_hit_tokens: 2 }), [])
    assert.deepEqual(await read({ prompt_cache_hit_tokens: value }), [])
  }
  assert.deepEqual(await read({}), [{ input: 11, output: 3 }])
  assert.deepEqual(await read({ prompt_tokens: 0, completion_tokens: 0, total_tokens: 0,
    prompt_cache_hit_tokens: 0, prompt_tokens_details: { cached_tokens: 0 } }), [{ input: 0, output: 0 }])
  assert.deepEqual(await read({ total_tokens: 14, prompt_cache_hit_tokens: 11,
    prompt_tokens_details: { cached_tokens: 7 } }), [{ input: 11, output: 3, cached: true }])
})
