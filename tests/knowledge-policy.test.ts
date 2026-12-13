import {evaluateKnowledge} from '../scripts/evaluate-knowledge.ts'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {test} from 'node:test'
import {getCallSites} from 'node:util'
import type {Answer, AnswerInput, Source} from '../contracts.ts'
import {effectiveDate,graphResult,nodeKey,relations,validateGraph,withChoice,withScope,type Fact} from '../knowledge/ontology.ts'
import {canCarry,relevant,ScopeChoice} from '../platform/evidence.ts'
import {Problem} from '../platform/validation.ts'
import {PgWorkspace} from './publication-fixture.ts'
import {fixtureOwner, freshUrl} from './fresh.ts'
import {testUrl} from './pg-env.ts'

function source(id:string,subject:string,relation:string,object:string,fields:Partial<Fact>={}): Source {
  const quote = subject + relations[relation].label + object + '。'
  const p = fields.policy
  const content = [fields.scope,p?.region,p?.company,p?.people,quote].filter(Boolean).join('。')
  return {id,title:id,content,graph:{version:1,facts:[{subject,relation,object,quote,aliases:[],...fields}]}}
}
const bridge = source('bridge','异地参会','governedBy','差旅办法',{objectId:'travel'})
const proof = source('doc','费用指引','requires','邀请函',{subjectId:'travel',policy:{region:'北京'}})
const workflow = source('flow','差旅办法','follows','登记流程',{subjectId:'travel',objectId:'flow'})
const owner = source('owner','登记指引','handledBy','后勤同事',{subjectId:'flow'})
const query = '异地参会需要哪些材料？'
const ids = (text:string,rows:Source[])=>relevant(text,rows).map(s=>s.id)
const rule = {subjectId:'travel',policy:{region:'北京',company:'星桥集团',people:'在职员工',slot:'paper'}}
const filters = '【地区：北京】【主体：星桥集团】【人员：在职员工】'
const old = source('旧版','差旅办法','requires','纸质凭证',{...rule,policy:{...rule.policy,until:'2026-05-31'}})
const current = source('新版','费用办法','requires','电子凭证',{...rule,policy:{...rule.policy,from:'2026-05-01',priority:1}})

test('政策 / 逐项验证日期、原文和标识，同段禁止混合适用条件',()=>{
  const f = old.graph!.facts[0]
  const save = (...changes:unknown[])=>validateGraph({version:1,confirmed:true,facts:changes},[old])
  const row={part:1,...f}
  assert.deepEqual(save(row)[0],old.graph)
  for (const policy of [null,[],{},false,{unexpected:1},{region:'上海'},{people:'在职员工 '},{company:'甲'},
    {from:'2026-02-29'},{until:'2025-13-01'},{from:'0000-01-01'},{from:'2026-02-02',until:'2026-02-01'},
    {priority:1},{slot:'travel',priority:-1},{slot:'travel',priority:100},{slot:'travel',priority:0.5},
    {slot:'travel',priority:'8'},{slot:'TRAVEL'}]) assert.throws(()=>save({...row,policy}))
  for (const subjectId of [null,'x','汉字','Travel','travel ','a'.repeat(49),'travel.v1',7]) assert.throws(()=>save({...row,subjectId}))
  assert.throws(()=>save(row,{...row,relation:'excepts',policy:{region:'北京'}}),/同一段/)
  assert.notEqual(nodeKey('制度','travel'),nodeKey('制度','旧名','travel'))
  assert.equal(nodeKey('制度','新名','travel'),nodeKey('制度','旧名','travel'))
})

test('政策 / 日期按北京时间切日，标记可替换，畸形或重复条件拒绝原文兜底',()=>{
  assert.equal(effectiveDate('', Date.parse('2026-12-31T15:59:59Z')),'2026-12-31')
  assert.equal(effectiveDate('', Date.parse('2026-12-31T16:00:00Z')),'2027-01-01')
  const q = withChoice(withScope('【日期:2024-02-29】'+query,'北区'),'日期','2026-05-01')
  assert.equal(q,'【日期：2026-05-01】【范围：北区】'+query)
  for (const text of ['【日期：2026-02-29】'+query,'【主体：】'+query,query+'【地区：北京】',
    '【实体：TRAVEL】'+query,filters+filters+query,'【人员：在职员工】','【主体：星桥集团'+query])
    assert.throws(()=>ids(text,[{id:'a',title:query,content:query}]),{status:409})
})

