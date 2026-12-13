import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { Client } from 'pg'
import { Directory } from '../identity/index.ts'
import { PgWorkspace, type ReplyAuthorization } from './publication-fixture.ts'
import { changed, Database, type Session } from '../postgres/database.ts'
import { PostgresState } from '../postgres/state.ts'
import type { Answer } from '../contracts.ts'

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pidFileState, readShutdown, shutdownEvidence, withClusterCleanup } from '../postgres/temporary.ts'
import { testUrl } from './pg-env.ts'

const url = testUrl()
function pgtest(name: string, run: (t: TestContext) => Promise<void>) {
  test('PostgreSQL / ' + name, { timeout: 20_000 }, run)
}
function setup(t: TestContext, answer: Answer = async input => ({ text: '答复 ' + input.text })) {
  const a = new PgWorkspace(url, answer)
  const b = new PgWorkspace(url, answer)
  t.after(async () => { await Promise.all([a.close(), b.close()]) })
  const owner = { tenantId: randomUUID(), userId: 'owner' }
  const member = { ...owner, userId: 'member' }
  const outsider = { ...owner, tenantId: randomUUID() }
  return { a, b, owner, member, outsider }
}
const profile = { name: '测试员工', instructions: '内部角色配置' }
const source = { title: '假期', content: '假期按自然日计算' }
const missing = { code: 'NOT_FOUND' }

async function replyFixture(t: TestContext) {
  const state = new PostgresState(url)
  const directory = new Directory(state)
  const organization = 'g1a-' + randomUUID()
  const account = {tenantId:organization,userId:'hr'}
  directory.provisionFederated(account,'合成员工','https://fixture.invalid',organization)
  const actor = directory.subject(account)
  const owner = {...actor,userId:'owner'}
  const address = new URL(url)
  const applicationName = organization
  address.searchParams.set('application_name',applicationName)
  address.searchParams.set('options','-c default_transaction_isolation=repeatable\\ read')
  let generations = 0
  const workspace = new PgWorkspace(address.href,async () => {
    generations++
    return {text:'始终相同的合成答复'}
  })
  const writer = new Database(url)
  t.after(async () => {
    directory.close()
    await Promise.all([workspace.close(),writer.close()])
  })
  const employee = await workspace.createEmployee(owner,profile)
  await workspace.shareEmployee(owner,employee.id,actor)
  const evidence = await workspace.addKnowledge(owner,employee.id,source)
  const requestId = 'channel-' + randomUUID()
  const question = {employeeId:employee.id,requestId,text:'假期'}
  const thread = await workspace.turn(actor,question)
  const answer = thread.messages.at(-1)!
  assert.deepEqual(answer.sources.map(({id}) => id),[evidence.id])
  const accountVersion = directory.enabledVersion(account)
  assert.ok(accountVersion)
  const claim: ReplyAuthorization = {
    organization,accountVersion,room:randomUUID(),requestId,worker:randomUUID(),
    deadline: Date.now()+60_000,employeeId: employee.id,conversationId:thread.id,
    answerId:answer.id,workspaceRevision:await workspace.revision(actor),
  }
  const ownerKey = createHash('sha256').update(JSON.stringify([actor.userId,employee.id])).digest('hex')
  state.prepare(`INSERT INTO inbox(id,room,owner,digest,thread,state,worker,deadline)
    VALUES($1,$2,$3,'fixture',$4,'pending',$5,$6)`)
    .run(requestId,claim.room,ownerKey,thread.id,claim.worker,claim.deadline)

  async function blocked(db: Session | Client, locktype: 'advisory' | 'transactionid',
    inspect?: () => Promise<void>, expected = claim) {
    const waiting = async () => (await db.query(`SELECT FROM pg_locks l JOIN pg_stat_activity a USING(pid)
      WHERE l.locktype=$1 AND NOT l.granted AND a.application_name=$2
        AND pg_backend_pid()=ANY(pg_blocking_pids(l.pid))`, [locktype,applicationName])).rowCount
    const result = workspace.authorizeReply(actor,expected)
    const limit = Date.now()+2500
    while (!await waiting()) {
      assert.ok(Date.now()<limit,'许可查询须确实等候指定的锁')
      await new Promise(resolve => setTimeout(resolve,10))
    }
    if (inspect) {
      await inspect()
      assert.ok(await waiting(),'许可查询须继续等候直到写入或时钟变化完成')
    }
    return {result}
  }
  async function stateClient() {
    const db = new Client({connectionString:url})
    await db.connect()
    t.after(() => db.end())
    return db
  }
  return {account,actor,owner,directory,state,workspace,writer,claim,question,thread,evidence,blocked,stateClient,
    generations: () => generations}
}

