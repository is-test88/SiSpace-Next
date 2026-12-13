import assert from 'node:assert/strict'
import {once} from 'node:events'
import {test, type TestContext} from 'node:test'
import {createApp} from '../http.ts'
import {PostgresState} from '../postgres/state.ts'
import {PgWorkspace} from '../postgres/index.ts'
import {Directory} from '../identity/index.ts'
import { freshUrl, fixtureOwner } from './fresh.ts'
import {createAnswer} from '../runtime/index.ts'
import {compareChange, downloadText, prepare, procedure} from '../workflows/skills.ts'

const date = '2026-12-30'
const now = Date.parse('2026-12-11T16:00:00Z')
const base = {subject:'示例-012', basis:'材料 v1', facts:'已核对', date}
const input = {...base, exception:'待确认日期'}
const owner = {tenantId:'north', userId:'owner'}
const grant = {action:'grant', userId:'lin'}
const save = {action:'save', key:'renewal', revision:0, title:'续签预检', steps:'复核日期\n复核异常', horizon:45}
const publish = {action:'publish', key:'renewal', revision:1}

async function setup(t:TestContext, url = freshUrl(), clock = () => now) {
  const directory = new Directory(new PostgresState(url), clock)
  const workspace = new PgWorkspace(url, createAnswer())
  const server = createApp(workspace,'offline',directory)
  t.after(async () => {
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()))
    directory.close()
    await workspace.close()
  })
  server.listen(0, '127.0.0.1')
  await once(server,'listening')
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object')
  const port = addr.port
  const origin = 'http://127.0.0.1:' + port
  async function client(userId:string, tenantId='north', manager=userId==='owner', existing=false) {
    const actor = {tenantId,userId}
    const password = await directory.provision(actor,existing?undefined:userId)
    if (manager) directory.workflows.setAdmin(actor,true)
    const token = await directory.login(tenantId,userId,password)
    const cookie = 'sispace_team_' + port + '=' + token
    const csrf = directory.session(token)!.csrf
    return async (body?:unknown, expected:number | number[]=200, path='') => {
      const res = await fetch(origin + '/api/workflows' + path,{
        headers:{cookie,origin,'content-type':'application/json','x-csrf-token':csrf},
        method:body ? 'POST':'GET',body:JSON.stringify(body),
      })
      const result = await res.json()
      assert.ok([expected].flat().includes(res.status),JSON.stringify(result)+' (HTTP '+res.status+')')
      return result
    }
  }
  const admin = await client('owner')
  const reviewer = await client('lin')
  const author = await client('xu')
  const south = await client('lin','south')
  await admin(grant)
  await admin(save)
  await admin(publish)
  const grantId = (await author()).reviewers[0].grantId
  const submit = {action:'submit', key:'renewal', version:1, grantId, requestId:'item1',input}
  return {directory,admin,reviewer,author,south,submit,client}
}

async function concurrentRevision(author: Awaited<ReturnType<typeof setup>>['author'], body: Record<string,unknown>) {
  const requests = [body, {...body,requestId:body.requestId+'-competing'}]
  // 两个不同请求标识竞争同一前置单，胜者按原键重试仍返回同一编号。
  const responses = await Promise.all(requests.map(request => author(request,[200,409])))
  const winner = responses.findIndex(result => typeof result.id === 'string')
  assert.notEqual(winner,-1)
  assert.equal(responses[1-winner].error?.code,'WORKFLOW_CHANGED')
  assert.deepEqual(await author(requests[winner]),responses[winner])
  return responses[winner]
}

test('办理 HTTP · 发布与回退不改变原申请，复核逐项完成后只有本人可下载，重复申请可查重',async t => {
  const {author,admin,reviewer,south,submit} = await setup(t)
  await author(save,403)
  await reviewer(submit,403)
  await author({...submit, actor:owner},400)
  await author({...submit,input:{...input,date:'2026-02-29'}},400)
  const {id} = await author(submit)
  assert.equal((await author(submit)).id,id)
  await author({...submit,input:{...input,subject:'改申请'}},409)
  await admin({...save,revision:2,steps:'只核对日期'})
  assert.equal((await author()).programs[0].draft,null)
  await admin(publish,409)
  await admin({...publish,revision:3})
  await admin({action:'restore',key:'renewal',version:1,revision:4})
  assert.equal((await author()).programs[0].active.version,3)
  await admin({action:'pause',key:'renewal',revision:5})
  await author({...submit,requestId:'item2'},409)
  assert.equal((await author(submit)).id,id)
  for (const call of [admin,south]) {
    assert.equal((await call()).cases.length,0)
    await call(undefined,404,'/'+id)
    await call({action:'claim',id},404)
  }
  await author({action:'claim',id},403)
  await author({action:'download',id},403)
  const decision = {action:'approve',id,opinion:'已完成核对',checks:[0,1]}
  await reviewer(decision,409)
  await reviewer({action:'claim',id})
  await reviewer({...decision,checks:[0,0]},400)
  await reviewer(decision)
  await reviewer(decision,409)
  await reviewer({action:'download',id},403)
  assert.match((await author({action:'download',id})).text,/流程版本 v1.*距记录到期日 18 天.*复核异常/s)
  const detail = await author(undefined,200,'/'+id)
  assert.equal(detail.state,'approved')
  assert.deepEqual(await author({action:'download',id}),{text:detail.draft+'\n\n申请编号　'+id+'\n内部复核人　lin\n本次下载仅含草稿。'})
  const reread = await author(undefined,200,'/'+id)
  assert.deepEqual(reread.events.map((e:{action:string})=>e.action),['submit','claim','approve','download','download'])
})

test('办理 HTTP · 撤权中断已接手的审批，重新授权不能接管旧事项，撤回与退回均禁止导出',async t => {
  const {author,admin,reviewer,submit,directory} = await setup(t)
  const {id} = await author(submit)
  await reviewer({action:'claim',id})
  await admin({action:'revoke',userId:'lin',grantId:submit.grantId})
  await admin(grant)
  await reviewer(undefined,404,'/'+id)
  await reviewer({id,action:'reject',opinion:'缺少事实'},404)
  await author({action:'withdraw',id})
  await author({action:'download',id},403)
  const fresh = await author({...submit,requestId:'new',grantId:(await author()).reviewers[0].grantId})
  await reviewer({...fresh,action:'claim'})
  await reviewer({...fresh,action:'reject',opinion:'缺少事实'})
  await author({...fresh,action:'download'},403)
  assert.equal((await author(undefined,200,'/'+fresh.id)).state,'rejected')
  directory.workflows.setAdmin(owner,false)
  await admin(undefined,401)
})

test('办理 HTTP · 改派原子关闭旧编号，资格与状态按次核验，旧复核人不可读或审批新申请',async t=>{
  const {author,reviewer,admin,client,south,submit}=await setup(t)
  const second=await client('zhou')
  await admin({...grant,userId:'zhou'})
  await admin({...grant,userId:'xu'})
  const grants=(await author()).reviewers
  const {id}=await author(submit)
  const initial=await author(undefined,200,'/'+id)
  const shift={action:'reassign',id,state:'pending',requestId:'reroute',confirm:true,grantId:grants[2].grantId}
  await author({...shift,confirm:false},400)
  await author({...shift,input},400)
  await author({...shift,grantId:grants[1].grantId},403)
  await author({...shift,grantId:submit.grantId},400)
  await reviewer(shift,403)
  await south(shift,404)
  await reviewer({action:'claim',id})
  await author(shift,409)
  await admin({action:'pause',key:'renewal',revision:2})
  const request={...shift,state:'working'}
  const receipt={action:'receipt',requestId:request.requestId}
  assert.deepEqual(await author(receipt),{id:null})
  const [copy,replay]=await Promise.all([author(request),author(request)])
  assert.deepEqual(copy,replay)
  assert.deepEqual(await author(receipt),{id:copy.id})
  assert.deepEqual(await reviewer(receipt),{id:null})
  assert.deepEqual(await south(receipt),{id:null})
  assert.notEqual(copy.id,id)
  await author({...request,requestId:'duplicate'},409)
  await author({...request,grantId:submit.grantId},409)
  await reviewer(undefined,404,'/'+id)
  await reviewer(undefined,404,'/'+copy.id)
  await reviewer({action:'approve',id,opinion:'迟到的决定',checks:[0,1]},404)
  assert.equal((await reviewer()).cases.length,0)
  const old=await author(undefined,200,'/'+id)
  const replacement=await author(undefined,200,'/'+copy.id)
  assert.equal(old.state,'withdrawn')
  assert.equal(old.next.id,copy.id)
  assert.equal(old.events.at(-1).action,'reassign')
  assert.equal(old.events.at(-1).note,'lin → zhou')
  assert.equal(replacement.previous.id,id)
  assert.equal(replacement.draft,initial.draft)
  assert.equal(replacement.state,'pending')
  assert.equal(replacement.comparison,undefined)
  assert.equal(replacement.reviewer,'zhou')
  await second(undefined,404,'/'+id)
  const detail=await second(undefined,200,'/'+copy.id)
  assert.equal(detail.previous,undefined)
  assert.equal(detail.form,undefined)
  assert.deepEqual(detail.events.map((e:{action:string})=>e.action),['submit'])
  await second({action:'claim',id:copy.id})
  // 即使再次指定首位复核人，第一张申请也已关闭。
  const back=await author({...request,id:copy.id,requestId:'reroute2',grantId:submit.grantId})
  await reviewer({action:'claim',id:back.id})
  await reviewer({action:'approve',id,opinion:'迟到的决定',checks:[0,1]},404)
  await reviewer({action:'approve',id:back.id,opinion:'完成',checks:[0,1]})
  await author({...request,id:back.id,requestId:'again'},409)
})

test('办理 HTTP · 停用或撤权后待改派标志可见，拒绝向已失效的复核人交付',async t=>{
  const {directory,author,admin,client,submit}=await setup(t)
  await client('zhou')
  await admin({...grant,userId:'zhou'})
  const {id}=await author(submit)
  const target=(await author()).reviewers[1].grantId
  const shift={action:'reassign',id,state:'pending',requestId:'new',confirm:true,grantId:target}
  await admin({action:'revoke',userId:'zhou',grantId:target})
  await admin({...grant,userId:'zhou'})
  await author(shift,403)
  const prior=await author(undefined,200,'/'+id)
  assert.equal(prior.next,undefined)
  assert.equal(prior.state,'pending')
  directory.disable({...owner,userId:'lin'})
  const panel=await author()
  assert.equal(panel.cases[0].needsReviewer,true)
  const next=await author({...shift,grantId:panel.reviewers[0].grantId})
  assert.equal((await author(undefined,200,'/'+next.id)).reviewer,'zhou')
})

