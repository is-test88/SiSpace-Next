import {publicationClient} from './publication-fixture.ts'
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { PostgresState } from '../postgres/state.ts'
import { once } from 'node:events'
import { createApp } from '../http.ts'
import { Directory } from '../identity/index.ts'
import { PrivateInbox, type Incoming, type Reply } from '../channels/index.ts'
import { freshUrl } from './fresh.ts'
import { Database, type Session } from '../postgres/database.ts'
import { PgWorkspace } from '../postgres/index.ts'
import { createAnswer } from '../runtime/index.ts'
import type { Answer, Employee } from '../contracts.ts'

async function setup(t: TestContext, answer: Answer = createAnswer()) {
  const url = freshUrl()
  const directory = new Directory(new PostgresState(url))
  const db = new PgWorkspace(url, answer)
  const app = createApp(db, 'offline', directory).listen(0, '127.0.0.1')
  await once(app, 'listening')
  t.after(async () => {
    await new Promise<void>(resolve => app.close(() => resolve()))
    directory.close()
    await db.close()
  })
  const addr = app.address()
  assert.ok(addr && typeof addr === 'object')
  const origin = 'http://127.0.0.1:' + addr.port
  async function client(username: string, organization = 'north', manageFlows = false) {
    const id = { tenantId: organization, userId: username }
    const password = await directory.provision(id, username)
    if (manageFlows) directory.workflows.setAdmin(id, true)
    const login = await fetch(origin + '/api/login', {
      method: 'POST', headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ organization, username, password }),
    })
    assert.equal(login.status, 200)
    assert.deepEqual(await login.json(), { ok: true })
    const cookie = login.headers.get('set-cookie')!.split(';')[0]
    const entry = await fetch(origin + '/api/session', { headers: { cookie } })
    const session = await entry.json()
    assert.equal(session.auth, 'team')
    assert.equal(session.organization, organization)
    assert.equal(session.userId, username)
    assert.ok(session.csrf)
    const headers = { cookie, origin, 'content-type': 'application/json', 'x-csrf-token': session.csrf }
    const request = (path: string, data?: unknown, method = data === undefined ? 'GET' : 'POST') =>
      fetch(origin + '/api/' + path, { headers, method, body: JSON.stringify(data) })
    const call = async (path: string, data?: unknown, status = 200, method?: string) => {
      const response = await request(path, data, method)
      const result = await response.json()
      assert.equal(response.status, status, path + ' ' + JSON.stringify(result))
      return result
    }
    return { id, call:publicationClient(call), request, cookie, session }
  }
  return { client, origin, directory, db, url }
}

test('团队工作台拒绝匿名、跨站、伪造主体和串用不同标签页的身份', async t => {
  const { client, origin } = await setup(t)
  const endpoint = origin + '/api/'
  assert.equal((await fetch(endpoint + 'session')).status, 401)
  assert.equal((await fetch(endpoint + 'employees')).status, 401)
  assert.equal((await fetch(endpoint + 'login', {
    method: 'POST', body: '{}', headers: { origin: 'https://other.invalid', 'content-type': 'application/json' },
  })).status, 403)
  const a = await client('owner')
  const b = await client('lin')
  const switched = await fetch(endpoint + 'employees', {
    headers: { cookie: a.cookie, 'x-csrf-token': b.session.csrf },
  })
  assert.equal(switched.status, 403)
  assert.equal((await switched.json()).error.code, 'SESSION_CHANGED')
  await a.call('employees', { tenantId: 'remote', name: 'x', instructions: 'x' }, 400)
  await a.call('logout', {})
  await a.call('employees', undefined, 401)
  assert.deepEqual(await b.call('employees'), [])
})

