import assert from 'node:assert/strict'
import {test,type TestContext} from 'node:test'
import {createHash,randomBytes} from 'node:crypto'
import {once} from 'node:events'
import {mkdtempSync,chmodSync,readFileSync,writeFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createServer} from 'node:net'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {subscribe, unsubscribe} from 'node:diagnostics_channel'
import {createServer as httpServer,type IncomingMessage} from 'node:http'
import {PgWorkspace} from './publication-fixture.ts'
import {Directory} from '../identity/index.ts'
import {checkMcp,mcp} from '../integrations/mcp.ts'
import {integrationsFrom} from '../integrations/index.ts'
import type {Answer} from '../contracts.ts'
import {PostgresState} from '../postgres/state.ts'
import {fixtureOwner,freshUrl} from './fresh.ts'

const issuer='https://id.invalid'
const owner={tenantId:'north',userId:'owner'}
const member={tenantId:'north',userId:'lin'}
const q='登记地点'
const route='/v1/consultations'
const headers={'MCP-Protocol-Version':'2025-11-25',accept:'application/json, text/event-stream'}
const entries=['http','cli','mcp'] as const
type EntryPoint=typeof entries[number]

async function fixture(t:TestContext, answer:Answer) {
  const dir=mkdtempSync(join(tmpdir(),'integrations-'))
  const url = freshUrl()
  const storage = () => new PostgresState(url)
  const directory=new Directory(storage())
  const db=new PgWorkspace(url,answer)
  directory.provisionFederated(owner,'陈',issuer,'owner')
  directory.provisionFederated(member,'林',issuer,'member')
  const user=directory.subject(member)
  const admin=directory.subject(owner)
  const e=await db.createEmployee(admin,{name:'资料查询',instructions:'机密指令'})
  const other=await db.createEmployee(admin,{name:'未获准',instructions:'不允许'})
  for (const row of [e,other]) await db.shareEmployee(admin,row.id,user)
  const source=await db.addKnowledge(admin,e.id,{title:q,content:'登记地点是模拟厅。'})
  const server=createServer().listen(0,'127.0.0.1')
  await once(server,'listening')
  const a=server.address()
  assert.ok(a&&typeof a==='object')
  const port=process.env.SISPACE_H1_TEST_PORT ?? String(a.port)
  await new Promise<void>(resolve=>server.close(()=>resolve()))
  const file=join(dir,'grants.json')
  const tokenFile=join(dir,'token')
  const cmd=promisify(execFile)
  const out=await cmd(process.execPath,['integrations/cli.ts','token',tokenFile],{env:{},timeout:10000})
  const key=readFileSync(tokenFile,'utf8').trim()
  const next=randomBytes(32).toString('base64url')
  const nextFile=join(dir,'next-token')
  writeFileSync(nextFile,next+'\n',{mode:0o600})
  const grant={id:'one',organization:'north',username:'lin',tokenSha256:out.stdout.trim(),employees:[e.id],
    expiresAt:new Date(Date.now()+86400000).toISOString(),mcp:true}
  const grant2={...grant,id:'two',tokenSha256:createHash('sha256').update(next).digest('hex'),mcp:false}
  const configure=(records:unknown)=>writeFileSync(file,JSON.stringify(records),{mode:0o600})
  configure([grant,grant2])
  assert.equal(integrationsFrom({},directory,db,storage),undefined)
  const env={SISPACE_INTEGRATIONS_FILE:file,SISPACE_INTEGRATIONS_PORT:port}
  const open=()=>integrationsFrom(env,directory,db,storage)!
  chmodSync(file,0o644)
  assert.throws(open,/配置/)
  chmodSync(file,0o600)
  let service=open()
  const requests={employees:0,submit:0,result:0,mcp:0}
  const channel='http.server.request.start'
  function count(message:unknown) {
    const {request}=message as {request:IncomingMessage}
    if (request.socket.localPort!==Number(port)) return
    if (request.url==='/mcp') requests.mcp++
    else if (request.url==='/v1/employees') requests.employees++
    else if (request.url===route) requests.submit++
    else if (request.url?.startsWith(route+'/')) requests.result++
  }
  subscribe(channel,count)
  const restart=async()=>{await service.close();service=open();await service.ready}
  t.after(async()=>{
    unsubscribe(channel,count)
    await service.close()
    directory.close()
    await db.close()
    rmSync(dir,{recursive:true,force:true})
  })
  await service.ready
  async function call(path:string,body?:unknown,status=200,token=key,extra:Record<string,string>={}) {
    const res=await fetch('http://127.0.0.1:'+port+path,{headers:{Connection:'close',Authorization:'Bearer '+token,
      'Content-Type':'application/json',...extra},method:body?'POST':'GET',body:JSON.stringify(body),
      signal:AbortSignal.timeout(10000)})
    assert.equal(res.status,status,path)
    if (status===401) assert.equal(res.headers.get('www-authenticate'),'Bearer')
    return status===202?null:res.json()
  }
  async function cliProcess(args:string[],input='',token=key) {
    const child=cmd(process.execPath,['integrations/cli.ts',...args],{timeout:10000,maxBuffer:65536,
      env:{SISPACE_INTEGRATIONS_PORT:port,SISPACE_INTEGRATION_TOKEN_FILE:token===next ? nextFile : tokenFile}})
    child.child.stdin!.end(input)
    try {
      return {code:0,...await child}
    } catch (error) {
      const {code,signal,stdout,stderr}=error as {code?:number;signal?:string;stdout:string;stderr:string}
      if (typeof code!=='number' || signal) throw error
      return {code,stdout,stderr}
    }
  }
  async function cli(...args:string[]) {
    const {code,stdout,stderr}=await cliProcess(args)
    assert.equal(code,0,stderr)
    assert.equal(stderr,'')
    return JSON.parse(stdout)
  }
  const params={requestId:'one',employeeId:e.id,text:q}
  async function via(entry:EntryPoint,op:'employees'|'consult'|'result',input=params,
    expected?:{http:number;mcp?:number;message:RegExp}, token=key) {
    const args=op==='employees' ? {} : op==='result' ? {requestId:input.requestId} : input
    const checkMessage=(message:string) => {
      assert.ok(expected)
      assert.match(message,expected.message)
      for (const secret of [key,next,grant.tokenSha256,other.name,'机密指令','私密正文','私密答复','secret-stack']) {
        assert.ok(!message.includes(secret),'响应包含受限信息')
      }
      return message
    }
    if (entry==='cli') {
      assert.ok(token===key || token===next)
      const argv=op==='employees' ? [op] : op==='result' ? [op,input.requestId] : [op,input.employeeId,input.requestId]
      const {code,stdout,stderr}=await cliProcess(argv,op==='consult' ? input.text : '',token)
      if (expected) {
        assert.equal(code,1)
        assert.equal(stdout,'')
        return checkMessage(stderr)
      }
      assert.equal(code,0,stderr)
      assert.equal(stderr,'')
      return JSON.parse(stdout)
    }
    if (entry==='mcp') {
      const status=expected?.mcp ?? 200
      const reply=await call('/mcp',{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:op,arguments:args}},status,token,headers)
      if (status===200) {
        const text=reply.result.content[0].text
        assert.deepEqual(reply,{jsonrpc:'2.0',id:1,result:{...(expected && {isError:true}),content:[{type:'text',text}]}})
        return expected ? checkMessage(text) : JSON.parse(text)
      }
      assert.deepEqual(reply,{error:{status,message:reply.error.message}})
      return checkMessage(reply.error.message)
    }
    const path=op==='employees' ? '/v1/employees' : op==='result' ? route+'/'+input.requestId : route
    const reply=await call(path,op==='consult' ? input : undefined,expected?.http,token)
    if (!expected) return reply
    assert.deepEqual(reply,{error:{status:expected.http,message:reply.error.message}})
    return checkMessage(reply.error.message)
  }
  return {url,cliProcess,directory,db,call,cli,via,restart,next,user,admin,e,other,source,grant,configure,params,requests}
}
test('开放接口 · 限制员工、账号和客户端，重启查重，不能查看同会话后续私聊，撤回按最新权限处理',async t=>{
  let n=0
  let model='primary'
  const answer:Answer=async()=>({text:++n===1?'模拟答复':'私密追问'})
  answer.binding=()=>model
  const {directory,db,user,admin,e,other,source,params,call,cli,next,restart}=await fixture(t,answer)
  assert.deepEqual(await cli('employees'),{employees:[{id:e.id,name:e.name}]})
  await call('/v1/employees',undefined,401,'fake')
  await call('/v1/employees',undefined,403,undefined,{Origin:'https://other.invalid'})
  await call(route,{...params,conversationId:'other'},400)
  await call(route,{...params,employeeId:other.id},404)
  const result=await call(route,params)
  assert.deepEqual(result,{requestId:'one',status:'done',text:'模拟答复'})
  await restart()
  assert.deepEqual(await call(route,params),result)
  assert.equal(n,1)
  await call(route,{...params,text:'篡改'},409)
  await call(route+'/one',undefined,404,next)
  const id=(await db.conversations(user))[0].id
  await db.turn(user,{employeeId:e.id,requestId:'normal',conversationId:id,text:'继续'})
  assert.deepEqual(await cli('result','one'),result)
  model='changed'
  await call(route+'/one',undefined,404)
  model='primary'
  await db.revokeKnowledge(admin,e.id,source.id)
  assert.deepEqual(await call(route+'/one'),{requestId:'one',status:'withdrawn'})
  await db.unshareEmployee(admin,e.id,user)
  await db.shareEmployee(admin,e.id,user)
  await call(route+'/one',undefined,404)
  directory.disable(member)
  await call('/v1/employees',undefined,401)
})

