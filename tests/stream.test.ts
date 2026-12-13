import './fixtures/api-network.mjs'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { setTimeout as wait } from 'node:timers/promises'
import test, { type TestContext } from 'node:test'
import { getCallSites } from 'node:util'
import { createApp } from '../http.ts'
import { runtimeFor } from '../gateway/index.ts'
import { freshUrl } from './fresh.ts'
import { effectiveDate, withChoice } from '../knowledge/ontology.ts'
import { Database } from '../postgres/database.ts'
import { PgWorkspace } from './publication-fixture.ts'
import { localActor } from '../local.ts'
import { local } from './model.ts'
import type { Answer } from '../contracts.ts'
import { readTurn } from '../web/stream.ts'

const options = { skip: process.env.SISPACE_DSH_TEST !== '1', timeout: 12_000 }
const beforeMidnight = Date.parse('2040-05-01T23:59:59.500+08:00')
const afterMidnight = Date.parse('2040-05-02T00:00:00.500+08:00')

function businessClock(t: TestContext, at = Date.now()) {
  const realNow = Date.now
  const policy = new URL('../knowledge/policy.ts', import.meta.url).href
  t.mock.method(Date, 'now', () => {
    const caller = getCallSites(3)[2] // callback, Node mock proxy, original caller
    return caller?.scriptName === policy && caller.functionName === 'effectiveDate' ? at : realNow()
  })
  assert.equal(effectiveDate(''), effectiveDate('', at))
  return (next: number) => {
    at = next
    assert.equal(effectiveDate(''), effectiveDate('', next))
  }
}

async function site(t: TestContext, answer: Answer, evidence: 'plain' | 'empty' | 'dated' = 'plain') {
  const url = freshUrl()
  const db = new PgWorkspace(url, answer)
  t.after(() => db.close())
  const employee = await db.createEmployee(localActor, { name: '企业咨询', instructions: '仅回答问题。' })
  const add = (content: string) => db.addKnowledge(localActor, employee.id, { title: '假期制度', content })
  const source = evidence === 'empty' ? undefined :
    await add(evidence === 'dated' ? '假期制度规定合成假期 8 天。' : '合成假期 8 天。')
  const versions: string[] = []
  if (evidence === 'dated') {
    assert.ok(source)
    const next = await add('假期制度规定合成假期 10 天。')
    for (const [part, allowance, policy] of [[source, '8 天', { until: '2040-05-01' }],
      [next, '10 天', { from: '2040-05-02' }]] as const) {
      const [published] = await db.publishGraph(localActor, employee.id, part.id, {
        version: 1, confirmed: true, facts: [{
          part: 1, subject: '假期制度', relation: 'requires', object: allowance,
          aliases: [], quote: part.content, policy,
        }],
      })
      versions.push(published.id)
    }
  }
  const app = createApp(db, 'dsh').listen(0, '127.0.0.1')
  await once(app, 'listening')
  t.after(() => { app.closeAllConnections(); app.close() })
  const address = app.address()
  assert.ok(address && typeof address !== 'string')
  const origin = 'http://127.0.0.1:' + address.port
  const session = await fetch(origin + '/api/session')
  const { csrf } = await session.json()
  const cookie = session.headers.get('set-cookie')!.split(';')[0]
  const headers = { origin, cookie, 'content-type': 'application/json', 'x-csrf-token': csrf }
  const question = { employeeId: employee.id, requestId: 'original', text: '假期制度有几天？' }
  async function post(body: object = question, extra = {}, signal?: AbortSignal, path = '/api/turns/stream') {
    return fetch(origin + path, { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(body), signal })
  }
  return { post, question, db, employee, source, origin, url, versions }
}

async function integrated(t: TestContext, evidence: 'plain' | 'dated' = 'plain') {
  const model = await local(t, 'live')
  const { answer } = runtimeFor({
    SISPACE_MESSAGES_URL: model.apiEndpoint, SISPACE_MODEL_KEY_FILE: model.keyFile, SISPACE_MODEL: 'org/assistant-v2', SISPACE_MODEL_TIMEOUT_MS: '10000',
  })
  return { ...model, ...await site(t, answer, evidence) }
}