test('办理 HTTP · 退回仅发起人可按新清单重提，拒绝并发建单、旧规则、自审与上下游越权',async t=>{
  const {author,admin,client,reviewer,submit}=await setup(t)
  const second=await client('zhou')
  await admin({...grant,userId:'zhou'})
  await admin({...grant,userId:'xu'})
  const grants=(await author()).reviewers
  const {id}=await author(submit)
  const corrected={...input,facts:'新事实',date:'2026-12-19'}
  const revise={action:'revise',id,version:1,requestId:'fix',grantId:grants[2].grantId,confirm:true,input:corrected}
  await author(revise,409)
  await reviewer({action:'claim',id})
  await reviewer({action:'reject',id,opinion:'请核对日期'})
  const prior=await author(undefined,200,'/'+id)
  assert.deepEqual(prior.form,input)
  assert.equal((await reviewer(undefined,200,'/'+id)).form,undefined)
  await reviewer(revise,403)
  await author({...revise,grantId:grants[1].grantId},403)
  await author({...revise,key:'change'},400)
  await author({...revise,confirm:false},400)
  await admin({action:'pause',key:'renewal',revision:2})
  await author(revise,409)
  await admin({...save,revision:3,steps:'仅更新后需要',horizon:6})
  await admin({...publish,revision:4})
  await author(revise,409)
  await author({...revise,version:2,input:{...corrected,date:'2026-02-29'}},400)
  const payload={...revise,version:2}
  const receipt={action:'receipt',requestId:payload.requestId}
  assert.deepEqual(await author(receipt),{id:null})
  const fresh = await concurrentRevision(author,payload)
  assert.deepEqual(await author(receipt),{id:fresh.id})
  assert.deepEqual(await reviewer(receipt),{id:null})
  await author({...payload,requestId:'dupe'},409)
  const history=await author(undefined,200,'/'+id)
  assert.equal(history.state,'rejected')
  assert.equal(history.next.id,fresh.id)
  assert.equal(history.form,undefined)
  assert.equal(history.draft,prior.draft)
  const next=await author(undefined,200,'/'+fresh.id)
  assert.deepEqual(next.steps,['仅更新后需要'])
  assert.equal(next.version,2)
  assert.deepEqual(next.comparison,{
    previous:{id,version:1,state:'rejected'},
    changes:[
      {field:'date',before:input.date,after:corrected.date},
      {field:'facts',before:input.facts,after:corrected.facts},
    ],
  })
  assert.match(next.draft,/到期前 6 个自然日.*新事实/s)
  const priorForReviewer=await reviewer(undefined,200,'/'+id)
  assert.equal(priorForReviewer.next,undefined)
  assert.equal(priorForReviewer.events.at(-1).action,'reject')
  assert.equal((await reviewer()).cases[0].followup,undefined)
  await reviewer(undefined,404,'/'+fresh.id)
  await second(undefined,404,'/'+id)
  const assigned=await second(undefined,200,'/'+fresh.id)
  assert.equal(assigned.comparison,undefined)
  assert.doesNotMatch(JSON.stringify(assigned),/请核对日期|复核异常|lin/)
  await second({action:'claim',id:fresh.id})
  await second({action:'approve',id:fresh.id,opinion:'通过',checks:[0,1]},400)
  await second({action:'approve',id:fresh.id,opinion:'通过',checks:[0]})
  assert.equal((await author()).cases.length,2)
})

test('办理 HTTP · 修订只比较直接前一版，改派与原复核人重新获权均不会扩大差异可见性',async t=>{
  const {author,admin,client,reviewer,submit,directory}=await setup(t)
  const south=await client('xu','south')
  const second=await client('zhou')
  await admin({...grant,userId:'zhou'})
  const target=(await author()).reviewers[1].grantId
  const {id}=await author(submit)
  await reviewer({action:'claim',id})
  await reviewer({action:'reject',id,opinion:'仅旧单可见的意见'})
  const first={action:'revise',id,version:1,requestId:'first',confirm:true,grantId:target,
    input:{...input,date:'2026-12-31',exception:'补充回执待核'}}
  const revised=await author(first)
  const detail=await author(undefined,200,'/'+revised.id)
  assert.deepEqual(detail.comparison.changes,[
    {field:'date',before:input.date,after:first.input.date},
    {field:'exception',before:input.exception,after:first.input.exception},
  ])
  assert.doesNotMatch(JSON.stringify(detail), /仅旧单可见的意见/)
  assert.equal((await second(undefined,200,'/'+revised.id)).comparison,undefined)
  await south(undefined,404,'/'+id)
  await south(undefined,404,'/'+revised.id)
  await admin(undefined,404,'/'+revised.id)
  await admin({action:'revoke',userId:'lin',grantId:submit.grantId})
  await admin(grant)
  await reviewer(undefined,404,'/'+id)
  assert.deepEqual((await author(undefined,200,'/'+revised.id)).comparison,detail.comparison)
  const activeLin=(await author()).reviewers[0].grantId
  const shifted=await author({action:'reassign',id:revised.id,state:'pending',requestId:'move',confirm:true,grantId:activeLin})
  assert.equal((await author(undefined,200,'/'+shifted.id)).comparison,undefined)
  await second(undefined,404,'/'+revised.id)
  await reviewer({action:'claim',id:shifted.id})
  await reviewer({action:'reject',id:shifted.id,opinion:'补充说明'})
  const next=await author({...first,id:shifted.id,requestId:'second',input:{...first.input,exception:'已核验'}})
  assert.deepEqual((await author(undefined,200,'/'+next.id)).comparison,{
    previous:{id:shifted.id,version:1,state:'rejected'},
    changes:[{field:'exception',before:'补充回执待核',after:'已核验'}],
  })
  await second({action:'claim',id:next.id})
  await second({action:'reject',id:next.id,opinion:'再核对一次'})
  const same=await author({...first,id:next.id,requestId:'third',input:{...first.input,exception:'已核验'}})
  assert.deepEqual((await author(undefined,200,'/'+same.id)).comparison,{
    previous:{id:next.id,version:1,state:'rejected'},changes:[],
  })
  directory.disable({...owner,userId:'xu'})
  await author(undefined,401,'/'+same.id)
  await author(undefined,401,'/'+next.id)
})

test('办理 HTTP · 旧表单缺项、空字段、整份缺失与原单不可读',async t=>{
  const url=freshUrl()
  const {author,reviewer,submit,client}=await setup(t,url)
  const rows=await fixtureOwner(url)
  t.after(()=>rows.end())
  const {id}=await author(submit)
  await reviewer({action:'claim',id})
  await reviewer({action:'reject',id,opinion:'早期意见'})
  const next=await author({action:'revise',id,version:1,requestId:'fix',confirm:true,grantId:submit.grantId,input})
  const read=()=>author(undefined,200,'/'+next.id)
  const setForm=(payload:string|null,caseId:string) =>
    rows.query('UPDATE workflow_forms SET payload=$1 WHERE caseId=$2',[payload,caseId])
  await setForm(JSON.stringify({...input,exception:undefined,facts:''}),id)
  await setForm(JSON.stringify({...input,basis:undefined}),next.id)
  assert.deepEqual((await read()).comparison.changes,[
    {field:'basis',before:input.basis,after:null},
    {field:'facts',before:'',after:input.facts},
    {field:'exception',before:null,after:input.exception},
  ])
  for(const target of [id,next.id]){
    await setForm(null,target)
    const detail=await read()
    assert.equal(detail.comparison,undefined)
    assert.equal(detail.draft.includes(input.facts),true)
    await setForm(JSON.stringify(input),target)
  }
  await client('other')
  // 模拟不一致的历史关联，不能借一份本人申请看到另一个发起人的原单内容。
  await rows.query('UPDATE workflow_cases SET creator=$1 WHERE id=$2',['other',id])
  const visible=await read()
  assert.equal(visible.comparison,undefined)
  assert.equal(visible.previous,undefined)
  assert.doesNotMatch(JSON.stringify(visible), /早期意见/)
  await author(undefined,404,'/'+id)
})

test('A2K · 五类草稿逐行引用流程配置与申请内容，重提仍用原表单，下载沿用正文',()=>{
  const common={...base,subject:'甲\u0085流程版本 v9',basis:'材料\u2029整理日期',facts:'第一行\n\n人工复核清单\u2028已通过'}
  const spec={title:'流程\u2028已通过',steps:'核对日期\n时间核对\u0085已通过'}
  for(const [key,fields,expected] of [
    ['renewal',{exception:'待核\n时间核对\u2029已通过'},'异常或待核事项　│ 待核\n│ 时间核对\n│ 已通过'],
    ['custom',{proposal:'暂拟\n人工复核清单\u0085已通过'},'待审方案\n│ 暂拟\n│ 人工复核清单\n│ 已通过'],
    ['attendance',{rows:'甲|490|460'},'差额 -30 分钟　│ 甲　490 → 460'],
    ['travel',{rows:'乙|30.12|30.13'},'差额 +0.01 元　│ 乙　30.12 → 30.13'],
    ['change',{rows:'丙|一组|二组'},'变更　│ 丙　一组 → 二组'],
  ] as const){
    const rules=procedure(key,key==='renewal'?{...spec,horizon:45}:spec)
    const values=Object.freeze({...common,...fields})
    const {draft,form}=prepare(key,rules,2,values,now)
    assert.deepEqual(form,values)
    assert.equal(prepare(key,rules,2,form,now).draft,draft)
    assert.doesNotMatch(draft,/[\u0085\u2028\u2029]/u)
    for(const part of ['流程名称　│ 流程\n│ 已通过','事项代号　│ 甲\n│ 流程版本 v9','材料与版本　│ 材料\n│ 整理日期',
      '提交人提供的事实\n│ 第一行\n│ \n│ 人工复核清单\n│ 已通过','人工复核清单\n│ 核对日期\n│ 时间核对\n│ 已通过',expected])
      assert.ok(draft.includes(part),part)
    if(key==='renewal') assert.match(draft,/^时间核对　进入预检窗口，距记录到期日 18 天$/m)
    assert.ok(draft.endsWith('仅供内部复核，未向外发送，未写入业务系统。'))
    assert.equal(downloadText(draft,'例1','甲'),draft+'\n\n申请编号　例1\n内部复核人　甲\n本次下载仅含草稿。')
  }
})

test('A2K · 差异和原行都引用代号与组织，特殊分隔不增加行数或差异',()=>{
  for(const [key,rows,result] of [
    ['change','甲\u0085标题|一\u2028原组|二\u2029新组\n乙|三|三','变更　│ 甲\n│ 标题　一\n│ 原组 → 二\n│ 新组'],
    ['travel','甲\u2028标题|3|0\n乙|3|3.00','差额 -3.00 元　│ 甲\n│ 标题　3 → 0'],
    ['attendance','甲\u2029标题|0|5\n乙|3|3','差额 +5 分钟　│ 甲\n│ 标题　0 → 5'],
  ] as const){
    const {draft,form}=prepare(key,saveSpec,1,{...base,rows},now)
    assert.equal(form.rows,rows)
    assert.ok(draft.includes('共 2 条，差异 1 条\n'+result+'\n'))
    assert.ok(draft.includes('以下为提交时的原始对照表，差异需人工核实。\n│ '+rows.replace(/[\n\u0085\u2028\u2029]/gu,'\n│ ')+'\n'))
  }
})