test('开放接口 · 并发同键不重复生成，配置撤销中断未提交回复，结果不明不补发',async t=>{
  const gate=Promise.withResolvers<void>()
  const started=Promise.withResolvers<void>()
  let count=0
  const {call,params,configure,grant}=await fixture(t,async()=>{
    count++;started.resolve();await gate.promise
    return {text:'受限正文'}
  })
  const first=call(route,params,401)
  await started.promise
  assert.equal((await call(route,params)).status,'pending')
  configure([])
  gate.resolve()
  await first
  configure([grant])
  assert.equal((await call(route,params)).status,'review')
  assert.equal(count,1)
})

test('MCP HTTP · 可选凭据、初始化、通知与三个受限工具，同键与 JSON API 共享',async t=>{
  const {call,next,params}=await fixture(t,async()=>({text:'测试'}))
  function rpc(method:string,params:unknown={},status=200) {
    return call('/mcp',{jsonrpc:'2.0',method,params,...(status===202?{}:{id:1})},status,undefined,headers)
  }
  await call('/mcp',undefined,405)
  await call('/mcp',{},404,next)
  await call('/mcp',{jsonrpc:'2.0',id:1,method:'ping'},400,undefined,{...headers,'MCP-Protocol-Version':'invalid'})
  const init=await rpc('initialize',{protocolVersion:'2025-11-25',clientInfo:{name:'test',version:'1'},capabilities:{}})
  assert.equal(init.result.protocolVersion,'2025-11-25')
  await rpc('notifications/initialized',{},202)
  assert.deepEqual((await rpc('tools/list')).result.tools.map((x:{name:string})=>x.name),['employees','consult','result'])
  assert.equal((await rpc('tools/call',{name:'other'})).error.code,-32602)
  const r=await rpc('tools/call',{name:'consult',arguments:params})
  assert.deepEqual(JSON.parse(r.result.content[0].text),await call(route+'/one'))
})



