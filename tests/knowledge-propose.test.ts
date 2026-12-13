import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {mkdtemp,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {describe,test,type TestContext} from 'node:test'
import type {Answer,AnswerInput} from '../contracts.ts'
import {runtimeFor} from '../gateway/index.ts'
import {createApp} from '../http.ts'
import {domainIntent,domainRelations} from '../knowledge/domains.ts'
import {matchGraph,type Fact} from '../knowledge/ontology.ts'
import {parseProposals} from '../knowledge/propose.ts'
import {localActor} from '../local.ts'
import {PgWorkspace} from './publication-fixture.ts'
import {testUrl} from './pg-env.ts'
import {freshUrl} from './fresh.ts'

const fact = {subject:'异地参会',relation:'governedBy',object:'差旅办法',quote:'异地参会（简称外出开会）依据差旅办法执行。',aliases:['外出开会']}
const content = fact.quote + '差旅办法要求材料包括会议邀请函。'
const profile = {name:'专属顾问',instructions:'私密指令',modelId:'policy'}
const result = {text:JSON.stringify({citation:'[1]',facts:[fact]})}
const request = (mode='dsh') => ({requestId:randomUUID(),confirmed:true,mode})
const active = () => true

test('候选事实 / 严格校验整批模型结果，拒绝额外字段、虚构原句及无原文别名',() => {
  assert.deepEqual(parseProposals(result.text,content),[fact])
  assert.deepEqual(parseProposals('{"facts":[]}',content),[])
  const invalid = {status:502,code:'INVALID_PROPOSALS'}
  for (const item of [{relation:'toString'},{relation:'applies'},{object:'其他办法'},{quote:'异地参会依据差旅办法。'},
    {aliases:['其他别名']},{scope:'异地参会'},{part:1},{id:'x'},{subjectId:'move'},{objectId:'rule'},{policy:{}},
    {instructions:'其他指令'},{confirmed:true}]) {
    assert.throws(()=>parseProposals(JSON.stringify({facts:[{...fact,...item}]}),content),invalid)
  }
  for (const text of ['',result.text+' [1]','{"facts":[],"action":"publish"}','{"facts":[],"citation":"[2]"}',
    JSON.stringify({facts:[fact,fact]}), JSON.stringify({facts:[fact,{...fact,subject:'泄露'}]})]) {
    assert.throws(()=>parseProposals(text,content),invalid)
  }
})

test('候选事实 / HTTP 按段取原文，离线演示不发送模型请求，不接受客户端正文、路由或授权主体',async t=>{
  let calls=0
  const db = new PgWorkspace(freshUrl(),async()=>{calls++;return result})
  const {id}=await db.createEmployee(localActor,profile)
  const parts=await db.importKnowledge(localActor,id,'演示',['其他章节依据其他制度执行。',content+'差旅办法不适用于访客。'])
  const server=createApp(db,'offline').listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(async()=>{server.closeAllConnections();server.close();await db.close()})
  const address=server.address()
  assert.ok(address && typeof address==='object')
  const origin='http://127.0.0.1:'+address.port
  const session=await fetch(origin+'/api/session')
  const {csrf}=await session.json()
  const headers={origin,cookie:session.headers.get('set-cookie')!.split(';')[0],'content-type':'application/json','x-csrf-token':csrf}
  const path=origin+'/api/employees/'+id+'/knowledge/'+parts[1].id+'/proposals'
  const post=(input:object,token=csrf)=>fetch(path,{method:'POST',headers:{...headers,'x-csrf-token':token},body:JSON.stringify(input)})
  const valid=request('offline')
  assert.equal((await post(valid,'wrong')).status,403)
  for (const fields of [{confirmed:false},{confirmed:1},{mode:'dsh'},{content},{modelId:'policy'},{userId:'owner'},
    {requestId:''},{employeeId:id},{sourceId:parts[0].id}]) assert.equal((await post({...valid,...fields})).status,400)
  const response=await post(valid)
  assert.equal(response.status,200)
  assert.deepEqual(await response.json(),{facts:[fact,{
    subject:'差旅办法',relation:'requires',object:'会议邀请函',quote:'差旅办法要求材料包括会议邀请函。',aliases:[],
  }]})
  assert.equal(calls,0)
  assert.deepEqual(await db.knowledge(localActor,id),parts)
  assert.deepEqual(await db.conversations(localActor),[])
})

test('候选事实 / 离线规则识别流程、角色、例外等关系，过滤疑问和假设，每段最多给出六条',async t=>{
  const db = new PgWorkspace(freshUrl(),async()=>assert.fail('离线提取不能调用模型'))
  t.after(()=>db.close())
  const {id}=await db.createEmployee(localActor,profile)
  const [source]=await db.importKnowledge(localActor,id,'示例',[
    '差旅办法适用于谁？如果差旅办法适用于访客。差旅办法适用于正式员工。差旅办法列明例外为驻场人员。' +
    '差旅办法办理流程为报账流程。报账流程包含步骤提交凭证。报账流程负责角色为财务岗。' +
    '报销办理流程由审批岗负责。差旅办法要求材料为行程单。',
  ])
  const {facts}=await db.proposeGraph(localActor,id,source.id,'offline',request('offline'),active,t.signal)
  assert.deepEqual(facts.map(f=>[f.subject,f.relation,f.object]),[
    ['差旅办法','appliesTo','正式员工'],['差旅办法','excepts','驻场人员'],['差旅办法','follows','报账流程'],
    ['报账流程','hasStep','提交凭证'],['报账流程','handledBy','财务岗'],['报销办理流程','handledBy','审批岗'],
  ])
})

describe('PostgreSQL / 候选事实', () => {
  async function fixture(t:TestContext,answer:Answer) {
    const db=new PgWorkspace(testUrl(),answer)
    t.after(()=>db.close())
    const owner={tenantId:randomUUID(),userId:'owner'}
    const member={...owner,userId:'reader'}
    const {id}=await db.createEmployee(owner,profile)
    await db.shareEmployee(owner,id,member)
    const parts=await db.importKnowledge(owner,id,'私密文件名',['其他段落',content])
    const input=request()
    function ask(user=owner,body=input,employee=id) {
      return db.proposeGraph(user,employee,parts[1].id,'dsh',body,active,t.signal)
    }
    return {db,owner,member,id,parts,ask,input}
  }
  for (const scenario of ['并发','重启','回执未知','在途']) test(scenario+'时同键只出站一次',async t=>{
    let calls=0
    const sent=Promise.withResolvers<void>()
    const release=Promise.withResolvers<void>()
    const answer:Answer=async (_,control)=>{
      await control!.beforeSend!()
      calls++
      sent.resolve()
      if (scenario==='在途' && calls===1) await release.promise
      if (scenario==='回执未知') throw Error('合成断流')
      return result
    }
    const {db,owner,id,parts,ask,input}=await fixture(t,answer)
    const used={status:409,code:'PROPOSAL_USED',message:/已受理.*人工核对费用/}
    if (scenario==='重启' || scenario==='回执未知') {
      if (scenario==='重启') {
        assert.deepEqual(await ask(),{facts:[fact]})
        await assert.rejects(ask(),{code:'PROPOSAL_USED'})
      } else await assert.rejects(ask(),{code:'ANSWER_FAILED',message:/人工核对费用/})
      await db.close()
    }
    const other=new PgWorkspace(testUrl(),answer)
    t.after(()=>other.close())
    const again=()=>other.proposeGraph(owner,id,parts[1].id,'dsh',input,active,t.signal)
    if (scenario==='并发') {
      const outcomes=await Promise.allSettled([ask(),again()])
      assert.equal(calls,1)
      assert.equal(outcomes.filter(x=>x.status==='fulfilled').length,1)
      const failure=outcomes.find(x=>x.status==='rejected')
      assert.ok(failure)
      assert.match(failure.reason.message,used.message)
      assert.equal(failure.reason.code,used.code)
    } else if (scenario==='在途') {
      const first=ask()
      try {
        await Promise.race([sent.promise,first])
        await assert.rejects(again(),used)
        assert.deepEqual(await other.knowledge(owner,id),parts)
      } finally { release.resolve(); await first }
    } else await assert.rejects(again(),used)
    assert.equal(calls,1)
    assert.deepEqual(await other.conversations(owner),[])
    assert.deepEqual(await other.knowledge(owner,id),parts)
  })
  test('同键按组织和负责人隔离，换段不能绕过占位',async t=>{
    let calls=0
    const answer:Answer=async()=>{ calls++; return result }
    const {owner,member,id,parts,ask,input}=await fixture(t,answer)
    await ask()
    const second=new PgWorkspace(testUrl(),answer)
    t.after(()=>second.close())
    await assert.rejects(second.proposeGraph(member,id,parts[1].id,'dsh',input,active,t.signal),{status:404})
    await assert.rejects(second.proposeGraph(owner,id,parts[0].id,'dsh',input,active,t.signal),{code:'PROPOSAL_USED'})
    for (const actor of [member,{...owner,tenantId:randomUUID()}]) {
      const employee=await second.createEmployee(actor,profile)
      const row=await second.addKnowledge(actor,employee.id,{title:'本人资料',content})
      assert.deepEqual(await second.proposeGraph(actor,employee.id,row.id,'dsh',input,active,t.signal),{facts:[fact]})
    }
    assert.equal(calls,3)
  })

  test('合成案例、考勤与续签的候选经确认后才可连边，按问题只查一至两段原文', { timeout: 15_000 }, async t =>{
    const calls: AnswerInput[]=[]
    const {db,owner,member,id}=await fixture(t,async input=>{
      calls.push(input)
      return {text:'请核对原文。'}
    })
    const examples=[
      ['governedBy','绩效异议复核依据反馈复核指引执行。'],
      ['caseExample','反馈复核指引列举的脱敏案例为沟通异议案例。'],
      ['disputeFocus','沟通异议案例的争议焦点是目标是否已同步。'],
      ['casePolicy','沟通异议案例（简称沟通复盘）的参考制度为反馈复核指引。'],
      ['verifyFact','反馈复核指引需核查的事实为目标沟通时间。'],
      ['retainEvidence','反馈复核指引应留存的证据包括反馈确认单。'],
      ['governedBy','漏卡复核（简称补卡复核）依据考勤指引执行。'],
      ['attendanceRecord','考勤指引需核对的考勤记录为原始打卡明细。'],
      ['governedBy','合同续签预检（简称续签预检）依据续签复核办法执行。'],
      ['contractTerm','续签复核办法需核对的合同期限为现合同起止日期。'],
    ]
    const parts=await db.importKnowledge(owner,id,'合成制度与脱敏案例',examples.map(([,line])=>line))
    const facts:(Fact & {part:number})[]=[]
    for (const [i,part] of parts.entries()) {
      const {facts:rows}=await db.proposeGraph(owner,id,part.id,'offline',request('offline'),active,t.signal)
      assert.deepEqual(rows.map(row=>row.relation),[examples[i][0]],part.content)
      assert.deepEqual(parseProposals(JSON.stringify({facts:rows}),part.content),rows)
      facts.push({...rows[0],part:i+1})
    }
    assert.equal(calls.length,0)
    assert.equal((await db.knowledge(owner,id)).some(s=>s.graph),false)
    const published=await db.publishGraph(owner,id,parts[0].id,{version:1,confirmed:true,facts})
    const queries:[string,number[]][]=[
      ['绩效异议复核有哪些脱敏案例可参考？',[0,1]],
      ['反馈复核指引涉及的争议焦点是什么？',[1,2]],
      ['沟通复盘参考哪项制度？',[3]],
      ['沟通复盘需要核查哪些事实？',[3,4]],
      ['沟通复盘应该保留哪些证据？',[3,5]],
      ['补卡复核需要核对哪些考勤记录？',[6,7]],
      ['续签预检要核对哪些合同期限？',[8,9]],
    ]
    for (const [text,expected] of queries) {
      const quotes=expected.map(i=>examples[i][1])
      assert.deepEqual(matchGraph(text,published).map(m=>m.fact.quote),quotes,text)
      const answer=await db.turn(member,{employeeId:id,text,requestId:randomUUID()})
      assert.deepEqual(calls.at(-1)?.sources.map(s=>s.content),quotes,text)
      assert.deepEqual(answer.messages[1].sources.map(s=>s.content),quotes,text)
    }
    assert.deepEqual(Object.keys(domainIntent).sort(),Object.keys(domainRelations).sort())
    for (const term of ['参考什么制度','参考什么政策','参考的制度']) {
      assert.deepEqual(matchGraph('沟通异议案例'+term,published).map(m=>m.fact.relation),['casePolicy'])
    }
    assert.deepEqual(matchGraph(queries[0][0],published.filter((_,i)=>i!==1)),[]) // 不反向推导案例
    assert.deepEqual(matchGraph('绩效异议复核的争议焦点是什么？',published),[]) // 不追溯第三跳
  })
  test('负责人只读选定段落，复用员工模型，隔离其他资料、指令和私聊，拒绝并发及重放', { timeout: 15_000 }, async t =>{
    const sent: AnswerInput[]=[]
    const started=Promise.withResolvers<void>()
    const finish=Promise.withResolvers<void>()
    let tenant: string|undefined
    const answer:Answer=async(input,control)=>{
      if (input.text==='私聊问题') return {text:'私聊正文'}
      await control!.beforeSend!()
      sent.push(input)
      tenant=control?.tenantId
      started.resolve()
      await finish.promise
      return result
    }
    answer.binding=(tenant,id)=>tenant+'/'+id
    const {db,owner,member,id,parts,ask}=await fixture(t,answer)
    await db.turn(owner,{employeeId:id,text:'私聊问题',requestId:'chat'})
    const sibling=await db.createEmployee(owner,profile)
    const chats=await db.conversations(owner)
    const version=await db.revision(owner)
    const missing={status:404,code:'NOT_FOUND'}
    await assert.rejects(ask(member),missing)
    await assert.rejects(ask({...owner,tenantId:randomUUID()}),missing)
    await assert.rejects(ask(owner,request(),sibling.id),missing)
    await assert.rejects(ask(owner,request('offline')),{status:400})
    assert.equal(sent.length,0)
    const pending=ask()
    await started.promise
    await assert.rejects(ask(),{status:409,code:'PROPOSAL_USED'})
    await assert.rejects(ask(owner,request()),{status:429,code:'PROPOSAL_LIMIT'})
    finish.resolve()
    assert.deepEqual(await pending,{facts:[fact]})
    await assert.rejects(ask(),{status:409,code:'PROPOSAL_USED'})
    await assert.rejects(ask(owner,request()),{status:429,code:'PROPOSAL_LIMIT'})
    assert.equal(sent.length,1)
    assert.equal(tenant,owner.tenantId)
    assert.equal(sent[0].employee.modelId,profile.modelId)
    assert.deepEqual(sent[0].history,[])
    assert.deepEqual(sent[0].sources.map(s=>s.content),[content])
    assert.doesNotMatch(JSON.stringify(sent),/私密|专属顾问|其他段落|私聊问题|私聊正文/)
    assert.deepEqual(await db.conversations(owner),chats)
    assert.deepEqual(await db.knowledge(owner,id),parts)
    assert.equal(await db.revision(owner),version)
  })

  test('运行器准备期间换版，出站前中止。模型返回前撤回则拒绝交付', { timeout: 15_000 }, async t =>{
    for (const early of [true,false]) {
      let sent=false
      const {db,owner,id,parts,ask}=await fixture(t,async(_input,control)=>{
        await control!.beforeSend!()
        if (early) await db.replaceKnowledge(owner,id,parts[0].id,'新版本',['不同的条款'])
        await control!.beforeSend!()
        sent=true
        if (!early) await db.revokeKnowledge(owner,id,parts[1].id)
        return result
      })
      await assert.rejects(ask(),{status:409,code:'KNOWLEDGE_CHANGED'})
      assert.equal(sent,!early)
      await assert.rejects(ask(owner,request()),{status:404})
      assert.deepEqual(await db.conversations(owner),[])
    }
  })

  test('员工或路由变更、失去登录、取消、格式错误或服务异常都不重试，不退回规则提取', { timeout: 15_000 }, async t =>{
    for (const [cause,code] of Object.entries({route:'MODEL_CHANGED',lateRoute:'MODEL_CHANGED',employee:'KNOWLEDGE_CHANGED',
      logout:'UNAUTHENTICATED',cancel:'CANCELLED',invalid:'INVALID_PROPOSALS',failure:'ANSWER_FAILED'})) {
      let calls=0, enabled=true, route='first'
      const stop=new AbortController()
      const answer:Answer=async(_input,control)=>{
        calls++
        if (cause==='route') route='second'
        if (cause==='logout') enabled=false
        if (cause==='cancel') stop.abort()
        await control!.beforeSend!()
        if (cause==='lateRoute') route='second'
        if (cause==='employee') {
          const changed=await db.updateEmployee(owner,id,{...profile,name:'临时调整'},(await db.employees(owner))[0].profileVersion)
          await db.updateEmployee(owner,id,profile,changed.profileVersion)
        }
        if (cause==='failure') throw Error('供应商敏感诊断')
        return cause==='invalid' ? {text:'不能回显的响应'} : result
      }
      answer.binding=()=>route
      const {db,owner,id,parts}=await fixture(t,answer)
      const key=request()
      await assert.rejects(db.proposeGraph(owner,id,parts[1].id,'dsh',key,()=>enabled,stop.signal),
        (error:{code:string;message:string})=>{
          assert.equal(error.code,code)
          assert.doesNotMatch(error.message,/供应商敏感诊断|不能回显/)
          return true
        })
      await assert.rejects(db.proposeGraph(owner,id,parts[1].id,'dsh',key,active,t.signal),{code:'PROPOSAL_USED'})
      assert.equal(calls,1)
    }
  })
})

test('候选事实 / 官方 DSH 与合成 Chat Completions 只交换一次，调用内容不含其他章节与员工配置',
  {skip:process.env.SISPACE_DSH_TEST!=='1',timeout:15_000},async t=>{
    const dir=await mkdtemp(join(tmpdir(),'sispace-proposal-'))
    t.after(()=>rm(dir,{recursive:true,force:true}))
    const key=join(dir,'key')
    await writeFile(key,'synthetic-test-key',{mode:0o600})
    const endpoint='https://proposals.example.test/v1/chat/completions'
    const requests:string[]=[]
    t.mock.method(globalThis,'fetch',async(url:URL,init:RequestInit)=>{
      assert.equal(url.href,endpoint)
      requests.push(String(init.body))
      const chunk=(delta:object,finish_reason:string|null)=>'data: '+JSON.stringify({
        id:'synthetic',model:'synthetic',object:'chat.completion.chunk',choices:[{index:0,delta,finish_reason}],
      })+'\n\n'
      return new Response(chunk({role:'assistant',content:result.text},null)+chunk({},'stop')+'data: [DONE]\n\n',
        {headers:{'Content-Type':'text/event-stream'}})
    })
    const {answer}=runtimeFor({SISPACE_CHAT_COMPLETIONS_URL:endpoint,SISPACE_MODEL:'synthetic',
      SISPACE_MODEL_KEY_FILE:key,SISPACE_MODEL_TIMEOUT_MS:'10000'})
    const db=new PgWorkspace(freshUrl(),answer)
    t.after(()=>db.close())
    const {id}=await db.createEmployee(localActor,{...profile,modelId:'default'})
    const [,part]=await db.importKnowledge(localActor,id,'私密标题',['其他段落',content])
    assert.deepEqual(await db.proposeGraph(localActor,id,part.id,'dsh',request(),active,t.signal),{facts:[fact]})
    assert.equal(requests.length,1)
    assert.match(requests[0],/异地参会/)
    assert.doesNotMatch(requests[0],/私密|专属顾问|其他段落|synthetic-test-key/)
    assert.deepEqual(await db.conversations(localActor),[])
  })