test('政策 / 只为相关关系提问，按地区、主体、人员逐项澄清，限制不能命中其他员工或其他时段',()=>{
  const rows=[bridge,proof,workflow,owner]
  assert.deepEqual(ids('差旅办法找谁办理？',rows),['flow','owner'])
  assert.deepEqual(ids('差旅办法有哪些办理流程？',rows),['flow'])
  assert.deepEqual(ids('异地参会依据什么制度？',rows),['bridge'])
  const parts=[bridge,old,current]
  for (const [prefix,field,value] of [['','地区','北京'],['【地区：北京】','主体','星桥集团'],
    ['【地区：北京】【主体：星桥集团】','人员','在职员工']])
    assert.deepEqual(graphResult('【日期：2026-05-01】'+prefix+query,parts).choice,{field,values:[value]})
  const ask = (date:string,rest=filters)=>ids('【日期：'+date+'】'+rest+query,parts)
  assert.deepEqual(ask('2026-04-30'),['bridge','旧版'])
  assert.deepEqual(ask('2026-05-01'),['bridge','新版'])
  assert.deepEqual(ask('2026-05-31'),['bridge','新版'])
  assert.throws(()=>ask('2026-06-01',filters.replace('北京','广州')),{status:409})
  assert.throws(()=>ids('【日期：2026-06-01】'+filters+query,[bridge,old,{id:'text',title:'参会',content:query}]),{status:409})
})

test('政策 / 同名异 ID 先选实体，错选和脱离问题的 ID 不可取证',()=>{
  const a=source('a','差旅办法','requires','电子回单',{subjectId:'travel-a'})
  const b=source('b','差旅办法','requires','纸质回单',{subjectId:'travel-b'})
  const text = '差旅办法要交啥？'
  assert.deepEqual(graphResult(text,[b,a]).choice,{field:'实体',values:['travel-a','travel-b']})
  assert.deepEqual(ids('【实体：travel-b】'+text,[a,b]),['b'])
  assert.throws(()=>ids('【实体：travel-c】'+text,[a,b]),{status:409})
  assert.throws(()=>ids('【实体：travel-b】其他事项要什么材料？',[a,b]),{status:409})
  const via = [source('a1','参展','governedBy','差旅办法',{objectId:'travel-a'}),
    source('b1','参展','governedBy','差旅办法',{objectId:'travel-b'}),a,b]
  assert.deepEqual(graphResult('参展带什么材料？',via).choice,{field:'实体',values:['travel-a','travel-b']})
  assert.deepEqual(ids('【实体：travel-b】参展带什么材料？',via),['b1','b'])
})

test('政策 / 互斥组等优先级冲突阻止生成，独立例外保留，证据超限不截断',()=>{
  const other = source('另一个版本','费用办法','requires','其他凭证',{policy:current.graph!.facts[0].policy,subjectId:'travel'})
  const q='【日期：2026-05-10】'+filters+query
  for(const rows of [[bridge,old,current,other],[other,current,old,bridge]])
    assert.throws(()=>ids(q,rows),/冲突/)
  const special = source('例外','差旅办法','excepts','远程参会',{subjectId:'travel',policy:{region:'北京'}})
  assert.deepEqual(ids(q,[bridge,old,current,special]),['bridge','新版','例外'])
  assert.throws(()=>ids(q,[bridge,current,special,source('其他','差旅办法','requires','报销单',{subjectId:'travel'})]),{status:409})
})

test('检索 / 业务近义词仅辅助未限定原文，显式查询不可大范围补位',()=>{
  const text='因公外出怎么报支？'
  const docs=[{id:'first',title:'差旅报销',content:'按财务指引办理。'}, {id:'noise',title:'住房安排',content:'核对房源。'},
    {...proof,title:'因公外出怎么报支？'}]
  assert.deepEqual(ids(text,docs),['first'])
  assert.throws(()=>ids('【地区：北京】'+text,docs),{status:409})
  const question='【地区：北京】差旅办法要哪些材料？'
  assert.equal(canCarry(question,'2026-05-01',['a'],false,
    {question,direct:['a'],scope:null,guarded:false,asked:'2026-05-01T03:00:00Z'}),false)
  assert.equal(canCarry(question,'2026-05-01',['a'],true,
    {question,direct:['a'],scope:null,guarded:true,asked:'2026-05-01T16:00:00Z'}),false)
})

