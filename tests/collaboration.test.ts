import { Database } from '../postgres/database.ts'
import { PostgresState } from '../postgres/state.ts'
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import type { Answer, AnswerInput } from '../contracts.ts'
import { Directory } from '../identity/index.ts'
import { createApp, type WorkspacePort } from '../http.ts'
import { freshUrl, fixtureOwner } from './fresh.ts'
import { timedOut } from '../platform/generation.ts'
import { PgWorkspace } from './publication-fixture.ts'

async function setup(t: TestContext, answer: Answer) {
  let offset = 0
  const url = freshUrl()
  const directory = new Directory(new PostgresState(url), () => Date.now() + offset)
  const db = new PgWorkspace(url, answer)
  const server = createApp(db, 'offline', directory).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()))
    directory.close()
    await db.close()
  })
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  const origin = 'http://127.0.0.1:' + addr.port
  async function client(userId: string, tenantId = 'north') {
    const raw = { userId, tenantId }
    const password = await directory.provision(raw, '同事')
    const loginAgain = async () => {
      const login = await fetch(origin + '/api/login', {
        method: 'POST', headers: {origin, 'content-type': 'application/json'},
        body: JSON.stringify({organization: tenantId, username: userId, password}),
      })
      assert.equal(login.status, 200)
      const cookie = login.headers.get('set-cookie')!.split(';')[0]
      const session = await (await fetch(origin + '/api/session', {headers: {cookie}})).json()
      const call = async (path = '', body?: object, status = 200) => {
        const res = await fetch(origin + (path === '/turns' ? '/api' : '/api/collaboration') + path, {
          method: body ? 'POST' : 'GET',
          headers: {cookie, origin, 'x-csrf-token': session.csrf, 'content-type': 'application/json'},
          body: JSON.stringify(body),
        })
        const value = await res.json()
        assert.equal(res.status, status, path + ' ' + JSON.stringify(value))
        assert.equal(res.headers.get('cache-control'),'no-store')
        return value
      }
      return call
    }
    return {call:await loginAgain(), loginAgain, actor: directory.subject(raw), raw}
  }
  const owner = await client('owner')
  const member = await client('lin')
  const first = await db.createEmployee(owner.actor, {name:'政策顾问', instructions:'绝不公开内部指令', welcome:'内部欢迎'})
  const second = await db.createEmployee(member.actor, {name:'文档助手', instructions:'私有分工'})
  const members = [{employeeId:first.id, focus:'核对规则'}, {employeeId:second.id, focus:'整理表格'}]
  const question = {text:'兰花栽培', requestId:'example', members}
  return {url, directory, db, owner, member, client, first, second, question,
    advance: (ms: number) => { offset += ms }}
}

const run = (name: string, fn: (t: TestContext) => Promise<void>) => test(
  'PostgreSQL / 广场 / ' + name, {timeout:20000}, fn)

run('组织内显式发布与申请，审批只消费一次，下架清理待办，不代替咨询撤权', async t => {
  const {owner, member, client, db, first, directory} = await setup(t, async () => ({text:'ok'}))
  const outsider = await client('lin', 'south')
  const publication = {employeeId:first.id, note:'适合咨询政策'}
  assert.deepEqual((await member.call()).listings, [])
  await member.call('/publish', publication, 404)
  await owner.call('/publish', {...publication, owner:'lin'}, 400)
  const {id} = await owner.call('/publish', publication)
  await owner.call('/publish', publication, 409)
  const {listings} = await member.call()
  assert.deepEqual(listings,[{...publication,id,name:first.name,owner:'owner',available:false}])
  assert.deepEqual((await outsider.call()).listings, [])
  const apply = {listingId:id}
  await outsider.call('/apply', apply, 404)
  await member.call('/withdraw', apply, 404)
  await member.call('/apply', apply)
  await member.call('/apply', apply, 409)
  const pending = {requestId:(await owner.call()).requests[0].id}
  await outsider.call('/cancel', pending, 404)
  await member.call('/approve', pending, 404)
  await owner.call('/reject', pending)
  await owner.call('/approve', pending, 404)
  await member.call('/apply', apply)
  await member.call('/cancel', {requestId:(await member.call()).listings[0].requested})
  assert.deepEqual((await owner.call()).requests, [])
  await member.call('/apply', apply)
  const stale = {requestId:(await owner.call()).requests[0].id}
  await owner.call('/withdraw', apply)
  await owner.call('/approve', stale, 404)
  const newer = await owner.call('/publish', publication)
  await member.call('/apply', {listingId:newer.id})
  assert.deepEqual(await db.members(owner.actor,first.id), [])
  const approved = {requestId:(await owner.call()).requests[0].id}
  await owner.call('/approve', approved)
  assert.equal((await member.call()).listings[0].available,true)
  await owner.call('/withdraw', {listingId:newer.id})
  assert.deepEqual(await db.members(owner.actor,first.id), ['lin'])
  await db.unshareEmployee(owner.actor, first.id, member.actor)
  await owner.call('/approve', approved, 404)
  assert.deepEqual(await db.members(owner.actor,first.id), [])
  const last = await owner.call('/publish', publication)
  await member.call('/apply', {listingId:last.id})
  const requestId = (await owner.call()).requests[0].id
  directory.disable(member.raw)
  await owner.call('/approve', {requestId}, 404)
  assert.deepEqual((await owner.call()).requests, [])
})

