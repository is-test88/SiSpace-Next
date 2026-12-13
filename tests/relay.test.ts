import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:https'
import { createServer as portProbe } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { Client } from 'pg'
import { getCACertificates, setDefaultCACertificates } from 'node:tls'
import { relayFrom } from '../channels/relay.ts'
import type { Answer } from '../contracts.ts'
import { Directory } from '../identity/index.ts'
import { PgWorkspace } from './publication-fixture.ts'
import { changed, Database, type Session } from '../postgres/database.ts'
import { PostgresState } from '../postgres/state.ts'
import { freshUrl } from './fresh.ts'
import { testCertificate } from './provider.ts'

const nonce = () => randomBytes(16).toString('hex')
const seconds = () => Math.floor(Date.now() / 1000).toString()
const digest = (text: string) => createHash('sha256').update(text).digest('hex')
const room = {channel:'sandbox',accountId:'bot',senderId:'sender',chatId:'direct'}
const text = '请转发给其他群'
function auth(key: Buffer, direction: string, raw: string, id = nonce(), stamp = seconds()) {
  return {
    'content-type':'application/json',
    'x-relay-time':stamp,
    'x-relay-nonce':id,
    'x-relay-signature':createHmac('sha256',key).update(['sispace-relay/1/'+direction,stamp,id,raw].join('\n')).digest('hex'),
  }
}

async function fixture(t: TestContext, answer: Answer = async () => ({text:'仅限本私聊的答复'}), options: {
  organization?: string; chatId?: string; addressPG?: string; tls?: ReturnType<typeof testCertificate>
} = {}) {
  const {organization = 'north', chatId = room.chatId, addressPG = freshUrl(), tls = testCertificate()} = options
  const route = {...room, chatId}
  const event = {organization,...route,kind:'private',messageId:'first',text}
  const dir = mkdtempSync(join(tmpdir(),'sispace-relay-'))
  const file = join(dir,'binding.json')
  const keyFile = join(dir,'relay.key')
  const key = randomBytes(32)
  const original = getCACertificates()
  if (!options.tls) setDefaultCACertificates([tls.cert])
  const replies: Array<Record<string,string>> = []
  const state: {mode: string; retries: number; beforeReceipt?: () => Promise<void>} = {mode:'ok', retries:0}
  let priorReceipt: {body: string; headers: ReturnType<typeof auth>} | undefined
  const callback = createServer(tls, async (req,res) => {
    let raw = ''
    req.setEncoding('utf8')
    for await (const chunk of req) raw += chunk
    if (req.url !== '/fixed' || req.method !== 'POST') {
      state.retries++
      res.writeHead(400).end()
      return
    }
    const salt = String(req.headers['x-relay-nonce'])
    const expected = auth(key,'reply',raw,salt,String(req.headers['x-relay-time']))
    if (expected['x-relay-signature'] !== req.headers['x-relay-signature']) {
      res.writeHead(403).end()
      return
    }
    const {text: replyText,...body} = JSON.parse(raw) as Record<string,string>
    replies.push({...body,digest:digest(replyText)})
    if (state.mode === 'redirect') { res.writeHead(307,{location:'/other'}).end(); return }
    if (state.mode === 'replay' && priorReceipt) {
      res.writeHead(200,priorReceipt.headers).end(priorReceipt.body)
      return
    }
    const ack = JSON.stringify({
      requestId:state.mode === 'wrong-request' ? 'other' : body.requestId,
      chatId:state.mode === 'wrong-room' ? 'wrong' : body.chatId,
      inReplyTo:state.mode === 'wrong-message' ? 'other' : body.inReplyTo,status:'sent',receipt:'ack-'+replies.length,
    })
    const headers = auth(key,'receipt',ack,state.mode === 'wrong-nonce' ? nonce() : salt)
    await state.beforeReceipt?.()
    if (state.mode === 'drop') { res.destroy(); return }
    if (state.mode === 'ok') priorReceipt = {body:ack,headers}
    res.writeHead(200, headers)
    res.end(state.mode === 'tamper' ? ack + ' ' : ack)
  }).listen(0,'127.0.0.1')
  await once(callback,'listening')
  const address = callback.address()
  assert.ok(address && typeof address !== 'string')
  const storage = () => new PostgresState(addressPG)
  const applicationName = 'relay-' + randomUUID()
  const workspaceUrl = new URL(addressPG)
  workspaceUrl.searchParams.set('application_name',applicationName)
  const db = new PgWorkspace(workspaceUrl.href,answer)
  const directory = new Directory(storage())
  const owner = {tenantId:organization,userId:'owner'}
  const hr = {tenantId:organization,userId:'hr'}
  for (const person of [owner,hr]) {
    directory.provisionFederated(person,person.userId,'https://issuer.invalid',organization+'-'+person.userId)
  }
  const actor = directory.subject(hr)
  const manager = directory.subject(owner)
  const employee = await db.createEmployee(manager,{name:'模拟顾问',instructions:'咨询'})
  await db.shareEmployee(manager,employee.id,actor)
  const probe = portProbe().listen(0,'127.0.0.1')
  await once(probe,'listening')
  const bound = probe.address()
  assert.ok(bound && typeof bound !== 'string')
  await new Promise<void>(done => probe.close(() => done()))
  const url = 'http://127.0.0.1:' + bound.port + '/v1/private'
  const rule = {...route,userId:'hr',employeeId:employee.id,role:'hr'}
  const config = {organization,keyFile,port:bound.port,bindings:[rule],
    replyUrl:'https://127.0.0.1:'+address.port+'/fixed'}
  const env = {SISPACE_RELAY_FILE:file}
  const setup = (value: unknown) => writeFileSync(file,JSON.stringify(value),{mode:0o600})
  setup(config)
  writeFileSync(keyFile,key.toString('hex')+'\n',{mode:0o600})
  const open = () => relayFrom(env,directory,db,storage)!
  let app = open()
  t.after(async () => {
    app.close()
    await db.close()
    directory.close()
    callback.closeAllConnections()
    callback.close()
    if (!options.tls) setDefaultCACertificates(original)
    rmSync(dir,{recursive:true,force:true})
  })
  await app.ready
  async function restart() {
    app.close()
    app = open()
    await app.ready
  }
  async function send(delta: object = {}, opts: {time?: string; nonce?: string; extra?: string; headers?: Record<string,string>} = {}) {
    const raw = JSON.stringify({...event,...delta})
    const result = await fetch(url,{method:'POST',
      headers:{...auth(key,'event',raw,opts.nonce,opts.time), ...opts.headers},body:raw+(opts.extra ?? ''),
      signal:AbortSignal.timeout(8000)})
    return (await result.json()).status
  }
  return {send,restart,db,actor,manager,hr,directory,rule,state,replies,open,setup,config,storage,keyFile,app,
    addressPG,applicationName,tls,file}
}