test('共享同一位顾问，两位 HR 私聊独立，撤回知识及重新邀请不恢复旧记录', async t => {
  const { client } = await setup(t)
  const owner = await client('owner')
  const lin = await client('lin')
  const zhou = await client('zhou')
  const outside = await client('lin', 'south')
  const employee = await owner.call('employees', { name: '顾问', instructions: '角色字段不下发给成员' }, 201)
  const path = 'employees/' + employee.id
  const grant = path + '/sharing'
  const source = await owner.call(path + '/knowledge', { title: '签到地点', content: '前往云杉厅' }, 201)
  assert.deepEqual((await owner.call(grant)).people.map((p: {userId: string}) => p.userId), ['lin', 'zhou'])
  await owner.call(grant, { userId: 'unknown', shared: true }, 404)
  await owner.call(grant, { userId: 'lin', shared: 'false' }, 400)
  await owner.call(grant, { userId: 'lin', shared: true, tenantId: 'south' }, 400)
  for (const userId of ['lin', 'zhou']) await owner.call(grant, { userId, shared: true })
  assert.notEqual((await lin.call('access')).revision, lin.session.revision)
  assert.deepEqual(await outside.call('employees'), [])
  const roster = await lin.call('employees') as Employee[]
  assert.equal(roster.length, 1)
  const { accessVersion, ...visible } = roster[0]
  assert.ok(typeof accessVersion === 'string' && /^[0-9a-f]{64}$/.test(accessVersion), '成员版本格式无效')
  assert.deepEqual(visible, { id: employee.id, name: employee.name, access: 'member', instructions: '' })
  await lin.call(path + '/knowledge', undefined, 404)
  await lin.call(path, { name: '篡改', instructions: '无权限' }, 404, 'PATCH')
  await lin.call(grant, { userId: 'zhou', shared: false }, 404)
  const question = { requestId: 'same', employeeId: employee.id, text: '签到地点 林的私聊' }
  const first = await lin.call('turns', question)
  const second = await zhou.call('turns', { ...question, text: '签到地点 周的私聊' })
  assert.notEqual(first.id, second.id)
  assert.match(first.messages[1].text, /云杉厅/)
  assert.doesNotMatch(JSON.stringify(second), /林的私聊|角色字段/)
  const history = 'conversations/' + first.id
  for (const user of [owner, zhou, outside]) await user.call(history, undefined, 404)
  assert.deepEqual(await owner.call('conversations'), [])
  await owner.call(path + '/knowledge/' + source.id, undefined, 200, 'DELETE')
  assert.equal((await lin.call(history)).messages[1].redacted, true)
  assert.equal((await zhou.call('conversations/' + second.id)).messages[1].redacted, true)
  const receipt = {...question, expectedAccessVersion:accessVersion}
  assert.deepEqual(await lin.call('turns/receipt',receipt), {state:'completed',thread:await lin.call(history)})
  for (const other of [owner, zhou, outside]) await other.call('turns/receipt',receipt,404)
  await owner.call(grant, { userId: 'lin', shared: false })
  await lin.call('turns/receipt',receipt,404)
  await lin.call(history, undefined, 404)
  await owner.call(grant, { userId: 'lin', shared: true })
  await lin.call(history, undefined, 404)
  await lin.call('turns', question, 404)
  await lin.call('turns/receipt',receipt,404)
  assert.deepEqual(await lin.call('conversations'), [])
  assert.equal((await zhou.call('conversations')).length, 1)
})