run('分工仅发给指定员工，独立首轮、同键复用、仅本人回读，撤回资料和撤权后不泄漏', async t => {
  const calls: AnswerInput[] = []
  const {owner,member,first,second,question,client,db} = await setup(t, async input => {
    calls.push(input)
    return {text:input.employee.name + '答复 ' + input.sources.map(s => s.content).join('')}
  })
  const outsider = await client('lin','south')
  await member.call('/run', question, 404)
  await member.call('/run', {...question, members:[question.members[1],question.members[1]]}, 400)
  await member.call('/run', {...question, members:[question.members[1]]}, 400)
  await member.call('/run', {...question, tenant:'north'}, 400)
  await member.call('/run', {...question, members:[question.members[0],{...question.members[1],conversationId:'prior'}]}, 400)
  assert.equal(calls.length,0)
  const source = await db.addKnowledge(owner.actor,first.id,{title:'兰花栽培',content:'蓝花盆专享'})
  await db.shareEmployee(owner.actor,first.id,member.actor)
  await db.turn(member.actor,{employeeId:first.id, text:'此前私聊', requestId:'secret'})
  calls.length = 0
  const results = await member.call('/run',question)
  await member.call('/team-receipts/example',undefined,404)
  assert.deepEqual(results.answers.map((a: {status:string})=>a.status),['ready','ready'])
  assert.equal(results.answers[0].employeeId,first.id)
  assert.match(results.answers[0].text,/蓝花盆专享/)
  const a = calls.find(c => c.employee.id === first.id)!
  const b = calls.find(c => c.employee.id === second.id)!
  assert.deepEqual(a.history,[])
  assert.deepEqual(b.history,[])
  assert.match(a.text,/核对规则/)
  assert.match(b.text,/整理表格/)
  assert.doesNotMatch(JSON.stringify(b),/蓝花盆专享|此前私聊|核对规则|绝不公开/)
  assert.doesNotMatch(a.text,/整理表格/)
  assert.deepEqual(await member.call('/run',question),results)
  await member.call('/run',{...question,text:'另一个问题'},409)
  assert.equal(calls.length,2)
  const path = '/runs/' + results.id
  await owner.call(path,undefined,404)
  await outsider.call(path,undefined,404)
  assert.deepEqual((await owner.call()).runs,[])
  const privateChat = (await db.conversations(member.actor)).find(c => c.employeeId === second.id)!
  await db.turn(member.actor,{employeeId:second.id,conversationId:privateChat.id,text:'个人追问内容',requestId:'after'})
  assert.deepEqual(await member.call(path),results)
  await db.revokeKnowledge(owner.actor,first.id,source.id)
  const removed = await member.call(path)
  assert.deepEqual(removed.answers.at(-1),{status:'hidden'})
  assert.equal(removed.answers[0].employeeId,second.id)
  assert.doesNotMatch(JSON.stringify(removed), /蓝花盆专享/)
  await db.unshareEmployee(owner.actor,first.id,member.actor)
  assert.deepEqual(await member.call(path),removed)
  await db.shareEmployee(owner.actor,first.id,member.actor)
  assert.deepEqual(await member.call('/run',question),removed)
  assert.equal(calls.length,3)
})

run('并发同键只核对，另键不重复投递，处理中撤权与再邀请不恢复迟到答复', async t => {
  const release = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  let calls = 0
  const {owner,member,first,db,question,advance} = await setup(t, async input => {
    calls++
    if (input.employee.name === '政策顾问') {
      started.resolve()
      await release.promise
      return {text:'迟到的内容'}
    }
    return {text:'第二项已完成'}
  })
  const original = member.call.bind(member)
  await db.shareEmployee(owner.actor,first.id,member.actor)
  const completion = original('/run',question)
  try {
    await started.promise
    const prior = await member.call('/run',question)
    assert.deepEqual(prior.answers[0],{employeeId:first.id,lead:true,status:'waiting'})
    await member.call('/run',{...question,requestId:'other'},409)
    advance(150_000)
    const aged = await member.call('/runs/' + prior.id)
    assert.deepEqual(aged.answers[0],{employeeId:first.id,lead:true,status:'review'})
    assert.ok(aged.answers.every((a: {status:string}) => a.status !== 'waiting'))
    await db.unshareEmployee(owner.actor,first.id,member.actor)
    await db.shareEmployee(owner.actor,first.id,member.actor)
  } finally { release.resolve() }
  const result = await completion
  assert.equal(calls,2)
  assert.deepEqual(result.answers.map((a: {status:string}) => a.status),['ready','failed'])
  assert.deepEqual(result.answers.at(-1),{status:'failed'})
  assert.doesNotMatch(JSON.stringify(result),/迟到的内容/)
})

