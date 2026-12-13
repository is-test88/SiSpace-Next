import assert from 'node:assert/strict'
import test from 'node:test'
import { chatBody, chatEvents } from '../gateway/chat.ts'
import { createAnswer } from '../runtime/index.ts'

const model = 'test/assistant'
const usage = { prompt_tokens: 83, completion_tokens: 9, total_tokens: 92 }
const data = (body: unknown) => 'data: ' + JSON.stringify(body) + '\n\n'
const choice = (delta: unknown, finish_reason: unknown = null) => ({ index: 0, delta, finish_reason })
const frame = (delta: unknown, why: unknown = null) => data({ choices: [choice(delta, why)] })
const first = frame({ content: '第一段' })
const stop = frame({}, 'stop')
const done = 'data: [DONE]\n\n'
const invalid = { message: 'Invalid Chat Completions stream' }
const encoder = new TextEncoder()

function stream(input: string, split = false) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const bytes = encoder.encode(input)
      if (split) for (const b of bytes) controller.enqueue(Uint8Array.of(b))
      else controller.enqueue(bytes)
      controller.close()
    },
  })
}

async function collect(source: ReadableStream<Uint8Array>) {
  const events = []
  for await (const chunk of chatEvents(source, model)) {
    const [kind, row, blank, end] = new TextDecoder().decode(chunk).split('\n')
    const record = JSON.parse(row.slice(6))
    assert.equal(kind, 'event: ' + record.type)
    assert.equal(blank, '')
    assert.equal(end, '')
    events.push(record)
  }
  return events
}

test('Chat Completions 重建单次文本请求，不启用工具或多候选', () => {
  assert.deepEqual(JSON.parse(chatBody(model, '仅引用', '问句')), {
    model, stream: true, max_tokens: 2048,
    messages: [{ role: 'system', content: '仅引用' }, { role: 'user', content: '问句' }],
  })
  const modern = JSON.parse(chatBody(model, '仅引用', '问句', 'max_completion_tokens'))
  assert.equal(modern.max_completion_tokens, 2048)
  assert.ok(!('max_tokens' in modern))
  assert.throws(() => chatBody(model, '仅引用', '问句', 'tools' as never))
})

test('Chat Completions 逐字节解码 UTF-8 与混合行尾，合并多行 SSE，隔离推理与内部标识', async () => {
  const text = '\uFEFF: keep-alive\r\n\r\n' +
    'id: remote-secret\revent: message\rdata: {"object":"chat.completion.chunk",\r' +
    'data: "id":"secret-id","choices":[{"index":0,"delta":{"role":"assistant","content":""}}]}\r\r' +
    frame({ reasoning_content: 'secret-thinking', content: null }) +
    frame({ content: '测试🌿', reasoning: 'secret-reasoning' }).replaceAll('\n', '\r\n') +
    frame({ content: ' [1]' }) + stop + data({ choices: [], usage }) + done
  const output = await collect(stream(text, true))
  assert.deepEqual(output.map(e => e.type), [
    'message_start', 'content_block_start', 'content_block_delta', 'content_block_delta',
    'content_block_stop', 'message_delta', 'message_stop',
  ])
  assert.equal(output[0].message.model, model)
  assert.equal(output[2].delta.text + output[3].delta.text, '测试🌿 [1]')
  assert.deepEqual(output[5].usage, { input_tokens: 83, output_tokens: 9 })
  assert.equal(output[5].delta.stop_reason, 'end_turn')
  assert.doesNotMatch(JSON.stringify(output), /secret|reasoning/)
})

test('Chat Completions 支持 stop 与正文及 usage 同帧，收到 DONE 就释放未结束的连接', { timeout: 2000 }, async () => {
  let cancelled = false
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(data({ choices: [choice({ content: '完成' }, 'stop')], usage }) + done))
    },
    cancel() { cancelled = true },
  })
  const events = chatEvents(source, model)
  for (let i = 0; i < 3; i++) assert.equal((await events.next()).done, false)
  const lastBlock = await events.next()
  assert.match(new TextDecoder().decode(lastBlock.value), /^event: content_block_stop/)
  assert.equal(cancelled, true)
  assert.equal(source.locked, false)
  const lastDelta = new TextDecoder().decode((await events.next()).value)
  assert.deepEqual(JSON.parse(lastDelta.split('\n')[1].slice(6)).usage, { input_tokens: 83, output_tokens: 9 })
  assert.match(new TextDecoder().decode((await events.next()).value), /^event: message_stop/)
  assert.equal((await events.next()).done, true)
})

