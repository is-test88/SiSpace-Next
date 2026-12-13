import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { describe, test, type TestContext } from 'node:test'
import type { Answer } from '../contracts.ts'
import { Problem } from '../platform/validation.ts'
import { PgWorkspace } from '../postgres/index.ts'
import { testUrl } from './pg-env.ts'

const profile = { name: '顾问', instructions: '工作说明' }
const alpha = { ...profile, modelId: 'alpha_4-s' }
const beta = { ...profile, modelId: 'beta' }
const changed = { code: 'MODEL_CHANGED', status: 409 }
const missing = { code: 'NOT_FOUND', status: 404 }

describe('PostgreSQL / 模型绑定', () => {
  function setup(t: TestContext, answer: Answer) {
    const open = () => new PgWorkspace(testUrl(), answer)
    const db = open()
    const peer = open()
    t.after(async () => { await Promise.all([db.close(), peer.close()]) })
    const owner = { tenantId: randomUUID(), userId: 'owner' }
    const member = { ...owner, userId: 'shared' }
    const stranger = { ...owner, tenantId: randomUUID() }
    return { db, peer, owner, member, stranger }
  }

  test('仅负责人可配置，省略时保留，提问时忽略伪造租户与模型', { timeout: 15_000 }, async t => {
    const seen: unknown[] = []
    const answer: Answer = async (input, control) => {
      seen.push([input.employee, control?.tenantId])
      return { text: '合成回答' }
    }
    const { db, peer, owner, member, stranger } = setup(t, answer)
    answer.binding = (tenant, modelId) => {
      assert.equal(tenant, owner.tenantId)
      assert.equal(modelId, alpha.modelId)
      return 'route-A'
    }
    const e = await db.createEmployee(owner, alpha)
    assert.deepEqual(e, { id: e.id, profileVersion: e.profileVersion, ...alpha })
    await db.shareEmployee(owner, e.id, member)
    assert.deepEqual(await peer.updateEmployee(owner, e.id, profile, e.profileVersion), e)
    assert.deepEqual(await db.employees(owner), [e])
    const roster = await peer.employees(member)
    assert.equal(roster.length, 1)
    const { accessVersion, ...visible } = roster[0]
    assert.ok(typeof accessVersion === 'string' && /^[0-9a-f]{64}$/.test(accessVersion), '成员版本格式无效')
    assert.deepEqual(visible, { id: e.id, name: e.name, access: 'member', instructions: '' })
    assert.deepEqual(await peer.employees(stranger), [])
    const q = { employeeId: e.id, requestId: 'member', text: '提问', modelId: beta.modelId, expectedAccessVersion: accessVersion }
    for (const actor of [member, stranger]) {
      await assert.rejects(async () => db.updateEmployee(actor, e.id, beta, e.profileVersion), missing)
    }
    await assert.rejects(peer.turn(stranger, q), missing)
    const thread = await peer.turn(member, q, undefined, {
      signal: new AbortController().signal, tenantId: stranger.tenantId,
    })
    assert.deepEqual(seen, [[{ id: e.id, ...alpha }, owner.tenantId]])
    assert.deepEqual(Object.keys(thread).sort(), ['employeeId', 'id', 'messages', 'title', 'updatedAt'])
    assert.deepEqual(Object.keys((await db.conversations(member))[0]).sort(), ['employeeId', 'id', 'title', 'updatedAt'])
    await assert.rejects(async () => db.history(owner, thread.id), missing)
  })

  test('非法别名不入库或改动组织版本，未选模型保持缺省', { timeout: 15_000 }, async t => {
    const { db, peer, owner } = setup(t, async () => ({ text: '合成回答' }))
    const e = await db.createEmployee(owner, profile)
    assert.deepEqual(e, { id: e.id, profileVersion: e.profileVersion, ...profile })
    const version = await db.revision(owner)
    for (const value of ['', ' a', 'a ', 'x\n', 'A', '4a', 'a.b', 'a/1', 'a'.repeat(49), null, 1, ['x']]) {
      const bad = { ...alpha, modelId: value as string }
      const invalid = { code: 'INVALID_INPUT', status: 400 }
      await assert.rejects(async () => peer.createEmployee(owner, bad), invalid)
      await assert.rejects(async () => peer.updateEmployee(owner, e.id, bad, e.profileVersion), invalid)
    }
    assert.equal(await peer.revision(owner), version)
    assert.deepEqual(await peer.employees(owner), [e])
    const valid = { ...alpha, modelId: 'x'.repeat(48) }
    const saved = await db.updateEmployee(owner, e.id, valid, e.profileVersion)
    assert.deepEqual(saved, { id: e.id, profileVersion: saved.profileVersion, ...valid })
    assert.notEqual(await peer.revision(owner), version)
  })

  test('员工改名时保存相同默认模型，仍可在原会话追问', { timeout: 15_000 }, async t => {
    const answer: Answer = async input => ({ text: '上下文条数 ' + input.history.length })
    answer.binding = (_, id) => 'route:' + (id ?? alpha.modelId)
    const { db, peer, owner } = setup(t, answer)
    const { id, profileVersion } = await db.createEmployee(owner, profile)
    const q = { employeeId: id, text: '问题', requestId: 'first' }
    const thread = await db.turn(owner, q)
    await peer.updateEmployee(owner, id, { ...alpha, name: '重新命名' }, profileVersion)
    const next = await db.turn(owner, { ...q, requestId: 'second', conversationId: thread.id })
    assert.equal(next.messages.at(-1)!.text, '上下文条数 2')
  })

  test('换模型或重配同名 API 后旧私聊只读，停用后仍能同键核对', { timeout: 15_000 }, async t => {
    let route = 'route-A'
    const seen: unknown[] = []
    const answer: Answer = async input => {
      seen.push([input.employee.modelId, input.history.map(m => m.text)])
      return { text: '答复' }
    }
    answer.binding = (_, id) => {
      if (!route) throw new Problem(409, 'MODEL_UNAVAILABLE', '模型已停用。')
      return route + ':' + id
    }
    const { db, peer, owner, member } = setup(t, answer)
    const { id, profileVersion } = await db.createEmployee(owner, alpha)
    await db.shareEmployee(owner, id, member)
    const q = { employeeId: id, requestId: 'first', text: '原问题' }
    const first = await db.turn(member, q)
    const follow = { ...q, conversationId: first.id, requestId: 'second', text: '续问' }
    const thread = await peer.turn(member, follow)
    const next = { ...follow, requestId: 'third' }
    route = 'route-B'
    await assert.rejects(db.turn(member, next), changed)
    route = 'route-A'
    await db.updateEmployee(owner, id, beta, profileVersion)
    await assert.rejects(peer.turn(member, next), changed)
    assert.deepEqual(await peer.history(member, first.id), thread)
    assert.deepEqual(await db.turn(member, follow), thread)
    route = ''
    assert.deepEqual(await db.turn(member, q), thread)
    const expectedAccessVersion = (await db.employees(member))[0].accessVersion
    for (const original of [q,follow]) {
      assert.deepEqual(await peer.reconcile(member, {...original, expectedAccessVersion}), {state:'completed',thread})
    }
    const fresh = { ...q, requestId: 'fresh' }
    await assert.rejects(peer.turn(member, fresh), { code: 'MODEL_UNAVAILABLE', status: 409 })
    route = 'route-B'
    const reopened = await peer.turn(member, fresh)
    assert.notEqual(reopened.id, first.id)
    assert.deepEqual(seen, [
      [alpha.modelId, []], [alpha.modelId, ['原问题', '答复']], [beta.modelId, []],
    ])
    await db.unshareEmployee(owner, id, member)
    await assert.rejects(peer.turn(member, q), missing)
  })

  test('既有无指纹会话不向新 API 传递历史，包括使用默认模型的员工', { timeout: 15_000 }, async t => {
    let calls = 0
    const answer: Answer = async () => ({ text: String(++calls) })
    const { db, peer, owner } = setup(t, answer)
    const { id } = await db.createEmployee(owner, profile)
    const q = { employeeId: id, text: '历史', requestId: 'first' }
    const thread = await db.turn(owner, q)
    answer.binding = () => 'new-api'
    await assert.rejects(peer.turn(owner, { ...q, conversationId: thread.id, requestId: 'again' }), changed)
    assert.deepEqual(await peer.turn(owner, q), thread)
    assert.equal(calls, 1)
    const recent = await db.turn(owner, { ...q, requestId: 'new' })
    answer.binding = () => 'new-default'
    await assert.rejects(peer.turn(owner, { ...q, conversationId: recent.id, requestId: 'third' }), changed)
    assert.equal(calls, 2)
  })

  test('出站前负责人切换模型后又改回，阻止发送及落库', { timeout: 15_000 }, async t => {
    let sent = false
    const answer: Answer = async (input, control) => {
      const saved = await peer.updateEmployee(owner, input.employee.id, beta, profileVersion)
      await peer.updateEmployee(owner, input.employee.id, alpha, saved.profileVersion)
      await control?.beforeSend?.()
      sent = true
      return { text: '不可保存' }
    }
    answer.binding = () => 'route-A'
    const { db, peer, owner, member } = setup(t, answer)
    const { id, profileVersion } = await db.createEmployee(owner, alpha)
    await db.shareEmployee(owner, id, member)
    const q = { employeeId: id, text: '问题', requestId: '1' }
    await assert.rejects(db.turn(member, q), { code: 'CONTEXT_CHANGED' })
    assert.equal(sent, false)
    assert.deepEqual(await peer.conversations(member), [])
    await assert.rejects(peer.turn(member, q), { code: 'REQUEST_FAILED' })
  })

  test('生成过程中同名 API 变更，后续片段和最终回答不可交付', { timeout: 15_000 }, async t => {
    let route = 'A'
    const answer: Answer = async (_, control) => {
      await control?.onText?.('已发')
      route = 'B'
      await control?.onText?.('隐藏')
      return { text: '不可保存' }
    }
    answer.binding = () => route
    const { db, owner } = setup(t, answer)
    const { id } = await db.createEmployee(owner, alpha)
    const q = { employeeId: id, text: '问题', requestId: '1' }
    const chunks: string[] = []
    await assert.rejects(db.turn(owner, q, undefined, {
      signal: new AbortController().signal, onText: async s => { chunks.push(s) },
    }), changed)
    assert.deepEqual(chunks, ['已发'])
    route = 'A'
    await assert.rejects(db.turn(owner, { ...q, requestId: '2' }), changed)
    assert.deepEqual(await db.conversations(owner), [])
  })
})

test('PostgreSQL / 模型绑定 / 重启后仍不向新 API 发送无指纹会话', async t => {
  const url = testUrl()
  const actor = { tenantId: randomUUID(), userId: 'owner' }
  const first = new PgWorkspace(url, async () => ({ text: '历史回复' }))
  t.after(() => first.close())
  const { id, profileVersion } = await first.createEmployee(actor, profile)
  const thread = await first.turn(actor, { employeeId: id, requestId: '1', text: '历史问题' })
  const saved = await first.updateEmployee(actor, id, alpha, profileVersion)
  await first.close()
  const answer: Answer = async () => assert.fail('旧会话不得发送')
  answer.binding = () => 'api'
  const second = new PgWorkspace(url, answer)
  try {
    assert.deepEqual(await second.employees(actor), [{ ...alpha, id, profileVersion: saved.profileVersion }])
    assert.deepEqual(await second.history(actor, thread.id), thread)
    await assert.rejects(second.turn(actor, {
      employeeId: id, conversationId: thread.id, requestId: '2', text: '新问题',
    }), changed)
  } finally { await second.close() }
})