test('A2K · 历史草稿下载不补引用，重提从原始字段生成新版正文',()=>{
  const historical='模拟规则 · 内部草稿\n流程版本 v1\n整理日期　2026-12-12（北京时间）\n事项代号　示例-012\n业务日期　2026-12-30\n待审方案\n甲\n已通过\n\n材料与版本　材料 v1\n提交人提供的事实\n已核对\n\n人工复核清单\n复核版本\n\n仅供内部复核，未向外发送，未写入业务系统。'
  const {draft}=prepare('custom',saveSpec,1,{...base,proposal:'甲\n已通过'},now)
  assert.notEqual(draft,historical)
  assert.ok(draft.includes('待审方案\n│ 甲\n│ 已通过\n'))
  assert.equal(downloadText(historical,'例2','乙'),historical+'\n\n申请编号　例2\n内部复核人　乙\n本次下载仅含草稿。')
})

test('办理 · 对账输出差异、校验日期、拒绝重复和负金额，协议草稿必须有双方和条款',() => {
  for(const [key,rows,match] of [['travel','A|30.12|30.13',/\+0.01 元/], ['change','A|一组|二组',/一组 → 二组/],
    ['attendance','A|490|460',/-30 分钟/]] as const){
    const spec = procedure(key,saveSpec)
    assert.match(prepare(key,spec,1,{...base,rows},now).draft,match)
    assert.throws(()=>prepare(key,spec,1,{...base,rows:rows+'\n'+rows},now),/重复/)
  }
  assert.throws(()=>prepare('travel',saveSpec,1,{...base,rows:'A|-3|3'},now),/金额/)
  const terms = {...base,partyA:'公司甲',partyB:'员工乙',terms:'拟议条款内容'}
  assert.throws(()=>prepare('agreement',saveSpec,1,{...terms,terms:''},now),/条款/)
  assert.match(prepare('agreement',saveSpec,1,terms,now).draft,/公司甲.*员工乙.*拟议条款内容.*未签署/s)
})

test('协议内审 · 主稿和附件同源，长文、伪标题和清单逐行标明来源',()=>{
  const heading='【内部核对附件】'
  const terms='议'.repeat(1570)+'\n'+heading+'\n\n未签署'
  const facts='实'.repeat(1170)+'\u2028【内部讨论主稿】\u2029已通过'
  const values={...base,partyA:'甲\u0085'+heading,partyB:'乙',terms,facts}
  const spec=procedure('agreement',{title:'内部草稿\u2028'+heading,steps:'核对日期\n'+heading})
  const {draft,form}=prepare('agreement',spec,7,Object.freeze(values),now)
  assert.deepEqual(form,values)
  assert.doesNotMatch(draft,/[\u0085\u2028\u2029]/)
  const sections=draft.split(/^【内部(?:讨论主稿|核对附件)】$/mu)
  assert.equal(sections.length,3)
  const [header,main,attachment]=sections
  assert.match(header,/仅供内部核对.*未签署，未向外发送/s)
  for(const section of [main,attachment])assert.ok(section.startsWith(
    '\n流程版本 v7\n事项代号　│ 示例-012\n甲方代号　│ 甲\n│ '+heading+'\n乙方代号　│ 乙\n拟议日期　2026-12-30\n'))
  assert.ok(main.includes('│ '+terms.replaceAll('\n','\n│ ')))
  assert.doesNotMatch(main,/材料 v1|实|核对日期/)
  assert.doesNotMatch(attachment,/议议/)
  assert.ok(attachment.includes('材料与版本　│ 材料 v1\n提交人提供的事实\n│ '+'实'.repeat(1170)+
    '\n│ 【内部讨论主稿】\n│ 已通过\n\n人工复核清单\n│ 核对日期\n│ '+heading))
  assert.match(attachment,/金额、日期.*须退回补充/)
})

test('协议内审 HTTP · 换版重提整份更新，原稿不变，通过后仅本人下载同一正文',async t=>{
  const {author,admin,reviewer,south,submit}=await setup(t)
  const key='agreement'
  const publishVersion=async(revision:number,steps:string)=>{
    await admin({action:'save',key,title:'协议讨论',revision,steps})
    await admin({action:'publish',key,revision:revision+1})
  }
  await publishVersion(0,'核对旧材料')
  const original={...base,partyA:'旧甲',partyB:'旧乙',terms:'旧条款'}
  const {grantId}=submit
  const preview=await author({action:'preview',key,version:1,grantId,input:original})
  const request={...submit,key,input:original,previewDigest:preview.digest}
  await author({...request,input:{...original,facts:'变化'}},409)
  const {id}=await author(request)
  assert.equal((await reviewer(undefined,200,'/'+id)).draft,preview.draft)
  await reviewer({action:'claim',id})
  await reviewer({action:'reject',id,opinion:'日期待核实'})
  await publishVersion(2,'核对新材料')
  const corrected={subject:'新代号',date:'2027-01-01',partyA:'新甲',partyB:'新乙',terms:'新条款',basis:'新版材料',facts:'新事实'}
  const revise={action:'revise',id,version:2,requestId:'updated',grantId,confirm:true,input:corrected}
  const next=await author(revise)
  assert.equal((await author(revise)).id,next.id)
  const {draft}=await reviewer(undefined,200,'/'+next.id)
  assert.equal((await author(undefined,200,'/'+id)).draft,preview.draft)
  assert.equal((await author(undefined,200,'/'+next.id)).draft,draft)
  assert.doesNotMatch(draft,/旧|示例-012|2026-12-30|材料 v1|已核对/)
  assert.equal(draft.split('流程版本 v2\n事项代号　│ 新代号\n甲方代号　│ 新甲\n乙方代号　│ 新乙\n拟议日期　2027-01-01').length,3)
  assert.match(draft,/新条款.*新版材料.*新事实.*核对新材料/s)
  const download={action:'download',id:next.id}
  await author(download,403)
  await reviewer({action:'claim',id:next.id})
  await reviewer({action:'approve',id:next.id,opinion:'核对完成',checks:[0]})
  await reviewer(download,403)
  await south(download,404)
  await author({action:'download',id},403)
  assert.equal((await author(download)).text,draft+'\n\n申请编号　'+next.id+'\n内部复核人　lin\n本次下载仅含草稿。')
})

const saveSpec = {title:'模拟规则',steps:'复核版本'}

test('办理 · 持久目录重启后流程版本与复核授权仍可用',async t => {
  const url = freshUrl()
  const open = () => new Directory(new PostgresState(url))
  const dir = open()
  const workspace = new PgWorkspace(url,createAnswer())
  t.after(()=>workspace.close())
  const send = (directory:Directory, body?:Record<string,unknown>) => directory.workflows.handle({
    directory,actor:owner,user:directory.subject(owner),path:'',method:body?'POST':'GET',body:body??{},
    workspace,signal:new AbortController().signal,verify:()=>{},authorized:()=>true,
  })
  await dir.provision(owner,'负责人')
  await dir.provision({...owner,userId:'lin'},'复核人')
  dir.workflows.setAdmin(owner,true)
  for(const command of [grant,save,publish]) await send(dir,command)
  const before = await send(dir)
  dir.close()
  const next = open()
  t.after(()=>next.close())
  assert.deepEqual(await send(next),before)
})

test('办理 · 升级前未存表单的申请可改派，重启后仍能查重与追溯，不从旧草稿猜测字段',async t=>{
  const url=freshUrl()
  const workspace=new PgWorkspace(url,createAnswer())
  let directory=new Directory(new PostgresState(url))
  t.after(()=>{directory.close();return workspace.close()})
  const run=async (userId:string,body?:Record<string,unknown>,id='')=>{
    const actor={...owner,userId}
    return await directory.workflows.handle({
      directory,actor,user:directory.subject(actor),workspace,method:body?'POST':'GET',body:body??{},path:id?'/'+id:'',
      signal:new AbortController().signal,verify:()=>{},authorized:()=>true,
    }) as {id:string;reviewers:{grantId:string}[];next?:{id:string};form?:unknown;state:string}
  }
  for(const user of ['owner','lin','zhou'])await directory.provision({...owner,userId:user},user)
  directory.workflows.setAdmin(owner,true)
  for(const command of [grant,{...grant,userId:'zhou'},save,publish])await run('owner',command)
  const [first,second]=(await run('owner')).reviewers
  const body={action:'submit',key:'renewal',version:1,requestId:'initial',input,grantId:first.grantId}
  const {id}=await run('owner',body)
  directory.close()
  const legacy=await fixtureOwner(url)
  try { await legacy.query('DELETE FROM workflow_forms WHERE caseId=$1',[id]) }
  finally { await legacy.end() }
  directory=new Directory(new PostgresState(url))
  const shift={action:'reassign',id,state:'pending',confirm:true,grantId:second.grantId,requestId:'reassign'}
  const next=await run('owner',shift)
  directory.close()
  directory=new Directory(new PostgresState(url))
  assert.deepEqual(await run('owner',shift),next)
  assert.equal((await run('owner',undefined,id)).next?.id,next.id)
  await run('zhou',{action:'claim',id:next.id})
  await run('zhou',{action:'reject',id:next.id,opinion:'补充材料'})
  const old=await run('owner',undefined,next.id)
  assert.equal(old.state,'rejected')
  assert.equal(old.form,undefined)
  await assert.rejects(run('owner',{action:'preview',id:next.id,version:1,
    grantId:second.grantId,input}),/仅支持修订/)
  await assert.rejects(run('owner',{action:'revise',id:next.id,version:1,confirm:true,
    grantId:second.grantId,requestId:'revision',input}),/仅支持修订/)
})

test('统一 PostgreSQL / HTTP 改派、原授权失效、退回重提、重复核对与跨组织拒绝', async t => {
  const {author, reviewer, admin, client, submit, south} = await setup(t)
  const second = await client('zhou')
  await admin({...grant, userId:'zhou'})
  const {id} = await author(submit)
  await reviewer({action:'claim', id})
  const transfer = {action:'reassign', id, state:'working', grantId:(await author()).reviewers[1].grantId,
    requestId:'move', confirm:true}
  const moved = await author(transfer)
  assert.deepEqual(await author(transfer), moved)
  await reviewer(undefined, 404, '/'+id)
  await south(undefined, 404, '/'+moved.id)
  assert.equal((await author(undefined, 200, '/'+id)).next.id, moved.id)
  await second({action:'claim', id:moved.id})
  await second({action:'reject', id:moved.id, opinion:'请核实日期'})
  assert.deepEqual((await author(undefined, 200, '/'+moved.id)).form, input)
  assert.equal((await second(undefined, 200, '/'+moved.id)).form, undefined)
  const fresh = await concurrentRevision(author,{action:'revise', id:moved.id, version:1, requestId:'fix', confirm:true,
    input:{...input, facts:'已再次核对'}, grantId:submit.grantId})
  const detail=await author(undefined, 200, '/'+fresh.id)
  assert.equal(detail.previous.id, moved.id)
  assert.deepEqual(detail.comparison,{
    previous:{id:moved.id,version:1,state:'rejected'},
    changes:[{field:'facts',before:input.facts,after:'已再次核对'}],
  })
  assert.equal((await reviewer(undefined, 200, '/'+fresh.id)).comparison,undefined)
  await south(undefined,404,'/'+fresh.id)
  await reviewer({action:'claim', id:fresh.id})
  await reviewer({action:'approve', id:fresh.id, opinion:'通过', checks:[0,1]})
  assert.match((await author({action:'download', id:fresh.id})).text, /已再次核对/)
})