test('PostgreSQL / 更换条件隔离历史，撤回名称映射后隐藏关联回答', async t=>{
  const calls:AnswerInput[]=[]
  const answer=async(input:AnswerInput)=>{calls.push(input);return {text:'合成答复'}}
  const db=new PgWorkspace(testUrl(),answer)
  t.after(()=>db.close())
  const user={tenantId:randomUUID(),userId:'owner'}
  const reader={...user,userId:'reader'}
  const {id}=await db.createEmployee(user,{name:'合成顾问',instructions:'只用获准原文'})
  await db.shareEmployee(user,id,reader)
  async function publish(s:Source) {
    const part=await db.addKnowledge(user,id,s)
    return (await db.publishGraph(user,id,part.id,{version:1,confirmed:true,facts:[{part:1,...s.graph!.facts[0]}]}))[0].id
  }
  const a=await publish(old)
  const b=await publish(current)
  const ask=(text:string,conversationId?:string)=>db.turn(reader,{employeeId:id,text,requestId:randomUUID(),conversationId})
  await assert.rejects(ask('【日期：2026-05-03】差旅办法带什么材料？'),{code:'KNOWLEDGE_AMBIGUOUS'})
  assert.equal(calls.length,0)
  const q=(date:string)=>'【日期：'+date+'】'+filters+'差旅办法要哪些材料？'
  const first=await ask(q('2026-04-30'))
  await ask(q('2026-05-01'),first.id)
  await ask(q('2026-05-01'),first.id)
  await ask(q('2026-05-02'),first.id)
  await ask('普通问题',first.id)
  assert.deepEqual(calls.map(c=>c.sources.map(s=>s.id)),[[a],[b],[b],[b],[]])
  assert.deepEqual(calls.map(c=>c.history.length),[0,0,2,0,0])
  const separate=await ask('【日期：2026-05-10】'+filters+'费用办法要什么材料？')
  await db.revokeKnowledge(user,id,a)
  const thread=await db.history(reader,first.id)
  assert.deepEqual(thread.messages.filter(m=>m.role==='assistant').map(m=>!!m.redacted),[true,true,true,true,false])
  assert.deepEqual((await db.history(reader,separate.id)).messages[1].sources.map(s=>s.id),[b])
})

