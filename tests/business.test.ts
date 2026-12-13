import { once } from 'node:events'
import { createApp } from '../http.ts'
import { Directory } from '../identity/index.ts'
import { PgWorkspace } from '../postgres/index.ts'
import { createAnswer } from '../runtime/index.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { BusinessActions, ActionError } from '../business/index.ts'
import type { Action, ActionLookupKey, Adapter, Reconciliation, ResolveOperator, LookupReceipt } from '../business/index.ts'
import { PostgresState } from '../postgres/state.ts'
import { once as workerMessage } from 'node:events'
import { Worker } from 'node:worker_threads'
import { setTimeout as delay } from 'node:timers/promises'
import { SyntheticOutbox, type SyntheticApproval } from '../business/outbox.ts'
import { fixtureOwner, freshUrl } from './fresh.ts'

const employee = { kind: 'employee', tenantId: 'north', userId: 'alice', employeeId: 'staff1' } as const
const operator = { kind: 'operator', tenantId: 'north', userId: 'reviewer' } as const
const draft = { operation: 'demo', target: 'memory-only', content: '测试内容' }
const resolve: ResolveOperator = p => p.tenantId === 'north' && p.ownerId === 'alice' &&
  p.employeeId === 'staff1' && p.operation === 'demo' ? 'reviewer' : null
const proof = (action: Action) => ({ approved: true, digest: action.digest })
const fails = (code: string) => (e: unknown) => e instanceof ActionError && e.code === code

function fixture(t: TestContext) {
  const url = freshUrl()
  const instances: BusinessActions[] = []
  const calls: string[] = []
  const memory: Adapter = async request => {
    calls.push(request.id)
    return { status: 'completed', receipt: 'fake-' + request.id }
  }
  t.after(() => {
    for (const db of instances) db.close()
  })
  function open(adapter: Adapter = memory, policy: ResolveOperator = resolve, reconciliation?: Reconciliation) {
    const db = new BusinessActions(new PostgresState(url), policy, adapter, reconciliation)
    instances.push(db)
    return db
  }
  return { open, calls, url }
}

function request(db: BusinessActions) {
  const action = db.submit(employee, draft)
  db.confirm(operator, action.id, proof(action))
  return db.request(operator, action.id).id
}

const approved: SyntheticApproval = {
  tenant:'north', principal:'reviewer', grant:'generation-1', source:'desk', application:'01', item:'001',
  revision:'1', object:'0007', period:'batch-1', executor:'worker', employee:'staff1', target:'target',
  account:'account', digest:'a'.repeat(64), sourceVersion:'source-1', attachmentVersion:'attachment-1',
  approvalChain:'chain-1', decision:'approved', toolVersion:'tool-1', expires:Date.now()+3_600_000,
}

function counts(db: PostgresState) {
  return ['requests','applications','actions','events'].map(name =>
    db.prepare('SELECT count(*) AS n FROM synthetic_'+name).get()?.n)
}

test('D3B 两个入口在两个连接上排队，逆序仍只登记首个动作和事件',async t => {
  const url = freshUrl()
  const owner = await fixtureOwner(url)
  t.after(()=>owner.end())
  const code = `
    import {parentPort,workerData} from 'node:worker_threads'
    import {PostgresState} from '${new URL('../postgres/state.ts',import.meta.url)}'
    import {SyntheticOutbox} from '${new URL('../business/outbox.ts',import.meta.url)}'
    const {url,approval}=workerData
    const db=new PostgresState(url)
    parentPort.once('message',()=>{
      try { parentPort.postMessage(new SyntheticOutbox(db,()=>approval,()=>true).register(approval.source+approval.period)) }
      finally { db.close() }
    })
    parentPort.postMessage('ready')`
  const db = new PostgresState(url)
  t.after(()=>db.close())
  for (const first of ['desk','batch']) {
    const period = 'winner-'+first
    const workers = [first,first==='desk'?'batch':'desk'].map(source=>{
      const worker = new Worker(new URL('data:text/javascript,'+encodeURIComponent(code)),
        {workerData:{url,approval:{...approved,source,period,application:period}}})
      t.after(async()=>{ await worker.terminate() })
      return {worker,ready:workerMessage(worker,'message')}
    })
    await Promise.all(workers.map(w=>w.ready))
    await owner.query('BEGIN; SELECT pg_advisory_xact_lock(1936286561,1)')
    const results = workers.map(({worker})=>workerMessage(worker,'message'))
    try {
      for (const [i,{worker}] of workers.entries()) {
        worker.postMessage('go')
        const end = Date.now()+1200
        while ((await owner.query(`SELECT FROM pg_locks WHERE locktype='advisory' AND NOT granted
          AND database=(SELECT oid FROM pg_database WHERE datname=current_database())
          AND classid=1936286561 AND objid=1`)).rowCount !== i+1) {
          assert.ok(Date.now()<end,'两个连接必须同时等待同一把状态写锁')
          await delay(5)
        }
      }
    } finally { await owner.query('ROLLBACK') }
    const [[a],[b]] = await Promise.all(results)
    assert.equal(a.state,'registered')
    assert.deepEqual(a,b)
    const row = db.prepare('SELECT first_ref FROM synthetic_actions WHERE aid=$1').get(a.action)
    assert.equal(JSON.parse(String(row?.first_ref))[0],first)
  }
  assert.deepEqual(counts(db),[4,4,2,2])
})

