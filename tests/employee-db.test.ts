import { Database } from '../postgres/database.ts'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { describe, test, type TestContext } from 'node:test'
import type { Answer } from '../contracts.ts'
import { PgWorkspace } from '../postgres/index.ts'
import { testUrl } from './pg-env.ts'

const profile = { name: '政策顾问', instructions: '内部说明' }
const publicFields = { welcome: '你好！请介绍你的问题。', starters: ['关于假期', '部门费用', 'A, "B" 与 {C}', 'NULL'] }

describe('PostgreSQL / 欢迎语', () => {
  function setup(t: TestContext, answer: Answer = async () => ({ text: '回答' })) {
    const db = new PgWorkspace(testUrl(), answer)
    t.after(() => db.close())
    const owner = { tenantId: randomUUID(), userId: 'owner' }
    const member = { ...owner, userId: 'member' }
    const outsider = { ...owner, tenantId: randomUUID() }
    return { db, owner, member, outsider }
  }

  test('成员只能查看发布的开场白和问题，提问时不向模型发送这些字段', { timeout: 15_000 }, async t => {
    const seen: unknown[] = []
    const { db, owner, member, outsider } = setup(t, async input => {
      seen.push(input.employee)
      return { text: '回复' }
    })
    const employee = await db.createEmployee(owner, { ...profile, ...publicFields, modelId: 'example' })
    const { id } = employee
    assert.deepEqual(employee, { id, profileVersion: employee.profileVersion, ...profile, ...publicFields, modelId: 'example' })
    assert.deepEqual(await db.employees(member), [])
    await db.shareEmployee(owner, id, member)
    const roster = await db.employees(member)
    assert.equal(roster.length, 1)
    const { accessVersion, ...visible } = roster[0]
    assert.ok(typeof accessVersion === 'string' && /^[0-9a-f]{64}$/.test(accessVersion), '成员版本格式无效')
    assert.deepEqual(visible, { id, name: profile.name, instructions: '', access: 'member', ...publicFields })
    assert.deepEqual(await db.employees(outsider), [])
    for (const a of [member, outsider]) {
      await assert.rejects(async () => db.updateEmployee(a, id, { ...profile, welcome: '冒充' }, employee.profileVersion), { code: 'NOT_FOUND' })
    }
    await db.turn(member, { employeeId: id, requestId: 'ask', text: '问题', expectedAccessVersion: accessVersion })
    assert.deepEqual(seen, [{ id, ...profile, modelId: 'example' }])
    await db.unshareEmployee(owner, id, member)
    assert.deepEqual(await db.employees(member), [])
  })

  test('保留省略配置，空字符串和空数组单独清空，支持按字段并发修改', { timeout: 15_000 }, async t => {
    const { db, owner } = setup(t)
    const employee = await db.createEmployee(owner, { ...profile, welcome: '', starters: [] })
    const { id } = employee
    assert.deepEqual(employee, { id, profileVersion: employee.profileVersion, ...profile })
    await Promise.all([
      db.updateEmployee(owner, id, { ...profile, welcome: '  ' + publicFields.welcome + '  ' }, employee.profileVersion),
      db.updateEmployee(owner, id, { ...profile, starters: publicFields.starters }, employee.profileVersion),
    ])
    const [both] = await db.employees(owner)
    assert.deepEqual(both, { id, profileVersion: both.profileVersion, ...profile, ...publicFields })
    for (const patch of [{ starters: [] }, { welcome: '' }]) {
      await assert.rejects(db.updateEmployee(owner, id, { ...profile, ...patch }, employee.profileVersion), { code: 'PROFILE_CHANGED' })
    }
    const cleared = await db.updateEmployee(owner, id, { ...profile, starters: [] }, both.profileVersion)
    assert.deepEqual(cleared, { id, profileVersion: cleared.profileVersion, ...profile, welcome: publicFields.welcome })
    assert.deepEqual(await db.updateEmployee(owner, id, { ...profile, welcome: '' }, both.profileVersion), employee)
    assert.deepEqual(await db.employees(owner), [employee])
  })

  test('E4C 同基线并发改模型和指令只能成功一项，冲突与缺版本不推进组织版本', async t => {
    const { db, owner } = setup(t)
    const { id, profileVersion } = await db.createEmployee(owner, profile)
    const results = await Promise.allSettled([
      db.updateEmployee(owner, id, { ...profile, modelId: 'general' }, profileVersion),
      db.updateEmployee(owner, id, { ...profile, instructions: '新的职责' }, profileVersion),
    ])
    const saved = results.filter(r => r.status === 'fulfilled')
    assert.equal(saved.length, 1)
    assert.equal(results.find(r => r.status === 'rejected')?.reason.code, 'PROFILE_CHANGED')
    const revision = await db.revision(owner)
    await assert.rejects(db.updateEmployee(owner, id, profile, undefined), { code: 'PROFILE_VERSION_REQUIRED' })
    await assert.rejects(db.updateEmployee(owner, id, profile, profileVersion), { code: 'PROFILE_CHANGED' })
    assert.equal(await db.revision(owner), revision)
    assert.deepEqual(await db.employees(owner), [saved[0].value])
  })

  test('拒绝非法类型、空快捷问题和超限输入，不修改资料或组织版本', { timeout: 15_000 }, async t => {
    const { db, owner } = setup(t)
    const employee = await db.createEmployee(owner, { ...profile, welcome: '字'.repeat(500), starters: ['字'.repeat(80)] })
    const revision = await db.revision(owner)
    const invalid = { code: 'INVALID_INPUT', status: 400 }
    for (const patch of [
      { welcome: '字'.repeat(501) }, { welcome: 1 }, { welcome: '\0敏感' }, { welcome: null },
      { starters: [''] }, { starters: ['字'.repeat(81)] }, { starters: '问题' }, { starters: [1] },
      { starters: new Array(1) }, { starters: null }, { starters: ['a', 'b', 'c', 'd', 'e'] },
      { starters: ['问题', ' 问题 '] },
    ]) {
      const changed = { ...profile, ...patch } as typeof profile
      await assert.rejects(async () => db.updateEmployee(owner, employee.id, changed, employee.profileVersion), invalid)
      await assert.rejects(async () => db.createEmployee(owner, changed), invalid)
    }
    assert.equal(await db.revision(owner), revision)
    assert.deepEqual(await db.employees(owner), [employee])
  })
})