test('PostgreSQL / 当日、次日新问、明确原日与咨询撤权各按自己的证据和授权', async t => {
  const realNow = Date.now
  const originalDay = '2040-05-01'
  const nextDay = '2040-05-02'
  const before = Date.parse(originalDay + 'T23:59:59.500+08:00')
  const after = Date.parse(nextDay + 'T00:00:00.500+08:00')
  let at = before
  const policy = new URL('../knowledge/policy.ts', import.meta.url).href
  // 只控制知识日期的取时，保留已写入问答的真实时间和生成期限。
  t.mock.method(Date, 'now', () => {
    const caller = getCallSites(3)[2]
    return caller?.scriptName === policy && caller.functionName === 'effectiveDate' ? at : realNow()
  })
  assert.equal(effectiveDate(''), originalDay)
  const user = { tenantId: randomUUID(), userId: 'owner' }
  const reader = { ...user, userId: 'reader' }
  const inputs: AnswerInput[] = []
  let outbound = 0
  let gate: (() => Promise<unknown>) | undefined
  const answer: Answer = async (input, control) => {
    inputs.push(input)
    await control!.beforeSend!()
    outbound++
    await gate?.()
    return { text: '合成回答' }
  }
  const url = freshUrl()
  const db = new PgWorkspace(url, answer)
  t.after(() => db.close())
  const { id } = await db.createEmployee(user, { name: '合成顾问', instructions: '仅依据本轮资料' })
  await db.shareEmployee(user, id, reader)
  async function publish(content: string, object: string, dates: { from?: string; until?: string }) {
    const part = await db.addKnowledge(user, id, { title: '参会凭证', content })
    const [published] = await db.publishGraph(user, id, part.id, { version: 1, confirmed: true, facts: [{
      part: 1, subject: '参会凭证', relation: 'requires', object, aliases: [], quote: content, policy: dates,
    }] })
    return published.id
  }
  const oldId = await publish('参会凭证需要纸质回单。', '纸质回单', { until: originalDay })
  const newId = await publish('参会凭证需要电子回单。', '电子回单', { from: nextDay })
  const text = '参会凭证交什么？'
  const same = { employeeId: id, requestId: 'same', text }
  const sameDay = await db.turn(reader, same)
  assert.deepEqual(sameDay.messages[1].sources.map(s => s.id), [oldId])
  const explicit = { ...same, requestId: 'explicit', text: withChoice(text, '日期', originalDay) }
  gate = async () => {
    at = after
    assert.equal(effectiveDate(''), nextDay)
  }
  const pinned = await db.turn(reader, explicit)
  assert.deepEqual(pinned.messages[1].sources.map(s => s.id), [oldId])
  gate = undefined
  const next = { ...same, requestId: 'next' }
  const nextDayResult = await db.turn(reader, next)
  assert.deepEqual(nextDayResult.messages[1].sources.map(s => s.id), [newId])
  for (const [ask, prior] of [[same, sameDay], [explicit, pinned], [next, nextDayResult]] as const) {
    assert.deepEqual(await db.turn(reader, ask), prior)
  }
  assert.deepEqual(inputs.map(input => input.sources.map(s => s.id)), [[oldId], [oldId], [newId]])
  assert.equal(outbound, 3)
  const expectedAccessVersion = (await db.employees(reader))[0].accessVersion
  for (const [ask, prior] of [[same, sameDay], [explicit, pinned], [next, nextDayResult]] as const) {
    assert.deepEqual(await db.reconcile(reader, {...ask, expectedAccessVersion}), {state:'completed',thread:prior})
  }
  assert.deepEqual([inputs.length, outbound], [3, 3])

  const check = await fixtureOwner(url)
  t.after(() => check.end())
  await check.query("SET search_path = pg_catalog, sispace")
  await check.query("SELECT set_config('sispace.tenant',$1,false),set_config('sispace.actor',$2,false)", [user.tenantId, user.userId])
  const { grant_id: grant } = (await check.query('SELECT grant_id FROM members WHERE employee=$1', [id])).rows[0]
  const revoked = { ...explicit, requestId: 'revoked' }
  gate = () => db.unshareEmployee(user, id, reader)
  await assert.rejects(db.turn(reader, revoked), { status: 404, code: 'NOT_FOUND' })
  await assert.rejects(db.turn(reader, revoked), { status: 404, code: 'NOT_FOUND' })
  await assert.rejects(db.turn(reader, explicit), { status: 404, code: 'NOT_FOUND' })
  assert.deepEqual(await db.conversations(reader), [])
  assert.deepEqual([inputs.length, outbound], [4, 4])

  // 只在回滚的数据库审计事务里复原授权，区分行被隐藏和确实没有写入。
  await check.query('BEGIN')
  try {
    await check.query('INSERT INTO members(tenant,employee,owner_id,member,grant_id) VALUES($1,$2,$3,$4,$5)',
      [user.tenantId, id, user.userId, reader.userId, grant])
    await check.query("SELECT set_config('sispace.actor',$1,true),set_config('sispace.scope','history',true)", [reader.userId])
    assert.deepEqual((await check.query(`SELECT (SELECT count(*)::int FROM chats) AS chats,
      (SELECT count(*)::int FROM turns) AS turns,(SELECT count(*)::int FROM answers) AS answers,
      (SELECT count(*)::int FROM requests WHERE state='completed') AS completed`)).rows,
    [{ chats: 3, turns: 3, answers: 3, completed: 3 }])
  } finally { await check.query('ROLLBACK') }
  assert.deepEqual(await db.conversations(reader), [])
})

test('政策 / 先裁决桥接规则，不能手写 ID 恢复弱规则或规避冲突',()=>{
  const rule=(name:string,id:string,priority:number)=>source(id,'异地参会','governedBy',name,
    {objectId:id,policy:{slot:'choice',priority}})
  for(const name of ['差旅办法','外出指引']) {
    const rows=[rule('差旅办法','travel',1),rule(name,'other',2),proof,
      source('other-proof',name,'requires','火车票',{subjectId:'other'})]
    assert.deepEqual(ids(query,rows),['other','other-proof'])
    assert.throws(()=>ids('【实体：travel】'+query,rows),{status:409})
    rows[0]=rule('差旅办法','travel',2)
    assert.throws(()=>ids('【实体：other】'+query,rows),/冲突/)
  }
})

