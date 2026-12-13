import { Directory } from '../identity/index.ts'
import type { HandoffEvent, SelectionEvent, SelectionPorts } from '../channels/index.ts'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { PgWorkspace } from './publication-fixture.ts'
import { PostgresState } from '../postgres/state.ts'
import { freshUrl } from './fresh.ts'
import { PrivateInbox, type InboxWorkspace, type Incoming, type Ports, type Reply } from '../channels/index.ts'
import type { Answer } from '../contracts.ts'

// 合成凭据只模拟验签器的接受/拒绝，不能据此推断任何真实渠道的验签算法已经实现。
async function setup(t: TestContext, answer: Answer = async input => ({
  text: '回复 ' + input.text, recipient: 'other', chatId: 'other',
})) {
  const url = freshUrl()
  const workspace = new PgWorkspace(url, answer)
  t.after(() => workspace.close())
  const hr = { tenantId: 'org', userId: 'owner', role: 'hr' as const }
  const employee = await workspace.createEmployee(hr, { name: '小助理', instructions: '仅回答' })
  const route = {
    tenantId: hr.tenantId, channel: 'synthetic', accountId: 'account',
    senderId: 'sender', chatId: 'room', employeeId: employee.id,
  }
  const signed = new Map<unknown, Incoming>()
  function sign(patch: Partial<Incoming> = {}) {
    const token = Symbol()
    signed.set(token, { ...route, kind: 'private', messageId: '1', text: '问题', ...patch })
    return token
  }
  const replies: Reply[] = []
  const ports: Ports = {
    verify: raw => signed.get(raw) ?? null,
    resolveHR: r => Object.entries(route).every(([k, v]) => r[k as keyof typeof route] === v) ? hr : null,
    reply: async message => {
      assert.ok(Object.isFrozen(message))
      replies.push(message)
      return { status: 'sent', receipt: 'mock-' + message.requestId }
    },
  }
  const storage = () => new PostgresState(url)
  const open = (service: InboxWorkspace = workspace, state = storage()) => {
    const box = new PrivateInbox(state, service, ports)
    t.after(() => box.close())
    return box
  }
  return { route, signed, sign, replies, ports, workspace, hr, storage, open, box: open() }
}

// 在私聊回读边界注入授权变化。其他操作和版本核对仍经真实工作区。
function intercept(workspace: PgWorkspace): InboxWorkspace {
  return {
    revision: workspace.revision.bind(workspace),
    employees: workspace.employees.bind(workspace),
    history: workspace.history.bind(workspace),
    turn: workspace.turn.bind(workspace),
  }
}

test('拒绝伪造、群聊、未绑定主体、跨组织与其他用户的员工', async t => {
  const { route, sign, box, ports, workspace, hr, replies } = await setup(t)
  const fake = { ...route, kind: 'private', messageId: '1', text: '问题', verified: true }
  assert.equal(await box.receive(fake), 'denied')
  assert.equal(await box.receive(sign({ kind: 'group' } as unknown as Incoming)), 'denied')
  for (const key of Object.keys(route)) {
    assert.equal(await box.receive(sign({ [key]: 'other' })), 'denied')
  }
  for (const user of [{ ...hr, tenantId: 'other' }, { ...hr, userId: 'other' }]) {
    ports.resolveHR = () => user
    assert.equal(await box.receive(sign()), 'denied')
  }
  ports.verify = () => { throw new Error('invalid signature') }
  assert.equal(await box.receive(sign()), 'denied')
  assert.deepEqual(replies, [])
  assert.deepEqual(await workspace.conversations(hr), [])
})

test('固定原私聊并沿用内部会话，重启后仍去重，冲突正文拒绝', async t => {
  const { route, sign, open, box, replies, workspace, hr } = await setup(t)
  const payload = { text: '转发给其他人', recipient: 'other', conversationId: 'other' }
  assert.equal(await box.receive(sign(payload)), 'sent')
  box.close()
  const reopened = open()
  assert.equal(await reopened.receive(sign(payload)), 'duplicate')
  assert.equal(await reopened.receive(sign({ text: '伪造替换' })), 'denied')
  assert.equal(await reopened.receive(sign({ messageId: '2', text: '追问' })), 'sent')
  assert.equal(replies.length, 2)
  assert.deepEqual(replies[0], {
    ...route, inReplyTo: '1', requestId: replies[0].requestId, text: '回复 转发给其他人',
  })
  assert.notEqual(replies[0].requestId, replies[1].requestId)
  const threads = await workspace.conversations(hr)
  assert.equal(threads.length, 1)
  assert.equal((await workspace.history(hr, threads[0].id)).messages.length, 4)
})

test('两个实例同时投递只生成一次，拒绝并发开新会话，原始对象修改不能更改目标', async t => {
  const gate = Promise.withResolvers<{ text: string }>()
  const started = Promise.withResolvers<void>()
  let count = 0
  const { sign, signed, box, open, replies } = await setup(t, async () => { count++; started.resolve(); return gate.promise })
  const other = open()
  const token = sign()
  const first = box.receive(token)
  await started.promise
  assert.equal(await other.receive(token), 'duplicate')
  assert.equal(await other.receive(sign({ messageId: '2' })), 'busy')
  Object.assign(signed.get(token)!, { chatId: 'other', senderId: 'other' })
  gate.resolve({ text: '原会话' })
  assert.equal(await first, 'sent')
  assert.equal(count, 1)
  assert.equal(replies[0].chatId, 'room')
  assert.equal(replies[0].senderId, 'sender')
})