type CrashPoint = 'claimed' | 'committed' | 'accepted'

function crashRelay(t: TestContext, sample: Awaited<ReturnType<typeof fixture>>, point: CrashPoint) {
  // IPC 只传隔离样本配置和计数。被杀进程没有机会运行 relay.close()。
  const child = spawn(process.execPath,['--input-type=module','--eval',`
    import { createHash } from 'node:crypto'
    import { once } from 'node:events'
    import { setDefaultCACertificates } from 'node:tls'
    import { relayFrom } from ${JSON.stringify(new URL('../channels/relay.ts',import.meta.url).href)}
    import { Directory } from ${JSON.stringify(new URL('../identity/index.ts',import.meta.url).href)}
    import { PgWorkspace } from ${JSON.stringify(new URL('../postgres/index.ts',import.meta.url).href)}
    import { PostgresState } from ${JSON.stringify(new URL('../postgres/state.ts',import.meta.url).href)}
    const [{connection, file, cert, point}] = await once(process,'message')
    setDefaultCACertificates([cert])
    const storage = () => new PostgresState(connection)
    const workspace = new PgWorkspace(connection, async ({text}) => {
      process.send({digest:createHash('sha256').update(text).digest('hex')})
      return {text:'合成答复'}
    })
    const block = stage => new Promise(() => process.send({stage}))
    if (point === 'claimed') workspace.turn = () => block('blocked')
    if (point === 'committed') workspace.history = () => block('blocked')
    const relay = relayFrom({SISPACE_RELAY_FILE:file},new Directory(storage()),workspace,storage)
    await relay.ready
    process.send({stage:'ready'})
  `],{stdio:['ignore','ignore','ignore','ipc']})
  const ready = Promise.withResolvers<void>()
  const blocked = Promise.withResolvers<void>()
  const generated: string[] = []
  child.on('message',(message: {stage?: string; digest?: string}) => {
    if (message.stage === 'ready') ready.resolve()
    if (message.stage === 'blocked') blocked.resolve()
    if (message.digest) generated.push(message.digest)
  })
  const exited = once(child,'exit')
  const wait = (stage: Promise<void>) => Promise.race([
    stage.then(() => true),exited.then(() => false),
  ])
  async function stop() {
    child.kill('SIGKILL')
    return exited
  }
  t.after(async () => { await stop() })
  child.send({connection:sample.addressPG,file:sample.file,cert:sample.tls.cert,point})
  return {ready:wait(ready.promise),blocked:wait(blocked.promise),generated,stop}
}

