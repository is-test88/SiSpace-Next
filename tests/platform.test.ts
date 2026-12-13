import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import type { Answer, AnswerInput } from '../contracts.ts'
import { Problem } from '../platform/validation.ts'
import { Database } from '../postgres/database.ts'
import { PgWorkspace } from './publication-fixture.ts'
import { freshUrl } from './fresh.ts'

const alice = { tenantId: 'north', userId: 'alice' }
const bob = { tenantId: 'north', userId: 'bob' }
const otherAlice = { tenantId: 'south', userId: 'alice' }
const template = {
  name: '园艺助手', instructions: '回答植物养护问题',
  knowledge: [{ title: '兰花浇水指南', content: '专属资料编号 K-75419' }],
}
const ok: Answer = async () => ({ text: '已有回答' })
const rejected = (status: number, code?: string) => (error: unknown) =>
  error instanceof Problem && error.status === status && (!code || error.code === code)

function database(t: TestContext, url = freshUrl()) {
  return (answer: Answer = ok) => {
    const db = new PgWorkspace(url, answer)
    t.after(() => db.close())
    return db
  }
}

// 等待占用请求的事务完成，确实进入模型后再执行并发操作。
function delayed(expected = 1) {
  const ready = Promise.withResolvers<void>()
  const reply = Promise.withResolvers<{ text: string }>()
  return {
    started: ready.promise, finish: reply.resolve,
    answer: () => {
      if (--expected === 0) ready.resolve()
      return reply.promise
    },
  }
}

test('员工、资料、会话、请求键同时隔离租户与用户，越权访问统一 404', async t => {
  const db = database(t)()
  const employee = await db.createEmployee(alice, template)
  const source = await db.addKnowledge(alice, employee.id, template.knowledge[0])
  const q = { employeeId: employee.id, requestId: '1', text: '如何给兰花浇水？' }
  const thread = await db.turn(alice, q)
  for (const actor of [bob, otherAlice, { ...alice, userId: "' OR 1=1 --" }]) {
    assert.deepEqual(await db.employees(actor), [])
    assert.deepEqual(await db.conversations(actor), [])
    const own = await db.createEmployee(actor, template)
    await assert.rejects(db.updateEmployee(actor, employee.id, template, employee.profileVersion), rejected(404))
    await assert.rejects(db.knowledge(actor, employee.id), rejected(404))
    await assert.rejects(db.addKnowledge(actor, employee.id, source), rejected(404))
    await assert.rejects(db.revokeKnowledge(actor, own.id, source.id), rejected(404))
    await assert.rejects(db.history(actor, thread.id), rejected(404))
    await assert.rejects(db.turn(actor, q), rejected(404))
    const mine = { ...q, employeeId: own.id }
    await assert.rejects(db.turn(actor, { ...mine, conversationId: thread.id }), rejected(404))
    assert.notEqual((await db.turn(actor, mine)).id, thread.id)
  }
  const another = await db.createEmployee(alice, template)
  await assert.rejects(db.turn(alice, { ...q, requestId: '2', employeeId: another.id,
    conversationId: thread.id }), rejected(404))
  assert.deepEqual(await db.knowledge(alice, employee.id), [source])
  assert.deepEqual(await db.history(alice, thread.id), thread)
})

test('首次初始化原子提交，重启不覆盖改名或恢复已撤回的资料', async t => {
  const open = database(t)
  const first = open()
  await assert.rejects(first.seed(alice, [template, { ...template, name: '' }]), rejected(400))
  assert.deepEqual(await first.employees(alice), [])
  assert.equal(await first.revision(alice), '0')
  const initial = [template, { ...template, name: '第二位' }]
  const peer = open()
  await Promise.all([first.seed(alice, initial), peer.seed(alice, initial)])
  await peer.close()
  const [employee, second] = await first.employees(alice)
  assert.equal(employee.name, template.name)
  assert.equal(second.name, '第二位')
  const updated = await first.updateEmployee(alice, employee.id, {
    name: ' 新名称 ', instructions: "处理 ' ? ; -- ",
  }, employee.profileVersion)
  assert.equal(updated.name, '新名称')
  assert.equal(updated.instructions, "处理 ' ? ; --")
  await first.revokeKnowledge(alice, employee.id, (await first.knowledge(alice, employee.id))[0].id)
  await first.close()
  const db = open()
  await db.seed(alice, [template])
  assert.deepEqual(await db.employees(alice), [updated, second])
  assert.deepEqual(await db.knowledge(alice, employee.id), [])
  assert.equal((await db.knowledge(alice, second.id)).length, 1)
  await db.shareEmployee(alice, employee.id, bob)
  await db.seed(bob, [template])
  assert.deepEqual((await db.employees(bob)).map(e => [e.name, e.access]), [['新名称', 'member'], [template.name, undefined]])
  assert.deepEqual(await db.employees(alice), [updated, second])
  await db.seed(otherAlice, [template])
  assert.equal((await db.employees(otherAlice)).length, 1)
})