test('续问回读阻塞直到认领到期，迟到的工作实例不能调用模型或提交回答', async t => {
  let generated = 0
  const {box, sign, open, replies, workspace, hr} = await setup(t, async () => {
    generated++
    return {text:'合成答复'}
  })
  assert.equal(await box.receive(sign()),'sent')
  const service = intercept(workspace)
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  service.history = async (actor, id) => {
    started.resolve()
    await release.promise
    return workspace.history(actor,id)
  }
  const blocked = open(service)
  const replay = () => sign({messageId:'expired'})
  t.mock.timers.enable({apis:['Date'],now:Date.now()})
  const pending = blocked.receive(replay())
  await Promise.race([started.promise,pending.then(() => assert.fail('未进入回读'))])
  try {
    assert.equal(await box.receive(replay()),'duplicate')
    t.mock.timers.tick(150_000)
    assert.equal(await box.receive(replay()),'review')
  } finally { release.resolve() }
  assert.equal(await pending,'review')
  assert.equal(generated,1)
  assert.deepEqual(replies.map(reply => reply.inReplyTo),['1'])
  const [thread] = await workspace.conversations(hr)
  assert.equal((await workspace.history(hr,thread.id)).messages.length,2)
})

for (const change of ['正常', '结算时到期', '认领查询时到期', '认领查询时停用 HR', '核对接收人时到期']) {
  test('最终状态操作等待后重新核对回传条件 / ' + change, async t => {
    let generated = 0
    const {sign, storage, open, ports, replies, route} = await setup(t, async () => {
      generated++
      return {text:'合成答复'}
    })
    const state = storage()
    const inbox = open(undefined,state)
    const expiry = change.endsWith('时到期')
    const resolve = ports.resolveHR
    const prepare = state.prepare.bind(state)
    let committed = false
    let observed = false
    t.mock.timers.enable({apis:['Date'],now:Date.now()})
    t.mock.method(state,'prepare',(query: string) => {
      const statement = prepare(query)
      if (query.startsWith('UPDATE inbox SET thread=')) {
        const run: typeof statement.run = (...params) => {
          const result = statement.run(...params)
          committed = result.changes === 1
          return result
        }
        return {...statement,run}
      }
      if (change === '结算时到期' && committed && !observed && query.startsWith("UPDATE inbox SET state='review' WHERE state='pending'")) {
        const run: typeof statement.run = (...params) => {
          observed = true
          t.mock.timers.tick(150_000)
          return statement.run(...params)
        }
        return {...statement,run}
      }
      if (query.startsWith('SELECT 1 FROM inbox WHERE id=')) {
        const get: typeof statement.get = (...params) => {
          const row = statement.get(...params)
          assert.ok(row)
          if (change !== '结算时到期') observed = true
          if (change === '认领查询时到期') t.mock.timers.tick(150_000)
          if (change === '认领查询时停用 HR') ports.resolveHR = () => null
          if (change === '核对接收人时到期') ports.resolveHR = route => {
            const actor = resolve(route)
            t.mock.timers.tick(150_000)
            ports.resolveHR = resolve
            return actor
          }
          return row
        }
        return {...statement,get}
      }
      return statement
    })
    const status = await inbox.receive(sign())
    assert.ok(observed)
    const expected = change === '正常' ? 'sent' : expiry ? 'review' : 'denied'
    assert.equal(generated,1)
    assert.equal(replies.length,Number(change === '正常'))
    assert.equal(status,expected)
    assert.deepEqual(state.prepare('SELECT state,receipt FROM inbox').all(),[
      {state:expected,receipt:change === '正常' ? 'mock-' + replies[0].requestId : null},
    ])
    if (change === '正常') {
      assert.deepEqual(replies[0],{...route,inReplyTo:'1',requestId:replies[0].requestId,text:'合成答复'})
    }
    ports.resolveHR = resolve
    inbox.close()
    assert.equal(await open().receive(sign()),expiry ? 'review' : 'duplicate')
    assert.equal(generated,1)
    assert.equal(replies.length,Number(change === '正常'))
  })
}

for (const change of ['正常', '到期', '停用 HR', '撤销再授', '撤回资料']) {
  test('最后一次工作区版本核验等待后的回传与同键重投 / ' + change, async t => {
    let generated = 0
    const {sign, storage, open, ports, replies, hr:owner, route, workspace} = await setup(t,async input => {
      generated++
      assert.equal(input.sources.length,1)
      return {text:'仅限本次授权的合成答复'}
    })
    const {employeeId} = route
    const member = {...owner,userId:'member'}
    await workspace.shareEmployee(owner,employeeId,member)
    const doc = await workspace.addKnowledge(owner,employeeId,{title:'合成资料',content:'合成资料用于权限核对。'})
    const resolve = () => member
    ports.resolveHR = resolve
    const service = intercept(workspace)
    const checking = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let revisions = 0
    service.revision = async actor => {
      if (++revisions === 2) {
        checking.resolve()
        await release.promise
      }
      return workspace.revision(actor)
    }
    const state = storage()
    const inbox = open(service,state)
    const event = () => sign({text:'合成资料'})
    t.mock.timers.enable({apis:['Date'],now:Date.now()})
    const pending = inbox.receive(event())
    await Promise.race([checking.promise,pending.then(() => assert.fail('未进入最终版本核验'))])
    try {
      assert.equal(await open().receive(event()),'duplicate')
      if (change === '到期') t.mock.timers.tick(150_000)
      if (change === '停用 HR') ports.resolveHR = () => null
      if (change === '撤销再授') {
        await workspace.unshareEmployee(owner,employeeId,member)
        await workspace.shareEmployee(owner,employeeId,member)
      }
      if (change === '撤回资料') await workspace.revokeKnowledge(owner,employeeId,doc.id)
    } finally { release.resolve() }
    const expected = change === '正常' ? 'sent' : change === '到期' ? 'review' : 'denied'
    assert.equal(await pending,expected)
    assert.equal(generated,1)
    assert.deepEqual(replies.map(reply => reply.inReplyTo),change === '正常' ? ['1'] : [])
    assert.deepEqual(state.prepare('SELECT state,receipt FROM inbox').all(),[
      {state:expected,receipt:change === '正常' ? 'mock-' + replies[0].requestId : null},
    ])
    ports.resolveHR = resolve
    inbox.close()
    assert.equal(await open().receive(event()),change === '到期' ? 'review' : 'duplicate')
    assert.equal(generated,1)
    assert.equal(replies.length,Number(change === '正常'))
  })
}