test('流式路由与普通路由共享身份校验和去重，服务端禁止客户端选择模型', async t => {
  businessClock(t)
  let calls = 0
  const { question, post } = await site(t, async () => { calls++; return { text: '答复' } })
  assert.equal((await post(question, { origin: 'https://example.invalid' })).status, 403)
  assert.equal((await post(question, { 'x-csrf-token': 'wrong' })).status, 403)
  for (const field of ['model', 'url', 'tenantId', 'userId']) {
    assert.equal((await post({ ...question, [field]: 'client-override' })).status, 400)
  }
  assert.equal(calls, 0)
  const thread = await (await post(question, {}, undefined, '/api/turns')).json()
  assert.deepEqual(JSON.parse(await (await post()).text()), { type: 'done', thread })
  assert.equal(calls, 1)
})

test('发送首段后运行器报错，流内只返回脱敏错误，临时回答不入库', async t => {
  businessClock(t)
  const { post, db } = await site(t, async (_, control) => {
    await control?.onText?.('首段')
    throw Error('sensitive provider secret')
  })
  const frames = (await (await post()).text()).trim().split('\n').map(s => JSON.parse(s))
  assert.deepEqual(frames[0], { type: 'delta', text: '首段' })
  assert.equal(frames[1].type, 'error')
  assert.equal(frames[1].error.code, 'ANSWER_FAILED')
  assert.doesNotMatch(JSON.stringify(frames), /sensitive|secret/)
  assert.deepEqual(await db.conversations(localActor), [])
})

for (const change of ['仅日期', '切路由', '撤回资料', '到期'] as const) {
  test('普通 JSON 跨日分类 / ' + change, async t => {
    const advance = businessClock(t, beforeMidnight)
    let route = 'route-1'
    const answer: Answer = async (_input, control) => {
      advance(afterMidnight)
      if (change === '切路由') route = 'route-2'
      if (change === '撤回资料') await db.revokeKnowledge(localActor, employee.id, source!.id)
      if (change === '到期') {
        const audit = new Database(url)
        try {
          await audit.run(localActor, 'turn', tx => tx.query(
            "UPDATE requests SET expires=clock_timestamp()-interval '1 second' WHERE request_id=$1", ['web:' + question.requestId]))
        } finally { await audit.close() }
      }
      await control!.beforeSend!()
      assert.fail('不得出站')
    }
    answer.binding = () => route
    const {post, db, employee, source, url, question} = await site(t, answer)
    const response = await post(question, {}, undefined, '/api/turns')
    assert.equal(response.status, change === '到期' ? 504 : 409)
    const {error} = await response.json()
    assert.equal(error.code, change === '到期' ? 'ANSWER_TIMEOUT' : change === '切路由' ? 'MODEL_CHANGED' : 'CONTEXT_CHANGED')
    assert.deepEqual(error.dateChange, change === '仅日期' ? {original:'2040-05-01',current:'2040-05-02'} : undefined)
    assert.deepEqual(await db.conversations(localActor), [])
  })
}