test('检索选择相关度最高的三条，追问传入有序前文和最新工作说明', async t => {
  const inputs: AnswerInput[] = []
  const db = database(t)(async input => {
    inputs.push(input)
    return { text: '第' + inputs.length + '轮' }
  })
  await db.seed(alice, [template])
  const [employee] = await db.employees(alice)
  const [best] = await db.knowledge(alice, employee.id)
  for (let i = 0; i < 5; i++) await db.addKnowledge(alice, employee.id, { title: '资料' + i, content: '兰花' })
  await db.addKnowledge(alice, employee.id, { title: '其他内容', content: '无关' })
  const q = { employeeId: employee.id, requestId: '1', text: '请问兰花浇水指南是什么？' }
  const first = await db.turn(alice, q)
  assert.deepEqual(inputs[0].history, [])
  assert.equal(inputs[0].sources.length, 3)
  assert.deepEqual(inputs[0].sources[0], best)
  assert.deepEqual(first.messages[1].sources, inputs[0].sources)
  assert.deepEqual(first.messages[0].sources, [])
  const updated = await db.updateEmployee(alice, employee.id, { ...template, instructions: '新说明' }, employee.profileVersion)
  const next = await db.turn(alice, { ...q, conversationId: first.id, requestId: '2', text: '继续' })
  assert.deepEqual(inputs[1], {
    employee: { id: updated.id, name: updated.name, instructions: updated.instructions }, text: '继续', sources: [],
    history: [{ role: 'user', text: q.text }, { role: 'assistant', text: '第1轮' }],
  })
  assert.equal(next.messages.length, 4)
  assert.equal(new Set(next.messages.map(m => m.id)).size, 4)
  assert.deepEqual(await db.history(alice, first.id), next)
  assert.equal((await db.conversations(alice)).length, 1)
})

test('两个数据库连接并发提交时同键、同会话互斥，异参冲突，重启后幂等', async t => {
  const open = database(t)
  const opening = delayed()
  const followup = delayed()
  let calls = 0
  const answer = () => (++calls === 1 ? opening : followup).answer()
  const db = open(answer)
  const { id } = await db.createEmployee(alice, template)
  const q = { employeeId: id, requestId: 'first', text: '开场' }
  const pending = db.turn(alice, q)
  await opening.started
  const other = open(answer)
  await assert.rejects(other.turn(alice, q), rejected(409, 'IN_PROGRESS'))
  await assert.rejects(db.turn(alice, { ...q, text: '不同' }), rejected(409, 'REQUEST_CONFLICT'))
  assert.deepEqual(await db.conversations(alice), [])
  // 模型尚未返回，两连接都能读写。
  await other.createEmployee(bob, template)
  opening.finish({ text: '完成' })
  const first = await pending
  assert.deepEqual(await other.turn(alice, q), first)
  assert.equal(calls, 1)
  const second = { ...q, conversationId: first.id, requestId: 'second' }
  const pendingFollowup = db.turn(alice, second)
  await followup.started
  await assert.rejects(other.turn(alice, { ...second, requestId: 'third' }), rejected(409, 'IN_PROGRESS'))
  followup.finish({ text: '追问完成' })
  const last = await pendingFollowup
  await db.close()
  await other.close()
  const reopened = open(answer)
  assert.deepEqual(await reopened.turn(alice, q), last)
  assert.deepEqual(await reopened.turn(alice, second), last)
  await assert.rejects(reopened.turn(alice, { ...q, text: '修改' }), rejected(409, 'REQUEST_CONFLICT'))
  assert.equal(calls, 2)
  assert.equal(last.messages.length, 4)
})

