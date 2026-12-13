import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import type { Answer, AnswerInput } from '../contracts.ts'
import { Directory } from '../identity/index.ts'
import { PostgresState } from '../postgres/state.ts'
import { Problem } from '../platform/validation.ts'
import { PgWorkspace } from './publication-fixture.ts'
import { fixtureOwner, freshUrl } from './fresh.ts'

const owner = { tenantId: 'A', userId: 'owner' }
const member = { tenantId: 'A', userId: 'one' }
const other = { tenantId: 'A', userId: 'two' }
const outsider = { tenantId: 'B', userId: 'one' }
const role = { name: '照护助手', instructions: '仅用于运行的员工说明' }
const source = { title: '兰花栽培', content: '模拟资料 Q-23' }
const deny = (status = 404) => (e: unknown) => e instanceof Problem && e.status === status
const answer: Answer = async input => ({ text: '答复 ' + input.text })
const question = (employeeId: string) => ({ employeeId, requestId: 'key', text: '兰花栽培' })

async function fixture(t: TestContext, model: Answer = answer) {
  const url = freshUrl()
  const open = (adapter: Answer = model) => {
    const db = new PgWorkspace(url, adapter)
    t.after(() => db.close())
    return db
  }
  const db = open()
  const employee = await db.createEmployee(owner, role)
  const doc = await db.addKnowledge(owner, employee.id, source)
  return { db, open, url, employee, id: employee.id, doc }
}

function pause(expected = 1) {
  const ready = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  return {
    started: ready.promise, finish: release.resolve,
    wait: () => {
      if (--expected === 0) ready.resolve()
      return release.promise
    },
  }
}

test('受邀者只可咨询和看本轮来源，不能读取指令、列出资料、改配置或转授权', async t => {
  const inputs: AnswerInput[] = []
  const { db, employee, id, doc } = await fixture(t, async input => { inputs.push(input); return answer(input) })
  await db.addKnowledge(owner, id, { title: '其他资料', content: '不相关的内部说明' })
  await db.shareEmployee(owner, id, member)
  assert.deepEqual(await db.employees(owner), [employee])
  const roster = await db.employees(member)
  assert.equal(roster.length, 1)
  const { accessVersion, ...visible } = roster[0]
  assert.ok(typeof accessVersion === 'string' && /^[0-9a-f]{64}$/.test(accessVersion), '成员版本格式无效')
  assert.deepEqual(visible, { id, name: role.name, instructions: '', access: 'member' })
  assert.deepEqual(await db.members(owner, id), [member.userId])
  for (const operation of [
    () => db.members(member, id), () => db.shareEmployee(member, id, other),
    () => db.unshareEmployee(member, id, member), () => db.updateEmployee(member, id, role, employee.profileVersion),
    () => db.knowledge(member, id), () => db.addKnowledge(member, id, source),
    () => db.revokeKnowledge(member, id, doc.id),
  ]) await assert.rejects(operation, deny())
  const result = await db.turn(member, question(id))
  assert.deepEqual(inputs[0].employee, { id, ...role })
  assert.deepEqual(inputs[0].sources, [doc])
  assert.deepEqual(result.messages[1].sources, [doc])
  assert.doesNotMatch(JSON.stringify(result), /员工说明|不相关的内部说明|grantId/)
})

test('跨租户同名用户、自邀、未受邀者均不能越权，不能借同名身份撤销授权', async t => {
  const { db, id } = await fixture(t)
  await assert.rejects(db.shareEmployee(owner, id, owner), deny(400))
  await assert.rejects(db.shareEmployee(owner, id, outsider), deny())
  await db.shareEmployee(owner, id, member)
  const thread = await db.turn(member, question(id))
  await assert.rejects(db.unshareEmployee(owner, id, outsider), deny())
  for (const user of [outsider, other, { ...owner, tenantId: 'B' }]) {
    assert.deepEqual(await db.employees(user), [])
    assert.deepEqual(await db.conversations(user), [])
    await assert.rejects(db.history(user, thread.id), deny())
    await assert.rejects(db.turn(user, question(id)), deny())
  }
  assert.deepEqual(await db.members(owner, id), [member.userId])
})