test('Chat Completions 不把断流、工具、多候选、拒绝、内容过滤或异常回包判为成功', async () => {
  const item = choice({ content: 'secret' })
  for (const input of [
    '', first, first + stop, first + done, first + stop + done.trimEnd() + '\n',
    first + stop + stop + done, first + stop + first + done, stop + done,
    frame({ content: '  ' }) + stop + done, frame({ reasoning_content: 'secret' }) + stop + done,
    ...['tool_calls', 'length', 'content_filter', 'function_call', 'insufficient_system_resource']
      .map(reason => first + frame({}, reason) + done),
    ...[{ tool_calls: [] }, { function_call: {} }, { refusal: 'secret' }, { content: 1 }, { content: ['secret'] },
      { content: '\uD800' }, { content: 'a\0' }, { role: 'user' }, { audio: {} }, { type: 'tool_use' }]
      .map(delta => first + frame(delta) + stop + done),
    ...[{ choices: [item, item] }, { choices: [{ ...item, index: 1 }] }, { choices: [item], error: 'secret' },
      { choices: [item], object: 'chat.completion' }, { choices: [] }, { choices: [null] },
      { choices: [choice(null, 'stop')] }].map(object => first + data(object) + stop + done),
    data({ id: 'a', choices: [item] }) + data({ id: 'b', choices: [item] }) + stop + done,
    first + 'event: error\ndata: secret\n\n' + stop + done, first + 'data: invalid-secret\n\n' + stop + done,
    first + stop + data({ choices: [], usage: { ...usage, completion_tokens: -1 } }) + done,
    first + stop + data({ choices: [], usage }) + data({ choices: [], usage }) + done,
  ]) {
    const delivered: string[] = []
    await assert.rejects(async () => {
      for await (const event of chatEvents(stream(input), model)) delivered.push(new TextDecoder().decode(event))
    }, invalid)
    assert.doesNotMatch(delivered.join(''), /message_stop|stop_reason/)
  }
})

test('Chat Completions 限制单行、事件、总字节、行数与正文，屏蔽 UTF-8 和上游异常信息', async () => {
  for (const prefix of [
    ':' + 'a'.repeat(128 * 1024) + '\n\n',
    (':' + 'a'.repeat(70 * 1024) + '\n').repeat(4) + '\n',
    (':' + 'a'.repeat(64 * 1024) + '\n\n').repeat(32),
    '\n'.repeat(32768), frame({ content: '字'.repeat(12001) }),
  ]) await assert.rejects(collect(stream(prefix + first + stop + done)), invalid)
  await assert.rejects(collect(new ReadableStream({
    start(c) { c.enqueue(Uint8Array.of(0xff, 10)); c.close() },
  })), invalid)
  await assert.rejects(collect(new ReadableStream({
    start(c) { c.error(Error('private diagnostic')) },
  })), invalid)
})

test('Chat Completions 下游提前停止时，取消上游读取并释放锁', async () => {
  let cancelled = false
  const source = new ReadableStream<Uint8Array>({
    start(c) { c.enqueue(encoder.encode(first)) },
    cancel() { cancelled = true },
  })
  const events = chatEvents(source, model)
  assert.equal((await events.next()).done, false)
  await events.return(undefined)
  assert.equal(cancelled, true)
  assert.equal(source.locked, false)
})