pgtest('回传只许可原组织、主体、房间、账本及可见末轮，核验本身无副作用', async t => {
  const {account,actor,directory,state,workspace,claim,question,thread,generations} = await replyFixture(t)
  const check = (change: Partial<ReplyAuthorization> = {}) => workspace.authorizeReply(actor,{...claim,...change})
  const ledger = () => state.prepare('SELECT * FROM inbox WHERE id=$1').get(claim.requestId)
  const before = ledger()
  assert.equal(await check(),true)
  for (const field of ['room','requestId','worker','employeeId','conversationId','answerId','workspaceRevision'] as const) {
    assert.equal(await check({[field]:randomUUID()}),false,field)
  }
  assert.equal(await check({deadline:claim.deadline+1}),false,'期限须匹配原认领')
  assert.equal(await check({accountVersion:claim.accountVersion+1}),false)
  const foreign = {...account,tenantId:'other-' + randomUUID()}
  directory.provisionFederated(foreign,'另一组织同名员工','https://fixture.invalid',foreign.tenantId)
  assert.equal(directory.enabledVersion(foreign),claim.accountVersion)
  assert.equal(await check({organization:foreign.tenantId}),false,'其他目录的同名账号不能与原租户混用')
  assert.equal(await workspace.authorizeReply(directory.subject(foreign),claim),false)
  assert.equal(await workspace.authorizeReply({...actor,userId:'other'},claim),false)
  assert.deepEqual(ledger(),before)
  assert.equal(generations(),1)

  state.prepare("UPDATE inbox SET state='sent', receipt='synthetic' WHERE id=$1").run(claim.requestId)
  assert.equal(await check(),false)
  assert.equal(ledger()?.receipt,'synthetic')
  assert.equal(generations(),1)
  state.prepare("UPDATE inbox SET state='pending', receipt=NULL WHERE id=$1").run(claim.requestId)

  const next = await workspace.turn(actor,{...question,conversationId:thread.id,requestId:randomUUID()})
  assert.equal(next.messages.at(-1)?.text,thread.messages.at(-1)?.text)
  assert.equal(await check(),false,'同一会话已出现更新一轮')
  assert.equal(await check({answerId:next.messages.at(-1)?.id}),false,'后一轮相同正文不能替换原请求答复')
  assert.equal(generations(),2)
  assert.deepEqual(ledger(),before)

})

pgtest('回传拒绝等待期间提交的停用、撤权再授、资料撤回和工作区修订', async t => {
  await t.test('等待租户锁时另一连接停用目录账号',async t => {
    const {account,actor,owner,directory,workspace,writer,claim,blocked} = await replyFixture(t)
    const {result} = await writer.run(owner,'write',db => blocked(db,'advisory',async () => {
      directory.disable(account)
      assert.equal(directory.enabledVersion(account),null)
    }))
    assert.equal(await result,false)
    assert.equal((await workspace.history(actor,claim.conversationId)).messages.at(-1)?.redacted,undefined)
  })
  await t.test('等候写事务提交撤权再授，旧请求不可见',async t => {
    const {actor,owner,workspace,writer,claim,blocked} = await replyFixture(t)
    const {result} = await writer.run(owner,'write',async db => {
      const original = (await db.query('DELETE FROM members WHERE employee=$1 AND member=$2 RETURNING grant_id',
        [claim.employeeId,actor.userId])).rows[0]
      assert.ok(original)
      await db.query('INSERT INTO members VALUES(org(),$1,actor(),$2,$3)',[claim.employeeId,actor.userId,randomUUID()])
      await changed(db)
      return blocked(db,'advisory')
    })
    assert.equal(await result,false)
    assert.equal((await workspace.employees(actor))[0].id,claim.employeeId)
    const workspaceRevision = await workspace.revision(actor)
    assert.equal(await workspace.authorizeReply(actor,{...claim,workspaceRevision}),false,'新版本也不能恢复旧授权')
  })
  await t.test('等候写事务提交撤回，按 RLS 隐藏答复依据',async t => {
    const {actor,owner,workspace,writer,claim,evidence,blocked} = await replyFixture(t)
    const {result} = await writer.run(owner,'publication',async db => {
      assert.equal((await db.query('DELETE FROM knowledge WHERE employee=$1 AND id=$2',
        [claim.employeeId,evidence.id])).rowCount,1)
      await changed(db,claim.employeeId)
      return blocked(db,'advisory')
    })
    assert.equal(await result,false)
    assert.equal((await workspace.history(actor,claim.conversationId)).messages.at(-1)?.redacted,true)
    const workspaceRevision = await workspace.revision(actor)
    assert.equal(await workspace.authorizeReply(actor,{...claim,workspaceRevision}),false,'修订号相同仍须有可见答复')
  })
  await t.test('等候写事务提交新修订，仍可见的旧版本答复也拒绝',async t => {
    const {actor,owner,workspace,writer,claim,blocked} = await replyFixture(t)
    const {result} = await writer.run(owner,'write',async db => {
      await changed(db,claim.employeeId)
      return blocked(db,'advisory')
    })
    assert.equal(await result,false)
    assert.equal((await workspace.history(actor,claim.conversationId)).messages.at(-1)?.redacted,undefined)
  })
})