test('D3B 换号仍绑定原人、申请版本、对象与快照，失权隐藏，旧账与草稿隔离',async t=>{
  const {open,url,calls} = fixture(t)
  const legacy = open()
  const pending = legacy.submit(employee,draft)
  const previous = request(legacy)
  const db = new PostgresState(url)
  t.after(()=>db.close())
  let current: SyntheticApproval | null = approved
  const service = new SyntheticOutbox(db,()=>current,()=>true)
  let resolved=0
  const revoked=new SyntheticOutbox(db,()=>++resolved===1 ? approved : null,()=>true)
  assert.deepEqual(revoked.register('revoked'),{state:'denied'})
  assert.deepEqual(counts(db),[0,0,0,0])
  const result = service.register('original')
  assert.ok(result.state==='registered')
  assert.deepEqual(service.register('original'),result)
  assert.deepEqual(service.register('another'),result)
  current={...approved,source:'batch'}
  assert.equal(service.register('original').state,'conflict')
  assert.deepEqual(service.register('batch'),result)
  for (const patch of [{revision:'2'},{object:'7'},{period:'other'},{target:'other'},
    {source:'batch' as const,application:'02',digest:'b'.repeat(64)},{grant:'generation-2'}]) {
    current={...approved,...patch}
    assert.deepEqual(service.register('unused'),{state:'conflict'})
  }
  current={...approved,source:'batch',application:'new',target:'changed'}
  assert.deepEqual(service.register('unused'),{state:'conflict'})
  current={...approved,principal:'second'}
  assert.deepEqual(service.register('unused'),{state:'denied'})
  assert.deepEqual(service.inspect('original'),{state:'review'})
  current={...approved,tenant:'south'}
  assert.deepEqual(service.inspect('original'),{state:'review'})
  current=null
  assert.deepEqual(service.inspect('original'),{state:'denied'})
  assert.deepEqual(service.register('unused'),{state:'denied'})
  current={...approved,expires:1}
  assert.deepEqual(service.register('unused'),{state:'denied'})
  assert.deepEqual(counts(db),[3,2,1,1])
  assert.equal(legacy.read(operator,pending.id).state,'draft')
  assert.equal(legacy.read(operator,previous).state,'requested')
  await assert.rejects(legacy.execute(operator,result.action),fails('NOT_FOUND'))
  assert.deepEqual(calls,[])
})

test('D3B 提交前失败整笔回滚，提交后丢响应重开只读核对，缺事件禁止补造',async t=>{
  const url=freshUrl()
  class Fault extends PostgresState {
    before=true
    override write<T>(run:()=>T): T {
      super.write(()=>{
        run()
        if (this.before) throw Error('合成提交前中断')
      })
      throw Error('合成 COMMIT 回包丢失')
    }
  }
  const db=new Fault(url)
  t.after(()=>db.close())
  const service=new SyntheticOutbox(db,()=>approved,()=>true)
  assert.deepEqual(service.register('original'),{state:'review'})
  assert.deepEqual(counts(db),[0,0,0,0])
  db.before=false
  assert.deepEqual(service.register('original'),{state:'review'})
  db.close()
  const reopened=new PostgresState(url)
  t.after(()=>reopened.close())
  const probe=new SyntheticOutbox(reopened,()=>approved)
  assert.equal(probe.inspect('original').state,'registered')
  assert.deepEqual(probe.inspect('missing'),{state:'review'})
  assert.deepEqual(probe.register('missing'),{state:'review'})
  let checks=0
  assert.deepEqual(new SyntheticOutbox(reopened,()=>++checks===1 ? approved : null).inspect('original'),{state:'denied'})
  assert.deepEqual(counts(reopened),[1,1,1,1])
  const owner=await fixtureOwner(url)
  try { await owner.query('DELETE FROM synthetic_events') } finally { await owner.end() }
  assert.deepEqual(probe.inspect('original'),{state:'review'})
  assert.deepEqual(new SyntheticOutbox(reopened,()=>approved,()=>true).register('another'),{state:'review'})
  assert.deepEqual(counts(reopened),[1,1,1,0])
})

