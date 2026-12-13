import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {test,type TestContext} from 'node:test'
import type {Answer,MaterialVersion,PublicationIntent} from '../contracts.ts'
import {PgWorkspace} from '../postgres/index.ts'
import {Database} from '../postgres/database.ts'
import {testUrl} from './pg-env.ts'

const quote='北区星桥调动适用云杉办法。'
const graph={version:1,confirmed:true,facts:[{part:1,subject:'星桥调动',relation:'governedBy',
  object:'云杉办法',aliases:['远山计划'],scope:'北区',quote}]}
const sections=[quote,'蓝鲸津贴尚未核对。']
const title='合成制度'
const stale={code:'KNOWLEDGE_CHANGED'}
const missing={code:'NOT_FOUND'}
const conflict={code:'REQUEST_CONFLICT'}
async function setup(t:TestContext,answer?:Answer) {
  let calls=0
  const url=testUrl(),db=new PgWorkspace(url,answer ?? (async()=>{calls++;return {text:'合成回答'}}))
  const peer=new PgWorkspace(url,async()=>({text:'合成'}))
  const sql=new Database(url)
  t.after(async()=>{await Promise.all([db.close(),peer.close(),sql.close()])})
  const owner={tenantId:randomUUID(),userId:'owner'},member={...owner,userId:'reader'}
  const profile={name:'顾问',instructions:'仅按原文回答'}
  const {id}=await db.createEmployee(owner,profile)
  await db.shareEmployee(owner,id,member)
  const read=async()=> (await db.library(owner,id)).materials
  const ask=(text:string,who=member)=>db.turn(who,{employeeId:id,requestId:randomUUID(),text})
  const check=async(base:MaterialVersion,question='蓝鲸津贴'):Promise<PublicationIntent>=>{
    const {token}=await db.trial(owner,id,base,question)
    return {id:base.id,generation:base.generation,revision:base.revision,action:'publish',
      key:randomUUID(),confirmed:true,expanded:true,token}
  }
  const send=(input:PublicationIntent)=>db.publication(owner,id,input,false)
  const file=(base?:MaterialVersion)=>db.saveDraft(owner,id,{kind:'file',base,title,sections,classification:'restricted'})
  return {db,peer,sql,owner,member,id,read,ask,check,send,file,calls:()=>calls,profile}
}

const duplicateDraft={status:409,code:'KNOWLEDGE_EXISTS',message:/草稿.*核对原资料/}
const upload={kind:'file',title,sections} as const

test('K2F / 另一连接重复导入不能覆盖已核对的草稿，放弃后可重新导入',async t=>{
  const {db,peer,owner,id,file,read,check,send}=await setup(t)
  const base=await db.saveDraft(owner,id,{kind:'annotation',base:await file(),graph})
  const before=await read()
  await assert.rejects(peer.saveDraft(owner,id,upload),duplicateDraft)
  assert.deepEqual(await read(),before)
  await db.discardDraft(owner,id,base)
  const next=await peer.saveDraft(owner,id,{...upload,classification:'ordinary'})
  assert.notEqual(next.id,base.id)
  await send(await check(next))
  await assert.rejects(file(),{status:409,code:'KNOWLEDGE_EXISTS',message:/已有相同文档/})
})

test('K2F / 两连接并发新建相同文件仅一次成功，冲突事务不留空材料',async t=>{
  const {db,peer,sql,owner,id}=await setup(t)
  const results=await Promise.allSettled([db,peer].map(client=>client.saveDraft(owner,id,upload)))
  const winners=results.filter(r=>r.status==='fulfilled')
  assert.equal(winners.length,1)
  const failed=results.find(r=>r.status==='rejected')!
  assert.throws(()=>{throw failed.reason},duplicateDraft)
  await sql.run(owner,'publication',async client=>{
    const rows=await client.query('SELECT id,draft IS NOT NULL AS saved FROM materials WHERE employee=$1',[id])
    assert.deepEqual(rows.rows,[{id:winners[0].value.id,saved:true}])
  })
})