const boundaries = [
  { boundary: '出站前', deltas: [], sends: 0, offeredCount: 0, returned: 0 },
  { boundary: '首段前', deltas: [], sends: 1, offeredCount: 1, returned: 0 },
  { boundary: '下一段前', deltas: ['首段'], sends: 1, offeredCount: 2, returned: 0 },
  { boundary: '提交前', deltas: ['首段', '下一段'], sends: 1, offeredCount: 2, returned: 1 },
]
for (const evidence of ['plain', 'empty', 'dated'] as const) {
  for (const expected of boundaries) {
    const { boundary } = expected
    test('北京时间零点 / ' + evidence + ' / ' + boundary, async t => {
      const realNow = Date.now
      const advance = businessClock(t, beforeMidnight)
      const offered = ['首段', '下一段']
      const seenSources: string[][] = []
      let sends = 0
      let generated = 0
      let offeredCount = 0
      let returned = 0
      const move = (at: string) => { if (at === boundary) advance(afterMidnight) }
      const { post, question, url, source, versions } = await site(t, async (input, control) => {
        generated++
        seenSources.push(input.sources.map(part => part.id))
        move('出站前')
        await control!.beforeSend!()
        sends++
        move('首段前')
        for (const text of offered) {
          offeredCount++
          await control!.onText!(text)
          if (text === offered[0]) move('下一段前')
        }
        move('提交前')
        returned++
        return { text: offered.join('') }
      }, evidence)
      const audit = new Database(url)
      t.after(() => audit.close())
      const snapshot = () => audit.run(localActor, 'history', async db => (await db.query(`
        SELECT (SELECT count(*)::int FROM chats) AS chats,
               (SELECT count(*)::int FROM turns) AS turns,
               (SELECT count(*)::int FROM answers) AS answers,
               (SELECT state FROM requests WHERE request_id=$1) AS state,
               (SELECT chat FROM requests WHERE request_id=$1) AS chat,
               extract(epoch FROM clock_timestamp())::float8 * 1000 AS now
      `, ['web:' + question.requestId])).rows[0])
      const response = await post()
      const frames = (await response.text()).trim().split('\n').map(line => JSON.parse(line))
      const observed = frames.slice(0, -1)
      assert.deepEqual(observed, expected.deltas.map(text => ({ type: 'delta', text })))
      assert.equal(response.status, expected.deltas.length ? 200 : 409, JSON.stringify(frames))
      assert.equal(frames.at(-1).type, expected.deltas.length ? 'error' : undefined)
      assert.equal(frames.at(-1).error.code, 'CONTEXT_CHANGED')
      assert.deepEqual(frames.at(-1).error.dateChange, {original:'2040-05-01',current:'2040-05-02'})
      assert.deepEqual([generated, sends, offeredCount, returned],
        [1, expected.sends, expected.offeredCount, expected.returned])
      assert.deepEqual(seenSources, [versions.length ? versions.slice(0, 1) : source ? [source.id] : []])

      const count = async () => {
        const before = realNow()
        const { now, ...rows } = await snapshot()
        assert.ok(now >= before - 1 && now <= realNow() + 1, '数据库仍用真实时钟')
        assert.ok(Date.now() >= before && Date.now() <= realNow(), '父进程期限仍用真实时钟')
        return rows
      }
      assert.deepEqual(await count(), { chats: 0, turns: 0, answers: 0, state: 'failed', chat: null })
      const calls = [generated, sends, offeredCount, returned]
      const receipt = await post(question, {}, undefined, '/api/turns/receipt')
      assert.deepEqual(await receipt.json(), {state:'failed'})
      assert.deepEqual([generated, sends, offeredCount, returned], calls)
      assert.deepEqual(await count(), { chats: 0, turns: 0, answers: 0, state: 'failed', chat: null })
      const lookup = await post(question, {}, undefined, '/api/turns')
      assert.equal(lookup.status, 409)
      assert.equal((await lookup.json()).error.code, 'REQUEST_FAILED')
      assert.deepEqual([generated, sends, offeredCount, returned], calls)
      assert.deepEqual(await count(), { chats: 0, turns: 0, answers: 0, state: 'failed', chat: null })
    })
  }
}

test('内建 Messages 流经官方 DSH、HTTP 和客户端解码器，终帧前不保存，重放不重复调用', options, async t => {
  businessClock(t)
  const { post, db, question, resume, requests } = await integrated(t)
  const response = await post()
  assert.equal(response.status, 200, response.ok ? undefined : await response.text())
  assert.equal(response.headers.get('x-accel-buffering'), 'no')
  const deltas: string[] = []
  let pending: ReturnType<typeof db.conversations> | undefined
  const result = await readTurn(response, question, t.signal, text => {
    deltas.push(text)
    assert.doesNotMatch(text, /SECRET|隐藏推理/)
    if (deltas.length === 1) {
      assert.equal(text, '按最新制度，')
      pending = db.conversations(localActor).finally(resume)
    }
  })
  assert.deepEqual(await pending, [])
  assert.ok('thread' in result)
  const { thread } = result
  assert.equal(thread.messages[1].text, deltas.join(''))
  assert.equal(thread.messages[1].sources.length, 1)
  assert.equal(requests[0].body.model, 'org/assistant-v2')
  const again = await readTurn(await post(), question, t.signal, () => assert.fail('replayed delta'))
  assert.deepEqual(again, { thread })
  assert.equal(requests.length, 1)
})

test('Messages 收到完整终帧后主动断开上游，HTTP 连接保持打开也可提交问答', options, async t => {
  businessClock(t)
  const { apiEndpoint, keyFile, requests, closed } = await local(t, 'held')
  const { answer } = runtimeFor({ SISPACE_MESSAGES_URL: apiEndpoint, SISPACE_MODEL_KEY_FILE: keyFile,
    SISPACE_MODEL: 'org/assistant-v2', SISPACE_MODEL_TIMEOUT_MS: '5000' })
  const { post, question, db } = await site(t, answer)
  const result = await readTurn(await post(), question, t.signal, () => {})
  assert.ok('thread' in result)
  assert.match(result.thread.messages[1].text, /8 天/)
  await closed
  assert.equal((await db.conversations(localActor)).length, 1)
  assert.equal(requests.length, 1)
})