test('D3B 交付前用新只读快照发现另一连接已提交的撤权',t=>{
  const url=freshUrl()
  const writer=new PostgresState(url)
  t.after(()=>writer.close())
  const grantLog=new SyntheticOutbox(writer,()=>approved,()=>true)
  assert.equal(grantLog.register('original').state,'registered')
  // 合成授权源以另一笔已提交命令表示撤权。两次读取之间写入，不在 resolve 中执行。
  class Reader extends PostgresState {
    changed=false
    override read<T>(run:()=>T): T {
      const result=super.read(run)
      if (!this.changed) {
        this.changed=true
        assert.equal(grantLog.register('revoked').state,'registered')
      }
      return result
    }
  }
  const reader=new Reader(url)
  t.after(()=>reader.close())
  const check=new SyntheticOutbox(reader,db=>db.prepare(
    "SELECT 1 FROM synthetic_requests WHERE tenant=$1 AND principal=$2 AND command=$3"
  ).get(approved.tenant,approved.principal,'revoked') ? null : approved)
  assert.deepEqual(check.inspect('original'),{state:'denied'})
  assert.deepEqual(counts(writer),[2,1,1,1])
})

test('D3B 无连接的临时库冷复制，恢复点以后缺失的请求只待核',async t=>{
  const url=freshUrl()
  const original = new URL(url)
  const copy = new URL(url)
  copy.pathname=original.pathname+'_copy'
  const resolveApproval=(_db:PostgresState,command:string)=>({...approved,application:command,object:command})
  const db=new PostgresState(url)
  const before=new SyntheticOutbox(db,resolveApproval,()=>true).register('before')
  assert.equal(before.state,'registered')
  db.close()
  const admin=await fixtureOwner(freshUrl())
  try {
    await admin.query('CREATE DATABASE '+copy.pathname.slice(1)+' TEMPLATE '+original.pathname.slice(1)+' STRATEGY FILE_COPY')
  } finally { await admin.end() }
  const live=new PostgresState(url)
  t.after(()=>live.close())
  assert.equal(new SyntheticOutbox(live,resolveApproval,()=>true).register('after').state,'registered')
  const restored=new PostgresState(copy.href)
  t.after(()=>restored.close())
  const check=new SyntheticOutbox(restored,resolveApproval)
  assert.deepEqual(check.inspect('before'),before)
  assert.deepEqual(check.inspect('after'),{state:'review'})
  assert.deepEqual(check.register('after'),{state:'review'})
  assert.deepEqual(counts(restored),[1,1,1,1])
  assert.deepEqual(counts(live),[2,2,2,2])
})

test('草稿绑定租户、所属用户、员工和特定操作者，提交者不能自行选择确认人', t => {
  const db = fixture(t).open()
  const injected = { ...draft, operatorId: 'alice', tenantId: 'south', state: 'confirmed' }
  const row = db.submit(employee, injected)
  assert.equal(row.state, 'draft')
  assert.equal(row.operatorId, operator.userId)
  assert.equal(row.tenantId, 'north')
  assert.deepEqual(db.read(operator, row.id), row)
  for (const identity of [
    { ...employee, tenantId: 'south' }, { ...employee, userId: 'other' },
    { ...employee, employeeId: 'other' }, { ...operator, tenantId: 'south' },
    { ...operator, userId: employee.userId },
  ]) {
    assert.throws(() => db.read(identity, row.id), fails('NOT_FOUND'))
  }
  assert.throws(() => db.submit({ ...employee, userId: 'other' }, draft), fails('FORBIDDEN'))
  assert.throws(() => db.submit(employee, { ...draft, operation: 'other' }), fails('FORBIDDEN'))
  assert.throws(() => db.submit(employee, { ...draft, target: ' ' }), fails('INVALID_DRAFT'))
  assert.throws(() => db.confirm({ ...operator, userId: 'other' }, row.id, proof(row)), fails('NOT_FOUND'))
  // @ts-expect-error 即便无类型调用方把员工身份当成操作者，也必须被拒绝。
  assert.throws(() => db.confirm(employee, row.id, proof(row)), fails('FORBIDDEN'))
})

