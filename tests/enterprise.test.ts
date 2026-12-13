import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { request, type IncomingHttpHeaders } from 'node:http'
import test, { type TestContext } from 'node:test'
import type { Answer } from '../contracts.ts'
import { createApp } from '../http.ts'
import { Directory } from '../identity/index.ts'
import type { OidcBroker } from '../identity/oidc.ts'
import { PgWorkspace } from '../postgres/index.ts'
import { PostgresState } from '../postgres/state.ts'
import { freshUrl } from './fresh.ts'

const origin = 'https://portal.example.org'
const issuer = 'https://idp.invalid'
const authKey = '__Host-sispace_auth='
const sessionKey = '__Host-sispace_session='
const north = { tenantId: 'north', userId: 'lin' }
const south = { tenantId: 'south', userId: 'lin' }

type Response = { status: number; headers: IncomingHttpHeaders; body: string }
type Options = { data?: unknown; cookie?: string; csrf?: string; headers?: Record<string, string> }

function cookie(response: Response, key: string) {
  const value = response.headers['set-cookie']?.find(line => line.startsWith(key))
  assert.ok(value)
  for (const attribute of [/;\s*HttpOnly\b/i, /;\s*Secure\b/i, /;\s*Path=\/(?:;|$)/i]) {
    assert.match(value, attribute)
  }
  assert.doesNotMatch(value, /;\s*Domain=/i)
  return value.split(';')[0]
}

function denied(res: Response) {
  assert.equal(res.status, 303)
  assert.equal(res.headers.location, '/?sso=denied')
  assert.ok(!res.headers['set-cookie']?.some(line => /^__Host-sispace_session=[^;]/.test(line)))
  assert.doesNotMatch(JSON.stringify(res), /private-diagnostic|unmapped-subject/)
}

async function fixture(t: TestContext, answer: Answer = async () => ({ text: '模拟回答' })) {
  const url = freshUrl()
  const directory = new Directory(new PostgresState(url), Date.now, issuer)
  const workspace = new PgWorkspace(url, answer)
  directory.provisionFederated(north, '林甲', issuer, 'north-sub')
  directory.provisionFederated(south, '林乙', issuer, 'south-sub')
  // 此处验证真实 HTTP 路由和目录。HTTPS 令牌交换与签名在 oidc.test.ts 中单独覆盖。
  const pending = new Map<string, string>()
  const broker: Pick<OidcBroker, 'begin' | 'finish'> = {
    async begin() {
      const binding = randomBytes(32).toString('base64url')
      const state = randomBytes(32).toString('base64url')
      pending.set(binding, state)
      return { binding, url: issuer + '/authorize?state=' + state }
    },
    async finish(callback, binding) {
      const expected = pending.get(binding)
      pending.delete(binding)
      const url = new URL(callback)
      const code = url.searchParams.get('code')
      if (!expected || url.origin !== origin || url.pathname !== '/auth/callback' ||
          url.searchParams.get('state') !== expected || !code || code === 'rejected') {
        throw new Error('private-diagnostic')
      }
      if (code === 'wrong-issuer') return { issuer: 'https://other.invalid', subject: 'north-sub' }
      return { issuer, subject: code }
    },
  }
  const app = createApp(workspace, 'offline', directory, { origin, issuer, broker }).listen(0, '127.0.0.1')
  await once(app, 'listening')
  t.after(async () => {
    await new Promise<void>(resolve => app.close(() => resolve()))
    directory.close()
    await workspace.close()
  })
  const address = app.address()
  assert.ok(address && typeof address !== 'string')
  const port = address.port
  function call(path: string, options: Options = {}): Promise<Response> {
    const { data, cookie, csrf, headers } = options
    return new Promise((resolve, reject) => {
      const req = request({
        hostname: '127.0.0.1', port, path, method: data === undefined ? 'GET' : 'POST',
        headers: {
          host: 'portal.example.org', ...(cookie && { cookie }), ...(csrf && { 'x-csrf-token': csrf }),
          ...(data !== undefined && { origin, 'content-type': 'application/json' }), ...headers,
        },
      }, res => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', chunk => { body += chunk })
        res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body }))
        res.on('error', reject)
      })
      req.on('error', reject)
      req.end(JSON.stringify(data))
    })
  }
  async function begin() {
    const start = await call('/auth/login')
    assert.equal(start.status, 303)
    assert.equal(start.headers['cache-control'], 'no-store')
    const binding = cookie(start, authKey)
    assert.match(start.headers['set-cookie']!.join(';'), /SameSite=Lax/i)
    const address = new URL(start.headers.location!)
    assert.equal(address.origin, issuer)
    const state = address.searchParams.get('state')
    assert.ok(state)
    return { binding, path: '/auth/callback?state=' + state + '&code=' }
  }
  async function login(code: string) {
    const transaction = await begin()
    const callback = await call(transaction.path + code, {
      cookie: transaction.binding, headers: { 'sec-fetch-site': 'cross-site' },
    })
    assert.equal(callback.status, 303)
    assert.equal(callback.headers.location, '/')
    assert.equal(cookie(callback, authKey), authKey)
    const session = cookie(callback, sessionKey)
    const bootstrap = await call('/api/session', { cookie: session })
    assert.equal(bootstrap.status, 200)
    const info = JSON.parse(bootstrap.body)
    assert.equal(info.auth, 'oidc')
    assert.ok(info.csrf)
    assert.doesNotMatch(bootstrap.body, /north-sub|south-sub|idp\.invalid/)
    return { cookie: session, csrf: String(info.csrf), organization: info.organization, name: info.name }
  }
  return { call, begin, login, directory, workspace }
}

