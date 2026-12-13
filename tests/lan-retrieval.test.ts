import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {lanRetrieval} from '../platform/retrieval.ts'
import {PgWorkspace} from '../postgres/index.ts'
import {createAnswer} from '../runtime/index.ts'
import {testUrl} from './pg-env.ts'

test('LAN 仅本人 Web 咨询发送当前问题与正式片段，重排写入对应原键',async t=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'lan-ranking-')))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const owner={tenantId:randomUUID(),userId:'owner'}
  const member={...owner,userId:'member'}
  const mapped:string[]=[]
  const load=()=>lanRetrieval(join(dir,'database.url'),org=>{
    mapped.push(org)
    return org==='demo_north' ? owner.tenantId : 'other'
  })
  assert.equal(load(),undefined)
  const baseURL='https://api.siliconflow.cn/v1'
  const keyFile=join(dir,'retrieval.key')
  const config={organization:'demo_north',baseURL,keyFile,embedding:{model:'BAAI/bge-m3',timeoutMs:30000},
    rerank:{model:'BAAI/bge-reranker-v2-m3',timeoutMs:10000}}
  const write=(value:unknown)=>writeFileSync(join(dir,'retrieval.json'),JSON.stringify(value),{mode:0o600})
  writeFileSync(keyFile,'synthetic',{mode:0o600})
  write({...config,baseURL:'https://example.invalid'})
  assert.throws(load)
  for (const organization of [undefined,null,42,'','*','Demo',' demo','demo ','demo\n','a,b',['demo_north'],{},'a'.repeat(49)]) {
    write({...config,organization})
    assert.throws(load,/检索配置或凭据无效/)
  }
  assert.deepEqual(mapped,[])
  write({...config,organization:'demo-south2'})
  assert.equal(load()?.tenantId,'other')
  write(config)
  const workspace=new PgWorkspace(testUrl(),createAnswer(),undefined,load())
  t.after(()=>workspace.close())
  assert.deepEqual(mapped,['demo-south2','demo_north'])
  const knowledge=Array.from({length:8},(_,i)=>({title:'条目'+i,content:'假期规则第'+i+'项'}))
  const profile={name:'员工',instructions:'不外发指令',knowledge}
  await workspace.seed(owner,[profile])
  const [{id:employeeId}]=await workspace.employees(owner)
  const text='假期规则'
  const ask=(requestId:string)=>({employeeId,text,requestId})
  const calls:{url:string;body:any;redirect?:string}[]=[]
  let mode='ok'
  t.mock.method(globalThis,'fetch',async (url:string,init:RequestInit)=>{
    const body=JSON.parse(String(init.body))
    calls.push({url,body,redirect:init.redirect})
    if (url.endsWith('/embeddings')) {
      if (mode==='revoke') await workspace.unshareEmployee(owner,employeeId,member)
      return Response.json({data:body.input.map((_:string,index:number)=>({
        index:mode==='bad' ? 0 : index,embedding:[index || 1,index ? 1 : 0,...Array(1022).fill(0)]
      })).reverse()})
    }
    return Response.json({results:body.documents.map((_:string,index:number)=>({
      index,relevance_score:mode==='bad-score' ? 2 : index===1 ? 1 : 0
    }))})
  })
  const first=await workspace.turn(owner,{...ask('web:prior'),text:'历史不外发'},()=>true)
  const baseline=await workspace.turn(owner,ask('channel-test'),()=>true)
  const other={...owner,tenantId:randomUUID()}
  await workspace.seed(other,[profile])
  await workspace.turn(other,{...ask('web:other'),employeeId:(await workspace.employees(other))[0].id},()=>true)
  assert.equal(calls.length,0)
  const q={...ask('web:current'),conversationId:first.id}
  const result=await workspace.turn(owner,q,()=>true)
  const contents=knowledge.map(s=>s.content)
  assert.deepEqual(calls,[
    {url:baseURL+'/embeddings',redirect:'error',body:{model:config.embedding.model,input:[text,...contents.toReversed()]}},
    {url:baseURL+'/rerank',redirect:'error',body:{model:config.rerank.model,query:text,documents:contents.slice(0,6),top_n:6,return_documents:false}}
  ])
  assert.deepEqual(result.messages.at(-1)?.sources.map(s=>s.content),[contents[1],contents[0],contents[2]])
  assert.deepEqual(await workspace.turn(owner,q,()=>true),result)
  assert.equal(calls.length,2)
  for (mode of ['bad','bad-score']) {
    const fallback=await workspace.turn(owner,ask('web:'+mode),()=>true)
    assert.deepEqual(fallback.messages.at(-1)?.sources,baseline.messages.at(-1)?.sources)
  }
  assert.equal(calls.length,5)
  mode='revoke'
  await workspace.shareEmployee(owner,employeeId,member)
  await assert.rejects(workspace.turn(member,ask('web:revoke'),()=>true),{code:'NOT_FOUND'})
  assert.equal(calls.length,6)
})
