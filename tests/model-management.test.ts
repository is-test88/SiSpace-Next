import './fixtures/api-network.mjs'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { messagesEvents, chatEvents } from '../gateway/chat.ts'
import { configureModels } from '../gateway/index.ts'
import type { Entry, Tokens } from '../gateway/ledger.ts'
import { Directory } from '../identity/index.ts'
import { PgWorkspace } from '../postgres/index.ts'
import { PostgresState } from '../postgres/state.ts'
import { freshUrl } from './fresh.ts'
import { local } from './model.ts'

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'model-control-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  let time = Date.UTC(2026, 1, 2, 14)
  const url = freshUrl()
  const connect = () => {
    const db = new Directory(new PostgresState(url), () => time)
    t.after(() => db.close())
    return db
  }
  const directory = connect()
  const keyFile = join(dir, 'provider.key')
  writeFileSync(keyFile, 'private-token', { mode: 0o600 })
  const standard = { id: 'current', name: '年度政策', organizations: '*', protocol: 'messages',
    model: 'private-upstream', endpoint: 'https://models.example.test/v1/messages', keyFile }
  function load(routes: object[], db = directory) {
    const file = join(dir, 'options.json')
    writeFileSync(file, JSON.stringify({ models: routes, defaultModelId: standard.id }), { mode: 0o600 })
    return configureModels({ SISPACE_MODEL_CATALOG_FILE: file }, x => db.tenant(x), db.models)!
  }
  const spare = { ...standard, id: 'extra', name: '专项', enabled: false, organizations: ['north'] }
  const routes = [standard, spare]
  const a = directory.tenant('north')
  const b = directory.tenant('south')
  return { url, directory, connect, standard, spare, routes, load, a, b, advance: (ms: number) => { time += ms } }
}

const conflict = { status: 409, code: 'MODEL_CONFLICT' }
const unavailable = { status: 409, code: 'MODEL_UNAVAILABLE' }

test('组织管理员按需启停与设置默认，成员只见生效项。并发修改不得覆盖，重启后配置仍在', t => {
  const { load, routes, a, b, connect } = fixture(t)
  const { catalog } = load(routes)
  const admin = catalog.manage!
  const peer = load(routes, connect()).catalog.manage!
  const before = admin.panel(a)
  assert.deepEqual(catalog.available(a), { models: [{ id: 'current', name: '年度政策' }], defaultModelId: 'current' })
  assert.equal(before.models.length, 2)
  assert.equal(peer.panel(b).models.length, 1)
  assert.doesNotMatch(JSON.stringify(before), /private|models\.example|provider\.key|north/)
  assert.throws(() => catalog.select(a, 'extra'), unavailable)
  assert.throws(() => admin.change(a, 'owner', 'extra', 'default', before.version), conflict)
  assert.throws(() => admin.change(b, 'owner', 'extra', 'enable', peer.version(b)), { status: 404 })
  assert.throws(() => admin.change(b, 'owner', 'current', 'disable', before.version), conflict)
  const after = admin.change(a, 'owner', 'extra', 'enable', before.version)
  assert.throws(() => peer.change(a, 'other', 'current', 'disable', before.version), conflict)
  assert.equal(catalog.select(a, 'extra'), 'extra')
  assert.equal(catalog.select(a), 'current')
  assert.throws(() => catalog.select(b, 'extra'), unavailable)
  const preferred = peer.change(a, 'other', 'extra', 'default', after.version)
  assert.equal(catalog.select(a), 'extra')
  assert.equal(catalog.select(b), 'current')
  const disabled = admin.change(a, 'owner', 'extra', 'disable', preferred.version)
  assert.equal(disabled.defaultModelId, undefined)
  assert.throws(() => catalog.select(a), unavailable)
  peer.change(a, 'other', 'current', 'disable', disabled.version)
  assert.deepEqual(load(routes, connect()).catalog.available(a), { models: [] })
  assert.equal(catalog.select(b), 'current')
})

