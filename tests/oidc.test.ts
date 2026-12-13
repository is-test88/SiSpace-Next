import assert from 'node:assert/strict'
import { once } from 'node:events'
import { request } from 'node:http'
import test from 'node:test'
import { OidcBroker } from '../identity/oidc.ts'
import { Directory } from '../identity/index.ts'
import { PgWorkspace } from '../postgres/index.ts'
import { PostgresState } from '../postgres/state.ts'
import { freshUrl } from './fresh.ts'
import { createApp } from '../http.ts'
import { provider } from './provider.ts'

const failure = { message: '企业登录未完成，请重新登录。' }

test('OIDC 拒绝明文、歧义地址、发现文档替代 issuer 或可变回调地址', () => {
  const base = { issuer: 'https://login.invalid', redirectUri: 'https://app.invalid/auth/callback',
    clientId: 'test-client', clientSecret: 'synthetic-only-1234567890' }
  for (const item of [
    { issuer: 'http://login.invalid' }, { issuer: 'https://name@login.invalid' },
    { issuer: base.issuer + '?id=1' }, { issuer: base.issuer + '/.well-known/openid-configuration' },
    { redirectUri: 'http://app.invalid/auth/callback' }, { redirectUri: base.redirectUri + '#top' },
    { redirectUri: base.redirectUri + '?next=/other' }, { redirectUri: 'https://app.invalid/elsewhere' },
    { clientId: '' }, { clientSecret: ' ' },
  ]) assert.throws(() => new OidcBroker({ ...base, ...item }), failure)
})