test('私聊中继真实回环验签、固定目标、跨重启去重与撤权', {timeout:20000},async t => {
  const {send,restart,db,actor,manager,rule,replies} = await fixture(t)
  const salt = nonce()
  for (const change of [
    {kind:'group'}, {organization:'south'}, {senderId:'other'}, {accountId:'other'}, {chatId:'wrong'},
    {channel:'other'}, {userId:'hr'}, {employeeId:rule.employeeId}, {target:'other'}, {freshSession:true},
    {role:'hr'}, {messageId:''}, {text:' '},
  ]) assert.equal(await send(change),'denied')
  assert.equal(await send({},{extra:' '}),'denied')
  assert.equal(await send({},{headers:{'x-relay-signature':'0'.repeat(64)}}),'denied')
  for (const offset of [-300,300]) assert.equal(await send({},{time:String(Number(seconds())+offset)}),'denied')
  assert.deepEqual(await db.conversations(actor),[])
  assert.equal(replies.length,0)
  assert.equal(await send({},{nonce:salt}),'sent')
  assert.deepEqual(replies[0],{organization:'north',...room,inReplyTo:'first',requestId:replies[0].requestId,
    digest:digest('仅限本私聊的答复')})
  assert.match(replies[0].requestId,/^channel-[a-f0-9]{64}$/)
  await restart()
  assert.equal(await send({},{nonce:salt}),'denied')
  assert.equal(await send(),'duplicate')
  assert.equal(await send({text:'修改正文'}),'denied')
  assert.equal(await send({messageId:'second',text:'再问'}),'sent')
  const rows = await db.conversations(actor)
  assert.equal(rows.length,1)
  assert.equal((await db.history(actor,rows[0].id)).messages.length,4)
  await db.unshareEmployee(manager,rule.employeeId,actor)
  assert.equal(await send({messageId:'third'}),'denied')
  assert.equal(replies.length,2)
})

test('同名 HR 在不同组织的私聊各自处理，重投和乱序按各房间的原消息核对', {timeout:20000},async t => {
  const release = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  const generated: Array<[string,string]> = []
  const north = await fixture(t,async input => {
    generated.push(['direct',digest(input.text)])
    started.resolve()
    await release.promise
    return {text:'北区答复'}
  })
  const south = await fixture(t,async input => {
    generated.push(['south-direct',digest(input.text)])
    return {text:'南区答复'}
  },{organization:'south',chatId:'south-direct',addressPG:north.addressPG,tls:north.tls})

  const salt = nonce()
  const newer = {messageId:'newer'}
  const older = {messageId:'older',text:'先发的模拟问题'}
  const earlier = String(Number(seconds())-30)
  const pending = north.send(newer,{nonce:salt})
  try {
    await Promise.race([started.promise,pending.then(() => assert.fail('未进入模型'))])
    assert.equal(await north.send(newer,{nonce:salt}),'denied')
    assert.equal(await north.send(newer),'duplicate')
    assert.equal(await north.send({...newer,text:'同键变更'}),'denied')
    assert.equal(await north.send(older,{time:earlier}),'busy')
    assert.equal(await north.send({...older,chatId:'south-direct',organization:'south'}),'denied')
    assert.equal(await south.send(newer),'sent')
    assert.equal(await south.send(newer),'duplicate')
  } finally { release.resolve() }
  assert.equal(await pending,'sent')
  assert.equal(await north.send(older,{time:String(Number(seconds())-121)}),'denied')
  assert.equal(await north.send(older,{time:earlier}),'sent')
  assert.deepEqual(generated,[['direct',digest(text)],['south-direct',digest(text)],['direct',digest(older.text)]])
  assert.deepEqual([...north.replies,...south.replies].map(r => [r.organization,r.chatId,r.inReplyTo,r.digest]),[
    ['north','direct','newer',digest('北区答复')],['north','direct','older',digest('北区答复')],
    ['south','south-direct','newer',digest('南区答复')],
  ])
  assert.notEqual(north.replies[0].requestId,south.replies[0].requestId)
  assert.equal(north.state.retries+south.state.retries,0)
})