test('内建 Messages 首段撤回资料，后续正文与最终回答均不可见', options, async t => {
  businessClock(t)
  const { post, question, db, employee, source, resume } = await integrated(t)
  assert.ok(source)
  const deltas: string[] = []
  let revoked: Promise<unknown> | undefined
  const end = await readTurn(await post(), question, t.signal, text => {
    deltas.push(text)
    revoked = db.revokeKnowledge(localActor, employee.id, source.id).finally(resume)
  })
  await revoked
  assert.ok('error' in end)
  assert.equal(end.error.code, 'CONTEXT_CHANGED')
  assert.equal(end.error.dateChange, undefined)
  assert.deepEqual(deltas, ['按最新制度，'])
  assert.deepEqual(await db.conversations(localActor), [])
})

test('北京时间零点 / 官方 DSH 在实际出站复核处拒绝，合成模型收到零次请求', options, async t => {
  const advance = businessClock(t, beforeMidnight)
  const { apiEndpoint, keyFile, requests } = await local(t, 'ok')
  const { answer } = runtimeFor({
    SISPACE_MESSAGES_URL: apiEndpoint, SISPACE_MODEL_KEY_FILE: keyFile, SISPACE_MODEL: 'internal/text',
  })
  let invocations = 0
  let checks = 0
  const { post, db, question } = await site(t, async (input, control) => {
    invocations++
    return answer(input, {
      ...control!,
      async beforeSend() {
        if (++checks === 2) advance(afterMidnight)
        await control!.beforeSend!()
      },
    })
  })
  const response = await post()
  assert.equal(response.status, 409)
  assert.equal((await response.json()).error.code, 'CONTEXT_CHANGED')
  assert.deepEqual(await db.conversations(localActor), [])
  const lookup = await post(question, {}, undefined, '/api/turns')
  assert.equal(lookup.status, 409)
  assert.equal((await lookup.json()).error.code, 'REQUEST_FAILED')
  assert.deepEqual([invocations, checks, requests.length], [1, 2, 0])
})

test('内建 Messages 明确原日，跨零点后撤回已显示首段引用的原文', options, async t => {
  const advance = businessClock(t, beforeMidnight)
  const { post, question, db, employee, versions, resume, requests } = await integrated(t, 'dated')
  const input = { ...question, text: withChoice(question.text, '日期', '2040-05-01') }
  const deltas: string[] = []
  let revoked: Promise<unknown> | undefined
  const end = await readTurn(await post(input), input, t.signal, text => {
    deltas.push(text)
    if (deltas.length === 1) {
      advance(afterMidnight)
      revoked = db.revokeKnowledge(localActor, employee.id, versions[0]).finally(resume)
    }
  })
  assert.ok(revoked)
  await revoked
  assert.ok('error' in end)
  assert.equal(end.error.code, 'CONTEXT_CHANGED')
  assert.equal(end.error.dateChange, undefined)
  assert.deepEqual(deltas, ['按最新制度，'])
  assert.deepEqual(await db.conversations(localActor), [])
  assert.match(JSON.stringify(requests[0].body), /合成假期 8 天/)
  assert.doesNotMatch(JSON.stringify(requests[0].body), /合成假期 10 天/)
  const lookup = await post(input, {}, undefined, '/api/turns')
  assert.equal(lookup.status, 409)
  assert.equal((await lookup.json()).error.code, 'REQUEST_FAILED')
  assert.equal(requests.length, 1)
  const fresh = await post({ ...input, requestId: 'new' })
  assert.equal(fresh.status, 409)
  assert.equal((await fresh.json()).error.code, 'KNOWLEDGE_AMBIGUOUS')
  assert.equal(requests.length, 1)
})

test('内建 Messages 前端停止后释放模型连接，同键查重不会重新发问', options, async t => {
  businessClock(t)
  const { post, question, db, closed, requests } = await integrated(t)
  const stop = new AbortController()
  const response = await post(question, {}, stop.signal)
  await assert.rejects(readTurn(response, question, stop.signal, () => stop.abort()))
  await closed
  for (let i = 0; i < 30; i++) {
    const retry = await post()
    assert.equal(retry.status, 409)
    const code = (await retry.json()).error.code
    if (code === 'REQUEST_FAILED') {
      assert.equal(requests.length, 1)
      assert.deepEqual(await db.conversations(localActor), [])
      return
    }
    assert.equal(code, 'IN_PROGRESS')
    await wait(10)
  }
  assert.fail('请求未释放')
})