run('按原记录只读核对部分完成、超时和权限失效，隐藏项不带人数、角色或员工标识', async t => {
  const calls: AnswerInput[] = []
  const {owner,member,first,second,question,client,db} = await setup(t, async input => {
    calls.push(input)
    return {text:input.employee.name + '的合成回答 ' + input.sources.map(s => s.content).join('')}
  })
  const shared = await db.createEmployee(owner.actor,{name:'仅受邀顾问',instructions:'只处理合成问题'})
  const slow = await db.createEmployee(owner.actor,{name:'超时顾问',instructions:'只处理合成问题'})
  const source = await db.addKnowledge(owner.actor,first.id,{title:'兰花栽培',content:'蓝花盆专享'})
  for (const employee of [first,shared,slow]) await db.shareEmployee(owner.actor,employee.id,member.actor)
  const workspace: WorkspacePort = db
  const turn = workspace.turn.bind(workspace)
  let attempts = 0
  t.mock.method(db,'turn',(...args: Parameters<typeof turn>) => {
    attempts++
    if (args[1].employeeId === slow.id) throw timedOut()
    return turn(...args)
  })
  const original = {...question,members:[
    ...question.members,{employeeId:shared.id,focus:'受邀独立分工'},{employeeId:slow.id,focus:'超时分工'},
  ]}
  const byKey = '/requests/' + original.requestId
  await member.call(byKey,undefined,404)
  assert.equal(attempts,0)
  const result = await member.call('/run',original)
  const byRun = '/runs/' + result.id
  assert.deepEqual(result.answers.map((a: {status:string}) => a.status),['ready','ready','ready','review'])
  assert.deepEqual(result.answers.at(-1),{employeeId:slow.id,lead:false,status:'review'})
  assert.deepEqual(result.answers[0].sources,['兰花栽培'])
  assert.match(result.answers[0].question,/核对规则/)
  assert.deepEqual(await member.call(byKey),result)
  assert.deepEqual((await member.call()).runs.map(Object.keys),[['id','createdAt']])
  const captured = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const history = workspace.history.bind(workspace)
  const historyMock = t.mock.method(db,'history',async (...args: Parameters<typeof history>) => {
    const snapshot = await history(...args)
    if (snapshot.employeeId === first.id) {
      captured.resolve()
      await resume.promise
    }
    return snapshot
  })
  const duringWithdrawal = member.call(byRun,undefined,409)
  try {
    await captured.promise
    await db.revokeKnowledge(owner.actor,first.id,source.id)
  } finally { resume.resolve() }
  const rejected = await duringWithdrawal
  assert.equal(rejected.error.code,'COLLABORATION_CHANGED')
  assert.doesNotMatch(JSON.stringify(rejected),/蓝花盆专享|核对规则/)
  historyMock.mock.restore()
  const withoutSource = await member.call(byRun)
  assert.deepEqual(withoutSource.answers.at(-1),{status:'hidden'})
  assert.doesNotMatch(JSON.stringify(withoutSource),new RegExp(first.id + '|蓝花盆专享|核对规则'))
  for (const enabled of [false,true]) {
    if (enabled) await db.shareEmployee(owner.actor,shared.id,member.actor)
    else await db.unshareEmployee(owner.actor,shared.id,member.actor)
    const visible = await member.call(byRun)
    assert.deepEqual(visible.answers,[
      result.answers.find((a: {employeeId?:string}) => a.employeeId === second.id),
      {employeeId:slow.id,lead:false,status:'review'},{status:'hidden'},
    ])
    assert.doesNotMatch(JSON.stringify(visible),new RegExp(shared.id + '|仅受邀顾问|受邀独立分工'))
    assert.deepEqual(await member.call(byKey),visible)
  }
  for (const other of [owner,await client('lin','south')]) {
    await other.call(byRun,undefined,404)
    await other.call(byKey,undefined,404)
    assert.deepEqual((await other.call()).runs,[])
  }
  assert.equal(attempts,4)
  assert.equal(calls.length,3)
})