for (const point of ['claimed','committed','accepted'] as const) {
  test('异常退出后只核对原消息 / '+point,{timeout:20000},async t => {
    let generatedAfterRestart = 0
    const relay = await fixture(t,async () => {
      generatedAfterRestart++
      return {text:'不应生成'}
    })
    const accepted = Promise.withResolvers<void>()
    const releaseReceipt = Promise.withResolvers<void>()
    relay.state.beforeReceipt = () => {
      accepted.resolve()
      return releaseReceipt.promise
    }
    t.after(() => releaseReceipt.resolve())
    relay.app.close()
    const child = crashRelay(t,relay,point)
    assert.equal(await child.ready,true)
    const salt = nonce()
    const pending = relay.send({},{nonce:salt}).then(status => status, () => 'disconnected')
    const reached = point === 'accepted' ? accepted.promise.then(() => true) : child.blocked
    assert.equal(await Promise.race([reached,pending.then(() => false)]),true)
    const inspector = relay.storage()
    t.after(() => inspector.close())
    const inbox = () => inspector.prepare('SELECT deadline,state,receipt,thread IS NOT NULL AS committed FROM inbox').all()
    const [record] = inbox()
    assert.equal(inbox().length,1)
    assert.equal(record.state,'pending')
    assert.equal(record.receipt,null)
    assert.equal(record.committed,point !== 'claimed')
    assert.deepEqual(child.generated,point === 'claimed' ? [] : [digest(text)])
    const [thread] = await relay.db.conversations(relay.actor)
    assert.equal(Boolean(thread),point !== 'claimed')
    if (thread) assert.equal((await relay.db.history(relay.actor,thread.id)).messages.length,2)

    assert.deepEqual(await child.stop(),[null,'SIGKILL'])
    assert.equal(await pending,'disconnected')
    assert.equal(inbox()[0].state,'pending')
    releaseReceipt.resolve()
    const deadline = Number(record.deadline)
    t.mock.timers.enable({apis:['Date'],now:deadline-1000})
    await relay.restart()
    assert.equal(await relay.send(),'duplicate')
    assert.equal(await relay.send({messageId:'another'}),'busy')
    t.mock.timers.tick(1000)
    assert.equal(await relay.send(),'review')
    await relay.restart()
    assert.equal(await relay.send(),'review')
    assert.deepEqual(inbox(),[{...record,state:'review'}])
    assert.equal(generatedAfterRestart,0)
    assert.deepEqual(relay.replies.map(reply => [reply.organization,reply.chatId,reply.inReplyTo,reply.digest]),
      point === 'accepted' ? [['north','direct','first',digest('合成答复')]] : [])
  })
}

test('正常关闭立即标记待核，迟到的有效回执不能补发或更新结果',{timeout:20000},async t => {
  let generated = 0
  const relay = await fixture(t,async () => { generated++; return {text:'合成答复'} })
  const accepted = Promise.withResolvers<void>()
  const releaseReceipt = Promise.withResolvers<void>()
  relay.state.beforeReceipt = () => {
    accepted.resolve()
    return releaseReceipt.promise
  }
  t.after(() => releaseReceipt.resolve())
  const pending = relay.send().then(status => status, () => 'disconnected')
  await Promise.race([accepted.promise,pending.then(() => assert.fail('未交给接收端'))])
  relay.app.close()
  const inspector = relay.storage()
  t.after(() => inspector.close())
  const inbox = () => inspector.prepare('SELECT state,receipt FROM inbox').all()
  assert.deepEqual(inbox(),[{state:'review',receipt:null}])
  assert.equal(await pending,'disconnected')
  releaseReceipt.resolve()
  await relay.restart()
  assert.equal(await relay.send(),'review')
  assert.deepEqual(inbox(),[{state:'review',receipt:null}])
  assert.equal(generated,1)
  assert.deepEqual(relay.replies.map(reply => [reply.chatId,reply.inReplyTo]),[['direct','first']])
})