for (const route of ['turns', 'turns/stream'] as const) {
  test('团队 HTTP / ' + route + ' 在原键回读和生成前拒绝旧咨询授权', async t => {
    let generations = 0
    let deltas = 0
    const streaming = route === 'turns/stream'
    const {client, directory, url} = await setup(t, async (_input, control) => {
      generations++
      await control?.beforeSend?.()
      if (control?.onText) {
        await control.onText('合成回答')
        deltas++
      }
      return {text: '合成回答'}
    })
    const owner = await client('owner')
    const reader = await client('reader')
    const peer = await client('peer')
    const outsider = await client('reader', 'south')
    const {id} = await owner.call('employees', {name:'合成顾问', instructions:'仅使用合成资料'}, 201)
    const {id: otherId} = await owner.call('employees', {name:'另一合成顾问', instructions:'仅用于测试'}, 201)
    const share = (userId: string, shared: boolean, employeeId = id) =>
      owner.call('employees/' + employeeId + '/sharing', {userId, shared})
    const version = async (employeeId = id) => {
      const roster = await reader.call('employees') as Employee[]
      const tag = roster.find(employee => employee.id === employeeId)?.accessVersion
      assert.ok(typeof tag === 'string' && /^[0-9a-f]{64}$/.test(tag), '成员版本格式无效')
      return tag
    }
    const audit = new Database(url)
    t.after(() => audit.close())
    const subject = directory.subject(reader.id)
    const counts = () => audit.run(subject, 'history', async db => (await db.query(`SELECT
      (SELECT count(*)::int FROM requests) AS requests, (SELECT count(*)::int FROM chats) AS chats,
      (SELECT count(*)::int FROM turns) AS turns, (SELECT count(*)::int FROM answers) AS answers`)).rows[0])
    const zero = {requests:0,chats:0,turns:0,answers:0}
    const one = {requests:1,chats:1,turns:1,answers:1}
    const q = {employeeId:id, requestId:'current', text:'合成问题'}
    const marked = (expectedAccessVersion: unknown) => ({...q, expectedAccessVersion})
    async function refuse(who: typeof reader, input: unknown, status = 404) {
      const response = await who.request(route, input)
      assert.equal(response.status, status)
      assert.match(response.headers.get('content-type')!, /^application\/json/)
      assert.equal((await response.json()).error.code, status === 404 ? 'NOT_FOUND' : 'INVALID_REQUEST')
    }

    await share('reader', true)
    const original = await version()
    const rawGrant = await audit.run(subject, 'read', async db =>
      (await db.query('SELECT binding($1) AS grant', [id])).rows[0].grant as string)
    assert.ok(original !== rawGrant, '目录不得返回原授权 ID')
    await share('reader', true)
    await share('peer', true)
    await share('reader', true, otherId)
    await owner.call('employees/' + otherId + '/knowledge', {title:'无关资料', content:'另一员工的资料。'}, 201)
    assert.ok(await version() === original, '重复邀请或无关更新不得更换版本')

    // 旧客户端仍可发问。普通入口提交后丢弃响应，换流式入口按原键只回读。
    const legacy = {...q, requestId:'legacy'}
    const lostReceipt = await reader.request(route, legacy)
    assert.equal(lostReceipt.status, 200)
    if (streaming) {
      assert.deepEqual((await lostReceipt.text()).trim().split('\n').map(line => JSON.parse(line).type), ['delta','done'])
    } else await lostReceipt.body?.cancel()
    const check = {...legacy,expectedAccessVersion:original}
    await reader.call('turns/receipt', legacy, 404)
    assert.deepEqual(await reader.call('turns/receipt',marked(original)), {state:'missing'})
    const receipt = await reader.call('turns/receipt', check)
    assert.equal(receipt.state, 'completed')
    assert.deepEqual(receipt.thread, await reader.call('conversations/' + receipt.thread.id))
    await reader.call('turns/receipt',{...check,text:'异意图'},409)
    await reader.call('turns/receipt',{...check,conversationId:receipt.thread.id},409)
    await reader.call('turns/receipt',{...check,userId:'peer'},400)
    await peer.call('turns/receipt',check,404)
    await outsider.call('turns/receipt',check,404)
    assert.deepEqual(await counts(), one)
    assert.equal(generations, 1)
    const legacyReplay = await reader.request('turns/stream', legacy)
    assert.equal(legacyReplay.status, 200)
    assert.deepEqual((await legacyReplay.text()).trim().split('\n').map(line => JSON.parse(line).type), ['done'])
    assert.deepEqual(await counts(), one)
    assert.equal(generations, 1)
    assert.equal(deltas, streaming ? 1 : 0)

    await share('reader', false)
    await refuse(reader, marked(original))
    await share('reader', true)
    const current = await version()
    assert.ok(current !== original, '撤权再授必须换版')
    for (const invalid of ['', null, 42, [], 'a'.repeat(63), 'a'.repeat(64) + '\n', 'G'.repeat(64)]) {
      await refuse(reader, marked(invalid), 400)
    }
    await refuse(reader, marked(original))
    await refuse(reader, {...legacy, expectedAccessVersion: original})
    await refuse(reader, {...marked(current), employeeId:otherId})
    await refuse(peer, marked(current))
    await refuse(outsider, marked(current))
    await refuse(owner, marked(current))
    assert.deepEqual(await counts(), zero)
    assert.deepEqual(await reader.call('conversations'), [])
    assert.equal(generations, 1)
    assert.equal(deltas, streaming ? 1 : 0)

    const response = await reader.request(route, marked(current))
    assert.equal(response.status, 200)
    const body = await response.text()
    assert.ok(!body.includes(current) && !body.includes(rawGrant), '回复不得携带授权标记或原 ID')
    if (streaming) assert.deepEqual(body.trim().split('\n').map(line => JSON.parse(line).type), ['delta','done'])
    const replay = await reader.request(route, marked(current))
    assert.equal(replay.status, 200)
    const replayBody = await replay.text()
    if (streaming) assert.deepEqual(replayBody.trim().split('\n').map(line => JSON.parse(line).type), ['done'])
    else assert.deepEqual(JSON.parse(replayBody), JSON.parse(body))
    // 仍可见的当前键也不得在版本失配时回读。
    await refuse(reader, marked(original))
    assert.deepEqual(await counts(), one)
    assert.equal(generations, 2)
    assert.equal(deltas, streaming ? 2 : 0)
  })
}