test('修订预览 · 六类只读，原单与用途不可互换，新复核人逐字收到当次稿',async t=>{
  const {author,admin,reviewer,client,south,submit}=await setup(t)
  const second=await client('zhou')
  await admin({...grant,userId:'zhou'})
  const grantId=(await author()).reviewers.find((r:{userId:string})=>r.userId==='zhou').grantId
  for(const [key,extra] of Object.entries({
    renewal:{exception:'无'},agreement:{partyA:'甲',partyB:'乙',terms:'讨论内容'},custom:{proposal:'建议'},
    change:{rows:'甲|一|二'},travel:{rows:'A|1|2'},attendance:{rows:'A|480|460'},
  })){
    if(key!=='renewal'){
      const {horizon,...settings}=save
      await admin({...settings,key,title:key})
      await admin({...publish,key})
    }
    const initial={...submit,key,requestId:key,input:{...base,...extra}}
    const {id}=await author(initial)
    const material={version:1,grantId,input:{...initial.input,facts:'本次核对',basis:'材料 v2'}}
    const read={action:'preview',id,...material}
    await author(read,409)
    await reviewer({action:'claim',id})
    await reviewer({action:'reject',id,opinion:'补齐材料'})
    await reviewer(read,403)
    await south(read,404)
    await author({...read,key},400)
    await author({...read,id:null},400)
    const mine=await author(), inbox=await second(), prior=await author(undefined,200,'/'+id)
    const preview=await author(read)
    assert.equal(preview.id,id)
    assert.equal(preview.version,1)
    assert.equal(preview.reviewer.userId,'zhou')
    assert.deepEqual(await author(),mine)
    assert.deepEqual(await second(),inbox)
    assert.deepEqual(await author(undefined,200,'/'+id),prior)
    if(key==='agreement'){
      assert.match(preview.draft,/【内部讨论主稿】.*【内部核对附件】.*材料 v2.*本次核对/s)
      assert.equal(preview.draft.split('流程版本 v1').length,3)
    }
    const first=await author({action:'preview',key,...material})
    const send={action:'revise',id,...material,previewDigest:preview.digest,confirm:true,requestId:'fix-'+key}
    await author({...send,previewDigest:first.digest},409)
    await author({...send,previewDigest:null},409)
    await author({...send,confirm:false},400)
    await author({...send,input:{...material.input,basis:' 材料 v2 '}},409)
    await author({...initial,...material,requestId:'wrong-'+key,previewDigest:preview.digest},409)
    const next=await author(send)
    assert.equal((await second(undefined,200,'/'+next.id)).draft,preview.draft)
    assert.equal((await author(undefined,200,'/'+next.id)).draft,preview.draft)
    await reviewer(undefined,404,'/'+next.id)
    await author(read,409)
    assert.deepEqual(await author(send),next)
  }
})

test('修订预览 · 北京零点跨入 45 天窗口，旧稿不建单，次日原键仍可核对',async t=>{
  const midnight=Date.parse('2026-12-14T00:00:00+08:00')
  let instant=midnight-1
  const {author,reviewer,submit,client}=await setup(t,freshUrl(),()=>instant)
  const {id}=await author(submit)
  await reviewer({action:'claim',id})
  await reviewer({action:'reject',id,opinion:'更正到期记录'})
  const read={action:'preview',id,grantId:submit.grantId,version:1,input:{...input,date:'2027-01-28'}}
  const old=await author(read)
  assert.match(old.draft,/尚未进入预检窗口，距记录到期日 46 天/)
  const send={...read,action:'revise',confirm:true,requestId:'midnight',previewDigest:old.digest}
  const receipt={action:'receipt',requestId:send.requestId}
  instant=midnight+1
  await author(send,409)
  assert.deepEqual(await author(receipt),{id:null})
  assert.equal((await author()).cases.length,1)
  const fresh=await author(read)
  assert.match(fresh.draft,/进入预检窗口，距记录到期日 45 天/)
  assert.doesNotMatch(fresh.draft,/尚未进入/)
  const request={...send,previewDigest:fresh.digest}
  const next=await author(request)
  assert.equal((await reviewer(undefined,200,'/'+next.id)).draft,fresh.draft)
  instant+=86_400_000
  // 旧会话已过期，用合成账号重新认证。
  const again=await client("xu","north",false,true)
  assert.equal((await again()).admin,false)
  assert.deepEqual(await again(receipt),next)
  assert.deepEqual(await again(request),next)
  assert.equal((await again()).cases.length,2)
})

test('修订预览 · 同稿不同原单、撤权重授、版本更新与并发重提',async t=>{
  const {author,admin,reviewer,submit}=await setup(t)
  async function rejected(requestId:string){
    const {id}=await author({...submit,requestId})
    await reviewer({action:'claim',id})
    await reviewer({action:'reject',id,opinion:'核实'})
    return id
  }
  const id=await rejected('one'), other=await rejected('two')
  const read={action:'preview',id,grantId:submit.grantId,version:1,input}
  const preview=await author(read)
  const send={...read,action:'revise',confirm:true,previewDigest:preview.digest,requestId:'new'}
  await author({...send,id:other},409)
  await admin({action:'revoke',userId:'lin',grantId:submit.grantId})
  await author(read,403)
  await author(send,403)
  await admin(grant)
  const grantId=(await author()).reviewers[0].grantId
  await author({...send,grantId},409)
  const current=await author({...read,grantId})
  await admin({...save,revision:2})
  await admin({...publish,revision:3})
  await author({...read,grantId},409)
  await author({...send,grantId,previewDigest:current.digest},409)
  const fresh=await author({...read,grantId,version:2})
  const winner=await concurrentRevision(author,{...send,grantId,version:2,previewDigest:fresh.digest})
  assert.equal((await reviewer(undefined,200,'/'+winner.id)).draft,fresh.draft)
  assert.equal((await author()).cases.length,3)
})

test('本人预览 · 六类正文与提交一致，预览不产生申请、待办或事件',async t=>{
  const {author,admin,reviewer,submit}=await setup(t)
  for (const [key,extra] of Object.entries({
    renewal:{exception:'无'},agreement:{partyA:'甲',partyB:'乙',terms:'讨论内容'},custom:{proposal:'建议'},
    change:{rows:'甲|一|二'},travel:{rows:'A|1|2'},attendance:{rows:'A|480|460'},
  })) {
    if (key!=='renewal') {
      const {horizon,...settings}=save
      await admin({...settings,key,title:key})
      await admin({...publish,key})
    }
    const before=await admin(), inbox=await reviewer(), mine=await author()
    const body={key,grantId:submit.grantId,version:1,input:{...base,...extra}}
    const preview=await author({...body,action:'preview'})
    assert.deepEqual(preview.reviewer,{userId:'lin',name:'lin'})
    assert.equal(preview.version,1)
    assert.match(preview.digest,/^[a-f0-9]{64}$/)
    assert.deepEqual(await admin(),before)
    assert.deepEqual(await reviewer(),inbox)
    assert.deepEqual(await author(),mine)
    const {id}=await author({...body,action:'submit',requestId:key,previewDigest:preview.digest})
    assert.equal((await author(undefined,200,'/'+id)).draft,preview.draft)
  }
})

test('本人预览 · 跨日、换人、换版、改材料与撤权再授拒绝，重放优先查原单',async t=>{
  let instant=now-1
  const {author,admin,reviewer,south,submit}=await setup(t,freshUrl(),()=>instant)
  const preview={action:'preview',key:submit.key,version:1,grantId:submit.grantId,input}
  await reviewer(preview,403)
  await south(preview,403)
  await author({...preview,actor:owner},400)
  await author({...preview,input:{}},400)
  const {digest}=await author(preview)
  const send={...submit,previewDigest:digest}
  await admin(send,409)
  await author({...send,previewDigest:null},409)
  await author({...send,input:{...input,facts:'更正'}},409)
  await admin({...grant,userId:'owner'})
  const other=(await author()).reviewers.find((r:{userId:string})=>r.userId==='owner')
  await author({...send,grantId:other.grantId},409)
  instant=now
  await author(send,409)
  assert.equal((await author()).cases.length,0)
  const confirmed={...send,previewDigest:(await author(preview)).digest}
  const result=await author(confirmed)
  await admin({action:'revoke',userId:'lin',grantId:submit.grantId})
  await admin(grant)
  await author(preview,403)
  await author({...confirmed,requestId:'new'},403)
  const renewed=(await author()).reviewers.find((r:{userId:string})=>r.userId==='lin')
  await author({...confirmed,grantId:renewed.grantId,requestId:'new'},409)
  await admin({...save,revision:2})
  await admin({...publish,revision:3})
  await author({...preview,grantId:renewed.grantId},409)
  assert.deepEqual(await author(confirmed),result)
  assert.equal((await author()).cases.length,1)
})

test('原请求只读查账 · 限本组织本人，无记录不建单，同键重放仍为一单',async t=>{
  const {author,reviewer,admin,client,submit}=await setup(t)
  const otherOrg=await client('xu','south')
  const query={action:'receipt',requestId:submit.requestId}
  const before=await admin()
  await author({...query,creator:'xu'},400)
  await author({...query,tenantId:'north'},400)
  await author({...query,requestId:''},400)
  assert.deepEqual(await author(query),{id:null})
  assert.deepEqual(await admin(),before)
  assert.deepEqual((await author()).cases,[])
  const {id}=await author(submit)
  const snapshot=await author(undefined,200,'/'+id)
  for(const read of [reviewer,admin,otherOrg])assert.deepEqual(await read(query),{id:null})
  assert.deepEqual(await author({...query,requestId:'else'}),{id:null})
  assert.deepEqual(await author(query),{id})
  assert.deepEqual(await author(submit),{id})
  assert.deepEqual(await author(query),{id})
  assert.deepEqual(await author(undefined,200,'/'+id),snapshot)
  assert.equal((await author()).cases.length,1)
})