pgtest('回传在目录及收件行锁释放后核对代次、认领和当前时限', async t => {
  await t.test('目录换代提交后仍启用，旧代次拒绝',async t => {
    const {account,actor,directory,workspace,claim,blocked,stateClient} = await replyFixture(t)
    const db = await stateClient()
    await db.query('BEGIN')
    await db.query('UPDATE sispace_state.accounts SET version=version+1 WHERE tenantId=$1 AND userId=$2',
      [account.tenantId,account.userId])
    const {result} = await blocked(db,'transactionid')
    await db.query('COMMIT')
    assert.equal(directory.enabledVersion(account),claim.accountVersion+1)
    assert.equal(await result,false)
    assert.equal(await workspace.authorizeReply(actor,{...claim,accountVersion:claim.accountVersion+1}),true)
  })
  await t.test('收件认领和状态在等待时变化，旧 worker 拒绝',async t => {
    const {actor,workspace,claim,blocked,stateClient} = await replyFixture(t)
    const db = await stateClient()
    await db.query('BEGIN')
    const worker = randomUUID()
    await db.query('UPDATE sispace_state.inbox SET worker=$1 WHERE id=$2',[worker,claim.requestId])
    const {result} = await blocked(db,'transactionid')
    await db.query('COMMIT')
    assert.equal(await result,false)
    assert.equal(await workspace.authorizeReply(actor,{...claim,worker}),true)
    await db.query("UPDATE sispace_state.inbox SET state='review' WHERE id=$1",[claim.requestId])
    assert.equal(await workspace.authorizeReply(actor,{...claim,worker}),false)
  })
  await t.test('同一条待回传认领在等待行锁时到期',async t => {
    const {actor,state,workspace,claim,blocked,stateClient} = await replyFixture(t)
    const db = await stateClient()
    const deadline = Date.now()+900
    state.prepare('UPDATE inbox SET deadline=$1 WHERE id=$2').run(deadline,claim.requestId)
    const expiring = {...claim,deadline}
    assert.equal(await workspace.authorizeReply(actor,expiring),true)
    await db.query('BEGIN')
    await db.query('SELECT FROM sispace_state.inbox WHERE id=$1 FOR UPDATE',[claim.requestId])
    const {result} = await blocked(db,'transactionid',async () => {
      assert.ok(Date.now()<deadline,'屏障须在到期之前到达')
      await db.query('SELECT pg_sleep(greatest(0,$1::double precision/1000-extract(epoch FROM clock_timestamp())))',
        [deadline])
    },expiring)
    await db.query('COMMIT')
    assert.equal(await result,false)
    assert.equal(await workspace.authorizeReply(actor,expiring),false)
    assert.equal(state.prepare('SELECT state FROM inbox WHERE id=$1').get(claim.requestId)?.state,'pending')
  })
  await t.test('锁超时与连接失败拒绝并保留原键',async t => {
    const {actor,state,workspace,claim,blocked,stateClient} = await replyFixture(t)
    const db = await stateClient()
    await db.query('BEGIN')
    await db.query('SELECT FROM sispace_state.inbox WHERE id=$1 FOR UPDATE',[claim.requestId])
    const {result} = await blocked(db,'transactionid')
    assert.equal(await result,false)
    await db.query('ROLLBACK')
    assert.equal(await workspace.authorizeReply(actor,claim),true)
    const address = new URL(url)
    address.pathname = '/missing_' + randomUUID()
    const unavailable = new PgWorkspace(address.href,async () => ({text:'不可执行'}))
    t.after(() => unavailable.close())
    assert.equal(await unavailable.authorizeReply(actor,claim),false)
    assert.equal(state.prepare('SELECT state FROM inbox WHERE id=$1').get(claim.requestId)?.state,'pending')
  })
})

pgtest('成员无法枚举资料及指令，授权、资料和员工变化更新组织版本', async t => {
  const { a, b, owner, member, outsider } = setup(t)
  assert.equal(await b.revision(member), '0')
  const employee = await a.createEmployee(owner, profile)
  const version = await a.revision(owner)
  const id = employee.id
  await assert.rejects(a.shareEmployee(owner,id,owner), { code: 'INVALID_MEMBER' })
  await assert.rejects(a.shareEmployee(owner,id,outsider), missing)
  await a.shareEmployee(owner,id,member)
  const granted = await b.revision(member)
  assert.notEqual(granted, version)
  await b.shareEmployee(owner,id,member)
  assert.equal(await b.revision(member), granted)
  assert.deepEqual(await b.members(owner,id), [member.userId])
  const roster = await b.employees(member)
  assert.equal(roster.length, 1)
  const { accessVersion, ...visible } = roster[0]
  assert.ok(typeof accessVersion === 'string' && /^[0-9a-f]{64}$/.test(accessVersion), '成员版本格式无效')
  assert.deepEqual(visible, { id, name: employee.name, access: 'member', instructions: '' })
  await assert.rejects(b.members(member,id), missing)
  await assert.rejects(b.updateEmployee(member,id,profile,employee.profileVersion), missing)
  await assert.rejects(b.addKnowledge(member,id,source), missing)
  await a.addKnowledge(owner,id,source)
  await assert.rejects(b.knowledge(member,id), missing)
  assert.notEqual(await b.revision(owner), granted)
  assert.equal(await b.revision(outsider), '0')
  assert.deepEqual(await b.employees(outsider), [])
  await a.updateEmployee(owner,id,{ ...profile, name: '新员工' },employee.profileVersion)
  assert.equal((await b.employees(member))[0].name, '新员工')
})

pgtest('直接 SQL 验证 RLS、连接归还后清空身份及跨租户写入拒绝', async t => {
  const { a, owner, member, outsider } = setup(t)
  const e = await a.createEmployee(owner,profile)
  await a.shareEmployee(owner,e.id,member)
  await a.addKnowledge(owner,e.id,source)
  await a.turn(member,{ employeeId:e.id, requestId:'one', text:'假期' })
  const db = new Client({ connectionString: url })
  await db.connect()
  t.after(() => db.end())
  const read = async () => (await db.query(`SELECT
    (SELECT count(*)::int FROM sispace.employees) employees,
    (SELECT count(*)::int FROM sispace.guides) guides,
    (SELECT count(*)::int FROM sispace.knowledge) knowledge,
    (SELECT count(*)::int FROM sispace.chats) chats`)).rows[0]
  const empty = { employees:0, guides:0, knowledge:0, chats:0 }
  assert.deepEqual(await read(), empty)
  for (const [actor, expected] of [
    [owner, { employees:1, guides:1, knowledge:1, chats:0 }],
    [member, { employees:1, guides:0, knowledge:0, chats:1 }],
    [outsider, empty],
  ] as const) {
    await db.query('BEGIN')
    await db.query("SELECT set_config('sispace.tenant',$1,true),set_config('sispace.actor',$2,true)",
      [actor.tenantId,actor.userId])
    await db.query("SELECT set_config('sispace.scope','read',true)")
    assert.deepEqual(await read(), expected)
    assert.equal((await db.query('DELETE FROM sispace.knowledge WHERE employee=$1',[e.id])).rowCount,0)
    await db.query('COMMIT')
    assert.deepEqual(await read(), empty)
  }
  await db.query('BEGIN')
  await db.query("SELECT set_config('sispace.tenant',$1,true),set_config('sispace.actor',$2,true)",
    [outsider.tenantId,outsider.userId])
  await assert.rejects(db.query(`INSERT INTO sispace.employees(tenant,id,owner_id,name)
    VALUES($1,$2,$3,'unauthorized')`, [owner.tenantId,randomUUID(),owner.userId]), { code:'42501' })
  await db.query('ROLLBACK')
})