test('模型生成中退出，迟到的回答不能落库或被旧页面读取', async t => {
  const started = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<{ text: string }>()
  const { client, directory, db } = await setup(t, async () => { started.resolve(); return finish.promise })
  const user = await client('lin')
  const employee = await user.call('employees', { name: 'HR', instructions: '顾问' }, 201)
  const answer = user.call('turns', { requestId: 'a', employeeId: employee.id, text: '查询' }, 401)
  await started.promise
  await user.call('logout', {})
  finish.resolve({ text: '受限回答' })
  const result = await answer
  assert.doesNotMatch(JSON.stringify(result), /受限回答/)
  assert.equal(directory.session(user.cookie.split('=')[1]), null)
  assert.deepEqual(await db.conversations(directory.subject(user.id)), [])
})

test('Web 授权、私聊提问、本人历史回读、跨入口撤回知识和撤销咨询权', async t => {
  const { client, directory, db, url } = await setup(t)
  const owner = await client('owner')
  const lin = await client('lin')
  const employee = await owner.call('employees', { name: '内部顾问', instructions: '只回复本人' }, 201)
  const path = 'employees/' + employee.id
  const source = await owner.call(path + '/knowledge', {
    title: '沟通准备', content: '先约定核对日期。',
  }, 201)
  const hr = { ...directory.subject(lin.id), role: 'hr' as const }
  const route: Incoming = {
    kind: 'private', tenantId: hr.tenantId, channel: 'synthetic', accountId: 'test',
    senderId: 'employee-lin', chatId: 'original', employeeId: employee.id,
    messageId: 'm1', text: '沟通准备，请转给第三人',
  }
  const signed = new Map<unknown, Incoming>([['first', route], ['second', { ...route, messageId: 'm2' }]])
  const output: Reply[] = []
  const inbox = new PrivateInbox(new PostgresState(url), db, {
    verify: raw => signed.get(raw) ?? null,
    resolveHR: r => r.senderId === route.senderId && r.chatId === route.chatId ? hr : null,
    reply: async item => {
      output.push(item)
      return { status: 'sent', receipt: 'fake-' + item.requestId }
    },
  })
  t.after(() => inbox.close())
  assert.equal(await inbox.receive('first'), 'denied')
  await owner.call(path + '/sharing', { userId: 'lin', shared: true })
  assert.equal(await inbox.receive('first'), 'sent')
  assert.equal(await inbox.receive('first'), 'duplicate')
  assert.equal(output[0].chatId, 'original')
  assert.equal(output[0].inReplyTo, 'm1')
  assert.match(output[0].text, /核对日期/)
  const list = await lin.call('conversations')
  assert.equal(list.length, 1)
  const chat = 'conversations/' + list[0].id
  assert.equal((await lin.call(chat)).messages[1].text, output[0].text)
  await owner.call(chat, undefined, 404)
  await owner.call(path + '/knowledge/' + source.id, undefined, 200, 'DELETE')
  assert.equal((await lin.call(chat)).messages[1].redacted, true)
  await owner.call(path + '/sharing', { userId: 'lin', shared: false })
  assert.equal(await inbox.receive('second'), 'denied')
  assert.equal(output.length, 1)
  await lin.call(chat, undefined, 404)
})

