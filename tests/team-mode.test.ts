import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { local } from './model.ts'
import { testUrl } from './pg-env.ts'
import { fixtureOwner, freshUrl } from './fresh.ts'
import { randomBytes } from 'node:crypto'

test('企业运维使用已有凭据目录核查同名账号，预览期间保留绑定和账号状态', async t => {
  const url = freshUrl()
  const owner = await fixtureOwner(url)
  const config = mkdtempSync(join(tmpdir(), 'sispace-e1-enterprise-'))
  t.after(async () => { rmSync(config, {recursive:true, force:true}); await owner.end() })
  writeFileSync(join(config, 'enterprise.json'), JSON.stringify({ SISPACE_DATABASE_URL: url,
    SISPACE_OIDC_ISSUER: 'https://e1-synthetic.invalid', SISPACE_OIDC_CLIENT_SECRET: '合成保密凭据' }), {mode:0o600})
  const command = (action: string, org = 'e1-enterprise', subject?: string) => spawnSync(process.execPath,
    ['identity/admin.ts', action, org, 'lin', ...(subject ? ['合成保密显示名'] : [])],
    {env:{CREDENTIALS_DIRECTORY:config}, input:subject, encoding:'utf8', timeout:10_000})
  assert.equal(command('sso-create', 'e1-enterprise', 'synthetic-private-sub').status, 0)
  assert.equal(command('sso-create', 'e1-second', 'synthetic-second-sub').status, 0)
  await owner.query(`INSERT INTO schedules(id,tenantId,userId,requestId,employeeId,binding,name,prompt,repeat,time,date,nextAt,version)
    VALUES ('enterprise','e1-enterprise','lin','1','employee','binding','保密排程','保密提问','daily','08:00','',10,1)`)
  const snapshot = async () => (await owner.query(`SELECT a.tenantId,a.enabled,a.version,f.xmin::text AS mapping_version,
    a.xmin::text AS account_version,(SELECT count(*) FROM sessions) AS sessions
    FROM accounts a JOIN federated f USING(tenantId,userId) ORDER BY a.tenantId`)).rows
  const before = await snapshot()
  const preview = command('sso-disable-preview')
  assert.equal(preview.status, 0)
  assert.equal(preview.stderr, '')
  assert.match(preview.stdout, /e1-enterprise \/ lin（企业账号，已启用）/)
  assert.match(preview.stdout, /已启用排程  1 条/)
  assert.match(preview.stdout, /紧急停用可直接执行 sso-disable/)
  assert.doesNotMatch(preview.stdout, /保密|e1-second|synthetic|https?:|postgres:/)
  assert.match(command('sso-disable-preview', 'e1-second').stdout, /已启用排程  0 条/)
  const wrongType = spawnSync(process.execPath, ['identity/admin.ts', 'disable-preview', 'e1-enterprise', 'lin'],
    {env:{SISPACE_DATABASE_URL:url}, encoding:'utf8', timeout:10_000})
  assert.equal(wrongType.status, 1)
  assert.equal(wrongType.stdout, '')
  assert.match(wrongType.stderr, /无法确认有效账号/)
  assert.deepEqual(await snapshot(), before)
  assert.equal(command('sso-disable').status, 0)
  const disabled = command('sso-disable-preview')
  assert.equal(disabled.status, 1)
  assert.equal(disabled.stdout, '')
  assert.match(disabled.stderr, /无法确认有效账号/)
  const after = await snapshot()
  assert.equal(after[0].enabled, '0')
  assert.equal(after[0].version, '2')
  assert.equal(after[0].mapping_version, before[0].mapping_version)
  assert.deepEqual(after[1], before[1])
})

test('同一组织和端口在资料摘录与远程 API 间切换后，旧页面和旧登录不得继续提问', {
  skip: process.env.SISPACE_DSH_TEST !== '1', timeout: 20_000,
}, async t => {
  const { apiEndpoint, keyFile, requests } = await local(t, 'ok')
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const addr = probe.address()
  assert.ok(addr && typeof addr === 'object')
  const org = 'team-' + randomBytes(6).toString('hex')
  const env = { SISPACE_DATABASE_URL: testUrl(), SISPACE_PORT: String(addr.port) }
  const origin = 'http://127.0.0.1:' + addr.port
  await new Promise<void>(resolve => probe.close(() => resolve()))
  const command = (action: string, ...args: string[]) => execFileSync(process.execPath, [
    'identity/admin.ts', action, org, 'operator', ...args,
  ], { env, encoding: 'utf8' })
  const password = command('create', '用户').trim().split('\n').at(-1)!
  command('models-grant')
  const base = origin + '/api/'
  async function start(online: boolean) {
    const child = spawn(process.execPath, ['--import', './tests/fixtures/api-network.mjs', 'server.ts', '--team'], {
      env: { ...env, ...(online && { SISPACE_MODEL_KEY_FILE: keyFile,
        SISPACE_MESSAGES_URL: apiEndpoint, SISPACE_MODEL: 'example' }) }, stdio: ['ignore', 'pipe', 'inherit'],
    })
    const closed = once(child, 'close')
    const stop = async () => {
      if (child.exitCode === null) child.kill()
      const [code] = await closed
      assert.equal(code, 0)
    }
    t.after(() => { if (child.exitCode === null) child.kill('SIGKILL') })
    const lines = createInterface({ input: child.stdout })
    const first = await lines[Symbol.asyncIterator]().next()
    assert.ok(first.value?.includes(origin))
    return stop
  }
  async function login(online: boolean) {
    const headers = { origin, 'content-type': 'application/json' }
    const login = await fetch(base + 'login', { method: 'POST', headers,
      body: JSON.stringify({ organization: org, username: 'operator', password }) })
    const cookie = login.headers.get('set-cookie')!.split(';')[0]
    const session = await (await fetch(base + 'session', { headers: { cookie } })).json()
    assert.equal(session.mode, online ? 'dsh' : 'offline')
    assert.equal(session.modelAdmin, online ? true : undefined)
    return { ...headers, cookie, 'x-csrf-token': session.csrf }
  }
  function post(headers: Record<string, string>, path: string, data: object) {
    return fetch(base + path, { headers, method: 'POST', body: JSON.stringify(data) })
  }
  const stop = await start(false)
  const offline = await login(false)
  const employee = await (await post(offline, 'employees', { name: '合成', instructions: '测试' })).json()
  assert.ok(employee.id)
  const question = { requestId: 'from-old-page', text: '不应发送', employeeId: employee.id }
  await stop()

  const stopApi = await start(true)
  assert.equal((await fetch(base + 'access', { headers: offline })).status, 401)
  assert.equal((await post(offline, 'turns', question)).status, 401)
  const online = await login(true)
  assert.equal((await fetch(base + 'models', { headers: online })).status, 200)
  const panel = await (await fetch(base + 'models', { headers: online })).json()
  assert.equal((await post(online, 'models/default', { version: panel.version, action: 'enable',
    endpoint: 'https://fake.example.test/v1/messages' })).status, 400)
  assert.equal((await post(online, 'models/default/probe', { version: panel.version, requestId: 'synthetic-test',
    text: '不应发送' })).status, 400)
  await stopApi()

  const stopAgain = await start(false)
  assert.equal((await post(online, 'turns', question)).status, 401)
  assert.equal(requests.length, 0)
  await stopAgain()
})
