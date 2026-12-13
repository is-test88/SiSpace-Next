// 仅用于自动创建的合成验收环境。业务样本不使用模型、消息中继或外部调用。
import assert from 'node:assert/strict'
import {createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {createServer} from 'node:net'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Readable} from 'node:stream'
import {pipeline} from 'node:stream/promises'
import {BusinessActions} from '../../business/index.ts'
import {PrivateInbox, type Incoming} from '../../channels/index.ts'
import {Directory} from '../../identity/index.ts'
import {integrationsFrom} from '../../integrations/index.ts'
import {PgWorkspace} from '../publication-fixture.ts'
import {PostgresState} from '../../postgres/state.ts'

// 小型合成归档使用一次性密钥验证加密往返。生产归档由组织的备份与密钥系统持有。
export function seal(raw: Buffer, key: Buffer) {
  assert.ok(raw.length > 5 && raw.subarray(0,5).equals(Buffer.from('PGDMP')))
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm',key,iv)
  const data = Buffer.concat([cipher.update(raw),cipher.final()])
  return {iv,data,tag:cipher.getAuthTag()}
}

export function open(archive: ReturnType<typeof seal>, key: Buffer) {
  const cipher = createDecipheriv('aes-256-gcm',key,archive.iv)
  cipher.setAuthTag(archive.tag)
  return Buffer.concat([cipher.update(archive.data),cipher.final()])
}

export async function restoreArchive(archive: ReturnType<typeof seal>, key: Buffer,
  write: (raw: Buffer) => Promise<void>) {
  await write(open(archive,key))
}

export async function transfer(input: NodeJS.ReadableStream, output: NodeJS.WritableStream) {
  const chunks: Buffer[] = []
  let size = 0
  for await (const bytes of input) {
    size += bytes.length
    assert.ok(size <= 32 * 1024 * 1024)
    chunks.push(Buffer.from(bytes))
  }
  const key = randomBytes(32)
  try {
    const raw = Buffer.concat(chunks)
    await restoreArchive(seal(raw,key),key,async restored => {
      // 认证失败时绝不向 pg_restore 发送部分明文。断言也不打印数据。
      assert.ok(restored.equals(raw))
      await pipeline(Readable.from([restored]),output)
    })
  } finally { key.fill(0) }
}

const answer = '核对通过'
const record = '示例登记地点为松柏厅，入场依据参会规则。'
const ask = {requestId:'recovery-check',text:'登记地点'}
const branches = ['北区分公司','南区分公司']
const withdrawnAsk = {requestId:'recovery-withdrawn',text:'已撤回凭据'}
const unknownText = '合成开放接口结果未知'