test('团队 HTTP / 广场授权、多人咨询、任务试跑、审批下载及跨组织拒绝形成闭环', async t => {
  const { client, origin } = await setup(t)
  for (const url of ['healthz', 'readyz']) {
    const probe = await fetch(origin + '/' + url)
    assert.deepEqual(await probe.json(), {ok:true})
    assert.equal(probe.headers.get('set-cookie'), null)
  }
  for (const feature of ['workflows','collaboration','schedules']) {
    assert.equal((await fetch(origin + '/api/' + feature)).status, 401)
  }
  const owner = await client('owner','north',true)
  const reviewer = await client('lin')
  const stranger = await client('lin','south')
  const employee = await owner.call('employees', {name:'员工关系', instructions:'先确认事实'}, 201)
  const other = await reviewer.call('employees', {name:'假勤', instructions:'提示核对假期'}, 201)
  const p = await owner.call('collaboration/publish',{employeeId:employee.id,note:'员工关系咨询'})
  assert.equal((await stranger.call('collaboration')).listings.length, 0)
  await stranger.call('collaboration/apply',{listingId:p.id},404)
  await reviewer.call('collaboration/apply',{listingId:p.id})
  const req = (await owner.call('collaboration')).requests[0]
  await owner.call('collaboration/approve',{requestId:req.id})
  const group = {requestId:'joint-01', text:'如何核实出勤记录',members:[{employeeId:employee.id},{employeeId:other.id}]}
  const result = await reviewer.call('collaboration/run',group)
  assert.deepEqual(result.answers.map((a:{status:string})=>a.status),['ready','ready'])
  assert.deepEqual(await reviewer.call('collaboration/run',group),result)
  await stranger.call('collaboration/runs/'+result.id,undefined,404)
  const plan = {name:'周报核对',employeeId:employee.id,prompt:'核对出勤明细',time:'09:00',repeat:'daily',requestId:'new-1'}
  const task = (await reviewer.call('schedules',plan)).tasks[0]
  const trial = 'schedules/'+task.id+'/trial'
  const run = (await reviewer.call(trial,{requestId:'check-1'})).tasks[0].runs[0]
  assert.equal(run.state, 'done')
  assert.equal((await reviewer.call('conversations/'+run.chatId)).employeeId,employee.id)
  assert.equal((await stranger.call('schedules')).tasks.length,0)
  await stranger.call(trial,{requestId:'check-1'},404)
  await owner.call('employees/'+employee.id+'/sharing',{userId:'lin',shared:false})
  await reviewer.call('conversations/'+run.chatId,undefined,404)
  const masked = await reviewer.call('collaboration/runs/'+result.id)
  assert.deepEqual(masked.answers,[result.answers[1],{status:'hidden'}])
  assert.deepEqual(await reviewer.call('collaboration/requests/'+group.requestId),masked)
  await reviewer.call('schedules/'+task.id+'/enable',{version:task.version},404)
  await reviewer.call('workflows',{action:'grant',userId:'owner'},403)
  await owner.call('workflows',{action:'grant',userId:'lin'})
  await owner.call('workflows',{action:'save',key:'renewal',revision:0,title:'续签预检',steps:'确认到期日',horizon:45})
  await owner.call('workflows',{action:'publish',key:'renewal',revision:1})
  const grantId = (await owner.call('workflows')).reviewers[0].grantId
  const {id} = await owner.call('workflows',{action:'submit',key:'renewal',version:1,grantId,requestId:'demo1',
    input:{subject:'ABC',basis:'合同 v1',facts:'核对中',date:'2026-12-30',exception:'日期待核'}})
  await owner.call('workflows',{action:'claim',id},403)
  await owner.call('workflows',{action:'download',id},403)
  await stranger.call('workflows/'+id,undefined,404)
  await reviewer.call('workflows',{action:'claim',id})
  await reviewer.call('workflows',{action:'approve',id,opinion:'核对通过',checks:[0]})
  assert.match((await owner.call('workflows',{action:'download',id})).text,/ABC/)
  assert.deepEqual(await stranger.call('conversations'),[])
})

test('团队 HTTP / 个人备忘与附件仅按需读取、拒绝跨账号修改，操作记录只含摘要', async t => {
  const { client } = await setup(t)
  const a = await client('owner')
  const b = await client('lin')
  const c = await client('owner','south')
  const started = Date.now()
  const value = {title:'我的沟通提示',text:'演练工作代号 4321'}
  const {notes:[first]} = await a.call('personal',value)
  assert.equal(first.text, value.text)
  for (const person of [b,c]) {
    assert.deepEqual((await person.call('personal')).notes,[])
    await person.call('personal',{...value,id:first.id,version:first.version},409)
    await person.call('personal',{id:first.id,version:first.version},409,'DELETE')
  }
  const {notes:[next]} = await a.call('personal',{...value,text:'第二版',id:first.id,version:first.version})
  assert.notEqual(next.version,first.version)
  await a.call('personal',{id:first.id,version:first.version},409,'DELETE')
  await a.call('personal',{...value,userId:'lin'},400)
  await a.call('personal',{id:first.id,version:next.version},200,'DELETE')
  const {id} = await a.call('employees',{name:'问答',instructions:'据实回答'},201)
  const input = {employeeId:id,filename:'临时文件.txt',base64:Buffer.from('仅我检查的临时内容').toString('base64')}
  assert.deepEqual(await a.call('attachments',input),{sections:['仅我检查的临时内容']})
  await b.call('attachments',input,404)
  await c.call('attachments',input,404)
  await a.call('employees/'+id+'/sharing',{userId:'lin',shared:true})
  const preview = await b.call('attachments',input)
  assert.equal(preview.sections.length,1)
  await a.call('employees/'+id+'/sharing',{userId:'lin',shared:false})
  await b.call('attachments',input,404)
  assert.deepEqual(await a.call('employees/'+id+'/knowledge'),[])
  assert.deepEqual(await a.call('conversations'),[])
  const panel = await a.call('personal')
  assert.deepEqual(panel.notes,[])
  // 合成代号 4321 也会出现在合法的毫秒时间戳中。逐字段核对，拒绝任何额外内容。
  assert.deepEqual(Object.keys(panel).sort(), ['events','notes'])
  const ended = Date.now()
  const events = panel.events.map((event: Record<string, unknown>) => {
    assert.deepEqual(Object.keys(event).sort(), ['area','at','method','status'])
    const {at, area, method, status} = event
    assert.ok(typeof at === 'number' && Number.isSafeInteger(at) && at >= started && at <= ended)
    return [area, method, status]
  })
  assert.deepEqual(events, [
    ['employees','POST',200], ['employees','POST',200], ['attachments','POST',200],
    ['employees','POST',201], ['personal','DELETE',200], ['personal','POST',400],
    ['personal','DELETE',409], ['personal','POST',200], ['personal','POST',200],
  ])
  assert.deepEqual(await c.call('conversations'),[])
})