test('明确确认绑定单份草稿，不能跳步、重复申请或绕过实时授权', async t => {
  const { open, calls } = fixture(t)
  let current: string | null = operator.userId
  const db = open(undefined, () => current)
  const first = db.submit(employee, draft)
  const second = db.submit(employee, draft)
  const { id } = first
  assert.notEqual(first.digest, second.digest)
  assert.throws(() => db.request(operator, id), fails('INVALID_STATE'))
  assert.throws(() => db.confirm(operator, id, proof(second)), fails('UNCONFIRMED'))
  assert.throws(() => db.confirm(operator, id, { approved: false, digest: first.digest }), fails('UNCONFIRMED'))
  current = null
  assert.throws(() => db.confirm(operator, id, proof(first)), fails('FORBIDDEN'))
  current = operator.userId
  assert.equal(db.confirm(operator, id, proof(first)).state, 'confirmed')
  assert.throws(() => db.confirm(operator, id, proof(first)), fails('INVALID_STATE'))
  await assert.rejects(db.execute(operator, id), fails('INVALID_STATE'))
  current = 'replacement'
  assert.throws(() => db.request(operator, id), fails('FORBIDDEN'))
  const replacement = { ...operator, userId: current }
  assert.throws(() => db.request(replacement, id), fails('NOT_FOUND'))
  current = operator.userId
  assert.equal(db.request(operator, id).state, 'requested')
  assert.throws(() => db.request(operator, id), fails('INVALID_STATE'))
  current = null
  await assert.rejects(db.execute(operator, id), fails('FORBIDDEN'))
  assert.deepEqual(calls, [])
})

test('两个连接仅能认领一次，完成回执跨重启保留，申请不能重放', async t => {
  const { open, calls } = fixture(t)
  const first = open()
  const id = request(first)
  first.close()
  const gate = Promise.withResolvers<void>()
  const worker = open(async command => {
    assert.equal(command.content, draft.content)
    assert.equal(command.target, draft.target)
    calls.push(command.id)
    await gate.promise
    return { status: 'completed', receipt: 'fake-1' }
  })
  assert.equal(worker.read(operator, id).state, 'requested')
  const pending = worker.execute(operator, id)
  const competitor = open()
  assert.equal(competitor.read(operator, id).state, 'executing')
  await assert.rejects(competitor.execute(operator, id), fails('INVALID_STATE'))
  gate.resolve()
  assert.equal(await pending, 'completed')
  worker.close()
  competitor.close()
  const resumed = open()
  const row = resumed.read(operator, id)
  assert.equal(row.receipt, 'fake-1')
  assert.equal(row.state, 'completed')
  assert.ok(row.confirmedAt && row.requestedAt && row.claimedAt && row.finishedAt)
  await assert.rejects(resumed.execute(operator, id), fails('INVALID_STATE'))
  assert.deepEqual(calls, [id])
})

test('不明确回执、无有效回执、抛错均转人工核查，永不自动重试', async t => {
  const { open, calls } = fixture(t)
  const db = open(async ({ id }) => {
    calls.push(id)
    if (calls.length === 1) return { status: 'unknown' }
    if (calls.length === 2) return { status: 'completed', receipt: '   ' }
    throw new Error('上游可能已经执行')
  })
  for (let i = 0; i < 3; i++) {
    const id = request(db)
    assert.equal(await db.execute(operator, id), 'review')
    assert.equal(db.read(operator, id).reason, 'unknown')
    assert.throws(() => db.request(operator, id), fails('INVALID_STATE'))
    await assert.rejects(db.execute(operator, id), fails('INVALID_STATE'))
  }
  db.close()
  const next = open()
  assert.equal(calls.length, 3)
  for (const id of calls) assert.equal(next.read(operator, id).state, 'review')
})