test('企业入口固定 Host，匿名用户须走 SSO，不接受密码或跨站 API', async t => {
  const { call, directory } = await fixture(t)
  const anonymous = await call('/api/session')
  assert.equal(anonymous.status, 401)
  assert.equal(JSON.parse(anonymous.body).error.code, 'SSO_REQUIRED')
  const wrong = { host: 'wrong.invalid', 'x-forwarded-host': 'portal.example.org' }
  for (const path of ['/', '/api/session', '/auth/login', '/auth/callback?code=fake']) {
    assert.equal((await call(path, { headers: wrong })).status, 403)
  }
  assert.equal((await call('/api/session', { headers: { 'sec-fetch-site': 'cross-site' } })).status, 403)
  assert.equal((await call('/auth/login', { headers: { 'sec-fetch-site': 'cross-site' } })).status, 403)
  assert.equal((await call('/auth/login?next=https://wrong.invalid')).headers.location, undefined)
  const password = await directory.provision({ tenantId: 'north', userId: 'local' }, '本地')
  const attempt = await call('/api/login', { data: { organization: 'north', username: 'local', password } })
  assert.ok([401, 403, 404, 405].includes(attempt.status))
  assert.equal(attempt.headers['set-cookie'], undefined)
  await assert.rejects(directory.provision(north))
})

test('回调缺少绑定、串用、重放、签发方不匹配、未登记身份均拒绝，不向浏览器暴露诊断', async t => {
  const { call, begin, directory } = await fixture(t)
  // 即使同一主体已在本地被另一签发方登记，也不能接受与当前入口不符的签发者。
  directory.provisionFederated({ ...north, tenantId: 'other' }, '其他账号', 'https://other.invalid', 'north-sub')
  const a = await begin()
  const b = await begin()
  denied(await call(a.path + 'north-sub'))
  denied(await call(a.path + 'north-sub', { cookie: b.binding }))
  denied(await call(b.path + 'south-sub', { cookie: b.binding }))
  const real = await call(a.path + 'north-sub', { cookie: a.binding })
  assert.equal(real.headers.location, '/')
  denied(await call(a.path + 'north-sub', { cookie: a.binding }))
  for (const code of ['unmapped-subject', 'wrong-issuer', 'rejected', 'lin', 'NORTH-SUB']) {
    const { path, binding } = await begin()
    denied(await call(path + code, { cookie: binding }))
  }
  assert.throws(() => directory.loginFederated(issuer, 'unmapped-subject'))
  assert.throws(() => directory.provisionFederated({ ...north, userId: 'copy' }, '重复', issuer, 'north-sub'))
  assert.deepEqual(directory.people(north), [])
})