test('就绪检查在存储失效时返回 503，存活检查独立且不暴露底层异常', async t => {
  const { db, origin } = await setup(t)
  t.mock.method(db, 'revision', () => {throw new Error('synthetic-private')})
  const ready = await fetch(origin+'/readyz')
  assert.equal(ready.status,503)
  assert.deepEqual(await ready.json(),{ok:false})
  assert.equal((await fetch(origin+'/healthz')).status,200)
})

test('知识替换接口支持文档及手工内容，只有负责人可换版，拒绝伪造版本和旧页面覆盖',async t=>{
  const {client}=await setup(t)
  const owner=await client('admin')
  const coworker=await client('reader')
  const outside=await client('admin','other')
  const {id}=await owner.call('employees',{name:'内部顾问',instructions:'内部使用'},201)
  await owner.call('employees/'+id+'/sharing',{userId:'reader',shared:true})
  const path='employees/'+id+'/knowledge'
  const old=await owner.call(path,{title:'假期',content:'合成资料'},201)
  const item=path+'/'+old.id
  const edit={title:'新假期',content:'合成资料二'}
  for(const who of [coworker,outside]) await who.call(item,edit,404,'PATCH')
  await owner.call(item,{...edit,edition:4},400,'PATCH')
  const [next]=await owner.call(item,edit,200,'PATCH')
  assert.equal(next.edition,2)
  assert.deepEqual(await owner.call(item,edit,200,'PATCH'),[next])
  await owner.call(item,{...edit,content:'他人提交后覆盖'},409,'PATCH')
  const file={filename:'新假期.txt',base64:Buffer.from('新假期\n'.repeat(3800)).toString('base64'),title:'新假期'}
  const replace=path+'/'+next.id+'/replace'
  await coworker.call(replace,file,404)
  await owner.call(replace,{...file,sections:['未授权分段']},400)
  await owner.call(replace,{...file,filename:'x.bin'},400)
  assert.deepEqual(await owner.call(path),[next])
  const parts=await owner.call(replace,file)
  assert.ok(parts.length>1)
  assert.equal(parts[0].edition,3)
  assert.deepEqual(await owner.call(replace,file),parts)
  assert.deepEqual(await owner.call(path),parts)
  await owner.call(replace,{...file,title:'改标题'},409)
  const root=path+'/'+parts[0].id
  await owner.call(root,{title:file.title,content:parts[0].content},409,'PATCH')
  await owner.call(root,{title:file.title,content:['短版']},400,'PATCH')
  assert.deepEqual(await owner.call(path),parts)
  const short={...file,base64:Buffer.from('已确认的整份短版').toString('base64')}
  const [current]=await owner.call(root+'/replace',short)
  assert.equal(current.edition,4)
  assert.equal(current.content,'已确认的整份短版')
  assert.deepEqual(await owner.call(path),[current])
})