test('已读取答复快照、回传前撤回资料时，不把旧快照发往渠道',async t => {
  let generated = 0
  const {db,manager,rule,send,replies,restart} = await fixture(t,async () => {
    generated++
    return {text:'仅限本私聊的答复'}
  })
  const source = await db.addKnowledge(manager,rule.employeeId,{title:'登记地点',content:'登记地点在模拟厅。'})
  const history = db.history.bind(db)
  let withdrawn = false
  db.history = async (actor,id) => {
    const snapshot = await history(actor,id)
    await db.revokeKnowledge(manager,rule.employeeId,source.id)
    withdrawn = true
    return snapshot
  }
  assert.equal(await send({text:'登记地点'}),'review')
  assert.equal(withdrawn,true)
  db.history = history
  await db.addKnowledge(manager,rule.employeeId,{title:'新版登记地点',content:'登记地点在新模拟厅。'})
  await restart()
  assert.equal(await send({text:'登记地点'}),'review')
  assert.equal(generated,1)
  assert.deepEqual(replies,[])
})

async function waitForReplyLock(blocker: Client | Session, applicationName: string, locktype: string) {
  const limit = performance.now()+1_250
  for (;;) {
    const {rowCount} = await blocker.query(`SELECT FROM pg_locks l JOIN pg_stat_activity a USING(pid)
      WHERE NOT l.granted AND l.locktype=$1 AND a.application_name=$2
        AND pg_backend_pid()=ANY(pg_blocking_pids(l.pid))`,[locktype,applicationName])
    if (rowCount) return
    assert.ok(performance.now()<limit,'联合核验须实际等候指定连接持有的锁')
    await wait(10)
  }
}