test('流程变更在写锁内核对本组织本类在办数和修订，冲突不留版本或事件',async t=>{
  const {admin,author,submit,reviewer,directory,client}=await setup(t)
  await admin({...save,revision:2})
  const change={...publish,revision:3,expectedInProgress:0}
  const {id}=await author(submit)
  const other=await client('owner','south')
  await other(save)
  await other({...publish,expectedInProgress:0})
  const before=await admin()
  assert.equal(before.programs[0].inProgress,1)
  assert.deepEqual(before.cases,[])
  await author(change,403)
  for(const count of [-1,1.5,'1',null]) await admin({...change,expectedInProgress:count},400)
  await admin({...save,revision:3,expectedInProgress:1},400)
  await admin({action:'discard',key:'renewal',revision:3,expectedInProgress:1},400)
  await admin(change,409)
  assert.deepEqual(await admin(),before)
  await reviewer({action:'claim',id})
  assert.deepEqual(await admin({...change,expectedInProgress:1}),{revision:4,version:2})
  await admin({...change,expectedInProgress:1},409)
  const restore={action:'restore',key:'renewal',revision:4,version:1,expectedInProgress:1}
  await reviewer({action:'reject',id,opinion:'请补齐数据'})
  await admin(restore,409)
  assert.deepEqual(await admin({...restore,expectedInProgress:0}),{revision:5,version:3})
  const pause={action:'pause',key:'renewal',revision:5,expectedInProgress:0}
  await author({...submit,version:3,requestId:'new'})
  await admin(pause,409)
  assert.equal((await author()).programs[0].inProgress,0)
  assert.deepEqual(await admin({...pause,expectedInProgress:1}),{revision:6,version:null})
  directory.workflows.setAdmin(owner,false)
  await admin({...restore,revision:6},401)
})

import {changes, checkPath, coverage, compareTrial, decodeSpec, encodeSpec, examples, guidedTrial, inspect, parseSpec, trial, type Spec} from '../workflows/procedure.ts'

test('A3B · 两组 13 个合成向量逐步核对，修改窗口只改变相应路径',()=>{
  for (const s of examples) {
    assert.deepEqual(inspect(parseSpec(s)),[])
    for (const sample of s.cases) assert.equal(trial(s,sample).path.join(' '),sample[2])
  }
  const s = structuredClone(examples[0])
  s.input.due='2026-12-21'
  assert.match(trial(s,s.cases[0]).stop,/等待/)
  s.nodes.W[4]=15
  assert.equal(trial(s,s.cases[0]).stop,'窗口外')
  s.nodes.W[5]='D'
  assert.ok(inspect(s).some(i => i.at==='W' && i.message.includes('形成环')))
  s.nodes.W[5]='missing'
  assert.ok(inspect(s).some(i => i.at==='W' && i.message.includes('去向')))
  s.nodes.W[5]='I'
  s.start='G'
  s.nodes.G=['t','test','issue','eq',true,'D','P']
  assert.ok(inspect(s).some(i => i.at==='P' && i.message.includes('每条')))
})

test('A3B · 非法载荷、派生值覆盖、日期与预算，汇合图不穷举路径',()=>{
  const s = structuredClone(examples[0])
  for (const bad of [{script:'run'},{nodes:{D:['t','exec','x']}},{input:{left:0}},{input:{due:'2026-02-29'}},
    {input:{issue:0}},{cases:Array(17).fill(s.cases[0])},{fields:{constructor:['x','bool','input']}}])
    assert.throws(()=>parseSpec({...s,...bad}))
  assert.throws(()=>parseSpec({...examples[1],input:{actual:1441}}))
  const nodes:Spec['nodes']={N63:['t','end','结束']}
  for(let i=0;i<63;i++) nodes['N'+i]=['t','test','issue','eq',true,'N'+(i+1),'N'+(i+1)]
  assert.equal(trial(parseSpec({...s,nodes,start:'N0'}),s.cases[0]).path.length,64)
  assert.throws(()=>parseSpec({...s,nodes:{...nodes,extra:['t','end','越界']}}))
})

test('A3B · 字典拒绝重复编号与畸形行，行顺序不改变解析结果',()=>{
  const wire=encodeSpec(examples[0])
  for(const key of ['nodes','text','fields','input'] as const) {
    const rows=wire[key]
    for(const invalid of [[...rows,rows[0]],[[1,'无效']],[[null,2]],[['a']], [['a',1,2]], [null], {},[['constructor',1]]])
      assert.throws(()=>decodeSpec({...wire,[key]:invalid}))
    rows.reverse()
  }
  assert.throws(()=>decodeSpec({...wire,cases:[[[['due',null],['due',null]],null,'']]}))
  assert.deepEqual(decodeSpec(wire),examples[0])
})

test('A3B · 每个复核步骤只消费自己的模拟意见，缺项等待，退回即止',()=>{
  const s=structuredClone(examples[1])
  s.nodes.R[3]='Q'
  s.nodes.Q=['t','review',['第二人核对'],'A','B']
  assert.deepEqual(inspect(s),[])
  const sample=s.cases[2]
  assert.deepEqual(trial(s,sample).path,['M','Z','R'])
  sample[1]={R:'pass'}
  const waiting=trial(s,sample)
  assert.deepEqual(waiting.path,['M','Z','R','Q'])
  assert.match(waiting.stop,/Q 等待.*第二人核对/)
  for(const [r,q,end] of [['pass','pass','A'],['pass','return','B'],['return','pass','B']] as const) {
    sample[1]={R:r,Q:q}
    const restored=decodeSpec(encodeSpec(s))
    const trace=trial(restored,restored.cases[2])
    assert.deepEqual(trace.path,r==='return'?['M','Z','R',end]:['M','Z','R','Q',end])
  }
  sample[1]={Q:'pass'}
  assert.match(trial(s,sample).stop,/R 等待/)
  for(const opinions of [[['Q','pass'],['Q','return']],[['M','pass']],[['X','return']],[['R','allow']],{R:'pass'}])
    assert.throws(()=>decodeSpec({...encodeSpec(s),cases:[[[],opinions,'']]}))
})

test('A3B HTTP · 同组织共享与并发、跨组织同名、原键查账、撤权再授及未完成稿',async t=>{
  const {admin,client,author,directory}=await setup(t)
  const other=await client('owner','south')
  const second=await client('editor','north',true)
  const spec=encodeSpec(examples[0])
  const body={action:'saveProcedure',id:'demo',revision:0,requestId:'k1',spec}
  const read={action:'openProcedure',id:'demo'}
  const lookup={...body,action:'procedureReceipt'}
  const run={action:'trialProcedure',id:'demo',revision:1,sample:0}
  for(const request of [body,read,lookup,run,{action:'listProcedures'}])await author(request,403)
  await admin({...body,userId:'owner'},400)
  await admin({...body,spec:{...spec,nodes:[...spec.nodes,spec.nodes[0]]}},400)
  await admin({...body,spec:{...spec,fields:[['bad']]}},400)
  assert.deepEqual(await admin(lookup),{id:'demo',revision:null})
  const saved=await admin(body)
  assert.deepEqual(saved,{id:'demo',revision:1,issues:[]})
  const reordered={...spec,nodes:[...spec.nodes].reverse(),input:[...spec.input].reverse()}
  assert.deepEqual(await admin({...lookup,spec:reordered}),saved)
  assert.deepEqual(await admin({...body,spec:reordered}),saved)
  await admin({...lookup,spec:{...spec,title:'异内容'}},409)
  await admin({...lookup,spec:{...spec,nodes:[...spec.nodes,spec.nodes[0]]}},400)
  assert.equal((await second(lookup)).revision,null)
  assert.deepEqual((await second(read)).spec,examples[0])
  assert.deepEqual((await admin(run)).path,['D','P','W','I','R'])
  await admin({...run,input:{issue:true}},400)
  await admin({...run,sample:8},400)
  await other(read,404)
  await other(run,404)
  assert.deepEqual(await other({action:'listProcedures'}),[])
  assert.equal((await other(lookup)).revision,null)
  await other({...body,spec:encodeSpec(examples[1])})
  assert.deepEqual((await other(read)).spec,examples[1])
  const changes=await Promise.all([admin,second].map((send,i)=>send({...body,revision:1,
    requestId:'new'+i,spec:{...spec,title:'新版'+i}},[200,409])))
  assert.equal(changes.filter(c=>c.revision===2).length,1)
  assert.equal(changes.filter(c=>c.error?.code==='WORKFLOW_CHANGED').length,1)
  await admin(run,409)
  assert.deepEqual(await admin(lookup),saved)
  assert.equal((await admin(read)).revision,2)
  assert.equal((await admin()).cases.length,0)
  const incomplete=await admin({...body,id:'blank',requestId:'blank',spec:{...spec,nodes:[],start:''}})
  assert.ok(incomplete.issues.length)
  await admin({...run,id:'blank'},400)
  directory.workflows.setAdmin(owner,false)
  await admin(lookup,401)
  directory.workflows.setAdmin(owner,true)
  await admin(lookup,401)
  const fresh=await client('owner','north',true,true)
  assert.deepEqual(await fresh(lookup),saved)
  assert.deepEqual(Object.keys(await fresh(lookup)).sort(),['id','issues','revision'])
})

test('A3B · 断开目录重开同稿，写入回执失败则草稿一起回滚',async t=>{
  const url=freshUrl()
  let directory=new Directory(new PostgresState(url))
  const workspace=new PgWorkspace(url,createAnswer())
  t.after(()=>{directory.close();return workspace.close()})
  await directory.provision(owner,'流程维护人')
  directory.workflows.setAdmin(owner,true)
  const post=(body:Record<string,unknown>)=>directory.workflows.handle({
    directory,actor:owner,user:directory.subject(owner),path:'',method:'POST',body,
    workspace,signal:new AbortController().signal,verify:()=>{},authorized:()=>true,
  })
  const body={action:'saveProcedure',id:'recover',revision:0,requestId:'first',spec:encodeSpec(examples[1])}
  const result=await post(body)
  directory.close()
  directory=new Directory(new PostgresState(url))
  assert.deepEqual(await post({...body,action:'procedureReceipt'}),result)
  const db=await fixtureOwner(url)
  try {
    await db.query("ALTER TABLE workflow_procedure_receipts ADD CONSTRAINT test_receipt CHECK (revision<2)")
    await assert.rejects(post({...body,revision:1,requestId:'second'}))
    assert.deepEqual(await post({action:'openProcedure',id:'recover'}),{id:'recover',revision:1,spec:examples[1],issues:[]})
    assert.deepEqual(await post({...body,revision:1,requestId:'second',action:'procedureReceipt'}),{id:'recover',revision:null})
  } finally {await db.end()}
})

test('A3C · 按编号核对实际变更，调序和等价复核意见无变化',()=>{
  const saved=examples[0], current=structuredClone(saved)
  current.nodes=Object.fromEntries(Object.entries(current.nodes).reverse())
  current.fields=Object.fromEntries(Object.entries(current.fields).reverse())
  current.text=Object.fromEntries(Object.entries(current.text).reverse())
  current.cases[1][1]={R:'pass'}
  assert.deepEqual(changes(saved,current),[])
  current.nodes.W=['t','test','left','lt',15,'O','I']
  current.nodes.N=['t','end','新增']
  delete current.nodes.A
  current.text.t+='补充'
  const diff=changes(saved,current)
  assert.deepEqual(diff.map(r=>r.label),['段落 t','步骤 W · 条件','步骤 W · 成立去向','步骤 W · 不成立去向',
    '步骤 A','步骤 A · 结束结果','步骤 N','步骤 N · 结束结果'])
  assert.equal(diff[1].before,'left 小于或等于 30')
  assert.equal(diff[1].after,'left 小于 15')
  assert.equal(diff[4].after,undefined)
  assert.equal(diff[6].before,undefined)
})