test('本地合成 IdP 通过 HTTPS 完成发现、授权、令牌交换和 JWKS 验签', async t => {
  const { broker, authorize, settings, stats, control } = await provider(t)

  await t.test('一次兑换只返回签发方和主体，并发回调只访问一次令牌端点', async () => {
    const { callback, binding } = await authorize()
    const first = broker.finish(callback.href, binding)
    await assert.rejects(broker.finish(callback.href, binding), failure)
    assert.deepEqual(await first, { issuer: settings.issuer, subject: 'member-1' })
    await assert.rejects(broker.finish(callback.href, binding), failure)
    assert.equal(stats.grants, 1)
    assert.equal(stats.keys, 1)
  })

  await t.test('状态、随机数、PKCE 和浏览器绑定独立，授权码串用由令牌端点拒绝', async () => {
    const a = await authorize()
    const b = await authorize()
    for (const key of ['state', 'nonce', 'code_challenge']) {
      assert.notEqual(a.url.searchParams.get(key), b.url.searchParams.get(key))
    }
    assert.notEqual(a.binding, b.binding)
    const before = stats.grants
    await assert.rejects(broker.finish(a.callback.href, b.binding), failure)
    await assert.rejects(broker.finish(b.callback.href, b.binding), failure)
    assert.equal(stats.grants, before)
    a.callback.searchParams.set('code', b.callback.searchParams.get('code')!)
    await assert.rejects(broker.finish(a.callback.href, a.binding), failure)
    assert.equal(stats.pkceFailures, 1)
  })

  await t.test('回调拒绝替换源、路径、重定向参数、混入令牌、重复或缺失参数，失败后不能重放', async () => {
    const before = stats.grants
    for (const change of [
      (url: URL) => { url.host = 'wrong.invalid' },
      (url: URL) => { url.pathname = '/other' },
      (url: URL) => { url.hash = 'fragment' },
      (url: URL) => url.searchParams.set('next', 'https://wrong.invalid'),
      (url: URL) => url.searchParams.set('id_token', 'invalid'),
      (url: URL) => url.searchParams.set('iss', 'https://wrong.invalid'),
      (url: URL) => url.searchParams.set('client_id', 'other'),
      (url: URL) => url.searchParams.append('code', 'other'),
      (url: URL) => url.searchParams.append('state', 'other'),
      (url: URL) => url.searchParams.delete('state'),
      (url: URL) => url.searchParams.delete('code'),
      (url: URL) => url.searchParams.set('error', 'access_denied'),
    ]) {
      const { callback, binding } = await authorize()
      const original = callback.href
      change(callback)
      await assert.rejects(broker.finish(callback.href, binding), failure)
      await assert.rejects(broker.finish(original, binding), failure)
    }
    assert.equal(stats.grants, before)
  })

  await t.test('五分钟后与服务重启后未完成的绑定均失效', async sub => {
    const { callback, binding } = await authorize()
    await assert.rejects(new OidcBroker(settings).finish(callback.href, binding), failure)
    const expired = Date.now() + 300_001
    sub.mock.method(Date, 'now', () => expired)
    await assert.rejects(broker.finish(callback.href, binding), failure)
  })

  await t.test('拒绝相同 kid 的伪造签名和缺少 ID Token 的回包', async () => {
    for (const mode of ['forge', 'omitToken'] as const) {
      const { callback, binding } = await authorize()
      control[mode] = true
      try {
        await assert.rejects(broker.finish(callback.href, binding), failure)
      } finally {
        control[mode] = false
      }
    }
  })

  await t.test('拒绝合法签名但签发方、受众、授权方、主体、随机数或时效不正确的 ID Token', async () => {
    const now = Math.floor(Date.now() / 1000)
    for (const claims of [
      { iss: 'https://wrong.invalid' }, { nonce: 'other' }, { sub: '' }, { sub: ' ' },
      { aud: 'other' }, { aud: [settings.clientId, 'other'], azp: settings.clientId },
      { azp: 'other' }, { exp: now - 1 }, { nbf: now + 20 }, { iat: now + 120 }, { iat: now - 120 },
    ]) {
      const { callback, binding } = await authorize()
      control.claims = claims
      try {
        await assert.rejects(broker.finish(callback.href, binding), failure)
      } finally {
        control.claims = {}
      }
    }
  })

  await t.test('不接受签发方替换、HTTP 端点或 PKCE 降级，恢复正确发现文档后可重试', async () => {
    const client = new OidcBroker(settings)
    for (const metadata of [
      { issuer: 'https://wrong.invalid' }, { token_endpoint: 'http://127.0.0.1/token' },
      { jwks_uri: 'http://127.0.0.1/keys' }, { authorization_endpoint: 'http://127.0.0.1/auth' },
      { code_challenge_methods_supported: ['plain'] }, { id_token_signing_alg_values_supported: ['none'] },
    ]) {
      control.metadata = metadata
      await assert.rejects(client.begin(), failure)
    }
    control.metadata = {}
    assert.ok((await client.begin()).binding)
  })

  await t.test('真实应用路由经合成 HTTPS IdP 验签，只为正确签名和预登记身份建立会话', async sub => {
    const { issuer, redirectUri } = settings
    const { origin, host } = new URL(redirectUri)
    const url = freshUrl()
    const directory = new Directory(new PostgresState(url), Date.now, issuer)
    directory.provisionFederated({ tenantId: 'demo', userId: 'lin' }, '林', issuer, 'member-1')
    const workspace = new PgWorkspace(url, async () => ({ text: '演示' }))
    const app = createApp(workspace, 'offline', directory, { origin, issuer, broker })
      .listen(0, '127.0.0.1')
    await once(app, 'listening')
    sub.after(async () => { app.close(); app.closeAllConnections(); await workspace.close(); directory.close() })
    const address = app.address()
    assert.ok(address && typeof address !== 'string')
    const { port } = address
    async function get(path: string, cookie = '') {
      const req = request({ hostname: '127.0.0.1', port, path, headers: { host, cookie } })
      const response = once(req, 'response')
      req.end()
      const [res] = await response
      let body = ''
      for await (const chunk of res) body += chunk
      const cookies: string[] = res.headers['set-cookie'] ?? []
      return { body, location: res.headers.location, cookie: (key: string) =>
        cookies.find(line => line.startsWith('__Host-sispace_' + key + '='))?.split(';')[0] }
    }
    for (const forge of [true, false]) {
      control.forge = forge
      const start = await get('/auth/login')
      assert.equal(new URL(start.location).origin, issuer)
      const response = await fetch(start.location, { redirect: 'manual' })
      const callback = new URL(response.headers.get('location')!)
      assert.equal(callback.origin, origin)
      const final = await get(callback.pathname + callback.search, start.cookie('auth'))
      if (forge) {
        assert.equal(final.location, '/?sso=denied')
        assert.equal(final.cookie('session'), undefined)
      } else {
        assert.equal(final.location, '/')
        const profile = JSON.parse((await get('/api/session', final.cookie('session'))).body)
        assert.deepEqual([profile.auth, profile.organization, profile.userId], ['oidc', 'demo', 'lin'])
      }
    }
  })
})