test('开放接口 · 轮换密钥不重复提交，原咨询不可由新凭据读取',async t=>{
  let n=0
  const {grant,configure,next,call,params}=await fixture(t,async()=>({text:String(++n)}))
  await call(route,params)
  configure([{...grant,tokenSha256:createHash('sha256').update(next).digest('hex')}])
  await call(route+'/one',undefined,401)
  await call(route+'/one',undefined,404,next)
  await call(route,params,409,next)
  assert.equal(n,1)
})

test('开放接口 · 历史读取后撤回资料和列表取出后更名都要阻止旧响应',async t=>{
  const {db,call,admin,e,source,params}=await fixture(t,async()=>({text:'受限正文'}))
  await call(route,params)
  const history=db.history.bind(db)
  t.mock.method(db,'history',async (...args:Parameters<typeof history>)=>{
    const prior=await history(...args)
    await db.revokeKnowledge(admin,e.id,source.id)
    return prior
  },{times:1})
  const withheld=await call(route+'/one',undefined,409)
  assert.doesNotMatch(JSON.stringify(withheld),/受限正文/)
  assert.equal((await call(route+'/one')).status,'withdrawn')
  const list=db.employees.bind(db)
  t.mock.method(db,'employees',async (...args:Parameters<typeof list>)=>{
    const prior=await list(...args)
    await db.updateEmployee(admin,e.id,{name:'已更名',instructions:'更名后'},e.profileVersion)
    return prior
  },{times:1})
  await call('/v1/employees',undefined,409)
})