pgtest('两连接原子去重、同组织私聊隔离与连接池重启后可见性', async t => {
  const gate = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  let calls = 0
  const { a, b, owner, member, outsider } = setup(t, async input => {
    calls++
    assert.equal(input.employee.instructions, profile.instructions)
    started.resolve()
    await gate.promise
    return { text: '仅成员可见的答复' }
  })
  const e = await a.createEmployee(owner,profile)
  await a.shareEmployee(owner,e.id,member)
  const q = { employeeId:e.id, requestId:'one', text:'问题' }
  const revision = await b.revision(member)
  const first = a.turn(member,q)
  await started.promise
  await assert.rejects(b.turn(member,q), { code:'IN_PROGRESS' })
  await assert.rejects(b.turn(member,{ ...q,text:'篡改' }), { code:'REQUEST_CONFLICT' })
  gate.resolve()
  const chat = await first
  await a.close()
  assert.deepEqual(await b.turn(member,q),chat)
  assert.equal(calls,1)
  assert.equal(await b.revision(member),revision)
  assert.deepEqual(await b.conversations(owner),[])
  await assert.rejects(b.history(owner,chat.id),missing)
  await assert.rejects(b.history(outsider,chat.id),missing)
  assert.deepEqual(await b.history(member,chat.id),chat)
  await b.unshareEmployee(owner,e.id,member)
  await b.shareEmployee(owner,e.id,member)
  await assert.rejects(b.history(member,chat.id),missing)
  await assert.rejects(b.turn(member,q),missing)
  assert.deepEqual(await b.conversations(member),[])
})

for (const mode of ['member','knowledge','session']) {
  pgtest('生成中撤权阻止提交 / '+mode, async t => {
    const gate = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    const { a,b,owner,member } = setup(t,async () => {
      started.resolve()
      await gate.promise
      return { text:'不可提交' }
    })
    const e = await a.createEmployee(owner,profile)
    const s = await a.addKnowledge(owner,e.id,source)
    await a.shareEmployee(owner,e.id,member)
    let authorized = true
    const result = a.turn(member,{ employeeId:e.id,requestId:'one',text:'假期' },()=>authorized)
    await started.promise
    if (mode === 'member') {
      await b.unshareEmployee(owner,e.id,member)
      await b.shareEmployee(owner,e.id,member)
    } else if (mode === 'knowledge') await b.revokeKnowledge(owner,e.id,s.id)
    else authorized = false
    gate.resolve()
    await assert.rejects(result,{ code:mode==='member'?'NOT_FOUND':mode==='knowledge'?'CONTEXT_CHANGED':'UNAUTHENTICATED' })
    assert.deepEqual(await b.conversations(member),[])
  })
}

pgtest('身份与任务的写事务在锁后读取最新状态，只读事务保留一致快照', async t => {
  const address = new URL(url)
  address.searchParams.set('options', '-c default_transaction_isolation=repeatable\\ read')
  const state = new PostgresState(address.href)
  t.after(() => state.close())
  const isolation = state.prepare("SELECT current_setting('transaction_isolation') AS level")
  assert.equal(isolation.get()?.level,'repeatable read')
  state.write(() => assert.equal(isolation.get()?.level,'read committed'))
  state.read(() => {
    assert.equal(isolation.get()?.level,'repeatable read')
    assert.equal(state.prepare("SELECT current_setting('transaction_read_only') AS mode").get()?.mode,'on')
  })
  assert.throws(() => state.write(() => { throw Error('回滚') }), /回滚/)
  assert.equal(state.isTransaction,false)
  assert.equal(isolation.get()?.level,'repeatable read')
})