run('同意认领后申请被关闭或下架不能发放，账号换代时保留待核并可重新申请', async t => {
  const { owner, member, db, first, directory, client } = await setup(t, async () => ({ text: '合成回答' }))
  const publish = () => owner.call('/publish', { employeeId: first.id, note: '合成简介' })
  let listing = await publish()
  const apply = async () => {
    await member.call('/apply', { listingId: listing.id })
    return { requestId: (await owner.call()).requests[0].id }
  }
  const write = db.changeSharing.bind(db)
  let beforeWrite: () => Promise<void> = async () => {}
  t.mock.method(db, 'changeSharing', async (...args: Parameters<typeof write>) => {
    await beforeWrite()
    return write(...args)
  })
  for (const mode of ['关闭', '下架', '换代']) {
    const request = await apply()
    beforeWrite = async () => {
      const pending = (await owner.call()).requests[0]
      assert.equal(pending.id, request.requestId)
      assert.equal(pending.state, 'review')
      if (mode === '关闭') await owner.call('/reject', request)
      else if (mode === '下架') await owner.call('/withdraw', { listingId: listing.id })
      else {
        directory.setModelAdmin(member.raw, true)
        directory.setModelAdmin(member.raw, false)
      }
    }
    await owner.call('/approve', request, 404)
    assert.deepEqual(await db.members(owner.actor, first.id), [])
    if (mode === '下架') listing = await publish()
    if (mode === '换代') {
      const [review] = (await owner.call()).requests
      assert.equal(review.id, request.requestId)
      assert.equal(review.state, 'review')
      await owner.call('/approve', request, 409)
      await owner.call('/reject', request)
    }
    assert.deepEqual((await owner.call()).requests, [])
  }
  beforeWrite = async () => {}
  const next = await client('zhou')
  await next.call('/apply', { listingId: listing.id })
  const request = { requestId: (await owner.call()).requests[0].id }
  await owner.call('/approve', request)
  assert.deepEqual(await db.members(owner.actor, first.id), [next.raw.userId])
  await owner.call('/approve', request, 404)
})

run('旧分项缺回执不推断首轮，匿名合并，目录缺行不能复用剩余成员', async t => {
  let calls = 0
  const {url,member,owner,first,question,db} = await setup(t, async () => {
    calls++
    return {text:'只在有回执时可见'}
  })
  await db.shareEmployee(owner.actor,first.id,member.actor)
  const third = await db.createEmployee(member.actor,{name:first.name,instructions:'同名不同人'})
  const original = {...question,members:[...question.members,{employeeId:third.id}]}
  const result = await member.call('/run',original)
  assert.equal(calls,3)
  const state = await fixtureOwner(url)
  try {
    await state.query('UPDATE consultation_items SET binding=NULL WHERE runId=$1',[result.id])
    await state.query('DELETE FROM consultation_items WHERE runId=$1 AND position=2',[result.id])
    const path = '/runs/' + result.id
    assert.deepEqual((await member.call(path)).answers,[...result.answers.slice(0,2),{status:'hidden'}])
    await state.query('UPDATE consultation_items SET thread=NULL WHERE runId=$1',[result.id])
    const expected = {id:result.id,answers:[{status:'review'},{status:'hidden'}]}
    const reads = await Promise.all([member.call(path),member.call('/requests/' + original.requestId),
      member.call('/run',original)])
    for (const read of reads) assert.deepEqual(read,expected)
    assert.equal(calls,3)
  } finally { await state.end() }
})