test('H1 · 三入口轮换首发、同键重放和跨入口查原结果，输入有误直接修正',async t=>{
  let generated=0
  const {via,e,params,requests}=await fixture(t,async()=>({text:'模拟答复 '+ ++generated}))
  for (const entry of entries) {
    assert.deepEqual(await via(entry,'employees'),{employees:[{id:e.id,name:e.name}]})
    assert.match(await via(entry,'consult',{...params,text:' '},{http:400,message:/检查命令和参数/}),/^请求格式或输入有误/)
  }
  assert.equal(generated,0)
  assert.deepEqual(requests,{employees:2,submit:2,result:0,mcp:2})

  for (const [index,first] of entries.entries()) {
    const ask={...params,requestId:'first-'+first}
    const expected={requestId:ask.requestId,status:'done',text:'模拟答复 '+(index+1)}
    assert.deepEqual(await via(first,'consult',ask),expected)
    for (const entry of entries.filter(entry=>entry!==first)) {
      assert.deepEqual(await via(entry,'result',ask),expected)
      assert.deepEqual(await via(entry,'consult',ask),expected)
    }
    for (const entry of entries) {
      await via(entry,'consult',{...ask,text:'改过的问题'},{http:409,message:/原标识查询.*勿换标识重发/})
    }
    assert.equal(generated,index+1)
  }
  assert.deepEqual(requests,{employees:2,submit:14,result:4,mcp:10})
  t.diagnostic('实收请求 '+JSON.stringify(requests)+'，生成 '+generated)
})

test('R2A · 首次绑定模型不可用不登记，三入口同键恢复只生成一次，旧键先核对',async t=>{
  let model=''
  let generated=0
  const answer:Answer=async()=>({text:'模拟答复 '+(++generated)})
  answer.binding=()=>model
  const {via,params,url,requests}=await fixture(t,answer)
  const check=await fixtureOwner(url)
  t.after(()=>check.end())
  const ledger=async()=> (await check.query('SELECT key,state FROM calls ORDER BY key')).rows
  const unavailable={http:409,message:/^模型暂不可用，本次未登记。请联系负责人恢复模型。此前提交过或结果不明，请先用原标识查询，查不到请联系管理员，勿换标识重发。仅首次提交可在恢复后由本人确认，使用原标识和相同参数再提交。\s*$/}
  const asks=entries.map(entry=>({...params,requestId:'first-'+entry}))
  const errors=await Promise.all(entries.map((entry,i)=>via(entry,'consult',asks[i],{http:409,message:/./})))
  assert.deepEqual(await ledger(),[])
  assert.equal(generated,0)
  assert.deepEqual(requests,{employees:0,submit:2,result:0,mcp:1})
  for (const message of errors) assert.match(message,unavailable.message)

  model='primary'
  for (const [i,entry] of entries.entries()) {
    const done={requestId:asks[i].requestId,status:'done',text:'模拟答复 '+(i+1)}
    assert.deepEqual(await via(entry,'consult',asks[i]),done)
    for (const other of entries) {
      assert.deepEqual(await via(other,'result',asks[i]),done)
      assert.deepEqual(await via(other,'consult',asks[i]),done)
    }
  }
  const rows=asks.map(({requestId:key})=>({key,state:'done'})).sort((a,b)=>a.key.localeCompare(b.key))
  assert.deepEqual(await ledger(),rows)
  assert.equal(generated,3)
  model=''
  for (const entry of entries) {
    await via(entry,'consult',asks[0],unavailable)
    await via(entry,'result',asks[0],{http:409,message:/^请用原标识查询结果/})
    await via(entry,'result',params,{http:404,message:/当前无法读取该申请/})
  }
  model='changed'
  for (const entry of entries) {
    await via(entry,'consult',asks[0],{http:409,message:/该请求标识无法用于本次提交/})
    await via(entry,'result',asks[0],{http:404,message:/当前无法读取该申请/})
  }
  assert.deepEqual(await ledger(),rows)
  assert.equal(generated,3)
})