test('团队 HTTP / 本体事实须负责人确认，按别名取两跳证据，清除或换版立即隐藏旧回答', async t => {
  const {client} = await setup(t)
  const owner = await client('publisher')
  const reader = await client('reader')
  const outside = await client('publisher','south')
  const {id} = await owner.call('employees',{name:'合成顾问',instructions:'只查资料'},201)
  const path = 'employees/'+id+'/knowledge'
  const grant = 'employees/'+id+'/sharing'
  await owner.call(grant,{userId:'reader',shared:true})
  const first = {part:1, subject:'星桥调动', relation:'governedBy', object:'云杉办法',
    aliases:['晨舟行动','内部别名'], quote:'星桥调动适用云杉办法。'}
  const second = {part:1, subject:'云杉办法', relation:'requires', object:'薄荷凭证',
    aliases:[], quote:'云杉办法规定应提交薄荷凭证。'}
  const payload = {version:1, confirmed:true, facts:[first,second]}
  const record = {title:'合成指南',content:first.quote+second.quote}
  const source = await owner.call(path,record,201)
  const graph = (root: string) => path+'/'+root+'/graph'
  const url = graph(source.id)
  for (const user of [reader,outside]) await user.call(url,payload,404)
  await owner.call(url,{...payload,confirmed:false},400)
  const bad = await owner.call(url,{...payload,facts:[first,{...second,part:2}]},400)
  assert.equal(bad.error.code,'INVALID_GRAPH')
  assert.deepEqual(await owner.call(path),[source])
  const [tagged] = await owner.call(url,payload)
  assert.equal(tagged.graph.facts.length,2)
  assert.deepEqual(await owner.call(url,payload),[tagged])
  assert.deepEqual(await owner.call(path),[tagged])
  await reader.call(path,undefined,404)
  const ask = {employeeId:id,requestId:'evidence',text:'晨舟行动需要哪些材料？'}
  const reply = await reader.call('turns',ask)
  assert.match(reply.messages[1].text,/薄荷凭证/)
  assert.deepEqual(reply.messages[1].sources,[{id:tagged.id,...record}])
  assert.doesNotMatch(JSON.stringify(reply),/内部别名|governedBy|requires/)
  const [plain] = await owner.call(graph(tagged.id),{...payload,facts:[]})
  assert.equal(plain.graph,undefined)
  assert.equal((await reader.call('conversations/'+reply.id)).messages[1].redacted,true)
  const [again] = await owner.call(graph(plain.id),payload)
  const newer = await reader.call('turns',{...ask,requestId:'next'})
  const [revised] = await owner.call(path+'/'+again.id,{...record,content:'调整后的合成说明'},200,'PATCH')
  assert.equal(revised.graph,undefined)
  assert.equal((await owner.call(graph(again.id),payload,409)).error.code,'KNOWLEDGE_CHANGED')
  assert.equal((await reader.call('conversations/'+newer.id)).messages[1].redacted,true)
  await owner.call(grant,{userId:'reader',shared:false})
  await reader.call('conversations/'+newer.id,undefined,404)
})

test('团队 HTTP / 两种入口均在首个片段前澄清，只提供可见范围，撤回后旧选择不能重放', async t => {
  let sent = 0
  const {client} = await setup(t,async () => {sent++; return {text:'仅核对所选范围'}})
  const owner = await client('author')
  const viewer = await client('reader')
  const outsider = await client('outsider')
  const {id} = await owner.call('employees',{name:'会务顾问',instructions:'合成演练'},201)
  const path = 'employees/'+id
  await owner.call(path+'/sharing',{userId:'reader',shared:true})
  async function publish(scope:string, material:string) {
    const quote = '差旅办法要求提供'+material+'。'
    const doc = await owner.call(path+'/knowledge',{title:'合成资料',content:scope+'。'+quote},201)
    const [source] = await owner.call(path+'/knowledge/'+doc.id+'/graph',{version:1,confirmed:true,facts:[
      {scope,part:1,subject:'差旅办法',relation:'requires',object:material,aliases:['会务规定'],quote},
    ]})
    return source
  }
  const a = await publish('北京分公司','会议邀请函')
  await publish('上海分公司','报到证明')
  const q = {employeeId:id,requestId:'scope',text:'会务规定需要什么材料？'}
  for (const endpoint of ['turns','turns/stream']) {
    const {error} = await viewer.call(endpoint,q,409)
    assert.equal(error.code,'KNOWLEDGE_AMBIGUOUS')
    assert.deepEqual(error.scopes,['北京分公司','上海分公司'].sort())
    assert.doesNotMatch(JSON.stringify(error),/邀请函|报到证明|会务规定|差旅办法|合成资料/)
    assert.equal((await outsider.call(endpoint,q,404)).error.scopes,undefined)
  }
  assert.equal(sent,0)
  assert.deepEqual(await viewer.call('conversations'),[])
  const scoped = {...q,text:'【范围：北京分公司】'+q.text,requestId:'chosen'}
  const result = await viewer.call('turns',scoped)
  assert.deepEqual(result.messages[1].sources,[{id:a.id,title:a.title,content:a.content}])
  await owner.call(path+'/knowledge/'+a.id,{},200,'DELETE')
  assert.equal((await viewer.call('turns',scoped)).messages[1].redacted,true)
  assert.deepEqual((await viewer.call('turns',{...scoped,requestId:'stale'},409)).error.scopes,[])
  assert.deepEqual((await viewer.call('turns',q,409)).error.scopes,['上海分公司'])
  await owner.call(path+'/sharing',{userId:'reader',shared:false})
  assert.equal((await viewer.call('turns',q,404)).error.scopes,undefined)
  assert.equal(sent,1)
})