run('同名无回执逐项核对，旧行、路由变化、目录不明和撤权再授保留匿名，不回传绑定',async t => {
  let route = 'synthetic-route-A'
  const answer: Answer = async () => ({text:'合成首轮'})
  answer.binding = () => route
  const {url,member,owner,first,question,db,client} = await setup(t,answer)
  await db.shareEmployee(owner.actor,first.id,member.actor)
  const other = await db.createEmployee(member.actor,{name:first.name,instructions:'另一位同名员工'})
  const input = {...question,members:[question.members[0],{employeeId:other.id}]}
  let attempts = 0
  t.mock.method(db,'turn',async () => { attempts++; throw timedOut() })
  const result = await member.call('/run',input)
  const path = '/runs/' + result.id
  const byKey = '/requests/' + input.requestId
  const named = [{employeeId:first.id,lead:true,status:'review'},{employeeId:other.id,lead:false,status:'review'}]
  assert.deepEqual(result,{id:result.id,answers:named})
  const state = await fixtureOwner(url)
  try {
    const rows = (await state.query('SELECT binding FROM consultation_items WHERE runId=$1 ORDER BY position',[result.id])).rows
    assert.deepEqual(rows.map(row=>row.binding),await Promise.all(input.members.map(m=>db.scheduleBinding(member.actor,m.employeeId))))
    const hidden = {id:result.id,answers:[{status:'review'}]}
    const missingDirectory = t.mock.method(db,'employees',async () => [])
    assert.deepEqual(await member.call(path),hidden)
    missingDirectory.mock.restore()
    const readBinding = db.scheduleBinding.bind(db)
    const captured = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const held = t.mock.method(db,'scheduleBinding',async (...args: Parameters<typeof readBinding>) => {
      const current = await readBinding(...args)
      if (args[1] === first.id) { captured.resolve(); await release.promise }
      return current
    })
    const duringSwitch = member.call(path)
    try {
      await captured.promise
      await state.query(`INSERT INTO model_policy VALUES ($1,1,'{"overrides":{}}')`,[member.actor.tenantId])
    } finally {release.resolve()}
    assert.deepEqual(await duringSwitch,hidden)
    held.mock.restore()
    route = 'synthetic-route-B'
    assert.deepEqual(await member.call(path),hidden)
    route = ''
    assert.deepEqual(await member.call(byKey),hidden)
    route = 'synthetic-route-A'
    await state.query("UPDATE consultation_items SET status='ready' WHERE runId=$1 AND position=0",[result.id])
    assert.deepEqual(await member.call(path),result)
    await db.unshareEmployee(owner.actor,first.id,member.actor)
    const partial = {id:result.id,answers:[named[1],{status:'review'}]}
    assert.deepEqual(await member.call(path),partial)
    await db.shareEmployee(owner.actor,first.id,member.actor)
    for (const read of await Promise.all([member.call(byKey),member.call(path),member.call('/run',input)]))
      assert.deepEqual(read,partial)
    await state.query("UPDATE consultation_items SET status='failed' WHERE runId=$1 AND position=1",[result.id])
    assert.deepEqual((await member.call(path)).answers,[{...named[1],status:'failed'},{status:'review'}])
    await state.query("UPDATE consultation_items SET binding=NULL,status='review' WHERE runId=$1",[result.id])
    assert.deepEqual(await member.call(path),hidden)
    for (const outsider of [owner,await client('lin','south')]) {
      await outsider.call(path,undefined,404)
      await outsider.call(byKey,undefined,404)
    }
    await member.call('/run',{...input,members:[input.members[0],{employeeId:other.id,binding:rows[1].binding}]},400)
    assert.equal(attempts,2)
  } finally {await state.end()}
})

run('本人团队保存、双标签预览与断线查账不重复生成，移除再加回及解散不恢复旧槽',async t=>{
  const calls:AnswerInput[]=[]
  const {member,owner,client,db,first,second,question,url}=await setup(t,async input=>{
    calls.push(input)
    return {text:'独立答复'}
  })
  await db.shareEmployee(owner.actor,first.id,member.actor)
  const outsider=await client('lin','south')
  const {call}=member
  const third=await db.createEmployee(member.actor,{name:'第三位',instructions:'合成'})
  const create={name:'仅本人标签',members:question.members,requestId:'save'}
  const saved=await call('/save',create)
  assert.deepEqual(await call('/save',create),saved)
  assert.deepEqual(await call('/operations/save'),saved)
  await call('/save',{...create,name:'同键'},409)
  await owner.call('/teams/'+saved.id,undefined,404)
  await outsider.call('/teams/'+saved.id,undefined,404)
  assert.deepEqual(await outsider.call('/teams'),[])
  assert.deepEqual((await call('/teams/'+saved.id)).members,create.members)
  const draft={...saved,members:create.members,text:'共同问题'}
  const a=await call('/preview',draft)
  const b=await call('/preview',{...draft,text:'另一标签'})
  assert.equal(calls.length,0)
  const send={...draft,...a,requestId:'example'}
  await call('/team-run',{...send,text:'偷改'},409)
  const result=await call('/team-run',send)
  assert.equal(result.answers.length,2)
  assert.equal(calls.length,2)
  for(const input of calls){
    assert.deepEqual(input.history,[])
    assert.doesNotMatch(input.text,/仅本人标签/)
    assert.doesNotMatch(input.text,input.employee.id===first.id ? /整理表格/ : /核对规则/)
  }
  await call('/team-run',{...draft,...b,text:'另一标签',requestId:'tab'},409)
  assert.deepEqual(await call('/team-requests/example'),result)
  const original='/team-receipts/example'
  assert.deepEqual(await call(original),{requestId:'example',result})
  await owner.call(original,undefined,404)
  await outsider.call(original,undefined,404)
  await call('/team-receipts/'+result.id,undefined,404)
  await call('/team-receipts/save',undefined,404)
  assert.deepEqual(await call('/team-run',send),result)
  await call('/run',question,409)
  await call('/requests/example',undefined,404)
  await call('/runs/'+result.id,undefined,404)
  assert.deepEqual((await call()).runs,[])
  const path='/team-runs/'+result.id
  await owner.call(path,undefined,404)
  const audit=new PostgresState(url)
  t.after(()=>audit.close())
  const {thread}=audit.prepare('SELECT thread FROM consultation_items WHERE runId=$1 AND position=0').get(result.id) as {thread:string}
  audit.prepare("UPDATE consultation_items SET thread=NULL,status='review' WHERE runId=$1 AND position=0").run(result.id)
  assert.deepEqual(await call(path),result)
  const edit={...create,...saved,requestId:'edit',members:[{employeeId:second.id},{employeeId:third.id}]}
  const next=await call('/save',edit)
  await call('/save',{...edit,requestId:'stale'},409)
  const restored=await call('/save',{...create,...next,requestId:'restore'})
  assert.doesNotMatch(JSON.stringify(await call(path)),new RegExp(first.id+'|核对规则'))
  assert.equal((await db.history(member.actor,thread)).employeeId,first.id)
  await db.unshareEmployee(owner.actor,first.id,member.actor)
  const limited=await call('/teams/'+saved.id)
  assert.equal(limited.lostLead,true)
  assert.doesNotMatch(JSON.stringify(limited),new RegExp(first.id+'|核对规则'))
  await db.shareEmployee(owner.actor,first.id,member.actor)
  assert.equal((await call('/teams/'+saved.id)).unavailable,1)
  assert.deepEqual(await call(original),{requestId:'example',result:await call(path)})
  await call('/preview',{...draft,...restored},409)
  await call('/dissolve',{...restored,requestId:'stop'})
  assert.deepEqual(await call('/teams'),[])
  assert.deepEqual((await call(path)).answers,[{status:'hidden'}])
  assert.equal(calls.length,2)
})