test('待启用的模型改指新服务需要重新授权。价格和用量配置严格校验', t => {
  const { standard, spare, load, routes, a } = fixture(t)
  const { catalog } = load(routes)
  const admin = catalog.manage!
  admin.change(a, 'admin', spare.id, 'enable', admin.version(a))
  const changed = load([standard, { ...spare, endpoint: 'https://new.example.test/v1/messages' }])
  assert.throws(() => changed.catalog.select(a, spare.id), unavailable)
  for (const extra of [{ enabled: 0 }, { includeUsage: true }, { priceCnyPerMillion: null },
    { priceCnyPerMillion: { input: 1 } }, { priceCnyPerMillion: { input: -3, output: 2 } },
    { priceCnyPerMillion: { input: 1, output: '2' } }, { priceCnyPerMillion: { input: 1, output: 2, tax: 5 } }]) {
    assert.throws(() => load([{ ...standard, ...extra }]))
  }
})

test('30 个 UTC 自然日按调用时价格统计，未返回用量或未定价的调用不计价，组织间隔离', t => {
  const { directory, a, b, advance, routes, load } = fixture(t)
  const admin = load(routes).catalog.manage!
  const entry: Entry = { id: 'current', name: '年度政策', enabled: true, protocol: 'messages',
    binding: load(routes).answer.binding!(a, 'current') }
  const initial = admin.version(a)
  directory.models.record(a, { ...entry, price: { input: 10, output: 30 } }, { input: 100, output: 20 }, true, false)
  directory.models.record(b, entry, undefined, false, true)
  advance(29 * 86_400_000)
  directory.models.record(a, entry, { input: 10, output: 20 }, true, false)
  directory.models.record(a, entry, undefined, true, true)
  directory.models.record(a, entry, undefined, false, false)
  assert.equal(admin.version(a), initial)
  const row = admin.panel(a).models[0]
  assert.deepEqual(row, { id: 'current', name: '年度政策', enabled: true, protocol: 'messages', calls: 4,
    failures: 1, probes: 1, metered: 2, priced: 1, inputTokens: 110, outputTokens: 40, estimatedCny: 0.0016 })
  assert.equal(admin.panel(b).models[0].calls, 1)
  const replacement = load([{ ...routes[0], endpoint: 'https://replaced.example.test/v1/messages' }])
  assert.equal(replacement.catalog.manage!.panel(a).models[0].calls, 0)
  advance(10 * 3600_000)
  const next = admin.panel(a).models[0]
  assert.equal(next.calls, 3)
  assert.equal(next.metered, 1)
  assert.equal(next.priced, 0)
  assert.equal(next.estimatedCny, 0)
  assert.equal(admin.panel(b).models[0].calls, 0)
})

test('用量面板区分零价、缺价与缺用量，停用仍保留同一路由的统计', t => {
  const { directory, a, b, routes, load } = fixture(t)
  const { answer, catalog } = load(routes)
  const admin = catalog.manage!
  const entry: Entry = { ...routes[0], protocol: 'messages', enabled: true, binding: answer.binding!(a, 'current') }
  const free = { ...entry, price: { input: 0, output: 0 } }
  const usage = { input: 10, output: 20 }
  for (let i = 0; i < 4; i++) directory.models.record(a, free, usage, true, false)
  for (let i = 0; i < 3; i++) directory.models.record(a, entry, usage, true, false)
  directory.models.record(a, free, undefined, true, false)
  directory.models.record(a, free, undefined, false, false)
  directory.models.record(a, free, undefined, false, true)
  directory.models.record(b, entry, usage, true, false)

  const before = admin.panel(a)
  const [row, unused] = before.models
  assert.deepEqual([row.calls, row.metered, row.priced, row.estimatedCny], [10, 7, 4, 0])
  assert.deepEqual([row.failures, row.probes, row.inputTokens, row.outputTokens], [2, 1, 70, 140])
  assert.deepEqual([unused.calls, unused.metered, unused.priced], [0, 0, 0])
  assert.deepEqual(admin.change(a, 'admin', entry.id, 'disable', before.version).models[0], { ...row, enabled: false })
  const other = admin.panel(b).models[0]
  assert.deepEqual([other.calls, other.metered, other.priced, other.estimatedCny], [1, 1, 0, 0])
  const replaced = load([{ ...routes[0], endpoint: 'https://replaced.example.test/v1/messages' }])
    .catalog.manage!.panel(a).models[0]
  assert.equal(replaced.name, row.name)
  assert.deepEqual([replaced.calls, replaced.metered, replaced.priced], [0, 0, 0])
  assert.doesNotMatch(JSON.stringify(before), /example\.test|private-upstream|provider\.key/)
})

