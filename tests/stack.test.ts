import {publicationClient} from './publication-fixture.ts'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { provider } from './provider.ts'
import { local } from './model.ts'
import { testUrl } from './pg-env.ts'
import { effectiveDate } from '../knowledge/ontology.ts'

function enterpriseClock(at: number) {
  const policy = JSON.stringify(new URL('../knowledge/policy.ts', import.meta.url).href)
  // 独立进程不会继承父进程的对象替换。预加载只作用于本次企业入口，且启动前自检。
  const preload = `
    import assert from 'node:assert/strict'
    import { getCallSites } from 'node:util'
    import { effectiveDate } from ${policy}
    const realNow = Date.now
    let sampled = 0
    Date.now = () => {
      const caller = getCallSites(2)[1]
      if (caller?.scriptName === ${policy} && caller.functionName === 'effectiveDate') {
        sampled++
        return ${at}
      }
      return realNow()
    }
    assert.equal(effectiveDate(''), ${JSON.stringify(effectiveDate('', at))})
    assert.equal(sampled, 1)
    const before = realNow()
    assert.ok(Date.now() >= before && Date.now() <= realNow())
  `
  return 'data:text/javascript;base64,' + Buffer.from(preload).toString('base64')
}

const skip = process.env.SISPACE_DSH_TEST !== '1'
for (const protocol of ['messages', 'chat-completions']) test(
  '独立企业进程 / 五轮问答、OIDC、租户模型目录、PostgreSQL、官方 DSH、重复提交、撤回与停用 / ' + protocol,
  { skip, timeout: 60_000 }, async t => {
    const { settings, cert, tlsKey, control } = await provider(t)
    const { requests, keyFile, apiEndpoint } = await local(t, 'ok', { cert, key: tlsKey })
    const { origin, host } = new URL(settings.redirectUri)
    const data = await mkdtemp(join(tmpdir(), 'sispace-enterprise-'))
    const ca = join(data, 'ca.pem')
    await writeFile(ca, cert)
    const catalog = join(data, 'catalog.json')
    const apiPath = protocol === 'messages' ? '/v1/messages' : '/v1/chat/completions'
    const namespace = randomBytes(4).toString('hex')
    const orgDemo = 'demo-' + namespace
    const orgOther = 'other-' + namespace
    const selected = { id: 'policy', name: '制度顾问专用' }
    const general = { id: 'general', name: '通用问答' }
    const other = { id: 'restricted', name: '另一组织专用' }
    const model = 'team/consultant-v1'
    const routes = [
      { ...general, organizations: [orgDemo], protocol: 'messages', model: 'team/base', endpoint: apiEndpoint, keyFile },
      { ...selected, organizations: [orgDemo], protocol, model, priceCnyPerMillion: { input: 2, output: 8 },
        ...(protocol === 'chat-completions' && { includeUsage: true }), endpoint: new URL(apiPath, apiEndpoint).href, keyFile },
      { ...other, organizations: [orgOther], protocol: 'messages', model: 'team/private', endpoint: apiEndpoint, keyFile },
    ]
    await writeFile(catalog, JSON.stringify({ defaultModelId: general.id, models: routes }), { mode: 0o600 })
    const key = (await readFile(keyFile, 'utf8')).trim()
    const socket = createServer().listen(Number(process.env.SISPACE_Q1_PORT ?? 0), '127.0.0.1')
    await once(socket, 'listening')
    const addr = socket.address()
    assert.ok(addr && typeof addr === 'object')
    const { port } = addr
    await new Promise<void>(resolve => socket.close(() => resolve()))
    const directory = { SISPACE_DATABASE_URL: testUrl(), SISPACE_OIDC_ISSUER: settings.issuer }
    const account = (user: string, sub?: string, org = orgDemo) => execFileSync(process.execPath, [
      'identity/admin.ts', ...(sub ? ['sso-create', org, user, user] : ['sso-disable', org, user]),
    ], { env: directory, input: sub, stdio: 'pipe' })
    account('owner', 'owner-1')
    account('lin', 'member-1')
    const role = (action: 'grant' | 'revoke') => execFileSync(process.execPath, [
      'identity/admin.ts', 'sso-models-' + action, orgDemo, 'owner',
    ], { env: directory, stdio: 'pipe' })
    role('grant')
    account('owner', 'owner-2', orgOther)
    assert.throws(() => account('another', 'member-1'))
    const parentClock = Date.now
    const clock = enterpriseClock(parentClock())
    const server = spawn(process.execPath, ['--import', './tests/fixtures/api-network.mjs', '--import', clock,
      'server.ts', '--enterprise'], {
      env: {
        ...directory, NODE_EXTRA_CA_CERTS: ca, SISPACE_DATABASE_URL: testUrl(),
        SISPACE_PORT: String(port), SISPACE_PUBLIC_ORIGIN: origin,
        SISPACE_OIDC_CLIENT_ID: settings.clientId, SISPACE_OIDC_CLIENT_SECRET: settings.clientSecret,
        SISPACE_MODEL_CATALOG_FILE: catalog,
      }, stdio: ['ignore', 'pipe', 'inherit'],
    })
    assert.equal(Date.now, parentClock)
    const closed = once(server, 'close')
    t.after(async () => {
      server.kill('SIGTERM')
      const [code] = await closed
      await rm(data, { recursive: true, force: true })
      assert.equal(code, 0)
    })
    await Promise.race([once(server.stdout, 'data'), closed.then(() => { throw Error('企业服务启动失败') })])

    async function call(path: string, cookie = '', csrf = '', payload?: object, method = payload ? 'POST' : 'GET') {
      const req = request({ hostname: '127.0.0.1', port, method, path, headers: {
        host, cookie, 'x-csrf-token': csrf,
        ...(payload && { 'content-length': Buffer.byteLength(JSON.stringify(payload)) }),
        ...(method === 'GET' ? {} : { origin, 'content-type': 'application/json' }),
      } })
      const response = once(req, 'response')
      req.end(JSON.stringify(payload))
      const [res] = await response
      let body = ''
      for await (const chunk of res) body += chunk
      for (const secret of [key, keyFile, settings.clientSecret, new URL(apiEndpoint).hostname, ...routes.map(r => r.model)]) {
        assert.ok(!body.includes(secret), '接口不得泄露凭据、内部模型名称、地址或路径')
      }
      const raw: string[] = res.headers['set-cookie'] ?? []
      return { status: res.statusCode, location: res.headers.location, body,
        cookie: (name: string) => raw.find(s => s.startsWith('__Host-sispace_' + name + '='))?.split(';')[0] }
    }

    async function login(subject: string, organization = orgDemo) {
      control.claims = { sub: subject }
      const start = await call('/auth/login')
      assert.equal(new URL(start.location).origin, settings.issuer)
      const grant = await fetch(start.location, { redirect: 'manual' })
      const url = new URL(grant.headers.get('location')!)
      const finish = await call(url.pathname + url.search, start.cookie('auth'))
      assert.equal(finish.location, '/')
      const cookie = finish.cookie('session')
      assert.ok(cookie)
      const session = JSON.parse((await call('/api/session', cookie)).body)
      assert.equal(session.mode, 'dsh')
      assert.equal(session.auth, 'oidc')
      assert.equal(session.modelAdmin, subject === 'owner-1' ? true : undefined)
      assert.equal(session.organization, organization)
      assert.deepEqual(session.models, organization === orgDemo ? [general, selected] : [other])
      assert.equal(session.defaultModelId, organization === orgDemo ? general.id : undefined)
      return async (route: string, body?: object, status = 200, method?: string) => {
        const result = await call('/api/' + route, cookie, session.csrf, body, method)
        assert.equal(result.status, status, route + (result.status === status ? '' : ' ' + result.body))
        if (route === 'turns/stream' && result.status === 200) {
          const frames = result.body.trim().split('\n').map(line => JSON.parse(line))
          assert.equal(frames.at(-1).type, 'done')
          assert.equal(frames[0].type, 'delta')
          assert.equal(frames.slice(0, -1).map(item => item.text).join(''), frames.at(-1).thread.messages[1].text)
          return frames.at(-1).thread
        }
        return JSON.parse(result.body)
      }
    }
    for (const path of ['/healthz','/readyz']) {
      const probe = await call(path)
      assert.equal(probe.status,200)
      assert.deepEqual(JSON.parse(probe.body),{ok:true})
    }
    const owner = publicationClient(await login('owner-1'))
    const member = await login('member-1')
    const outside = await login('owner-2', orgOther)
    await member('models', undefined, 403)
    await outside('models', undefined, 403)
    const introduction = { welcome: '你好，欢迎咨询', starters: ['假期制度有几天假期？'] }
    const profile = { ...introduction, name: '制度咨询', instructions: '仅依据当前资料。', modelId: selected.id }
    assert.equal((await outside('employees', profile, 409)).error.code, 'MODEL_UNAVAILABLE')
    const employee = await owner('employees', profile, 201)
    const path = 'employees/' + employee.id
    assert.equal(employee.modelId, selected.id)
    const denied = await owner(path, { ...profile, profileVersion: employee.profileVersion, modelId: other.id }, 409, 'PATCH')
    assert.equal(denied.error.code, 'MODEL_UNAVAILABLE')
    assert.deepEqual(await owner('employees'), [{ id: employee.id, profileVersion: employee.profileVersion, ...profile }])
    assert.deepEqual(await outside('employees'), [])
    const file = { filename: '制度.md', base64: Buffer.from('本次示例假期为 8 天。').toString('base64') }
    const preview = await owner(path + '/knowledge/preview', file)
    assert.deepEqual(preview, { title: '制度', sections: ['本次示例假期为 8 天。'] })
    assert.deepEqual(await owner(path + '/knowledge'), [])
    const [source] = await owner(path + '/knowledge/import', { ...file, title: '假期制度' }, 201)
    const prompt = { employeeId: employee.id, text: '假期制度有几天假期？', requestId: 'demo-01' }
    await member('turns', prompt, 404)
    await owner(path + '/sharing', { userId: 'lin', shared: true })
    const roster = await member('employees')
    assert.equal(roster.length, 1)
    const { accessVersion, ...visible } = roster[0]
    assert.ok(typeof accessVersion === 'string' && /^[0-9a-f]{64}$/.test(accessVersion), '成员版本格式无效')
    assert.deepEqual(visible, { ...introduction, id: employee.id, name: profile.name, instructions: '', access: 'member' })
    await member(path + '/knowledge/preview', file, 404)
    await member(path + '/knowledge/import', { ...file, title: '假期制度' }, 404)
    await member(path, { ...profile, profileVersion: employee.profileVersion, modelId: general.id }, 404, 'PATCH')
    await member('turns/stream', { ...prompt, modelId: general.id }, 400)
    await outside('turns', {...prompt, expectedAccessVersion: accessVersion}, 404)
    assert.equal(requests.length, 0)
    const result = await member('turns/stream', {...prompt, expectedAccessVersion: accessVersion})
    assert.equal(result.messages[1].text, '按最新制度，当前为 8 天 [1]。')
    assert.equal(result.messages[1].sources.length, 1)
    assert.equal((await member('turns', prompt)).id, result.id)
    const receiptInput = {...prompt,expectedAccessVersion:accessVersion}
    assert.deepEqual(await member('turns/receipt', receiptInput), {state:'completed',thread:result})
    await outside('turns/receipt', receiptInput, 404)
    assert.equal(requests.length, 1)
    assert.equal(requests[0].url, apiPath)
    assert.equal(requests[0].method, 'POST')
    assert.equal(requests[0].hasCredential, true)
    assert.equal(requests[0].body.model, model)
    assert.deepEqual(requests[0].body.messages.map(item => item.role),
      protocol === 'messages' ? ['user'] : ['system', 'user'])
    const sent = JSON.stringify(requests[0].body)
    assert.ok(sent.includes('本次示例假期为 8 天'))
    assert.ok(!sent.includes(accessVersion), '成员版本不得发给模型')
    for (const secret of [key, keyFile, settings.clientSecret, 'member-1', employee.id, source.id]) {
      assert.ok(!sent.includes(secret))
    }
    const panel = await owner('models')
    const usage = panel.models.find((item: { id: string }) => item.id === selected.id)
    assert.deepEqual(usage, { ...selected, protocol, enabled: true, calls: 1, failures: 0, probes: 0,
      inputTokens: 120, outputTokens: 23, metered: 1, priced: 1, estimatedCny: 0.000424 })
    const chat = 'conversations/' + result.id
    await owner(chat, undefined, 404)
    const corrections = ['首轮信息待核。','刚才说的日期需要更正。','正确的批次是门店乙。','请按更正后的批次整理沟通草稿。']
    for (const [i,text] of corrections.entries()) {
      const question = { ...prompt, conversationId: result.id, requestId: 'follow-'+i, text: '假期制度。'+text }
      const thread = await member('turns', question)
      assert.equal(thread.id,result.id)
      assert.equal(thread.messages.length,(i+2)*2)
      assert.equal(thread.messages.at(-2).text,question.text)
      assert.equal((await member('turns',question)).messages.length,thread.messages.length)
      assert.equal(requests.length,i+2)
      const body = JSON.stringify(requests[i+1].body)
      assert.ok(body.includes(text))
      if(i>0) assert.ok(body.includes(corrections[i-1]))
      assert.ok(!body.includes('member-1') && !body.includes(settings.clientSecret))
      await outside(chat,undefined,404)
    }
    assert.equal((await owner('models')).models[1].calls,5)
    const updated = await owner(path, { ...profile, profileVersion: employee.profileVersion, modelId: general.id }, 200, 'PATCH')
    assert.equal(updated.modelId, general.id)
    const follow = { ...prompt, requestId: 'demo-02', conversationId: result.id }
    assert.equal((await member('turns/stream', follow, 409)).error.code, 'MODEL_CHANGED')
    assert.equal((await member('turns', prompt)).id, result.id)
    assert.deepEqual(await member('turns/receipt', receiptInput), {state:'completed',thread:await member(chat)})
    await outside('turns/receipt', receiptInput, 404)
    await owner(path + '/knowledge/' + source.id, undefined, 200, 'DELETE')
    const removed = (await member(chat)).messages
    assert.equal(removed.length,10)
    for (const item of removed.filter((m:{role:string})=>m.role==='assistant')) {
      assert.equal(item.redacted,true)
      assert.equal(item.text,'相关资料已撤回，回答已隐藏。')
      assert.deepEqual(item.sources,[])
    }
    account('lin')
    await member(chat, undefined, 401)
    assert.equal(requests.length, 5)
    const probe = { version: panel.version, requestId: 'synthetic-probe' }
    const check = await owner('models/policy/probe', probe)
    assert.ok(check.totalMs >= check.firstTextMs)
    await owner('models/policy/probe', probe, 409)
    assert.equal(requests.length, 6)
    assert.doesNotMatch(JSON.stringify(requests[5].body), /本次示例|欢迎咨询|假期制度|member-1/)
    const totals = (await owner('models')).models[1]
    assert.equal(totals.calls, 6)
    assert.equal(totals.probes, 1)
    assert.equal(totals.estimatedCny.toFixed(6), "0.002544")
    const next = await owner('models/policy', { action: 'disable', version: panel.version })
    assert.equal(next.models[1].enabled, false)
    assert.deepEqual((await owner('access')).models, [general])
    role('revoke')
    await owner('models', undefined, 401)
  })