test('适配器超时，迟到回执不可覆盖核查状态', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const { open } = fixture(t)
  const gate = Promise.withResolvers<void>()
  const db = open(async () => {
    await gate.promise
    return { status: 'completed', receipt: 'late' }
  })
  const id = request(db)
  const pending = db.execute(operator, id)
  t.mock.timers.tick(30_001)
  assert.equal(await pending, 'review')
  gate.resolve()
  await assert.rejects(db.execute(operator, id), fails('INVALID_STATE'))
  const after = db.read(operator, id)
  assert.equal(after.reason, 'timeout')
  assert.equal(after.receipt, null)
})

test('原执行者失联，新实例启动时将已过期的申请转核查，无再次认领', async t => {
  const now = Date.now()
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now })
  const { open, calls } = fixture(t)
  const worker = open(() => new Promise(() => {}))
  const id = request(worker)
  const pending = worker.execute(operator, id)
  // 只推进墙上时钟，不触发原执行者的计时器。
  t.mock.timers.setTime(now + 31_000)
  const fresh = open()
  const row = fresh.read(operator, id)
  assert.equal(row.state, 'review')
  assert.equal(row.reason, 'timeout')
  await assert.rejects(fresh.execute(operator, id), fails('INVALID_STATE'))
  worker.close()
  assert.equal(await pending, 'review')
  assert.deepEqual(calls, [])
})

test('正常关停只将本实例未完成的动作转为人工核查', async t => {
  const { open } = fixture(t)
  const active = open(() => new Promise(() => {}))
  const id = request(active)
  const pending = active.execute(operator, id)
  open().close()
  assert.equal(active.read(operator, id).state, 'executing')
  active.close()
  assert.equal(await pending, 'review')
  const db = open()
  assert.equal(db.read(operator, id).reason, 'unknown')
  await assert.rejects(db.execute(operator, id), fails('INVALID_STATE'))
})

function lookupKey({ id, tenantId, operatorId, operation, target, digest }: Action): ActionLookupKey {
  return { id, tenantId, operatorId, operation, target, digest }
}

function receipt(key: ActionLookupKey): LookupReceipt {
  return { ...key, status: 'completed', receipt: 'demo-' + key.id, validUntil: Date.now() + 60_000,
    proof: 'local-proof-' + key.id }
}

function syntheticLedger() {
  const executions: string[] = []
  const queries: ActionLookupKey[] = []
  const records = new Map<string, LookupReceipt>()
  const execute: Adapter = async ({ id, tenantId, operatorId, operation, target, digest }) => {
    executions.push(id)
    records.set(id, receipt({ id, tenantId, operatorId, operation, target, digest }))
    return { status: 'unknown' } // 对方已入账，执行响应未返回凭据。
  }
  const reconciliation: Reconciliation = {
    authorize: () => 'grant-1',
    lookup: async key => {
      queries.push({ ...key })
      return records.get(key.id) ?? { status: 'not_found' }
    },
    verify(key, candidate) {
      assert.equal(typeof this.authorize, 'function')
      const saved = records.get(key.id)
      return !!saved && saved.receipt === candidate.receipt && saved.proof === candidate.proof &&
        saved.validUntil === candidate.validUntil
    },
  }
  return { execute, reconciliation, executions, queries, records }
}

test('执行回执丢失后按原编号核对，并发和跨重启只承认一份回执', async t => {
  const { open } = fixture(t)
  const { execute, reconciliation, executions, records } = syntheticLedger()
  const first = open(execute)
  const id = request(first)
  assert.equal(await first.execute(operator, id), 'review')
  const original = first.read(operator, id)
  first.close()

  const release = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
  let lookups = 0
  const concurrent: Reconciliation = { ...reconciliation, lookup: async (key, signal) => {
    assert.deepEqual(key, lookupKey(original))
    assert.ok(Object.isFrozen(key))
    const gate = release[lookups++]
    const found = await reconciliation.lookup(key, signal)
    await gate.promise
    return found
  } }
  const left = open(execute, resolve, concurrent)
  const right = open(execute, resolve, concurrent)
  const pending = left.reconcile(operator, id)
  const ahead = right.reconcile(operator, id)
  assert.equal(lookups, 2)
  release[1].resolve()
  const completed = await ahead
  assert.equal(completed.state, 'completed')
  assert.equal(completed.result, 'verified')
  release[0].resolve()
  const concurrentReadAt = Date.now()
  const concurrentRead = await pending
  assert.ok(concurrentRead.checkedAt >= concurrentReadAt)
  assert.deepEqual(concurrentRead, { ...completed, result: 'already_completed', checkedAt: concurrentRead.checkedAt })

  const saved = right.read(operator, id)
  assert.equal(saved.claimedAt, original.claimedAt)
  assert.equal(saved.deadline, original.deadline)
  assert.equal(saved.finishedAt, completed.checkedAt)
  assert.equal(saved.receipt, records.get(id)?.receipt)
  assert.equal(saved.reason, null)
  assert.ok(!JSON.stringify(saved).includes('local-proof-'))
  left.close()
  right.close()
  const reopened = open(execute, resolve, concurrent)
  const laterAt = Date.now()
  const later = await reopened.reconcile(operator, id)
  assert.ok(later.checkedAt >= laterAt)
  assert.deepEqual(later, { ...completed, result: 'already_completed', checkedAt: later.checkedAt })
  assert.throws(() => reopened.request(operator, id), fails('INVALID_STATE'))
  await assert.rejects(reopened.execute(operator, id), fails('INVALID_STATE'))
  assert.deepEqual(executions, [id])
  assert.equal(lookups, 2)
})