test('Chat Completions 经官方 DSH 处理，正文先抵达且必须等 stop 和 DONE 才完成', {
  skip: process.env.SISPACE_DSH_TEST !== '1', timeout: 12_000,
}, async () => {
  const source = new TransformStream<Uint8Array>()
  const sender = source.writable.getWriter()
  const answer = createAnswer({
    model, executable: process.execPath, timeoutMs: 8500,
    transport: async (request, response) => {
      for await (const _chunk of request) { /* consume the one SDK request */ }
      for await (const bytes of chatEvents(source.readable, model)) response.write(bytes)
      response.end()
    },
  })
  const visible: string[] = []
  const result = answer({
    employee: { id: 'test', name: '合成', instructions: '仅文本' }, history: [], sources: [], text: '按要求回答',
  }, {
    signal: new AbortController().signal,
    onText: async text => {
      visible.push(text)
      if (visible.length === 1) {
        await sender.write(encoder.encode(frame({ content: ' [1]' }) + stop + data({ choices: [], usage }) + done))
      }
    },
  })
  await Promise.all([
    sender.write(encoder.encode(frame({ reasoning_content: 'secret' }) + first)),
    result,
  ])
  assert.deepEqual(visible, ['第一段', ' [1]'])
  assert.deepEqual(await result, { text: '第一段 [1]' })
})

import {matches} from '../web/stream.ts'
import type {Question, Thread} from '../contracts.ts'

test('本人拟稿回执必须匹配末轮、稿号、版本和授权引用，不能接受普通回复', () => {
  const id = '1'.repeat(36), next = '2'.repeat(36)
  const ref = {turn:id+'-u',revision:'a'.repeat(64)}
  const q: Question = {employeeId:'e',conversationId:'c',requestId:'r',text:'写稿',
    draft:{v:1,action:'create',sources:[ref]}}
  const base = {text:q.text,createdAt:'',sources:[]}
  const version = {draft:next,revision:next,sources:[ref]}
  const thread: Thread = {employeeId:'e',id:'c',title:'原话',updatedAt:'',messages:[
    {...base,role:'user',id:ref.turn,selectable:ref}, {...base,role:'assistant',id:id+'-a'},
    {...base,role:'user',id:next+'-u'}, {...base,role:'assistant',id:next+'-a',draft:version},
  ]}
  assert.ok(matches(thread,q))
  for (const patch of [{draft:undefined},{redacted:true},{draft:{...version,draft:id}},
    {draft:{...version,revision:id}},{draft:{...version,sources:[{...ref,revision:'b'.repeat(64)}]}}]) {
    const wrong = structuredClone(thread)
    Object.assign(wrong.messages.at(-1)!,patch)
    assert.equal(matches(wrong,q),false)
  }
  thread.messages[2].text = '其他要求'
  assert.equal(matches(thread,q),false)
})

import {PgWorkspace} from '../postgres/index.ts'
import {localActor} from '../local.ts'
import {freshUrl} from './fresh.ts'

test('T3E 本人更正按完整问答计轮，保留最近同项同单位原轮，改回也不恢复旧稿', async t => {
  let grant = 'a'
  const db = new PgWorkspace(freshUrl(),async () => ({text:'已阅'}),()=>grant)
  t.after(()=>db.close())
  const {id:employeeId} = await db.createEmployee(localActor,{name:'顾问',instructions:'合成'})
  const first = await db.turn(localActor,{employeeId,requestId:'web:first',text:'一组提交 8 份'})
  const base = {employeeId,conversationId:first.id}
  let n = 1
  const ask = (text:string) => db.turn(localActor,{...base,requestId:'web:r'+(++n),text})
  const draft = (thread:Thread):Question => ({...base,requestId:'web:d'+(++n),text:'拟稿',
    draft:{v:1,action:'create',sources:[thread.messages.at(-2)!.selectable!]}})
  await ask('二组提交 9 份')
  const third = await ask('一组提交 4 箱')
  await db.turn(localActor,draft(third))
  const edited = await ask('更正，一组提交 7 份')
  assert.deepEqual(edited.messages[8].correction,{replaces:1})
  assert.equal(edited.messages[0].selectable,undefined)
  const request = draft(edited)
  const saved = await db.turn(localActor,request)
  const same = await ask('更正，一组提交 7 份')
  assert.deepEqual(same.messages[12].correction,{replaces:5})
  assert.deepEqual(await db.reconcile(localActor,request),{state:'completed',thread:saved})
  const back = await ask('更正，一组提交 8 份')
  assert.equal(back.messages[11].redacted,true)
  assert.deepEqual(back.messages[14].correction,{replaces:7})
  assert.equal(back.messages[0].selectable,undefined)
  assert.equal(back.messages[8].correction,undefined)
  await assert.rejects(db.turn(localActor,draft(first)),{code:'DRAFT_CHANGED'})
  // 第 6 轮旧稿已隐藏，不能越过它指回第 2 轮。
  for (const text of ['更正，二组提交 6 份','更正，可能是 3 份','更正，三组提交 1 份']) {
    assert.deepEqual((await ask(text)).messages.at(-2)?.correction,{manual:true})
  }
  grant = ''
  assert.ok((await db.history(localActor,first.id)).messages.every(m=>!m.correction && !m.selectable))
  grant = 'b'
  assert.deepEqual((await ask('更正，一组提交 6 份')).messages.at(-2)?.correction,{manual:true})
  await assert.rejects(db.history({...localActor,userId:'other'},first.id))
  await assert.rejects(db.history({...localActor,tenantId:'other'},first.id))
})