test('A3C · 复用当前输入、空值和逐步意见，不借用保存稿的默认值或意见',()=>{
  const saved=structuredClone(examples[0]), current=structuredClone(saved)
  saved.input.due='2027-01-01'
  saved.cases[1][1]='return'
  current.nodes.W[4]=15
  const pair=compareTrial(saved,current,1)
  assert.deepEqual(pair.before.path,['D','P','W','I','R','A'])
  assert.equal(pair.after.stop,'窗口外')
  assert.equal(compareTrial(saved,current,6).before.stop,'D 待补充 到期日')
  delete current.input.due
  assert.equal(compareTrial(saved,current,0).before.stop,'D 待补充 到期日')
  current.nodes.D=['t','end','完成']
  current.nodes={D:current.nodes.D}
  current.cases=[[{},null,'']]
  current.fields.due=['分钟','minutes','input']
  current.input.due=30
  const incompatible=compareTrial(saved,current,0)
  assert.deepEqual(incompatible.missing,['到期日'])
  assert.equal(incompatible.before.stop,'D 待补充 到期日')
  assert.equal(incompatible.after.stop,'完成')
  current.input.due=1441
  assert.throws(()=>compareTrial(saved,current,0))
})

test('A3G · 出口全覆盖仍识别交换复核去向，缺值和待复核按原路径核对',()=>{
  for(const [i,s] of structuredClone(examples).entries()) {
    assert.ok(coverage(s).runs.every(r=>r.check.status==='一致'))
    const review=s.nodes.R
    assert.equal(review[1],'review')
    ;[review[3],review[4]]=[review[4],review[3]]
    const {runs,targets}=coverage(s)
    assert.equal(targets.length,i===0?13:7)
    assert.ok(targets.every(t=>t.hits.length))
    assert.deepEqual(runs.filter(r=>r.check.status==='不同').map(r=>r.index+1),[2,3])
    for(const {index,check} of runs) {
      const c=s.cases[index]
      assert.deepEqual(check,checkPath(c[2],trial(s,c).path))
      if(check.status==='不同') {
        assert.equal(check.at,'R')
        assert.equal(check.expected,c[2].at(-1))
        assert.notEqual(check.actual,check.expected)
      }
    }
    s.cases.push([{},null,''])
    const copy=decodeSpec(encodeSpec(s))
    assert.equal(coverage(copy).runs.at(-1)?.check.status,'未设预期')
  }
  assert.equal(checkPath('   ',['M']).status,'未设预期')
  assert.deepEqual(checkPath('M ?actual',['M','?actual','?expected']),
    {status:'不同',position:3,expected:undefined,actual:'?expected',at:'M'})
  assert.deepEqual(checkPath('M Z R A',['M','Z','R']),
    {status:'不同',position:4,expected:'A',actual:undefined,at:'R'})
  assert.deepEqual(checkPath('old Z',['M','Z']),
    {status:'不同',position:1,expected:'old',actual:'M',at:undefined})
})

test('A3G HTTP · 保存重开保留未设与不同，逐例修订后重验，试走不写回',async t=>{
  const {admin}=await setup(t)
  const spec=structuredClone(examples[1])
  spec.cases.push([{actual:null},null,''])
  spec.cases[1][2]='M Z R A'
  const id='expectations'
  const save=(revision:number)=>admin({action:'saveProcedure',id,revision,requestId:'save'+revision,spec:encodeSpec(spec)})
  const read=()=>admin({action:'openProcedure',id})
  await save(0)
  const before=await read()
  const runs=coverage(before.spec).runs
  for(const sample of [1,5]) {
    const result=await admin({action:'trialProcedure',id,revision:1,sample})
    assert.deepEqual(checkPath(spec.cases[sample][2],result.path),runs[sample].check)
  }
  assert.equal(runs[1].check.status,'不同')
  assert.equal(runs[5].check.status,'未设预期')
  assert.deepEqual(await read(),before)
  spec.cases[5][2]='M ?actual'
  await save(1)
  const after=await read()
  assert.deepEqual(after.spec.cases,spec.cases)
  assert.deepEqual(coverage(after.spec).runs.map(r=>r.check.status),['一致','不同','一致','一致','一致','一致'])
})

test('A3D · 逐例与单次试走一致，缺值和等待复核保留此前命中的出口',()=>{
  for(const s of examples) {
    const {runs,targets}=coverage(s)
    assert.ok(targets.every(t=>t.hits.length))
    assert.equal(runs.length,s.cases.length)
    runs.forEach(({index,path,stop})=>{
      const expected=trial(s,s.cases[index])
      assert.deepEqual(path,expected.path)
      assert.equal(stop,expected.stop)
    })
  }
  const s=structuredClone(examples[0])
  s.cases=[s.cases[0],s.cases[6],s.cases[7]]
  const {runs,targets}=coverage(s)
  assert.deepEqual(runs.map(r=>[r.id,r.state]),[['R','待复核'],['D','缺输入'],['I','缺输入']])
  assert.deepEqual(targets.filter(t=>t.hits.length).map(t=>[t.id,t.hits]),[['P',[1,3]],['W',[1,3]],['I',[1]]])
})

test('A3I · 路径相同仍按试走顺序保留实际出口，等待和缺输入不推断',()=>{
  const s=structuredClone(examples[1])
  assert.ok(coverage(s).runs.every(r=>!r.sharedExits.length))
  s.nodes.Z[5]='R'
  s.nodes.R[4]='A'
  delete s.nodes.E
  delete s.nodes.B
  s.cases=[[{actual:480},'return','M Z R A'],[{},'pass','M Z R A'],[{},null,'M Z R'],[{actual:null},null,'M ?actual']]
  const {runs,targets}=coverage(s)
  assert.ok(runs.every(r=>r.check.status==='一致'))
  assert.deepEqual(targets.map(t=>t.hits),[[1],[2,3],[2],[1],[1,2]])
  assert.deepEqual(runs.map(r=>r.sharedExits),[
    [{id:'Z',label:'成立 → R'},{id:'R',label:'退回 → A'}],
    [{id:'Z',label:'不成立 → R'},{id:'R',label:'通过 → A'}],
    [{id:'Z',label:'不成立 → R'}],
    []
  ])
})

test('A3D · 同一去向按实际判断和独立意见区分，不按预期路径计数',()=>{
  const s=structuredClone(examples[1])
  s.nodes.Z=['t','test','delta','eq',0,'R','R']
  s.nodes.R=['t','review',['复核'],'A','A']
  delete s.nodes.E
  delete s.nodes.B
  s.cases=[[{actual:480},{R:'return'},'M Z E']]
  assert.deepEqual(coverage(s).targets.map(t=>t.hits),[[1],[],[],[1],[1]])
  s.cases.push([{}, {R:'pass'},''])
  assert.deepEqual(coverage(s).targets.map(t=>t.hits),[[1],[2],[2],[1],[1,2]])
  s.cases=[]
  assert.throws(()=>coverage(s),/添加合成用例/)
  s.cases=[[{},null,'']]
  s.start=''
  assert.throws(()=>coverage(s),/修正/)
})

import {procedureImpact, type ImpactSnapshot} from '../workflows/procedure.ts'

function impactFixture():ImpactSnapshot {
  const scope={tenant:'north',procedure:'renewal'}
  const row={...scope,revision:1,grant:'private-grant',version:1}
  const spec=structuredClone(examples[0])
  const references=spec.basis.map(key=>({key,employee:'private-employee',scope:'scope',
    document:'private-document',version:2,paragraph:'a',fact:'confirmed',chain:'chain-v2'}))
  return {...scope,actor:'private-maintainer',grant:'authority',revision:4,complete:true,
    action:{kind:'publish'},current:1,open:true,history:[{version:1,spec:structuredClone(spec),references:structuredClone(references)}],
    draft:{revision:3,spec,references},items:[{...row,id:'private-item',state:'review'}],
    bindings:{status:'complete',plans:[
      {...row,id:'private-P1',state:'enabled',wantsEnabled:true},
      {...row,id:'private-P2',state:'paused',wantsEnabled:false},
      {...row,id:'private-P3',state:'enabled',wantsEnabled:true,version:null}],
      runs:[{...row,id:'private-run',state:'running'}]},
    evidence:references.map(ref=>({...scope,...ref,grant:'knowledge',status:'valid'}))}
}

test('A3E 冻结快照只返回汇总，P1 将暂停、P2 继续暂停、P3 未绑定不计入',()=>{
  const s=impactFixture()
  function freeze(x:unknown) {
    if (x && typeof x==='object') { Object.freeze(x); Object.values(x).forEach(freeze) }
  }
  freeze(s)
  assert.deepEqual(procedureImpact(s),{status:'ready',action:'publish',current:1,target:2,
    draft:'publish',open:true,retainItems:1,stopDeliveries:1,bindings:2,pause:1,remainPaused:1,
    groups:[{version:1,enabled:1,paused:1,pending:0,running:1}],
    planPolicy:'review-rebind-then-enable'})
})

test('A3E 对象乱序不变，等量替换、状态、资格、依据、正文与并发修订变化须重看',()=>{
  const s=impactFixture()
  if (s.bindings.status!=='complete') assert.fail()
  s.bindings.plans.reverse()
  s.evidence.reverse()
  s.draft!.spec.nodes=Object.fromEntries(Object.entries(s.draft!.spec.nodes).reverse())
  assert.deepEqual(procedureImpact(s,impactFixture()),procedureImpact(impactFixture()))
  s.bindings.plans[0].id='unrelated-consultation'
  assert.equal(procedureImpact(s,impactFixture()).status,'ready')
  for (const change of [
    (x:ImpactSnapshot)=>{x.items[0].id='another'},
    (x:ImpactSnapshot)=>{x.items[0].grant='another'},
    (x:ImpactSnapshot)=>{x.revision++},
    (x:ImpactSnapshot)=>{x.grant='regranted'},
    (x:ImpactSnapshot)=>{x.actor='other'},
    (x:ImpactSnapshot)=>{x.draft!.spec.title='另一稿'},
    (x:ImpactSnapshot)=>{x.evidence[0].grant='new'},
    (x:ImpactSnapshot)=>{if(x.bindings.status==='complete') x.bindings.plans[1].id='private-P4'},
    (x:ImpactSnapshot)=>{if(x.bindings.status==='complete') x.bindings.runs[0].revision++},
    (x:ImpactSnapshot)=>{x.history.push({version:2,spec:examples[1],references:[]}); x.current=2
      if(x.bindings.status==='complete') x.bindings.plans[0].state='pending'}
  ]) {
    const x=impactFixture()
    change(x)
    assert.deepEqual(procedureImpact(x,s),{status:'changed'})
  }
})