test('缺记录、冲突、失败、过期和伪造成功均保持待核，只有独立验真后才完成', async t => {
  const { open } = fixture(t)
  const { execute, reconciliation, executions, records } = syntheticLedger()
  let lookup: Reconciliation['lookup'] = async () => ({ status: 'not_found' })
  let verify: Reconciliation['verify'] = reconciliation.verify
  const db = open(execute, resolve, { ...reconciliation,
    lookup: (key, signal) => lookup(key, signal), verify: (key, record) => verify.call(reconciliation, key, record),
  })
  const id = request(db)
  assert.equal(await db.execute(operator, id), 'review')
  const original = db.read(operator, id)
  const authentic = records.get(id)!
  for (const [result, response] of [
    ['not_found', { status: 'not_found' }],
    ['conflict', { status: 'conflict' }],
    ['failed', { status: 'failed' }],
    ['expired', { status: 'expired' }],
    ['expired', { ...authentic, validUntil: Date.now() - 1 }],
    ['conflict', { ...authentic, receipt: 'a raw body must not persist' }],
    ['conflict', { ...authentic, proof: '伪造凭证（字段完全匹配）' }],
    ['conflict', { ...authentic, receipt: 'fake-but-well-formed' }],
    ['failed', null],
    ...Object.keys(lookupKey(original)).map(field => ['conflict', { ...authentic, [field]: 'wrong-value' }]),
  ] as const) {
    lookup = async () => response
    const check = await db.reconcile(operator, id)
    assert.equal(check.state, 'review')
    assert.equal(check.result, result)
    assert.ok(check.checkedAt >= original.finishedAt!)
    assert.ok(check.nextStep.length)
    assert.ok(!Object.hasOwn(check, 'receipt'))
    assert.deepEqual(db.read(operator, id), original)
  }
  lookup = async () => { throw new Error('对方的原始错误') }
  assert.equal((await db.reconcile(operator, id)).result, 'failed')
  lookup = reconciliation.lookup
  verify = () => { throw new Error('验签密钥或原始内容') }
  assert.equal((await db.reconcile(operator, id)).result, 'failed')
  assert.deepEqual(db.read(operator, id), original)
  verify = reconciliation.verify
  assert.equal((await db.reconcile(operator, id)).result, 'verified')
  assert.deepEqual(executions, [id])
})

