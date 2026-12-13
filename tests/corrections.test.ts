import test, {type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import type {AnswerInput} from '../contracts.ts'
import {PgWorkspace} from './publication-fixture.ts'
import {testUrl} from './pg-env.ts'

const profile = {name:'合成咨询顾问',instructions:'仅供本人拟稿'}
const clarify = {status:409,code:'KNOWLEDGE_AMBIGUOUS'}
const missing = {status:404}
const first = '更正，客户转出7户。'

async function setup(t: TestContext, reply = (_n: number) => '请核实材料。') {
  const owner = {tenantId:randomUUID(),userId:'owner'}
  const member = {...owner,userId:'member'}
  const calls: AnswerInput[] = []
  const db = new PgWorkspace(testUrl(),async input => {
    calls.push(input)
    assert.ok(input.history.length <= 12)
    assert.ok(input.history.reduce((sum,m)=>sum+m.text.length,0) <= 24_000)
    return {text:reply(calls.length)}
  })
  t.after(()=>db.close())
  const {id:employeeId} = await db.createEmployee(owner,profile)
  await db.shareEmployee(owner,employeeId,member)
  const [{accessVersion:expectedAccessVersion}] = await db.employees(member)
  let chat: string | undefined
  async function ask(text: string) {
    const q = {employeeId,expectedAccessVersion,conversationId:chat,text,requestId:randomUUID()}
    const thread = await db.turn(member,q)
    chat = thread.id
    const history = calls.at(-1)!.history
    return {q,thread,history,joined:history.map(m=>m.text).join('\n')}
  }
  return {owner,member,db,employeeId,calls,ask}
}

test('T3A / 长回复、错误复述和第十至十二轮拟稿只沿用本人更正，回放不重复生成', async t=>{
  const {ask,calls,db,member,owner} = await setup(t,n=>[5,6].includes(n) ? '甲'.repeat(11_998)
    : n===9 ? '此前说的客户转出 12 户。' : '请核实材料。')
  const prompts = ['员工拒签。','已收悉但有异议。','客户转出12户。',first,'列出材料。','查漏补缺。',
    '按时间排序。','再简化。','请复述。','给主管拟一份草稿。','补充材料缺口。','请再次核对数量。']
  for (const [i,prompt] of prompts.entries()) {
    const {q,thread,history,joined} = await ask(prompt)
    if (i<3) continue
    assert.doesNotMatch(joined,/12\s*户/u)
    if (i===3) {
      assert.match(joined,/已收悉但有异议/u)
      assert.ok(!joined.includes(first))
      continue
    }
    assert.equal(history.filter(m=>m.role==='user' && m.text.includes(first)).length,1)
    assert.match(joined,/本人第4轮更正，替代第3轮同项数量/u)
    assert.ok(!joined.includes(thread.id))
    if (i===6) assert.equal(history.filter(m=>m.role==='assistant').length,1)
    if (i<9) continue
    assert.equal(thread.messages.length,(i+1)*2)
    assert.equal(thread.messages[6].text,first)
    assert.deepEqual(await db.turn(member,q),thread)
    assert.deepEqual(await db.reconcile(member,q),{state:'completed',thread})
    for (const other of [owner,{...member,tenantId:randomUUID()}]) {
      await assert.rejects(db.history(other,thread.id),missing)
      await assert.rejects(db.reconcile(other,q),missing)
      await assert.rejects(db.turn(other,q),missing)
    }
    assert.equal(calls.length,i+1)
  }
})

test('T3A / 不同对象、事项、单位及再更正，冲突和缺项只提示一次，不认假设和转述', async t=>{
  const {ask,calls} = await setup(t)
  await ask('甲组客户转出12户。')
  await ask('客户转入12户。')
  await ask('客户转出12户次。')
  const {joined} = await ask('更正，客户转出 7 户。')
  for (const part of ['甲组客户转出12户','客户转入12户','客户转出12户次']) assert.ok(joined.includes(part))
  await ask('更正，乙组客户转出4户。')
  await assert.rejects(ask('更正，改成7户。'),clarify)
  await assert.rejects(ask('客户转出9户。'),clarify)
  assert.equal(calls.length,5)
  const later = await ask('更正，客户转出为9户。')
  assert.doesNotMatch(later.joined,/7 户/u)
  for (const text of ['如果更正，客户转出3户。','“更正，客户转出2户。”','更正，主管说客户转出1户。','更正，客户转出8户？','更正，客户转出10户左右。']) await ask(text)
  const result = await ask('列出材料。')
  assert.match(result.joined,/本人第6轮更正，替代第4轮同项数量】更正，客户转出为9户。/u)
  assert.match(result.joined,/乙组客户转出4户/u)
  assert.equal(result.history.filter(m=>m.text.startsWith('【本人')).length,2)
})

test('T3A / 更正占用独立名额，超过上限不落库，改正已有事项后可以继续',async t=>{
  const {ask,calls} = await setup(t)
  for (const name of '甲乙丙丁戊己') await ask('更正，'+name+'组交付5件。')
  await assert.rejects(ask('更正，庚组交付6件。'),clarify)
  assert.equal(calls.length,6)
  await ask('更正，甲组交付6件。')
  const {history,joined,thread} = await ask('汇总。')
  assert.equal(history.length,6)
  assert.doesNotMatch(joined,/甲组交付5件|庚组/u)
  assert.match(joined,/甲组交付6件/u)
  assert.equal(thread.messages.length,16)
})

test('T3A / 隐藏中间回答后不再跨过它复用更正，撤权再授也不能访问原会话',async t=>{
  const {db,owner,member,employeeId,ask,calls} = await setup(t)
  const source = await db.addKnowledge(owner,employeeId,{title:'合成休假',content:'合成休假规则'})
  await ask(first)
  const middle = await ask('合成休假')
  assert.deepEqual(middle.thread.messages.at(-1)?.sources,[source])
  await db.revokeKnowledge(owner,employeeId,source.id)
  const after = await ask('接着拟稿。')
  assert.equal(after.thread.messages[3].redacted,true)
  assert.deepEqual(after.history,[])
  assert.doesNotMatch((await ask('再核对。')).joined,/转出/u)
  await db.unshareEmployee(owner,employeeId,member)
  await assert.rejects(db.history(member,after.thread.id),missing)
  await db.shareEmployee(owner,employeeId,member)
  await assert.rejects(db.turn(member,after.q),missing)
  await assert.rejects(db.reconcile(member,after.q),missing)
  assert.equal(calls.length,4)
})

test('T3A / 超过一页仍保留出处，普通问题保持完整的六对窗口', async t=>{
  const {ask} = await setup(t)
  for (let i=0;i<7;i++) await ask('核对合成材料。')
  const before = await ask('项目报销12元。')
  assert.equal(before.history.length,12)
  await ask('更正，项目报销8元。')
  for (let i=0;i<39;i++) await ask('整理草稿。')
  const after = await ask('列出待核项。')
  assert.equal(after.history.length,11)
  assert.match(after.joined,/本人第9轮更正，替代第8轮同项数量】更正，项目报销8元。/u)
})

test('T3A / 码元预算同时计入出处与原文，缩短当前问题后可恢复', async t=>{
  const {ask,calls} = await setup(t)
  const large = (name:string) => '更正，'+name+'组'+'合'.repeat(3990)+'完成7件。'
  for (const name of '甲乙丙丁戊') await ask(large(name))
  await assert.rejects(ask(large('己')),clarify)
  assert.equal(calls.length,5)
  await ask('更正，己组完成7件。')
  const result = await ask('汇总。')
  assert.equal(result.history.length,6)
  assert.match(result.joined,/己组完成7件/u)
})

test('T3A / 助手省去对象沿用旧数、补充数量字样均剔除，其他组和单位保留',async t=>{
  const replies = ['收到。','待核。','按原先的12户拟稿。','客户转出数量为12户。','乙组客户转出12户。','客户转出12户次。']
  const {ask} = await setup(t,n=>replies[n-1] ?? '收到。')
  await ask('客户转出12户。')
  await ask(first)
  for (let i=0;i<4;i++) await ask('核对结果。')
  const {joined} = await ask('起草。')
  assert.doesNotMatch(joined,/原先的|数量为/u)
  assert.match(joined,/乙组客户转出12户。/u)
  assert.match(joined,/客户转出12户次。/u)
})

import {PgWorkspace as PrivateWorkspace} from '../postgres/index.ts'
import type {DraftIntent,DraftSource,DraftVersion} from '../contracts.ts'

async function drafting(t:TestContext) {
  const owner={tenantId:randomUUID(),userId:'same'}
  const calls:AnswerInput[]=[]
  let epoch='first'
  let reply='主管稿甲'
  const db=new PrivateWorkspace(testUrl(),async input=>{
    calls.push(input)
    return {text:reply}
  },()=>epoch)
  t.after(()=>db.close())
  const {id:employeeId}=await db.createEmployee(owner,profile)
  let chat:string|undefined
  function question(text:string,draft?:DraftIntent) {
    return {employeeId,text,conversationId:chat,requestId:'web:'+randomUUID(),...(draft && {draft})}
  }
  async function ask(text:string,draft?:DraftIntent) {
    const q=question(text,draft)
    const thread=await db.turn(owner,q)
    chat=thread.id
    const selection=thread.messages.at(-2)!.selectable!
    const version=thread.messages.at(-1)!.draft!
    const history=calls.at(-1)!.history.map(m=>m.text).join('\n')
    return {q,thread,selection,version,history}
  }
  return {owner,db,calls,question,ask,change:()=>{epoch='new'},reply:(value:string)=>{reply=value}}
}
const create=(...sources:DraftSource[]):DraftIntent=>({v:1,action:'create',sources})
const revise=({draft,revision}:DraftVersion):DraftIntent=>({v:1,action:'revise',draft,revision})
const replace=({draft,revision}:DraftVersion,...sources:DraftSource[]):DraftIntent=>({v:1,action:'replace',draft,revision,sources})
const stale={code:'DRAFT_CHANGED'}

test('T3C / 明确选材、同主管两稿、跨窗口原键与整组替换，不取最近消息或其他稿',async t=>{
  const {db,owner,calls,ask,reply,change}=await drafting(t)
  const a=(await ask('员工拒签。')).selection
  const b=(await ask('已收悉仍有异议。')).selection
  await ask('客户转出12户。')
  const c=(await ask(first)).selection
  const original=await ask('给主管拟稿',create(b,a,c,a))
  assert.equal(original.version.sources.length,3)
  assert.match(original.history,/第4轮更正，替代第3轮同项数量】更正，客户转出7户/u)
  assert.doesNotMatch(original.history,/12户|主管稿/u)
  assert.deepEqual(await db.turn(owner,{...original.q,draft:create(c,b,a)}),original.thread)
  await assert.rejects(db.turn(owner,{...original.q,draft:create(c,b)}),{code:'REQUEST_CONFLICT'})
  const other=(await ask('另一位员工已签字。')).selection
  reply('主管稿乙')
  const second=await ask('给主管拟稿',create(other))
  assert.doesNotMatch(second.history,/拒签|异议|转出|主管稿/u)
  await assert.rejects(ask('继续',revise(original.version)),stale)
  const refreshed=await ask('重新确认',replace(original.version,a,b,c))
  assert.doesNotMatch(refreshed.history,/主管稿|已签字/u)
  reply('新稿')
  const next=await ask('继续',revise(refreshed.version))
  assert.match(next.history,/仅作编辑对象.*主管稿乙/u)
  assert.doesNotMatch(next.history,/已签字|主管稿甲/u)
  await assert.rejects(ask('继续',revise(refreshed.version)),stale)
  assert.deepEqual(await db.reconcile(owner,original.q),{state:'completed',thread:original.thread})
  const removed=await ask('仅保留数量',replace(next.version,c))
  assert.doesNotMatch(removed.history,/拒签|异议|主管稿|新稿/u)
  assert.equal(removed.thread.messages[9].redacted,true)
  assert.equal(removed.thread.messages[13].draft?.draft,second.version.draft)
  await assert.rejects(db.reconcile(owner,original.q),stale)
  const plain=await ask('退出改稿')
  assert.doesNotMatch(plain.history,/仅作编辑对象|新稿/u)
  const count=calls.length
  change()
  await assert.rejects(ask('继续',revise(removed.version)),missing)
  const hidden=await db.history(owner,removed.thread.id)
  assert.ok(hidden.messages.every(m=>!m.draft && !m.selectable))
  assert.equal(calls.length,count)
})

test('T3C / 否认、更正、错误轮次、跨组织及预算均在生成前停止',async t=>{
  const {db,owner,ask,calls,question}=await drafting(t)
  const a=(await ask('他拒签了。')).selection
  const old=await ask('拟稿',create(a))
  const denied=await ask('他没有拒签。')
  assert.equal(denied.thread.messages[0].selectable,undefined)
  assert.equal(denied.thread.messages[3].redacted,true)
  await assert.rejects(db.reconcile(owner,old.q),stale)
  await assert.rejects(ask('继续',revise(old.version)),stale)
  await assert.rejects(ask('拟稿',create(a)),stale)
  const n=(await ask('客户转出7户。')).selection
  const corrected=(await ask('更正，客户转出9户。')).selection
  await assert.rejects(ask('拟稿',create(n)),stale)
  const count=calls.length
  for (const other of [{...owner,tenantId:randomUUID()},{...owner,userId:'other'}]) {
    await assert.rejects(db.turn(other,question('继续',revise(old.version))),missing)
    await assert.rejects(db.reconcile(other,old.q),missing)
  }
  await assert.rejects(ask('拟稿',create({...n,revision:'0'.repeat(64)})),stale)
  await assert.rejects(ask('拟稿',create({...n,turn:randomUUID()+'-u'})),missing)
  assert.equal(calls.length,count)
  const refs=[]
  for (let i=0;i<6;i++) refs.push((await ask('长'.repeat(4000))).selection)
  await assert.rejects(ask('拟稿',create(...refs)),{code:'DRAFT_LIMIT'})
  await assert.rejects(ask('拟稿',create(...refs,corrected)),{code:'DRAFT_LIMIT'})
  for (let i=0;i<44;i++) await ask('普通咨询')
  const late=await ask('拟稿',create(corrected))
  assert.match(late.history,/客户转出9户/u)
  assert.doesNotMatch(late.history,/7户|拒签|普通咨询|长/u)
})

test('T3C / 上一稿误述旧数时拒绝续写，重新确认后只用新数',async t=>{
  const {ask,reply,calls}=await drafting(t)
  await ask('客户转出12户。')
  const corrected=(await ask(first)).selection
  reply('此前说的12户。')
  const before=await ask('拟一份',create(corrected))
  await assert.rejects(ask('继续',revise(before.version)),stale)
  await assert.rejects(ask('按12户拟稿',create(corrected)),stale)
  assert.equal(calls.length,3)
  reply('核对7户。')
  const after=await ask('核对后重拟',replace(before.version,corrected))
  assert.match(after.history,/客户转出7户/u)
  assert.doesNotMatch(after.history,/12户/u)
})

test('T3C / 第 5、10、11、12 轮核对三项原话，第 13 轮换数后沿用至第 56 轮',async t=>{
  const {ask,calls,db,owner}=await drafting(t)
  const a=(await ask('员工拒签。')).selection
  const b=(await ask('已收悉仍有异议。')).selection
  await ask('客户转出12户。')
  const c=(await ask(first)).selection
  const fifth=await ask('请给主管拟稿，注明材料缺口',create(a,b,c))
  for (const text of ['无关会务','座位安排','另一事项','临时日程']) await ask(text)
  const tenth=await ask('重新核对给主管的草稿',replace(fifth.version,a,b,c))
  const eleventh=await ask('补充材料缺口',revise(tenth.version))
  const twelfth=await ask('改短',revise(eleventh.version))
  for (const turn of [fifth,tenth,eleventh,twelfth]) {
    assert.match(turn.history,/员工拒签。.*\n.*已收悉仍有异议。.*\n.*客户转出7户。/u)
    assert.doesNotMatch(turn.history,/12户|会务|座位安排|另一事项|临时日程/u)
    assert.deepEqual(await db.reconcile(owner,turn.q),{state:'completed',thread:turn.thread})
  }
  assert.equal(calls.length,12)
  const nine=(await ask('更正，客户转出9户。')).selection
  await assert.rejects(db.reconcile(owner,twelfth.q),stale)
  await assert.rejects(ask('继续',revise(twelfth.version)),stale)
  await assert.rejects(ask('沿用',replace(twelfth.version,a,b,c)),stale)
  let current=await ask('确认新数量',replace(twelfth.version,a,b,nine))
  for (let i=15;i<=56;i++) current=await ask('继续调整',revise(current.version))
  assert.equal(calls.length,56)
  assert.match(current.history,/第13轮更正，替代第4轮同项数量】更正，客户转出9户。/u)
  assert.doesNotMatch(current.history,/7户|12户/u)
  await assert.rejects(db.reconcile(owner,twelfth.q),stale)
})

for (const wording of ['更正，他没有拒签','他并未拒签','他没拒签']) {
  test('T3C / '+wording+'，重选保留收悉、去掉旧拒签，再续写同一稿',async t=>{
    const {ask,owner,db,calls,reply}=await drafting(t)
    const receipt=(await ask('员工今天已收悉通知')).selection
    const refused=(await ask('他拒签了')).selection
    reply('旧稿：他拒签了')
    const old=await ask('给主管拟稿',create(receipt,refused))
    const correction=await ask(wording)
    assert.deepEqual(correction.thread.messages[0].selectable,receipt)
    assert.equal(correction.thread.messages[2].selectable,undefined)
    assert.equal(correction.thread.messages[5].redacted,true)
    await assert.rejects(db.reconcile(owner,old.q),stale)
    await assert.rejects(ask('继续',revise(old.version)),stale)
    await assert.rejects(ask('重拟',replace(old.version,receipt,refused,correction.selection)),stale)
    await assert.rejects(ask('另拟',create(refused)),stale)
    assert.equal(calls.length,4)
    reply('请核对收悉情况。')
    const fixed=await ask('重拟',replace(old.version,receipt,correction.selection))
    assert.equal(fixed.version.draft,old.version.draft)
    assert.equal(fixed.history,'【本人第1轮原话】员工今天已收悉通知\n【本人第4轮原话】'+wording)
    assert.deepEqual(await db.reconcile(owner,fixed.q),{state:'completed',thread:fixed.thread})
    const next=await ask('改短',revise(fixed.version))
    assert.ok(next.history.startsWith(fixed.history+'\n'))
    assert.doesNotMatch(next.history,/旧稿|他拒签了/u)
    assert.equal(calls.length,6)
  })
}

test('T3C / 无明确对象的否认仍停止，不能用重选恢复冲突事实',async t=>{
  const {ask,calls}=await drafting(t)
  const a=(await ask('员工今天已收悉通知')).selection
  const before=await ask('拟稿',create(a))
  const unclear=await ask('更正，他没有这样做。')
  await assert.rejects(ask('重拟',replace(before.version,a,unclear.selection)),stale)
  assert.equal(calls.length,3)
})

test('T3C / 一句话内收悉与拒签不可拆用，否定后再肯定也不复活早期引用',async t=>{
  const {ask,db,owner}=await drafting(t)
  const combined=(await ask('员工已收悉通知，但拒签了。')).selection
  const denied=(await ask('他没拒签。')).selection
  await assert.rejects(ask('拟稿',create(combined,denied)),stale)
  const current=await ask('拟稿',create(denied))
  const yes=await ask('更正，他拒签了。')
  assert.equal(yes.thread.messages[0].selectable,undefined)
  assert.equal(yes.thread.messages[2].selectable,undefined)
  await assert.rejects(db.reconcile(owner,current.q),stale)
  await assert.rejects(ask('重拟',replace(current.version,denied,yes.selection)),stale)
  const corrected=await ask('重拟',replace(current.version,yes.selection))
  assert.equal(corrected.history,'【本人第4轮原话】更正，他拒签了。')
})