async function checkReceipts(url: string, dir: Directory, store: PgWorkspace, db: PostgresState,
  actor: {tenantId:string;userId:string}, employeeId: string, mode:'seed'|'verify',isolated=false) {
  const user = dir.subject(actor)
  const count = {sends:0,executes:0,lookups:0}
  const inbox = new PrivateInbox(new PostgresState(url),store,{
    verify: raw => raw as Incoming, // 仅注入已经验签的合成入站事件。
    resolveHR: () => ({...user,role:'hr'}),
    async reply(message) {
      count.sends++
      return message.inReplyTo === 'sent-1' ? {status:'sent',receipt:'fixture-reply-1'} : {status:'unknown'}
    },
  })
  const operator = {...user,kind:'operator' as const}
  const actions = new BusinessActions(new PostgresState(url),() => operator.userId,async request => {
    count.executes++
    return request.target === 'completed' ? {status:'completed',receipt:'fixture-action-1'} : {status:'unknown'}
  },{
    authorize: () => 'fixture-lookup',
    async lookup(key) {
      count.lookups++
      assert.equal(key.id,unknownActionId)
      return {status:'not_found'}
    },
    verify: () => false,
  })
  let unknownActionId: string | undefined
  const directory = mkdtempSync(join(tmpdir(),'j1-receipts-'))
  let service: ReturnType<typeof integrationsFrom>
  try {
    const probe = createServer().listen(0,'127.0.0.1')
    await once(probe,'listening')
    const address = probe.address()
    await new Promise<void>(resolve => probe.close(() => resolve()))
    assert.ok(address && typeof address !== 'string')
    const {port} = address
    const file = join(directory,'grant.json')
    // 源和目标使用同一合成授权；实际配置与密钥不入库。
    const token = createHash('sha256').update('J1 fixture only').digest('base64url')
    writeFileSync(file,JSON.stringify([{id:'j1',organization:actor.tenantId,username:actor.userId,
      tokenSha256:createHash('sha256').update(token).digest('hex'),employees:[employeeId],
      expiresAt:new Date(Date.now()+3600000).toISOString(),mcp:false}]),{mode:0o600})
    service = integrationsFrom({SISPACE_INTEGRATIONS_FILE:file,
      SISPACE_INTEGRATIONS_PORT:String(port)},dir,store,() => new PostgresState(url))
    await service!.ready
    async function consult(requestId: string, text?: string, status = 200) {
      const route = 'http://127.0.0.1:'+port+'/v1/consultations'
      const result = await fetch(text === undefined ? route+'/'+requestId : route,{
        method:text === undefined ? 'GET' : 'POST',
        headers:{Authorization:'Bearer '+token,'Content-Type':'application/json',Connection:'close'},
        body:text === undefined ? undefined : JSON.stringify({requestId,employeeId,text}),
        signal:AbortSignal.timeout(10000),
      })
      assert.equal(result.status,status)
      return result.json()
    }
    const event = {kind:'private',tenantId:user.tenantId,employeeId,channel:'fixture',
      accountId:'bot',senderId:'hr',chatId:'private-1',text:ask.text} as const
    for (const messageId of ['sent-1','unknown-1']) {
      const status = messageId === 'unknown-1' ? 'review' : mode === 'seed' ? 'sent' : 'duplicate'
      assert.equal(await inbox.receive({...event,messageId}),status)
    }
    assert.deepEqual(db.prepare('SELECT state,receipt FROM inbox ORDER BY rowid').all(),[
      {state:'sent',receipt:'fixture-reply-1'},{state:'review',receipt:null},
    ])
    const done = {requestId:'j1-api-done',status:'done',text:answer}
    const unknown = {requestId:'j1-api-unknown',status:'review'}
    if (mode === 'seed') {
      assert.deepEqual(await consult(done.requestId,ask.text),done)
      const rejected = await consult(unknown.requestId,unknownText,502)
      assert.equal(rejected.error.status,502)
      assert.match(rejected.error.message,/用原标识查询结果.*勿换标识重发/)
    }
    const visible=isolated ? {requestId:done.requestId,status:'withdrawn'} : done
    assert.deepEqual(await consult(done.requestId),visible)
    assert.deepEqual(await consult(unknown.requestId),unknown)
    if (mode === 'verify') {
      assert.deepEqual(await consult(done.requestId,ask.text),visible)
      assert.deepEqual(await consult(unknown.requestId,unknownText),unknown)
    }
    assert.deepEqual(db.prepare('SELECT key,state FROM calls ORDER BY key').all(),[
      {key:done.requestId,state:'done'},{key:unknown.requestId,state:'review'},
    ])
    for (const target of ['completed','unknown']) {
      const completed = target === 'completed'
      if (mode === 'seed') {
        const draft = actions.submit({...user,employeeId,kind:'employee'},
          {operation:'fixture-record',target,content:'合成动作'})
        actions.confirm(operator,draft.id,{approved:true,digest:draft.digest})
        actions.request(operator,draft.id)
        assert.equal(await actions.execute(operator,draft.id),completed ? 'completed' : 'review')
      }
      const rows = db.prepare('SELECT id FROM actions WHERE target=$1').all(target)
      assert.equal(rows.length,1)
      const id = String(rows[0].id)
      const row = actions.read(operator,id)
      assert.equal(row.state,completed ? 'completed' : 'review')
      assert.equal(row.receipt,completed ? 'fixture-action-1' : null)
      assert.equal(row.reason,completed ? null : 'unknown')
      assert.throws(() => actions.read({...operator,tenantId:'other'},id),{code:'NOT_FOUND'})
      if (mode === 'verify') {
        if (!completed) unknownActionId = id
        const result = await actions.reconcile(operator,id)
        assert.equal(result.result,completed ? 'already_completed' : 'not_found')
        await assert.rejects(actions.execute(operator,id),{code:'INVALID_STATE'})
      }
    }
    assert.equal(db.prepare('SELECT count(*) AS n FROM actions').get()?.n,2)
    assert.deepEqual(count,mode === 'seed' ? {sends:2,executes:2,lookups:0} : {sends:0,executes:0,lookups:1})
  } finally {
    await service?.close()
    inbox.close()
    actions.close()
    rmSync(directory,{recursive:true,force:true})
  }
}

// 恢复后在停服窗口收紧状态。本演练仅匹配指定合成账号，条件不符时回滚。
function suspend(db: PostgresState, tenant: string) {
  db.write(() => {
    assert.equal(db.prepare("DELETE FROM sessions WHERE tenantId=$1 AND userId='fixture'").run(tenant).changes,1)
    assert.equal(db.prepare(`UPDATE schedules SET nextAt=NULL, version=version+1
      WHERE tenantId=$1 AND userId='fixture' AND nextAt IS NOT NULL`).run(tenant).changes,1)
    assert.equal(db.prepare(`UPDATE schedule_runs SET state='review',reason='恢复后待人工核对'
      WHERE state='running' AND task IN (SELECT id FROM schedules WHERE tenantId=$1 AND userId='fixture')`)
      .run(tenant).changes,1)
  })
}