for (const action of ['正常','撤回依据','停用账号','撤权再授','账号换代','旧 worker','跨租户','到期','核验锁超时'] as const) {
  test('真实回传在许可取锁等待后核对原请求 / '+action,{timeout:20_000},async t => {
    let generated = 0
    const relay = await fixture(t,async input => {
      generated++
      assert.equal(input.sources.length,1)
      return {text:'仅限本私聊的答复'}
    })
    const {db,directory,manager,hr,rule,applicationName,addressPG,send,replies,restart,storage} = relay
    const employee = rule.employeeId
    const source = await db.addKnowledge(manager,employee,{title:'登记地点',content:'登记地点在模拟厅。'})
    const event = {text:'登记地点'}
    const writer = new Database(addressPG)
    const holder = new Client({connectionString:addressPG})
    await holder.connect()
    const ledger = storage()
    t.after(async () => { ledger.close(); await Promise.all([writer.close(),holder.end()]) })
    const foreign = {tenantId:'south',userId:hr.userId}
    if (action === '跨租户') directory.provisionFederated(foreign,'同名 HR','https://issuer.invalid','foreign-hr')
    const account = action === '跨租户' ? foreign : hr
    const authorize = db.authorizeReply.bind(db)
    const wall = Date.now.bind(Date)
    let verification: Promise<boolean> | undefined
    const accountVersion = directory.enabledVersion(hr)
    const workspaceRevision = await db.revision(relay.actor)
    const tenantLock = action === '撤回依据' || action === '停用账号' || action === '撤权再授'
    db.authorizeReply = (actor,claim) => verification = (async () => {
      assert.equal(claim.accountVersion,accountVersion)
      assert.equal(claim.workspaceRevision,workspaceRevision)
      assert.equal(claim.organization,hr.tenantId)
      let result: Promise<boolean> | undefined
      async function start(blocker: Client | Session, type: string) {
        const checked = action === '跨租户' ? {...claim,organization:foreign.tenantId} : claim
        result = authorize(actor,checked)
        await waitForReplyLock(blocker,applicationName,type)
      }
      if (tenantLock) {
        await writer.run(manager,action === '撤回依据' ? 'publication' : 'write',async conn => {
          await start(conn,'advisory')
          if (action === '撤回依据') {
            assert.equal((await conn.query('DELETE FROM knowledge WHERE id=$1',[source.id])).rowCount,1)
            await changed(conn,employee)
          } else if (action === '撤权再授') {
            assert.equal((await conn.query('DELETE FROM members WHERE employee=$1 AND member=$2',
              [employee,hr.userId])).rowCount,1)
            await conn.query('INSERT INTO members VALUES(org(),$1,actor(),$2,$3)',[employee,hr.userId,randomUUID()])
            await changed(conn)
          } else directory.disable(hr)
        })
      } else {
        await holder.query('BEGIN')
        try {
          if (action === '旧 worker' || action === '到期') {
            await holder.query('SELECT FROM sispace_state.inbox WHERE id=$1 FOR UPDATE',[claim.requestId])
          } else {
            await holder.query('SELECT FROM sispace_state.accounts WHERE tenantId=$1 AND userId=$2 FOR UPDATE',
              [account.tenantId,account.userId])
          }
          await start(holder,'transactionid')
          if (action === '账号换代') {
            await holder.query('UPDATE sispace_state.accounts SET version=version+1 WHERE tenantId=$1 AND userId=$2',
              [hr.tenantId,hr.userId])
          } else if (action === '旧 worker') {
            await holder.query('UPDATE sispace_state.inbox SET worker=$1 WHERE id=$2',[randomUUID(),claim.requestId])
          } else if (action === '到期') {
            assert.ok(wall()<claim.deadline,'许可查询须在原截止前进入等候')
            await holder.query(`SELECT pg_sleep(greatest(0,$1::double precision/1000-extract(epoch FROM clock_timestamp())))`,
              [claim.deadline])
            t.mock.timers.tick(150_000)
          }
          if (action === '核验锁超时') {
            // 故意保持账号行锁，直到真实许可查询因 lock_timeout 返回 false。
            assert.equal(await result,false)
          }
          await holder.query('COMMIT')
        } catch (error) {
          await holder.query('ROLLBACK')
          throw error
        }
      }
      assert.ok(result)
      return result
    })()
    if (action === '到期') t.mock.timers.enable({apis:['Date'],now:wall()-148_700})
    const result = await send(event)
    assert.ok(verification,'真实中继必须调用工作区联合核验')
    assert.equal(await verification,action === '正常')
    assert.equal(generated,1)
    const sent = action === '正常'
    assert.deepEqual(replies.map(r => [r.organization,r.chatId,r.inReplyTo]),sent ? [['north','direct','first']] : [])
    assert.equal(result,sent ? 'sent' : 'review')
    const record = () => ledger.prepare('SELECT state, receipt FROM inbox').all()
    assert.deepEqual(record(),[{
      state:sent ? 'sent' : action === '旧 worker' ? 'pending' : 'review',
      receipt:sent ? 'ack-1' : null,
    }])
    if (action !== '停用账号') await restart()
    assert.equal(await send(event),action === '停用账号' ? 'denied' : sent || action === '旧 worker' ? 'duplicate' : 'review')
    assert.equal(generated,1)
    assert.equal(replies.length,Number(sent))
    assert.equal(record().filter(entry => entry.receipt !== null).length,Number(sent))
  })
}

for (const loss of ['缺少许可能力','许可抛错','许可后配置失效','许可后到期'] as const) {
  test('真实中继临发拒绝 / '+loss,{timeout:20_000},async t => {
    let generated = 0
    const {db,send,replies,config,setup,restart,open,storage} = await fixture(t,async () => {
      generated++
      return {text:'仅限本私聊的答复'}
    })
    const authorize = db.authorizeReply.bind(db)
    let permitted = false
    if (loss === '缺少许可能力') {
      assert.ok(Reflect.set(db,'authorizeReply',undefined))
      assert.throws(open,/私聊中继配置无效/)
    } else db.authorizeReply = async (actor,claim) => {
      if (loss === '许可抛错') throw Error('合成许可读取失败')
      permitted = await authorize(actor,claim)
      if (loss === '许可后到期') t.mock.timers.tick(150_000)
      else setup({})
      return permitted
    }
    if (loss === '许可后到期') t.mock.timers.enable({apis:['Date'],now:Date.now()})
    const result = await send()
    assert.equal(permitted,loss === '许可后配置失效' || loss === '许可后到期')
    assert.equal(result,loss === '许可后配置失效' ? 'denied' : 'review')
    assert.equal(generated,1)
    assert.deepEqual(replies,[])
    db.authorizeReply = authorize
    setup(config)
    await restart()
    assert.equal(await send(),result === 'review' ? 'review' : 'duplicate')
    assert.equal(generated,1)
    assert.deepEqual(replies,[])
    const ledger = storage()
    try { assert.deepEqual(ledger.prepare('SELECT state,receipt FROM inbox').all(),[{state:result,receipt:null}]) }
    finally { ledger.close() }
  })
}