test('查账前拒绝猜编号、错误角色、未申请、撤权和缺配置，途中撤权或重新授权丢弃响应', async t => {
  const { open } = fixture(t)
  const { execute, reconciliation, executions } = syntheticLedger()
  let current: string | null = operator.userId
  let grant: string | null = 'first-grant'
  let lookups = 0
  let pause = Promise.withResolvers<void>()
  const db = open(execute, () => current, { ...reconciliation,
    authorize: () => grant,
    lookup: async (key, signal) => {
      lookups++
      await pause.promise
      return reconciliation.lookup(key, signal)
    },
  })
  const id = request(db)
  await assert.rejects(db.reconcile(operator, id), fails('INVALID_STATE'))
  await db.execute(operator, id)
  await assert.rejects(open().reconcile(operator, id), fails('RECONCILIATION_UNAVAILABLE'))
  for (const identity of [{ ...operator, tenantId: 'south' }, { ...operator, userId: 'replacement' }]) {
    await assert.rejects(db.reconcile(identity, id), error => error instanceof ActionError &&
      error.code === 'NOT_FOUND' && !!error.nextStep && !error.nextStep.includes(id))
  }
  // @ts-expect-error 运行时也需要拒绝被冒用为操作者的员工身份。
  await assert.rejects(db.reconcile(employee, id), fails('FORBIDDEN'))
  current = 'replacement'
  await assert.rejects(db.reconcile(operator, id), fails('FORBIDDEN'))
  current = operator.userId
  grant = null
  await assert.rejects(db.reconcile(operator, id), fails('FORBIDDEN'))
  assert.equal(lookups, 0)

  grant = 'first-grant'
  const revoked = db.reconcile(operator, id)
  current = null
  grant = null
  pause.resolve()
  await assert.rejects(revoked, fails('FORBIDDEN'))

  current = operator.userId
  grant = 'new-grant'
  pause = Promise.withResolvers<void>()
  const replaced = db.reconcile(operator, id)
  grant = null
  grant = 'third-grant'
  pause.resolve()
  await assert.rejects(replaced, fails('FORBIDDEN'))
  assert.equal(db.read(operator, id).state, 'review')
  assert.equal((await db.reconcile(operator, id)).result, 'verified')
  assert.deepEqual(executions, [id])
})

test('执行超时与迟到回执隔离，查账超时和关停不接管迟到结果', async t => {
  const now = Date.now()
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now })
  const { open } = fixture(t)
  const { execute, executions, reconciliation } = syntheticLedger()
  const running = Promise.withResolvers<void>()
  const late = open(async command => {
    await execute(command)
    await running.promise
    return { status: 'completed', receipt: 'late-execution-reply' }
  })
  const id = request(late)
  const execution = late.execute(operator, id)
  t.mock.timers.tick(30_001)
  assert.equal(await execution, 'review')
  running.resolve()

  const delay = Promise.withResolvers<void>()
  let signal: AbortSignal | undefined
  const slow = open(execute, resolve, { ...reconciliation, lookup: async (key, cancellation) => {
    signal = cancellation
    await delay.promise
    return reconciliation.lookup(key, cancellation)
  } })
  const timedOut = slow.reconcile(operator, id)
  t.mock.timers.tick(10_001)
  assert.equal((await timedOut).result, 'expired')
  assert.equal(signal?.aborted, true)
  assert.equal(slow.read(operator, id).reason, 'timeout')
  assert.equal(slow.read(operator, id).receipt, null)

  const closed = slow.reconcile(operator, id)
  slow.close()
  await assert.rejects(closed, fails('ACTION_CLOSED'))
  assert.equal(signal?.aborted, true)
  delay.resolve()
  const fresh = open(execute, resolve, reconciliation)
  assert.equal(fresh.read(operator, id).state, 'review')
  assert.equal((await fresh.reconcile(operator, id)).result, 'verified')
  assert.equal(fresh.read(operator, id).receipt, 'demo-' + id)
  await assert.rejects(fresh.execute(operator, id), fails('INVALID_STATE'))
  assert.deepEqual(executions, [id])
})

test('授权检查与外部读取分属事务，验真期间过期或撤权也不提交', async t => {
  const now = Date.now()
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now })
  const { url, open } = fixture(t)
  const { execute, reconciliation, executions } = syntheticLedger()
  const original = open(execute)
  const id = request(original)
  await original.execute(operator, id)
  original.close()
  const raw = new PostgresState(url)
  let grant: string | null = 'grant-1'
  let onVerified = () => t.mock.timers.setTime(now + 60_000)
  let lookups = 0
  const db = new BusinessActions(raw, resolve, execute, {
    authorize: () => {
      assert.equal(raw.isTransaction, true)
      return grant
    },
    lookup: (key, signal) => {
      assert.equal(raw.isTransaction, false)
      lookups++
      return reconciliation.lookup(key, signal)
    },
    verify: (key, candidate) => {
      assert.equal(raw.isTransaction, false)
      onVerified()
      return reconciliation.verify(key, candidate)
    },
  })
  try {
    let blocked!: Promise<void>
    raw.write(() => {
      blocked = assert.rejects(db.reconcile(operator, id), fails('ACTION_TRANSACTION_ACTIVE'))
      assert.equal(raw.isTransaction, true)
    })
    await blocked
    assert.equal(raw.isTransaction, false)
    assert.equal(lookups, 0)
    // 将时钟设到凭证有效期边界，等待查账的 10 秒也尚未走完。
    t.mock.timers.setTime(now + 59_000)
    assert.equal((await db.reconcile(operator, id)).result, 'expired')
    assert.equal(db.read(operator, id).state, 'review')
    t.mock.timers.setTime(now + 59_000)
    onVerified = () => { grant = null }
    await assert.rejects(db.reconcile(operator, id), fails('FORBIDDEN'))
    assert.equal(db.read(operator, id).receipt, null)
    assert.equal(lookups, 2)
    assert.deepEqual(executions, [id])
  } finally {
    db.close()
  }
})