export async function sample(url: string, mode:'seed'|'verify', tenantId = 'north', subject = 'fixture-01',
  oldSession?: string, sanitized = false) {
  const actor = {tenantId,userId:'fixture'}
  const db = new PostgresState(url)
  const dir = new Directory(db)
  let calls = 0
  const store = new PgWorkspace(url,async input => {
    calls++
    if (input.text === unknownText) throw Error('合成结果未知')
    return {text:answer}
  })
  try {
    const sessions = () => db.prepare("SELECT count(*) AS n FROM sessions WHERE tenantId=$1 AND userId='fixture'")
      .get(tenantId)?.n
    if (mode==='verify') {
      if (!sanitized) {
        if (oldSession) assert.deepEqual(dir.session(oldSession)?.actor,actor)
        suspend(db,tenantId)
      }
      if (oldSession) assert.equal(dir.session(oldSession),null)
    }
    assert.equal(sessions(),0)
    const secret = dir.loginFederated('https://login.example.org',subject)
    assert.deepEqual(dir.session(secret)?.actor,actor)
    assert.equal(sessions(),1)
    const user = dir.subject(actor)
    const outsider = dir.subject({...actor,tenantId:'south'})
    const context = {directory:dir,workspace:store,verify:()=>{},authorized:()=>true,actor,user,
      path:'',signal:new AbortController().signal,method:'GET',body:{}}
    if (mode==='seed') {
      assert.equal((await store.employees(user)).length,0)
      const {id} = await store.createEmployee(user,{name:'合成顾问',instructions:'仅使用示例资料'})
      const old = await store.addKnowledge(user,id,{title:ask.text,content:'原地点'})
      const [updated] = await store.replaceKnowledge(user,id,old.id,ask.text,{content:record})
      await store.publishGraph(user,id,updated.id,{version:1,confirmed:true,facts:[
        {part:1,subject:'入场',relation:'governedBy',object:'参会规则',quote:'入场依据参会规则。',aliases:['进场']},
      ]})
      const facts = branches.map((scope,i) => {
        const object = i ? '调入函' : '调出单'
        return {part:i+1,scope,subject:'调动办法',relation:'requires',object,aliases:['调岗规定'],
          quote:scope + '调动办法要求提交' + object + '。'}
      })
      const [first] = await store.importKnowledge(user,id,'调动资料',facts.map(f=>f.quote))
      await store.publishGraph(user,id,first.id,{version:1,confirmed:true,facts})
      await store.turn(user,{...ask,employeeId:id})
      const withdrawn = await store.addKnowledge(user,id,{title:withdrawnAsk.text,content:'撤回前的合成正文。'})
      const archived = await store.turn(user,{...withdrawnAsk,employeeId:id})
      assert.deepEqual(archived.messages[1].sources.map(source => source.id),[withdrawn.id])
      await store.revokeKnowledge(user,id,withdrawn.id)
      const task = (await dir.schedules.handle({...context,method:'POST',body:{
        name:'核对',employeeId:id,prompt:ask.text,repeat:'daily',time:'10:30',requestId:'create',
      }})).tasks[0]
      await dir.schedules.handle({...context,method:'POST',path:'/'+task.id+'/enable',body:{version:task.version}})
      const now = Date.now()
      assert.equal(db.prepare('UPDATE schedules SET nextAt=$1 WHERE id=$2').run(now-1000,task.id).changes,1)
      db.prepare(`INSERT INTO schedule_runs(id,task,slot,deadline,kind,state)
        VALUES ($1,$2,$3,$4,'auto','running')`).run(randomUUID(),task.id,now,now+150000)
    }
    const employees = await store.employees(user)
    assert.equal(employees.length,1)
    const employeeId = employees[0].id
    const sources = await store.knowledge(user,employeeId)
    const document = sources.find(s=>s.title===ask.text)
    if (sanitized) {
      assert.deepEqual(sources,[])
      const library=await store.library(user,employeeId)
      assert.equal(library.materials.filter(m=>m.versions.some(v=>v.pending)).length,2)
    } else {
      assert.ok(document)
      assert.equal(document.edition,3)
      assert.equal(document.graph?.facts[0].aliases[0],'进场')
    }
    assert.ok(!sources.some(source => source.title === withdrawnAsk.text))
    const histories = async () => Promise.all((await store.conversations(user))
      .map(thread => store.history(user,thread.id)))
    const before = await histories()
    const chat = await store.turn(user,{...ask,employeeId})
    assert.ok(before.some(thread => thread.id === chat.id))
    const withdrawn = before.find(thread => thread.messages[0].text === withdrawnAsk.text)
    assert.ok(withdrawn)
    assert.equal(withdrawn.messages[1].redacted,true)
    assert.deepEqual(withdrawn.messages[1].sources,[])
    if (sanitized) {
      assert.equal(chat.messages[1].redacted,true)
      assert.deepEqual(chat.messages[1].sources,[])
    } else {
      assert.equal(chat.messages[1].text,answer)
      assert.equal(chat.messages[1].sources[0].content,record)
    }
    assert.equal(calls,mode==='seed'?2:0)
    assert.equal((await store.employees(outsider)).length,0)
    await assert.rejects(store.history(outsider,chat.id),{status:404})
    const tasks = (await dir.schedules.handle(context)).tasks
    assert.equal(tasks.length,1)
    assert.equal(tasks[0].employeeId,employeeId)
    assert.equal(tasks[0].nextAt===null,mode==='verify')
    assert.equal(tasks[0].runs[0].state,mode==='verify'?'review':'running')
    await checkReceipts(url,dir,store,db,actor,employeeId,mode,sanitized)
    const after = await histories()
    assert.equal(after.length,4)
    assert.equal(after.reduce((total,thread) => total+thread.messages.length,0),10)
    assert.equal(calls,mode==='seed'?6:0)
    if (mode==='verify') {
      assert.deepEqual(after,before)
      await dir.schedules.tick(dir,store,new AbortController().signal)
      const paused = (await dir.schedules.handle(context)).tasks[0]
      assert.deepEqual(paused.runs,tasks[0].runs)
      assert.equal(calls,0)
      // 别名只在图谱标注中存在，不能靠标题、原文关键词或既有回答回放通过。
      const fresh = await store.turn(user,{employeeId,text:'进场',requestId:'restored-graph-lookup'})
      assert.equal(calls,1)
      if (sanitized) {
        assert.deepEqual(fresh.messages[1].sources,[])
        const again=new PgWorkspace(url,async()=>({text:'合成回答'}))
        try {
          assert.deepEqual(await again.knowledge(user,employeeId),[])
          assert.equal((await again.history(user,chat.id)).messages[1].redacted,true)
          await assert.rejects(again.turn(user,{employeeId,text:'【范围：南区分公司】调岗规定要带什么材料？',requestId:'isolated'}),{code:'KNOWLEDGE_AMBIGUOUS'})
        } finally {await again.close()}
        dir.logout(secret)
        return secret
      }
      assert.ok(document)
      assert.deepEqual(fresh.messages[1].sources.map(s=>s.id),[document.id])
      // 同文档不同范围的两段，恢复后仍先澄清，再只取选中范围的一段。
      const query = {employeeId,text:'调岗规定要带什么材料？',requestId:'restored-scope'}
      await assert.rejects(store.turn(user,query),{status:409,code:'KNOWLEDGE_AMBIGUOUS'})
      assert.equal(calls,1)
      const scoped = await store.turn(user,{...query,requestId:'restored-south',text:'【范围：南区分公司】'+query.text})
      const south = sources.find(s=>s.graph?.facts[0].scope===branches[1])
      assert.ok(south)
      assert.deepEqual(scoped.messages[1].sources,[{id:south.id,title:south.title,content:south.content}])
      assert.match(south.content,/调入函/)
      assert.equal(calls,2)
      dir.logout(secret)
      console.log('恢复回读通过：原键生成 0，私聊补发 0，动作执行 0，未知动作只读查账 1，排程新增 0。另验证两次显式合成检索。')
    }
    return secret
  } finally {
    dir.close()
    await store.close()
  }
}

if (import.meta.main) {
  process.umask(0o077)
  const mode = process.argv[2]
  try {
    assert.equal(process.argv.length,3)
    if (mode==='transfer') {
      await transfer(process.stdin,process.stdout)
    } else {
      assert.ok(mode==='seed'||mode==='verify')
      const config = JSON.parse(readFileSync('/run/sispace/enterprise.json','utf8'))
      assert.ok(config.SISPACE_OIDC_CLIENT_ID==='synthetic' && config.SISPACE_OIDC_CLIENT_SECRET==='fixture-only' &&
        config.SISPACE_OIDC_ISSUER==='https://login.example.org' &&
        /^postgresql:\/\/sispace_app:[a-f0-9]{64}@localhost\/sispace\?host=%2Fvar%2Frun%2Fpostgresql$/.test(config.SISPACE_DATABASE_URL))
      await sample(config.SISPACE_DATABASE_URL,mode)
    }
  } catch {
    console.error('合成数据恢复验收失败，请检查身份、工作区、授权和恢复记录。')
    process.exitCode=1
  }
}