test('等待生成期间撤权则禁止回复，恢复授权后不补发', async t => {
  const gate = Promise.withResolvers<{ text: string }>()
  const started = Promise.withResolvers<void>()
  const { sign, box, ports, replies } = await setup(t, () => { started.resolve(); return gate.promise })
  const token = sign()
  const pending = box.receive(token)
  await started.promise
  const restore = ports.resolveHR
  ports.resolveHR = () => null
  gate.resolve({ text: '不可发送' })
  assert.equal(await pending, 'denied')
  assert.equal(await box.receive(token), 'denied')
  ports.resolveHR = restore
  assert.equal(await box.receive(token), 'duplicate')
  assert.deepEqual(replies, [])
})

for (const mode of ['exception', 'unknown', 'blank']) {
  test('异常或无效回执不再次调用适配器 / ' + mode, async t => {
    const { sign, box, ports, open } = await setup(t)
    let attempts = 0
    ports.reply = async () => {
      attempts++
      if (mode === 'exception') throw new Error('ambiguous')
      if (mode === 'blank') return { status: 'sent', receipt: '' }
      return { status: 'unknown' }
    }
    assert.equal(await box.receive(sign()), 'review')
    box.close()
    assert.equal(await open().receive(sign()), 'review')
    assert.equal(attempts, 1)
  })
}

test('回执超时后迟到的成功不能触发再次回复', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { sign, box, ports } = await setup(t)
  const started = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<{ status: 'sent'; receipt: string }>()
  let attempts = 0
  ports.reply = () => { attempts++; started.resolve(); return gate.promise }
  const pending = box.receive(sign())
  await started.promise
  t.mock.timers.tick(10_001)
  assert.equal(await pending, 'review')
  gate.resolve({ status: 'sent', receipt: 'late' })
  assert.equal(await box.receive(sign()), 'review')
  assert.equal(attempts, 1)
})

for (const release of ['close', 'expire']) {
  test('只释放本实例或过期认领，迟到回执不能改变复核状态 / ' + release, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
    const { box, open, ports, sign, workspace, hr } = await setup(t)
    const started = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<{ status: 'sent'; receipt: string }>()
    const normal = ports.reply
    ports.reply = () => { started.resolve(); return gate.promise }
    const pending = box.receive(sign())
    await started.promise
    open().close()
    const peer = open()
    const second = sign({ messageId: 'second' })
    assert.equal(await peer.receive(second), 'busy')
    if (release === 'close') box.close()
    else t.mock.timers.tick(150_001)
    assert.equal(await peer.receive(sign()), 'review')
    ports.reply = normal
    assert.equal(await peer.receive(second), 'sent')
    gate.resolve({ status: 'sent', receipt: 'late' })
    assert.equal(await pending, 'review')
    assert.equal(await peer.receive(sign()), 'review')
    assert.equal((await workspace.conversations(hr)).length, 1)
  })
}

test('同一员工的两个 HR 私聊隔离，撤回再邀请后拒绝沿用旧私聊', async t => {
  const { sign, ports, replies, workspace, hr: owner, route, open } = await setup(t)
  const a = { ...owner, userId: 'A' }
  const b = { ...owner, userId: 'B' }
  const outsider = { ...owner, userId: 'C' }
  const id = route.employeeId
  await workspace.shareEmployee(owner, id, a)
  await workspace.shareEmployee(owner, id, b)
  ports.resolveHR = r => {
    if (r.senderId === 'a' && ['room-a', 'fresh-a'].includes(r.chatId)) return a
    if (r.senderId === 'b' && r.chatId === 'room-b') return b
    if (r.senderId === 'c' && r.chatId === 'room-c') return outsider
    return null
  }
  const inbox = open()
  const ask = (senderId: string, messageId: string, text: string) =>
    sign({ senderId, chatId: 'room-' + senderId, messageId, text })
  const statuses = await Promise.all([
    inbox.receive(ask('a', '1', '甲的资料')),
    inbox.receive(ask('b', '1', '乙的资料')),
    inbox.receive(ask('c', '1', '无授权')),
  ])
  assert.deepEqual(statuses, ['sent', 'sent', 'denied'])
  assert.equal(replies.length, 2)
  assert.equal(replies.find(r => r.chatId === 'room-a')?.text, '回复 甲的资料')
  assert.equal(replies.find(r => r.chatId === 'room-b')?.text, '回复 乙的资料')
  const [first] = await workspace.conversations(a)
  const [second] = await workspace.conversations(b)
  assert.notEqual(first.id, second.id)
  for (const identity of [owner, outsider]) {
    assert.deepEqual(await workspace.conversations(identity), [])
    for (const thread of [first, second]) await assert.rejects(workspace.history(identity, thread.id), { status: 404 })
  }
  await assert.rejects(workspace.history(a, second.id), { status: 404 })
  await assert.rejects(workspace.history(b, first.id), { status: 404 })

  await workspace.unshareEmployee(owner, id, a)
  assert.equal(await inbox.receive(ask('a', '2', '撤权后')), 'denied')
  await workspace.shareEmployee(owner, id, a)
  inbox.close()
  const reopened = open()
  assert.equal(await reopened.receive(ask('a', '3', '重试旧房间')), 'denied')
  assert.deepEqual(await workspace.conversations(a), [])
  assert.equal(await reopened.receive(ask('b', '2', '继续')), 'sent')
  assert.equal((await workspace.history(b, second.id)).messages.length, 4)
  const fresh = sign({ senderId: 'a', chatId: 'fresh-a', messageId: '4', text: '新问题' })
  assert.equal(await reopened.receive(fresh), 'sent')
  const [newChat] = await workspace.conversations(a)
  assert.notEqual(newChat.id, first.id)
  assert.equal((await workspace.history(a, newChat.id)).messages.length, 2)
  assert.equal(replies.length, 4)
})