test('R2A · 两笔在途时保留限额，模型停用不暴露在途键，已登记的生成中断只查原键',async t=>{
  const gate=Promise.withResolvers<void>()
  const started=Promise.withResolvers<void>()
  let available=true
  let generated=0
  const answer:Answer=async()=>{
    if (++generated===2) started.resolve()
    await gate.promise
    return {text:'模拟答复'}
  }
  answer.binding=()=>available?'primary':''
  const {via,params}=await fixture(t,answer)
  const other={...params,requestId:'second'}
  const fresh={...params,requestId:'third'}
  const lookup={http:409,message:/^请用原标识查询结果/}
  const pending=Promise.all([via('http','consult',params,lookup),via('mcp','consult',other,lookup)])
  try {
    await Promise.race([started.promise,pending.then(()=>assert.fail('未进入两笔生成'))])
    for (const entry of entries) await via(entry,'consult',fresh,{http:429,message:/新咨询达到限额/})
    available=false
    const unavailable={http:409,message:/^模型暂不可用，本次未登记/}
    assert.equal(await via('http','consult',params,unavailable),await via('mcp','consult',fresh,unavailable))
  } finally {
    gate.resolve()
    await pending
  }
  available=true
  for (const ask of [params,other]) {
    const review={requestId:ask.requestId,status:'review'}
    assert.deepEqual(await via('cli','result',ask),review)
    assert.deepEqual(await via('http','consult',ask),review)
  }
  assert.equal(generated,2)
})

test('H1 · CLI 发起后并发跨入口重放，上游中断后查原键并转人工',async t=>{
  const gate=Promise.withResolvers<void>()
  const started=Promise.withResolvers<void>()
  let generated=0
  const {via,params,requests,restart,db,admin,e}=await fixture(t,async({text},control)=>{
    generated++
    if (text!==q) {
      await db.updateEmployee(admin,e.id,{name:e.name,instructions:'调整后的合成指令 '+generated},(await db.employees(admin)).find(item=>item.id===e.id)!.profileVersion)
      await control?.beforeSend?.()
      assert.fail('变更后的上下文应阻止模型调用')
    }
    started.resolve()
    await gate.promise
    throw Error('受限正文 secret-stack Authorization Bearer')
  })
  const noLeak=/受限正文|secret-stack|Authorization|Bearer/
  const outcome={http:502,message:/^请用原标识查询结果。结果待核对或仍无法确认时，请联系管理员，勿换标识重发。\s*$/}
  const first=via('cli','consult',params,outcome)
  try {
    await Promise.race([started.promise,first.then(()=>assert.fail('CLI 未触发生成'))])
    const pending={requestId:params.requestId,status:'pending'}
    assert.deepEqual(await Promise.all([via('http','consult'),via('mcp','consult')]),[pending,pending])
    assert.deepEqual(requests,{employees:0,submit:2,result:0,mcp:1})
  } finally {
    gate.resolve()
    assert.doesNotMatch(await first,noLeak)
  }
  await restart()
  const review={requestId:params.requestId,status:'review'}
  for (const entry of entries) {
    assert.deepEqual(await via(entry,'result'),review)
    assert.deepEqual(await via(entry,'consult'),review)
  }
  assert.equal(generated,1)
  assert.deepEqual(requests,{employees:0,submit:4,result:2,mcp:3})
  t.diagnostic('实收请求 '+JSON.stringify(requests)+'，生成尝试 '+generated)

  // 已登记后上下文变更和同键异参都可能返回 409，恢复提示取决于失败阶段。
  for (const entry of entries) {
    const other={...params,requestId:'context-'+entry,text:'上下文变更'}
    await via(entry,'consult',other,{...outcome,http:409})
    assert.deepEqual(await via(entry,'result',other),{requestId:other.requestId,status:'review'})
  }
  assert.equal(generated,4)
  assert.deepEqual(requests,{employees:0,submit:6,result:4,mcp:5})
})