test('测试请求按组织去重、限频。停用或未授权路由不接受探测', t => {
  const { directory, load, routes, a, b, advance } = fixture(t)
  const admin = load(routes).catalog.manage!
  const entries: Entry[] = [{ id: 'current', name: '年度政策', enabled: true, protocol: 'messages', binding: 'route' }]
  function send(tenant: string, id: string, key: string) {
    const ledger = directory.models
    const version = ledger.view(tenant, entries, 'current').version
    ledger.reserve(tenant, 'admin', entries, 'current', id, version, key)
  }
  assert.throws(() => send(a, 'current', ''), { status: 400 })
  assert.throws(() => send(a, 'extra', 'synthetic'), { status: 404 })
  send(a, 'current', 'synthetic')
  assert.throws(() => send(a, 'current', 'synthetic'), { code: 'PROBE_USED' })
  assert.throws(() => send(a, 'current', 'new-probe'), { code: 'PROBE_LIMIT' })
  send(b, 'current', 'synthetic')
  advance(30_000)
  send(a, 'current', 'new-probe')
  admin.change(a, 'admin', 'current', 'disable', admin.version(a))
  advance(31_000)
  assert.throws(() => send(a, 'current', 'still-denied'), { status: 404 })
})

test('授权及撤回均即时失效旧登录，同名异组织不能继承，已停用账号不能被提权', async t => {
  const { directory, connect } = fixture(t)
  const peer = connect()
  const actor = { tenantId: 'north', userId: 'admin' }
  const name = await directory.provision(actor, '负责人')
  const first = await directory.login('north', 'admin', name)
  assert.ok(directory.session(first))
  peer.setModelAdmin(actor, true)
  assert.equal(directory.session(first), null)
  assert.ok(directory.modelAdmin(actor))
  assert.equal(directory.modelAdmin({ ...actor, tenantId: 'south' }), false)
  const second = await directory.login('north', 'admin', name)
  peer.setModelAdmin(actor, false)
  assert.equal(directory.session(second), null)
  assert.equal(directory.modelAdmin(actor), false)
  directory.disable(actor)
  assert.throws(() => peer.setModelAdmin(actor, true))
})