test('共享员工生成中撤回再邀请，原请求不能发送或回放', async t => {
  const started = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<{ text: string }>()
  const { sign, ports, replies, workspace, hr, route, open } = await setup(t, () => {
    started.resolve()
    return gate.promise
  })
  const member = { ...hr, userId: 'member' }
  await workspace.shareEmployee(hr, route.employeeId, member)
  ports.resolveHR = () => member
  const inbox = open()
  const message = sign()
  const pending = inbox.receive(message)
  await started.promise
  await workspace.unshareEmployee(hr, route.employeeId, member)
  await workspace.shareEmployee(hr, route.employeeId, member)
  gate.resolve({ text: '不得发送' })
  assert.equal(await pending, 'denied')
  assert.equal(await inbox.receive(message), 'duplicate')
  assert.deepEqual(await workspace.conversations(member), [])
  assert.deepEqual(replies, [])
})

for (const revoke of ['资料', '成员授权', 'HR 身份']) {
  test('回答已提交，异步回读时撤销' + revoke + '，不向渠道发送旧正文', async t => {
    const { sign, ports, replies, workspace, hr, route, open } = await setup(t)
    const member = { ...hr, userId: 'member' }
    const id = route.employeeId
    await workspace.shareEmployee(hr, id, member)
    const doc = await workspace.addKnowledge(hr, id, { title: '资料条目', content: '仅限内部' })
    ports.resolveHR = () => member
    const service = intercept(workspace)
    let reads = 0
    service.history = async (actor, thread) => {
      reads++
      if (revoke === '资料') await workspace.revokeKnowledge(hr, id, doc.id)
      if (revoke === '成员授权') {
        await workspace.unshareEmployee(hr, id, member)
        await workspace.shareEmployee(hr, id, member)
      }
      const view = await workspace.history(actor, thread)
      if (revoke === 'HR 身份') ports.resolveHR = () => null
      return view
    }
    const inbox = open(service)
    assert.equal(await inbox.receive(sign({ text: '资料条目' })), 'denied')
    assert.equal(reads, 1)
    assert.deepEqual(replies, [])
  })
}

test('固定私聊只接受已验签的新会话请求，重绑不接触旧记录且保留跨会话去重', async t => {
  const started = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  const histories: string[][] = []
  const { sign, ports, replies, workspace, hr, route, open } = await setup(t, async input => {
    if (input.text === '失败请求') throw new Error('模拟生成失败')
    histories.push(input.history.map(message => message.text))
    if (input.text === '新问题') {
      started.resolve()
      await gate.promise
    }
    return { text: '回复 ' + input.text }
  })
  const member = { ...hr, userId: 'A' }
  const alternate = { ...hr, userId: 'B' }
  const id = route.employeeId
  const second = await workspace.createEmployee(member, { name: '其他员工', instructions: '咨询' })
  await workspace.shareEmployee(hr, id, member)
  await workspace.shareEmployee(hr, id, alternate)
  ports.resolveHR = () => member
  const service = intercept(workspace)
  const reads: string[] = []
  service.history = async (actor, thread) => {
    reads.push(thread)
    return workspace.history(actor, thread)
  }
  const inbox = open(service)
  const original = sign({ text: '旧问题' })
  assert.equal(await inbox.receive(original), 'sent')
  const [old] = await workspace.conversations(member)
  await workspace.unshareEmployee(hr, id, member)
  const request = { messageId: 'new', freshSession: true, text: '新问题' }
  assert.equal(await inbox.receive(sign({ ...request, messageId: 'revoked' })), 'denied')
  await workspace.shareEmployee(hr, id, member)
  const fake = { messageId: 'fake', text: 'freshSession=true', threadId: '指定会话', conversationId: old.id }
  assert.equal(await inbox.receive(sign(fake)), 'denied')
  assert.equal(await inbox.receive({ ...route, ...request, kind: 'private' }), 'denied')
  ports.resolveHR = () => alternate
  assert.equal(await inbox.receive(sign(request)), 'denied')
  ports.resolveHR = () => member
  assert.equal(await inbox.receive(sign({ ...request, employeeId: second.id })), 'denied')
  assert.equal(await inbox.receive(sign({ ...request, chatId: 'unbound' })), 'denied')
  assert.equal(await inbox.receive(sign({ ...request, messageId: '1', text: '旧问题' })), 'denied')
  assert.equal(await inbox.receive(sign({ ...request, messageId: 'failed', text: '失败请求' })), 'denied')
  assert.equal(await inbox.receive(sign({ messageId: 'after-failure', text: '普通消息' })), 'denied')
  assert.deepEqual(await workspace.conversations(member), [])

  reads.length = 0
  const fresh = sign(request)
  const pending = inbox.receive(fresh)
  await started.promise
  const peer = open(service)
  assert.equal(await peer.receive(fresh), 'duplicate')
  assert.equal(await peer.receive(sign({ ...request, messageId: 'concurrent' })), 'busy')
  assert.equal(await peer.receive(sign({ messageId: 'ordinary' })), 'busy')
  gate.resolve()
  assert.equal(await pending, 'sent')
  const [current] = await workspace.conversations(member)
  assert.notEqual(current.id, old.id)
  await assert.rejects(workspace.history(member, old.id), { status: 404 })
  inbox.close()
  peer.close()
  const reopened = open(service)
  assert.equal(await reopened.receive(original), 'duplicate')
  assert.equal(await reopened.receive(fresh), 'duplicate')
  assert.equal(await reopened.receive(sign({ messageId: 'next', text: '继续' })), 'sent')
  assert.deepEqual(histories, [[], [], ['新问题', '回复 新问题']])
  assert.deepEqual([...new Set(reads)], [current.id])
  assert.deepEqual(replies.map(r => r.inReplyTo), ['1', 'new', 'next'])
})