test('H1 · 过期、撤销、轮换与停用，旧键不能成为新咨询',async t=>{
  let generated=0
  const {via,params,configure,grant,next,directory,requests}=await fixture(t,async()=>({text:'私密答复 '+ ++generated}))
  assert.deepEqual(await via('http','consult'),{requestId:params.requestId,status:'done',text:'私密答复 1'})
  const unauthorized={http:401,mcp:401,message:/^请联系管理员核对凭据和账号状态。已提交的咨询请用原标识查询。\s*$/}
  for (const records of [[{...grant,expiresAt:'2000-01-01T00:00:00.000Z'}],[]]) {
    configure(records)
    for (const entry of entries) {
      await via(entry,'employees',params,unauthorized)
      await via(entry,'result',params,unauthorized)
      await via(entry,'consult',params,unauthorized)
    }
  }
  configure([{...grant,tokenSha256:createHash('sha256').update(next).digest('hex')}])
  for (const entry of entries) {
    await via(entry,'result',params,unauthorized)
    await via(entry,'result',params,{http:404,message:/^当前无法读取该申请。.*勿换标识重发/},next)
    await via(entry,'consult',params,{http:409,message:/^该请求标识无法用于本次提交。.*勿换标识重发/},next)
  }
  directory.disable(member)
  for (const entry of entries) {
    await via(entry,'employees',params,unauthorized,next)
    await via(entry,'result',params,unauthorized,next)
    await via(entry,'consult',params,unauthorized,next)
  }
  assert.equal(generated,1)
  assert.deepEqual(requests,{employees:6,submit:9,result:10,mcp:12})
  t.diagnostic('实收请求 '+JSON.stringify(requests)+'，生成 '+generated)
})

test('H1 · 引用撤回、员工撤权再授、跨租户及 MCP 单独关停',async t=>{
  let generated=0
  const {via,db,directory,admin,user,e,source,params,configure,grant,next,requests}=await fixture(t,async()=>({text:'私密正文 '+ ++generated}))
  const done={requestId:params.requestId,status:'done',text:'私密正文 1'}
  assert.deepEqual(await via('mcp','consult'),done)
  configure([{...grant,mcp:false}])
  for (const op of ['employees','consult','result'] as const) {
    await via('mcp',op,params,{http:404,mcp:404,message:/^请检查接入地址、请求方法和入口配置。$/})
  }
  assert.deepEqual(await via('http','result'),done)
  assert.deepEqual(await via('cli','consult'),done)
  configure([grant])
  await db.revokeKnowledge(admin,e.id,source.id)
  const withdrawn={requestId:params.requestId,status:'withdrawn'}
  for (const entry of entries) {
    assert.deepEqual(await via(entry,'result'),withdrawn)
    assert.deepEqual(await via(entry,'consult'),withdrawn)
  }
  const inaccessible={http:404,message:/^当前无法读取该申请。.*勿换标识重发/}
  const noEmployee={http:404,message:/^当前无法咨询该员工。请先查询可咨询员工。\s*$/}
  await db.unshareEmployee(admin,e.id,user)
  for (const entry of entries) {
    assert.deepEqual(await via(entry,'employees'),{employees:[]})
    await via(entry,'result',params,inaccessible)
    await via(entry,'consult',params,noEmployee)
  }
  await db.shareEmployee(admin,e.id,user)
  for (const entry of entries) {
    assert.deepEqual(await via(entry,'employees'),{employees:[{id:e.id,name:e.name}]})
    await via(entry,'result',params,inaccessible)
    await via(entry,'consult',params,{http:409,message:/^该请求标识无法用于本次提交。.*勿换标识重发/})
  }
  const southOwner={...owner,tenantId:'south'}
  const southMember={...member,tenantId:'south'}
  directory.provisionFederated(southOwner,'南区负责人',issuer,'south-owner')
  directory.provisionFederated(southMember,'南区接入账号',issuer,'south-member')
  const foreignAdmin=directory.subject(southOwner)
  const foreign=await db.createEmployee(foreignAdmin,{name:'南区员工',instructions:'南区私有资料'})
  await db.shareEmployee(foreignAdmin,foreign.id,directory.subject(southMember))
  configure([{...grant,organization:'south',employees:[e.id,foreign.id],tokenSha256:createHash('sha256').update(next).digest('hex')}])
  for (const entry of entries) {
    assert.deepEqual(await via(entry,'employees',params,undefined,next),{employees:[{id:foreign.id,name:foreign.name}]})
    await via(entry,'result',params,inaccessible,next)
    await via(entry,'consult',params,noEmployee,next)
  }
  assert.equal(generated,1)
  assert.deepEqual(requests,{employees:6,submit:9,result:9,mcp:15})
  t.diagnostic('实收请求 '+JSON.stringify(requests)+'，生成 '+generated)
})

