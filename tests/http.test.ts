import {publicationClient} from './publication-fixture.ts'
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getCallSites } from 'node:util'
import { createApp } from '../http.ts'
import { effectiveDate } from '../knowledge/ontology.ts'
import { examples, localActor } from '../local.ts'
import { freshUrl } from './fresh.ts'
import { PgWorkspace } from '../postgres/index.ts'
import { createAnswer } from '../runtime/index.ts'

function pinBusinessDate(t: TestContext) {
  const realNow = Date.now
  const at = realNow()
  const policy = new URL('../knowledge/policy.ts', import.meta.url).href
  t.mock.method(Date, 'now', () => {
    const caller = getCallSites(3)[2]
    return caller?.scriptName === policy && caller.functionName === 'effectiveDate' ? at : realNow()
  })
  assert.equal(effectiveDate(''), effectiveDate('', at))
}

async function setup(t: TestContext, executable?: string) {
  const db = new PgWorkspace(freshUrl(), createAnswer({ executable }))
  await db.seed(localActor, examples)
  const mode = executable ? 'dsh' : 'offline'
  const app = createApp(db, mode)
  app.listen(0, '127.0.0.1')
  await once(app, 'listening')
  t.after(async () => {
    await new Promise<void>(resolve => app.close(() => resolve()))
    await db.close()
  })
  const info = app.address()
  assert.ok(info && typeof info === 'object')
  const origin = 'http://127.0.0.1:' + info.port
  const entry = await fetch(origin + '/api/session')
  assert.equal(entry.status, 200)
  const { csrf, mode: actual } = await entry.json()
  assert.equal(actual, mode)
  const raw = entry.headers.get('set-cookie')!
  assert.match(raw, /HttpOnly; SameSite=Strict/)
  const cookie = raw.split(';')[0]
  const headers = { cookie, 'x-csrf-token': csrf, 'content-type': 'application/json', origin }
  const call = async (path: string, method = 'GET', data?: unknown, expected = 200) => {
    const response = await fetch(origin + '/api/' + path, { method, headers, body: JSON.stringify(data) })
    const value = await response.json()
    assert.equal(response.status, expected, JSON.stringify(value))
    return value
  }
  return { origin, headers, call }
}

test('页面及所有前端模块可加载，内部源码、数据库和测试入口均不对外提供', async t => {
  const { origin, headers } = await setup(t)
  const html = await fetch(origin)
  assert.match(html.headers.get('content-security-policy')!, /frame-ancestors 'none'/)
  const markup = await html.text()
  const assets = Array.from(markup.matchAll(/(?:src|href)="\/(assets\/[\w-]+\.(?:css|js))"/g), m => m[1])
  assert.ok(assets.some(x => x.endsWith('.js')) && assets.some(x => x.endsWith('.css')))
  const modules = (await readdir(new URL('../dist/assets/', import.meta.url)))
    .filter(file => file.endsWith('.js')).map(file => 'assets/' + file)
  for (const page of ['workflows', 'collaboration', 'schedules']) {
    const chunk = modules.find(file => file.startsWith('assets/' + page + '-'))
    assert.ok(chunk && !assets.includes(chunk), page + ' 应独立构建且不由首页预加载')
  }
  for (const asset of new Set([...assets, ...modules, 'brand.svg', 'THIRD-PARTY-NOTICES.md'])) {
    const response = await fetch(origin + '/' + asset)
    assert.equal(response.status, 200, asset)
    if (asset.endsWith('.js')) {
      assert.match(response.headers.get('content-type')!, /javascript/)
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), await readFile(new URL('../dist/' + asset, import.meta.url)))
    }
    if (asset.endsWith('.md')) assert.match(await response.text(), /react/i)
  }
  for (const path of ['app.ts', 'app.tsx', 'assets.ts', 'identity/oidc.ts', 'postgres/index.ts', 'server.ts', 'postgres/state.sql', 'tests/fixtures/dsh.mjs', 'web%2Fapp.ts']) {
    assert.equal((await fetch(origin + '/' + path, { headers })).status, 404)
  }
})

test('阻止跨站访问、校验失败、身份注入、格式错误和超大请求', async t => {
  const { origin, headers, call } = await setup(t)
  const endpoint = origin + '/api/employees'
  assert.equal((await fetch(endpoint)).status, 401)
  const post = async (extra: Record<string, string>, body = '{}') =>
    (await fetch(endpoint, { headers: { ...headers, ...extra }, method: 'POST', body })).status
  assert.equal(await post({origin: 'https://other.invalid'}), 403)
  assert.equal(await post({'x-csrf-token': 'invalid'}), 403)
  assert.equal(await post({'content-type': 'text/plain'}), 415)
  assert.equal(await post({}, 'null'), 400)
  assert.equal(await post({}, '{'), 400)
  assert.equal(await post({}, 'a'.repeat(140_000)), 413)
  const error = await call('employees', 'POST', { name: 'HR', instructions: '私聊', userId: 'other' }, 400)
  assert.equal(error.error.code, 'INVALID_REQUEST')
  assert.equal((await call('employees')).length, 2)
})