import {PgWorkspace as Publisher} from './publication-fixture.ts'

test('T3E 条件不同或中途切换后不再指向原轮，同范围连续更正仍可核对',async t=>{
  const url=freshUrl()
  const answer=async()=>({text:'合成'})
  const db=new PgWorkspace(url,answer,()=>'a'), publisher=new Publisher(url,answer)
  t.after(async()=>{await Promise.all([db.close(),publisher.close()])})
  const {id:employeeId}=await db.createEmployee(localActor,{name:'顾问',instructions:'合成'})
  for (const scope of ['北区','南区']) {
    const quote=scope+'客户转出由服务中心办理。'
    const doc=await publisher.addKnowledge(localActor,employeeId,{title:scope+'办法',content:quote})
    await publisher.publishGraph(localActor,employeeId,doc.id,{version:1,confirmed:true,facts:[
      {part:1,subject:'客户转出',relation:'handledBy',object:'服务中心',aliases:[],scope,quote}]})
  }
  let n=0
  const ask=(text:string,conversationId?:string)=>db.turn(localActor,{employeeId,conversationId,text,requestId:'web:area'+(++n)})
  const first=await ask('【范围：北区】客户转出 9 户')
  const south=await ask('【范围：南区】更正，客户转出 7 户',first.id)
  assert.deepEqual(south.messages[2].correction,{manual:true})
  const same=await ask('【范围：南区】更正，客户转出 6 户',first.id)
  assert.deepEqual(same.messages[4].correction,{replaces:2})
  const other=await ask('【范围：北区】客户转出 9 户')
  await ask('【范围：南区】客户转出由谁办理？',other.id)
  const back=await ask('【范围：北区】更正，客户转出 7 户',other.id)
  assert.deepEqual(back.messages[4].correction,{manual:true})
  const dated=await ask('【日期：2026-01-01】【范围：北区】客户转出 9 户')
  const later=await ask('【日期：2026-01-02】【范围：北区】更正，客户转出 7 户',dated.id)
  assert.deepEqual(later.messages[2].correction,{manual:true})
  for (const region of ['北京','上海']) {
    const quote=region+'客户转入由服务中心办理。'
    const doc=await publisher.addKnowledge(localActor,employeeId,{title:region+'转入',content:quote})
    await publisher.publishGraph(localActor,employeeId,doc.id,{version:1,confirmed:true,facts:[
      {part:1,subject:'客户转入',relation:'handledBy',object:'服务中心',aliases:[],policy:{region},quote}]})
  }
  const beijing=await ask('【地区：北京】客户转入 9 户')
  const shanghai=await ask('【地区：上海】更正，客户转入 7 户',beijing.id)
  assert.deepEqual(shanghai.messages[2].correction,{manual:true})
})