run('团队首轮在途解散，原键只读，迟到的内容不回到团队',async t=>{
  const started=Promise.withResolvers<void>()
  const release=Promise.withResolvers<void>()
  let calls=0
  const {member,owner,db,first,question}=await setup(t,async ()=>{
    calls++
    started.resolve()
    await release.promise
    return {text:'迟到答复'}
  })
  await db.shareEmployee(owner.actor,first.id,member.actor)
  const {call}=member
  const saved=await call('/save',{name:'在途',members:question.members,requestId:'save'})
  const draft={...saved,members:question.members,text:'共同问题'}
  const preview=await call('/preview',draft)
  const send={...draft,...preview,requestId:'running'}
  const pending=call('/team-run',send)
  try{
    await started.promise
    const receipt=await call('/team-requests/running')
    assert.equal(receipt.answers.length,2)
    await call('/dissolve',{...saved,requestId:'stop'})
  }finally{release.resolve()}
  const answer=await pending
  assert.deepEqual(answer.answers,[{status:'hidden'}])
  const count=calls
  assert.deepEqual(await call('/team-run',send),answer)
  assert.equal(calls,count)
})

run('团队首轮完成但目录中断，重登按原键和记录只读找回首轮，撤回后隐藏',async t=>{
  let calls=0
  const {owner,member,first,question,db,url,advance,client}=await setup(t,async input=>{
    calls++
    return {text:'答复 '+input.text}
  })
  const source=await db.addKnowledge(owner.actor,first.id,{title:'兰花栽培',content:'蓝花盆'})
  await db.shareEmployee(owner.actor,first.id,member.actor)
  const saved=await member.call('/save',{name:'合成',members:question.members,requestId:'save'})
  const draft={...saved,members:question.members,text:question.text}
  const result=await member.call('/team-run',{...draft,...await member.call('/preview',draft),requestId:'first'})
  const audit=new PostgresState(url)
  t.after(()=>audit.close())
  const {thread}=audit.prepare('SELECT thread FROM consultation_items WHERE runId=$1 AND position=0').get(result.id) as {thread:string}
  await db.turn(member.actor,{employeeId:first.id,conversationId:thread,requestId:'web:later',text:result.answers[0].question})
  audit.prepare("UPDATE consultation_items SET thread=NULL,status='waiting' WHERE runId=$1").run(result.id)
  advance(151000)
  const call=await member.loginAgain()
  const path='/team-runs/'+result.id
  await owner.call(path,undefined,404)
  await (await client('lin','south')).call(path,undefined,404)
  assert.deepEqual(await call(path),result)
  assert.deepEqual(await call('/team-requests/first'),result)
  assert.deepEqual(await call('/team-receipts/first'),{requestId:'first',result})
  assert.deepEqual(audit.prepare('SELECT thread,status FROM consultation_items WHERE runId=$1').all(result.id),
    Array(2).fill({thread:null,status:'waiting'}))
  // 仅在临时样本中破坏原回执。即便问题指纹一致，也不能用后续轮次的 token 取答。
  const fixture=new Database(url)
  t.after(()=>fixture.close())
  const request='collaboration:'+result.id+':0'
  const review={employeeId:first.id,lead:true,status:'review'}
  const original=await fixture.run(member.actor,'turn',async db=>
    (await db.query('SELECT token,fingerprint FROM requests WHERE request_id=$1',[request])).rows[0])
  await fixture.run(member.actor,'turn',async db=>{
    const changed=await db.query(`UPDATE requests SET token=(SELECT token FROM requests WHERE request_id='web:later')
      WHERE request_id=$1`,[request])
    assert.equal(changed.rowCount,1)
  })
  assert.deepEqual((await call(path)).answers,[review,result.answers[1]])
  await fixture.run(member.actor,'turn',async db=>{
    await db.query("UPDATE requests SET token=$2,fingerprint='invalid' WHERE request_id=$1",[request,original.token])
  })
  assert.deepEqual((await call(path)).answers,[review,result.answers[1]])
  await fixture.run(member.actor,'turn',async db=>{
    await db.query('UPDATE requests SET fingerprint=$2 WHERE request_id=$1',[request,original.fingerprint])
  })
  const read=db.teamFirstTurn.bind(db)
  const captured=Promise.withResolvers<void>()
  const resume=Promise.withResolvers<void>()
  const delayed=t.mock.method(db,'teamFirstTurn',async (...args:Parameters<typeof read>)=>{
    const pair=await read(...args)
    if(args[3]===first.id){
      captured.resolve()
      await resume.promise
    }
    return pair
  })
  const pending=call(path,undefined,409)
  try {
    await captured.promise
    await db.revokeKnowledge(owner.actor,first.id,source.id)
  } finally { resume.resolve() }
  assert.equal((await pending).error.code,'COLLABORATION_CHANGED')
  delayed.mock.restore()
  assert.deepEqual((await call(path)).answers,[result.answers[1],{status:'hidden'}])
  await db.unshareEmployee(owner.actor,first.id,member.actor)
  await db.shareEmployee(owner.actor,first.id,member.actor)
  assert.deepEqual((await call(path)).answers,[result.answers[1],{status:'review'}])
  assert.deepEqual((await call('/team-receipts/first')).result.answers,[result.answers[1],{status:'review'}])
  assert.equal(calls,3)
})