pgtest('轮次等待租户锁期间撤权再授，拿锁后以当前授权拒绝旧草稿', async t => {
  const {a, owner, member} = setup(t)
  const {id} = await a.createEmployee(owner, profile)
  await a.shareEmployee(owner, id, member)
  const [{accessVersion: original}] = await a.employees(member)
  assert.ok(original, '成员版本须存在')
  const writer = new Database(url)
  const address = new URL(url)
  const applicationName = 't1a-' + randomUUID()
  address.searchParams.set('application_name', applicationName)
  address.searchParams.set('options', '-c default_transaction_isolation=repeatable\\ read')
  let generated = 0
  let fragments = 0
  const reader = new PgWorkspace(address.href, async (_input, control) => {
    generated++
    await control?.onText?.('合成')
    return {text:'合成'}
  })
  t.after(async () => { await Promise.all([reader.close(), writer.close()]) })
  const question = {employeeId:id, requestId:'waiting', text:'假期', expectedAccessVersion:original}
  const {waiting} = await writer.run(owner, 'write', async db => {
    const waiting = Promise.allSettled([reader.turn(member, question, undefined, {
      signal: new AbortController().signal, async onText() { fragments++ },
    })])
    const deadline = Date.now() + 5000
    while (!(await db.query(`SELECT FROM pg_locks l JOIN pg_stat_activity a USING(pid)
      WHERE l.locktype='advisory' AND NOT l.granted AND a.application_name=$1
      AND pg_backend_pid()=ANY(pg_blocking_pids(l.pid))`, [applicationName])).rowCount) {
      assert.ok(Date.now() < deadline, '未观察到本轮等待当前写事务的租户锁')
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.equal((await db.query('DELETE FROM members WHERE employee=$1 AND member=$2', [id,member.userId])).rowCount, 1)
    await db.query('INSERT INTO members VALUES(org(),$1,actor(),$2,$3)', [id,member.userId,randomUUID()])
    await changed(db)
    return {waiting}
  })
  const [result] = await waiting
  assert.equal(result.status, 'rejected')
  assert.equal(result.reason?.code, 'NOT_FOUND')
  assert.equal(result.reason?.status, 404)
  assert.equal(generated, 0)
  assert.equal(fragments, 0)
  const rows = await writer.run(member, 'history', async db => (await db.query(`SELECT
    (SELECT count(*)::int FROM requests) AS requests, (SELECT count(*)::int FROM chats) AS chats,
    (SELECT count(*)::int FROM turns) AS turns, (SELECT count(*)::int FROM answers) AS answers`)).rows[0])
  assert.deepEqual(rows, {requests:0,chats:0,turns:0,answers:0})
  const [{accessVersion: current}] = await reader.employees(member)
  assert.ok(current && current !== original, '锁内提交的重新授权须改版')
  const latest = {...question, expectedAccessVersion:current}
  const thread = await reader.turn(member, latest)
  assert.deepEqual(await reader.turn(member, latest), thread)
  assert.equal(generated, 1)
})

pgtest('连接默认可重复读时，等候租户锁的模型发送检查必须看到已提交的撤权', async t => {
  const {a, owner, member} = setup(t)
  const {id} = await a.createEmployee(owner, profile)
  await a.shareEmployee(owner,id,member)
  await a.addKnowledge(owner,id,source)
  const writer = new Database(url)
  const address = new URL(url)
  address.searchParams.set('options', '-c default_transaction_isolation=repeatable\\ read')
  let sent = false
  const reader = new PgWorkspace(address.href, async (input, control) => {
    assert.deepEqual(input.sources.map(s => s.content), [source.content])
    let check!: Promise<PromiseSettledResult<void>[]>
    await writer.run(owner,'write',async db => {
      await db.query('DELETE FROM members WHERE employee=$1 AND member=$2',[id,member.userId])
      check = Promise.allSettled([control!.beforeSend!()])
      // 只在确认核验事务确实阻塞于当前租户锁后提交撤权，不依赖固定延时。
      const deadline = Date.now() + 5000
      while (!(await db.query(`SELECT FROM pg_locks WHERE locktype='advisory' AND NOT granted
        AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`)).rowCount) {
        if (Date.now() >= deadline) throw new Error('未观察到发送前核验等待租户锁')
        await new Promise(resolve => setTimeout(resolve,10))
      }
    })
    const [result] = await check
    if (result.status === 'rejected') throw result.reason
    sent = true
    return {text:'不可发送'}
  })
  t.after(async () => { await Promise.all([reader.close(),writer.close()]) })
  await assert.rejects(reader.turn(member,{employeeId:id,requestId:'waiting',text:'假期'}),missing)
  assert.equal(sent,false,'撤权后必须在向模型发送资料前阻断，不能等到答案提交时才拒绝')
})

pgtest('资料撤回跨账号隐藏直接和间接答复，后续生成不带失效上下文',async t => {
  const lengths: number[] = []
  const { a,b,owner,member } = setup(t,async input => {
    lengths.push(input.history.length)
    return { text:'已答' }
  })
  const e = await a.createEmployee(owner,profile)
  const s = await a.addKnowledge(owner,e.id,source)
  await a.shareEmployee(owner,e.id,member)
  const q = { employeeId:e.id, requestId:'one',text:'假期' }
  const chat = await a.turn(member,q)
  assert.deepEqual(chat.messages[1].sources,[s])
  const second = { ...q,conversationId:chat.id,requestId:'two',text:'继续' }
  await b.turn(member,second)
  await a.revokeKnowledge(owner,e.id,s.id)
  const after = await b.history(member,chat.id)
  for (const i of [1,3]) {
    assert.equal(after.messages[i].redacted,true)
    assert.deepEqual(after.messages[i].sources,[])
  }
  await b.turn(member,{ ...second,requestId:'three' })
  assert.deepEqual(lengths,[0,2,0])
})

pgtest('关闭待答实例释放本次认领，其他连接不能重新执行同一请求', async t => {
  const started = Promise.withResolvers<void>()
  const { a, b, owner } = setup(t, async () => {
    started.resolve()
    return new Promise<never>(() => {})
  })
  const e = await a.createEmployee(owner, profile)
  const q = { employeeId: e.id, requestId:'one', text:'测试' }
  const stopped = assert.rejects(a.turn(owner,q), { code:'CLOSED' })
  await started.promise
  await a.close()
  await stopped
  await assert.rejects(b.turn(owner,q), { code:'REQUEST_FAILED' })
  assert.deepEqual(await b.conversations(owner), [])
})

import {PgWorkspace as PrivateWorkspace} from '../postgres/index.ts'

pgtest('T3C / 两连接同稿竞写、失联核对、重开与同名跨组织隔离',async t=>{
  const {owner,outsider,member,a}=setup(t)
  const entered=Promise.withResolvers<void>(),resume=Promise.withResolvers<void>()
  let calls=0
  const answer:Answer=async input=>{
    calls++
    if (input.text==='续写') { entered.resolve(); await resume.promise }
    return {text:'本人专属稿件'}
  }
  const open=()=>new PrivateWorkspace(url,answer,()=>'account:1/route:1')
  const left=open(),right=open(),reader=new Database(url)
  t.after(async()=>{resume.resolve();await Promise.all([left.close(),right.close(),reader.close()])})
  const {id:employeeId}=await a.createEmployee(owner,profile)
  await a.shareEmployee(owner,employeeId,member)
  const first=await left.turn(owner,{employeeId,text:'独有本人原话',requestId:'web:origin'})
  const q={employeeId,conversationId:first.id,requestId:'web:first',text:'拟稿',
    draft:{v:1 as const,action:'create' as const,sources:[first.messages[0].selectable!]}}
  const created=await left.turn(owner,q)
  const {draft,revision}=created.messages.at(-1)!.draft!
  const update={...q,requestId:'web:edit',text:'续写',draft:{v:1 as const,action:'revise' as const,draft,revision}}
  const task=left.turn(owner,update)
  await entered.promise
  try {
    assert.deepEqual(await right.reconcile(owner,update),{state:'running'})
    await assert.rejects(right.turn(owner,{...update,requestId:'web:race'}),{code:'IN_PROGRESS'})
    for (const actor of [member,outsider]) {
      await assert.rejects(right.history(actor,first.id),missing)
      const result=await reader.run(actor,'history',db=>db.query('SELECT draft_sources FROM turns WHERE draft_id=$1',[draft]))
      assert.equal(result.rowCount,0)
    }
  } finally { resume.resolve() }
  const result=await task
  await left.close()
  await assert.rejects(right.turn(owner,{...update,requestId:'web:race'}),{code:'DRAFT_CHANGED'})
  assert.deepEqual(await right.reconcile(owner,update),{state:'completed',thread:result})
  assert.deepEqual(await right.turn(owner,update),result)
  const stored=await reader.run(owner,'history',db=>db.query(`SELECT draft_sources,draft_parent FROM turns
    WHERE draft_id=$1 ORDER BY serial_no`,[draft]))
  assert.equal(stored.rowCount,2)
  assert.equal(stored.rows[1].draft_parent,revision)
  assert.doesNotMatch(JSON.stringify(stored.rows),/独有本人原话|本人专属稿件/u)
  assert.equal(calls,3)
})

for (const phase of ['出站前','提交前'] as const) pgtest('T3C / '+phase+'中间依据撤回，停止并隐藏派生稿',async t=>{
  const {owner,member,a}=setup(t)
  const {id:employeeId}=await a.createEmployee(owner,profile)
  await a.shareEmployee(owner,employeeId,member)
  const evidence=await a.addKnowledge(owner,employeeId,source)
  const [{accessVersion:expectedAccessVersion}]=await a.employees(member)
  let sent=0
  const db=new PrivateWorkspace(url,async (input,control)=>{
    if (input.text==='继续') {
      const revoke=()=>a.revokeKnowledge(owner,employeeId,evidence.id)
      if (phase==='出站前') await revoke()
      await control!.beforeSend!()
      sent++
      if (phase==='提交前') await revoke()
    }
    return {text:'不可恢复的旧稿'}
  },()=>'grant')
  t.after(()=>db.close())
  const start={employeeId,expectedAccessVersion,text:'本人依据',requestId:'web:start'}
  const thread=await db.turn(member,start)
  const base={...start,conversationId:thread.id}
  const bridge=await db.turn(member,{...base,text:'假期',requestId:'web:bridge'})
  assert.equal(bridge.messages.at(-1)!.sources[0].id,evidence.id)
  const q={...base,requestId:'web:draft',text:'拟稿',draft:{v:1 as const,action:'create' as const,
    sources:[thread.messages[0].selectable!]}}
  const created=await db.turn(member,q)
  const {draft,revision}=created.messages.at(-1)!.draft!
  const edit={...base,requestId:'web:edit',text:'继续',draft:{v:1 as const,action:'revise' as const,draft,revision}}
  await assert.rejects(db.turn(member,edit),{status:409})
  assert.equal(sent,phase==='出站前'?0:1)
  assert.deepEqual(await db.reconcile(member,edit),{state:'failed'})
  await assert.rejects(db.reconcile(member,q),{code:'DRAFT_CHANGED'})
  const history=await db.history(member,thread.id)
  assert.equal(history.messages.length,6)
  assert.equal(history.messages.at(-1)!.redacted,true)
  assert.equal(history.messages.at(-1)!.draft,undefined)
  await a.unshareEmployee(owner,employeeId,member)
  await a.shareEmployee(owner,employeeId,member)
  await assert.rejects(db.history(member,thread.id),missing)
})

pgtest('T3C / 同人不同会话和模型切换再切回，旧引用不可复用',async t=>{
  const {owner,a}=setup(t)
  let route='route-a',epoch=0,calls=0
  const answer:Answer=async()=>{calls++;return {text:'合成答复'}}
  answer.binding=()=>route
  const db=new PrivateWorkspace(url,answer,()=>String(epoch))
  t.after(()=>db.close())
  const {id:employeeId}=await a.createEmployee(owner,profile)
  const first=await db.turn(owner,{employeeId,text:'甲事项',requestId:'web:one'})
  const other=await db.turn(owner,{employeeId,text:'乙事项',requestId:'web:two'})
  const q={employeeId,conversationId:first.id,text:'本人私聊拟稿',requestId:'web:create',
    draft:{v:1 as const,action:'create' as const,sources:[first.messages[0].selectable!]}}
  await assert.rejects(db.turn(owner,{...q,conversationId:other.id}),missing)
  await assert.rejects(db.turn(owner,{...q,requestId:'channel-key'}),{status:400})
  await assert.rejects(db.turn(owner,q,undefined,undefined,'schedule'),{code:'DRAFT_DISABLED'})
  const thread=await db.turn(owner,q)
  const {draft,revision}=thread.messages.at(-1)!.draft!
  const next={...q,requestId:'web:next',draft:{v:1 as const,action:'revise' as const,draft,revision}}
  route='route-b';epoch++
  await assert.rejects(db.turn(owner,next),{code:'MODEL_CHANGED'})
  route='route-a';epoch++
  await assert.rejects(db.turn(owner,next),missing)
  await assert.rejects(db.turn(owner,{...q,requestId:'web:again'}),missing)
  await assert.rejects(db.reconcile(owner,q),{code:'DRAFT_CHANGED'})
  const history=await db.history(owner,first.id)
  assert.equal(history.messages[0].text,'甲事项')
  assert.equal(history.messages.at(-1)?.redacted,true)
  assert.equal(calls,3)
})

for (const paused of [false,true]) pgtest('选择版联合许可等待房间锁，'+(paused?'暂停后拒绝':'同键只占位一次'),async t => {
  const {claim,state,actor,workspace,stateClient,blocked} = await replyFixture(t)
  const selection = {version:1,principal:'verified'}
  const selected = {...claim,selection}
  state.prepare('INSERT INTO private_rooms VALUES($1,$2,1,$3,$4,NULL)')
    .run(claim.room,selection.principal,claim.employeeId,claim.workspaceRevision)
  state.prepare("INSERT INTO private_events VALUES($1,$2,$3,1,'ask',$4,'fixture',1)")
    .run(claim.requestId,claim.room,selection.principal,claim.employeeId)
  assert.equal(await workspace.authorizeReply(actor,claim),false)
  assert.equal(await workspace.authorizeReply(actor,{...claim,selection:{...selection,principal:'other'}}),false)
  const db = await stateClient()
  await db.query('BEGIN')
  await db.query('SELECT FROM sispace_state.private_rooms WHERE room=$1 FOR UPDATE',[claim.room])
  const {result} = await blocked(db,'transactionid',undefined,selected)
  if (paused) await db.query('UPDATE sispace_state.private_rooms SET employee=NULL,version=2 WHERE room=$1',[claim.room])
  await db.query('COMMIT')
  assert.equal(await result,!paused)
  assert.equal(await workspace.authorizeReply(actor,selected),false)
  assert.equal(state.prepare('SELECT id FROM private_dispatches WHERE room=$1').all(claim.room).length,paused?0:1)
})

test('验收停库仅识别本次关机检查点，缺少完成记录时不推断同步耗时', () => {
  const prefix = '[123] LOG:  '
  let log = 'postgres://secret@host\n[456] STATEMENT:  received fast shutdown request\n'
  const complete = 'checkpoint complete: wrote 2 buffers (0.1%); write=0.123 s, sync=1.234 s, total=1.400 s; sync files=9, longest=0.999 s, average=0.137 s; distance=1 kB'
  log += prefix + complete + '\n'
  assert.deepEqual(shutdownEvidence(log), {stage:'unknown'})
  for (const [message,stage] of [
    ['received fast shutdown request','requested'],
    ['shutting down','shutting-down'],
    ['checkpoint starting: shutdown immediate','checkpoint-started'],
  ]) {
    log += prefix + message + '\n'
    assert.deepEqual(shutdownEvidence(log), {stage})
  }
  log += prefix + complete + '\n'
  const timing = {writeMs:123,syncMs:1234,totalMs:1400,syncFiles:9,longestMs:999}
  assert.deepEqual(shutdownEvidence(log), {stage:'checkpoint-complete',...timing})
  assert.deepEqual(shutdownEvidence(log + prefix + 'database system is shut down\n'), {stage:'shutdown-logged',...timing})
})

test('验收失败与停库失败均不丢失，清理恰好一次', async () => {
  const first = Error('test')
  const stop = Error('stop')
  for (const fail of [false,true]) for (const stuck of [false,true]) {
    let calls = 0
    const result = withClusterCleanup(async () => { if (fail) throw first }, () => {
      calls++
      if (stuck) throw stop
    })
    if (fail && stuck) await assert.rejects(result, error => error instanceof AggregateError &&
      error.errors.length === 2 && error.errors[0] === first && error.errors[1] === stop)
    else if (fail || stuck) await assert.rejects(result, error => error === (fail ? first : stop))
    else await result
    assert.equal(calls,1)
  }
})

const shutdownStart = '[23] LOG:  checkpoint starting: shutdown immediate\n'
const shutdownComplete = '[23] LOG:  checkpoint complete: write=0.001 s, sync=0.002 s, total=0.003 s; sync files=1, longest=0.002 s, average=0.002 s\n'

test('验收停库只配对当前检查点 PID，最终停机可由 postmaster 记录', () => {
  const mixed = shutdownStart + shutdownComplete.replace('[23]','[24]')
  assert.deepEqual(shutdownEvidence(mixed), {stage:'checkpoint-started'})
  assert.deepEqual(shutdownEvidence(mixed + shutdownComplete + '[21] LOG:  database system is shut down\n'),
    {stage:'shutdown-logged',writeMs:1,syncMs:2,totalMs:3,syncFiles:1,longestMs:2})
})

test('验收停库遇到新检查点或新请求清空旧计时和配对', () => {
  const previous = shutdownStart + shutdownComplete
  assert.deepEqual(shutdownEvidence(previous + shutdownStart), {stage:'checkpoint-started'})
  assert.deepEqual(shutdownEvidence(previous + shutdownStart.replace('[23]','[24]') + shutdownComplete),
    {stage:'checkpoint-started'})
  const ordinary = '[23] LOG:  checkpoint starting: time\n'
  assert.deepEqual(shutdownEvidence(previous + ordinary + shutdownComplete), {stage:'unknown'})
  assert.deepEqual(shutdownEvidence(shutdownStart + ordinary + shutdownComplete), {stage:'unknown'})
  const request = '[21] LOG:  received fast shutdown request\n'
  assert.deepEqual(shutdownEvidence(previous + request + shutdownComplete), {stage:'requested'})
  assert.deepEqual(shutdownEvidence(shutdownStart + request + shutdownComplete), {stage:'requested'})
})

const requestLine = '[21] 1800000000.990 LOG:  received fast shutdown request\n'
const abortLine = '[21] 1800000001.010 LOG:  aborting any active transactions\n'
const downLine = '[23] 1800000002.010 LOG:  shutting down\n'
const startLine = shutdownStart.replace(' LOG:', ' 1800000002.011 LOG:')
const completeLine = shutdownComplete.replace(' LOG:', ' 1800000002.014 LOG:')
const finalLine = '[21] 1800000002.022 LOG:  database system is shut down\n'

test('验收停库按相邻阶段计时，不输出时间戳和 PID', () => {
  assert.deepEqual(shutdownEvidence(requestLine + abortLine), {stage:'aborting',requestToAbortMs:20})
  assert.deepEqual(shutdownEvidence(requestLine + abortLine + downLine + startLine + completeLine + finalLine), {
    stage:'shutdown-logged',requestToAbortMs:20,abortToShutdownMs:1000,shutdownToCheckpointMs:1,
    checkpointToCompleteMs:3,completeToExitLogMs:8,writeMs:1,syncMs:2,totalMs:3,syncFiles:1,longestMs:2,
  })
  assert.deepEqual(shutdownEvidence('[21] LOG:  received fast shutdown request\n[21] LOG:  aborting any active transactions\n'),
    {stage:'aborting'})
})

test('验收停库倒退、缺段、跨轮次、错误 PID 和半行不产生错误归因', () => {
  assert.deepEqual(shutdownEvidence(requestLine + abortLine.replace('[21]','[22]')), {stage:'requested'})
  assert.deepEqual(shutdownEvidence(requestLine + abortLine.slice(0,-1)), {stage:'requested'})
  assert.deepEqual(shutdownEvidence(requestLine + abortLine.replace('1.010','0.010') + downLine), {stage:'shutting-down'})
  assert.deepEqual(shutdownEvidence(requestLine + downLine + startLine), {stage:'checkpoint-started'})
  const before = requestLine + abortLine + downLine + startLine
  assert.deepEqual(shutdownEvidence(before + completeLine + requestLine + completeLine), {stage:'requested'})
  assert.deepEqual(shutdownEvidence(before + completeLine + startLine), {stage:'checkpoint-started'})
  assert.deepEqual(shutdownEvidence(before + completeLine.replace('[23]','[24]')), shutdownEvidence(before))
  assert.deepEqual(shutdownEvidence(before + completeLine + finalLine.replace('[21]','[24]')), shutdownEvidence(before + completeLine))
  const other = (startLine + completeLine).replaceAll('[23]','[24]')
  assert.deepEqual(shutdownEvidence(requestLine + abortLine + downLine + other),
    shutdownEvidence(requestLine + abortLine + downLine))
})

test('验收停库只解析 64 KiB 内完整行，缺日志和末行未写完分别报告', t => {
  const root = mkdtempSync(join(tmpdir(),'shutdown-log-'))
  t.after(() => rmSync(root,{recursive:true,force:true}))
  const log = join(root,'server.log')
  assert.deepEqual(readShutdown(log), {stage:'unavailable',logState:'unavailable'})
  writeFileSync(log,'')
  assert.deepEqual(readShutdown(log), {stage:'unknown',logState:'empty',logTruncated:false})
  writeFileSync(log,'x'.repeat(65535-requestLine.length) + '\n' + requestLine)
  assert.deepEqual(readShutdown(log), {stage:'requested',logState:'complete-lines',logTruncated:false})
  writeFileSync(log,'secret' + requestLine + 'x'.repeat(65535-requestLine.length) + '\n')
  assert.deepEqual(readShutdown(log), {stage:'unknown',logState:'complete-lines',logTruncated:true})
  writeFileSync(log,'x'.repeat(65536) + '\n' + requestLine + abortLine.slice(0,-1))
  assert.deepEqual(readShutdown(log), {stage:'requested',logState:'partial-line',logTruncated:true})
})

test('验收停库 PID 文件只返回状态，残缺、超长、非普通文件均不推测', t => {
  const root = mkdtempSync(join(tmpdir(),'shutdown-pid-'))
  t.after(() => rmSync(root,{recursive:true,force:true}))
  const file = join(root,'postmaster.pid')
  assert.equal(pidFileState(root),'absent')
  const prefix = '42\n/secret\n1800000000\n11111\n\nlocalhost\n1 2\n'
  for (const state of ['starting','ready','standby','stopping']) {
    writeFileSync(file,prefix + state.padEnd(8) + '\n')
    assert.equal(pidFileState(root),state)
  }
  for (const text of [prefix+'ready',prefix+'secret\n','x'.repeat(4096)+prefix+'ready\n']) {
    writeFileSync(file,text)
    assert.equal(pidFileState(root),'unknown')
  }
  rmSync(file)
  mkdirSync(file)
  assert.equal(pidFileState(root),'unavailable')
})