test('检索忽略大小写和全半角差异，排除无关的短词子串', async t => {
  const db = database(t)()
  const { id } = await db.createEmployee(alice, template)
  const source = await db.addKnowledge(alice, id, { title: 'IT', content: '工单' })
  const q = { employeeId: id, requestId: '1', text: 'How to submit a ticket?' }
  assert.deepEqual((await db.turn(alice, q)).messages[1].sources, [])
  const mixed = await db.turn(alice, { ...q, requestId: '2', text: '如何联系ｉＴ团队' })
  assert.deepEqual(mixed.messages[1].sources, [source])
})

test('模型异常和空输出不泄露内部信息，不留空会话，同键不自动重试', async t => {
  const open = database(t)
  let calls = 0
  const db = open(async () => {
    if (++calls === 1) throw new Error('secret credential')
    return { text: ' ' }
  })
  const { id } = await db.createEmployee(alice, template)
  const q = { employeeId: id, requestId: 'broken', text: '问题' }
  await assert.rejects(db.turn(alice, q), error => rejected(502)(error) && !String(error).includes('secret'))
  await assert.rejects(db.turn(alice, q), rejected(409, 'REQUEST_FAILED'))
  await assert.rejects(db.turn(alice, { ...q, requestId: 'empty' }), rejected(502))
  assert.equal(calls, 2)
  assert.deepEqual(await db.conversations(alice), [])
  await db.close()
  const next = open()
  await assert.rejects(next.turn(alice, q), rejected(409, 'REQUEST_FAILED'))
  assert.equal((await next.turn(alice, { ...q, requestId: 'retry' })).messages.length, 2)
})

test('撤回资料清除直接和传递依赖，历史、幂等回放、后续模型均看不到原文', async t => {
  const open = database(t)
  const db = open(async () => ({ text: '私有结论 K-75419' }))
  await db.seed(alice, [template])
  const [employee] = await db.employees(alice)
  const [source] = await db.knowledge(alice, employee.id)
  const q = { employeeId: employee.id, requestId: '0', text: '兰花浇水' }
  const { id } = await db.turn(alice, q)
  // 超越 6 轮的前文窗口，确保需要通过中间轮次追溯来源。
  for (let n = 1; n <= 8; n++) {
    await db.turn(alice, { ...q, conversationId: id, requestId: String(n), text: '继续' })
  }
  await db.revokeKnowledge(alice, employee.id, source.id)
  await db.close()
  const inputs: AnswerInput[] = []
  const next = open(async input => { inputs.push(input); return { text: '独立回答' } })
  const history = await next.history(alice, id)
  assert.equal(history.messages.filter(m => m.redacted).length, 9)
  assert.doesNotMatch(JSON.stringify(history), /K-75419|私有结论/)
  assert.deepEqual(await next.turn(alice, q), history)
  const after = await next.turn(alice, { ...q, conversationId: id, requestId: '9' })
  assert.deepEqual(inputs[0].history, [])
  assert.deepEqual(inputs[0].sources, [])
  assert.equal(after.messages.at(-1)?.text, '独立回答')
})

test('模型生成期间撤回直接或间接来源，提交被拒绝且不遗留半轮消息', async t => {
  const open = database(t)
  const db = open()
  await db.seed(alice, [template])
  const [employee] = await db.employees(alice)
  const [source] = await db.knowledge(alice, employee.id)
  const q = { employeeId: employee.id, requestId: 'first', text: '兰花浇水' }
  const { id } = await db.turn(alice, q)
  const gate = delayed(2)
  const worker = open(gate.answer)
  const direct = worker.turn(alice, { ...q, requestId: 'direct' })
  const indirect = worker.turn(alice, { ...q, conversationId: id, text: '继续', requestId: 'indirect' })
  await gate.started
  await db.revokeKnowledge(alice, employee.id, source.id)
  gate.finish({ text: '失效答案' })
  await Promise.all([direct, indirect].map(p => assert.rejects(p, rejected(409, 'CONTEXT_CHANGED'))))
  assert.equal((await db.conversations(alice)).length, 1)
  assert.equal((await db.history(alice, id)).messages.length, 2)
})