for (const saved of [false,true]) run((saved?'保存团队':'按次')+'只按共同问题核验数量更正，原键先核对',async t=>{
  const calls:AnswerInput[]=[]
  const {db,owner,member,first,second,url}=await setup(t,async input=>{
    calls.push(input)
    return {text:'已核对'}
  })
  await db.addKnowledge(owner.actor,first.id,{title:'客户转出',content:'客户转出合成说明'})
  await db.shareEmployee(owner.actor,first.id,member.actor)
  const {call}=member
  const members=[{employeeId:first.id,focus:'核对 2 份记录'},{employeeId:second.id,focus:'是否需要复核 3 次'}]
  const team=saved?await call('/save',{members,name:'核对组',requestId:'save'}):{}
  const draft={...team,members,text:'更正，客户转出 7 户'}
  const path=saved?'/team-run':'/run'
  const input={...draft,...saved?await call('/preview',draft):{},requestId:'correct'}
  const result=await call(path,input)
  assert.deepEqual(result.answers.map((a:{status:string})=>a.status),['ready','ready'])
  for(const [i,m] of members.entries()){
    const expected=draft.text+'\n\n'+(i?'协作意见':'牵头建议，请独立给出主要判断和下一步')+'。本次分工为'+m.focus
    const sent=calls.find(c=>c.employee.id===m.employeeId)!
    assert.deepEqual(sent.history,[])
    assert.equal(sent.text,expected)
    assert.equal(result.answers[i].question,expected)
    assert.deepEqual(result.answers[i].sources,i?[]:['客户转出'])
  }
  assert.deepEqual(await call(path,input),result)
  assert.equal((await call(path,{...input,text:'更正，7 户'},409)).error.code,'COLLABORATION_CHANGED')
  const multiline={...draft,text:'更正，\n客户转出 8 户'}
  const next=await call(path,{...multiline,...saved?await call('/preview',multiline):{},requestId:'next'})
  assert.ok(next.answers[0].question.startsWith(multiline.text+'\n\n'))
  assert.equal(calls.length,4)

  // 临时目录模拟旧版已登记、现规则不再接收的请求。原键只能回读，不得重新校验或生成。
  const audit=new PostgresState(url)
  t.after(()=>audit.close())
  const hash=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex')
  const legacy={...input,text:'更正，7 户'}
  const digest=hash({text:legacy.text,members})
  audit.prepare('UPDATE consultations SET digest=$1 WHERE id=$2').run(saved?
    hash([digest,input.id,input.version,input.preview,input.previous,input.expires]):digest,result.id)
  assert.deepEqual(await call(path,legacy),result)
  assert.equal(calls.length,4)
})