test('React 工作台到官方 DSH 的回环联调，首段可见后才允许模型发完，其间不能导出', options, async t => {
  businessClock(t)
  const { db, origin, resume, requests } = await integrated(t)
  const { JSDOM } = await import('jsdom')
  const { createElement } = await import('react')
  const dom = new JSDOM('<!doctype html><html lang="zh-CN"><body></body></html>', {
    url: origin, pretendToBeVisual: true,
  })
  const win = dom.window
  Object.assign(globalThis, { window: win, document: win.document, HTMLElement: win.HTMLElement })
  const { render, fireEvent, cleanup } = await import('@testing-library/react')
  const { Application } = await import('../web/session.tsx')
  t.after(() => { cleanup(); win.close() })
  // Only emulate browser resolution of relative URLs, Origin and cookies.
  // Both the application and the upstream receive real loopback HTTP requests.
  const transport = globalThis.fetch
  let cookie = ''
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
    if (typeof input !== 'string' || !input.startsWith('/api/')) return transport(input, init)
    const headers = new Headers(init.headers)
    if (cookie) headers.set('cookie', cookie)
    if (init.method === 'POST') headers.set('origin', origin)
    const response = await transport(origin + input, { ...init, headers })
    const binding = response.headers.get('set-cookie')
    if (binding) cookie = binding.split(';')[0]
    return response
  })
  const ui = render(createElement(Application))
  const timeout = { timeout: 6000 }
  const field = await ui.findByLabelText('输入消息', {}, timeout)
  fireEvent.change(field, { target: { value: '假期制度有几天？' } })
  fireEvent.click(ui.getByRole('button', { name: '发送' }))
  await ui.findByText('按最新制度，', {}, timeout)
  ui.getByRole('button', { name: '停止生成' })
  assert.equal(ui.queryByRole('button', { name: '下载草稿' }), null)
  assert.doesNotMatch(ui.container.textContent ?? '', /隐藏推理|SECRET/)
  assert.deepEqual(await db.conversations(localActor), [])
  resume()
  await ui.findByRole('button', { name: '下载草稿' }, timeout)
  assert.equal((await db.conversations(localActor)).length, 1)
  assert.match(ui.container.textContent ?? '', /当前为 8 天/)
  assert.equal(requests.length, 1)
})

for (const phase of [1, 2]) {
  test('实际模型请求前撤回来源，阻止发送 / ' + (phase === 1 ? '握手后' : '出站前'), options, async t => {
    businessClock(t)
    const { apiEndpoint, keyFile, requests } = await local(t, 'ok')
    const { answer } = runtimeFor({ SISPACE_MESSAGES_URL: apiEndpoint, SISPACE_MODEL_KEY_FILE: keyFile, SISPACE_MODEL: 'internal/text' })
    let checks = 0
    const { post, db, employee, source } = await site(t, async (input, control) =>
      answer(input, {
        tenantId: control!.tenantId, signal: control!.signal, onText: control!.onText,
        async beforeSend() {
          assert.ok(source)
          if (++checks === phase) await db.revokeKnowledge(localActor, employee.id, source.id)
          await control!.beforeSend!()
        },
      }))
    const result = await post()
    assert.equal(result.status, 409)
    assert.equal((await result.json()).error.code, 'CONTEXT_CHANGED')
    assert.equal(checks, phase)
    assert.equal(requests.length, 0)
    assert.deepEqual(await db.conversations(localActor), [])
  })
}

test('模型连通性命令使用固定的合成请求，不显示响应、密钥和端点', options, async t => {
  const { promisify } = await import('node:util')
  const { execFile } = await import('node:child_process')
  const run = promisify(execFile)
  const { apiEndpoint, keyFile, requests } = await local(t, 'ok')
  await assert.rejects(run(process.execPath, ['scripts/model-probe.ts'], { env: {} }), { code: 2 })
  assert.equal(requests.length, 0)
  const result = await run(process.execPath, ['--import', './tests/fixtures/api-network.mjs', 'scripts/model-probe.ts'], {
    env: { SISPACE_MESSAGES_URL: apiEndpoint, SISPACE_MODEL_KEY_FILE: keyFile, SISPACE_MODEL: 'team/synthetic' },
  })
  const report = JSON.parse(result.stdout)
  assert.ok(report.connected && report.streaming && report.chunks > 0)
  assert.ok(report.firstTextMs >= 0 && report.totalMs >= report.firstTextMs)
  assert.equal(requests.length, 1)
  assert.doesNotMatch(result.stdout + result.stderr, /最新制度|127\.0\.0\.1|team\/synthetic|连接正常/)
})