test('三位咨询者可并发用相同请求号，所有者和成员都只能看到自己的私聊与记忆', async t => {
  const inputs: AnswerInput[] = []
  const users = [owner, member, other]
  const gate = pause(users.length)
  const { db, id, open } = await fixture(t, async input => {
    inputs.push(input)
    await gate.wait()
    return answer(input)
  })
  await db.shareEmployee(owner, id, member)
  await db.shareEmployee(owner, id, other)
  const asks = users.map(user => ({ ...question(id), text: '只属于 ' + user.userId }))
  const sessions = users.map(() => open())
  const pending = users.map((user, i) => sessions[i].turn(user, asks[i]))
  await gate.started
  await assert.rejects(db.turn(member, asks[1]), deny(409))
  gate.finish()
  const threads = await Promise.all(pending)
  assert.equal(new Set(threads.map(thread => thread.id)).size, users.length)
  for (const [i, user] of users.entries()) {
    const own = threads[i]
    assert.deepEqual((await db.conversations(user)).map(c => c.id), [own.id])
    assert.deepEqual(await db.turn(user, asks[i]), own)
    const foreign = threads[(i + 1) % users.length]
    await assert.rejects(db.history(user, foreign.id), deny())
    const followup = { ...asks[i], requestId: 'next', text: '继续' }
    await assert.rejects(db.turn(user, { ...followup, conversationId: foreign.id }), deny())
    await db.turn(user, { ...followup, conversationId: own.id })
    assert.deepEqual(inputs.at(-1)?.history, own.messages.map(({ role, text }) => ({ role, text })))
  }
  assert.equal(inputs.length, users.length * 2)
})

test('重复邀请保留会话，再授权和重启都不能恢复撤销前的私聊、上下文与幂等回放', async t => {
  const inputs: AnswerInput[] = []
  const { db, open, id } = await fixture(t, async input => { inputs.push(input); return answer(input) })
  await db.shareEmployee(owner, id, member)
  const q = question(id)
  const [{accessVersion: original}] = await db.employees(member)
  assert.ok(original, '成员版本须存在')
  const thread = await db.turn(member, q)
  await db.shareEmployee(owner, id, member)
  assert.ok((await db.employees(member))[0].accessVersion === original, '重复邀请须复用成员版本')
  assert.deepEqual(await db.turn(member, {...q, expectedAccessVersion: original}), thread)
  await db.unshareEmployee(owner, id, member)
  assert.deepEqual(await db.employees(member), [])
  assert.deepEqual(await db.members(owner, id), [])
  await assert.rejects(db.history(member, thread.id), deny())
  await assert.rejects(db.turn(member, q), deny())
  await db.shareEmployee(owner, id, member)
  await db.close()
  const fresh = open()
  assert.deepEqual(await fresh.conversations(member), [])
  assert.deepEqual(await fresh.conversations(owner), [])
  for (const user of [member, owner]) await assert.rejects(fresh.history(user, thread.id), deny())
  await assert.rejects(fresh.turn(member, q), deny())
  const next = { ...q, requestId: 'new' }
  const [{accessVersion: current}] = await fresh.employees(member)
  assert.ok(current && current !== original, '成员版本须跨重新授权变化')
  await assert.rejects(fresh.turn(member, {...next, expectedAccessVersion: original}), deny())
  await assert.rejects(fresh.turn(member, { ...next, conversationId: thread.id }), deny())
  assert.notEqual((await fresh.turn(member, {...next, expectedAccessVersion: current})).id, thread.id)
  assert.deepEqual(inputs[1].history, [])
  assert.equal(inputs.length, 2)
})

test('撤销期间的首轮和追问不能落库，立即再次授权也不能接收旧响应', async t => {
  const { db, open, id, url } = await fixture(t)
  await db.shareEmployee(owner, id, member)
  const q = question(id)
  const first = await db.turn(member, q)
  const gate = pause(2)
  const worker = open(async () => { await gate.wait(); return { text: '应被丢弃' } })
  const next = { ...q, requestId: 'next' }
  const pending = worker.turn(member, next)
  const pendingFollowup = worker.turn(member, { ...q, requestId: 'follow', conversationId: first.id })
  await gate.started
  const check = await fixtureOwner(url)
  t.after(() => check.end())
  await check.query("SET search_path = pg_catalog, sispace; SET sispace.tenant='A'; SET sispace.actor='owner'")
  const grant = (await check.query('SELECT grant_id FROM members WHERE employee=$1', [id])).rows[0].grant_id
  await db.unshareEmployee(owner, id, member)
  await db.shareEmployee(owner, id, member)
  gate.finish()
  await Promise.all([pending, pendingFollowup].map(p => assert.rejects(p, deny())))
  await assert.rejects(db.turn(member, next), deny())
  assert.deepEqual(await db.conversations(member), [])
  // 新授权会隐藏旧行。只在回滚的验收事务里还原原授权，核实旧授权下也没有多余的写入。
  await check.query('BEGIN')
  try {
    assert.equal((await check.query('UPDATE members SET grant_id=$1 WHERE employee=$2 AND member=$3',
      [grant, id, member.userId])).rowCount, 1)
    await check.query("SELECT set_config('sispace.actor',$1,true)", [member.userId])
    assert.deepEqual((await check.query('SELECT id FROM chats')).rows, [{ id: first.id }])
    assert.deepEqual((await check.query('SELECT chat FROM turns')).rows, [{ chat: first.id }])
  } finally { await check.query('ROLLBACK') }
  assert.deepEqual(await db.conversations(member), [])
})