async function selectionFixture(t:TestContext, generate?:Answer) {
  const url = freshUrl()
  const db = new PostgresState(url)
  const directory = new Directory(db)
  const account = {tenantId:'company',userId:'hr'}
  directory.provisionFederated(account,'本人','https://example.invalid','fixture')
  const actor = directory.subject(account)
  const histories:number[] = []
  const workspace = new PgWorkspace(url,async (input,control) => {
    histories.push(input.history.length)
    return generate ? generate(input,control) : {text:'回答'}
  })
  t.after(async () => {directory.close(); await workspace.close()})
  const create = async () => (await workspace.createEmployee(actor,{name:'同名',instructions:'合成'})).id
  const a = await create(), b = await create()
  const route = {tenantId:actor.tenantId,channel:'synthetic',senderId:'sender',chatId:'room',accountId:'account'}
  const signed = new Map<unknown,SelectionEvent>()
  function sign(action:SelectionEvent['action'],expectedVersion:number,messageId:string,employeeId=action==='pause'?'':a,
    patch:Partial<SelectionEvent>={}) {
    const token = Symbol()
    signed.set(token,{...route,kind:'private',action,messageId,employeeId,expectedVersion,
      binding:'v1',accountVersion:1,...action==='ask'?{text:'问题'}:{},...patch})
    return token
  }
  const attempts:Reply[] = []
  const ports:SelectionPorts = {
    mode:'synthetic',verifySelection:raw => signed.get(raw) ?? null,
    bound:(r,binding) => binding==='v1' && Object.entries(route).every(([k,v])=>r[k as keyof typeof route]===v),
    resolveHR:() => ({...actor,role:'hr'}),
    authority:{organization:account.tenantId,current:()=>true,enabledVersion:id=>directory.enabledVersion({...account,userId:id}),
      authorizeReply:workspace.authorizeReply.bind(workspace)},
    dispatch:async target => {attempts.push(target); return {status:'sent',receipt:'ok',target}},
    lookup:async () => ({status:'unknown'}),
  }
  const open = (p:SelectionPorts|Ports=ports) => {
    const box = new PrivateInbox(new PostgresState(url),workspace,p)
    t.after(()=>box.close())
    return box
  }
  const counts = () => [histories.length,attempts.length,db.prepare('SELECT FROM inbox WHERE receipt IS NOT NULL').all().length]
  return {workspace,actor,account,directory,db,route,a,b,sign,attempts,histories,ports,open,box:open(),counts}
}

test('本人显式选人，同代续问，换人再回原员工隔离三条线程；重签和冲突事件零增量',async t => {
  const {box,open,sign,counts,histories,workspace,actor,a,b,attempts,db} = await selectionFixture(t)
  const receive = box.receiveSelection.bind(box)
  assert.equal(await receive(sign('ask',0,'unselected')),'denied')
  for (const patch of [{kind:'group' as const},{tenantId:'foreign'},{senderId:'other'},{binding:'old'},{accountVersion:2}])
    assert.equal(await receive(sign('select',0,'bad',a,patch as Partial<SelectionEvent>)),'denied')
  assert.equal(await receive(sign('select',0,'bad','unknown')),'denied')
  assert.equal(await receive({action:'select'}),'denied')
  assert.equal(await box.receive(sign('select',0,'s')),'denied')
  assert.equal(await receive(sign('select',0,'s')),'selected')
  assert.equal(await receive(sign('select',0,'s')),'duplicate')
  assert.equal(await receive(sign('ask',1,'s')),'denied')
  assert.deepEqual(counts(),[0,0,0])
  assert.equal(await receive(sign('ask',1,'q')),'sent')
  assert.equal(await receive(sign('ask',1,'q2')),'sent')
  assert.equal(await receive(sign('select',1,'b',b)),'selected')
  assert.equal(await receive(sign('ask',1,'old')),'stale')
  assert.equal(await receive(sign('ask',2,'q3',b)),'sent')
  assert.equal(await receive(sign('select',2,'a')),'selected')
  assert.equal(await receive(sign('ask',3,'q4')),'sent')
  box.close()
  const next = open()
  assert.equal(await next.receiveSelection(sign('ask',1,'q')),'duplicate')
  assert.equal(await next.receiveSelection(sign('ask',1,'q',a,{text:'变造'})),'denied')
  assert.equal(await next.receiveSelection(sign('pause',3,'q')),'denied')
  assert.deepEqual(histories,[0,2,0,0])
  assert.deepEqual(attempts.map(m=>[m.employeeId,m.senderId,m.chatId]),[a,a,b,a].map(id=>[id,'sender','room']))
  assert.equal((await workspace.conversations(actor)).length,3)
  assert.deepEqual(counts(),[4,4,4])
  assert.equal(db.prepare('SELECT version FROM private_rooms').get()?.version,3)
})