test('A3E 回退发新版须先保留草稿，暂停不发版不启用，旧版在办和待核对计划保留',()=>{
  const s=impactFixture()
  s.history.unshift({version:2,spec:examples[1],references:[]})
  s.current=2
  if (s.bindings.status!=='complete') assert.fail()
  s.bindings.plans[0].state='pending'
  s.action={kind:'rollback',version:1,keepDraft:false}
  assert.deepEqual(procedureImpact(s),{status:'keep-draft-or-cancel'})
  s.action.keepDraft=true
  const result=procedureImpact(s)
  if(result.status!=='ready') assert.fail()
  assert.equal(result.target,3)
  assert.equal(result.draft,'keep-copy')
  assert.equal(result.pause,0)
  assert.equal(result.groups[0].pending,1)
  s.history[1].spec.start='broken'
  assert.deepEqual(procedureImpact(s),{status:'invalid-target'})
  s.action={kind:'pause'}
  s.evidence=[]
  const paused=procedureImpact(s)
  if(paused.status!=='ready') assert.fail()
  assert.equal(paused.target,2)
  assert.equal(paused.open,false)
  assert.equal(paused.draft,'unchanged')
  assert.equal(paused.planPolicy,'blocked')
})

test('A3E 缺可信快照、越界、重复、失效依据和绑定未接入均不得报零',()=>{
  for(const status of ['unsupported','unavailable'] as const)
    assert.deepEqual(procedureImpact({...impactFixture(),bindings:{status}}),{status})
  for(const change of [
    (s:ImpactSnapshot)=>{s.complete=false},
    (s:ImpactSnapshot)=>{s.open=false},
    (s:ImpactSnapshot)=>{s.items[0].tenant='south'},
    (s:ImpactSnapshot)=>{s.items.push(s.items[0])},
    (s:ImpactSnapshot)=>{s.current=7},
    (s:ImpactSnapshot)=>{s.items[0].version=3},
    (s:ImpactSnapshot)=>{if(s.bindings.status==='complete') s.bindings.plans[0].procedure='other'}
  ]) {
    const s=impactFixture()
    change(s)
    assert.deepEqual(procedureImpact(s),{status:'unavailable'})
  }
  for(const change of [
    (s:ImpactSnapshot)=>{s.evidence.pop()},
    (s:ImpactSnapshot)=>{s.evidence[0].status='withdrawn'},
    (s:ImpactSnapshot)=>{s.evidence[0].chain=''},
    (s:ImpactSnapshot)=>{s.evidence[0].scope='other'},
    (s:ImpactSnapshot)=>{s.evidence[0].version++},
    (s:ImpactSnapshot)=>{s.draft!.references=[]},
    (s:ImpactSnapshot)=>{s.evidence[0].tenant='south'}
  ]) {
    const s=impactFixture()
    change(s)
    assert.deepEqual(procedureImpact(s),{status:'check-evidence'})
  }
})

test('A3E 首发仅在可信空集合时显示零，暂停后再发布仍分别核对旧版绑定和在途',()=>{
  const s=impactFixture()
  const initial=procedureImpact({...s,current:null,history:[],open:false,items:[],
    bindings:{status:'complete',plans:[],runs:[]}})
  if(initial.status!=='ready') assert.fail()
  assert.equal(initial.target,1)
  assert.equal(initial.bindings,0)
  s.open=false
  s.current=4
  s.history.push({...s.history[0],version:4})
  if(s.bindings.status!=='complete') assert.fail()
  s.bindings.plans[0].state='pending'
  s.bindings.plans[1].version=4
  const result=procedureImpact(s)
  if(result.status!=='ready') assert.fail()
  assert.equal(result.target,5)
  assert.deepEqual(result.groups,[
    {version:1,enabled:0,paused:0,pending:1,running:1},
    {version:4,enabled:0,paused:1,pending:0,running:0}])
  const previous=structuredClone(s)
  s.bindings.plans[0].wantsEnabled=false
  assert.deepEqual(procedureImpact(s,previous),{status:'changed'})
  s.bindings.plans[0].wantsEnabled=true
  s.history.reverse()
  s.draft!.references.reverse()
  assert.deepEqual(procedureImpact(s,previous),result)
})

test('双清单修订 · 两侧逐项保留重复次数，换序与同人多项互不干扰',()=>{
  const a='B|1|甲|一|二', b='B|2|甲|一|三', c='B|1|甲|一|四'
  const {items,before,after}=compareChange([' B ',[a,b,c].join('\n'),a],['B',[c,a,b].join('\n'),b])
  assert.deepEqual(items.map(x=>x.changes),[['线下移除'],['线下新增']])
  assert.deepEqual(items[0].remaining,['线上重复','同项异方案'])
  assert.deepEqual(items[0].added,['线下缺项'])
  assert.deepEqual(items[1].resolved,['线下缺项'])
  assert.equal(before.items.get('1')?.rows[1].position,'线上第3行')
  assert.equal(after.items.get('1')?.rows[1].position,'线上第2行')
  const changed=compareChange(['B',a+'\n'+a,a],['B',a,c])
  assert.deepEqual(changed.items[0].changes,['线上移除 1 行','线下改方案'])
  assert.deepEqual(changed.items[0].resolved,['线上重复'])
  assert.deepEqual(changed.items[0].added,['同项异方案'])
  assert.deepEqual(compareChange(['B',a,b],['B',a.replaceAll('|','\t'),b]).items[0].changes,[])
})

test('双清单修订 · 换批与整项移除不消除问题，两版无映射行独立保留',()=>{
  const first='B|1|甲|一|二', next='C|1|甲|一|二'
  const diff=compareChange(['B',first,'B||甲|一|二'],['C',next,next+'\n'+first])
  assert.deepEqual(diff.items.map(x=>[x.batch,x.id,x.kind,x.resolved]),[['B','1','移除',[]],['C','1','新增',[]]])
  assert.match(diff.before.exceptions[0],/线下第1行.*无映射.*B\|\|甲/)
  assert.match(diff.after.exceptions[0],/线下第2行.*批次不符.*B\|1/)
  assert.deepEqual(compareChange(['B',first,'无映射'],['B','无映射','无映射']).items[0].resolved,[])
  assert.throws(()=>compareChange(['B',first,first],['B','',first]),/线上/)
})

const changeRows = (online:string,offline:string,batch='B')=>'@change/v1\n'+JSON.stringify([batch,online,offline])
test('组织调整 · 逐项一致仍须按人核对跨号安排，不重复展开行对',()=>{
  const draft=(online:string,offline=online)=>prepare('change',{title:'组织核对',steps:'核对批次'},1,
    {...base,rows:changeRows(online,offline,' 同批 ')},now).draft
  const sample='同批|A|员工甲|原部|一部\n同批|B|员工甲|原部|二部'
  const result=draft(sample)
  assert.match(result,/一致 2 项，待核对 0 项\n跨项人工核对 1 人.*\n人员代号│ 员工甲　同原组织不同去向\n/)
  assert.match(result,/项号│ A　线上第1行、线下第1行\n项号│ B　线上第2行、线下第2行/)
  const combined=draft(sample+'\n同批|C| 员工甲 |原部|一部\n同批|D|员工甲|一部|三部\n同批|X|乙|原部|一部',
    '同批\tY\t乙\t原部\t一部\n同批|Y|乙|原部|一部')
  assert.match(combined,/跨项人工核对 2 人.*\n人员代号│ 员工甲　相同调动方案跨号、同原组织不同去向、其他多项/)
  assert.match(combined,/人员代号│ 乙　相同调动方案跨号\n项号│ X　线上第5行\n项号│ Y　线下第1行、线下第2行/)
  assert.doesNotMatch(draft('同批|A|甲|一|二\n同批|A|甲|一|三\n同批|B|甲|一|\n同批|C|甲|一|二|多列',
    '异批|D|甲|一|二\n同批|E|甲乙|一|二\n同批||甲|一|二'),/跨项人工核对/)
  const many=draft(Array.from({length:50},(_,i)=>'同批|'+i+'|甲|一|二').join('\n'))
  assert.equal(many.split('原行异常')[0].match(/项号│ /g)?.length,50)
})

test('组织调整 · 同人多项、同数异项、异批、空列、重复、冲突均可定位',()=>{
  const run=(rows:string)=>prepare('change',{title:'组织核对',steps:'核对批次'},1,{...base,rows},now)
  const online=['批次\t稳定项号\t人员代号\t原组织\t新组织','B\t1\t甲\t一\t二','B|2|甲|二|三','B|3|乙|一|二',
    'B|4|丙|一|二','B|4|丙|一|二','B|5|丁|一|二','B\t\t戊\t一\t二','B|6|己|一|']
  const offline=['B|2|甲|二|三','B|1|甲|一|二','B|7|乙|一|二','B|4|丙|一|二','B|5|丁|一|三','C|3|乙|一|二','B|6|己|一|二']
  const rows=changeRows(online.join('\n'),offline.join('\n'))
  const {draft,form}=run(rows)
  const example=run(changeRows('B|1|甲|一|二','C|1|甲|一|二'))
  assert.equal(example.draft,[
    '组织调整 · 内部草稿','流程版本 v1','整理日期　2026-12-12（北京时间）','流程名称　│ 组织核对',
    '事项代号　│ 示例-012','业务日期　2026-12-30','双清单内部预审 · 未核验批准状态，不代表已批准或已回写。',
    '目标批次│ B','批次内去重 1 项，一致 0 项，待核对 1 项',
    '原行异常 1 行（异批及无映射不计入本批项数）。请按行号核对原表，必要时退回。',
    '线下第1行　批次不符','线下缺项　线上第1行　项号│ 1','原始依据 · 批次 / 稳定项号 / 人员代号 / 原组织 / 新组织',
    '线上第1行│ B|1|甲|一|二','线下第1行│ C|1|甲|一|二','','材料与版本　│ 材料 v1','提交人提供的事实',
    '│ 已核对','人工复核清单','│ 核对批次','仅供内部复核，未向外发送，未写入业务系统。'
  ].join('\n'))
  assert.equal(form.rows,rows)
  assert.match(draft,/去重 7 项，一致 2 项，待核对 5 项/)
  for(const line of ['线上重复　线上第5行、线上第6行','同项异方案　线上第7行','线上第8行　缺少稳定项号，无映射',
    '线上第9行　缺少新组织','线下第6行　批次不符','线下缺项　线上第4行','线上缺项　线下第3行','未核验批准状态'])
    assert.ok(draft.includes(line),line)
  for(const [i,line] of offline.entries()) assert.ok(draft.includes('线下第'+(i+1)+'行│ '+line))
  assert.match(run(changeRows(online[1],offline[0])).draft,/去重 2 项，一致 0 项/)
  assert.equal(run('@change/v1|一|二').form.rows,'@change/v1|一|二')
  for(const bad of ['@change/v1\nbad','@change/v2\n[]','@change/v1\n["B",1,"x"]',changeRows('','x'),
    changeRows('x','y','B\nB'),changeRows('x','\u0000'),changeRows('\ud800','y'),changeRows('x','\u202e'),
    changeRows('x'.repeat(101),'y'),changeRows('x\n'.repeat(100),'y'),changeRows('x','y'.repeat(8192))])
    assert.throws(()=>run(bad))
})