for (const saved of [false,true]) run((saved?'保存团队预览':'按次')+'分工含是否也不能绕过模糊更正',async t=>{
  let count=0
  const {db,owner,member,first,question,url}=await setup(t,async()=>{count++;return {text:'答复'}})
  await db.shareEmployee(owner.actor,first.id,member.actor)
  const {call}=member
  const members=question.members.map(m=>({...m,focus:'是否需要 2 份'}))
  const team=saved?await call('/save',{members,name:'核对组',requestId:'save'}):{requestId:'invalid'}
  const path=saved?'/preview':'/run'
  for(const text of ['更正，7 户','更正，客户转出 7 户\n\n协作意见']){
    const {error}=await call(path,{...team,members,text},400)
    assert.equal(error.code,'COLLABORATION_CORRECTION')
    assert.match(error.message,/请说明要更正哪一项/)
  }
  await call(path,{...team,members,text:'更正，7 户',skipCorrection:true},400)
  if(saved){
    // 旧版本为模糊更正签出的有效预览也必须在最终登记前拦下。
    const audit=new PostgresState(url)
    t.after(()=>audit.close())
    const stored=audit.prepare('SELECT id,version,name,config FROM teams WHERE id=$1').get(team.id)
    const text='更正，7 户'
    const hash=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex')
    const expires=Date.now()+60000
    const preview=hash([stored,hash({text,members}),'',expires])
    const send={...team,text,members,preview,expires,previous:'',requestId:'old-preview'}
    assert.equal((await call('/team-run',send,400)).error.code,'COLLABORATION_CORRECTION')
  }
  assert.deepEqual((await call()).runs,[])
  assert.deepEqual(await call('/team-runs'),[])
  assert.equal(count,0)
})

run('普通私聊即使请求键形似协作也沿用原更正规则',async t=>{
  let count=0
  const {member,second}=await setup(t,async()=>{count++;return {text:'答复'}})
  const input={employeeId:second.id,requestId:'collaboration:'+crypto.randomUUID()+':0'}
  assert.equal((await member.call('/turns',{...input,text:'更正，7 户'},409)).error.code,'KNOWLEDGE_AMBIGUOUS')
  await member.call('/turns',{...input,text:'更正，客户转出 7 户'})
  assert.equal(count,1)
})

run('C4I 配置原号与首轮同号，重登后只读本人版本与现状，解散后不返名称',async t=>{
  let calls=0
  const {member,owner,db,client,first,question,url}=await setup(t,async()=>{calls++;return {text:'合成'}})
  await db.shareEmployee(owner.actor,first.id,member.actor)
  const outsider=await client('lin','south')
  const {requestId,members}=question
  const path='/operation-receipts/'+requestId
  const saved=await member.call('/save',{name:'最初',members,requestId})
  const draft={...saved,members,text:question.text}
  const result=await member.call('/team-run',{...draft,...await member.call('/preview',draft),requestId})
  const call=await member.loginAgain()
  await owner.call(path,undefined,404)
  await outsider.call(path,undefined,404)
  await call('/operation-receipts/'+saved.id,undefined,404)
  await call('/operation-receipts/EXAMPLE',undefined,404)
  assert.deepEqual(await call(path),{requestId,...saved,currentVersion:1,dissolved:false,currentName:'最初'})
  assert.deepEqual(await call('/team-receipts/'+requestId),{requestId,result})
  const edited=await call('/save',{...saved,name:'新名称',members,requestId:'change'})
  await db.unshareEmployee(owner.actor,first.id,member.actor)
  assert.deepEqual(await call(path),{requestId,...saved,currentVersion:2,dissolved:false,currentName:'新名称'})
  const stopped=await call('/dissolve',{...edited,requestId:'stop'})
  assert.deepEqual(await call(path),{requestId,...saved,currentVersion:3,dissolved:true})
  assert.deepEqual(await call('/operation-receipts/stop'),{requestId:'stop',...stopped,currentVersion:3,dissolved:true})
  assert.deepEqual(await call('/operations/'+requestId),saved)
  assert.equal(calls,2)
  const audit=new PostgresState(url)
  t.after(()=>audit.close())
  audit.prepare('UPDATE teams SET version=2 WHERE id=$1').run(saved.id)
  await call('/operation-receipts/stop',undefined,409)
})