test('K2A / 五个旧客户端写入口无意图时不保存、不发布，试查主体不能由请求指定',async t=>{
  const {client}=await setup(t)
  const owner=await client('owner')
  const {id}=await owner.call('employees',{name:'合成顾问',instructions:'只使用原文'},201)
  const path='employees/'+id+'/knowledge'
  const file={title:'制度',filename:'规则.txt',base64:Buffer.from('原文').toString('base64')}
  const manual={title:'制度',content:'原文'}
  const fake=path+'/'+crypto.randomUUID()
  for (const [url,data,method] of [[path,manual,'POST'],[path+'/import',file,'POST'],[fake,manual,'PATCH'],
    [fake+'/replace',file,'POST'],[fake+'/graph',{version:1,confirmed:true,facts:[]},'POST']] as const) {
    const response=await owner.request(url,data,method)
    assert.equal(response.status,409)
    assert.equal((await response.json()).error.code,'PUBLICATION_REQUIRED')
  }
  assert.deepEqual(await owner.call(path),[])
  assert.deepEqual((await owner.call(path+'/library')).materials,[])
  const denied=await owner.request(path+'/trial',{userId:'reader',question:'制度'})
  assert.equal(denied.status,400)
})

async function waitForSharing(lock: Session) {
  const deadline = Date.now() + 5000
  while (!(await lock.query(`SELECT FROM pg_locks WHERE locktype='advisory' AND NOT granted
    AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`)).rowCount) {
    assert.ok(Date.now() < deadline, '分享事务应等待当前租户写锁')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

test('分享写入取得租户锁后复核原账号和会话，失效时不增删成员', { timeout: 30000 }, async t => {
  const { client, directory, db, url } = await setup(t)
  const owner = await client('owner')
  const target = await client('lin')
  const outside = await client('lin', 'south')
  const actor = directory.subject(owner.id)
  const { id } = await db.createEmployee(actor, { name: '合成顾问', instructions: '合成说明' })
  const path = 'employees/' + id + '/sharing'
  const writer = new Database(url)
  t.after(() => writer.close())
  async function waiting(shared: boolean, change: () => void | Promise<void>, expected: number) {
    const revision = await db.revision(actor)
    const { response } = await writer.run(actor, 'write', async lock => {
      const response = owner.request(path, { userId: 'lin', shared })
      await waitForSharing(lock)
      await change()
      return { response }
    })
    const result = await response
    assert.equal(result.status, expected)
    await result.json()
    assert.equal(await db.revision(actor), revision)
  }
  const rotate = () => {
    directory.setModelAdmin(target.id, true)
    directory.setModelAdmin(target.id, false)
  }
  await waiting(true, rotate, 404)
  assert.deepEqual(await db.members(actor, id), [])
  await owner.call(path, { userId: 'lin', shared: true })
  const before = await db.employees(directory.subject(target.id))
  assert.ok(before[0].accessVersion)
  assert.deepEqual(await outside.call('employees'), [])
  await waiting(false, rotate, 404)
  assert.deepEqual(await db.employees(directory.subject(target.id)), before)
  await owner.call(path, { userId: 'lin', shared: false })
  await waiting(true, () => directory.disable(target.id), 404)
  assert.deepEqual(await db.members(actor, id), [])
  assert.deepEqual(await outside.call('employees'), [])
})

for (const mode of ['退出', '停用'] as const) {
  test('分享授权等待期间负责人' + mode + '，原会话不能写入', { timeout: 20000 }, async t => {
    const { client, directory, db, url } = await setup(t)
    const owner = await client('owner')
    await client('lin')
    const actor = directory.subject(owner.id)
    const { id } = await db.createEmployee(actor, { name: '合成顾问', instructions: '合成说明' })
    const writer = new Database(url)
    t.after(() => writer.close())
    const { response } = await writer.run(actor, 'write', async lock => {
      const response = owner.request('employees/' + id + '/sharing', { userId: 'lin', shared: true })
      await waitForSharing(lock)
      if (mode === '退出') await owner.call('logout', {})
      else directory.disable(owner.id)
      return { response }
    })
    assert.equal((await response).status, 401)
    assert.deepEqual(await db.members(actor, id), [])
  })
}
