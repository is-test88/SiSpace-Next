import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { describe, test, type TestContext } from 'node:test'
import type { Answer, AnswerControl } from '../contracts.ts'
import { PgWorkspace } from './publication-fixture.ts'
import { Database } from '../postgres/database.ts'
import { testUrl } from './pg-env.ts'

const profile = { name: '顾问', instructions: '只回答本人' }
const source = { title: '兰花浇水', content: '合成资料' }

describe('PostgreSQL / 流式回答', () => {
  async function setup(t: TestContext, answer: Answer) {
    const open = () => new PgWorkspace(testUrl(), answer)
    const db = open()
    const peer = open()
    t.after(async () => {
      await Promise.all([db.close(), peer.close()])
    })
    const owner = { tenantId: randomUUID(), userId: 'owner' }
    const member = { ...owner, userId: 'member' }
    const { id } = await db.createEmployee(owner, profile)
    const doc = await db.addKnowledge(owner, id, source)
    await db.shareEmployee(owner, id, member)
    const q = { employeeId: id, requestId: 'first', text: source.title }
    return { db, peer, owner, member, q, id, doc }
  }

  test('核对缺键、在途与过期均不写行，过期仍由原请求收尾', async t => {
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let calls = 0
    const {db, peer, owner, q} = await setup(t, async () => {
      calls++
      started.resolve()
      await release.promise
      return {text: '迟到回答'}
    })
    const audit = new Database(testUrl())
    t.after(() => audit.close())
    const snapshot = () => audit.run(owner, 'history', async tx => (await tx.query(
      'SELECT xmin::text, request_id, state, expires FROM requests ORDER BY request_id')).rows)
    assert.deepEqual(await peer.reconcile(owner, q), {state:'missing'})
    assert.deepEqual(await snapshot(), [])
    assert.equal(calls, 0)
    const task = db.turn(owner, q)
    await started.promise
    try {
      const active = await snapshot()
      assert.deepEqual(await peer.reconcile(owner, q), {state:'running'})
      assert.deepEqual(await snapshot(), active)
      await audit.run(owner, 'turn', tx => tx.query(
        "UPDATE requests SET expires=clock_timestamp()-interval '1 second' WHERE request_id=$1", [q.requestId]))
      const expired = await snapshot()
      assert.equal(expired[0].state, 'running')
      assert.deepEqual(await peer.reconcile(owner, q), {state:'failed'})
      assert.deepEqual(await peer.reconcile(owner, {...q,requestId:'other'}), {state:'missing'})
      assert.deepEqual(await snapshot(), expired)
      assert.deepEqual(await db.conversations(owner), [])
      assert.equal(calls, 1)
    } finally { release.resolve() }
    await assert.rejects(task, {code:'ANSWER_TIMEOUT'})
    assert.deepEqual(await peer.reconcile(owner, q), {state:'failed'})
  })

  test('分段发送不持锁，只有最终回答入库，同键重放不再发片段', { timeout: 10_000 }, async t => {
    let calls = 0
    const { db, peer, owner, member, q, id } = await setup(t, async (_, control) => {
      calls++
      await control?.onText?.('第一段')
      await control?.onText?.('第二段')
      return { text: '定稿' }
    })
    const chunks: string[] = []
    const control = {
      signal: new AbortController().signal,
      onText: async (part: string) => {
        chunks.push(part)
        if (chunks.length === 1) {
          // 另一个连接需要组织写锁，不能被发送回调自己占用。
          await peer.shareEmployee(owner, id, { ...owner, userId: 'other' })
          await peer.createEmployee(owner, profile)
        }
      },
    }
    const thread = await db.turn(member, q, undefined, control)
    assert.equal(thread.messages.length, 2)
    assert.equal(thread.messages[1].text, '定稿')
    assert.deepEqual(await peer.turn(member, q, undefined, control), thread)
    assert.equal(calls, 1)
    assert.deepEqual(chunks, ['第一段', '第二段'])
  })

  for (const [change, code] of [
    ['登录失效', 'UNAUTHENTICATED'], ['撤销后立即再邀请', 'NOT_FOUND'],
    ['撤回直接资料', 'CONTEXT_CHANGED'], ['撤回历史资料', 'CONTEXT_CHANGED'],
    ['更新角色', 'CONTEXT_CHANGED'], ['新增所属资料', 'CONTEXT_CHANGED'],
  ]) {
    test(change + '阻止下一片段，运行器包装错误也保留拒绝原因', { timeout: 10_000 }, async t => {
      const inherited = change === '撤回历史资料'
      let authorized = true
      let followedSources = -1
      const { db, peer, member, owner, q, id, doc } = await setup(t, async (input, control) => {
        if (!control?.onText) return { text: '前文回答' }
        followedSources = input.sources.length
        try {
          await control.onText('可见')
          await control.onText('禁止发送')
        } catch { throw new Error('运行器包装后的错误') }
        return { text: '不可保存' }
      })
      const previous = inherited ? await db.turn(member, q) : undefined
      const question = previous ? { ...q, requestId: 'next', conversationId: previous.id, text: '继续' } : q
      const chunks: string[] = []
      await assert.rejects(db.turn(member, question, () => authorized, {
        signal: new AbortController().signal,
        onText: async delta => {
          chunks.push(delta)
          if (change === '登录失效') authorized = false
          else if (change === '撤销后立即再邀请') {
            await peer.unshareEmployee(owner, id, member)
            await peer.shareEmployee(owner, id, member)
          } else if (change === '更新角色') await peer.updateEmployee(owner, id, { ...profile, name: '新名称' }, (await peer.employees(owner))[0].profileVersion)
          else if (change === '新增所属资料') await peer.addKnowledge(owner, id, source)
          else await peer.revokeKnowledge(owner, id, doc.id)
        },
      }), { code })
      assert.deepEqual(chunks, ['可见'])
      assert.equal(followedSources, inherited ? 0 : 1)
      if (previous) {
        const saved = await peer.history(member, previous.id)
        assert.equal(saved.messages.length, 2)
        assert.ok(saved.messages[1].redacted)
      } else assert.deepEqual(await peer.conversations(member), [])
      await assert.rejects(peer.turn(member, question), { code: code === 'NOT_FOUND' ? code : 'REQUEST_FAILED' })
    })
  }

  test('最后片段后撤回资料，提交仍需复核', { timeout: 10_000 }, async t => {
    const { db, peer, member, owner, q, id, doc } = await setup(t, async (_, control) => {
      await control?.onText?.('最后一段')
      return { text: '不可提交' }
    })
    await assert.rejects(db.turn(member, q, undefined, {
      signal: new AbortController().signal, onText: async () => peer.revokeKnowledge(owner, id, doc.id),
    }), { code: 'CONTEXT_CHANGED' })
    assert.deepEqual(await peer.conversations(member), [])
  })

  for (const stop of ['取消', '关闭']) {
    test(stop + '不等待挂起的运行器，释放会话并拒绝迟到片段和提交', { timeout: 10_000 }, async t => {
      const started = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const late = Promise.withResolvers<void>()
      let runtime: AnswerControl | undefined
      const { db, peer, member, q } = await setup(t, async (_, control) => {
        if (!control?.onText) return { text: '普通回答' }
        runtime = control
        await control.onText('已发送')
        started.resolve()
        await release.promise
        try { await control.onText('迟到片段') }
        catch { /* 模拟不遵守取消信号且吞掉回调错误的运行器。 */ }
        finally { late.resolve() }
        return { text: '迟到回答' }
      })
      const first = await db.turn(member, q)
      const question = { ...q, requestId: 'next', conversationId: first.id }
      const abort = new AbortController()
      const chunks: string[] = []
      const pending = db.turn(member, question, undefined, {
        signal: abort.signal, onText: async delta => { chunks.push(delta) },
      })
      const failed = assert.rejects(pending, stop === '取消' ? { code: 'CANCELLED', status: 409 } : { code: 'CLOSED' })
      await started.promise
      if (stop === '取消') abort.abort(new Error('仅调用方可见'))
      else await db.close()
      await failed
      assert.ok(runtime?.signal.aborted)
      assert.deepEqual(await peer.history(member, first.id), first)
      await assert.rejects(peer.turn(member, question), { code: 'REQUEST_FAILED' })
      const retried = await peer.turn(member, { ...question, requestId: 'retry' })
      release.resolve()
      await late.promise
      assert.deepEqual(chunks, ['已发送'])
      assert.equal(retried.messages.length, 4)
      assert.deepEqual(await peer.history(member, first.id), retried)
    })
  }

  test('发送回调挂起时取消，旧请求立即失败，回调恢复后不得补写', { timeout: 10_000 }, async t => {
    const sending = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const finished = Promise.withResolvers<void>()
    const { db, peer, member, q } = await setup(t, async (_, control) => {
      try { await control?.onText?.('尚在发送') }
      catch { throw new Error('适配器包装异常') }
      finally { finished.resolve() }
      return { text: '迟到的结果' }
    })
    const abort = new AbortController()
    const pending = db.turn(member, q, undefined, {
      signal: abort.signal,
      onText: async () => { sending.resolve(); await release.promise },
    })
    await sending.promise
    abort.abort()
    await assert.rejects(pending, { code: 'CANCELLED', status: 409 })
    await assert.rejects(peer.turn(member, q), { code: 'REQUEST_FAILED' })
    release.resolve()
    await finished.promise
    assert.deepEqual(await peer.conversations(member), [])
  })

  test('已取消时不启动模型，发送失败时即使模型返回成功也不能提交', { timeout: 10_000 }, async t => {
    let calls = 0
    const { db, peer, member, q } = await setup(t, async (_, control) => {
      calls++
      try { await control?.onText?.('片段') } catch { /* 上游错误被吞掉。 */ }
      return { text: '不得入库' }
    })
    const before = new AbortController()
    before.abort()
    await assert.rejects(db.turn(member, q, undefined, { signal: before.signal }), { code: 'CANCELLED' })
    assert.equal(calls, 0)
    const next = { ...q, requestId: 'other' }
    await assert.rejects(db.turn(member, next, undefined, {
      signal: new AbortController().signal, onText: async () => { throw new Error('连接已断开') },
    }), { code: 'ANSWER_FAILED' })
    assert.deepEqual(await peer.conversations(member), [])
    await assert.rejects(peer.turn(member, next), { code: 'REQUEST_FAILED' })
  })
})

import {readTurn} from '../web/stream.ts'

test('本人拟稿断流前收到同文普通终帧仍需查账，停止后忽略迟到片段', async () => {
  const q = {employeeId:'e',conversationId:'c',requestId:'r',text:'拟稿',
    draft:{v:1 as const,action:'create' as const,sources:[{turn:'u',revision:'r'}]}}
  const plain = {id:'c',employeeId:'e',title:'对话',messages:[
    {id:'u',role:'user',text:q.text},{id:'a',role:'assistant',text:'普通回复',sources:[]}]}
  const headers = {'Content-Type':'application/x-ndjson'}
  const controller = new AbortController()
  await assert.rejects(readTurn(new Response(JSON.stringify({type:'done',thread:plain}),{headers}),
    q,controller.signal,()=>{}),/无法验证回复/)
  const body = new ReadableStream({start(c) {
    c.enqueue(new TextEncoder().encode('{"type":"delta","text":"先到"}\n{"type":"delta","text":"迟到"}\n'))
  }})
  const seen: string[] = []
  await assert.rejects(readTurn(new Response(body,{headers}),q,controller.signal,text => {
    seen.push(text)
    controller.abort()
  }),{name:'AbortError'})
  assert.deepEqual(seen,['先到'])
})