const sdk = { skip: process.env.SISPACE_DSH_TEST !== '1', timeout: 15_000 }
for (const restore of [false, true]) test('首段后停用，后续文字和最终问答不能交付 / ' +
  (restore ? '立即重新启用' : '持续停用'), sdk, async t => {
  const { url, a, standard, load, connect } = fixture(t)
  const model = await local(t, 'live')
  const routes = [{ ...standard, endpoint: model.apiEndpoint }]
  const { answer } = load(routes)
  const admin = load(routes, connect()).catalog.manage!
  const db = new PgWorkspace(url, answer)
  t.after(() => db.close())
  const owner = { tenantId: a, userId: 'owner' }
  const { id } = await db.createEmployee(owner, { name: '专员', instructions: '说明', modelId: 'current' })
  const deltas: string[] = []
  const q = { employeeId: id, text: '政策', requestId: 'first' }
  await assert.rejects(db.turn(owner, q, undefined, {
    signal: t.signal, onText: async text => {
      deltas.push(text)
      const next = admin.change(a, 'admin', 'current', 'disable', admin.version(a))
      if (restore) admin.change(a, 'admin', 'current', 'enable', next.version)
      model.resume()
    },
  }), unavailable)
  assert.deepEqual(deltas, ['按最新制度，'])
  assert.deepEqual(await db.conversations(owner), [])
  if (!restore) await assert.rejects(db.turn(owner, { ...q, requestId: 'next' }), unavailable)
  // The transport cleans up asynchronously after generation cancellation.
  for (let n = 0; n < 100 && !admin.panel(a).models[0].calls; n++) {
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.equal(admin.panel(a).models[0].calls, 1)
  assert.equal(model.requests.length, 1)
})

test('失败探测也记录 API 尝试，错误不泄漏上游地址和内容，不重复出站', sdk, async t => {
  const { standard, load, a } = fixture(t)
  const model = await local(t, 'redirect')
  const admin = load([{ ...standard, endpoint: model.apiEndpoint }]).catalog.manage!
  const probe = () => admin.probe(a, 'owner', standard.id, admin.version(a), 'test-failure', t.signal, () => {})
  await assert.rejects(probe(), { code: 'PROBE_FAILED', status: 502 })
  await assert.rejects(probe(), { code: 'PROBE_USED', status: 409 })
  const row = admin.panel(a).models[0]
  assert.deepEqual([row.calls, row.failures, row.probes, row.metered, row.priced], [1, 1, 1, 0, 0])
  assert.equal(model.requests.length, 1)
})

test('上游缓存用量纳入统计，缺少缓存价格时不按普通单价估算', async t => {
  const { directory, a, load, routes } = fixture(t)
  const { catalog, answer } = load(routes)
  const entry: Entry = { id: 'current', name: '年度政策', enabled: true, protocol: 'messages',
    binding: answer.binding!(a, 'current'), price: { input: 15, output: 20 } }
  const record = (usage: { input: number; output: number }) => directory.models.record(a, entry, usage, true, false)
  const stream = (items: unknown[]) => new Response(items.map(x =>
    'data: ' + (typeof x === 'string' ? x : JSON.stringify(x)) + '\n\n').join('')).body!
  const messages = stream([
    { type: 'message_start', message: { usage: {
      input_tokens: 10, cache_creation_input_tokens: 1000, cache_read_input_tokens: 9000,
    } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '已回答' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } },
    { type: 'message_stop' },
  ])
  const chat = stream([
    { choices: [{ index: 0, delta: { content: '已回答' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 30 } } },
    '[DONE]',
  ])
  for await (const _ of messagesEvents(messages, record)) {}
  for await (const _ of chatEvents(chat, 'general', record)) {}
  const row = catalog.manage!.panel(a).models[0]
  assert.deepEqual([row.calls, row.inputTokens, row.outputTokens, row.priced, row.metered, row.estimatedCny], [2, 10110, 13, 0, 2, 0])
})

test('组织汇总按路由保留成功调用，矛盾用量不计入 Token、估价次数和金额', async t => {
  const { directory, a, load, standard } = fixture(t)
  const messages = { ...standard, protocol: 'messages' as const }
  const chat = { ...standard, id: 'chat', name: '补充政策', protocol: 'chat-completions' as const,
    endpoint: 'https://models.example.test/v1/chat/completions' }
  const { catalog, answer } = load([messages, chat])
  const stream = (items: unknown[]) => new Response(items.map(x =>
    'data: ' + (typeof x === 'string' ? x : JSON.stringify(x)) + '\n\n').join('')).body!
  async function record(route: typeof messages | typeof chat, events: (meter: (tokens: Tokens) => void) => AsyncGenerator<Uint8Array>) {
    const entry: Entry = { id: route.id, name: route.name, enabled: true,
      protocol: route.protocol,
      binding: answer.binding!(a, route.id), price: { input: 10, output: 30 } }
    let usage: Tokens | undefined
    for await (const _ of events(tokens => { usage = tokens })) {}
    directory.models.record(a, entry, usage, true, false)
  }
  const messagesCall = (output_tokens: unknown) => record(messages, meter => messagesEvents(stream([
    { type: 'message_start', message: { usage: { input_tokens: 11 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '已回答' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: {}, usage: { output_tokens: 5 } },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens } },
    { type: 'message_stop' },
  ]), meter))
  const chatCall = (fields: object) => record(chat, meter => chatEvents(stream([
    { choices: [{ index: 0, delta: { content: '已回答' }, finish_reason: 'stop' }] },
    { choices: [], usage: { prompt_tokens: 11, completion_tokens: 3, ...fields } },
    '[DONE]',
  ]), 'general', meter))
  const totals = () => catalog.manage!.panel(a).models.map(row => [row.id, row.calls, row.failures,
    row.inputTokens, row.outputTokens, row.metered, row.priced, row.estimatedCny])

  for (const value of [-1, 1.5, 1000000001, null, undefined, 4]) await messagesCall(value)
  await chatCall({ total_tokens: 99 })
  await chatCall({ prompt_tokens_details: { cached_tokens: 12 } })
  assert.deepEqual(totals(), [['current', 6, 0, 0, 0, 0, 0, 0], ['chat', 2, 0, 0, 0, 0, 0, 0]])

  await messagesCall(6)
  await chatCall({})
  await chatCall({ prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 })
  await chatCall({ total_tokens: 14, prompt_cache_hit_tokens: 3 })
  assert.deepEqual(totals(), [['current', 7, 0, 11, 6, 1, 1, 0.00029], ['chat', 5, 0, 22, 6, 3, 2, 0.0002]])
})