test('创建员工、编辑、录入资料、提问、原请求重放、追问、撤回及历史重读', async t => {
  pinBusinessDate(t)
  const { call } = await setup(t)
  const employee = await call('employees', 'POST', { name: '接待', instructions: '从资料查找' }, 201)
  const path = 'employees/' + employee.id
  const edited = await call(path, 'PATCH', { profileVersion: employee.profileVersion, name: '接待助手', instructions: '核对会务信息' })
  assert.equal(edited.name, '接待助手')
  const publish=publicationClient((url,body,status,method)=>call(url,method ?? (body ? 'POST' : 'GET'),body,status))
  const source = await publish(path + '/knowledge', { title: '会务签到', content: '签到请到云杉厅。' }, 201)
  assert.deepEqual(await call(path + '/knowledge'), [source])
  const input = { employeeId: employee.id, text: '会务签到在哪里？', requestId: 'one' }
  const lookup = (data: object = input, status = 200) => call('turns/receipt','POST',data,status)
  assert.deepEqual(await lookup(), {state:'missing'})
  await lookup({...input,requestId:''},400)
  await lookup({...input,tenantId:'client'},400)
  const turn = await call('turns', 'POST', input)
  assert.deepEqual(await lookup(), {state:'completed',thread:turn})
  assert.equal((await lookup({...input,text:'另一个问题'},409)).error.code,'REQUEST_CONFLICT')
  assert.deepEqual(turn.messages[1].sources, [source])
  assert.match(turn.messages[1].text, /云杉厅/)
  assert.deepEqual(await call('turns', 'POST', input), turn)
  const conflict = await call('turns', 'POST', { ...input, text: '另一个问题' }, 409)
  assert.equal(conflict.error.code, 'REQUEST_CONFLICT')
  const next = await call('turns', 'POST', { ...input, text: '再说一次', conversationId: turn.id, requestId: 'two' })
  assert.equal(next.messages.length, 4)
  assert.equal((await call('conversations')).length, 1)
  await publish(path + '/knowledge/' + source.id,{},200,'DELETE')
  const history = await call('conversations/' + turn.id)
  assert.equal(history.messages[1].redacted, true)
  assert.equal(history.messages[3].redacted, true)
  assert.doesNotMatch(JSON.stringify(history), /云杉厅/)
  assert.deepEqual(await call('turns', 'POST', input), history)
  assert.deepEqual(await lookup(), {state:'completed',thread:history})
  assert.deepEqual(await call(path + '/knowledge'), [])
})

test('贯穿 HTTP、工作区和合成 DSH 子进程，核对来源与受限历史，屏蔽异常', async t => {
  pinBusinessDate(t)
  const dir = await mkdtemp(join(tmpdir(), 'sispace-http-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const executable = join(dir, 'stub.mjs')
  const source = await readFile(new URL('./fixtures/dsh.mjs', import.meta.url), 'utf8')
  await writeFile(executable, '#!' + process.execPath + '\n' + source, { mode: 0o700 })
  const { call } = await setup(t, executable)
  const employeeId = (await call('employees'))[0].id
  const ask = (text: string, requestId: string, conversationId?: string, status = 200) =>
    call('turns', 'POST', { employeeId, text, requestId, conversationId }, status)
  const first = await ask('绩效目标怎么沟通', 'first')
  assert.ok(first.messages[1].sources.length > 0)
  const followup = await ask('事实有变', 'second', first.id)
  const reply = JSON.parse(followup.messages[3].text.slice(2))
  assert.equal(reply.context.history[0].text, '绩效目标怎么沟通')
  assert.doesNotMatch(JSON.stringify(reply), /SECRET|IT 服务助手/)
  const error = await ask('stderr', 'third', first.id, 502)
  assert.doesNotMatch(JSON.stringify(error), /SECRET/)
  assert.equal((await call('conversations/' + first.id)).messages.length, 4)
})

test('T3C / 默认三入口拒绝拟稿，不能静默变为普通咨询或占用请求键', async t=>{
  const {call}=await setup(t)
  const employeeId=(await call('employees'))[0].id
  const question={employeeId,text:'拟稿',requestId:'disabled'}
  for (const path of ['turns','turns/stream','turns/receipt']) {
    const result=await call(path,'POST',{...question,draft:{v:1,action:'create',sources:[]}},403)
    assert.equal(result.error.code,'DRAFT_DISABLED')
  }
  assert.deepEqual(await call('turns/receipt','POST',question),{state:'missing'})
})

test('E4C 两个窗口读同版，改名不能覆盖新指令，显式核对后才能保存', async t => {
  const { call } = await setup(t)
  const original = { name: '顾问', instructions: '旧指令' }
  const first = await call('employees', 'POST', original, 201)
  const path = 'employees/' + first.id
  const read = async () => (await call('employees')).find((item: {id: string}) => item.id === first.id)
  const second = await read()
  assert.deepEqual(second, first)
  assert.ok(first.profileVersion)
  await call(path, 'PATCH', original, 400)
  await call(path, 'PATCH', { ...original, profileVersion: 'invalid' }, 400)
  const other = await call('employees', 'POST', original, 201)
  await call(path, 'PATCH', { ...original, profileVersion: other.profileVersion }, 409)
  const saved = await call(path, 'PATCH', { ...original, instructions: '甲新指令', profileVersion: first.profileVersion })
  const stale = { ...original, name: '乙改名', profileVersion: second.profileVersion }
  const conflict = await call(path, 'PATCH', stale, 409)
  assert.equal(conflict.error.code, 'PROFILE_CHANGED')
  assert.deepEqual(await read(), saved)
  const merged = await call(path, 'PATCH', { ...stale, instructions: saved.instructions, profileVersion: saved.profileVersion })
  assert.equal(merged.instructions, '甲新指令')
  assert.equal(merged.name, '乙改名')
  assert.deepEqual(await read(), merged)
})