test('会话或在职状态失效时拒绝新问题、重放和生成中的提交', async t => {
  const { db, open, id } = await fixture(t)
  await db.shareEmployee(owner, id, member)
  const first = await db.turn(member, question(id))
  await assert.rejects(db.turn(member, question(id), () => false), deny(401))
  const gate = pause()
  let valid = true
  const worker = open(async () => { await gate.wait(); return { text: '应被丢弃' } })
  const q = { ...question(id), requestId: 'next', conversationId: first.id }
  const pending = worker.turn(member, q, () => valid)
  await gate.started
  valid = false
  gate.finish()
  await assert.rejects(pending, deny(401))
  await assert.rejects(db.turn(member, { ...q, requestId: 'new' }, () => false), deny(401))
  assert.deepEqual(await db.history(member, first.id), first)
})

test('撤回知识同时清除各人的直接和间接答复，阻止在途回答落库', async t => {
  const { db, open, id, doc } = await fixture(t, async () => ({ text: '私有资料 Q-23' }))
  await db.shareEmployee(owner, id, member)
  await db.shareEmployee(owner, id, other)
  const users = [owner, member, other]
  const q = question(id)
  const threads = await Promise.all(users.map(async user => {
    const first = await db.turn(user, q)
    return db.turn(user, { ...q, requestId: 'follow', text: '继续', conversationId: first.id })
  }))
  const gate = pause()
  const pending = open(async () => { await gate.wait(); return { text: '私有资料 Q-23' } }).turn(member, {
    ...q, requestId: 'third', text: '继续', conversationId: threads[1].id,
  })
  await gate.started
  await db.revokeKnowledge(owner, id, doc.id)
  gate.finish()
  await assert.rejects(pending, deny(409))
  for (const [i, user] of users.entries()) {
    const cleaned = await db.history(user, threads[i].id)
    assert.equal(cleaned.messages.filter(m => m.redacted).length, 2)
    assert.doesNotMatch(JSON.stringify(cleaned), /Q-23/)
    assert.deepEqual(await db.turn(user, q), cleaned)
  }
})

test('版本按组织隔离，随配置、知识和授权提交变化，私聊、重复邀请、回滚不触发', async t => {
  const { db, open, id, doc, employee } = await fixture(t)
  const client = open()
  const outside = await client.revision(outsider)
  let previous = await client.revision(member)
  for (const change of [
    () => db.createEmployee(owner, role), () => db.updateEmployee(owner, id, { ...role, name: '新名称' }, employee.profileVersion),
    () => db.addKnowledge(owner, id, source), () => db.revokeKnowledge(owner, id, doc.id),
    () => db.shareEmployee(owner, id, member), () => db.unshareEmployee(owner, id, member),
    () => db.shareEmployee(owner, id, member),
  ]) {
    await change()
    const version = await client.revision(member)
    assert.notEqual(version, previous)
    assert.equal(version, await db.revision(owner))
    previous = version
  }
  await db.turn(member, question(id))
  await db.shareEmployee(owner, id, member)
  await assert.rejects(db.seed(member, [{ ...role, knowledge: [{ ...source, title: '' }] }]), deny(400))
  assert.equal(await client.revision(member), previous)
  assert.equal(await client.revision(outsider), outside)
})

test('重启后新增授权保留所有者私聊，旧消息不向成员开放', async t => {
  const { db, open, id } = await fixture(t)
  const q = question(id)
  const own = await db.turn(owner, q)
  await db.close()
  const next = open()
  await next.shareEmployee(owner, id, member)
  assert.deepEqual(await next.turn(owner, q), own)
  await assert.rejects(next.history(member, own.id), deny())
  assert.notEqual((await next.turn(member, q)).id, own.id)
})

test('目录授权限定原组织、账号版本和原会话有效期，失败不改变授权', async t => {
  const url = freshUrl()
  let now = Date.now()
  const directory = new Directory(new PostgresState(url), () => now)
  const db = new PgWorkspace(url, answer)
  t.after(async () => { await db.close(); directory.close() })
  const first = { tenantId: 'north', userId: 'owner' }
  const second = { ...first, tenantId: 'south' }
  const actor = directory.subject(first)
  const { id } = await db.createEmployee(actor, role)
  async function credentials(account: typeof first) {
    const password = await directory.provision(account, '负责人')
    await directory.provision({ ...account, userId: 'one' }, '成员')
    const token = await directory.login(account.tenantId, account.userId, password)
    return directory.sharingAuthority(account, token, 'one')
  }
  const local = await credentials(first)
  const foreign = await credentials(second)
  await assert.rejects(db.changeSharing(actor, id, true, foreign), deny(401))
  assert.deepEqual(await db.members(actor, id), [])
  await db.changeSharing(actor, id, true, local)
  now += 30 * 60_000
  await assert.rejects(db.changeSharing(actor, id, false, local), deny(401))
  assert.deepEqual(await db.members(actor, id), ['one'])
})