test('E3 同连接发布回滚后切换成员和同名异组织，私聊和维护数据不串用', async t => {
  const url = testUrl()
  const db = new PgWorkspace(url, async () => ({ text: '合成回复' }))
  const pool = new Database(url)
  t.after(async () => { await pool.close(); await db.close() })
  const owner = { tenantId: randomUUID(), userId: 'owner' }
  const member = { ...owner, userId: 'member' }
  const other = { ...owner, tenantId: randomUUID() }
  await db.seed(owner, [{ ...profile, knowledge: [{ title: '假期', content: '假期规定' }] }])
  const [{ id }] = await db.employees(owner)
  await db.createEmployee(other, profile)
  await db.shareEmployee(owner, id, member)
  const [{ accessVersion }] = await db.employees(member)
  assert.ok(accessVersion)
  const question = { employeeId: id, text: '假期', requestId: 'first', expectedAccessVersion: accessVersion }
  const chat = await db.turn(member, question)
  for (const actor of [owner, other]) {
    await assert.rejects(db.history(actor, chat.id), { code: 'NOT_FOUND' })
  }
  for (const actor of [member, other]) {
    await assert.rejects(db.members(actor, id), { code: 'NOT_FOUND' })
    await assert.rejects(db.library(actor, id), { code: 'NOT_FOUND' })
    await assert.rejects(db.unshareEmployee(actor, id, member), { code: 'NOT_FOUND' })
  }
  let pid: number | undefined
  const inspect = async (actor: typeof owner, scope: 'publication' | 'read' | 'turn', expected: boolean[]) =>
    pool.run(actor, scope, async connection => {
      const row = (await connection.query(`SELECT pg_backend_pid() AS pid,
        EXISTS(SELECT FROM materials WHERE employee=$1) AS draft,
        EXISTS(SELECT FROM knowledge WHERE employee=$1) AS knowledge,
        EXISTS(SELECT FROM guides WHERE employee=$1) AS guide,
        EXISTS(SELECT FROM chats WHERE id=$2) AS chat`, [id, chat.id])).rows[0]
      pid ??= row.pid
      assert.equal(row.pid, pid)
      assert.deepEqual([row.draft, row.knowledge, row.guide, row.chat], expected)
      if (scope === 'publication') throw Error('模拟回滚')
    })
  await assert.rejects(inspect(owner, 'publication', [true, true, true, false]), /模拟回滚/)
  await inspect(member, 'read', [false, false, false, true])
  await inspect(member, 'turn', [false, true, true, true])
  await inspect(other, 'read', [false, false, false, false])
  await db.unshareEmployee(owner, id, member)
  await db.shareEmployee(owner, id, member)
  await inspect(member, 'read', [false, false, false, false])
  await assert.rejects(db.history(member, chat.id), { code: 'NOT_FOUND' })
  await assert.rejects(db.turn(member, { ...question, requestId: 'stale' }), { code: 'NOT_FOUND' })
  const [renewed] = await db.employees(member)
  assert.ok(renewed.accessVersion && renewed.accessVersion !== accessVersion)
  await db.turn(member, { ...question, requestId: 'renewed', expectedAccessVersion: renewed.accessVersion })
  assert.equal((await db.conversations(member)).length, 1)
})