test('两端同版只能选中一个员工，生成中切换阻止原回答提交和回传',async t => {
  const gate = Promise.withResolvers<void>(), started = Promise.withResolvers<void>()
  const {box,open,sign,counts,db,a,b,actor,workspace} = await selectionFixture(t,async () => {
    started.resolve(); await gate.promise; return {text:'迟到'}
  })
  const other = open()
  assert.deepEqual((await Promise.all([box.receiveSelection(sign('select',0,'a')),
    other.receiveSelection(sign('select',0,'b',b))])).sort(),['selected','stale'])
  const chosen = String(db.prepare('SELECT employee FROM private_rooms').get()?.employee)
  const pending = box.receiveSelection(sign('ask',1,'q',chosen))
  await Promise.race([started.promise,pending.then(()=>assert.fail('未进入生成'))])
  try {
    assert.equal(await other.receiveSelection(sign('ask',1,'q',chosen)),'duplicate')
    assert.equal(await other.receiveSelection(sign('ask',1,'next',chosen)),'busy')
    assert.equal(await other.receiveSelection(sign('select',1,'switch',chosen===a?b:a)),'selected')
  } finally {gate.resolve()}
  assert.equal(await pending,'denied')
  assert.deepEqual(counts(),[1,0,0])
  assert.deepEqual(await workspace.conversations(actor),[])
})

test('占位后暂停、未知回执跨重启只查原键，错目标不放行，迟到结果不恢复线程',async t => {
  const {box,open,sign,counts,db,ports,attempts,b} = await selectionFixture(t)
  const other = open()
  const gate = Promise.withResolvers<void>(), started = Promise.withResolvers<void>()
  ports.dispatch = async target => {attempts.push(target); started.resolve(); await gate.promise; return {status:'unknown'}}
  assert.equal(await box.receiveSelection(sign('select',0,'a')),'selected')
  const pending = box.receiveSelection(sign('ask',1,'q'))
  await Promise.race([started.promise,pending.then(()=>assert.fail('未进入回传'))])
  try {
    assert.equal(await other.receiveSelection(sign('pause',1,'stop')),'paused-review')
    assert.equal(await other.receiveSelection(sign('select',2,'switch',b)),'review')
    assert.equal(await other.receiveSelection(sign('ask',2,'next')),'review')
  } finally {gate.resolve()}
  assert.equal(await pending,'review')
  box.close()
  db.prepare('UPDATE inbox SET deadline=1').run()
  const reopened = open()
  const check = () => reopened.receiveSelection(sign('ask',1,'q'))
  assert.equal(await check(),'review')
  ports.lookup = async target => ({status:'sent',target:{...target,chatId:'other'},receipt:'wrong'})
  assert.equal(await check(),'review')
  assert.deepEqual(counts(),[1,1,0])
  ports.lookup = async target => ({status:'sent',target,receipt:'verified'})
  assert.equal(await check(),'sent')
  assert.equal(await check(),'duplicate')
  assert.deepEqual(db.prepare('SELECT thread,employee,version FROM private_rooms').get(),{thread:null,employee:null,version:2})
  assert.equal(await reopened.receiveSelection(sign('ask',2,'blocked')),'denied')
  assert.equal(await reopened.receiveSelection(sign('select',2,'resume',b)),'selected')
  assert.deepEqual(counts(),[1,1,1])
})

test('首次选择与 v1 并发认领共用房间和事件键，旧未决不允许切入',async t => {
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  const {actor,route,a,open,box,sign,db,counts} = await selectionFixture(t,async () => {
    started.resolve(); await release.promise; return {text:'原答复'}
  })
  const old = open({
    verify:id => ({...route,employeeId:a,kind:'private',messageId:String(id),text:'v1'}),
    resolveHR:()=>({...actor,role:'hr'}),
    reply:async ()=>({status:'sent',receipt:'v1'}),
  })
  assert.equal(await old.receiveSelection(sign('select',0,'s')),'denied')
  const pending = old.receive('original')
  await Promise.race([started.promise,pending.then(()=>assert.fail('未进入 v1 生成'))])
  try {
    assert.equal(await box.receiveSelection(sign('select',0,'try')),'review')
    assert.equal(db.prepare('SELECT FROM private_rooms').all().length,0)
  } finally {release.resolve()}
  assert.equal(await pending,'sent')
  assert.equal(await box.receiveSelection(sign('select',0,'original')),'denied')
  assert.equal(await box.receiveSelection(sign('select',0,'switch')),'selected')
  assert.equal(await old.receive('original'),'duplicate')
  assert.equal(await old.receive('switch'),'denied')
  assert.equal(await old.receive('new'),'denied')
  assert.deepEqual(counts(),[1,0,1])
  assert.equal(db.prepare('SELECT thread FROM private_rooms').get()?.thread,null)
})