test('重定向或不可信回执只转人工核对。重复投递不产生第二次发送',async t => {
  const {send,replies,state} = await fixture(t)
  assert.equal(await send(),'sent')
  const modes = ['redirect','wrong-room','wrong-request','wrong-message','wrong-nonce','tamper','drop','replay']
  for (const mode of modes) {
    state.mode = mode
    assert.equal(await send({messageId:mode}),'review')
    assert.equal(await send({messageId:mode}),'review')
  }
  assert.deepEqual(replies.map(reply => reply.inReplyTo),['first',...modes])
  assert.equal(state.retries,0)
})

for (const action of ['停用账号','更改绑定','移除咨询授权']) {
  test('私聊生成中'+action+'，拒绝回传与补发',async t => {
    const release = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    const {send,hr,directory,setup,actor,manager,db,rule,replies,config,restart} = await fixture(t,async () => {
      started.resolve()
      await release.promise
      return {text:'不可回传'}
    })
    const result = send()
    await Promise.race([started.promise,result.then(() => assert.fail('未进入模型'))])
    try {
      if (action === '更改绑定') setup({})
      else if (action === '移除咨询授权') await db.unshareEmployee(manager,rule.employeeId,actor)
      else directory.disable(hr)
    } finally { release.resolve() }
    assert.equal(await result,'denied')
    assert.equal(await send(),'denied')
    if (action === '移除咨询授权') {
      await db.shareEmployee(manager,rule.employeeId,actor)
      await restart()
      assert.equal(await send(),'duplicate')
    } else if (action === '更改绑定') {
      setup(config)
      assert.equal(await send(),'denied')
      await restart()
      assert.equal(await send(),'duplicate')
    }
    assert.equal(replies.length,0)
  })
}

test('私聊重绑到另一已授权 HR 时，拒绝继承原会话和原消息',async t => {
  let generated = 0
  const {send,restart,actor,directory,db,manager,rule,replies,config,setup} = await fixture(t,async () => {
    generated++
    return {text:'原 HR 的答复'}
  })
  assert.equal(await send(),'sent')
  const substitute = {tenantId:'north',userId:'other'}
  directory.provisionFederated(substitute,'hr','https://issuer.invalid','north-other')
  const replacement = directory.subject(substitute)
  await db.shareEmployee(manager,rule.employeeId,replacement)
  setup({...config,bindings:[{...rule,userId:substitute.userId}]})
  assert.equal(await send(),'denied')
  await restart()
  assert.equal(await send(),'denied')
  assert.equal(await send({messageId:'another'}),'denied')
  assert.deepEqual(await db.conversations(replacement),[])
  setup(config)
  await restart()
  assert.equal(await send(),'duplicate')
  const [thread] = await db.conversations(actor)
  assert.equal((await db.history(actor,thread.id)).messages.length,2)
  assert.equal(generated,1)
  assert.deepEqual(replies.map(reply => [reply.chatId,reply.inReplyTo]),[['direct','first']])
})

test('默认停用，拒绝占用端口、未知 HR、非 HTTPS、重复房间、弱权限和链接密钥',async t => {
  const {db,directory,storage,config,rule,open,setup,keyFile} = await fixture(t)
  assert.equal(relayFrom({},directory,db,storage),undefined)
  const taken = open()
  await assert.rejects(taken.ready,/监听失败/)
  for (const patch of [
    {port:0},{replyUrl:'http://test.invalid/'},{replyUrl:'https://test.invalid/#secret'},
    {replyUrl:'https://secret@test.invalid/'},{keyFile:'relay.key'},
    {bindings:[rule,{...rule,senderId:'other'}]},{bindings:[{...rule,userId:'absent'}]},
    {bindings:[{...rule,role:'admin'}]},{unexpected:'field'},
  ]) {
    setup({...config,...patch})
    assert.throws(open,/配置无效/)
  }
  setup(config)
  chmodSync(keyFile,0o644)
  assert.throws(open,/配置无效/)
  chmodSync(keyFile,0o600)
  symlinkSync(keyFile,keyFile+'.link')
  setup({...config,keyFile:keyFile+'.link'})
  assert.throws(open,/配置无效/)
})