test('拒绝重复 Cookie，同一浏览器切换企业身份使旧登录失效', async t => {
  const { call, begin, login } = await fixture(t)
  const a = await login('north-sub')
  assert.equal((await call('/api/session', { cookie: a.cookie + '; ' + a.cookie })).status, 401)
  const first = await begin()
  denied(await call(first.path + 'south-sub', { cookie: first.binding + '; ' + first.binding }))
  const next = await begin()
  const switched = await call(next.path + 'south-sub', { cookie: a.cookie + '; ' + next.binding })
  const updated = cookie(switched, sessionKey)
  assert.notEqual(updated, a.cookie)
  assert.equal((await call('/api/session', a)).status, 401)
  const current = await call('/api/session', { cookie: updated })
  assert.equal(JSON.parse(current.body).organization, 'south')
})

test('两家组织同名账号分别映射，隔离员工和会话，跨标签凭证及停用后重登均拒绝', async t => {
  const { call, login, directory, begin } = await fixture(t)
  const a = await login('north-sub')
  const b = await login('south-sub')
  assert.deepEqual([a.organization, a.name, b.organization, b.name], ['north', '林甲', 'south', '林乙'])
  const created = await call('/api/employees', { ...a, data: { name: '咨询助手', instructions: '内部说明' } })
  assert.equal(created.status, 201)
  const employeeId = JSON.parse(created.body).id
  const question = { employeeId, requestId: 'web1', text: '私聊' }
  const thread = await call('/api/turns', { ...a, data: question })
  assert.equal(thread.status, 200)
  assert.equal((await call('/api/conversations/' + JSON.parse(thread.body).id, b)).status, 404)
  assert.deepEqual(JSON.parse((await call('/api/employees', b)).body), [])
  assert.equal((await call('/api/turns', { ...b, data: question })).status, 404)
  assert.equal((await call('/api/employees', { cookie: b.cookie, csrf: a.csrf })).status, 403)
  assert.equal((await call('/api/turns', {
    ...a, data: question, headers: { origin: 'https://wrong.invalid' },
  })).status, 403)
  directory.disable(north)
  assert.equal((await call('/api/session', a)).status, 401)
  const callback = await begin()
  denied(await call(callback.path + 'north-sub', { cookie: callback.binding }))
  assert.equal((await call('/api/session', b)).status, 200)
  assert.equal((await call('/api/logout', { ...b, data: {} })).status, 200)
  assert.equal((await call('/api/session', b)).status, 401)
})

test('生成中停用企业身份，迟到回复无权落库或回传', async t => {
  const started = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<{ text: string }>()
  const { call, login, directory, workspace } = await fixture(t, () => {
    started.resolve()
    return gate.promise
  })
  const a = await login('north-sub')
  const actor = directory.subject(north)
  const employee = await workspace.createEmployee(actor, { name: '顾问', instructions: '内部说明' })
  const pending = call('/api/turns', {
    ...a, data: { employeeId: employee.id, requestId: 'one', text: '问题' },
  })
  await Promise.race([started.promise, pending.then(result => assert.fail('未开始生成，HTTP ' + result.status))])
  directory.disable(north)
  gate.resolve({ text: '保密正文' })
  const response = await pending
  assert.equal(response.status, 401)
  assert.doesNotMatch(response.body, /保密正文/)
  assert.deepEqual(await workspace.conversations(actor), [])
})