test('K2F / 标题、正文、段序和员工区分文件，带 base 仍可修改原稿',async t=>{
  const {db,owner,id,profile,file,read}=await setup(t)
  const base=await file()
  assert.equal((await file(base)).id,base.id)
  await db.saveDraft(owner,id,{...upload,title:'其他制度'})
  await db.saveDraft(owner,id,{...upload,sections:[quote,'不同正文']})
  await db.saveDraft(owner,id,{...upload,sections:[...sections].reverse()})
  assert.equal((await read()).length,4)
  const other=await db.createEmployee(owner,profile)
  await db.saveDraft(owner,other.id,upload)
  assert.equal((await db.library(owner,other.id)).materials.length,1)
})

test('K2A / #16 未核整段禁止词法回退，整组试查与正式咨询一致，清空、改文和换名重导仍限定',async t=>{
  const {db,sql,owner,member,id,read,ask,check,send,file,calls}=await setup(t)
  const before=await db.revision(owner)
  const base=await db.saveDraft(owner,id,{kind:'annotation',base:await file(),graph})
  const text='【范围：北区】远山计划依据什么？'
  const trial=await db.trial(owner,id,base,text)
  assert.equal(trial.classification,'restricted')
  assert.equal(trial.current.sources.length,0)
  assert.deepEqual(trial.proposed.sources.map(s=>s.content),[quote])
  assert.deepEqual((await db.trial(owner,id,base,'蓝鲸津贴')).proposed.sources,[])
  assert.equal(calls(),0)
  assert.deepEqual(await db.conversations(owner),[])
  assert.deepEqual(await db.knowledge(owner,id),[])
  assert.equal(await db.revision(owner),before)
  const intent=await check(base)
  await assert.rejects(send({...intent,expanded:false}),{code:'EXPANSION'})
  await send(intent)
  for (const user of [owner,member]) {
    await sql.run(user,'publication',async client=>{
      const result=await client.query('SELECT FROM knowledge_keys WHERE employee=$1',[id])
      assert.equal(!!result.rowCount,user===owner)
    })
  }
  for (const user of [owner,member]) assert.deepEqual((await ask('蓝鲸津贴',user)).messages[1].sources,[])
  const answer=await ask(text)
  assert.deepEqual(answer.messages[1].sources.map(s=>s.content),[quote])
  const clear=await db.saveDraft(owner,id,{base:(await read())[0],kind:'annotation',graph:{...graph,facts:[]}})
  await send(await check(clear))
  assert.equal((await db.history(member,answer.id)).messages[1].redacted,true)
  assert.deepEqual((await ask('蓝鲸津贴')).messages[1].sources,[])
  const changed=await db.saveDraft(owner,id,{base:(await read())[0],kind:'file',title,sections:['蓝鲸津贴换版。']})
  await send(await check(changed))
  assert.deepEqual((await ask('蓝鲸津贴')).messages[1].sources,[])
  const restored=await db.saveDraft(owner,id,{kind:'restore',base:(await read())[0],version:1})
  await send(await check(restored))
  assert.notEqual((await ask(text)).messages[1].sources[0].id,answer.messages[1].sources[0].id)
  assert.equal((await db.history(member,answer.id)).messages[1].redacted,true)
  const renamed=await db.saveDraft(owner,id,{kind:'file',title:'不同名称',sections})
  assert.equal((await read()).find(r=>r.id===renamed.id)?.draft?.classification,'restricted')
  const joined=await db.saveDraft(owner,id,{kind:'manual',title:'合并分段',content:sections.join('')})
  assert.equal((await read()).find(r=>r.id===joined.id)?.draft?.classification,'restricted')
})