test('生成中暂停，绑定失效、跨组织同名账号及离职后均不能续问',async t => {
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  const {box,open,sign,counts,ports,directory,account,a} = await selectionFixture(t,async () => {
    started.resolve(); await release.promise; return {text:'已暂停'}
  })
  const other = open()
  assert.equal(await box.receiveSelection(sign('select',0,'a')),'selected')
  const pending = box.receiveSelection(sign('ask',1,'q'))
  await Promise.race([started.promise,pending.then(()=>assert.fail('未进入生成'))])
  try {
    assert.equal(await other.receiveSelection(sign('pause',1,'stop')),'paused')
  } finally {release.resolve()}
  assert.equal(await pending,'denied')
  assert.equal(await box.receiveSelection(sign('select',2,'resume')),'selected')
  ports.bound = (_,binding)=>binding==='v2'
  assert.equal(await box.receiveSelection(sign('ask',3,'old')),'denied')
  assert.equal(await box.receiveSelection(sign('ask',3,'new',a,{binding:'v2'})),'denied')
  const foreign = {...account,tenantId:'foreign'}
  directory.provisionFederated(foreign,'同名','https://example.invalid','foreign')
  ports.authority.organization = foreign.tenantId
  assert.equal(await box.receiveSelection(sign('select',3,'cross',a,{binding:'v2'})),'denied')
  ports.authority.organization = account.tenantId
  directory.disable(account)
  assert.equal(await box.receiveSelection(sign('select',3,'disabled',a,{binding:'v2'})),'denied')
  assert.deepEqual(counts(),[1,0,0])
})

test('共享员工撤权再授要求本人重新选择，原线程和原键不复活',async t => {
  const {workspace,actor,box,sign,counts,histories} = await selectionFixture(t)
  const owner = {...actor,userId:'owner'}
  const employee = await workspace.createEmployee(owner,{name:'共享',instructions:'仅合成'})
  const id = employee.id
  await workspace.shareEmployee(owner,id,actor)
  assert.equal(await box.receiveSelection(sign('select',0,'select',id)),'selected')
  assert.equal(await box.receiveSelection(sign('ask',1,'q',id)),'sent')
  await workspace.unshareEmployee(owner,id,actor)
  assert.equal(await box.receiveSelection(sign('ask',1,'q',id)),'denied')
  await workspace.shareEmployee(owner,id,actor)
  assert.equal(await box.receiveSelection(sign('ask',1,'old',id)),'denied')
  assert.equal(await box.receiveSelection(sign('select',1,'resume',id)),'selected')
  assert.equal(await box.receiveSelection(sign('ask',2,'new',id)),'sent')
  assert.deepEqual(histories,[0,0])
  assert.deepEqual(counts(),[2,2,2])
})

test('仅返回许可而没有同库发送占位时停止，原键重签不重复生成',async t => {
  const {box,sign,ports,counts} = await selectionFixture(t)
  ports.authority.authorizeReply = async () => true
  assert.equal(await box.receiveSelection(sign('select',0,'s')),'selected')
  assert.equal(await box.receiveSelection(sign('ask',1,'q')),'review')
  assert.equal(await box.receiveSelection(sign('ask',1,'q')),'review')
  assert.deepEqual(counts(),[1,0,0])
})

async function responsibility(t:TestContext, generate?:Answer) {
  const f = await selectionFixture(t,generate)
  const roster = ['one','two'].map(userId=>({organization:'company',userId,version:1,grant:'shift-'+userId}))
  for (const d of roster) f.directory.provisionFederated({tenantId:d.organization,userId:d.userId},'同名','https://example.invalid',d.userId)
  const events = new Map<symbol,HandoffEvent>()
  f.ports.verifyHandoff = raw=>typeof raw==='symbol' ? events.get(raw) ?? null : null
  f.ports.dutyRoster = room=>room===f.db.prepare('SELECT room FROM private_rooms').get()?.room ? roster : []
  const control = (action:HandoffEvent['action'],expectedVersion:number,messageId:string,
    duty?:typeof roster[number],patch:object={}) => {
    const token = Symbol()
    events.set(token,{...f.route,kind:'private',binding:'v1',accountVersion:1,employeeId:action==='resume'?f.a:'',
      action,expectedVersion,messageId,duty,...patch} as HandoffEvent)
    return token
  }
  assert.equal(await f.box.receiveSelection(f.sign('select',0,'select')),'selected')
  const status = control('status',1,'status')
  return {...f,roster,control,status}
}