test('PostgreSQL / 标注纠错保留同正文的直接上一版，恢复生成新 ID，清空后不再保留', async t=>{
  const db=new PgWorkspace(testUrl(),async()=>({text:'合成'}))
  t.after(()=>db.close())
  const user={tenantId:randomUUID(),userId:'owner'}
  const {id}=await db.createEmployee(user,{name:'合成顾问',instructions:'只用获准原文'})
  const original=await db.importKnowledge(user,id,'样本',[bridge.content,proof.content])
  const publish=(root:string,alias:string)=>db.publishGraph(user,id,root,{version:1,confirmed:true,
    facts:alias ? [{part:1,...bridge.graph!.facts[0],aliases:[alias]},{part:2,...proof.graph!.facts[0]}] : []})
  const first=await publish(original[0].id,'晨会')
  const thread=await db.turn(user,{employeeId:id,requestId:'first',text:'晨会依据什么制度？'})
  const second=await publish(first[0].id,'晚会')
  const current=await db.knowledge(user,id)
  assert.deepEqual(current.map(s=>s.previousGraph),first.map(s=>s.graph))
  assert.deepEqual(await publish(first[0].id,'晚会'),current)
  assert.deepEqual(ids('晨会依据什么制度？',current),[])
  const third=await publish(second[0].id,'晨会')
  assert.notEqual(third[0].id,first[0].id)
  assert.ok((await db.history(user,thread.id)).messages[1].redacted)
  assert.deepEqual(third.map(s=>s.previousGraph),second.map(s=>s.graph))
  assert.deepEqual(Object.keys((await db.turn(user,{employeeId:id,text:'晨会依据什么制度？',
    requestId:'other'})).messages[1].sources[0]).sort(),['content','id','title'])
  await publish(third[0].id,'')
  assert.ok((await db.knowledge(user,id)).every(s=>!s.previousGraph && !s.graph))
})

test('检索评测 / 合成问题在两种入库顺序下均符合路径、引用和澄清预期',()=>{
  const report=evaluateKnowledge()
  assert.deepEqual(report.failures,[])
  assert.equal(report.passed,report.questions * report.orders)
  assert.deepEqual(report.summary,{
    hits:{passed:48,total:48},clarifications:{passed:22,total:22},
    misses:{passed:2,total:2},unrelated:{excluded:70,total:70},
  })
})

test('检索评测 / 故障反例可定位错引、漏掉例外、追问错误和普通未命中',()=>{
  const report=evaluateKnowledge((question,corpus)=>{
    const first=corpus[0].id
    if (first==='er-dev-proof' && question.includes('【范围：一线运营】模拟演练时'))
      return ['er-ops-bridge','er-ops-proof','er-dev-proof'].map(id=>corpus.find(s=>s.id===id)!)
    if (first==='renew-bridge' && question.includes('【地区：西区】这次续签预检'))
      throw new ScopeChoice(undefined,{field:'主体',values:['错误主体']})
    if (first==='entry' && question==='陌生词藻')
      throw new ScopeChoice(undefined,{field:'地区',values:['西区']})
    if (first==='time-conflict' && question.includes('月末出勤复核')) return []
    return relevant(question,corpus)
  })
  assert.equal(report.passed,report.questions * report.orders-4)
  assert.deepEqual(report.summary,{
    hits:{passed:47,total:48},clarifications:{passed:20,total:22},
    misses:{passed:1,total:2},unrelated:{excluded:69,total:70},
  })
  assert.deepEqual(report.failures.map(({id,order,issues})=>({id,order,issues})),[
    {id:'BASE-18',order:'正序',issues:['结果类型错误']},
    {id:'ER-4',order:'逆序',issues:['漏引','错引']},
    {id:'RENEW-4',order:'正序',issues:['追问错误']},
    {id:'TIME-4',order:'逆序',issues:['结果类型错误']},
  ])
  const [,er,renewal,conflict]=report.failures
  assert.deepEqual(er.missing,['er-ops-exception'])
  assert.deepEqual(er.forbiddenHits,['er-dev-proof'])
  assert.deepEqual(er.actual,['er-ops-bridge','er-ops-proof','er-dev-proof'])
  assert.match(er.sourceText['er-ops-exception'],/一线运营.*模拟演练/)
  assert.match(er.sourceText['er-dev-proof'],/平台研发.*迭代确认单/)
  assert.match(er.next.join('，'),/桥接段、条款或例外/)
  assert.deepEqual(renewal.expectedChoice,{field:'主体',values:['雾松服务']})
  assert.deepEqual(renewal.actualChoice,{field:'主体',values:['错误主体']})
  assert.deepEqual(conflict.actual,[])
  assert.equal(conflict.expected,'冲突')
})