test('K2A / 锁内重验、并发和原键查账，动作、员工或资料不同均冲突',async t=>{
  const {db,sql,peer,owner,member,id,read,check,send,profile}=await setup(t)
  const input={kind:'manual',title,content:'及时核对',classification:'ordinary'} as const
  const saved=await db.saveDraft(owner,id,input)
  const intent=await check(saved)
  for (const who of [member,{...owner,tenantId:randomUUID()}]) {
    await assert.rejects(db.library(who,id),missing)
    await assert.rejects(db.publication(who,id,intent,true),missing)
  }
  assert.equal((await db.publication(owner,id,intent,true)).committed,null)
  await db.unshareEmployee(owner,id,member)
  await db.shareEmployee(owner,id,member)
  await assert.rejects(send(intent),stale)
  const a=await check(saved),b={...a,key:randomUUID()}
  const race=await Promise.allSettled([send(a),peer.publication(owner,id,b,false)])
  assert.equal(race.filter(r=>r.status==='fulfilled').length,1)
  const winner=race[0].status==='fulfilled'?a:b
  assert.deepEqual(await send(winner),{committed:1,generation:1,current:1})
  await assert.rejects(send({...winner,expanded:false}),conflict)
  const first=(await read())[0]
  const withdraw:PublicationIntent={id:first.id,generation:first.generation,revision:first.revision,action:'withdraw',confirmed:true,key:winner.key}
  await assert.rejects(send(withdraw),conflict)
  const another=await db.saveDraft(owner,id,input)
  await assert.rejects(send({...winner,...another}),conflict)
  const other=await db.createEmployee(owner,profile)
  const foreign=await db.saveDraft(owner,other.id,input)
  await assert.rejects(db.publication(owner,other.id,{...winner,...foreign},false),conflict)
  await send({...withdraw,key:randomUUID()})
  assert.deepEqual(await peer.publication(owner,id,winner,true),{committed:1,generation:2,current:null})
  for (const scope of ['read','turn','history','write'] as const)
    await sql.run(owner,scope,async d=>{
      for (const table of ['materials','material_versions','publication_receipts'])
        assert.equal((await d.query('SELECT FROM '+table)).rowCount,0)
    })
  await sql.run(member,'publication',async d=>assert.equal((await d.query('SELECT FROM materials')).rowCount,0))
})

test('K2A / 保存草稿不打断生成，其他资料发布使试查失效，放弃不撤回现行版',async t=>{
  const entered=Promise.withResolvers<void>(),resume=Promise.withResolvers<void>()
  const {db,owner,id,ask,read,send,check,file}=await setup(t,async(_,control)=>{
    entered.resolve()
    await resume.promise
    await control!.beforeSend!()
    return {text:'合成'}
  })
  const first=await db.saveDraft(owner,id,{kind:'manual',title,content:'旧版原文',classification:'ordinary'})
  await send(await check(first))
  const pending=ask('旧版原文')
  await entered.promise
  const changed=await file((await read())[0])
  const checked=await check(changed)
  resume.resolve()
  assert.equal((await pending).messages[1].sources[0].content,'旧版原文')
  await send(await check(await db.saveDraft(owner,id,{kind:'manual',title,content:'另一份',classification:'ordinary'})))
  await assert.rejects(send(checked),stale)
  await db.discardDraft(owner,id,changed)
  assert.ok((await db.knowledge(owner,id)).some(r=>r.content==='旧版原文'))
})

test('K2A / 保存之后才出现的限定版本即使撤回也要重算分类，扩大范围另行确认',async t=>{
  const {db,owner,id,read,send,check}=await setup(t)
  const saved=await db.saveDraft(owner,id,{kind:'file',title,sections,classification:'ordinary'})
  const restricted=await db.saveDraft(owner,id,{kind:'file',title:'先行核对',sections,classification:'restricted'})
  await send(await check(restricted))
  const current=(await read()).find(r=>r.id===restricted.id)!
  await send({id:current.id,generation:current.generation,revision:current.revision,action:'withdraw',key:randomUUID(),confirmed:true})
  const compared=await db.trial(owner,id,saved,'蓝鲸津贴')
  assert.deepEqual(compared.proposed.sources,[])
  assert.ok(compared.revision>saved.revision)
  const target=(await read()).find(r=>r.id===saved.id)!
  assert.equal(target.draft!.classification,'restricted')
  const ordinary=await db.saveDraft(owner,id,{base:target,kind:'classification',classification:'ordinary'})
  const intent=await check(ordinary)
  await assert.rejects(send({...intent,expanded:false}),{code:'EXPANSION'})
  await send(intent)
})

