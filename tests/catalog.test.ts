import './fixtures/api-network.mjs'
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { configureModels } from '../gateway/index.ts'
import { local } from './model.ts'

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'sispace-routes-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'models.json')
  const keyFile = join(dir, 'api.key')
  writeFileSync(keyFile, 'test-secret', { mode: 0o400 })
  const env = { SISPACE_MODEL_CATALOG_FILE: file }
  const route = { id: 'general', name: '日常问答', protocol: 'chat-completions', model: 'org/model',
    endpoint: 'https://api.example.test/chat/completions', keyFile, organizations: ['north'] }
  const configure = (value: unknown) => {
    writeFileSync(file, JSON.stringify(value), { mode: 0o600 })
    return configureModels(env, org => 'scoped-' + org)!
  }
  return { file, route, env, configure }
}

const unavailable = { status: 409, code: 'MODEL_UNAVAILABLE' }

test('只公开本组织模型名和别名，没有默认授权时必须明确选择', t => {
  const { route, configure } = fixture(t)
  const { catalog, answer } = configure({ defaultModelId: route.id, models: [route,
    { ...route, id: 'special', name: '专项问答', organizations: ['south'] }] })
  assert.equal(answer.binding!('scoped-north'), answer.binding!('scoped-north', route.id))
  const north = { models: [{ id: route.id, name: route.name }], defaultModelId: route.id }
  assert.deepEqual(catalog.available('scoped-north'), north)
  assert.deepEqual(catalog.available('scoped-south'), { models: [{ id: 'special', name: '专项问答' }] })
  assert.deepEqual(catalog.available('north'), { models: [] })
  assert.equal(catalog.select('scoped-north'), route.id)
  assert.equal(catalog.select('scoped-south', 'special'), 'special')
  assert.throws(() => catalog.select('scoped-south'), unavailable)
  assert.throws(() => catalog.select('scoped-north', 'special'), unavailable)
  assert.throws(() => answer.binding!('scoped-south', route.id), unavailable)
  const r = catalog.available('scoped-north')
  r.models[0].id = 'special'
  assert.deepEqual(catalog.available('scoped-north'), north)
})

test('路由重配后即使别名相同也须另开会话，展示名、超时和密钥轮换不影响会话', t => {
  const { route, configure } = fixture(t)
  const binding = (override = {}) => configure({ models: [{ ...route, ...override }] })
    .answer.binding!('scoped-north', route.id)
  const initial = binding()
  chmodSync(route.keyFile, 0o600)
  writeFileSync(route.keyFile, 'rotated')
  assert.equal(binding({ name: '新名称', timeoutMs: 9000 }), initial)
  const project = route.keyFile + '.project-b'
  writeFileSync(project, 'another-account', { mode: 0o600 })
  assert.equal(binding({ auth: 'bearer' }), initial)
  assert.notEqual(binding({ keyFile: project }), initial)
  assert.notEqual(binding({ auth: 'x-api-key' }), initial)
  assert.notEqual(binding({ model: 'changed' }), initial)
  assert.notEqual(binding({ endpoint: 'https://other.example.test/v1/chat/completions' }), initial)
})

test('拒绝不完整、含糊、越权或混合的配置，不尝试备用模型', t => {
  const { file, route, env, configure } = fixture(t)
  for (const bad of [
    null, {}, { models: [] }, { models: Array(129).fill(route) }, { models: [null] },
    { models: [route], defaultModelId: 'unknown' }, { models: [route], key: 'secret' },
    { models: [route, { ...route, id: 'second', name: ' ' + route.name }] },
    { models: [route, { ...route, name: '另一模型' }] },
  ]) assert.throws(() => configure(bad))
  for (const bad of [
    { organizations: undefined }, { organizations: [] }, { organizations: ['*'] },
    { organizations: ['north', 'beta/other'] }, { name: ' ' }, { id: 'Legacy' },
    { model: 123 }, { model: 'a..b' }, { protocol: 'messages' }, { protocol: 'unknown' },
    { limitField: 'unknown' }, { key: 'secret' }, { keyFile: undefined }, { auth: 'none' },
    { endpoint: 'http://127.0.0.1:8000/chat/completions' }, { timeoutMs: '1000' },
    { endpoint: 'https://api.example.test/v1/chat/completions?key=secret' },
  ]) assert.throws(() => configure({ models: [{ ...route, ...bad }] }))
  configure({ models: [route] })
  assert.throws(() => configureModels({ ...env, SISPACE_MODEL: 'test' }))
  assert.throws(() => configureModels({ ...env, SISPACE_DSH_LAUNCHER: '/opt/program' }))
  assert.throws(() => configureModels({ SISPACE_MODEL_CATALOG_FILE: './models.json' }))
  chmodSync(file, 0o620)
  assert.throws(() => configureModels(env))
  chmodSync(file, 0o600)
  chmodSync(route.keyFile, 0o640)
  assert.throws(() => configureModels(env))
})

test('单 API 接入必须指定一种协议和密钥，缺少可信组织时拒绝生成', t => {
  const { route } = fixture(t)
  const env = { SISPACE_MODEL: route.model, SISPACE_CHAT_COMPLETIONS_URL: route.endpoint,
    SISPACE_MODEL_KEY_FILE: route.keyFile }
  assert.throws(() => configureModels({ ...env, SISPACE_MESSAGES_URL: 'https://example.test/v1/messages' }))
  assert.throws(() => configureModels({ ...env, SISPACE_MODEL_KEY_FILE: undefined }))
  const { catalog, answer } = configureModels(env)!
  assert.equal(catalog.select('any'), 'default')
  assert.throws(() => answer({ employee: { id: 'employee', name: '合成', instructions: '回答' },
    text: '问题', sources: [], history: [] }), unavailable)
})

test('真实 DSH 通过所选路由调用 Chat API，限制字段由管理员决定，只发一次',
  { skip: process.env.SISPACE_DSH_TEST !== '1' }, async t => {
    const { requests, apiEndpoint } = await local(t, 'ok')
    const { route, configure } = fixture(t)
    const { answer } = configure({ models: [{ ...route, limitField: 'max_completion_tokens',
      endpoint: new URL('/v1/chat/completions', apiEndpoint).href }] })
    const input = { employee: { id: 'employee', name: '合成', instructions: '回答', modelId: route.id },
      text: '假期', sources: [], history: [] }
    const signal = AbortSignal.timeout(10_000)
    assert.throws(() => answer(input, { signal, tenantId: 'scoped-south' }), unavailable)
    assert.equal(requests.length, 0)
    const result = await answer(input, { signal, tenantId: 'scoped-north' })
    assert.match(result.text, /8 天/)
    assert.equal(requests.length, 1)
    const { body, hasCredential } = requests[0]
    assert.equal(hasCredential, true)
    assert.equal(body.max_tokens, undefined)
    assert.equal(Reflect.get(body, 'max_completion_tokens'), 2048)
    assert.equal(body.model, route.model)
    assert.doesNotMatch(JSON.stringify(body), /test-secret|scoped-north|org-secret/)
  })