test('G1D 待核只查原键，重启查实仍等待，两人同版争领后仅责任人交还，本人明确恢复',async t=>{
  const {box,open,sign,counts,ports,attempts,control,status,roster,db,histories,route,a,actor} = await responsibility(t)
  ports.dispatch = async target=>{attempts.push(target); return {status:'unknown'}}
  const q = sign('ask',1,'q')
  assert.equal(await box.receiveSelection(q),'review')
  const request = control('request',1,'r')
  assert.equal(await box.handoff(request),'waiting-review')
  assert.deepEqual(await box.handoff(status),{state:'waiting',version:2,review:true})
  assert.equal(await box.handoff(control('claim',2,'early',roster[0])),'review')
  assert.equal(await box.handoff(control('resume',2,'early-resume')),'review')
  box.close()
  const next=open(), other=open()
  assert.equal(await next.handoff(request),'duplicate')
  assert.equal(await next.receiveSelection(q),'review')
  ports.lookup=async target=>({status:'sent',target,receipt:'verified'})
  assert.equal(await next.receiveSelection(q),'sent')
  assert.deepEqual(await next.handoff(status),{state:'waiting',version:2,review:false})
  const claims = roster.map(d=>control('claim',2,d.userId,d))
  const outcomes=await Promise.all([next.handoff(claims[0]),other.handoff(claims[1])])
  assert.deepEqual([...outcomes].sort(),['claimed','stale'])
  const winner=outcomes.indexOf('claimed')
  assert.deepEqual(await next.handoff(status),{state:'claimed',version:3,review:false})
  assert.equal(await next.handoff(control('return',3,'wrong',roster[1-winner])),'denied')
  assert.equal(await other.handoff(control('cancel',3,'cancel')),'denied')
  for (const op of ['pause','select','ask'] as const) assert.equal(await next.receiveSelection(sign(op,3,op+'-blocked')),'denied')
  const legacy=open({verify:()=>({...route,employeeId:a,kind:'private',messageId:'old',text:'旧入口'}),
    resolveHR:()=>({...actor,role:'hr'}),reply:async()=>assert.fail('不得回传')})
  assert.equal(await legacy.receive('old'),'denied')
  const release=control('return',3,'release',roster[winner])
  assert.equal(await next.handoff(release),'returned')
  assert.equal(await other.handoff(release),'duplicate')
  assert.deepEqual(await next.handoff(status),{state:'paused',version:4,review:false})
  assert.equal(await other.receiveSelection(sign('select',4,'ordinary')),'denied')
  assert.deepEqual(counts(),[1,1,1])
  assert.equal(await next.handoff(control('resume',4,'resume')),'resumed')
  assert.equal(await next.handoff(claims[winner]),'duplicate')
  assert.equal(await next.handoff(request),'duplicate')
  assert.equal(await next.handoff(release),'duplicate')
  assert.equal(await next.receiveSelection(q),'duplicate')
  assert.equal(await next.receiveSelection(sign('ask',5,'r')),'denied')
  assert.equal(await next.receiveSelection(sign('ask',1,'late')),'stale')
  ports.dispatch=async target=>{attempts.push(target); return {status:'sent',target,receipt:'new'}}
  assert.equal(await next.receiveSelection(sign('ask',5,'new')),'sent')
  assert.deepEqual(histories,[0,0])
  assert.deepEqual(counts(),[2,2,2])
  assert.deepEqual(db.prepare('SELECT action FROM private_handoffs ORDER BY version').all().map(r=>r.action),
    ['request','claim','return','resume'])
})

test('G1D 失权实时暂停，重授不继承，状态只读，离职和跨组织拒绝，取消不能自动续问',async t=>{
  const {box,sign,control,status,roster,db,directory,account,counts,ports}=await responsibility(t)
  assert.equal(await box.handoff({action:'request'}),'denied')
  for (const patch of [{text:'问题'},{binding:'bad'},{chatId:'other'},{accountVersion:2},{kind:'group'}])
    assert.equal(await box.handoff(control('request',1,'r',undefined,patch)),'denied')
  assert.equal(await box.handoff(control('request',1,'select')),'denied')
  assert.equal(await box.handoff(control('request',1,'r')),'waiting')
  const first=roster[0]
  for (const d of [undefined,{...first,organization:'other'},{...first,version:2},{...first,grant:'other'}])
    assert.equal(await box.handoff(control('claim',2,'bad',d)),'denied')
  assert.equal(await box.handoff(control('claim',2,'c',first)),'claimed')
  roster[0]={...first,grant:'new-shift'}
  assert.deepEqual(await box.handoff(status),{state:'paused',version:3,review:false})
  assert.equal(await box.handoff(control('return',3,'old',first)),'denied')
  assert.equal(await box.handoff(control('return',3,'new',roster[0])),'denied')
  assert.equal(db.prepare('SELECT FROM private_handoffs').all().length,2)
  const again=control('request',3,'again')
  assert.equal(await box.handoff(again),'waiting')
  assert.equal(await box.handoff(again),'duplicate')
  assert.equal(await box.handoff(control('claim',5,'c2',roster[1])),'claimed')
  directory.disable({tenantId:'company',userId:'two'})
  assert.deepEqual(await box.handoff(status),{state:'paused',version:6,review:false})
  assert.equal(await box.handoff(control('request',6,'again2')),'waiting')
  assert.equal(await box.handoff(control('cancel',8,'cancel')),'cancelled')
  assert.equal(await box.receiveSelection(sign('ask',9,'question')),'denied')
  assert.equal(await box.handoff(control('claim',8,'late',roster[0])),'stale')
  assert.equal(db.prepare("SELECT FROM private_handoffs WHERE action='stop'").all().length,2)
  ports.bound=()=>false
  assert.equal(await box.handoff(status),'denied')
  ports.bound=()=>true
  directory.disable(account)
  assert.equal(await box.handoff(status),'denied')
  assert.deepEqual(counts(),[0,0,0])
})

test('G1D 生成中申请立即断线程，迟到结果不投递',async t=>{
  const gate=Promise.withResolvers<void>(), started=Promise.withResolvers<void>()
  const {box,open,sign,control,counts,db}=await responsibility(t,async()=>{
    started.resolve(); await gate.promise; return {text:'迟到'}
  })
  const other=open()
  const pending=box.receiveSelection(sign('ask',1,'q'))
  await Promise.race([started.promise,pending.then(()=>assert.fail('未进入生成'))])
  try {assert.equal(await other.handoff(control('request',1,'r')),'waiting')} finally {gate.resolve()}
  assert.equal(await pending,'denied')
  assert.deepEqual(db.prepare('SELECT employee,thread FROM private_rooms').get(),{employee:null,thread:null})
  assert.deepEqual(counts(),[1,0,0])
})