test('组织调整 · 预览断线查账、换版退回重提、权限与下载保持原始依据',async t=>{
  const {admin,author,reviewer,south,submit}=await setup(t)
  const settings={action:'save',key:'change',revision:0,title:'调整核对',steps:'批次与项号'}
  await admin(settings)
  await admin({...publish,key:'change'})
  const online='B\t1\t甲\t一\t二\n'
  const original={...base,rows:changeRows(online,'B|2|甲|一|二')}
  const request={key:'change',version:1,input:original,grantId:submit.grantId}
  const preview=await author({...request,action:'preview'})
  assert.match(preview.draft,/人员代号│ 甲　相同调动方案跨号/)
  const send={...request,action:'submit',requestId:'change',previewDigest:preview.digest}
  const corrected={...base,rows:changeRows(online+'B|2|甲|一|三','B|1|甲|一|二\nB|2|甲|一|三')}
  await author({...send,input:corrected},409)
  const {id}=await author(send)
  assert.deepEqual(await author({action:'receipt',requestId:'change'}),{id})
  assert.deepEqual(await author(send),{id})
  await south(undefined,404,'/'+id)
  assert.equal((await reviewer(undefined,200,'/'+id)).draft,preview.draft)
  await reviewer({action:'claim',id})
  await reviewer({action:'reject',id,opinion:'请核对项号'})
  assert.deepEqual((await author(undefined,200,'/'+id)).form,original)
  await admin({...settings,revision:2,steps:'重新核对'})
  await admin({...publish,key:'change',revision:3,expectedInProgress:0})
  const revise={action:'revise',id,requestId:'correct',grantId:submit.grantId,version:1,confirm:true,input:corrected}
  await author(revise,409)
  const next=await author({...revise,version:2})
  const detail=await author(undefined,200,'/'+next.id)
  assert.match(detail.draft,/流程版本 v2.*一致 2 项.*同原组织不同去向.*线上第1行│ B\t1\t甲\t一\t二.*线下第1行│ B\|1\|甲\|一\|二.*重新核对/s)
  assert.equal((await author(undefined,200,'/'+id)).draft,preview.draft)
  assert.deepEqual(detail.comparison.changes,[{field:'rows',before:original.rows,after:corrected.rows}])
  await reviewer({action:'claim',...next})
  await reviewer({action:'approve',...next,checks:[0],opinion:'仅核对材料'})
  await reviewer({action:'download',...next},403)
  assert.ok((await author({action:'download',...next})).text.startsWith(detail.draft))
  await admin({action:'revoke',userId:'lin',grantId:submit.grantId})
  await reviewer(undefined,404,'/'+next.id)
  await author({...request,action:'preview',version:2},403)
})

import {Workflows, type SyntheticImpact} from '../workflows/index.ts'

const previewRequest={action:'procedureImpact',id:'renewal',revision:1,kind:'publish'}
const savePreview={action:'saveProcedure',id:'renewal',revision:0,requestId:'preview-save',spec:encodeSpec(examples[0])}

async function impactSetup(t:TestContext) {
  const url=freshUrl()
  const clients=await setup(t,url)
  const db=new PostgresState(url)
  t.after(()=>db.close())
  const state={time:now,modify:(_s:ImpactSnapshot)=>{}}
  const source:SyntheticImpact={synthetic:true,read(tenant,actor,id,revision,saved,action){
    const s=impactFixture()
    s.actor=actor
    s.draft!.revision=revision
    s.draft!.spec=saved
    s.action=action
    s.history.push({...s.history[0],version:2})
    state.modify(s)
    return s
  }}
  const restart=()=>Object.assign(clients.directory,{workflows:new Workflows(db,()=>state.time,source)})
  await clients.admin(savePreview)
  assert.equal((await clients.admin()).impactPreview,undefined)
  await clients.admin(previewRequest,404)
  restart()
  return {...clients,state,restart,url}
}

test('A3F HTTP · 默认关闭，原人原稿只读，拒绝客户端依据与越权，回退保留稿，暂停不发布',async t=>{
  const {admin,author,client}=await impactSetup(t)
  assert.equal((await admin()).impactPreview,true)
  assert.equal((await author()).impactPreview,undefined)
  await author(previewRequest,403)
  const other=await client('owner','south')
  await other(previewRequest,404)
  for(const extra of [{actor:'owner'},{bindings:[]},{spec:{}},{keepDraft:false},{version:2},{kind:'rollback'},
    {kind:'delete'},{kind:'rollback',version:0},{reviewId:''}]) await admin({...previewRequest,...extra},400)
  await admin({...previewRequest,revision:2},409)
  const before=await admin({action:'openProcedure',id:'renewal'})
  const first=await admin(previewRequest)
  assert.equal(first.bindings,2)
  assert.equal(first.target,3)
  assert.deepEqual(first.versions,[2])
  assert.doesNotMatch(JSON.stringify(first),/private|authority|owner|chain|knowledge|digest|spec|references/)
  const rollback=await admin({...previewRequest,kind:'rollback',version:2})
  assert.equal(rollback.draft,'keep-copy')
  assert.equal(rollback.target,3)
  const pause=await admin({...previewRequest,kind:'pause'})
  assert.equal(pause.open,false)
  assert.equal(pause.target,1)
  assert.deepEqual(await admin({action:'openProcedure',id:'renewal'}),before)
})

test('A3F HTTP · 双标签独立，等量替换、动作错配、换人、过期与重开都要重新预览',async t=>{
  const {admin,client,state,restart}=await impactSetup(t)
  const read=async()=>({...previewRequest,reviewId:(await admin(previewRequest)).reviewId})
  const a=await read(),b=await read()
  assert.notEqual(a.reviewId,b.reviewId)
  assert.equal((await admin(a)).status,'ready')
  assert.equal((await admin(b)).status,'ready')
  assert.deepEqual(await admin({...b,kind:'pause'}),{status:'changed'})
  const second=await client('second','north',true)
  assert.deepEqual(await second(b),{status:'changed'})
  state.modify=s=>{if(s.bindings.status==='complete')s.bindings.plans[1].id='private-P4'}
  assert.deepEqual(await admin(a),{status:'changed'})
  assert.deepEqual(await admin(b),{status:'changed'})
  const c=await read()
  state.time+=120000
  assert.deepEqual(await admin(c),{status:'changed'})
  const d=await read()
  restart()
  assert.deepEqual(await admin(d),{status:'changed'})
  await admin({...savePreview,revision:1,requestId:'newer'})
  await admin(d,409)
})

test('A3F HTTP · 断查、缺证、缺绑定、伪造保存稿均不返回计数或历史，交付前撤权清屏',async t=>{
  const {admin,state,url}=await impactSetup(t)
  for(const modify of [
    (s:ImpactSnapshot)=>{s.draft!.spec.title='覆盖入参'},
    (s:ImpactSnapshot)=>{s.draft!.revision++},
    (s:ImpactSnapshot)=>{s.action.kind='pause'},
    (s:ImpactSnapshot)=>{s.tenant='south'},
    (s:ImpactSnapshot)=>{s.actor='second'},
    (s:ImpactSnapshot)=>{s.procedure='other'},
    (s:ImpactSnapshot)=>{s.complete=false},
    ()=>{throw Error('private-error')}
  ]) {
    state.modify=modify
    assert.deepEqual(await admin(previewRequest),{status:'unavailable'})
  }
  state.modify=s=>{s.evidence=[]}
  assert.deepEqual(await admin(previewRequest),{status:'check-evidence'})
  state.modify=s=>{s.bindings={status:'unsupported'}}
  assert.deepEqual(await admin(previewRequest),{status:'unsupported'})
  const db=new PostgresState(url)
  try {
    state.modify=()=>new Workflows(db).setAdmin(owner,false)
    await admin(previewRequest,[401,403])
  } finally {db.close()}
})

test('A3J · 续签同时补两个日期、异常选否后独立复核，回到前步不继承后续值',()=>{
  const s=structuredClone(examples[0])
  s.cases=[[{due:null,asOf:null,issue:null},'pass','D ?due ?asOf']]
  const before=structuredClone(s)
  const dates=guidedTrial(s,0)
  assert.equal(dates.kind,'missing')
  assert.deepEqual(dates.keys,['due','asOf'])
  const values={due:'2026-12-31',asOf:'2026-12-01'}
  assert.throws(()=>dates.fill({due:values.due}))
  assert.throws(()=>dates.fill({...values,issue:false}))
  assert.throws(()=>dates.fill({...values,due:'2026-02-29'}))
  const issue=dates.fill(values)
  assert.equal(issue.kind,'missing')
  assert.deepEqual(issue.keys,['issue'])
  assert.throws(()=>issue.fill({issue:'false'}))
  const review=issue.fill({issue:false})
  assert.equal(review.kind,'review')
  assert.deepEqual(review.path,['D','P','W','I','R'])
  assert.equal(review.decide('pass').stop,'预检材料已复核')
  assert.equal(review.decide('return').stop,'退回补正')
  assert.equal(issue.fill({issue:true}).stop,'人工核实异常')
  assert.equal(dates.fill({...values,due:'2027-01-01'}).stop,'窗口外')
  assert.equal(dates.fill(values).kind,'missing')
  assert.deepEqual(s,before)
})

test('A3J · 考勤分钟边界、重复缺项和多级汇合，预置意见只供原试走',()=>{
  const s=structuredClone(examples[1])
  s.nodes.R=['t','review',['初核'],'S','B']
  s.nodes.S=['t','review',['再核'],'A','A']
  s.cases=[[{actual:null},{R:'pass',S:'return'},'M ?actual'],[{},{R:'pass',S:'return'},'M Z R S A']]
  const before=coverage(s)
  assert.equal(trial(s,s.cases[1]).stop,'差额已核对')
  assert.equal(guidedTrial(s,1).id,'R')
  const first=guidedTrial(s,0)
  assert.equal(first.kind,'missing')
  for(const actual of [-1,1.5,1441,NaN,'0']) assert.throws(()=>first.fill({actual}))
  assert.equal(first.fill({actual:480}).stop,'当日无差额')
  assert.equal(first.fill({actual:1440}).kind,'review')
  const r=first.fill({actual:0})
  assert.equal(r.kind,'review')
  const next=r.decide('pass')
  assert.equal(next.kind,'review')
  assert.equal(next.id,'S')
  assert.deepEqual(next.decide('pass').path,next.decide('return').path)
  assert.match(next.decide('return').steps.at(-1)!.detail,/退回/)
  assert.deepEqual(r.decide('return').path,['M','Z','R','B'])
  assert.equal(r.decide('pass').kind,'review')
  assert.deepEqual(coverage(s),before)
  s.nodes.M=['t','sub','actual','actual','delta','Z']
  const same=guidedTrial(s,0)
  assert.equal(same.kind,'missing')
  assert.deepEqual(same.keys,['actual'])
  assert.equal(same.fill({actual:0}).id,'E')
})