test('D2 · 仅原会话、原操作者和有效授权可核对，断线后同号回读不重复执行', async t => {
  const {open, url} = fixture(t)
  let now = Date.now()
  const directory = new Directory(new PostgresState(url), () => now)
  const workspace = new PgWorkspace(url, createAnswer())
  const actor = {tenantId:'north', userId:'reviewer'}
  const subject = directory.subject(actor)
  const original = {...subject, kind:'operator'} as const
  const ledger = syntheticLedger()
  let entry: string | null = 'entry-1'
  let target: string | null = 'target-1'
  let during = () => {}
  const actions = open(ledger.execute, p => p.target === draft.target ? actor.userId : null, {
    ...ledger.reconciliation,
    authorize: () => target,
    async lookup(key, signal) {
      during()
      return ledger.reconciliation.lookup(key, signal)
    },
  })
  const access = {actions, grant: () => entry}
  const server = createApp(workspace,'offline',directory,undefined,undefined,undefined,undefined,access)
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()))
    directory.close()
    await workspace.close()
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const {port} = address
  const origin = 'http://127.0.0.1:' + port
  async function account(who = actor) {
    const password = await directory.provision(who,who.userId)
    return async () => {
      const token = await directory.login(who.tenantId,who.userId,password)
      const headers = {origin, cookie:'sispace_team_' + port + '=' + token,
        'x-csrf-token':directory.session(token)!.csrf, 'content-type':'application/json'}
      return async (body?: unknown, expected = 200, signal?: AbortSignal) => {
        const response = await fetch(origin + '/api/workflows' + (body ? '/reconcile' : ''), {
          headers, method:body ? 'POST' : 'GET', body:JSON.stringify(body), signal,
        })
        assert.equal(response.status, expected)
        return response.json()
      }
    }
  }
  const login = await account()
  let read = await login()
  const other = await (await account({...actor,userId:'other'}))()
  const south = await (await account({...actor,tenantId:'south'}))()
  const row = actions.submit({...employee,tenantId:subject.tenantId},draft)
  const {id} = row
  actions.confirm(original,id,proof(row))
  actions.request(original,id)
  await actions.execute(original,id)
  assert.equal((await read()).canReconcile,true)
  await read({id,operatorId:'reviewer'},400)
  await read({id:'bad'},400)
  await south({id},404)
  await other({id},404)
  entry = null
  assert.equal((await read()).canReconcile,undefined)
  await read({id},403)
  entry = 'entry-2'
  assert.equal(ledger.queries.length,0)
  during = () => {entry = 'entry-3'}
  await read({id},403)
  during = () => {target = null}
  await read({id},403)
  target = 'target-2'
  during = () => {now += 31 * 60_000}
  await read({id},401)
  assert.equal(actions.read(original,id).state,'review')
  read = await login()
  const saved = ledger.records.get(id)!
  ledger.records.delete(id)
  during = () => {}
  const missing = await read({id})
  assert.equal(missing.state,'review')
  assert.equal(missing.result,'not_found')
  ledger.records.set(id,saved)
  const controller = new AbortController()
  during = () => controller.abort()
  await assert.rejects(read({id},200,controller.signal), {name:'AbortError'})
  const before = Date.now()
  const result = await read({id})
  assert.deepEqual(result,{id,state:'completed',result:'already_completed',checkedAt:result.checkedAt})
  assert.ok(result.checkedAt >= before)
  target = null
  await read({id},403)
  assert.equal(ledger.queries.length,5)
  assert.deepEqual(ledger.executions,[id])
  access.actions = open()
  assert.equal((await read()).canReconcile,undefined)
  await read({id},403)
})