test('H1B · CLI 只验收当前 MCP 目标，不咨询、不写账，HTTP 可用也不能替代 MCP',async t=>{
  let generated=0
  const {url,cliProcess,cli,directory,db,user,admin,e,other,configure,grant,requests,next}=
    await fixture(t,async()=>({text:String(++generated)}))
  const inspect=async(id:string,expected:RegExp,token?:string)=>{
    const {code,stdout,stderr}=await cliProcess(['check-mcp',id],'',token)
    assert.equal(code,1)
    assert.equal(stdout,'')
    assert.match(stderr,expected)
    return stderr
  }
  const success=async()=>{
    const response=await cliProcess(['check-mcp',e.id])
    assert.deepEqual(response,{code:0,stderr:'',stdout:'MCP 只读验收通过。当前凭据可见目标员工。未发起咨询，未验证回答或外部 Agent。\n'})
  }
  await inspect('http://example.invalid',/小写 UUID/)
  assert.equal(requests.mcp,0)
  await success()
  assert.equal(requests.mcp,4)
  configure([{...grant,mcp:false}])
  assert.deepEqual(await cli('employees'),{employees:[{id:e.id,name:e.name}]})
  await inspect(e.id,/MCP 未启用/)
  configure([grant])
  await inspect(e.id,/凭据未获接受/,next)
  const hidden=await inspect(other.id,/目标员工不可用/)
  assert.equal(hidden,'目标员工不可用。请核对员工 ID，并联系管理员检查客户端范围和咨询授权。\n')
  await db.unshareEmployee(admin,e.id,user)
  assert.equal(await inspect(e.id,/不可用/),hidden)
  await db.shareEmployee(admin,e.id,user)
  await success()
  directory.provisionFederated({...member,tenantId:'south'},'南区同名账号',issuer,'south-member')
  configure([{...grant,organization:'south'}])
  assert.equal(await inspect(e.id,/不可用/),hidden)
  assert.deepEqual(requests,{employees:1,submit:0,result:0,mcp:22})
  assert.equal(generated,0)
  const check=await fixtureOwner(url)
  try {
    for (const table of ['sispace_state.calls','sispace.chats'])
      assert.equal((await check.query('SELECT count(*)::int AS n FROM '+table)).rows[0].n,0)
  } finally { await check.end() }
})

test('H1B · 错误回包、重定向和超时均停止，凭据与回包不外显',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'check-mcp-'))
  const file=join(dir,'token')
  writeFileSync(file,randomBytes(32).toString('base64url'),{mode:0o600})
  let calls=0
  const server=httpServer((req,res)=>{
    calls++
    assert.equal(req.url,'/mcp')
    req.resume()
    if (calls===1) res.writeHead(307,{Location:'/other'}).end()
    if (calls===2) res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({
      jsonrpc:'2.0',id:99,result:{message:req.headers.authorization},
    }))
  }).listen(0,'127.0.0.1')
  t.after(()=>{server.closeAllConnections();server.close();rmSync(dir,{recursive:true,force:true})})
  await once(server,'listening')
  const address=server.address()
  assert.ok(address && typeof address==='object')
  const env={SISPACE_INTEGRATIONS_PORT:String(address.port),SISPACE_INTEGRATION_TOKEN_FILE:file}
  for (const message of ['MCP 连接失败。请核对本机服务和端口后重新验收。',
    'MCP 响应不符合预期。请联系管理员核对协议版本、工具和员工查询状态。',
    'MCP 连接超时。请检查本机服务后重新验收。']) {
    await assert.rejects(promisify(execFile)(process.execPath,
      ['integrations/cli.ts','check-mcp','00000000-0000-0000-0000-000000000000'],{env,timeout:10000}),
      {code:1,stdout:'',stderr:message+'\n'})
  }
  assert.equal(calls,3)
})

test('H1B · 缺咨询工具时在查询前停止，工具错误不能当作空名单',async()=>{
  for (const missing of [true,false]) {
    const methods:unknown[]=[]
    const operations:string[]=[]
    await assert.rejects(checkMcp('target',async body=>{
      methods.push(body.method)
      const reply=await mcp({accept:headers.accept,'mcp-protocol-version':headers['MCP-Protocol-Version']},
        body,async op=>{operations.push(op);throw Error()},()=>JSON.stringify({employees:[]}))
      if (missing && body.method==='tools/list') {
        const list=reply.value as {result:{tools:{name:string}[]}}
        list.result.tools=list.result.tools.filter(item=>item.name!=='consult')
      }
      return reply.value
    }))
    assert.deepEqual(methods,['initialize','notifications/initialized','tools/list',...(missing?[]:['tools/call'])])
    assert.deepEqual(operations,missing?[]:['employees'])
  }
})