test('K2A / 维护人和成员账号按代次锁至事务结束，停用再授拒绝旧确认和回执',async t=>{
  const {freshUrl}=await import('./fresh.ts')
  const {Directory}=await import('../identity/index.ts')
  const {PostgresState}=await import('../postgres/state.ts')
  const {context}=await import('../postgres/publication.ts')
  const {Client}=await import('pg')
  const url=freshUrl(),dir=new Directory(new PostgresState(url))
  const db=new PgWorkspace(url,async()=>({text:'摘录'})),sql=new Database(url),peer=new Client({connectionString:url})
  await peer.connect()
  t.after(async()=>{dir.close();await Promise.all([db.close(),sql.close(),peer.end()])})
  const account={tenantId:'north',userId:'owner'},member={...account,userId:'reader'}
  const owner=dir.subject(account)
  await dir.provision(account,'负责人')
  await dir.provision(member,'同事')
  const version=()=>({organization:'north',version:dir.enabledVersion(account)!,verify:()=>{}})
  const {id}=await db.createEmployee(owner,{name:'合成顾问',instructions:'摘录'})
  await db.shareEmployee(owner,id,dir.subject(member))
  const saved=await db.saveDraft(owner,id,{kind:'manual',title,content:'旧资料',classification:'ordinary'},version())
  const confirm=async()=>({...saved,key:randomUUID(),action:'publish' as const,confirmed:true,expanded:true,
    token:(await db.trial(owner,id,saved,'旧资料',version())).token})
  const first=await confirm()
  await sql.run(owner,'publication',async conn=>{
    await context(conn,id,version())
    for (const actor of [account,member]) await assert.rejects(peer.query(
      'SELECT FROM sispace_state.accounts WHERE tenantid=$1 AND userid=$2 FOR UPDATE NOWAIT',
      [actor.tenantId,actor.userId]),{code:'55P03'})
  })
  // 正式目录禁止重建停用账号，此处只在临时库模拟账号换代。
  const reenable=async(user:string)=>assert.equal((await peer.query(
    "UPDATE sispace_state.accounts SET enabled=1,version=version+1 WHERE tenantId='north' AND userId=$1 AND enabled=0",
    [user])).rowCount,1)
  dir.disable(member)
  await sql.run(owner,'publication',async conn=>{
    assert.deepEqual((await context(conn,id,version())).audience,['owner'])
    await assert.rejects(peer.query("SELECT FROM sispace_state.accounts WHERE userid='reader' FOR UPDATE NOWAIT"),{code:'55P03'})
  })
  await reenable(member.userId)
  await assert.rejects(db.publication(owner,id,first,false,version()),stale)
  const second=await confirm()
  dir.disable(account)
  await reenable(account.userId)
  await assert.rejects(db.publication(owner,id,second,false,version()),stale)
  const last=await confirm()
  await db.publication(owner,id,last,false,version())
  dir.disable(account)
  await reenable(account.userId)
  await assert.rejects(db.publication(owner,id,last,true,version()),missing)
  await assert.rejects(db.publication(owner,id,last,false,version()),missing)
})

test('K2A / 正式表、索引及回执写入异常均整批回滚，原键未提交，现行段和草稿仍可核对',async t=>{
  const {freshUrl,fixtureOwner}=await import('./fresh.ts')
  const url=freshUrl(),admin=await fixtureOwner(url)
  const db=new PgWorkspace(url,async()=>({text:'摘录'}))
  t.after(async()=>{await Promise.all([db.close(),admin.end()])})
  const owner={tenantId:'north',userId:'owner'}
  const {id}=await db.createEmployee(owner,{name:'合成顾问',instructions:'摘录'})
  const publish=async(base:MaterialVersion):Promise<PublicationIntent>=>({...base,key:randomUUID(),action:'publish',
    confirmed:true,expanded:true,token:(await db.trial(owner,id,base,'蓝鲸津贴')).token})
  const original=await db.saveDraft(owner,id,{kind:'file',title,sections,classification:'ordinary'})
  await db.publication(owner,id,await publish(original),false)
  const old=await db.knowledge(owner,id)
  const base=(await db.library(owner,id)).materials[0]
  const draft=await db.saveDraft(owner,id,{base,kind:'annotation',classification:'restricted',graph})
  const intent=await publish(draft)
  await admin.query(`CREATE FUNCTION sispace.reject_change() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'synthetic rollback'; END $$`)
  for (const table of ['knowledge','knowledge_keys','publication_receipts']) {
    await admin.query('CREATE TRIGGER reject_change BEFORE INSERT ON sispace.'+table+
      ' FOR EACH ROW EXECUTE FUNCTION sispace.reject_change()')
    await assert.rejects(db.publication(owner,id,intent,false),/synthetic rollback/)
    await admin.query('DROP TRIGGER reject_change ON sispace.'+table)
    assert.equal((await db.publication(owner,id,intent,true)).committed,null)
    assert.deepEqual(await db.knowledge(owner,id),old)
    assert.equal((await db.library(owner,id)).materials[0].revision,draft.revision)
  }
  assert.equal((await db.publication(owner,id,intent,false)).committed,2)
})