import {PgWorkspace as DraftWorkspace} from '../postgres/index.ts'

async function privateChat(t:TestContext,answer:Answer,grant:()=>string) {
  const db=new DraftWorkspace(freshUrl(),answer,grant)
  t.after(()=>db.close())
  const {id:employeeId}=await db.createEmployee(localActor,{name:'合成顾问',instructions:'只给本人拟稿'})
  const app=createApp(db,'dsh')
  app.listen(0,'127.0.0.1')
  await once(app,'listening')
  t.after(()=>{app.closeAllConnections();app.close()})
  const address=app.address()
  assert.ok(address && typeof address!=='string')
  const origin='http://127.0.0.1:'+address.port
  const session=await fetch(origin+'/api/session')
  const {csrf}=await session.json()
  const headers={origin,cookie:session.headers.get('set-cookie')!.split(';')[0],
    'content-type':'application/json','x-csrf-token':csrf}
  const post=(data:object,suffix='')=>fetch(origin+'/api/turns'+suffix,{method:'POST',headers,body:JSON.stringify(data)})
  const first=await (await post({employeeId,requestId:'one',text:'本人原话：员工拒签。'})).json()
  const question={employeeId,conversationId:first.id,requestId:'two',text:'拟稿',
    draft:{v:1 as const,action:'create' as const,sources:[first.messages[0].selectable]}}
  return {post,question,db}
}

test('T3C / 首段后拟稿授权换代，流终帧拒绝，原键核对不再次生成',async t=>{
  let grant='a',calls=0
  const {post,question,db}=await privateChat(t,async (input,control)=>{
    if (input.text==='拟稿') {
      calls++
      await control!.beforeSend!()
      await control!.onText!('临时片段')
      grant='b'
      await control!.onText!('禁止展示')
    }
    return {text:'普通回答'}
  },()=>grant)
  for (const draft of [null,{...question.draft,v:2},{...question.draft,actor:'other'},
    {...question.draft,sources:[{...question.draft.sources[0],text:'伪造'}]}]) {
    assert.equal((await post({...question,draft})).status,400)
  }
  const response=await post(question,'/stream')
  const deltas:string[]=[]
  const result=await readTurn(response,question,new AbortController().signal,s=>deltas.push(s))
  assert.ok('error' in result && result.error.code==='DRAFT_CHANGED')
  assert.deepEqual(deltas,['临时片段'])
  assert.equal((await db.history(localActor,question.conversationId)).messages.length,2)
  assert.deepEqual(await (await post(question,'/receipt')).json(),{state:'failed'})
  assert.equal((await post(question)).status,409)
  assert.equal(calls,1)
})

test('T3C / 官方 DSH 合成端点只收到本人选材，流与原键核对回读同版',options,async t=>{
  const model=await local(t,'ok')
  const {answer}=runtimeFor({SISPACE_MESSAGES_URL:model.apiEndpoint,SISPACE_MODEL_KEY_FILE:model.keyFile,
    SISPACE_MODEL:'org/assistant-v2',SISPACE_MODEL_TIMEOUT_MS:'10000'})
  const {post,question}=await privateChat(t,answer,()=>'generation')
  const result=await readTurn(await post(question,'/stream'),question,new AbortController().signal,()=>{})
  assert.ok('thread' in result)
  assert.deepEqual(result.thread.messages.at(-1)?.draft?.sources,question.draft.sources)
  assert.deepEqual(await (await post(question,'/receipt')).json(),{state:'completed',thread:result.thread})
  assert.deepEqual(await (await post(question)).json(),result.thread)
  assert.equal(model.requests.length,2)
  const sent=JSON.stringify(model.requests[1].body)
  assert.match(sent,/本人第1轮原话.*员工拒签/u)
  assert.doesNotMatch(sent,/按最新制度|draft_scope|revision/u)
})