test('检索评测 / 正逆序都能定位范围、地区与互斥规则的误判',async t=>{
  const choiceCases=[
    {id:'BASE-19',question:'旅行指引要什么材料',field:'范围',value:'分部甲',wrong:'错误公司',
      choice:(values:string[])=>new ScopeChoice(values)},
    {id:'BASE-20',question:'【日期：2026-05-01】归档办法要什么材料',field:'地区',value:'西区',wrong:'东区',
      choice:(values:string[])=>new ScopeChoice(undefined,{field:'地区',values})},
  ]
  for (const {id,question,field,value,wrong,choice} of choiceCases) {
    const faults=[
      {name:'空候选',error:choice([]),actualChoice:{field,values:[]},next:/候选及各候选的原文适用条件/},
      {name:'错误候选',error:choice([wrong]),actualChoice:{field,values:[wrong]},next:/候选及各候选的原文适用条件/},
      {name:'错误字段',error:new ScopeChoice(undefined,{field:'主体',values:[value]}),
        actualChoice:{field:'主体',values:[value]},next:/核对追问字段/},
    ]
    for (const {name,error,actualChoice,next} of faults) await t.test(id+' '+name,()=>{
      const report=evaluateKnowledge((q,corpus)=>{
        if (q===question) throw error
        return relevant(q,corpus)
      })
      assert.equal(report.passed,70)
      assert.deepEqual(report.failures.map(f=>[f.id,f.order,f.issues]),[
        [id,'正序',['追问错误']],[id,'逆序',['追问错误']],
      ])
      for (const failure of report.failures) {
        assert.equal(failure.question,question)
        assert.deepEqual(failure.expectedChoice,{field,values:[value]})
        assert.deepEqual(failure.actualChoice,actualChoice)
        assert.match(failure.next.join('，'),next)
      }
    })
  }

  const question='【日期：2026-06-01】月末出勤复核要看哪些考勤记录？'
  const faults=[
    {code:'REQUEST_CONFLICT',issue:'澄清错误码错误',next:/返回的错误码/},
    {code:'KNOWLEDGE_AMBIGUOUS',issue:'暂停原因错误',next:/按预期暂停原因核对适用条款/},
  ]
  for (const {code,issue,next} of faults) await t.test('TIME-4 '+issue,()=>{
    const message='标识冲突，需人工核对。'
    const report=evaluateKnowledge((q,corpus)=>{
      if (q===question && corpus.some(row=>row.id==='time-conflict')) throw new Problem(409,code,message)
      return relevant(q,corpus)
    })
    assert.equal(report.passed,70)
    assert.deepEqual(report.failures.map(f=>[f.id,f.order,f.issues]),[
      ['TIME-4','正序',[issue]],['TIME-4','逆序',[issue]],
    ])
    for (const failure of report.failures) {
      assert.equal(failure.question,question)
      assert.equal(failure.expectedCode,'KNOWLEDGE_AMBIGUOUS')
      assert.equal(failure.actualCode,code)
      assert.equal(failure.expectedReason,'同一互斥组存在同优先级的有效规则冲突。')
      assert.equal(failure.message,message)
      assert.match(failure.next.join('，'),next)
    }
  })
})

test('政策 / 限定地区的旧称指向通用新规，先核对旧名适用地区，映射不能替代当前依据',()=>{
  const prior=source('prior','调动办法','requires','旧表',{subjectId:'transfer',policy:{until:'2026-04-30',region:'北京'}})
  const next=source('new','调岗规定','requires','新表',{subjectId:'transfer',policy:{from:'2026-05-01'}})
  const q='【日期：2026-05-01】调动办法要哪些材料？'
  for(const rows of [[prior,next],[next,prior]]) {
    assert.deepEqual(graphResult(q,rows).choice,{field:'地区',values:['北京']})
    assert.deepEqual(ids('【地区：北京】'+q,rows),['new'])
    assert.deepEqual(graphResult('【地区：北京】'+q,rows).dependencies,['prior'])
    assert.throws(()=>ids('【地区：上海】'+q,rows),{status:409})
    assert.deepEqual(ids(q.replace('调动办法','调岗规定'),rows),['new'])
  }
})