test('关闭实例终止其未完成请求，迟到回答不能覆盖新实例', async t => {
  const open = database(t)
  const gate = delayed()
  const db = open(gate.answer)
  const { id } = await db.createEmployee(alice, template)
  const q = { employeeId: id, requestId: 'first', text: '兰花' }
  const pending = assert.rejects(db.turn(alice, q), rejected(503, 'CLOSED'))
  await gate.started
  await db.close()
  await pending
  const next = open()
  await assert.rejects(next.turn(alice, q), rejected(409, 'REQUEST_FAILED'))
  const thread = await next.turn(alice, { ...q, requestId: 'second' })
  gate.finish({ text: '迟到回答' })
  assert.equal((await next.conversations(alice)).length, 1)
  assert.deepEqual(await next.history(alice, thread.id), thread)
})

test('同一毫秒内追问旧会话后，列表仍按最后完成的轮次倒序排列', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const db = database(t)()
  const { id } = await db.createEmployee(alice, template)
  const q = { employeeId: id, requestId: '1', text: '开始' }
  const first = await db.turn(alice, q)
  const second = await db.turn(alice, { ...q, requestId: '2' })
  assert.deepEqual((await db.conversations(alice)).map(c => c.id), [second.id, first.id])
  await db.turn(alice, { ...q, requestId: '3', conversationId: first.id })
  assert.deepEqual((await db.conversations(alice)).map(c => c.id), [first.id, second.id])
})

test('租约到期后允许新请求，超时的旧模型不能补写消息', async t => {
  const url = freshUrl()
  const open = database(t, url)
  const db = open()
  const { id } = await db.createEmployee(alice, template)
  const q = { employeeId: id, requestId: 'first', text: '兰花' }
  const first = await db.turn(alice, q)
  const gate = delayed()
  const worker = open(gate.answer)
  const followup = { ...q, requestId: 'timedout', conversationId: first.id }
  const pending = worker.turn(alice, followup)
  await gate.started
  // 租约由数据库时钟判断。只将当前测试请求置为过期，模拟运行器失联。
  const connection = new Database(url)
  t.after(() => connection.close())
  await connection.run(alice, 'turn', async tx => {
    const expired = await tx.query(`UPDATE requests SET expires=clock_timestamp()-interval '1 second'
      WHERE request_id=$1 AND state='running'`, [followup.requestId])
    assert.equal(expired.rowCount, 1)
  })
  const next = open()
  await assert.rejects(next.turn(alice, followup), rejected(409, 'REQUEST_FAILED'))
  const last = await next.turn(alice, { ...followup, requestId: 'retry' })
  gate.finish({ text: '迟到' })
  await assert.rejects(pending, rejected(504, 'ANSWER_TIMEOUT'))
  assert.equal(last.messages.length, 4)
  assert.deepEqual(await next.history(alice, first.id), last)
})

test('校验身份、空值、长度和非法文本，拒绝无效请求后可复用键', async t => {
  const db = database(t)()
  await assert.rejects(db.employees({ ...alice, tenantId: ' ' }), rejected(401))
  await assert.rejects(db.createEmployee(alice, { ...template, name: 'x'.repeat(65) }), rejected(400))
  await assert.rejects(db.createEmployee(alice, { ...template, instructions: 'a\0b' }), rejected(400))
  const { id } = await db.createEmployee(alice, template)
  await assert.rejects(db.addKnowledge(alice, id, { title: '示例', content: 'x'.repeat(12001) }), rejected(400))
  const q = { employeeId: id, requestId: 'k', text: ' ' }
  await assert.rejects(db.turn(alice, q), rejected(400))
  await assert.rejects(db.turn(alice, { ...q, text: 'x'.repeat(4001) }), rejected(400))
  await assert.rejects(db.turn(alice, { ...q, text: '问题', requestId: ' ' }), rejected(400))
  assert.equal((await db.turn(alice, { ...q, text: '问题' })).messages.length, 2)
})
