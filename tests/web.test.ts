import assert from 'node:assert/strict'
import {after, test, type TestContext} from 'node:test'
import {setImmediate as settle} from 'node:timers/promises'
import {JSDOM} from 'jsdom'
import {createElement} from 'react'
import type {Session} from '../web/api.ts'
import {inspectKnowledge} from '../knowledge/quality.ts'
import type {Fact} from '../knowledge/ontology.ts'

// Mount the production React tree. jsdom has no top-layer implementation, so only
// the native dialog open/close methods are supplied here, not focus or layout.
const dom = new JSDOM('<!doctype html><html lang="zh-CN"><body></body></html>', {
  url: 'http://localhost/', pretendToBeVisual: true,
})
const win = dom.window
Object.assign(globalThis, {window: win, document: win.document, HTMLElement: win.HTMLElement})
if (!win.HTMLDialogElement.prototype.showModal) {
  win.HTMLDialogElement.prototype.showModal = function () { this.open = true }
  win.HTMLDialogElement.prototype.close = function () { this.open = false }
}
const {act, cleanup, fireEvent, render, waitFor, within} = await import('@testing-library/react')
const {Application} = await import('../web/session.tsx')
after(() => dom.window.close())

const local: Session = {name: '测试用户', mode: 'offline', csrf: 'sample-token'}
const team: Session = {...local, auth: 'team', organization: 'example', revision: '1'}
const employees = [
  {id: 'er', name: 'ER 顾问', instructions: '协助沟通'},
  {id: 'it', name: 'IT 服务助手', instructions: '协助排查'},
]
const shared = {...employees[0], access: 'member', accessVersion: 'a'.repeat(64), instructions: '仅所有者可见'}
const regranted = {...shared, accessVersion: 'b'.repeat(64)}
const roster = [shared, employees[1]]
const source = {id: 's', title: '沟通要点', content: '记录双方意见'}
const prompt = '员工不认可绩效目标，怎么沟通？'
const reply = {id: 'a', role: 'assistant', text: '<img src=x onerror=alert(1)>', sources: [source]}
const thread = {id: 'c', employeeId: 'er', title: prompt, messages: [{id: 'q', role: 'user', text: prompt}, reply]}
const redacted = {...thread, messages: [{...reply, redacted: true, text: '', sources: []}]}

function denied(code: string, status = 401) {
  return Response.json({error: {code, message: '请求未获准'}}, {status})
}
async function flush() {
  await act(async () => { await settle() })
}
function change(node: Element, value: string) {
  fireEvent.change(node, {target: {value}})
}

type RequestLog = {path: string; method: string; csrf: string | null; data?: unknown}

async function mount(t: TestContext, ...initial: unknown[]) {
  const responses = initial.length ? initial : [local, employees, []]
  const calls: RequestLog[] = []
  const signals: AbortSignal[] = []
  const unexpected: string[] = []
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    signals.push(init.signal!)
    calls.push({path, method: init.method!, csrf: new Headers(init.headers).get('X-CSRF-Token'),
      data: init.body ? JSON.parse(String(init.body)) : undefined})
    if (!responses.length) unexpected.push(path)
    const response = await responses.shift()
    if (response instanceof Error) throw response
    if (path.endsWith('/knowledge/library') && Array.isArray(response)) {
      const grouped=Map.groupBy(response,p=>p.documentId ?? p.id)
      return Response.json({audience:['测试用户'],materials:[...grouped.values()].map(current=>({
        id:current[0].id,generation:current[0].edition ?? 1,revision:1,active:current[0].edition ?? 1,
        draft:null,current,versions:[],restricted:false,
      }))})
    }
    return response instanceof Response ? response : Response.json(response)
  })
  const ui = render(createElement(Application))
  t.after(() => {
    cleanup()
    win.history.replaceState(null, '', '/')
    assert.deepEqual(unexpected, [], '出现未预期的网络请求')
  })
  const click = (name: string) => fireEvent.click(ui.getByRole('button', {name}))
  const input = () => ui.getByLabelText('输入消息') as HTMLTextAreaElement
  const enter = (options = {}) => fireEvent.keyDown(input(), {key: 'Enter', ...options})
  const poll = async () => {
    fireEvent(window, new window.Event('focus'))
    await flush()
  }
  await flush()
  return {ui, click, calls, signals, responses, enter, input, poll}
}

test('团队页面加载时退出，迟到的模块不能读取旧账号数据', async t => {
  const {ui, click, calls, responses} = await mount(t, team, roster, [])
  click('管理工作台')
  click('定时任务')
  ui.getByText('正在加载定时任务…')
  responses.push({ok: true})
  click('退出登录')
  await import('../web/schedules.tsx')
  await flush()
  ui.getByRole('heading', {name: '登录团队工作台'})
  assert.equal(calls.length, 4)
  assert.equal(calls.at(-1)?.path, '/api/logout')
})

test('团队选页才读取对应工作区，加载中返回对话不挂载迟到页面，切换保留未发稿', async t => {
  const {ui, click, calls, responses, input} = await mount(t, team, roster, [])
  change(input(), '保留这份草稿')
  click('管理工作台')
  click('流程与办理')
  ui.getByText('正在加载流程与办理…')
  click('返回对话')
  assert.equal(input().value, '保留这份草稿')
  await import('../web/workflows.tsx')
  await flush()
  assert.equal(calls.length, 3)
  click('管理工作台')
  responses.push(
    {admin: false, userId: 'me', reviewers: [], people: [], cases: [], changes: [], programs: []},
    {listings: [], requests: [], runs: []},
    {now: Date.now(), tasks: []},
  )
  for (const [button, heading, path] of [
    ['流程与办理', '流程与办理', '/api/workflows'],
    ['员工广场与协作', '广场与协作', '/api/collaboration'],
    ['定时任务', '定时任务', '/api/schedules'],
  ]) {
    click(button)
    await ui.findByRole('heading', {level: 1, name: heading})
    await waitFor(() => assert.equal(calls.at(-1)?.path, path))
  }
  assert.equal(calls.length, 6)
  click('返回对话')
  assert.equal(input().value, '保留这份草稿')
})

test('分包失败局限在当前入口，重进不再请求，离开后迟到的模块不挂载', async t => {
  const {teamPage} = await import('../web/admin.tsx')
  let loads = 0, mounts = 0
  const pending = Promise.withResolvers<() => null>()
  const Slow = teamPage('慢页面', () => pending.promise)
  const Failed = teamPage('失败页面', async () => { loads++; throw Error('internal') })
  const ui = render(createElement(Slow))
  t.after(cleanup)
  ui.getByText('正在加载慢页面…')
  ui.rerender(createElement(Failed))
  const alert = await ui.findByRole('alert')
  assert.match(alert.textContent!, /返回对话.*清空未发送的草稿.*复制.*手动刷新/)
  assert.doesNotMatch(alert.textContent!, /internal/)
  assert.equal(ui.queryByRole('button'), null)
  await act(async () => { pending.resolve(() => { mounts++; return null }) })
  assert.equal(mounts, 0)
  ui.rerender(createElement('h1', null, '其他页面'))
  ui.getByText('其他页面')
  ui.rerender(createElement(Failed))
  ui.getByRole('alert')
  assert.equal(loads, 1)
})

test('中文输入、快捷填入和换行均不提交，切换员工后，原请求返回原会话且按文本显示', async t => {
  const {ui, click, calls, responses, enter, input} = await mount(t)
  const pending = Promise.withResolvers<typeof thread>()
  responses.push(pending.promise)
  click('绩效沟通')
  assert.equal(input().value, prompt)
  enter({isComposing: true})
  enter({keyCode: 229})
  enter({shiftKey: true})
  assert.equal(calls.length, 3)
  enter()
  assert.equal(calls.at(-1)?.csrf, local.csrf)
  assert.equal(calls.at(-1)?.path, '/api/turns')
  change(ui.getByLabelText('切换数字员工'), 'it')
  pending.resolve(thread)
  await flush()
  assert.match(ui.getByRole('heading', {level: 1}).textContent!, /IT 服务助手/)
  assert.equal(ui.queryByText(reply.text), null)
  click(prompt)
  ui.getByText(source.content)
  ui.getByText(reply.text)
  assert.equal(ui.container.querySelector('.reply img'), null)
  change(ui.getByLabelText('搜索会话'), '不存在')
  ui.getByText('未找到匹配的会话')
  change(ui.getByLabelText('搜索会话'), '绩效')
  ui.getByRole('button', {name: prompt})
})

test('网络未确认时只核对原键，确认失败后明确发送才更换键', async t => {
  const {ui, click, responses, calls, enter} = await mount(t)
  responses.push(new Error('网络中断'), {state:'failed'}, thread)
  click('绩效沟通')
  enter()
  await flush()
  assert.equal(calls.length, 4)
  const first = calls.at(-1)!
  ui.getByText(/连接中断，回答结果未确认/)
  assert.equal(first.path, '/api/turns')
  const requestId = (first.data as {requestId: string}).requestId
  assert.ok(requestId)
  assert.equal(ui.queryByRole('button', {name: '编辑问题'}), null)
  click('核对结果')
  await flush()
  assert.deepEqual(calls.at(-1), {...first,path:'/api/turns/receipt'})
  click('编辑问题')
  enter()
  await flush()
  assert.notEqual((calls.at(-1)!.data as {requestId: string}).requestId, requestId)
  ui.getByText(reply.text)
  assert.equal(ui.getAllByRole('button', {name: prompt}).length, 1)
})

test('普通成功体无效时保留原键和核对入口，拒绝空会话与串员工',async t => {
  const {ui,click,calls,responses,enter} = await mount(t)
  responses.push({}, {state:'completed',thread:{...thread,messages:[]}},
    {state:'completed',thread:{...thread,employeeId:'it'}}, {state:'completed',thread})
  click('绩效沟通')
  enter()
  await flush()
  for (let i=0;i<3;i++) {
    assert.equal(ui.queryByText(reply.text),null)
    click('核对结果')
    await flush()
    assert.deepEqual(calls.at(-1),{...calls[3],path:'/api/turns/receipt'})
  }
  ui.getByText(reply.text)
  assert.equal(calls.length,7)
})

const firstQuestion = '报销补签需要哪些材料？'
const nextQuestion = '下个月培训如何预约？'
const excerpt = '附件摘录：培训可以提前两周预约。'
const nextDraft = nextQuestion + '\n\n' + excerpt

for (const {action, error, edited} of [
  {action: '编辑问题', error: () => denied('ANSWER_FAILED', 502), edited: firstQuestion},
  {action: '补充问题', error: () => Response.json({error: {code: 'KNOWLEDGE_AMBIGUOUS',
    message: '请补充适用条件。', choice: {field: '地区', values: ['北京']}}}, {status: 409}), edited: firstQuestion},
  {action: '北京', error: () => Response.json({error: {code: 'KNOWLEDGE_AMBIGUOUS',
    message: '请补充适用条件。', choice: {field: '地区', values: ['北京']}}}, {status: 409}),
    edited: '【地区：北京】' + firstQuestion},
  {action: '北京分公司', error: () => Response.json({error: {code: 'KNOWLEDGE_AMBIGUOUS',
    message: '请选择适用范围。', scopes: ['北京分公司', '上海分公司']}}, {status: 409}),
    edited: '【范围：北京分公司】' + firstQuestion},
]) {
  test(`T1 两份草稿 / ${action}保留同一员工的新问题和附件原文`, async t => {
    const {ui, click, calls, responses, enter, input} = await mount(t)
    responses.push(error(), {sections: [excerpt]})
    change(input(), firstQuestion)
    enter()
    await flush()
    click('新建对话')
    change(input(), nextQuestion)
    click('添加对话资料')
    fireEvent.change(ui.getByLabelText('选择文件'), {target: {files: [new win.File([excerpt], '合成资料.txt')]}})
    await ui.findByRole('region', {name: '第 1 段原文'})
    click('加入草稿')
    assert.equal(input().value, nextDraft)
    click(firstQuestion)
    click(action)
    assert.equal(input().value, edited)
    assert.equal(document.activeElement, input())
    ui.getByText(/发送后开启新对话/)
    assert.equal(ui.getByRole('article', {name: '原问题'}).textContent, firstQuestion)
    change(input(), edited + '\n请列出提交顺序。')
    click('返回新对话草稿')
    assert.equal(input().value, nextDraft)
    assert.equal(ui.getByRole('button', {name: '新对话草稿'}).getAttribute('aria-current'), 'true')
    click(firstQuestion)
    assert.equal(input().value, edited + '\n请列出提交顺序。')
    click('取消编辑')
    assert.equal(input().value, '')
    assert.ok(input().disabled)
    assert.equal(ui.getByRole('article', {name: '我'}).textContent, firstQuestion)
    assert.equal(document.activeElement, ui.getByRole('button', {name: action === '编辑问题' ? action : '补充问题'}))
    click('继续新对话草稿')
    assert.equal(input().value, nextDraft)
    assert.equal(calls.filter(call => call.path === '/api/turns').length, 1)
  })
}

test('T1 已有会话 / 原位改问保留新稿，只有明确发送才用新键进入原会话', async t => {
  const {ui, click, calls, responses, enter, input} = await mount(t, dsh, employees, [thread])
  const first = firstQuestion.padEnd(4000, '甲')
  const revised = '【范围：北京分公司】' + first
  const fit = revised.slice(0, 4000)
  const sent = {...thread, messages: [...thread.messages, {id: 'follow-up', role: 'user', text: fit}, {...reply,id:'second',text:'补充回答'}]}
  responses.push(thread, Response.json({error: {code: 'KNOWLEDGE_AMBIGUOUS', message: '请选范围。',
    scopes: ['北京分公司']}}, {status: 409}), stream({type: 'done', thread: sent}).response)
  click(prompt)
  await flush()
  change(input(), first)
  enter()
  await flush()
  click('新建对话')
  change(input(), nextDraft)
  click(prompt)
  click('北京分公司')
  ui.getByText(/发送到原会话/)
  assert.equal(input().value, revised)
  ui.getByText(/请缩短问题/)
  enter()
  change(input(), '  ')
  enter()
  assert.ok((ui.getByRole('button', {name: '发送'}) as HTMLButtonElement).disabled)
  change(input(), fit)
  for (const options of [{repeat: true}, {isComposing: true}, {keyCode: 229}, {shiftKey: true}]) enter(options)
  const turns = () => calls.filter(call => call.path === '/api/turns/stream')
  assert.equal(turns().length, 1)
  enter()
  enter({repeat: true})
  await flush()
  assert.equal(turns().length, 2)
  const firstRequest = turns()[0].data as {requestId: string}
  const requestId = (turns()[1].data as {requestId: string}).requestId
  assert.notEqual(requestId, firstRequest.requestId)
  assert.deepEqual(turns()[1].data, {employeeId: 'er', conversationId: thread.id, requestId, text: fit})
  ui.getByText(fit)
  ui.getByText('补充回答')
  click('继续新对话草稿')
  assert.equal(input().value, nextDraft)
})

test('T1 团队权限刷新 / 保留仍获权的两份草稿，观察到撤权后再授也不能找回', async t => {
  const {ui, click, calls, responses, enter, input, poll} = await mount(t, team, roster, [])
  responses.push(denied('ANSWER_FAILED', 502))
  change(input(), firstQuestion)
  enter()
  await flush()
  assert.equal((calls.at(-1)?.data as {expectedAccessVersion?: string}).expectedAccessVersion, shared.accessVersion)
  click('新建对话')
  change(input(), nextDraft)
  click(firstQuestion)
  click('编辑问题')
  change(input(), firstQuestion + '请说明顺序。')
  responses.push({revision: '2'}, roster, [])
  await poll()
  assert.equal(input().value, firstQuestion + '请说明顺序。')
  click('返回新对话草稿')
  assert.equal(input().value, nextDraft)
  change(ui.getByLabelText('切换数字员工'), 'it')
  change(input(), 'IT：显示器如何连接？')
  click(firstQuestion)
  assert.equal(input().value, firstQuestion + '请说明顺序。')
  responses.push({revision: '3'}, [employees[1]], [], {revision: '4'}, roster, [])
  await poll()
  assert.equal(input().value, 'IT：显示器如何连接？')
  assert.equal(ui.queryByText(firstQuestion), null)
  await poll()
  change(ui.getByLabelText('切换数字员工'), 'er')
  assert.equal(input().value, '')
  assert.equal(ui.queryByRole('button', {name: firstQuestion}), null)
  assert.equal(calls.filter(call => call.path === '/api/turns').length, 1)
})

test('T1 未刷新时主动发旧编辑稿 / 原标记随稿件发送，404 清除同一授权下的新稿与摘录', async t => {
  const {ui, click, calls, responses, enter, input} = await mount(t, team, roster, [])
  responses.push(denied('ANSWER_FAILED', 502), {sections: [excerpt]}, denied('NOT_FOUND', 404),
    {revision: '2'}, [regranted, employees[1]], [])
  change(input(), firstQuestion)
  enter()
  await flush()
  click('新建对话')
  change(input(), nextQuestion)
  click('添加对话资料')
  fireEvent.change(ui.getByLabelText('选择文件'), {target: {files: [new win.File([excerpt], '合成资料.txt')]}})
  await ui.findByRole('region', {name: '第 1 段原文'})
  click('加入草稿')
  assert.equal(input().value, nextDraft)
  click(firstQuestion)
  click('编辑问题')
  const edited = '核对原问题的材料和提交顺序。'
  change(input(), edited)
  enter()
  await flush()
  const turns = calls.filter(call => call.path === '/api/turns').map(call => call.data as {
    text: string; requestId: string; expectedAccessVersion?: string
  })
  assert.equal(turns.length, 2)
  assert.equal(turns[0].expectedAccessVersion, shared.accessVersion)
  assert.equal(turns[1].expectedAccessVersion, shared.accessVersion)
  assert.equal(turns[1].text, edited)
  assert.notEqual(turns[0].requestId, turns[1].requestId)
  assert.equal(input().value, '')
  assert.equal(ui.queryByRole('button', {name: firstQuestion}), null)
  assert.equal(ui.queryByText(excerpt), null)
  assert.equal(ui.queryByRole('button', {name: '重试'}), null)
  ui.getByText(/已更新可用列表/)
})

for (const latest of [regranted, {...shared, accessVersion: undefined}, {...shared, accessVersion: '无效'}]) {
  test('T1 刷新时成员授权' + (latest === regranted ? '换代' : latest.accessVersion ? '格式无效' : '缺失') +
    ' / 同员工 ID 不恢复旧问题或新稿', async t => {
    const {ui, click, calls, responses, enter, input, poll} = await mount(t, team, roster, [])
    responses.push(denied('ANSWER_FAILED', 502), {revision: '2'}, [latest, employees[1]], [])
    change(input(), firstQuestion)
    enter()
    await flush()
    click('新建对话')
    change(input(), nextDraft)
    click(firstQuestion)
    click('编辑问题')
    change(input(), '编辑后仍待确认')
    await poll()
    assert.equal(ui.queryByRole('button', {name: firstQuestion}), null)
    assert.equal(ui.queryByRole('button', {name: /继续新对话草稿|重试|编辑问题/}), null)
    if (latest === regranted) {
      assert.equal(input().value, '')
      assert.ok(ui.getByText(/失效的草稿已清除/))
      responses.push(thread)
      change(input(), '重新授权后的新问题')
      enter()
      await flush()
      assert.equal((calls.at(-1)?.data as {expectedAccessVersion?: string}).expectedAccessVersion, regranted.accessVersion)
    } else {
      ui.getByText(/暂时无法核对咨询权限/)
      ui.getByRole('button', {name: '刷新咨询权限'})
      assert.equal(ui.queryByLabelText('输入消息'), null)
      assert.equal(ui.queryByLabelText('添加对话资料'), null)
      assert.equal(calls.filter(call => call.path === '/api/turns').length, 1)
    }
  })
}

for (const mode of ['offline','dsh'] as const) {
  test('T1 ' + mode + ' 结果未知 / 原键固定授权，换代后迟到回复和待核稿均不可见', async t => {
    const {ui, click, calls, signals, responses, enter, input, poll} = await mount(t, {...team, mode}, roster, [])
    const late = Promise.withResolvers<Response>()
    responses.push(new Error('网络中断'), late.promise, {revision: '2'}, [regranted, employees[1]], [])
    change(input(), firstQuestion)
    enter()
    await flush()
    click('新建对话')
    change(input(), nextDraft)
    click(firstQuestion)
    click('核对结果')
    assert.deepEqual(calls[4], {...calls[3],path:'/api/turns/receipt'})
    assert.equal((calls[3].data as {expectedAccessVersion?: string}).expectedAccessVersion, shared.accessVersion)
    await poll()
    late.resolve(mode === 'dsh' ? stream(delta('不受权的片段'), streamError('REQUEST_FAILED')).response : Response.json(thread))
    await flush()
    if (mode === 'dsh') assert.ok(signals[4].aborted)
    assert.equal(ui.queryByText('不受权的片段'), null)
    assert.equal(ui.queryByText(reply.text), null)
    assert.equal(ui.queryByRole('button', {name: firstQuestion}), null)
    assert.equal(ui.queryByRole('button', {name: '重试'}), null)
    assert.equal(input().value, '')
    assert.equal(calls.filter(call => call.path.startsWith('/api/turns')).length, 2)
  })
}

test('T1 旧历史与附件预览返回较晚 / 权限换代后都不进入新草稿', async t => {
  const summary = {id: thread.id, title: thread.title, employeeId: thread.employeeId}
  const {ui, click, calls, responses, input, poll} = await mount(t, team, roster, [summary])
  const oldHistory = Promise.withResolvers<typeof thread>()
  const oldPreview = Promise.withResolvers<{sections: string[]}>()
  const readAsDataURL = win.FileReader.prototype.readAsDataURL
  const reads: Array<() => Promise<void>> = []
  const reader = t.mock.method(win.FileReader.prototype, 'readAsDataURL', function (this: FileReader, file: Blob) {
    reads.push(() => new Promise<void>(resolve => {
      this.addEventListener('loadend', () => resolve(), {once: true})
      readAsDataURL.call(this, file)
    }))
  })
  async function finishReads() {
    await act(async () => { await Promise.all(reads.splice(0).map(read => read())) })
  }
  function deliverOldResponses() {
    // The mock deliberately delivers these responses even if the caller has cancelled.
    oldHistory.resolve(thread)
    oldPreview.resolve({sections: [excerpt]})
  }
  const requestStart = calls.length
  const attachmentRequests = () => calls.filter(call => call.path === '/api/attachments')
  try {
    assert.equal(responses.length, 0)
    responses.push(oldHistory.promise, oldPreview.promise)
    click(prompt)
    await waitFor(() => assert.equal(calls.length, requestStart + 1))
    const history = calls[requestStart]
    assert.equal(history.path, '/api/conversations/' + thread.id)
    assert.equal(history.method, 'GET')
    assert.equal(responses.length, 1, '历史 GET 须先取走原历史响应')
    assert.equal(responses[0], oldPreview.promise)

    click('新建对话')
    change(input(), nextQuestion)
    click('添加对话资料')
    fireEvent.change(ui.getByLabelText('选择文件'), {target: {files: [new win.File([excerpt], '合成资料.txt')]}})
    await ui.findByText(/正在读取 合成资料.txt/)
    assert.equal(reader.mock.callCount(), 1)
    assert.equal(reads.length, 1)
    assert.equal(attachmentRequests().length, 0)
    await finishReads()
    await waitFor(() => assert.equal(calls.length, requestStart + 2))
    const attachment = calls[requestStart + 1]
    assert.equal(attachment.path, '/api/attachments')
    assert.equal(attachment.method, 'POST')
    assert.equal((attachment.data as {employeeId: string}).employeeId, shared.id)
    assert.equal(attachmentRequests().length, 1)
    ui.getByText(/正在读取 合成资料.txt/)
    assert.equal(responses.length, 0, '附件 POST 须取走原预览响应，随后才可刷新权限')

    const refreshedRoster = [regranted, employees[1]]
    responses.push({revision: '2'}, refreshedRoster, [])
    await poll()
    assert.deepEqual(calls.slice(requestStart + 2).map(({path, method}) => [path, method]), [
      ['/api/access', 'GET'], ['/api/employees', 'GET'], ['/api/conversations', 'GET'],
    ])
    assert.equal(responses.length, 0, '权限刷新须读取新目录与新会话列表')
    ui.getByText(/失效的草稿已清除/)
    assert.equal(ui.queryByRole('dialog'), null)
    assert.equal(input().value, '')

    deliverOldResponses()
    await flush()
    assert.equal(ui.queryByText(reply.text), null)
    assert.equal(ui.queryByText(excerpt), null)
    assert.equal(ui.queryByRole('button', {name: prompt}), null)
    assert.equal(ui.queryByRole('log'), null)
    assert.equal(input().value, '')
    assert.equal(attachmentRequests().length, 1)
    assert.equal(calls.filter(call => call.path.startsWith('/api/turns')).length, 0)
  } finally {
    ui.unmount()
    deliverOldResponses()
    try {
      await finishReads()
      await flush()
    } finally {
      reader.mock.restore()
    }
  }
})

test('T1 退出后切换组织 / 两份草稿均消失，即使新工作区也有同标识员工', async t => {
  const {ui, click, calls, responses, enter, input} = await mount(t, team, roster, [])
  responses.push(denied('ANSWER_FAILED', 502), {ok: true}, {ok: true},
    {...team, organization: 'other', csrf: 'other-csrf'}, roster, [])
  change(input(), firstQuestion)
  enter()
  await flush()
  click('新建对话')
  change(input(), nextDraft)
  click(firstQuestion)
  click('编辑问题')
  change(input(), firstQuestion + '请说明顺序。')
  click('退出登录')
  await flush()
  assert.equal(ui.queryByLabelText('输入消息'), null)
  change(ui.getByLabelText('组织标识'), 'other')
  change(ui.getByLabelText('账号'), 'lin')
  change(ui.getByLabelText('密码'), '仅测试')
  click('登录')
  await flush()
  assert.equal(input().value, '')
  assert.equal(ui.queryByRole('button', {name: firstQuestion}), null)
  assert.equal(ui.queryByRole('button', {name: '继续新对话草稿'}), null)
  assert.equal(calls.filter(call => call.path === '/api/turns').length, 1)
})

test('T1 停止与迟到首问 / 只能核对原键，稍后回执不会覆盖同员工的新草稿', async t => {
  const {ui, click, calls, responses, enter, input} = await mount(t, dsh, employees, [])
  const late = Promise.withResolvers<Response>()
  const check = Promise.withResolvers<Response>()
  responses.push(late.promise, check.promise)
  change(input(), firstQuestion)
  enter()
  click('停止生成')
  click('新建对话')
  change(input(), nextDraft)
  click(firstQuestion)
  assert.equal(ui.queryByRole('button', {name: '编辑问题'}), null)
  click('核对结果')
  click('继续新对话草稿')
  late.resolve(stream(delta('迟到的片段'), streamError('CANCELLED')).response)
  check.resolve(Response.json({state:'completed',thread:{...thread,messages:[{id:'q',role:'user',text:firstQuestion},reply]}}))
  await flush()
  assert.equal(input().value, nextDraft)
  assert.equal(ui.queryByText('迟到的片段'), null)
  assert.equal(ui.queryByText(reply.text), null)
  assert.equal(calls.filter(call => call.path === '/api/turns/stream').length, 1)
  assert.deepEqual(calls[4], {...calls[3],path:'/api/turns/receipt'})
  click(prompt)
  ui.getByText(reply.text)
})

test('创建和编辑员工，添加知识后从员工知识库发起对话', async t => {
  const {ui, click, calls, responses} = await mount(t)
  const employee = {id: 'hr', name: '流程助手', instructions: '解答流程问题'}
  const edited = {...employee, name: '入职助手'}
  responses.push(employee, edited, [], source, [source])
  click('管理工作台')
  click('创建数字员工')
  assert.equal(ui.queryByRole('combobox', {name: '对话模型'}), null)
  change(ui.getByLabelText('员工名称'), '   ')
  change(ui.getByLabelText('角色指令'), employee.instructions)
  click('创建')
  ui.getByRole('alert')
  assert.equal(calls.length, 3)
  change(ui.getByLabelText('员工名称'), employee.name)
  click('创建')
  await flush()
  assert.deepEqual(calls.at(-1)?.data, {name: employee.name, instructions: employee.instructions})
  click('编辑流程助手')
  change(ui.getByLabelText('员工名称'), edited.name)
  click('保存')
  await flush()
  assert.equal(calls.at(-1)?.method, 'PATCH')
  assert.equal(calls.at(-1)?.path, '/api/employees/hr')
  click('员工知识库')
  await flush()
  click('添加知识')
  change(ui.getByLabelText('知识标题'), source.title)
  change(ui.getByLabelText('知识内容'), source.content)
  click('保存草稿')
  await flush()
  assert.equal(calls.at(-2)?.path, '/api/employees/hr/knowledge')
  assert.deepEqual(calls.at(-2)?.data, {title: source.title, content: source.content,intent:'draft'})
  click('发起对话')
  assert.match(ui.getByRole('heading', {level: 1}).textContent!, /入职助手/)
})

test('确认撤回后重新加载历史，脱敏答复不再显示来源或导出入口', async t => {
  const {ui, click, calls, responses, enter} = await mount(t)
  responses.push(thread, [source], {committed:2,current:null,generation:2}, [], redacted)
  click('绩效沟通')
  enter()
  await flush()
  click('管理工作台')
  click('员工知识库')
  await flush()
  click('撤回')
  assert.equal(calls.at(-1)?.method, 'GET')
  click('确认撤回')
  await flush()
  assert.ok(calls.some(item => item.method === 'DELETE' && item.path === '/api/employees/er/knowledge/s'))
  click('返回对话')
  await flush()
  ui.getByText(/知识已撤回/)
  assert.equal(ui.queryByText(reply.text), null)
  assert.equal(ui.queryByText(source.content), null)
  assert.equal(ui.queryByRole('button', {name: '下载草稿'}), null)
})

test('仅可咨询卡片隐藏指令和配置操作，知识库选择器只包含自有员工', async t => {
  const {ui, click, responses, calls} = await mount(t, team, roster, [])
  click('管理工作台')
  const card = within(ui.getByRole('article', {name: shared.name}))
  card.getByText('仅可咨询')
  assert.equal(card.queryByText(shared.instructions), null)
  assert.equal(card.getAllByRole('button').length, 1)
  card.getByRole('button', {name: '发起对话'})
  responses.push([])
  click('员工知识库')
  await flush()
  assert.deepEqual(ui.getAllByRole('option').map(option => option.textContent), ['IT 服务助手'])
  assert.equal(calls.at(-1)?.path, '/api/employees/it/knowledge/library')
})

test('明确选择同组织成员，再授权或撤回，未知结果先重新读取状态', async t => {
  const {ui, click, calls, responses} = await mount(t, team, roster, [])
  const person = {name: '示例同事', userId: 'u2', shared: false}
  responses.push({people: [person]}, {ok: true}, new Error('网络中断'), {people: [person]})
  click('管理工作台')
  click('授权咨询')
  await flush()
  ui.getByText(/私聊不会共享/)
  ui.getByText(/不会恢复历史/)
  assert.equal(calls.at(-1)?.path, '/api/employees/it/sharing')
  const choose = () => change(ui.getByRole('combobox', {name: '组织成员'}), person.userId)
  choose()
  click('授予咨询权限')
  await flush()
  assert.deepEqual(calls.at(-1)?.data, {userId: person.userId, shared: true})
  ui.getByText('示例同事 · u2 已获咨询权限')
  choose()
  click('撤回咨询权限')
  await flush()
  assert.deepEqual(calls.at(-1)?.data, {userId: person.userId, shared: false})
  click('重新读取授权状态')
  await flush()
  assert.equal(calls.at(-1)?.method, 'GET')
  assert.ok(calls.slice(1).every(item => item.csrf === team.csrf))
})

for (const shared of [false, true]) {
  test('授权咨询拒绝无效成功回执，按原账号核对同名成员 · ' + shared, async t => {
    const {ui, click, calls, responses} = await mount(t, team, roster, [])
    const original = {name: '同名同事', userId: 'u1', shared}
    const other = {...original, userId: 'u2'}
    responses.push({people: [other, original]}, shared ? {ok: false} : {})
    click('管理工作台')
    click('授权咨询')
    await flush()
    change(ui.getByRole('combobox'), original.userId)
    click(shared ? '撤回咨询权限' : '授予咨询权限')
    await flush()
    assert.doesNotMatch(ui.container.textContent, /已获咨询权限|咨询权限已撤回/)
    ui.getByText(/同名同事 · u1.*结果未确认/)
    assert.equal(ui.queryByRole('combobox'), null)
    responses.push({people: shared ? [other] : [other, {...original, shared: true}]})
    click('重新读取授权状态')
    await flush()
    ui.getByText(shared ? /原账号不在名单中/ : /同名同事 · u1 当前已授权/)
    ui.getByText(/结果未确认/)
    assert.equal((ui.getByRole('combobox') as HTMLSelectElement).value, '')
    assert.deepEqual(calls.filter(c => c.path.endsWith('/sharing')).map(c => c.method), ['GET', 'POST', 'GET'])
  })
}

test('授权咨询读写超时后手动核对，迟到回执不能覆盖新状态或重发', async t => {
  const {ui, click, calls, responses} = await mount(t, team, roster, [])
  const person = {name: '示例成员', userId: 'u3', shared: true}
  const read = Promise.withResolvers<unknown>()
  const write = Promise.withResolvers<unknown>()
  responses.push(read.promise, {people: [person]}, write.promise, {people: [person]})
  click('管理工作台')
  t.mock.timers.enable({apis: ['setTimeout']})
  const timeout = async () => {
    await act(async () => { t.mock.timers.tick(10000) })
    const button = ui.getByRole('button', {name: '重新读取授权状态'})
    assert.ok(document.activeElement === button)
    fireEvent.click(button)
    await flush()
    assert.ok(document.activeElement === ui.getByRole('combobox'))
  }
  click('授权咨询')
  await timeout()
  read.resolve({people: []})
  await flush()
  change(ui.getByRole('combobox'), person.userId)
  click('撤回咨询权限')
  await timeout()
  write.resolve({ok: true})
  await flush()
  ui.getByText(/示例成员 · u3 的撤回结果未确认/)
  ui.getByText(/示例成员 · u3 当前已授权/)
  assert.deepEqual(calls.filter(c => c.path.endsWith('/sharing')).map(c => c.method), ['GET', 'GET', 'POST', 'GET'])
})

test('授权咨询名单不完整或账号重复时不可操作，失权清除原对象', async t => {
  const {ui, click, calls, responses} = await mount(t, team, roster, [])
  const person = {name: '示例成员', userId: 'u4', shared: false}
  responses.push({}, {people: [person, {...person, shared: true}]}, {people: [{...person, shared: 'false'}]},
    {people: [person]}, new Error('断线'), {people: null}, denied('FORBIDDEN', 403))
  click('管理工作台')
  click('授权咨询')
  for (let attempt = 0; attempt < 3; attempt++) {
    await flush()
    assert.ok(!ui.queryByRole('combobox'))
    click('重新读取授权状态')
  }
  await flush()
  change(ui.getByRole('combobox'), person.userId)
  click('授予咨询权限')
  await flush()
  ui.getByText(/示例成员 · u4 的授予结果未确认/)
  click('重新读取授权状态')
  await flush()
  ui.getByText(/未能确认成员名单/)
  ui.getByText(/示例成员 · u4 的授予结果未确认/)
  click('重新读取授权状态')
  await flush()
  ui.getByText(/失去管理权限/)
  assert.ok(!ui.container.textContent.includes(person.name))
  assert.ok(!ui.queryByRole('combobox'))
  assert.equal(calls.filter(c => c.method === 'POST' && c.path.endsWith('/sharing')).length, 1)
})

test('授权咨询关闭后再打开，旧名单迟到不回填', async t => {
  const {ui, click, responses} = await mount(t, team, roster, [])
  const late = Promise.withResolvers<unknown>()
  responses.push(late.promise, {people: []})
  click('管理工作台')
  click('授权咨询')
  fireEvent(ui.getByRole('dialog'), new window.Event('cancel'))
  click('授权咨询')
  await flush()
  late.resolve({people: [{name: '旧成员', userId: 'old', shared: false}]})
  await flush()
  ui.getByText('组织内暂无其他成员。')
  assert.ok(!ui.queryByRole('combobox'))
})

const sharingTarget = {name: '同名成员', userId: 'u1', shared: true}
const sharingPeer = {...sharingTarget, userId: 'u2'}

async function startRevoke(t: TestContext, response: unknown) {
  const app = await mount(t, team, roster, [])
  app.responses.push({people: [sharingPeer, sharingTarget]}, response)
  app.click('管理工作台')
  app.click('授权咨询')
  await flush()
  change(app.ui.getByRole('combobox'), sharingTarget.userId)
  app.click('撤回咨询权限')
  await flush()
  return app
}

for (const outcome of ['未知', '在途', '已确认']) {
  test('授权咨询轮询清屏后恢复本次回执，仅读取原账号当前状态 · ' + outcome, async t => {
    const late = Promise.withResolvers<unknown>()
    const confirmed = outcome === '已确认'
    const {ui, responses, calls, click, poll} = await startRevoke(t,
      confirmed ? {ok: true} : outcome === '在途' ? late.promise : {})
    const methods = () => calls.filter(c => c.path.endsWith('/sharing')).map(c => c.method)
    const owners = Promise.withResolvers<typeof roster>()
    responses.push({revision: '2'}, owners.promise, [])
    await poll()
    ui.getByText('正在核对访问权限…')
    assert.ok(!ui.container.textContent.includes(sharingTarget.name))
    owners.resolve(roster)
    await flush()
    assert.deepEqual(methods(), ['GET', 'POST'])
    assert.ok(!ui.queryByRole('combobox'))
    ui.getByText(confirmed ? /同名成员 · u1 的咨询权限已撤回/ : /同名成员 · u1 的撤回结果未确认/)
    responses.push({people: outcome === '未知' ? [sharingPeer] : [sharingPeer, {...sharingTarget, shared: false}]})
    click('重新读取授权状态')
    await flush()
    assert.deepEqual(methods(), ['GET', 'POST', 'GET'])
    if (!confirmed) ui.getByText(outcome === '未知' ? /原账号不在名单中/ : /同名成员 · u1 当前未授权/)
    assert.equal((ui.getByRole('combobox') as HTMLSelectElement).value, '')
    if (outcome === '在途') {
      responses.push({ok: false})
      change(ui.getByRole('combobox'), sharingPeer.userId)
      click('撤回咨询权限')
      await flush()
      late.resolve({ok: true})
      await flush()
      ui.getByText(/同名成员 · u2 的撤回结果未确认/)
      assert.ok(!ui.container.textContent.includes('u1'))
      assert.deepEqual(methods(), ['GET', 'POST', 'GET', 'POST'])
    }
  })
}

test('授权咨询轮询失去管理权再恢复、关闭换员工均不继承原操作', async t => {
  const {ui, responses, click, poll} = await startRevoke(t, {})
  responses.push({revision: '2'}, [shared, {...employees[1], access: 'member'}], [])
  await poll()
  assert.ok(!ui.queryByRole('dialog'))
  responses.push({revision: '3'}, employees, [], {people: [sharingPeer]})
  await poll()
  const open = (name: string) => fireEvent.click(within(ui.getByRole('article', {name})).getByRole('button', {name: '授权咨询'}))
  open(employees[1].name)
  await flush()
  assert.ok(!ui.container.textContent.includes('u1'))
  responses.push({}, {people: []})
  change(ui.getByRole('combobox'), sharingPeer.userId)
  click('撤回咨询权限')
  await flush()
  ui.getByText(/u2 的撤回结果未确认/)
  click('完成')
  open(employees[0].name)
  await flush()
  ui.getByText('组织内暂无其他成员。')
  assert.ok(!ui.container.textContent.includes(sharingPeer.name))
})

for (const exit of ['会话更换', '主动登出']) {
  test('授权咨询轮询后重新登录不继承原操作 · ' + exit, async t => {
    const {ui, responses, click, poll} = await startRevoke(t, {})
    if (exit === '主动登出') {
      responses.push({revision: '2'}, roster, [], {ok: true})
      await poll()
      ui.getByText(/u1 的撤回结果未确认/)
      click('完成')
      click('退出登录')
      await flush()
    } else {
      responses.push(denied('SESSION_CHANGED', 403))
      await poll()
    }
    assert.ok(!ui.container.textContent.includes(sharingTarget.name))
    responses.push({ok: true}, {...team, name: '新负责人', csrf: 'new-token'}, roster, [], {people: []})
    change(ui.getByLabelText('组织标识'), 'example')
    change(ui.getByLabelText('账号'), 'new')
    change(ui.getByLabelText('密码'), 'example')
    click('登录')
    await flush()
    click('管理工作台')
    click('授权咨询')
    await flush()
    ui.getByText('组织内暂无其他成员。')
    assert.ok(!ui.container.textContent.includes(sharingTarget.name))
  })
}

test('试验账号登录、错误后清除密码、重新登录及退出绑定初始令牌', async t => {
  const {ui, click, calls, responses} = await mount(t, denied('LOGIN_REQUIRED'))
  responses.push(denied('BAD_CREDENTIALS'), {ok: true}, team, roster, [], {ok: true})
  change(ui.getByLabelText('组织标识'), 'example')
  change(ui.getByLabelText('账号'), 'user')
  change(ui.getByLabelText('密码'), 'bad')
  click('登录')
  await flush()
  assert.equal((ui.getByLabelText('密码') as HTMLInputElement).value, '')
  change(ui.getByLabelText('密码'), ' secret ')
  click('登录')
  await flush()
  ui.getByText(team.name)
  ui.getByText('example')
  assert.deepEqual(calls[2], {path: '/api/login', method: 'POST', csrf: null,
    data: {organization: 'example', username: 'user', password: ' secret '}})
  click('退出登录')
  assert.equal(ui.queryByText(team.name), null)
  await flush()
  assert.deepEqual(calls.at(-1), {path: '/api/logout', method: 'POST', csrf: team.csrf, data: {}})
  ui.getByText('登录团队工作台')
})

test('企业身份验证失败只提供同源重试链接，不自动跳转或显示密码框', async t => {
  win.history.replaceState(null, '', '/?sso=denied')
  const {ui, calls} = await mount(t, denied('SSO_REQUIRED'))
  ui.getByText('企业身份验证失败或账号尚未授权，请重新登录或联系管理员。')
  assert.equal(ui.getByRole('link', {name: '使用企业账号登录'}).getAttribute('href'), '/auth/login')
  assert.equal(ui.queryByLabelText('密码'), null)
  assert.equal(calls.length, 1)
})

test('企业会话权限变更保留仍有效的草稿，撤权移除历史，账号变化销毁弹窗并返回企业登录', async t => {
  const {ui, click, responses, input, enter, poll} = await mount(t, {...team, auth: 'oidc'}, roster, [])
  click('绩效沟通')
  responses.push({revision: '2'}, roster, [])
  await poll()
  assert.equal(input().value, prompt)
  responses.push(thread)
  enter()
  await flush()
  ui.getByText(source.content)
  responses.push({revision: '3'}, [employees[1]], [])
  await poll()
  assert.equal(ui.queryByText(source.content), null)
  assert.equal(ui.queryByText(shared.name), null)
  assert.equal(input().value, '')
  click('管理工作台')
  click('编辑IT 服务助手')
  ui.getByRole('dialog')
  responses.push(denied('SESSION_CHANGED', 403))
  await poll()
  assert.equal(ui.queryByRole('dialog'), null)
  assert.equal(ui.queryByText(team.name), null)
  ui.getByRole('link', {name: '使用企业账号登录'})
})

test('权限检查中断隐藏敏感内容，重试读到原权限时恢复草稿，401 停用则重新登录', async t => {
  const {ui, click, responses, input, poll} = await mount(t, team, roster, [])
  change(input(), '草稿')
  responses.push(new Error('断线'), {revision: '1'}, roster, [], denied('UNAUTHENTICATED'))
  await poll()
  assert.equal(ui.queryByText(team.name), null)
  assert.equal(ui.queryByLabelText('输入消息'), null)
  click('重试')
  await flush()
  assert.equal(input().value, '草稿')
  await poll()
  ui.getByText('登录团队工作台')
  assert.equal(ui.queryByLabelText('输入消息'), null)
})

test('异步回复晚于退出和另一账号登录，不得串入新账号工作台', async t => {
  const {ui, click, responses, enter} = await mount(t, team, roster, [])
  const late = Promise.withResolvers<typeof thread>()
  responses.push(late.promise, {ok: true}, {ok: true}, {...team, csrf: 'new-token', name: '新账户'}, [employees[1]], [])
  click('绩效沟通')
  enter()
  click('退出登录')
  await flush()
  change(ui.getByLabelText('组织标识'), 'example')
  change(ui.getByLabelText('账号'), 'other')
  change(ui.getByLabelText('密码'), 'example')
  click('登录')
  await flush()
  late.resolve(thread)
  await flush()
  ui.getByText('新账户')
  assert.equal(ui.queryByText(reply.text), null)
  assert.equal(ui.queryByText(prompt), null)
})

for (const action of ['复制回复','下载草稿']) test(action + '核对挂起 15 秒后可手动重试，迟到响应无效', async t => {
  const text = '请核对中文草稿。\n第二行 🌱'
  const current = {...thread,messages:[{...reply,text}]}
  const stalled = Promise.withResolvers<typeof current>()
  const retry = Promise.withResolvers<typeof current>()
  const {ui,click,calls,signals} = await mount(t,local,employees,[thread],current,stalled.promise,retry.promise)
  click(prompt)
  await flush()
  const writes: string[] = []
  Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async (s:string) => { writes.push(s) }}})
  t.after(() => { Reflect.deleteProperty(navigator,'clipboard') })
  const blobs: Blob[] = []
  t.mock.method(URL,'createObjectURL',(blob:Blob) => { blobs.push(blob); return 'blob:test' })
  const downloads: string[] = []
  t.mock.method(win.HTMLAnchorElement.prototype,'click',function(this: HTMLAnchorElement) { downloads.push(this.download) })
  t.mock.timers.enable({apis:['setTimeout']})
  const disabled = (name:string) => (ui.getByRole('button',{name}) as HTMLButtonElement).disabled
  const start = calls.length
  click(action)
  const signal = signals.at(-1)!
  act(() => t.mock.timers.tick(14999))
  assert.ok(disabled('复制回复') && disabled('下载草稿'))
  act(() => t.mock.timers.tick(1))
  await flush()
  assert.ok(!disabled('复制回复') && !disabled('下载草稿'))
  ui.getByText(/核对超时.*重试/)
  assert.ok(signal.aborted)
  assert.equal(calls.length,start+1)
  click(action)
  stalled.resolve(current)
  await flush()
  assert.ok(disabled(action))
  assert.deepEqual([writes,downloads,blobs],[[],[],[]])
  retry.resolve(current)
  await flush()
  assert.deepEqual(calls.slice(start).map(c => [c.method,c.path]),Array(2).fill(['GET','/api/conversations/c']))
  assert.deepEqual(writes,action === '复制回复' ? [text] : [])
  assert.deepEqual(downloads,action === '下载草稿' ? ['SiSpace-回复草稿.txt'] : [])
  assert.equal(blobs.length,downloads.length)
  if (blobs.length) {
    assert.equal(blobs[0].type,'text/plain;charset=utf-8')
    assert.deepEqual(Buffer.from(await blobs[0].arrayBuffer()),Buffer.from(text))
  }
})

test('复制只在剪贴板拒绝时提示手动复制，核对失败显示读取错误', async t => {
  const {ui,click} = await mount(t,local,employees,[thread],thread,thread,new Error('断网'))
  const writeText = t.mock.fn(async () => { throw new Error('denied') })
  Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText}})
  t.after(() => { Reflect.deleteProperty(navigator,'clipboard') })
  click(prompt)
  await flush()
  click('复制回复')
  await flush()
  ui.getByText(/无法访问剪贴板/)
  click('复制回复')
  await flush()
  assert.equal(writeText.mock.callCount(),1)
  assert.equal(ui.queryByText(/无法访问剪贴板/),null)
  ui.getByText(/无法连接服务/)
})

test('切走会话或正文已变，不从旧回复下载', async t => {
  const late = Promise.withResolvers<typeof thread>()
  const updated = {...thread,messages:[{...reply,text:'更新后的回复'}]}
  const {ui,click,signals} = await mount(t,local,employees,[thread],thread,updated,late.promise)
  const create = t.mock.method(URL,'createObjectURL')
  click(prompt)
  await flush()
  click('下载草稿')
  await flush()
  ui.getByText('更新后的回复')
  click('下载草稿')
  const signal = signals.at(-1)!
  change(ui.getByLabelText('切换数字员工'),'it')
  assert.ok(signal.aborted)
  late.resolve(updated)
  await flush()
  assert.equal(create.mock.callCount(),0)
  assert.equal(ui.queryByText('更新后的回复'),null)
})

for (const [label,response] of [
  ['失权',denied('NOT_FOUND',404)],['其他会话',{...thread,id:'other'}],['其他员工',{...thread,employeeId:'it'}],
] as const) test('下载核对遇到'+label+'时清屏，不能按相同回复标识导出', async t => {
  const {ui,click,enter,responses} = await mount(t,team,roster,[])
  responses.push(thread,response,{revision:'1'},[employees[1]],[])
  const create = t.mock.method(URL,'createObjectURL')
  click('绩效沟通')
  enter()
  await flush()
  click('下载草稿')
  await flush()
  assert.equal(create.mock.callCount(),0)
  assert.equal(ui.queryByText(reply.text),null)
  ui.getByText(/已更新可用列表/)
})

test('团队在轮询前撤回知识，下载时重读消息，不生成被撤回的文件', async t => {
  const {ui, click, responses, calls, enter} = await mount(t, team, roster, [])
  responses.push(thread, redacted)
  click('绩效沟通')
  enter()
  await flush()
  const create = t.mock.method(URL, 'createObjectURL')
  click('下载草稿')
  await flush()
  assert.equal(calls.at(-1)?.path, '/api/conversations/c')
  assert.equal(calls.at(-1)?.csrf, team.csrf)
  assert.equal(create.mock.callCount(), 0)
  ui.getByText(/知识已撤回/)
})

test('工作区导航常驻，Ctrl 或 Command + K 选中搜索词，回车打开会话，切换工作台不隐藏导航', async t => {
  const summary = {id:thread.id, employeeId:thread.employeeId, title:thread.title}
  const {ui,click,input,calls,responses} = await mount(t,local,employees,[summary])
  const rail = ui.getByRole('complementary',{name:'工作区导航'})
  const search = within(rail).getByLabelText('搜索会话') as HTMLInputElement
  const long = '长文本'.repeat(900)
  change(input(),long)
  change(search,'绩效')
  for (const modifier of [{ctrlKey:true},{metaKey:true}]) {
    input().focus()
    assert.equal(fireEvent.keyDown(input(), {key:'k', ...modifier}),false)
    assert.equal(document.activeElement,search)
    assert.deepEqual([search.selectionStart,search.selectionEnd],[0,2])
    assert.equal(input().value,long)
  }
  responses.push(thread)
  fireEvent.keyDown(search,{key:'Enter',isComposing:true})
  assert.equal(calls.length,3)
  fireEvent.keyDown(search,{key:'Enter'})
  await flush()
  ui.getByText(reply.text)
  click('管理工作台')
  within(rail).getByRole('navigation',{name:'管理导航'})
  click('返回对话')
  within(rail).getByLabelText('搜索会话')
  ui.getByText(reply.text)
})

test('对话搜索快捷键不打断中文组词、日期对话框或管理工作台', async t => {
  const {ui,input,click} = await mount(t)
  input().focus()
  for (const ime of [{isComposing:true},{keyCode:229}]) {
    assert.ok(fireEvent.keyDown(input(),{key:'k',ctrlKey:true,...ime}))
    assert.equal(document.activeElement,input())
  }
  click('适用日期')
  const date = ui.getByLabelText('查询日期')
  assert.ok(fireEvent.keyDown(date,{key:'k',ctrlKey:true}))
  assert.equal(document.activeElement,date)
  click('取消')
  click('管理工作台')
  assert.ok(fireEvent.keyDown(document,{key:'k',ctrlKey:true}))
})

test('企业会话在首批受保护数据读取时过期，也只显示企业登录', async t => {
  const {ui} = await mount(t, {...team, auth: 'oidc'}, denied('UNAUTHENTICATED'), [])
  ui.getByRole('link', {name: '使用企业账号登录'})
  assert.equal(ui.queryByLabelText('密码'), null)
})

test('授权刷新先读到新会话，迟到响应按原会话合并，不覆盖另一员工的草稿', async t => {
  const {ui, responses, click, enter, poll, input} = await mount(t, team, roster, [])
  const delayed = Promise.withResolvers<typeof thread>()
  const summary = {id: thread.id, title: thread.title, employeeId: thread.employeeId}
  responses.push(delayed.promise, {revision: '2'}, roster, [summary])
  click('绩效沟通')
  enter()
  change(ui.getByLabelText('切换数字员工'), 'it')
  change(input(), '请协助检查投屏')
  await poll()
  delayed.resolve(thread)
  await flush()
  assert.equal(input().value, '请协助检查投屏')
  assert.equal(ui.getAllByRole('button', {name: prompt}).length, 1)
  responses.push(thread)
  click(prompt)
  await flush()
  ui.getByText(reply.text)
})

const dsh: Session = {...local, mode: 'dsh'}
const models = [{id: 'general', name: '通用问答'}, {id: 'specialist', name: '专业分析'}]
const configured: Session = {...dsh, models, defaultModelId: 'specialist'}
const encoder = new TextEncoder()
const delta = (text: string) => ({type: 'delta', text})
const done = {type: 'done', thread}
const streamError = (code: string) => ({type: 'error', error: {code, message: '生成未完成'}})

function stream(...frames: unknown[]) {
  let controller!: ReadableStreamDefaultController<Uint8Array>
  let cancelled = false
  const body = new ReadableStream<Uint8Array>({
    start(control) { controller = control },
    cancel() { cancelled = true },
  })
  const response = new Response(body, {headers: {'Content-Type': 'application/x-ndjson; charset=utf-8'}})
  function write(...values: unknown[]) {
    controller.enqueue(encoder.encode(values.map(value => JSON.stringify(value)).join('\r\n') + '\r\n'))
  }
  if (frames.length) write(...frames)
  return {response, controller, write, cancelled: () => cancelled}
}

test('创建员工预选组织默认模型，编辑时保留绑定，更换前说明对既有会话的影响', async t => {
  const {ui, click, calls, responses} = await mount(t, configured, [], [])
  const employee = {...employees[0], modelId: 'general'}
  responses.push(employee, {...employee, modelId: 'specialist'})
  click('管理工作台')
  click('创建数字员工')
  const select = () => ui.getByRole('combobox', {name: '对话模型'}) as HTMLSelectElement
  assert.equal(select().value, 'specialist')
  change(ui.getByLabelText('员工名称'), employee.name)
  change(ui.getByLabelText('角色指令'), employee.instructions)
  change(select(), 'general')
  click('创建')
  await flush()
  assert.deepEqual(calls.at(-1)?.data, {name: employee.name, instructions: employee.instructions, modelId: 'general'})
  ui.getByText('对话模型 · 通用问答')
  click('编辑ER 顾问')
  assert.equal(select().value, 'general')
  change(select(), 'specialist')
  assert.match(ui.getByRole('status').textContent!, /历史对话仍可查看.*新建对话/)
  click('保存')
  await flush()
  assert.equal(calls.at(-1)?.method, 'PATCH')
  assert.deepEqual(calls.at(-1)?.data, {name: employee.name, instructions: employee.instructions, modelId: 'specialist'})
  ui.getByText('对话模型 · 专业分析')
})

test('失效绑定不能静默回落，保存时刚被撤销的选项也会移除，保留编辑内容供重新选择', async t => {
  const stale = {...employees[0], modelId: 'removed-model'}
  const {ui, click, calls, responses} = await mount(t, configured, [stale], [])
  responses.push(denied('MODEL_UNAVAILABLE', 409), {...stale, modelId: 'general'})
  click('管理工作台')
  ui.getByText(/原模型已不可用/)
  click('编辑ER 顾问')
  const select = ui.getByRole('combobox', {name: '对话模型'}) as HTMLSelectElement
  assert.equal(select.value, '')
  assert.equal(ui.container.innerHTML.includes('removed-model'), false)
  assert.match(ui.getByRole('alert').textContent!, /请重新选择/)
  assert.ok((ui.getByRole('button', {name: '保存'}) as HTMLButtonElement).disabled)
  fireEvent.submit(select.form!)
  assert.equal(calls.length, 3)
  change(select, 'specialist')
  click('保存')
  await flush()
  assert.equal(select.value, '')
  assert.equal(ui.queryByRole('option', {name: '专业分析'}), null)
  assert.match(ui.getByRole('alert').textContent!, /请重新选择/)
  change(select, 'general')
  click('保存')
  await flush()
  assert.deepEqual(calls.at(-1)?.data, {name: stale.name, instructions: stale.instructions, modelId: 'general'})
  ui.getByText('对话模型 · 通用问答')
})

test('未指定默认模型时不擅选第一项，成员看不到共享员工的绑定或编辑入口', async t => {
  const {ui, click} = await mount(t, {...dsh, models}, [{...shared, modelId: 'specialist'}], [])
  click('管理工作台')
  const card = within(ui.getByRole('article', {name: shared.name}))
  assert.equal(card.queryByText(/对话模型|专业分析/), null)
  assert.equal(card.queryByRole('button', {name: /编辑/}), null)
  click('创建数字员工')
  assert.equal((ui.getByRole('combobox', {name: '对话模型'}) as HTMLSelectElement).value, '')
  assert.ok((ui.getByRole('button', {name: '创建'}) as HTMLButtonElement).disabled)
})

test('模型目录为空时提示联系管理员，禁止绕过选择提交', async t => {
  const {ui, click, calls} = await mount(t, {...dsh, models: []}, [], [])
  click('管理工作台')
  click('创建数字员工')
  assert.match(ui.getByRole('alert').textContent!, /暂无可用模型.*管理员/)
  assert.ok((ui.getByRole('combobox', {name: '对话模型'}) as HTMLSelectElement).disabled)
  assert.ok((ui.getByRole('button', {name: '创建'}) as HTMLButtonElement).disabled)
  assert.equal(calls.length, 3)
})

test('模型变化保留只读历史，重开对话不重放旧问题、旧会话或旧请求键', async t => {
  const summary = {id: thread.id, title: thread.title, employeeId: thread.employeeId}
  const {ui, click, responses, calls, input, enter} = await mount(t, configured, employees, [summary])
  const text = '另一个独立的问题'
  responses.push(thread, denied('MODEL_CHANGED', 409), stream({type: 'done', thread: {...thread, id: 'fresh',
    title: text, messages: [{id: 'new', role: 'user', text}, {...reply, text: '新答复'}]}}).response)
  click(prompt)
  await flush()
  change(input(), '基于上一轮回答追问')
  enter()
  await flush()
  const old = calls.at(-1)?.data as {requestId: string; conversationId: string}
  assert.equal(old.conversationId, thread.id)
  ui.getByText(reply.text)
  assert.match(ui.getByRole('alert').textContent!, /模型已变更.*新建对话/)
  assert.ok(input().disabled)
  assert.equal(ui.queryByRole('button', {name: /重试|编辑问题/}), null)
  click('开启新对话')
  assert.equal(input().value, '')
  assert.equal(calls.length, 5)
  change(input(), text)
  enter()
  await flush()
  const fresh = calls.at(-1)?.data as {requestId: string}
  assert.notEqual(fresh.requestId, old.requestId)
  assert.deepEqual(fresh, {requestId: fresh.requestId, employeeId: 'er', text})
  ui.getByText('新答复')
  click(prompt)
  ui.getByText(reply.text)
  assert.ok(input().disabled)
})

test('流内模型不可用时隐藏预览并允许负责人直接编辑该员工', async t => {
  const {ui, click, responses, calls, enter} = await mount(t, configured, [{...employees[0], modelId: 'retired'}], [])
  responses.push(stream(delta('未确认'), streamError('MODEL_UNAVAILABLE')).response)
  click('绩效沟通')
  enter()
  await flush()
  assert.match(ui.getByRole('alert').textContent!, /模型不可用/)
  assert.equal(ui.queryByText('未确认'), null)
  click('选择模型')
  ui.getByRole('dialog', {name: '编辑数字员工'})
  assert.equal((ui.getByRole('combobox', {name: '对话模型'}) as HTMLSelectElement).value, '')
  assert.equal(calls.length, 4)
})

test('共享员工模型不可用时提示联系负责人，成员无配置和重试入口', async t => {
  const {ui, click, responses, calls, enter} = await mount(t, configured, [shared], [])
  responses.push(denied('MODEL_UNAVAILABLE', 409))
  click('绩效沟通')
  enter()
  await flush()
  assert.match(ui.getByRole('alert').textContent!, /联系数字员工负责人/)
  assert.equal(ui.queryByRole('button', {name: /选择模型|重试/}), null)
  assert.equal(calls.length, 4)
})

test('DSH 按真实分块增量显示，支持跨包中文与多帧，预览不可复制导出，最终采用服务端会话', async t => {
  const {ui, click, calls, responses, enter} = await mount(t, dsh, employees, [])
  const live = stream()
  responses.push(live.response)
  click('绩效沟通')
  enter()
  const sent = calls.at(-1)!
  assert.equal(sent.path, '/api/turns/stream')
  assert.equal(sent.method, 'POST')
  assert.equal(sent.csrf, dsh.csrf)
  const first = JSON.stringify(delta('中文'))
  const split = encoder.encode(first.slice(0, first.indexOf('中'))).length + 1
  const bytes = encoder.encode(first + '\n')
  live.controller.enqueue(bytes.slice(0, split))
  await flush()
  assert.equal(ui.queryByText('中文'), null)
  live.controller.enqueue(bytes.slice(split))
  await flush()
  ui.getByText('中文')
  live.write(delta('增量'), delta('<b>临时</b>'))
  await flush()
  const preview = ui.getByText('中文增量<b>临时</b>')
  assert.equal(preview.querySelector('b'), null)
  assert.equal(fireEvent.copy(preview), false)
  assert.equal(ui.queryByRole('button', {name: '复制回复'}), null)
  assert.equal(ui.queryByRole('button', {name: '下载草稿'}), null)
  live.write(done)
  await flush()
  assert.equal(ui.queryByText(/中文增量/), null)
  assert.equal(ui.queryByRole('button', {name: '停止生成'}), null)
  ui.getByText(reply.text)
  ui.getByText(source.content)
  ui.getByRole('button', {name: '下载草稿'})
})

const rollover = {original:'2040-05-01',current:'2040-05-02'}
function dateError(dateChange: unknown, status = 409) {
  return Response.json({error:{code:'CONTEXT_CHANGED',message:'咨询依据变化',dateChange}}, {status})
}

for (const mode of ['offline','dsh'] as const) {
  test(mode + ' / 同会话旧回包不能覆盖追问，核对允许原回答后存在更新轮次', async t => {
    const {ui,click,calls,responses,enter,input} = await mount(t,{...local,mode},employees,[thread])
    const current = {...thread,messages:[...thread.messages,
      {id:'b',role:'user',text:firstQuestion},{...reply,id:'b-answer',text:'追问的回复'},
      {id:'c',role:'user',text:nextQuestion},{...reply,id:'c-answer',text:'更新的回复'}]}
    responses.push(thread, mode === 'dsh' ? stream(delta('临时文字'),done).response : thread,
      {state:'completed',thread}, {state:'completed',thread:current})
    click(prompt)
    await flush()
    change(input(),firstQuestion)
    enter()
    await flush()
    for (let i=0;i<2;i++) {
      ui.getByText(firstQuestion)
      assert.equal(ui.queryByText('临时文字'),null)
      click('核对结果')
      await flush()
      assert.deepEqual(calls.at(-1),{...calls[4],path:'/api/turns/receipt'})
    }
    ui.getByText('追问的回复')
    ui.getByText('更新的回复')
    assert.equal(calls.length,7)
  })

  test('跨日 / ' + mode + ' 两份草稿、取消、再次跨日和显式重问', async t => {
    const {ui, click, responses, calls, enter, input} = await mount(t, {...local,mode}, employees, [])
    const text = '【范围：北京分公司】【人员：正式员工】' + firstQuestion + '\n' + excerpt
    const dated = '【日期：2040-05-01】' + text
    const changed = {type:'error',error:{code:'CONTEXT_CHANGED',message:'依据变化',dateChange:rollover}}
    responses.push(mode === 'dsh' ? stream(delta('不可保留'), changed).response : dateError(rollover),
      dateError({original:rollover.current,current:'2040-05-03'}))
    change(input(), text)
    enter()
    await flush()
    ui.getByText(/已过北京时间零点/)
    assert.equal(ui.queryByText('不可保留'),null)
    click('新建对话')
    change(input(), nextDraft)
    fireEvent.click(ui.getByRole('button',{name:/报销补签需要哪些材料/}))
    click('按原日期编辑')
    assert.equal(document.activeElement,input())
    assert.equal(input().value,dated)
    enter({isComposing:true})
    enter({keyCode:229})
    fireEvent.keyDown(input(),{key:'Escape',isComposing:true})
    assert.equal(input().value,dated)
    click('返回新对话草稿')
    assert.equal(input().value,nextDraft)
    fireEvent.click(ui.getByRole('button',{name:/报销补签需要哪些材料/}))
    assert.equal(input().value,dated)
    fireEvent.keyDown(input(),{key:'Escape'})
    assert.equal(document.activeElement,ui.getByRole('button',{name:'按原日期编辑'}))
    click('按今天编辑')
    assert.equal(input().value,text)
    assert.equal(calls.length,4)
    enter()
    enter({repeat:true})
    await flush()
    assert.equal(calls.length,5)
    assert.equal((calls[4].data as {text:string}).text,text)
    assert.notEqual((calls[4].data as {requestId:string}).requestId,(calls[3].data as {requestId:string}).requestId)
    click('按原日期编辑')
    assert.equal(input().value,'【日期：2040-05-02】' + text)
    click('返回新对话草稿')
    assert.equal(input().value,nextDraft)
  })
}

test('跨日 / 既有会话长问题保留全文，缩短后只显式发送一次', async t => {
  const {ui, click, responses, calls, enter, input} = await mount(t, local, employees, [thread])
  responses.push(thread, dateError(rollover))
  click(prompt)
  await flush()
  const text = ('【主体：北京公司】' + firstQuestion + excerpt).padEnd(4000,'甲')
  change(input(), text)
  enter()
  await flush()
  click('按原日期编辑')
  assert.equal(input().value, '【日期：2040-05-01】' + text)
  assert.ok((ui.getByRole('button',{name:'发送'}) as HTMLButtonElement).disabled)
  enter()
  assert.equal(calls.length,5)
  const fit = input().value.slice(0,4000)
  responses.push({...thread,messages:[...thread.messages,{id:'ask',role:'user',text:fit},{...reply,id:'answer',text:'重问已回复'}]})
  change(input(),fit)
  click('发送')
  await flush()
  assert.equal(calls.length,6)
  ui.getByText('重问已回复')
  assert.equal((calls[5].data as {text:string}).text,fit)
  assert.equal((calls[5].data as {conversationId:string}).conversationId,thread.id)
  assert.notEqual((calls[5].data as {requestId:string}).requestId,(calls[4].data as {requestId:string}).requestId)
})

for (const [reason, text, response] of [
  ['明确日期','【范围：北区】【日期：2039-12-30】' + prompt, dateError(rollover)],
  ['无证据',prompt,dateError(undefined)],
  ['日期无效',prompt,dateError({...rollover,original:'2040-04-31'})],
  ['状态不符',prompt,dateError(rollover,500)],
  ['坏终帧日期',prompt,stream({type:'error',error:{message:'依据变化',code:'CONTEXT_CHANGED',
    dateChange:{...rollover,current:rollover.original}}}).response],
] as const) {
  test('跨日 / ' + reason + ' 不推断日期', async t => {
    const {ui,click,responses,enter,input} = await mount(t,dsh,employees,[])
    responses.push(response)
    change(input(),text)
    enter()
    await flush()
    assert.equal(ui.queryByText(/已过北京时间零点/),null)
    assert.equal(ui.queryByRole('button',{name:'按今天编辑'}),null)
    click('编辑问题')
    assert.equal(input().value,text)
  })
}

test('停止后核对结果不生成，确认失败后编辑并发送才换键', async t => {
  const {ui, click, calls, signals, responses, enter} = await mount(t, dsh, employees, [])
  const live = stream(delta('尚未完成'))
  responses.push(live.response, {state:'failed'}, stream(done).response)
  click('绩效沟通')
  enter()
  await flush()
  const original = calls.at(-1)!
  ui.getByText('尚未完成')
  click('停止生成')
  assert.ok(signals.at(-1)?.aborted)
  assert.ok(live.cancelled())
  assert.equal(ui.queryByText('尚未完成'), null)
  assert.equal(ui.queryByRole('button', {name: '编辑问题'}), null)
  await flush()
  assert.equal(calls.length, 4)
  click('核对结果')
  await flush()
  assert.equal(calls.length, 5)
  click('编辑问题')
  enter()
  await flush()
  assert.equal(calls.length, 6)
  assert.deepEqual(calls[4], {...original,path:'/api/turns/receipt'})
  assert.notEqual((calls[5].data as {requestId: string}).requestId, (original.data as {requestId: string}).requestId)
  ui.getByText(reply.text)
})

test('首帧前停止且服务端已经完成，沿用原请求查到完成记录，忽略原连接迟到结果', async t => {
  const {ui, click, calls, responses, enter} = await mount(t, dsh, employees, [])
  const late = Promise.withResolvers<Response>()
  responses.push(late.promise, {state:'completed',thread})
  click('绩效沟通')
  enter()
  click('停止生成')
  click('核对结果')
  await flush()
  late.resolve(stream(delta('过期'), streamError('CANCELLED')).response)
  await flush()
  assert.deepEqual(calls[4], {...calls[3],path:'/api/turns/receipt'})
  assert.equal(ui.queryByText('过期'), null)
  assert.equal(ui.queryByRole('button', {name: '重试'}), null)
  ui.getByText(reply.text)
})

test('断流、坏帧和错误会话终帧均不冒充成功，清除旧预览并保留原请求键', async t => {
  const {ui, click, calls, responses, enter} = await mount(t, dsh, employees, [])
  const closed = stream(delta('部分文字'))
  const malformed = stream()
  malformed.controller.enqueue(encoder.encode('{"type":"done","thread":\n'))
  malformed.controller.close()
  const mismatch = {state:'completed',thread:{...thread,employeeId:'it'}}
  responses.push(closed.response, malformed.response, mismatch, {state:'completed',thread})
  click('绩效沟通')
  enter()
  await flush()
  ui.getByText('部分文字')
  closed.controller.close()
  await flush()
  for (let i = 0; i < 3; i++) {
    assert.equal(ui.queryByText('部分文字'), null)
    assert.equal(ui.queryByText(reply.text), null)
    click('核对结果')
    await flush()
    assert.deepEqual(calls.at(-1), {...calls[3],path:'/api/turns/receipt'})
  }
  ui.getByText(reply.text)
})

test('切换员工或进入管理端即隐藏旧预览，后台完成只更新原会话', async t => {
  const {ui, click, responses, enter, input} = await mount(t, dsh, employees, [])
  const live = stream(delta('切换前预览'))
  responses.push(live.response)
  click('绩效沟通')
  enter()
  await flush()
  ui.getByText('切换前预览')
  click('管理工作台')
  live.write(delta('管理时产生的文字'))
  await flush()
  click('返回对话')
  assert.equal(ui.queryByText(/预览|管理时产生/), null)
  change(ui.getByLabelText('切换数字员工'), 'it')
  change(input(), '另一位员工的草稿')
  live.write(delta('最后部分'), done)
  await flush()
  assert.equal(input().value, '另一位员工的草稿')
  assert.equal(ui.queryByText(reply.text), null)
  click(prompt)
  ui.getByText(reply.text)
  assert.equal(ui.queryByText(/最后部分/), null)
})

test('生成期间授权变化中断读取并清除预览，撤权后不再保留原会话', async t => {
  const {ui, click, signals, responses, enter, poll} = await mount(t, {...team, mode: 'dsh'}, roster, [])
  const live = stream(delta('不应保留'))
  responses.push(live.response, {revision: '2'}, [employees[1]], [])
  click('绩效沟通')
  enter()
  await flush()
  ui.getByText('不应保留')
  await poll()
  assert.ok(signals[3].aborted && live.cancelled())
  assert.equal(ui.queryByText('不应保留'), null)
  assert.equal(ui.queryByRole('button', {name: prompt}), null)
  assert.equal(ui.queryByRole('button', {name: '重试'}), null)
})

test('流内 NOT_FOUND 清理预览并重新读取目录，不自动重试提问', async t => {
  const {ui, click, calls, responses, enter} = await mount(t, {...team, mode: 'dsh'}, roster, [])
  const live = stream(delta('不可继续展示'))
  responses.push(live.response, {revision: '1'}, [employees[1]], [])
  click('绩效沟通')
  enter()
  await flush()
  live.write(streamError('NOT_FOUND'))
  await flush()
  assert.equal(ui.queryByText('不可继续展示'), null)
  assert.equal(ui.queryByRole('button', {name: prompt}), null)
  ui.getByText(/已更新可用列表/)
  assert.equal(calls.filter(call => call.path === '/api/turns/stream').length, 1)
})

test('流内身份失效直接清屏，企业登录入口保留', async t => {
  const {ui, click, responses, enter} = await mount(t, {...team, auth: 'oidc', mode: 'dsh'}, roster, [])
  const live = stream(delta('组织内资料'))
  responses.push(live.response)
  click('绩效沟通')
  enter()
  await flush()
  ui.getByText('组织内资料')
  live.write(streamError('SESSION_CHANGED'))
  await flush()
  ui.getByRole('link', {name: '使用企业账号登录'})
  assert.equal(ui.queryByText('组织内资料'), null)
  assert.equal(ui.queryByText(team.name), null)
})

test('显式重问后断流，后续核对始终沿用新键', async t => {
  const {ui, click, calls, responses, enter} = await mount(t, dsh, employees, [])
  const next = stream(delta('新请求'))
  responses.push(stream().response, {state:'failed'}, next.response, {state:'running'}, {state:'completed',thread})

  click('绩效沟通')
  enter()
  await flush()
  click('停止生成')
  click('核对结果')
  await flush()
  assert.equal(calls.length, 5)
  click('编辑问题')
  enter()
  await flush()
  ui.getByText('新请求')
  const replacement = calls[5]
  assert.notDeepEqual(replacement.data, calls[3].data)
  next.controller.close()
  await flush()
  click('核对结果')
  await flush()
  assert.deepEqual(calls[6], {...replacement,path:'/api/turns/receipt'})
  ui.getByText(/原问题仍在处理中/)

  click('核对结果')
  await flush()
  assert.deepEqual(calls[7], {...replacement,path:'/api/turns/receipt'})
  ui.getByText(reply.text)
})

test('处理中、无记录、拒绝、断网和异常响应不换键，查到失败也不重发', async t => {
  const {ui, click, calls, responses, enter} = await mount(t, dsh, employees, [])
  responses.push(stream().response, {state:'running'}, {state:'missing'}, denied('FORBIDDEN',403),
    new Error('中断'), {state:'failed',thread}, {state:'completed',thread:{...thread,messages:[{id:'q',role:'user',text:'其他问题'},reply]}}, {state:'failed'})
  click('绩效沟通')
  enter()
  await flush()
  click('停止生成')
  for (let i = 0; i < 7; i++) {
    assert.equal(ui.queryByRole('button',{name:'编辑问题'}), null)
    click('核对结果')
    await flush()
    assert.equal(calls.length, i + 5)
    assert.deepEqual(calls.at(-1), {...calls[3],path:'/api/turns/receipt'})
    if (i === 1) ui.getByText(/暂未查到原请求/)
  }
  ui.getByRole('button', {name:'编辑问题'})

})

test('停止核对后忽略迟到失败，后台核对只更新原会话', async t => {
  const {ui, click, calls, responses, enter, input} = await mount(t, dsh, employees, [])
  const stale = Promise.withResolvers<Response>()
  const probe = Promise.withResolvers<Response>()

  responses.push(stream().response, stale.promise, probe.promise)
  click('绩效沟通')
  enter()
  await flush()
  click('停止生成')
  click('核对结果')
  click('停止核对')
  ui.getByText(/已停止核对/)
  click('核对结果')
  stale.resolve(Response.json({state:'failed'}))
  await flush()
  assert.equal(calls.length, 6)
  assert.deepEqual(calls[4], calls[5])
  change(ui.getByLabelText('切换数字员工'), 'it')
  change(input(), '另一位员工的草稿')
  probe.resolve(Response.json({state:'completed',thread}))
  await flush()
  assert.equal(calls.length, 6)

  assert.equal(ui.queryByText(reply.text), null)

  assert.equal(input().value, '另一位员工的草稿')
  click(prompt)
  ui.getByText(reply.text)
})

test('同键核对时身份失效仅返回登录页，不得发新请求', async t => {
  const {ui, click, calls, responses, enter} = await mount(t, {...team, mode: 'dsh', auth: 'oidc'}, roster, [])
  responses.push(stream().response, denied('SESSION_CHANGED', 403))
  click('绩效沟通')
  enter()
  await flush()
  click('停止生成')
  click('核对结果')
  await flush()
  assert.equal(calls.length, 5)
  assert.deepEqual(calls[4], {...calls[3],path:'/api/turns/receipt'})
  ui.getByRole('link', {name: '使用企业账号登录'})
})

test('自定义开场白和快捷问题仅展示在对应员工的新对话，点击只填入草稿', async t => {
  const profile = {...shared, welcome: '先和我说说情况。<svg/onload=alert(1)>',
    starters: ['员工拒签改进计划怎么办？', '如何核对绩效目标？', '沟通后记什么？', '帮我拟一份沟通提纲']}
  const {ui, click, calls, input} = await mount(t, team, [profile, employees[1]], [])
  ui.getByText(profile.welcome)
  assert.equal(ui.container.querySelector('.welcome p svg'), null)
  assert.equal(ui.queryByRole('button', {name: '绩效沟通'}), null)
  click(profile.starters[3])
  assert.equal(input().value, profile.starters[3])
  assert.equal(document.activeElement, input())
  assert.equal(calls.length, 3)
  change(ui.getByLabelText('切换数字员工'), 'it')
  assert.equal(ui.queryByText(profile.welcome), null)
  assert.equal(input().value, '')
  ui.getByRole('button', {name: '会议室投屏'})
})

test('负责人设置开场白、过滤空问题、拒绝重复并能清空为默认值', async t => {
  const profile = {...employees[0], welcome: '说说你的情况。', starters: ['怎么核对目标？', '拒签如何处理？']}
  const {ui, click, calls, responses} = await mount(t, local, [], [])
  responses.push(profile, employees[0])
  click('管理工作台')
  click('创建数字员工')
  change(ui.getByLabelText('员工名称'), profile.name)
  change(ui.getByLabelText('角色指令'), profile.instructions)
  fireEvent.click(ui.getByText('开场白与快捷问题'))
  change(ui.getByLabelText('开场白'), ' ' + profile.welcome + ' ')
  change(ui.getByLabelText('快捷问题 1'), profile.starters[0])
  change(ui.getByLabelText('快捷问题 4'), ' ' + profile.starters[0])
  click('创建')
  assert.match(ui.getByRole('alert').textContent!, /重复/)
  assert.equal(calls.length, 3)
  change(ui.getByLabelText('快捷问题 4'), profile.starters[1])
  click('创建')
  await flush()
  const {id, ...created} = profile
  assert.deepEqual(calls.at(-1)?.data, created)
  click('编辑ER 顾问')
  fireEvent.click(ui.getByText('开场白与快捷问题'))
  assert.equal((ui.getByLabelText('快捷问题 2') as HTMLInputElement).value, profile.starters[1])
  for (const name of ['开场白', '快捷问题 1', '快捷问题 2']) change(ui.getByLabelText(name), '')
  click('保存')
  await flush()
  assert.deepEqual(calls.at(-1)?.data, {...created, welcome: '', starters: []})
  click('发起对话')
  ui.getByRole('button', {name: '绩效沟通'})
})

for (const stage of ['断线', '重文', '拒绝', '在途', '撤权', '切换', '原资料消失']) {
  test('单份再次保存不沿用上次成功 / ' + stage, async t => {
    const {ui, click, calls, responses, poll} = await mount(t, team, roster, [])
    const draft = {state: 'draft', base: {id: 'new', generation: 0, revision: 1}}
    responses.push([])
    click('管理工作台')
    click('员工知识库')
    await flush()
    async function upload() {
      responses.push({title: '私有标题', sections: ['内部正文']})
      click('导入文档')
      fireEvent.change(ui.getByLabelText('选择文件'), {target: {files: [new win.File(['正文'], '内部.txt')]}})
      await ui.findByLabelText('资料标题')
    }
    await upload()
    responses.push(draft, {revision: '2'}, roster, [], [source])
    click('保存导入草稿')
    await flush()
    ui.getByText(/草稿已保存/)
    const revision = stage === '原资料消失'
    if (revision) {
      click('更新版本')
      change(ui.getByLabelText('新版正文'), '内部正文')
      fireEvent.click(ui.getByRole('checkbox'))
    } else await upload()
    assert.ok(!ui.queryByText(/草稿已保存/))
    const late = Promise.withResolvers<unknown>()
    responses.push(stage === '断线' ? new Error('断线') : stage === '重文' ? denied('KNOWLEDGE_EXISTS', 409) :
      stage === '拒绝' ? denied('FORBIDDEN', 403) : late.promise)
    click(revision ? '保存换版草稿' : '保存导入草稿')
    await flush()
    if (stage === '拒绝') {
      assert.doesNotMatch(ui.container.textContent!, /沟通要点|内部正文|私有标题|草稿已保存/)
      ui.getByRole('alert')
      return
    }
    if (stage !== '断线' && stage !== '重文') {
      const hold = Promise.withResolvers<unknown>()
      responses.push({revision: '3'}, hold.promise, [], [])
      await poll()
      ui.getByText('正在核对访问权限…')
      assert.doesNotMatch(ui.container.textContent!, /内部正文|私有标题|草稿已保存|待核实/)
      hold.resolve(stage === '撤权' ? [employees[0]] : employees)
      await flush()
      late.resolve(revision ? {state: 'draft', base: {id: 's', generation: 1, revision: 2}} : draft)
      await flush()
    }
    if (stage === '撤权' || stage === '切换') {
      if (stage === '撤权') {
        responses.push({revision: '4'}, roster, [], [])
        await poll()
      } else {
        responses.push([], [])
        change(ui.getByLabelText('选择数字员工'), 'er')
        await flush()
        change(ui.getByLabelText('选择数字员工'), 'it')
        await flush()
      }
    } else {
      assert.equal((ui.getByLabelText('选择数字员工') as HTMLSelectElement).value, 'it')
      assert.match(ui.getByRole('alert').textContent!, stage === '重文' ? /核对原资料/ : /核对草稿/)
      responses.push({revision: '4'}, roster, [], [])
      click('返回知识库核对草稿')
      await flush()
      assert.equal(calls.at(-1)?.path, '/api/employees/it/knowledge/library')
    }
    assert.ok(!ui.queryByRole('dialog'))
    assert.doesNotMatch(ui.container.textContent!, /草稿已保存|待核实|内部正文|私有标题/)
    assert.equal(calls.filter(c => c.path.endsWith('/import') || c.method === 'PATCH').length, 2)
  })
}

for (const route of ['单份导入', '手写换版', '文件换版']) {
  for (const kind of ['正常', '空对象', '空响应', '状态', '编号', '代次', '修订', '断线']) {
    test(route + '核对本次草稿回执 / ' + kind, async t => {
      const {ui, click, calls, responses} = await mount(t)
      const fresh = route === '单份导入'
      const base = fresh ? {id: '新', generation: 0, revision: 1} : {id: source.id, generation: 1, revision: 2}
      if (kind === '编号') base.id = fresh ? ' ' : '其他'
      if (kind === '代次') base.generation++
      if (kind === '修订') base.revision--
      responses.push([source])
      click('管理工作台')
      click('员工知识库')
      await flush()
      click(fresh ? '导入文档' : '更新版本')
      if (route === '手写换版') change(ui.getByLabelText('新版正文'), '新版')
      else {
        if (!fresh) click('改用文件')
        responses.push({title: '资料', sections: ['新版']})
        fireEvent.change(ui.getByLabelText('选择文件'), {target: {files: [new win.File(['新版'], '资料.txt')]}})
        await ui.findByLabelText('资料标题')
      }
      if (!fresh) fireEvent.click(ui.getByRole('checkbox'))
      responses.push(kind === '断线' ? new Error('断线') : kind === '空对象' ? {} :
        kind === '空响应' ? new Response(null, {status: 204}) : {state: kind === '状态' ? 'failed' : 'draft', base}, [source])
      click(fresh ? '保存导入草稿' : '保存换版草稿')
      await flush()
      assert.equal(!!ui.queryByText(/草稿已保存/), kind === '正常')
      if (kind !== '正常') {
        assert.ok(!ui.queryByRole('button', {name: /重试导入|保存换版草稿|保存导入草稿/}))
        click('返回知识库核对草稿')
        await flush()
        assert.equal(calls.at(-1)?.method, 'GET')
        assert.ok(!ui.queryByText(/草稿已保存/))
      }
      assert.equal(calls.filter(c => c.method !== 'GET' && !c.path.endsWith('/preview')).length, 1)
    })
  }
}

test('按所选员工预览并导入文档，刷新后多段同组撤回，保留同名手工知识', async t => {
  const {ui, click, calls, responses} = await mount(t, team, roster, [])
  const sections = ['第一段正文', '第二段正文']
  const parts = sections.map((content, i) => ({documentId: 'doc', id: 'p' + i, content, title: source.title + ' · ' + (i + 1) + '/2'}))
  responses.push([source], {title: source.title, sections}, {state:'draft',base:{id:'p0',generation:0,revision:1}}, {revision:'2'}, roster, [], [...parts, source],
    {committed:2,current:null,generation:2}, {revision:'3'}, roster, [], [source])
  click('管理工作台')
  click('员工知识库')
  await flush()
  click('导入文档')
  const modal = within(ui.getByRole('dialog', {name: '导入知识文档'}))
  modal.getByText(employees[1].name)
  fireEvent.change(modal.getByLabelText('选择文件'), {target: {files: [new win.File(['demo'], 'example.txt')]}})
  await modal.findByLabelText('资料标题')
  assert.equal(calls.at(-1)?.path, '/api/employees/it/knowledge/preview')
  modal.getByText(/已有同名资料/)
  click('保存导入草稿')
  await flush()
  assert.equal(calls.at(-5)?.path, '/api/employees/it/knowledge/import')
  assert.equal(calls.at(-1)?.method, 'GET')
  assert.equal(ui.queryByRole('dialog'), null)
  ui.getByText('共 2 段')
  click('撤回整份')
  ui.getByText(/一次撤回.*全部 2 段/)
  click('确认撤回')
  await flush()
  assert.equal(calls.at(-5)?.path, '/api/employees/it/knowledge/p0')
  assert.equal(calls.at(-5)?.method, 'DELETE')
  ui.getByText(source.title)
  assert.equal(ui.queryByText(/共 2 段/), null)
})

const manager: Session = {...team, mode: 'dsh', modelAdmin: true, models: [models[0]], defaultModelId: 'general'}
const general = {...models[0], protocol: 'messages', enabled: true, calls: 10, failures: 2, probes: 1,
  metered: 7, priced: 4, inputTokens: 1520, outputTokens: 360, estimatedCny: 0.008}
const extra = {...models[1], protocol: 'chat-completions', enabled: false, calls: 1, failures: 0,
  probes: 0, metered: 0, priced: 0, inputTokens: 0, outputTokens: 0, estimatedCny: 0}
const panel = {version: 'v1', defaultModelId: general.id, models: [general, extra]}

function expectModelMetrics(view: ReturnType<typeof within>, values: Record<string, string>) {
  for (const [label, value] of Object.entries(values)) {
    assert.equal(view.getByText(label, {selector: 'dt'}).nextElementSibling?.textContent, value, label)
  }
}

test('无模型管理权限时不渲染管理入口、不读取组织用量', async t => {
  const {ui, click, calls} = await mount(t, {...manager, modelAdmin: false}, employees, [])
  click('管理工作台')
  assert.equal(ui.queryByRole('button', {name: '模型管理'}), null)
  assert.equal(calls.length, 3)
})

test('管理员查看部分计价的用量，启用获准模型并设为默认，创建员工可立即选择', async t => {
  const {ui, click, calls, responses} = await mount(t, manager, [], [])
  const enabled = {...panel, version: 'v2', models: [general, {...extra, enabled: true}]}
  responses.push(panel, enabled, {...enabled, version: 'v3', defaultModelId: extra.id})
  click('管理工作台')
  click('模型管理')
  await flush()
  assert.equal(calls.at(-1)?.path, '/api/models')
  ui.getByText(/未计价部分仍可能收费/)
  const second = within(ui.getByRole('article', {name: extra.name}))
  second.getByText('费用未知')
  assert.equal(second.queryByRole('button', {name: '测试连接'}), null)
  change(ui.getByLabelText('搜索模型'), '专业')
  assert.equal(ui.queryByRole('article', {name: general.name}), null)
  click('启用模型')
  assert.equal(calls.length, 4)
  click('确认启用')
  await flush()
  assert.deepEqual(calls.at(-1), {path: '/api/models/specialist', method: 'POST',
    csrf: manager.csrf, data: {action: 'enable', version: 'v1'}})
  click('设为默认')
  click('确认设为默认')
  await flush()
  assert.deepEqual(calls.at(-1)?.data, {action: 'default', version: 'v2'})
  click('我的数字员工')
  click('创建数字员工')
  const select = ui.getByRole('combobox', {name: '对话模型'}) as HTMLSelectElement
  assert.equal(select.value, extra.id)
  assert.equal(select.options.length, 3)
})

test('总览按全部授权模型的调用数加权，搜索和展开明细只读已获取的用量', async t => {
  const {ui, click, calls, responses} = await mount(t, manager, [], [])
  const zero = {...extra, name: '零费用模型', calls: 2, metered: 2, priced: 2}
  const unknown = {...extra, id: 'unknown', name: '未估价模型', metered: 1, inputTokens: 19}
  const unused = {...extra, id: 'new', name: '暂无调用的模型', calls: 0}
  responses.push({...panel, models: [general, zero, unknown, unused]})
  click('管理工作台')
  click('模型管理')
  await flush()
  const summary = within(ui.getByRole('region', {name: '费用覆盖总览'}))
  const row = (name: string) => within(ui.getByRole('article', {name}))
  expectModelMetrics(summary, {'总调用': '13 次', '已计价': '6 次', '未计价': '7 次',
    '有用量，未计价': '4 次', '用量未核实': '3 次', '预估费用': '¥0.008'})
  summary.getByText('计价覆盖率 46.2%')
  summary.getByText(/近 30 个 UTC 自然日.*4 个已授权模型/)
  expectModelMetrics(row(general.name), {'总调用': '10 次', '已计价': '4 次', '未计价': '6 次',
    '有用量，未计价': '3 次', '用量未核实': '3 次'})
  row(general.name).getByText('计价覆盖率 40%')
  fireEvent.click(row(general.name).getByText('调用明细'))
  row(general.name).getByText(/失败 2 次 · 连接测试 1 次.*计入总调用/)
  expectModelMetrics(row(zero.name), {'预估费用': '¥0.00', '未计价': '0 次'})
  row(zero.name).getByText('已计价部分为零')
  expectModelMetrics(row(unknown.name), {'预估费用': '费用未知', '有用量，未计价': '1 次'})
  expectModelMetrics(row(unused.name), {'总调用': '0 次', '预估费用': '暂无'})
  row(unused.name).getByText('计价覆盖率 暂无')
  change(ui.getByLabelText('搜索模型'), '未估价')
  ui.getByText(/显示 1 个匹配模型，总览仍包含全部 4 个已授权模型/)
  assert.equal(ui.queryByRole('article', {name: general.name}), null)
  expectModelMetrics(summary, {'未计价': '7 次'})
  change(ui.getByLabelText('搜索模型'), '完全不匹配')
  ui.getByText('未找到匹配的模型')
  expectModelMetrics(summary, {'总调用': '13 次'})
  assert.deepEqual(calls.slice(3).map(({path, method}) => [method, path]), [['GET', '/api/models']])
})

test('成功调用也可能用量未核实，汇总不推断原因或免费', async t => {
  const {ui, click, calls, responses} = await mount(t, manager, [], [])
  responses.push({version: 'v1', models: [{...extra, calls: 8}]})
  click('管理工作台')
  click('模型管理')
  await flush()
  for (const view of [ui.getByRole('region', {name: '费用覆盖总览'}), ui.getByRole('article')]) {
    expectModelMetrics(within(view), {'用量未核实': '8 次', '预估费用': '费用未知', '有用量，未计价': '0 次'})
    assert.doesNotMatch(view.textContent!, /未返回用量|暂无 Token 用量/)
  }
  ui.getByText(/未返回或无法核实.*仍可能收费/)
  assert.equal(calls.length, 4)
})

test('费用筛选与搜索叠加，双缺口、停用模型和统计异常按最新列表区分', async t => {
  const {ui, click, calls, responses} = await mount(t, manager, [], [])
  const unpriced = {...extra, id: 'rate', name: '缺价格', metered: 1}
  const invalid = {...general, id: 'invalid', name: '异常', calls: Number.MAX_SAFE_INTEGER + 1}
  responses.push({...panel, models: [general, extra, unpriced, invalid, {...extra, id: 'unused', name: '未用', calls: 0}]})
  click('管理工作台')
  click('模型管理')
  await flush()
  const filter = () => ui.getByRole('combobox', {name: '按费用覆盖筛选'})
  const names = () => ui.queryAllByRole('article').map(row => row.getAttribute('aria-label'))
  change(filter(), '有用量，未计价')
  assert.deepEqual(names(), [general.name, unpriced.name])
  change(filter(), '用量未核实')
  assert.deepEqual(names(), [general.name, extra.name])
  change(ui.getByLabelText('搜索模型'), ' 专业 ')
  assert.deepEqual(names(), [extra.name])
  within(ui.getByRole('region', {name: '费用覆盖总览'})).getByText(/用量统计无法核对/)
  change(filter(), '统计异常')
  assert.deepEqual(names(), [])
  ui.getByText('未找到匹配的模型')
  click('显示全部模型')
  assert.equal(names().length, 5)
  assert.equal(document.activeElement, filter())
  change(filter(), '统计异常')
  assert.deepEqual(names(), [invalid.name])
  assert.equal(calls.length, 4)
  responses.push(panel)
  click('刷新')
  await flush()
  assert.deepEqual(names(), [])
  ui.getByText(/没有符合“统计异常”的模型/)
  expectModelMetrics(within(ui.getByRole('region', {name: '费用覆盖总览'})), {'总调用': '11 次'})
  assert.deepEqual(calls.slice(3).map(c => [c.method, c.path]), [['GET', '/api/models'], ['GET', '/api/models']])
})

test('缺字段或计数、金额矛盾时不生成总览，其他可核对模型照常展示', async t => {
  const {ui, click, calls, responses} = await mount(t, manager, [], [])
  responses.push({...panel, models: [{...general, metered: undefined, estimatedCny: 0.037},
    {...extra, id: 'conflict', name: '计数不一致', priced: 1},
    {...extra, id: 'invalid-cost', name: '金额不一致', estimatedCny: 1},
    {...extra, calls: 2, metered: 2, priced: 1, estimatedCny: 0.000001}]})
  click('管理工作台')
  click('模型管理')
  await flush()
  const summary = within(ui.getByRole('region', {name: '费用覆盖总览'}))
  summary.getByText('用量统计无法核对，请刷新后查看。')
  assert.equal(summary.queryByText('预估费用'), null)
  assert.equal(ui.queryByText(/NaN|¥0\.037/), null)
  assert.equal(ui.getAllByText(/用量统计无法核对/).length, 4)
  expectModelMetrics(within(ui.getByRole('article', {name: extra.name})), {'预估费用': '< ¥0.0001'})
  change(ui.getByLabelText('按费用覆盖筛选'), '统计异常')
  assert.equal(ui.getAllByRole('article').length, 3)
  change(ui.getByLabelText('按费用覆盖筛选'), '用量未核实')
  assert.equal(ui.queryAllByRole('article').length, 0)
  change(ui.getByLabelText('按费用覆盖筛选'), '有用量，未计价')
  assert.equal(ui.getByRole('article').getAttribute('aria-label'), extra.name)
  responses.push({version: 'fixed', models: [{...extra, calls: 0}]})
  click('刷新')
  await flush()
  const refreshed = within(ui.getByRole('region', {name: '费用覆盖总览'}))
  refreshed.getByText('计价覆盖率 暂无')
  expectModelMetrics(refreshed, {'总调用': '0 次', '预估费用': '暂无'})
  assert.equal(calls.slice(3).every(call => call.path === '/api/models' && call.method === 'GET'), true)
})

test('停用最后一个默认模型须先确认影响，停用后无法为员工静默选用其他模型', async t => {
  const {ui, click, calls, responses} = await mount(t, manager, [], [])
  responses.push(panel, {version: 'v2', models: [{...general, enabled: false}, extra]})
  click('管理工作台')
  click('模型管理')
  await flush()
  change(ui.getByLabelText('按费用覆盖筛选'), '有用量，未计价')
  click('停用')
  ui.getByText(/最后一个可用模型/)
  ui.getByText(/正在生成的回复可能中断/)
  ui.getByText(/不会自动替换/)
  click('取消')
  assert.equal(calls.length, 4)
  click('停用')
  click('确认停用')
  await flush()
  assert.deepEqual(calls.at(-1)?.data, {action: 'disable', version: 'v1'})
  const stopped = within(ui.getByRole('article', {name: general.name}))
  stopped.getByText('未启用')
  assert.equal(ui.queryByRole('article', {name: extra.name}), null)
  expectModelMetrics(within(ui.getByRole('region', {name: '费用覆盖总览'})), {'总调用': '11 次'})
  expectModelMetrics(stopped, {'总调用': '10 次', '已计价': '4 次', '未计价': '6 次'})
  click('我的数字员工')
  click('创建数字员工')
  assert.ok((ui.getByRole('button', {name: '创建'}) as HTMLButtonElement).disabled)
  assert.equal(ui.queryByRole('option', {name: general.name}), null)
})

for (const [action, confirm, initial] of [
  ['启用模型', '确认启用', panel],
  ['停用', '确认停用', panel],
  ['设为默认', '确认设为默认', {...panel, models: [general, {...extra, enabled: true}]}],
] as const) {
  for (const version of ['v1', 'v2']) {
    test('F1C 原配置不能证明写入成功 ' + action + version, async t => {
      const {ui, click, responses, calls} = await mount(t, manager, [], [])
      responses.push(initial, {...initial, version})
      click('管理工作台')
      click('模型管理')
      await flush()
      click(action)
      click(confirm)
      await flush()
      assert.equal(ui.queryByText(/ 已启用$| 已停用$| 已设为默认模型$/)?.textContent, undefined)
      assert.match(ui.getByRole('alert').textContent!, /未能确认更改结果/)
      assert.equal(ui.queryByRole('button', {name: action}), null)
      responses.push(initial)
      click('重试')
      await flush()
      ui.getByRole('button', {name: action})
      assert.deepEqual(calls.slice(3).map(c => c.method), ['GET', 'POST', 'GET'])
    })
  }
}

test('F1C 初读和多次刷新拒绝不可核对的目录，空名单和后续有效目录可用', async t => {
  const {ui, click, responses, calls} = await mount(t, manager, [], [])
  const invalid = [{}, {...panel, models: {}}, {...panel, version: ' '}, {...panel, version: 1},
    {...panel, defaultModelId: 'missing'}, {...panel, defaultModelId: extra.id},
    ...[null, {...extra, id: general.id}, {...extra, id: 'bad/id'}, {...extra, name: general.name},
      {...extra, name: {}}, {...extra, name: ' '}, {...extra, enabled: 'false'}, {...extra, protocol: 'unknown'}]
      .map(item => ({...panel, models: [general, item]}))]
  responses.push(...invalid, {version: 'empty', models: []}, panel)
  click('管理工作台')
  click('模型管理')
  for (const _ of invalid) {
    await flush()
    assert.match(ui.getByRole('alert').textContent!, /无法核对模型列表/)
    assert.equal(ui.queryByRole('article'), null)
    click('重试')
  }
  await flush()
  ui.getByText(/当前组织还没有获准使用的模型/)
  click('刷新')
  await flush()
  ui.getByRole('button', {name: '启用模型'})
  assert.ok(calls.slice(3).every(c => c.method === 'GET'))
})

const activated = {...extra, enabled: true}
const activation = {...panel, version: 'v2', models: [general, activated]}
for (const [reason, receipt] of [
  ['断线', new Error('连接中断')], ['缺版本', {...activation, version: undefined}],
  ['旧版本', {...activation, version: panel.version}], ['缺名单', {version: 'v2'}],
  ['缺目标', {...activation, models: [general]}], ['替换目标', {...activation, models: [general, {...activated, id: 'other'}]}],
  ['换名', {...activation, models: [general, {...activated, name: '新名称'}]}],
  ['协议变化', {...activation, models: [general, {...activated, protocol: 'messages'}]}],
  ['额外停用', {version: 'v2', models: [{...general, enabled: false}, activated]}],
  ['改默认', {...activation, defaultModelId: extra.id}], ['丢失默认', {...activation, defaultModelId: undefined}],
] as const) {
  test('F1C 启用未核实不污染员工选项 ' + reason, async t => {
    const {ui, click, responses, calls} = await mount(t, manager, [], [])
    responses.push(panel, receipt)
    click('管理工作台')
    click('模型管理')
    await flush()
    click('启用模型')
    click('确认启用')
    await flush()
    assert.match(ui.getByRole('alert').textContent!, /未能确认更改结果/)
    assert.deepEqual(calls.slice(3).map(c => c.method), ['GET', 'POST'])
    click('我的数字员工')
    click('创建数字员工')
    const choices = ui.getByRole('combobox', {name: '对话模型'}) as HTMLSelectElement
    assert.equal(choices.value, general.id)
    assert.equal(choices.options.length, 2)
  })
}

test('F1C 启用恢复部署默认，停用清空默认，再启用可以没有默认，用量变化独立展示', async t => {
  const {ui, click, responses} = await mount(t, manager, [], [])
  const stopped = {version: 'v1', models: [extra, general]}
  responses.push(stopped, {...activation, defaultModelId: extra.id, models: [{...activated, calls: 2}, general]},
    {...stopped, version: 'v3'}, {version: 'v4', models: [general, activated]})
  click('管理工作台')
  click('模型管理')
  await flush()
  const target = () => within(ui.getByRole('article', {name: extra.name}))
  for (const [action, confirm, status, preferred] of [
    ['启用模型', '确认启用', '已启用', true], ['停用', '确认停用', '已停用', false], ['启用模型', '确认启用', '已启用', false],
  ] as const) {
    fireEvent.click(target().getByRole('button', {name: action}))
    click(confirm)
    await flush()
    ui.getByText(extra.name + ' ' + status)
    if (preferred) target().getByText('默认')
    else assert.equal(ui.queryByText('默认'), null)
  }
})

test('F1C 停用默认不能自动改选，手动刷新后拒绝异常目录并保留最近核实的员工选项', async t => {
  const {ui, click, responses, calls} = await mount(t, manager, [], [])
  responses.push(activation, {version: 'v3', models: [{...general, enabled: false}, activated], defaultModelId: extra.id})
  click('管理工作台')
  click('模型管理')
  await flush()
  fireEvent.click(within(ui.getByRole('article', {name: general.name})).getByRole('button', {name: '停用'}))
  click('确认停用')
  await flush()
  assert.match(ui.getByRole('alert').textContent!, /未能确认更改结果/)
  responses.push({version: 'v4', models: [activated], defaultModelId: extra.id}, {...panel, version: null})
  click('重试')
  await flush()
  ui.getByRole('article', {name: extra.name})
  click('刷新')
  await flush()
  assert.match(ui.getByRole('alert').textContent!, /无法核对模型列表/)
  assert.deepEqual(calls.slice(3).map(c => c.method), ['GET', 'POST', 'GET', 'GET'])
  click('我的数字员工')
  click('创建数字员工')
  assert.equal((ui.getByRole('combobox', {name: '对话模型'}) as HTMLSelectElement).value, extra.id)
  assert.equal(ui.queryByRole('option', {name: general.name}), null)
})

test('F1C 写入中撤权，迟到的有效配置不能恢复管理界面或触发刷新', async t => {
  const {ui, click, responses, calls, poll} = await mount(t, manager, [], [])
  const late = Promise.withResolvers<typeof activation>()
  responses.push(panel, late.promise, denied('SESSION_CHANGED', 403))
  click('管理工作台')
  click('模型管理')
  await flush()
  click('启用模型')
  click('确认启用')
  await poll()
  const count = calls.length
  late.resolve(activation)
  await flush()
  ui.getByText('登录团队工作台')
  assert.equal(ui.queryByText(extra.name + ' 已启用'), null)
  assert.equal(calls.length, count)
})

async function recheckModels(view: Awaited<ReturnType<typeof mount>>, next: unknown, revision = '2') {
  const {ui, responses, poll} = view
  const pending = Promise.withResolvers<typeof employees>()
  responses.push({revision, models: manager.models}, pending.promise, [], next)
  await poll()
  ui.getByText('正在核对访问权限…')
  assert.equal(ui.queryByRole('dialog'), null)
  assert.equal(ui.queryByText(/可能已计费|连接正常|未能确认更改结果|专业分析 已启用|上次操作/), null)
  pending.resolve([])
  await flush()
}

for (const probe of [true, false]) {
  for (const outcome of ['异常回执', '在途', '明确成功']) {
    test('F1C 异步核权保留反馈 ' + (probe ? '测试连接' : '启用') + outcome, async t => {
      const view = await mount(t, manager, [], [])
      const {ui, click, responses, calls} = view
      const late = Promise.withResolvers<unknown>()
      const success = probe ? {totalMs: 12} : activation
      responses.push(panel, outcome === '在途' ? late.promise : outcome === '明确成功' ? success : {})
      if (probe && outcome === '明确成功') responses.push(panel)
      click('管理工作台')
      click('模型管理')
      await flush()
      click(probe ? '测试连接' : '启用模型')
      click(probe ? '确认测试' : '确认启用')
      await flush()
      const expected = outcome === '明确成功' ? probe ? /连接正常.*12 ms/ : /专业分析 已启用/
        : probe ? /未能确认测试结果.*可能已计费/ : /未能确认更改结果/
      if (outcome === '在途') ui.getByRole('dialog')
      else assert.match(ui.container.textContent!, expected)
      await recheckModels(view, panel)
      ui.getByRole('button', {name: '启用模型'})
      assert.match(ui.container.textContent!, expected)
      ui.getByText(/上次操作/)
      assert.equal(calls.filter(c => c.method === 'POST').length, 1)
      responses.push(panel)
      click('刷新')
      await flush()
      assert.equal(calls.at(-1)?.method, 'GET')
      assert.equal(calls.filter(c => c.method === 'POST').length, 1)
      assert.match(ui.getByText(/上次操作/).textContent!, expected)
      if (outcome === '在途') {
        responses.push({totalMs: 27}, panel)
        click('测试连接')
        click('确认测试')
        await flush()
        const count = calls.length
        late.resolve(success)
        await flush()
        ui.getByText(/连接正常.*27 ms/)
        assert.equal(ui.queryByText(/12 ms|专业分析 已启用|可能已计费/), null)
        assert.equal(calls.length, count)
      }
    })
  }
}

for (const reset of ['离开', '退出', '会话失效', '目录拒绝', '目标移除', '关闭提示']) {
  test('F1C 核权后清除反馈 ' + reset, async t => {
    const view = await mount(t, manager, [], [])
    const {ui, click, responses, calls, poll} = view
    responses.push(panel, denied('PROBE_USED', 409))
    click('管理工作台')
    click('模型管理')
    await flush()
    click('测试连接')
    click('确认测试')
    await flush()
    ui.getByText(/此测试已受理，可能已计费/)
    const next = Promise.withResolvers<unknown>()
    await recheckModels(view, next.promise)
    ui.getByText('正在读取模型列表…')
    assert.equal(ui.queryByText(/可能已计费/), null)
    next.resolve(reset === '目录拒绝' ? denied('FORBIDDEN', 403)
      : reset === '目标移除' ? {version: 'restricted', models: [extra]} : panel)
    await flush()
    if (reset === '目录拒绝' || reset === '目标移除') {
      assert.equal(ui.queryByText(/可能已计费|通用问答/), null)
      responses.push(panel)
      click('刷新')
    } else {
      ui.getByText(/上次操作.*可能已计费/)
      if (reset === '关闭提示') {
        click('关闭上次操作提示')
        await recheckModels(view, panel, '3')
      } else {
        if (reset === '离开') click('我的数字员工')
        else {
          if (reset === '退出') {
            responses.push({ok: true})
            click('退出登录')
            await flush()
          } else {
            responses.push(denied('SESSION_CHANGED', 403))
            await poll()
          }
          ui.getByText('登录团队工作台')
          responses.push({ok: true}, {...manager, csrf: 'next'}, [], [])
          change(ui.getByLabelText('组织标识'), 'example')
          change(ui.getByLabelText('账号'), 'operator')
          change(ui.getByLabelText('密码'), 'synthetic')
          click('登录')
          await flush()
          click('管理工作台')
        }
        responses.push(panel)
        click('模型管理')
      }
    }
    await flush()
    ui.getByRole('button', {name: '测试连接'})
    assert.equal(ui.queryByText(/上次操作|可能已计费/), null)
    assert.equal(calls.filter(c => c.path.endsWith('/probe')).length, 1)
  })
}

test('连接测试须确认费用，成功后仅重读用量，不提交对话内容', async t => {
  const {ui, click, responses, calls} = await mount(t, manager, employees, [])
  responses.push(panel, {firstTextMs: 12, totalMs: 75}, panel)
  click('管理工作台')
  click('模型管理')
  await flush()
  click('测试连接')
  ui.getByText(/可能产生费用/)
  assert.equal(calls.length, 4)
  click('确认测试')
  await flush()
  const probe = calls.at(-2)!
  assert.equal(probe.path, '/api/models/general/probe')
  assert.equal(probe.method, 'POST')
  assert.equal(probe.csrf, manager.csrf)
  const data = probe.data as {version: string; requestId: string}
  assert.ok(data.requestId)
  assert.deepEqual(data, {version: 'v1', requestId: data.requestId})
  assert.equal(calls.at(-1)?.method, 'GET')
  ui.getByText(/首段 12 ms，总耗时 75 ms/)
})

for (const [action, confirm, response] of [
  ['测试连接', '确认测试', new Error('连接中断')],
  ['启用模型', '确认启用', denied('MODEL_CONFLICT', 409)],
] as const) {
  test(action + '结果未知或配置冲突时重新读取，不重放写入或计费请求', async t => {
    const {ui, click, responses, calls} = await mount(t, manager, employees, [])
    responses.push(panel, response, panel)
    click('管理工作台')
    click('模型管理')
    await flush()
    click(action)
    click(confirm)
    await flush()
    assert.equal(ui.queryByRole('article', {name: general.name}), null)
    ui.getByRole('alert')
    click('重试')
    await flush()
    ui.getByRole('article', {name: general.name})
    assert.equal(calls.filter(call => call.method === 'POST').length, 1)
    assert.equal(calls.at(-1)?.method, 'GET')
  })
}

for (const receipt of [{}, {totalMs: 1, firstTextMs: 2}, {totalMs: -1}, {totalMs: 0.5},
  {totalMs: '1'}, {totalMs: 2 ** 53}, {totalMs: 1, firstTextMs: null}, {totalMs: 1, firstTextMs: -1},
  {totalMs: 1, firstTextMs: 0.5}]) {
  test('F1B 无法确认连接 ' + JSON.stringify(receipt), async t => {
    const {ui, click, responses, calls} = await mount(t, manager, [], [])
    responses.push(panel, receipt)
    click('管理工作台')
    click('模型管理')
    await flush()
    click('测试连接')
    click('确认测试')
    await flush()
    assert.equal(ui.queryByText(/连接正常/)?.textContent, undefined)
    assert.match(ui.getByRole('alert').textContent!, /可能.*计费.*核对用量.*不能证明本次测试成功/)
    responses.push(panel)
    click('重试')
    await flush()
    assert.deepEqual(calls.slice(4).map(c => c.method), ['POST', 'GET'])
  })
}

test('F1B 首段可省略，零毫秒及与总耗时相等均有效', async t => {
  const {ui, click, responses} = await mount(t, manager, [], [])
  responses.push(panel, {totalMs: 0}, panel, {totalMs: 0, firstTextMs: 0}, panel)
  click('管理工作台')
  click('模型管理')
  await flush()
  for (const expected of [/连接正常，总耗时 0 ms/, /首段 0 ms，总耗时 0 ms/]) {
    click('测试连接')
    click('确认测试')
    await flush()
    ui.getByText(expected)
  }
})

for (const action of ['读取', '启用模型', '测试连接']) {
  test('F1B 等待超时后只读恢复，忽略迟到结果 ' + action, async t => {
    const {ui, click, responses, calls} = await mount(t, manager, [], [])
    const late = Promise.withResolvers<unknown>()
    t.mock.timers.enable({apis: ['setTimeout']})
    if (action !== '读取') responses.push(panel)
    responses.push(late.promise)
    click('管理工作台')
    click('模型管理')
    await flush()
    if (action !== '读取') {
      click(action)
      click(action === '测试连接' ? '确认测试' : '确认启用')
      await flush()
    }
    if (action === '测试连接') {
      act(() => t.mock.timers.tick(75_000))
      await flush()
      ui.getByRole('dialog')
    }
    act(() => t.mock.timers.tick(15_000))
    await flush()
    const alert = ui.getByRole('alert').textContent!
    assert.match(alert, /等待超时/)
    if (action === '测试连接') assert.match(alert, /可能已计费.*不能证明本次测试成功/)
    assert.equal(ui.queryByRole('dialog'), null)
    responses.push({...panel, models: [general]})
    click('重试')
    await flush()
    late.resolve(action === '测试连接' ? {totalMs: 1} : activation)
    await flush()
    ui.getByRole('article', {name: general.name})
    assert.equal(ui.queryByRole('article', {name: extra.name}), null)
    assert.equal(ui.queryByText(/连接正常| 已启用$/), null)
    assert.deepEqual(calls.slice(3).map(c => c.method), action === '读取' ? ['GET', 'GET'] : ['GET', 'POST', 'GET'])
  })
}

for (const leave of ['离开页面', '失去权限']) {
  test('F1B 测试中' + leave + '，迟到的成功不显示也不刷新', async t => {
    const {ui, click, responses, calls, poll} = await mount(t, manager, [], [])
    const late = Promise.withResolvers<{totalMs: number}>()
    responses.push(panel, late.promise)
    click('管理工作台')
    click('模型管理')
    await flush()
    click('测试连接')
    click('确认测试')
    if (leave === '失去权限') {
      responses.push(denied('SESSION_CHANGED', 403))
      await poll()
      ui.getByText('登录团队工作台')
    } else {
      click('我的数字员工')
      responses.push(panel)
      click('模型管理')
      await flush()
    }
    const before = calls.length
    late.resolve({totalMs: 1})
    await flush()
    assert.equal(ui.queryByText(/连接正常/), null)
    assert.equal(calls.length, before)
  })
}

test('同组织测试过于频繁时提示等待，列表刷新不触发新测试', async t => {
  const {ui, click, responses, calls} = await mount(t, manager, employees, [])
  responses.push(panel, denied('PROBE_LIMIT', 429), panel)
  click('管理工作台')
  click('模型管理')
  await flush()
  click('测试连接')
  click('确认测试')
  await flush()
  assert.match(ui.getByRole('alert').textContent!, /30 秒.*重试只会刷新列表/)
  click('重试')
  await flush()
  assert.equal(calls.filter(call => call.path.endsWith('/probe')).length, 1)
})

test('管理权限失效时立即隐藏用量，未确认的测试不会发出', async t => {
  const {ui, click, responses, calls, poll} = await mount(t, manager, employees, [])
  responses.push(panel, denied('SESSION_CHANGED', 403))
  click('管理工作台')
  click('模型管理')
  await flush()
  click('测试连接')
  await poll()
  assert.equal(ui.queryByRole('dialog'), null)
  assert.equal(ui.queryByText('预估费用'), null)
  ui.getByText('登录团队工作台')
  assert.equal(calls.some(call => call.path.endsWith('/probe')), false)
})

test('撤权且切换到另一组织后，原组织延迟返回的用量不可见', async t => {
  const {ui, click, responses, calls, signals, poll} = await mount(t, manager, [], [])
  const late = Promise.withResolvers<typeof panel>()
  responses.push(panel)
  click('管理工作台')
  click('模型管理')
  await flush()
  ui.getByText('计价覆盖率 36.4%')
  responses.push(late.promise, denied('SESSION_CHANGED', 403))
  click('刷新')
  const oldRead = signals.at(-1)!
  assert.equal(ui.queryByRole('region', {name: '费用覆盖总览'}), null)
  await poll()
  assert.ok(oldRead.aborted)
  const south = {...manager, organization: 'south', csrf: 'south-token'}
  const model = {...general, name: '南区政策', calls: 1, metered: 1, priced: 1, failures: 0, probes: 0}
  responses.push({ok: true}, south, [], [], {version: 'south-v1', models: [model]})
  change(ui.getByLabelText('组织标识'), 'south')
  change(ui.getByLabelText('账号'), 'operator')
  change(ui.getByLabelText('密码'), 'synthetic')
  click('登录')
  await flush()
  click('管理工作台')
  click('模型管理')
  await flush()
  late.resolve(panel)
  await flush()
  expectModelMetrics(within(ui.getByRole('region', {name: '费用覆盖总览'})), {'总调用': '1 次', '未计价': '0 次'})
  ui.getByRole('article', {name: model.name})
  assert.equal(ui.queryByRole('article', {name: general.name}), null)
  assert.deepEqual(calls.filter(call => call.path.startsWith('/api/models')).map(call => [call.method, call.csrf]),
    [['GET', manager.csrf], ['GET', manager.csrf], ['GET', south.csrf]])
})

test('个人备忘经明确选择才写入草稿，不自动发出，切换员工不会串用', async t => {
  const {ui,click,calls,responses,input} = await mount(t,{...team,userId:'me'},employees,[])
  change(input(),'核对材料')
  click('添加对话资料')
  const book = {notes:[{id:'first',title:'合成代号',text:'仅供本次使用',version:'a'}],events:[]}
  responses.push(book)
  click('个人备忘')
  await flush()
  change(ui.getByLabelText(/我的备忘/),'first')
  assert.equal(input().value,'核对材料')
  responses.push(book)
  click('放入输入框')
  assert.equal(input().value,'核对材料')
  await flush()
  assert.equal(input().value,'核对材料\n\n仅供本次使用')
  change(ui.getByLabelText('切换数字员工'),'it')
  assert.equal(input().value,'')
  assert.deepEqual(calls.map(r=>r.path),['/api/session','/api/employees','/api/conversations','/api/personal','/api/personal'])
  assert.deepEqual(calls.slice(-2).map(r=>r.method),['GET','GET'])
})

test('负责人搜索正文、确认整份替换，修改后须重新确认，响应丢失后先核对再用旧编号重试', async t => {
  const {ui, click, calls, responses} = await mount(t, team, roster, [])
  const next = {...source, id: 'v2', content: '新口径', edition: 2, revisedAt: '2026-12-11T00:00:00Z'}
  responses.push([source], new Error('中断'), {revision:'1'}, roster, [], [source],
    {state:'draft',base:{id:'s',generation:1,revision:2}}, {revision:'2'}, roster, [], [next])
  click('管理工作台')
  click('员工知识库')
  await flush()
  change(ui.getByLabelText('搜索知识库'), '不匹配')
  ui.getByText('未找到匹配的资料')
  change(ui.getByLabelText('搜索知识库'), '双方')
  click('更新版本')
  const modal = within(ui.getByRole('dialog', {name: '更新知识版本'}))
  const body = modal.getByLabelText('新版正文') as HTMLTextAreaElement
  assert.equal(body.value, source.content)
  const submit = modal.getByRole('button', {name: '保存换版草稿'}) as HTMLButtonElement
  assert.equal(submit.disabled, true)
  change(body, '临时')
  fireEvent.click(modal.getByRole('checkbox'))
  change(body, next.content)
  assert.equal(submit.disabled, true)
  fireEvent.click(modal.getByRole('checkbox'))
  click('保存换版草稿')
  await flush()
  modal.getByRole('alert')
  const prior = calls.at(-1)
  assert.equal(prior?.path, '/api/employees/it/knowledge/s')
  assert.equal(prior.method, 'PATCH')
  assert.deepEqual(prior.data, {title: source.title, content: next.content,intent:'draft',base:JSON.stringify({id:'s',generation:1,revision:1})})
  assert.ok(!ui.queryByRole('button', {name: '保存换版草稿'}))
  click('返回知识库核对草稿')
  await flush()
  assert.equal(calls.at(-1)?.method, 'GET')
  ui.getByText(source.content)
  click('更新版本')
  change(ui.getByLabelText('新版正文'), next.content)
  fireEvent.click(ui.getByRole('checkbox'))
  click('保存换版草稿')
  await flush()
  assert.deepEqual(calls.at(-5), prior)
  ui.getByText('第 2 版')
  assert.equal(ui.queryByText(source.content), null)
})

test('多段换版预览后提交原文件，遇到旧版本拒绝时不能覆盖新内容', async t => {
  const {ui, click, calls, responses} = await mount(t)
  const parts = ['第一段', '第二段'].map((content, i) => ({id: 'p' + i, documentId: 'p0', content,
    title: source.title + ' · ' + (i + 1) + '/2'}))
  responses.push(parts, {title: '上传文件', sections: ['替换内容']}, denied('KNOWLEDGE_CHANGED', 409), [source])
  click('管理工作台')
  click('员工知识库')
  await flush()
  click('更新版本')
  const modal = within(ui.getByRole('dialog', {name: '更新知识版本'}))
  assert.equal(modal.queryByLabelText('新版正文'), null)
  fireEvent.change(modal.getByLabelText('选择文件'), {target: {files: [new win.File(['demo'], 'v2.txt')]}})
  assert.equal((await modal.findByLabelText('资料标题') as HTMLInputElement).value, source.title)
  modal.getByText('替换内容')
  fireEvent.click(modal.getByRole('checkbox'))
  click('保存换版草稿')
  await flush()
  assert.equal(calls.at(-1)?.path, '/api/employees/er/knowledge/p0/replace')
  assert.deepEqual(calls.at(-1)?.data, {title: source.title, filename: 'v2.txt', base64: 'ZGVtbw==',intent:'draft',base:JSON.stringify({id:'p0',generation:1,revision:1})})
  assert.equal(ui.queryByRole('button', {name: '保存换版草稿'}), null)
  click('重新读取知识库')
  await flush()
  assert.ok(!ui.queryByText(/草稿已保存/))
  assert.equal(ui.queryByRole('dialog'), null)
  assert.equal(ui.queryByText('第一段'), null)
  ui.getByText(source.content)
})

const travel = {subject:'差旅报销',relation:'governedBy',object:'差旅办法',quote:'差旅报销执行差旅办法。',aliases:['出差报账']}
const receipts = {subject:'差旅办法',relation:'requires',object:'发票',quote:'差旅办法要求提交发票。',aliases:[]}
const marked = {...source, title:'差旅规范', content:travel.quote, graph:{version:1, facts:[travel]}}

test('从文档第二段标注事实，逐字校验、清单确认并向首段保存标注草稿，读取新版本后本地试查两段依据', async t=>{
  const {ui,click,calls,responses,poll} = await mount(t,team,roster,[])
  const parts = ['演练样本',travel.quote].map((content,i)=>({
    id:'p'+i,documentId:'p0',title:'差旅规范 · '+(i+1)+'/2',content,
  }))
  const updated = [
    {...parts[0],id:'new',documentId:'new',edition:2},
    {...parts[1],id:'new-one',documentId:'new',edition:2,graph:marked.graph},
  ]
  const other = {id:'other',title:'报销材料',content:receipts.quote,graph:{version:1,facts:[receipts]}}
  responses.push(parts, updated, {revision:'2'}, roster, [], [...updated,other])
  click('管理工作台')
  click('员工知识库')
  await flush()
  click('标注事实')
  const modal = within(ui.getByRole('dialog',{name:'标注知识图谱'}))
  change(modal.getByLabelText('主体 · 事项'),travel.subject)
  change(modal.getByLabelText('客体 · 制度'),travel.object)
  change(modal.getByLabelText('主体别名（选填）'),travel.aliases[0])
  change(modal.getByLabelText('证据原句'),travel.quote)
  click('加入清单')
  modal.getByRole('alert')
  change(modal.getByLabelText('证据段落'),'2')
  assert.equal((modal.getByLabelText('证据原句') as HTMLTextAreaElement).value,'')
  const raw = modal.getByLabelText('本段原文') as HTMLTextAreaElement
  raw.setSelectionRange(0,raw.value.length)
  click('引用选中文字')
  click('加入清单')
  assert.equal(calls.length,4)
  assert.equal((modal.getByRole('button',{name:'保存标注草稿'}) as HTMLButtonElement).disabled,true)
  fireEvent.click(modal.getByRole('checkbox'))
  click('保存标注草稿')
  await flush()
  const publication = calls.find(c => c.path === '/api/employees/it/knowledge/p0/graph')
  assert.equal(publication?.method,'POST')
  assert.deepEqual(publication.data,{intent:'draft',base:JSON.stringify({id:'p0',generation:1,revision:1}),graph:{version:1,confirmed:true,facts:[{part:2,...travel}]}})
  assert.deepEqual(calls.slice(-4).map(c => c.path),['/api/access','/api/employees','/api/conversations','/api/employees/it/knowledge/library'])
  assert.equal(calls.at(-1)?.method,'GET')
  click('知识图谱')
  const graph = within(ui.getByRole('region',{name:'知识图谱'}))
  change(graph.getByLabelText('证据链试查'),'出差报账需要什么材料？')
  graph.getByText(travel.quote)
  graph.getByText(receipts.quote)
  change(graph.getByLabelText('证据链试查'),'无关事项')
  assert.equal(graph.queryByText(travel.quote),null)
  graph.getByText(/没有匹配的关系/)
  assert.equal(calls.length,9)
  responses.push({revision:'2'})
  await poll()
  assert.equal(calls.length,10)
  assert.equal((graph.getByLabelText('证据链试查') as HTMLInputElement).value,'无关事项')
})

test('修改清单后原确认失效，取消换版不会清除图谱，整份清空须重新确认', async t=>{
  const {ui,click,calls,responses} = await mount(t)
  responses.push([marked],[source],[source])
  click('管理工作台')
  click('员工知识库')
  await flush()
  click('更新版本')
  ui.getByText(/换版将清除本资料全部图谱标注/)
  click('取消')
  click('管理标注')
  const modal = within(ui.getByRole('dialog'))
  click('清空标注')
  fireEvent.click(modal.getByRole('checkbox'))
  click('撤销本次修改')
  click('移除')
  assert.equal((modal.getByRole('button',{name:'保存清空草稿'}) as HTMLButtonElement).disabled,true)
  assert.equal(calls.length,4)
  fireEvent.click(modal.getByRole('checkbox'))
  click('保存清空草稿')
  await flush()
  assert.deepEqual((calls.at(-2)?.data as {graph:unknown}).graph,{version:1,confirmed:true,facts:[]})
  assert.equal(ui.queryByRole('button',{name:'管理标注'}),null)
  ui.getByRole('button',{name:'标注事实'})
})

test('更改图谱响应丢失后手动重试，旧版本冲突不再提交，刷新丢弃旧标注',async t=>{
  const {ui,click,calls,responses} = await mount(t)
  responses.push([marked],new Error('网络中断'),denied('KNOWLEDGE_CHANGED',409),[source])
  click('管理工作台')
  click('员工知识库')
  await flush()
  click('管理标注')
  click('编辑')
  change(ui.getByLabelText('主体别名（选填）'),'出差申请')
  click('保存到清单')
  fireEvent.click(ui.getByRole('checkbox'))
  click('保存标注草稿')
  await flush()
  ui.getByRole('alert')
  const first = calls.at(-1)
  click('保存标注草稿')
  await flush()
  assert.deepEqual(calls.at(-1),first)
  assert.equal(ui.queryByRole('button',{name:'保存标注草稿'}),null)
  click('重新读取知识库')
  await flush()
  assert.equal(ui.queryByRole('dialog'),null)
  assert.equal(ui.queryByText(travel.quote),null)
  assert.equal(calls.length,7)
})

test('证据超过三段不截断展示，切换员工后重置图谱和试查',async t=>{
  const {ui,click,calls,responses}=await mount(t)
  responses.push(Array.from({length:4},(_,i)=>({...marked,id:'s'+i})),[source])
  click('管理工作台')
  click('员工知识库')
  await flush()
  click('知识图谱')
  change(ui.getByLabelText('证据链试查'),'出差报账依据哪项制度？')
  const graph=within(ui.getByRole('region',{name:'知识图谱'}))
  graph.getByText(/涉及的资料较多/)
  assert.equal(graph.queryByText(travel.quote),null)
  change(ui.getByLabelText('选择数字员工'),employees[1].id)
  await flush()
  assert.equal(calls.at(-1)?.path,'/api/employees/it/knowledge/library')
  assert.equal(ui.queryByLabelText('证据链试查'),null)
  assert.equal(ui.queryByText(travel.quote),null)
  click('知识图谱')
  ui.getByText(/从一句原文开始/)
})

test('按本体切换关系后对应主体和客体类型同时变化，重复事实不可入清单',async t=>{
  const {ui,click,calls,responses}=await mount(t)
  responses.push([{...source,content:receipts.quote,graph:{version:1,facts:[receipts]}}])
  click('管理工作台')
  click('员工知识库')
  await flush()
  click('管理标注')
  click('新增事实')
  change(ui.getByLabelText('关系'),'requires')
  change(ui.getByLabelText('主体 · 制度'),receipts.subject)
  change(ui.getByLabelText('客体 · 材料'),receipts.object)
  change(ui.getByLabelText('证据原句'),receipts.quote)
  click('加入清单')
  assert.match(ui.getByRole('alert').textContent!,/重复/)
  click('取消编辑')
  assert.equal(ui.queryByRole('checkbox'),null)
  assert.equal(calls.length,4)
})

test('图谱适用范围须见于原文，同段事实同步更新，单改范围和清空都须确认',async t => {
  const {ui,click,calls,responses} = await mount(t)
  const scope = '北京分公司'
  const facts = [travel,receipts]
  const doc = {...source,content:scope + '规定。' + travel.quote + receipts.quote,graph:{version:1,facts}}
  const tagged = {...doc,id:'new',graph:{version:1,facts:facts.map(f => ({...f,scope}))}}
  responses.push([doc],[tagged],[tagged],[doc],[doc])
  click('管理工作台')
  click('员工知识库')
  await flush()
  const edit = () => fireEvent.click(ui.getAllByRole('button',{name:'编辑'})[0])
  const field = () => ui.getByLabelText('适用范围（选填）') as HTMLInputElement
  click('管理标注')
  edit()
  change(field(),'上海分公司')
  click('保存到清单')
  ui.getByRole('alert')
  assert.equal(calls.length,4)
  change(field(),scope)
  ui.getByText(/同步修改本段另外 1 条事实/)
  click('保存到清单')
  assert.equal(ui.getAllByText('适用范围 · 北京分公司').length,2)
  assert.equal((ui.getByRole('button',{name:'保存标注草稿'}) as HTMLButtonElement).disabled,true)
  click('新增事实')
  assert.equal(field().value,scope)
  click('取消编辑')
  fireEvent.click(ui.getByRole('checkbox'))
  click('保存标注草稿')
  await flush()
  assert.deepEqual((calls.at(-2)?.data as {graph:unknown}).graph,{version:1,confirmed:true,facts:facts.map(f => ({part:1,...f,scope}))})
  click('管理标注')
  edit()
  change(field(),'')
  ui.getByText(/同步清除本段另外 1 条事实/)
  click('保存到清单')
  assert.equal(ui.queryByText('适用范围 · 北京分公司'),null)
  fireEvent.click(ui.getByRole('checkbox'))
  click('保存标注草稿')
  await flush()
  assert.deepEqual((calls.at(-2)?.data as {graph:unknown}).graph,{version:1,confirmed:true,facts:facts.map(f => ({part:1,...f}))})
})

test('图谱试查同名制度先选范围，保留原问题，只展示所选范围的两段依据',async t => {
  const {ui,click,calls,responses} = await mount(t)
  const scopes = ['北京分公司','上海分公司']
  responses.push(scopes.flatMap(scope => [travel,receipts].map(f => {
    const quote = scope + f.quote
    return {...source,id:quote,content:quote,graph:{version:1,facts:[{...f,scope,quote}]}}
  })))
  click('管理工作台')
  click('员工知识库')
  await flush()
  click('知识图谱')
  const graph = within(ui.getByRole('region',{name:'知识图谱'}))
  const input = graph.getByLabelText('证据链试查') as HTMLInputElement
  const question = '出差报账需要什么材料？'
  change(input,question)
  graph.getByText(/请选择适用范围/)
  graph.getByRole('button',{name:scopes[1]})
  assert.equal(graph.queryByText(scopes[0] + travel.quote),null)
  click(scopes[0])
  assert.equal(input.value,'【范围：北京分公司】' + question)
  assert.equal(document.activeElement,input)
  for (const fact of [travel,receipts]) {
    graph.getByText(scopes[0] + fact.quote)
    assert.equal(graph.queryByText(scopes[1] + fact.quote),null)
  }
  change(input,'【范围：杭州分公司】' + question)
  graph.getByText(/未找到该范围的完整依据/)
  assert.equal(graph.queryByText(scopes[0] + travel.quote),null)
  assert.equal(calls.length,4)
})

test('图谱试查范围超限不截断候选，手动指定完整范围可继续',async t => {
  const {ui,click,responses} = await mount(t)
  responses.push(Array.from({length:13},(_,i) => {
    const scope = '第' + i + '分公司'
    return {...source,id:scope,content:scope + travel.quote,graph:{version:1,facts:[{...travel,scope}]}}
  }))
  click('管理工作台')
  click('员工知识库')
  await flush()
  click('知识图谱')
  const graph = within(ui.getByRole('region',{name:'知识图谱'}))
  const input = graph.getByLabelText('证据链试查')
  change(input,'出差报账依据哪项制度？')
  graph.getByText(/匹配的适用范围较多/)
  assert.equal(graph.queryByRole('group',{name:'选择适用范围'}),null)
  change(input,'【范围：第12分公司】出差报账依据哪项制度？')
  graph.getByText('适用范围 · 第12分公司')
})

test('图谱范围随授权刷新清除，仍可编辑原问题',async t => {
  const {ui,click,responses,input,enter,poll} = await mount(t,team,roster,[])
  const question = '出差报账需要什么材料？'
  responses.push(Response.json({error:{code:'KNOWLEDGE_AMBIGUOUS',message:'请选择适用范围。',
    scopes:['北京分公司']}},{status:409}),{revision:'2'},roster,[])
  change(input(),question)
  enter()
  await flush()
  ui.getByRole('button',{name:'北京分公司'})
  await poll()
  assert.equal(ui.queryByText('北京分公司'),null)
  click('补充问题')
  assert.equal(input().value,question)
})

test('图谱范围加入草稿后超长时不截断或发送问题',async t => {
  const {ui,click,responses,calls,input,enter} = await mount(t)
  const question = '出差报账需要什么材料？'.padStart(4000,'甲')
  responses.push(Response.json({error:{code:'KNOWLEDGE_AMBIGUOUS',message:'请选择适用范围。',
    scopes:['北京分公司']}},{status:409}))
  change(input(),question)
  enter()
  await flush()
  click('北京分公司')
  assert.equal(input().value,'【范围：北京分公司】' + question)
  ui.getByText(/请缩短问题/)
  assert.equal((ui.getByRole('button',{name:'发送'}) as HTMLButtonElement).disabled,true)
  enter()
  assert.equal(calls.length,4)
})

test('图谱实体标识可复用同类型标识，支持自定义，切换类型时清除旧值', async t => {
  const {ui,click,calls,responses} = await mount(t)
  const rule = {...travel,subjectId:'event-a',objectId:'travel-policy'}
  const doc = {...source,content:receipts.quote}
  const saved = {...receipts,subjectId:'travel-policy',objectId:'invoice-a'}
  const updated = {...doc,id:'updated',graph:{version:1,facts:[saved]}}
  responses.push([doc,{...marked,id:'linked',graph:{version:1,facts:[rule]}}],[updated],[updated])
  click('管理工作台')
  click('员工知识库')
  await flush()
  click('标注事实')
  const modal = within(ui.getByRole('dialog'))
  fireEvent.click(modal.getByText('实体标识'))
  const field = (label:string) => modal.getByLabelText(label) as HTMLInputElement
  change(field('主体标识 · 事项'),'event-a')
  change(modal.getByLabelText('关系'),'requires')
  const subject = field('主体标识 · 制度')
  assert.equal(subject.value,'')
  const candidates = document.getElementById(subject.getAttribute('list')!) as HTMLDataListElement
  assert.deepEqual(Array.from(candidates.options,o => [o.value,o.label]),[['travel-policy','差旅办法']])
  change(subject,'travel-policy')
  change(field('客体标识 · 材料'),'Invalid ID')
  change(field('主体 · 制度'),receipts.subject)
  change(field('客体 · 材料'),receipts.object)
  change(modal.getByLabelText('证据原句'),receipts.quote)
  click('加入清单')
  modal.getByRole('alert')
  assert.equal(calls.length,4)
  change(field('客体标识 · 材料'),'invoice-a')
  click('加入清单')
  modal.getByText('travel-policy')
  modal.getByText('invoice-a')
  fireEvent.click(modal.getByRole('checkbox'))
  click('保存标注草稿')
  await flush()
  assert.deepEqual((calls.at(-2)?.data as {graph:unknown}).graph,{version:1,confirmed:true,facts:[{part:1,...saved}]})
})

test('图谱同段适用条件可批改或清空，日期倒置、缺组优先级、原文缺失均拒绝', async t => {
  const {ui,click,calls,responses} = await mount(t)
  const facts = [travel,receipts]
  const policy = {from:'2026-01-01',until:'2026-12-31',region:'北京',company:'星桥科技',people:'正式员工',
    slot:'travel-a',priority:0}
  const doc = {...source,content:'星桥科技北京正式员工。' + travel.quote + receipts.quote,graph:{version:1,facts}}
  const tagged = {...doc,id:'tagged',graph:{version:1,facts:facts.map(f => ({...f,policy}))}}
  responses.push([doc],[tagged],[tagged],[doc],[doc])
  click('管理工作台')
  click('员工知识库')
  await flush()
  function edit() {
    click('管理标注')
    const modal = within(ui.getByRole('dialog'))
    fireEvent.click(modal.getAllByRole('button',{name:'编辑'})[0])
    fireEvent.click(modal.getByText('生效日期与适用条件'))
    return modal
  }
  const modal = edit()
  const fill = (name:string,value:string) => change(modal.getByLabelText(name),value)
  fill('生效日期',policy.from)
  fill('截止日期','2025-12-31')
  click('保存到清单')
  modal.getByRole('alert')
  fill('截止日期',policy.until)
  fill('地区','上海')
  click('保存到清单')
  modal.getByRole('alert')
  fill('地区',policy.region)
  fill('法人主体',policy.company)
  fill('人员类别',policy.people)
  fill('优先级','0')
  click('保存到清单')
  modal.getByRole('alert')
  fill('互斥规则组',policy.slot)
  modal.getByText(/同步修改本段另外 1 条事实的日期与适用条件/)
  assert.equal(calls.length,4)
  click('保存到清单')
  assert.equal(modal.getAllByText('2026-01-01 至 2026-12-31').length,2)
  assert.equal(modal.getAllByText('互斥组 · travel-a · 优先级 0').length,2)
  fireEvent.click(modal.getByRole('checkbox'))
  click('保存标注草稿')
  await flush()
  assert.deepEqual((calls.at(-2)?.data as {graph:unknown}).graph,{version:1,confirmed:true,facts:facts.map(f => ({part:1,...f,policy}))})
  const again = edit()
  click('清除本段日期与条件')
  again.getByText(/同步清除本段另外 1 条事实的日期与适用条件/)
  click('保存到清单')
  fireEvent.click(again.getByRole('checkbox'))
  click('保存标注草稿')
  await flush()
  assert.deepEqual((calls.at(-2)?.data as {graph:unknown}).graph,{version:1,confirmed:true,facts:facts.map(f => ({part:1,...f}))})
})

test('图谱试查可选择地区并按日期查旧规则，保留制度标识和准确版本',async t => {
  const {ui,click,calls,responses} = await mount(t)
  const regions = ['北京','上海']
  responses.push(regions.map(region => {
    const fact = {...receipts,subjectId:'travel-a',policy:{region,until:'2025-06-30'}}
    return {...source,id:region,title:region + '清单',edition:3,content:region + receipts.quote,graph:{version:1,facts:[fact]}}
  }))
  click('管理工作台')
  click('员工知识库')
  await flush()
  click('知识图谱')
  const graph = within(ui.getByRole('region',{name:'知识图谱'}))
  const input = graph.getByLabelText('证据链试查') as HTMLInputElement
  const question = '差旅办法需要什么材料？'
  change(input,'【日期：2026-01-01】' + question)
  assert.equal(graph.queryByText(receipts.quote),null)
  click('适用日期')
  const date = ui.getByLabelText('查询日期') as HTMLInputElement
  assert.equal(date.value,'2026-01-01')
  change(date,'2025-06-30')
  click('填入日期')
  click('北京')
  assert.ok(input.value.includes('【日期：2025-06-30】'))
  assert.ok(input.value.includes('【地区：北京】'))
  assert.ok(input.value.endsWith(question))
  graph.getByText('地区 · 北京')
  graph.getByText('travel-a')
  graph.getByText('截至 2025-06-30')
  graph.getByRole('button',{name:'北京清单 · 第 3 版'})
  assert.equal(graph.queryByText('地区 · 上海'),null)
  assert.equal(calls.length,4)
})

test('图谱试查说明同级互斥冲突，不展示冲突中的任一结论', async t => {
  const {ui,click,responses} = await mount(t)
  const first = {...receipts,policy:{slot:'reimbursement',priority:10}}
  const second = {...first,object:'收据',quote:'差旅办法要求提交收据。'}
  responses.push([first,second].map(fact => ({
    ...source,id:fact.object,content:fact.quote,graph:{version:1,facts:[fact]},
  })))
  click('管理工作台')
  click('员工知识库')
  await flush()
  click('知识图谱')
  const graph = within(ui.getByRole('region',{name:'知识图谱'}))
  change(graph.getByLabelText('证据链试查'),'差旅办法需要什么材料？')
  assert.match(graph.getByRole('status').textContent!,/冲突/)
  assert.equal(graph.queryByText(first.quote),null)
  assert.equal(graph.queryByText(second.quote),null)
})

test('图谱点击节点只查看同范围同类型的标识，跨名称汇合、逐条核对来源并打开对应文档',async t => {
  const {ui,click,calls,responses} = await mount(t)
  const bridge = {...travel,scope:'北区',objectId:'travel-a'}
  const rule = {...receipts,subject:'报销细则',subjectId:'travel-a',scope:'北区',quote:'报销细则要求提交发票。'}
  const external = {...rule,object:'其他材料'}
  const part = (id:string,fact:Fact) => ({id,title:id,content:(fact.scope ?? '') + fact.quote,edition:3,graph:{version:1,facts:[fact]}})
  const historical = {...rule,quote:'按报销细则应提交发票。',policy:{until:'2000-12-31'}}
  responses.push([part('关联事项',bridge),part('报销规定',rule),
    {...source,id:'p1',documentId:'book',title:'旧要求 · 1/2',edition:3},
    {...part('旧要求 · 2/2',historical),documentId:'book'},
    part('异范围',{...external,scope:'南区'}),part('未填范围',{...external,scope:undefined}),
    part('不同标识',{...external,subject:bridge.object,subjectId:'travel-b'}),
    part('未填标识',{...external,subject:bridge.object,subjectId:undefined}),
    part('类型不同',{...external,relation:'hasStep'})])
  click('管理工作台')
  click('员工知识库')
  await flush()
  click('知识图谱')
  fireEvent.click(ui.getAllByRole('button',{name:'查看制度“差旅办法”的关联'})[0])
  const panel = within(ui.getByRole('region',{name:'知识关联'}))
  const downstream = within(panel.getByRole('group',{name:'下游关系'}))
  panel.getByText(bridge.quote)
  panel.getByText('范围 · 北区')
  assert.equal(downstream.getAllByRole('button').length,1)
  fireEvent.click(downstream.getByRole('button',{name:/发票.*2 条依据/}))
  panel.getByText(rule.quote)
  click('下一条依据')
  panel.getByText(historical.quote)
  panel.getByText('截至 2000-12-31')
  click('管理标注 · 旧要求 · 2/2 · 第 3 版')
  const editor = within(ui.getByRole('dialog',{name:'标注知识图谱'}))
  editor.getByText('第 2 段')
  editor.getByText(historical.quote)
  assert.equal(calls.length,4)
})

test('图谱关联分页限制可见节点，切换中心保留选中原文，返回列表保留原试查，切换员工清空',async t => {
  const {ui,click,responses,calls} = await mount(t)
  const extra = ['发票','收据','凭证','车票'].map(object => {
    const fact = {...receipts,object,quote:'差旅办法要求提交' + object + '。'}
    return {...source,id:object,title:object,content:fact.quote,graph:{version:1,facts:[fact]}}
  })
  responses.push([marked,...extra],[source])
  click('管理工作台')
  click('员工知识库')
  await flush()
  click('知识图谱')
  const query = '出差报账依据哪项制度？'
  change(ui.getByLabelText('证据链试查'),query)
  click('查看制度“差旅办法”的关联')
  const view = () => within(ui.getByRole('region',{name:'知识关联'}))
  view().getByText('下游 · 4')
  assert.equal(view().queryByText('车票'),null)
  click('下一页')
  view().getByText(extra[3].content)
  click('以“车票”为中心')
  view().getByText('暂无下游')
  view().getByText(extra[3].content)
  click('以“差旅办法”为中心')
  view().getByRole('button',{pressed:true,name:/车票/})
  view().getByText(extra[3].content)
  click('返回事实列表')
  assert.equal((ui.getByLabelText('证据链试查') as HTMLInputElement).value,query)
  click('查看制度“差旅办法”的关联')
  change(ui.getByLabelText('选择数字员工'),employees[1].id)
  await flush()
  assert.equal(ui.queryByRole('region',{name:'知识关联'}),null)
  assert.equal(calls.length,5)
})

test('知识体检只读列出失联标识、重叠冲突和日期状态，点击来源可核对对应段落和版本',async t => {
  const {ui,click,calls,responses} = await mount(t)
  const link = {...travel,objectId:'missing-id'}
  const first = {...receipts,policy:{slot:'travel',until:'2001-12-31'}}
  const second = {...receipts,object:'收据',quote:'差旅办法要求提交收据。',policy:{slot:'travel',from:'2001-12-31'}}
  const future = {...receipts,policy:{from:'9999-12-31'}}
  const part = (id:string,fact:Fact) => ({id,title:id,content:fact.quote,edition:2,graph:{version:1,facts:[fact]}})
  responses.push([{...source,id:'root',documentId:'root',title:'事项说明 · 1/2'},
    {...part('事项说明 · 2/2',link),documentId:'root'},part('原要求',first),part('新要求',second),part('待生效',future)])
  click('管理工作台')
  click('员工知识库')
  await flush()
  click('知识体检')
  const panel = within(ui.getByRole('region',{name:'知识体检结果'}))
  panel.getByText(/结果仅供核对/)
  fireEvent.click(panel.getByText('同级冲突'))
  const conflict = within(panel.getByText('同级冲突').closest('details')!)
  conflict.getByRole('button',{name:'核对 原要求 · 第 2 版'})
  conflict.getByRole('button',{name:'核对 新要求 · 第 2 版'})
  fireEvent.click(panel.getByText('未生效'))
  panel.getByRole('button',{name:'核对 待生效 · 第 2 版'})
  fireEvent.click(panel.getByText('已过期'))
  assert.equal(panel.getAllByRole('button',{name:'核对 原要求 · 第 2 版'}).length,2)
  fireEvent.click(panel.getByText('缺少后续关系'))
  panel.getByText('missing-id')
  click('核对 事项说明 · 2/2 · 第 2 版')
  const editor = within(ui.getByRole('dialog',{name:'标注知识图谱'}))
  editor.getByText('第 2 段')
  editor.getByText(link.quote)
  assert.equal(calls.length,4)
})

test('知识体检按标识和范围查出边，区分叶节点和同名未标识节点，日期边界均含当天',() => {
  const link = {...travel,objectId:'rule-a',scope:'北区'}
  const rule = {...receipts,subjectId:'rule-a',objectId:'invoice',scope:'北区'}
  const sources = (...facts:Fact[]) => facts.map((f,i) => ({id:String(i),graph:{version:1 as const,facts:[f]}}))
  const audit = (...facts:Fact[]) => inspectKnowledge(sources(link,...facts),'2026-01-01')
  assert.equal(audit({...rule,scope:'南区'},{...receipts,scope:'北区'}).unlinked.length,1)
  assert.deepEqual(audit({...rule,subject:'差旅细则',policy:{from:'2026-01-01',until:'2026-01-01'}}),
    {expired:[],future:[],conflict:[],unlinked:[]})
})

test('知识体检同组冲突须同时匹配范围、关系、优先级、适用维度和日期，多条重复结论不遮盖其他冲突', () => {
  const initial = {...receipts,subjectId:'rule-a',objectId:'invoice',scope:'北区'}
  const policy = {slot:'proof',region:'北京',company:'星桥',people:'正式员工',until:'2026-01-01'}
  const base = {...initial,policy}
  const other = {...initial,subject:'差旅细则',object:'收据',objectId:'receipt'}
  const both = {...other,policy:{slot:'proof',priority:0,from:'2026-01-01'}}
  function conflicts(...facts:Fact[]) {
    const rows = facts.map((fact,i) => ({id:String(i),graph:{version:1 as const,facts:[fact]}}))
    return inspectKnowledge(rows,'2026-01-01').conflict
  }
  for (const wrong of [{...both,scope:'南区'},{...both,subjectId:'rule-b'},{...both,objectId:'invoice'},
    {...both,relation:'excepts'},...[{priority:1},{region:'上海'},{slot:'other'},{company:'云杉'},
      {people:'实习生'},{from:'2026-01-02'}].map(change => ({...other,policy:{...both.policy,...change}}))]) {
    assert.deepEqual(conflicts(base,wrong),[])
  }
  const results = conflicts(base,base,base,both,both)
  assert.deepEqual(new Set(results.flatMap(r => [r.row.sourceId,r.other!.sourceId])),new Set(['0','1','2','3','4']))
  assert.ok(results.every(r => r.row.fact.objectId !== r.other?.fact.objectId))
})

test('图谱澄清选项在权限刷新后清除，日期弹窗取消保留原问题', async t => {
  const {ui,click,responses,input,enter,poll} = await mount(t,team,roster,[])
  const question = '异地参会需要什么材料？'
  responses.push(Response.json({error:{code:'KNOWLEDGE_AMBIGUOUS',message:'请选择主体。',
    choice:{field:'主体',values:['星桥科技']}}},{status:409}),{revision:'2'},roster,[])
  change(input(),question)
  click('适用日期')
  change(ui.getByLabelText('查询日期'),'2026-02-28')
  click('取消')
  assert.equal(input().value,question)
  enter()
  await flush()
  ui.getByRole('button',{name:'星桥科技'})
  await poll()
  assert.equal(ui.queryByText('星桥科技'),null)
  click('补充问题')
  assert.equal(input().value,question)
})

function answered(session: Session, text: string) {
  const result = {...thread,messages:[{id:'q',role:'user',text},reply]}
  return session.mode === 'dsh' ? stream({type:'done',thread:result}).response : result
}

for (const session of [local, dsh]) {
  test(session.mode + ' / 图谱日期和多轮适用条件逐项补充，保留已有前缀和完整正文，不自动发送',async t => {
    const {ui,click,responses,calls,input,enter} = await mount(t,session,employees,[])
    const question = '异地参会需要什么材料？'
    const fields = [['地区','北京'],['主体','星桥科技'],['人员','正式员工'],['实体','travel-a']]
    change(input(),'【范围：北区】' + question)
    click('适用日期')
    change(ui.getByLabelText('查询日期'),'2025-01-01')
    click('填入日期')
    assert.equal(calls.length,3)
    let size = 3
    for (const [field,value] of fields) {
      responses.push(Response.json({error:{code:'KNOWLEDGE_AMBIGUOUS',message:'请选择' + field,
        choice:{field,values:[value]}}},{status:409}))
      enter()
      await flush()
      ui.getByRole('group',{name:'选择' + field})
      click(value)
      assert.equal(calls.length,++size)
      assert.ok(input().value.includes('【' + field + '：' + value + '】'))
    }
    assert.ok(input().value.endsWith(question))
    for (const [field,value] of [['范围','北区'],['日期','2025-01-01'],...fields])
      assert.ok(input().value.includes('【' + field + '：' + value + '】'))
    const full = input().value
    responses.push(answered(session,full))
    enter()
    await flush()
    assert.equal((calls.at(-1)?.data as {text:string}).text,full)
    ui.getByText(reply.text)
  })

  test(session.mode + ' / 图谱证据超限保留原问题，先补充制度名，不直接重试', async t => {
    const {ui, responses, calls, input, click, enter} = await mount(t,session,employees,[])
    const text = '外出开会要什么材料？'
    const detail = '按差旅办法，' + text
    responses.push(Response.json({error: {code:'KNOWLEDGE_AMBIGUOUS',message:'请补充具体制度名称。'}}, {status:409}),
      answered(session,detail))
    change(input(),text)
    enter()
    await flush()
    ui.getByText('请补充具体制度名称。')
    assert.equal(ui.queryByRole('button',{name:'重试'}),null)
    click('补充问题')
    assert.equal(input().value,text)
    assert.equal(calls.length,4)
    change(input(),detail)
    enter()
    await flush()
    assert.equal(calls.length,5)
    assert.equal((calls[4].data as {text:string}).text,detail)
    assert.notEqual((calls[4].data as {requestId:string}).requestId,(calls[3].data as {requestId:string}).requestId)
    ui.getByText(reply.text)
  })

  test(session.mode + ' / 图谱选范围只补充草稿，按 Enter 后用新请求标识发送', async t => {
    const {ui,responses,calls,input,click,enter} = await mount(t,session,employees,[])
    const text = '出差报账需要什么材料？'
    responses.push(Response.json({error:{code:'KNOWLEDGE_AMBIGUOUS',message:'请选择适用范围。',
      scopes:['北京分公司','上海分公司']}},{status:409}),answered(session,'【范围：北京分公司】' + text))
    change(input(),text)
    enter()
    await flush()
    ui.getByRole('button',{name:'上海分公司'})
    assert.equal(ui.queryByRole('button',{name:'重试'}),null)
    click('北京分公司')
    await flush()
    const scopedText = '【范围：北京分公司】' + text
    assert.equal(input().value,scopedText)
    assert.equal(calls.length,4)
    enter()
    await flush()
    assert.equal(calls.length,5)
    assert.equal((calls[4].data as {text:string}).text,scopedText)
    assert.notEqual((calls[4].data as {requestId:string}).requestId,(calls[3].data as {requestId:string}).requestId)
    ui.getByText(reply.text)
  })
}

test('候选事实 / AI 费用单独确认，同段候选复用，填入后仍须逐条核对和确认发布',async t=>{
  const {ui,click,calls,responses}=await mount(t,dsh,employees,[])
  const material = {...source,content:'北京分公司。出差报账。'+travel.quote+receipts.quote}
  responses.push([material],{facts:[travel,receipts]})
  click('管理工作台')
  click('员工知识库')
  await flush()
  click('标注事实')
  const consent = ui.getByLabelText(/我确认发送本段原文并接受可能产生的费用/)
  click('AI 提取候选')
  assert.equal(calls.length,4)
  fireEvent.click(consent)
  click('AI 提取候选')
  await flush()
  assert.equal(calls[4].path,'/api/employees/er/knowledge/s/proposals')
  const {requestId,...data}=calls[4].data as {requestId:string}
  assert.ok(requestId)
  assert.deepEqual(data,{mode:'dsh',confirmed:true})
  change(ui.getByLabelText('适用范围（选填）'),'北京分公司')
  fireEvent.click(ui.getAllByRole('button',{name:'填入草稿'})[0])
  assert.equal((ui.getByLabelText('主体别名（选填）') as HTMLTextAreaElement).value,travel.aliases[0])
  assert.equal((ui.getByLabelText('适用范围（选填）') as HTMLInputElement).value,'北京分公司')
  click('加入清单')
  click('新增事实')
  fireEvent.click(ui.getAllByRole('button',{name:'填入草稿'})[1])
  assert.equal((ui.getByLabelText('证据原句') as HTMLTextAreaElement).value,receipts.quote)
  click('加入清单')
  assert.equal((ui.getByRole('button',{name:'保存标注草稿'}) as HTMLButtonElement).disabled,true)
  assert.equal(calls.length,5)
  click('取消')
  click('标注事实')
  assert.equal(ui.queryByRole('button',{name:'填入草稿'}),null)
  assert.equal((ui.getByRole('button',{name:'AI 提取候选'}) as HTMLButtonElement).disabled,true)
})

test('候选事实 / 切换原文中断旧请求，离线摘录明确说明没有调用模型',async t=>{
  const {ui,click,calls,signals,responses}=await mount(t)
  const parts=[travel.quote,receipts.quote].map((content,i)=>({
    id:'s'+i,documentId:'s0',title:'差旅规范 · '+(i+1)+'/2',content,
  }))
  const pending=Promise.withResolvers<object>()
  responses.push(parts,pending.promise,{facts:[]})
  click('管理工作台')
  click('员工知识库')
  await flush()
  click('标注事实')
  ui.getByText(/离线演示仅匹配本段的关系词/)
  click('查找候选')
  change(ui.getByLabelText('证据段落'),'2')
  assert.equal(signals[4].aborted,true)
  pending.resolve({facts:[travel]})
  await flush()
  assert.equal(ui.queryByRole('button',{name:'填入草稿'}),null)
  click('查找候选')
  await flush()
  assert.equal(calls.at(-1)?.path,'/api/employees/er/knowledge/s1/proposals')
  ui.getByText(/规则匹配，未调用模型.*没有找到可用的候选/)
})

test('候选事实 / 模型请求断线提示先核对用量，重新确认前不再调用',async t=>{
  const {ui,click,calls,responses}=await mount(t,dsh,employees,[])
  responses.push([source],new Error('连接断开'))
  click('管理工作台')
  click('员工知识库')
  await flush()
  click('标注事实')
  fireEvent.click(ui.getByLabelText(/我确认发送本段原文/))
  click('AI 提取候选')
  await flush()
  ui.getByText(/请先核对用量/)
  assert.equal((ui.getByRole('button',{name:'AI 提取候选'}) as HTMLButtonElement).disabled,true)
  assert.equal(calls.length,5)
  const first=(calls[4].data as {requestId:string}).requestId
  ui.getByText(first)
  ui.getByText(/请联系管理员.*可能无法对应账单/)
  ui.getByText(/关闭或刷新前请留存编号/)
  assert.equal(ui.queryByLabelText(/我确认发送本段原文/),null)
  click('AI 提取候选')
  change(ui.getByLabelText('证据原句'),source.content)
  ui.getByText(first)
  change(ui.getByLabelText('证据原句'),'')
  assert.equal(calls.length,5)
  responses.push(denied('ANSWER_TIMEOUT',504))
  fireEvent.click(ui.getByLabelText(/另开新请求.*可能重复计费/))
  click('另开请求提取候选')
  await flush()
  ui.getByText(/请先核对用量/)
  assert.equal(calls.length,6)
  const second=(calls[5].data as {requestId:string}).requestId
  assert.notEqual(first,second)
  ui.getByText(first)
  ui.getByText(second)
  assert.equal((ui.getByLabelText(/另开新请求/) as HTMLInputElement).checked,false)
  click('取消编辑')
  ui.getByText(first)
  click('新增事实')
  ui.getByText(second)
  click('取消编辑')
  click('取消')
  click('标注事实')
  assert.equal(ui.queryByText(first),null)
  assert.equal(ui.queryByText(second),null)
  assert.equal(calls.length,6)
})

test('候选事实 / 切段中断保留原编号，迟到不串段，另开成功不抹掉此前未明请求',async t=>{
  const {ui,click,calls,signals,responses}=await mount(t,dsh,employees,[])
  const parts=[travel.quote,receipts.quote].map((content,i)=>({
    id:'s'+i,documentId:'s0',title:'差旅规范 · '+(i+1)+'/2',content,
  }))
  const pending=Promise.withResolvers<object>()
  responses.push(parts,pending.promise,{facts:[]})
  click('管理工作台')
  click('员工知识库')
  await flush()
  click('标注事实')
  fireEvent.click(ui.getByLabelText(/我确认发送本段原文/))
  click('AI 提取候选')
  const first=(calls[4].data as {requestId:string}).requestId
  ui.getByText(first)
  change(ui.getByLabelText('证据段落'),'2')
  assert.equal(signals[4].aborted,true)
  pending.resolve({facts:[travel]})
  await flush()
  assert.equal(ui.queryByRole('button',{name:'填入草稿'}),null)
  assert.equal(ui.queryByLabelText(/另开新请求/),null)
  fireEvent.click(ui.getByLabelText(/我确认发送本段原文/))
  change(ui.getByLabelText('证据段落'),'1')
  assert.equal((ui.getByLabelText(/另开新请求/) as HTMLInputElement).checked,false)
  ui.getByText(first)
  click('AI 提取候选')
  assert.equal(calls.length,5)
  fireEvent.click(ui.getByLabelText(/另开新请求/))
  click('另开请求提取候选')
  await flush()
  assert.equal(calls.length,6)
  assert.equal(calls[5].path,'/api/employees/er/knowledge/s0/proposals')
  ui.getByText(first)
  assert.equal(ui.queryByText((calls[5].data as {requestId:string}).requestId),null)
  ui.getByText(/没有找到可用的候选/)
})

test('候选事实 / 取消后失权清除编号与编辑器，不再发送',async t=>{
  const {ui,click,calls,responses}=await mount(t,dsh,employees,[])
  responses.push([source],denied('CANCELLED',409),denied('FORBIDDEN',403))
  click('管理工作台')
  click('员工知识库')
  await flush()
  click('标注事实')
  fireEvent.click(ui.getByLabelText(/我确认发送本段原文/))
  click('AI 提取候选')
  await flush()
  const first=(calls[4].data as {requestId:string}).requestId
  ui.getByText(first)
  fireEvent.click(ui.getByLabelText(/另开新请求/))
  click('另开请求提取候选')
  await flush()
  assert.equal(ui.queryByText(first),null)
  assert.equal(ui.queryByLabelText('本段原文'),null)
  assert.equal(calls.length,6)
})

test('Web 请求标识 / 优先使用原生 UUID，内网 HTTP 缺失接口时仍使用安全随机源和 UUID v4 位标志',async t=>{
  const {ensureRequestIds} = await import('../web/api.ts')
  const native = crypto.randomUUID
  ensureRequestIds(crypto)
  assert.equal(crypto.randomUUID,native)
  let fill=0
  const lan={getRandomValues:(bytes:Uint8Array)=>bytes.fill(fill)} as unknown as Crypto
  ensureRequestIds(lan)
  assert.equal(lan.randomUUID(),'00000000-0000-4000-8000-000000000000')
  fill = 0xff
  ensureRequestIds(lan)
  assert.equal(lan.randomUUID(),'ffffffff-ffff-4fff-bfff-ffffffffffff')
})

test('恢复上一版标注先生成可撤销草稿，发布前对照两条路径，不自动保存',async t=>{
  const {ui,click,calls,responses}=await mount(t)
  const fact={...travel,aliases:['旧叫法']}
  responses.push([{...marked,edition:3,previousGraph:{version:1,facts:[fact]}}])
  click('管理工作台')
  click('员工知识库')
  await flush()
  click('管理标注')
  const count=calls.length
  click('用上一版标注生成草稿')
  assert.ok((ui.getByRole('button',{name:'保存标注草稿'}) as HTMLButtonElement).disabled)
  const details=ui.getByText('预览图谱路径').parentElement!
  fireEvent.click(ui.getByText('预览图谱路径'))
  fireEvent(details,new win.Event('toggle'))
  change(ui.getByLabelText('验证问题'),'旧叫法依据什么制度？')
  within(ui.getByRole('region',{name:'已发布路径'})).getByText('没有命中图谱依据。')
  within(ui.getByRole('region',{name:'拟发布路径'})).getByText(/差旅报销 → 依据制度 → 差旅办法/)
  click('撤销本次修改')
  assert.equal(ui.queryByText('预览图谱路径'),null)
  assert.equal(calls.length,count)
})

function revisionLibrary(before:string[],after:string[],classification?:string) {
  const parts=(rows:string[])=>rows.map((row,i)=>{
    const [content,scope]=row.split('|')
    const facts=[{subject:'差旅',relation:'governedBy',object:'办法',quote:content,aliases:[],scope}]
    return {...source,id:'p'+i,content,graph:scope?{version:1,facts}:undefined}
  })
  return {audience:['owner'],materials:[{id:'doc',generation:1,revision:2,active:1,restricted:false,
    current:parts(before),draft:{parts:parts(after),classification,inherited:false,hash:null,annotation:false},versions:[]}]}
}

test('K2D 前插不算调序，同文按标注区分，范围变更可定位双版，分类随选择更新',async t=>{
  const {ui,click,responses,calls}=await mount(t)
  const text='北京上海差旅办法'
  responses.push(revisionLibrary(['保留',text+'|北京',text+'|上海','废止'],['前插','保留',text+'|北京',text]))
  click('管理工作台')
  click('员工知识库')
  await flush()
  click('核对与发布')
  const count=calls.length
  const changes=()=>within(ui.getByRole('region',{name:'整份资料变化'}))
  const diff=changes()
  diff.getByText('待选择资料分类')
  click('跳到试查问题')
  assert.equal(document.activeElement,ui.getByLabelText('试查问题'))
  diff.getByText('移除 1')
  diff.getByText('新增 1')
  diff.getByText('标注或范围变化 1')
  assert.equal(diff.queryByText(/顺序变化/),null)
  const from=diff.getByRole('button',{name:'现行第 3 段'})
  fireEvent.click(from)
  assert.match(document.activeElement!.textContent!,/第 3 段/)
  assert.ok(document.activeElement!.closest('details')!.open)
  assert.match(document.activeElement!.closest('details')!.textContent!,/上海 · 差旅/)
  click('返回变化清单')
  assert.equal(document.activeElement,from)
  fireEvent.click(diff.getByRole('button',{name:'草稿第 4 段'}))
  assert.match(document.activeElement!.closest('details')!.textContent!,/北京上海差旅办法/)
  change(ui.getByLabelText(/资料分类/),'restricted')
  changes().getByText('普通资料 → 限定资料')
  changes().getByRole('button',{name:'草稿第 2 段'})
  change(ui.getByLabelText(/资料分类/),'ordinary')
  assert.equal(changes().queryByText(/普通资料 →/),null)
  assert.equal(changes().queryByRole('button',{name:'草稿第 2 段'}),null)
  assert.equal(calls.length,count)
  assert.ok((ui.getByRole('button',{name:'发布新版'}) as HTMLButtonElement).disabled)
})

test('K2D 重复段没有唯一对应时分列移除和新增，互换只标记相对顺序变化',async t=>{
  const {ui,click,responses}=await mount(t)
  responses.push(revisionLibrary(['甲','乙','重复','重复','尾'],['乙','甲','重复','尾'],'ordinary'))
  click('管理工作台')
  click('员工知识库')
  await flush()
  click('核对与发布')
  const diff=within(ui.getByRole('region',{name:'整份资料变化'}))
  diff.getByText('移除 2')
  diff.getByText('新增 1')
  diff.getByText('仅顺序变化 2')
  diff.getByText(/无法唯一对应/)
  for(const name of ['现行第 3 段','现行第 4 段','草稿第 3 段']) diff.getByRole('button',{name})
  assert.equal(diff.queryByRole('button',{name:'草稿第 4 段'}),null)
})

test('K2D 同文仅缩小标注范围时保留两侧段号与条件，分类未变也列入',async t=>{
  const {ui,click,responses}=await mount(t)
  const text='北京上海差旅办法'
  const library=revisionLibrary([text+'|北京上海'],[text+'|北京'],'restricted')
  library.materials[0].restricted=true
  responses.push(library)
  click('管理工作台')
  click('员工知识库')
  await flush()
  click('核对与发布')
  const diff=within(ui.getByRole('region',{name:'整份资料变化'}))
  diff.getByText('分类不变')
  diff.getByText('标注或范围变化 1')
  for (const [side,scope] of [['现行','北京上海'],['草稿','北京']]) {
    fireEvent.click(diff.getByRole('button',{name:side+'第 1 段'}))
    assert.ok(document.activeElement!.closest('details')!.textContent!.includes(scope+' · 差旅'))
  }
})

test('K2D 试查失权后关闭变化清单并清除两版原文',async t=>{
  const {ui,click,responses}=await mount(t)
  responses.push(revisionLibrary(['旧的原文'],['新的原文'],'ordinary'),denied('FORBIDDEN',403),[])
  click('管理工作台')
  click('员工知识库')
  await flush()
  click('核对与发布')
  ui.getByRole('region',{name:'整份资料变化'})
  change(ui.getByLabelText('试查问题'),'核对范围')
  click('发布前试查')
  await flush()
  assert.equal(ui.queryByRole('dialog'),null)
  assert.doesNotMatch(document.body.textContent!,/旧的原文|新的原文/)
})

test('K2D 相同原文不同标注互换按事实对应，完全相同的段落前插后仍不误报',async t=>{
  const {ui,click,responses}=await mount(t)
  const text='北京上海差旅办法'
  const a=text+'|北京',b=text+'|上海'
  responses.push(revisionLibrary([a,b,'末尾'],['新段',b,a,'末尾'],'ordinary'))
  click('管理工作台')
  click('员工知识库')
  await flush()
  click('核对与发布')
  const diff=within(ui.getByRole('region',{name:'整份资料变化'}))
  diff.getByText('仅顺序变化 2')
  const row=diff.getByRole('button',{name:'现行第 1 段'}).closest('li')!
  within(row).getByRole('button',{name:'草稿第 3 段'})
  assert.equal(diff.queryByText(/标注或范围变化/),null)
  assert.equal(diff.queryByRole('button',{name:'现行第 3 段'}),null)
})

test('K2D 切换员工后迟到的试查不恢复已关闭的双版内容',async t=>{
  const {ui,click,responses}=await mount(t)
  const late=Promise.withResolvers<unknown>()
  responses.push(revisionLibrary(['前版内容'],['新稿内容'],'ordinary'),late.promise,[])
  click('管理工作台')
  click('员工知识库')
  await flush()
  click('核对与发布')
  change(ui.getByLabelText('试查问题'),'原员工资料')
  click('发布前试查')
  change(ui.getByLabelText('选择数字员工'),'it')
  await flush()
  late.resolve({revision:2,classification:'ordinary',current:{sources:[source]},proposed:{sources:[]},expanded:[]})
  await flush()
  assert.equal(ui.queryByRole('dialog'),null)
  assert.doesNotMatch(document.body.textContent!,/前版内容|新稿内容|试查结果/)
})

for (const initial of ['ordinary','restricted']) {
  test('核对发布 / 重开 '+initial+' 草稿双向切换，使用最后保存的分类及凭证',async t=>{
    const {ui,click,responses,calls}=await mount(t)
    const base={id:'doc',generation:0,revision:1}
    const draft={parts:[source],classification:initial,inherited:false,hash:null,annotation:false}
    const library={audience:['owner'],materials:[{...base,active:null,draft,current:[],versions:[],restricted:false}]}
    responses.push(library)
    click('管理工作台')
    click('员工知识库')
    await flush()
    ui.getByText('发布后可咨询 · 本人')
    click('核对与发布')
    const selected=ui.getByLabelText(/资料分类/)
    change(ui.getByLabelText('试查问题'),'双方意见')
    const other=initial==='ordinary'?'restricted':'ordinary'
    for (const [i,classification] of [other,initial].entries()) {
      const revision=i+2
      const ordinary=classification==='ordinary'
      responses.push({base:{...base,revision}},{revision,token:'trial-'+revision,date:'2026-01-01',classification,
        current:{sources:[]},proposed:{sources:ordinary?[source]:[]},expanded:ordinary?[1]:[],user:'owner',audience:['owner']})
      change(selected,classification)
      click('发布前试查')
      await flush()
      assert.equal((calls.at(-2)!.data as {classification:string}).classification,classification)
      assert.equal(document.activeElement?.textContent,'试查结果 · '+(ordinary?'普通资料':'限定资料'))
      click('返回试查问题')
      assert.equal(document.activeElement,ui.getByLabelText('试查问题'))
      if (ordinary) {
        assert.equal((ui.getByRole('button',{name:'发布资料'}) as HTMLButtonElement).disabled,true)
        fireEvent.click(ui.getByRole('checkbox'))
      }
    }
    responses.push(Error('中断'),library)
    click('发布资料')
    await flush()
    const submitted=calls.at(-1)!
    assert.equal((submitted.data as {token:string}).token,'trial-3')
    click('暂不发布')
    await flush()
    responses.push({committed:null,current:null,generation:0},library)
    click('核对发布结果')
    await flush()
    assert.deepEqual(calls.at(-2)!.data,submitted.data)
    assert.match(calls.at(-2)!.path,/receipt$/)
    assert.equal(calls.filter(r=>r.path.endsWith('/publish')).length,1)
    ui.getByText('原请求未提交，请重新核对资料。')
  })
}

test('核对发布 / 获权重开时旧账号回执不可读，清除原键并保留新资料入口',async t=>{
  const {ui,click,responses,calls}=await mount(t,team,employees,[])
  const key='sispace:publication:pending:er'
  const intent={id:'doc',generation:0,revision:1,action:'publish',key:'old',confirmed:true,expanded:true,token:'old-token'}
  win.sessionStorage.setItem(key,JSON.stringify(intent))
  responses.push([source],denied('NOT_FOUND',404),{revision:'2'},employees,[],[source])
  click('管理工作台')
  click('员工知识库')
  await flush()
  ui.getByText(source.title)
  click('核对发布结果')
  await flush()
  assert.equal(win.sessionStorage.getItem(key),null)
  assert.equal(ui.queryByRole('button',{name:'核对发布结果'}),null)
  assert.equal((ui.getByRole('button',{name:'撤回'}) as HTMLButtonElement).disabled,false)
  assert.equal(calls.filter(r=>r.path.endsWith('/publish')).length,0)
  win.sessionStorage.removeItem('sispace:publication:notice:er')
})

test('K2C 同名整文按状态查账，分别显示现行、草稿和历史的命中位置，不触发写入',async t=>{
  const {ui,click,responses,calls}=await mount(t)
  const current=['共同前言','仅现行有效'].map((content,i)=>({
    id:'p'+i,documentId:'doc',title:'原办法 · '+(i+1)+'/2',content,
  }))
  const draft={parts:[{...source,content:'甲组待核'}],inherited:false,hash:null,annotation:false}
  const base={id:'a',generation:3,revision:7,active:3,restricted:true,current,draft,
    versions:[{generation:1,title:'存量材料',pending:true},{generation:2,title:'旧办法',pending:false}]}
  responses.push({audience:['owner'],materials:[base,
    {...base,id:'b',generation:0,revision:1,active:null,current:[],versions:[],
      draft:{...draft,parts:[{...source,content:'乙组待核'}]}},
    {...base,id:'c',active:null,current:[],draft:null,versions:[{generation:1,title:'归档清单',pending:false}]}]})
  click('管理工作台')
  click('员工知识库')
  await flush()
  const count=calls.length
  click('全部 · 3')
  click('待核草稿 · 2')
  assert.equal(ui.getAllByRole('article',{name:source.title}).length,2)
  ui.getByText('摘录 · 甲组待核')
  ui.getByText('摘录 · 乙组待核')
  click('现行 · 1')
  const search=ui.getByLabelText('搜索知识库')
  change(search,'仅现行')
  const article=within(ui.getByRole('article'))
  const hit=article.getByText('命中正文第 2 段')
  const detail=hit.closest('details')!
  fireEvent.click(hit.closest('summary')!)
  assert.ok(detail.open)
  within(detail).getByText('仅现行有效')
  within(detail).getByText('原办法')
  within(detail).getByText('第 3 版')
  article.getByText('草稿修订号 7')
  article.getByText('甲组待核')
  article.getByText(/当前生效 · 限定资料/)
  article.getByText(/尚未发布，不生效/)
  click('待核草稿 · 0')
  ui.getByText('未找到匹配的资料')
  change(search,'甲组')
  ui.getByText('命中正文第 1 段')
  change(search,'存量')
  click('待核旧料 · 1')
  ui.getByText('命中标题')
  ui.getByText(/请先处理现有草稿/)
  assert.equal(ui.queryByRole('button',{name:'恢复为草稿'}),null)
  change(search,'归档')
  click('历史版本 · 1')
  ui.getByText(/不供咨询/)
  ui.getByRole('button',{name:'恢复为草稿'})
  assert.equal(ui.container.querySelector('.library-version'),null)
  assert.equal(calls.length,count)
})

test('K2C 切换员工重置搜索与分类，迟到的库不能覆盖，撤权后清除原文',async t=>{
  const {ui,click,responses,poll}=await mount(t,team,employees,[])
  const late=Promise.withResolvers<unknown>()
  responses.push([source],late.promise,[{...source,content:'新读取正文'}])
  click('管理工作台')
  click('员工知识库')
  await flush()
  change(ui.getByLabelText('搜索知识库'),'双方')
  click('现行 · 1')
  change(ui.getByLabelText('选择数字员工'),'it')
  assert.equal(ui.queryByText(source.content),null)
  change(ui.getByLabelText('选择数字员工'),'er')
  await flush()
  late.resolve([{...source,content:'迟到正文'}])
  await flush()
  assert.equal((ui.getByLabelText('搜索知识库') as HTMLInputElement).value,'')
  assert.equal(ui.getByRole('button',{name:'全部 · 1'}).getAttribute('aria-pressed'),'true')
  assert.equal(ui.queryByText('迟到正文'),null)
  ui.getByText('新读取正文')
  responses.push({revision:'2'},[shared],[])
  await poll()
  assert.equal(ui.queryByText('新读取正文'),null)
  assert.equal(ui.queryByLabelText('搜索知识库'),null)
})

test('K2C 会话失效后重登同标识员工，只读新组织的历史，恢复须显式操作',async t=>{
  const {ui,click,responses,calls,poll}=await mount(t,team,employees,[])
  const base={id:'archive',generation:4,revision:5}
  const archive={...base,restricted:false,current:[],active:null,draft:null,
    versions:[{generation:3,pending:false,title:'归档说明'}]}
  responses.push([source],denied('UNAUTHENTICATED'),{ok:true},{...team,organization:'other',csrf:'new-csrf'},
    employees,[],{materials:[archive],audience:['owner']})
  click('管理工作台')
  click('员工知识库')
  await flush()
  change(ui.getByLabelText('搜索知识库'),'双方')
  click('现行 · 1')
  await poll()
  assert.equal(ui.queryByText(source.content),null)
  change(ui.getByLabelText('组织标识'),'other')
  change(ui.getByLabelText('账号'),'lin')
  change(ui.getByLabelText('密码'),'仅测试')
  click('登录')
  await flush()
  click('管理工作台')
  click('员工知识库')
  await flush()
  assert.equal((ui.getByLabelText('搜索知识库') as HTMLInputElement).value,'')
  assert.equal(ui.queryByText(source.content),null)
  click('历史版本 · 1')
  assert.equal(calls.at(-1)?.method,'GET')
  responses.push({revision:6},{revision:'2'},employees,[],{materials:[{...archive,revision:6,
    draft:{parts:[{...source,title:'归档说明',content:'恢复的正文'}],inherited:false,hash:null,annotation:false}}],audience:['owner']})
  click('恢复为草稿')
  await flush()
  assert.deepEqual(calls.at(-5)?.data,{kind:'restore',base,version:3})
  ui.getByText('恢复的正文')
  ui.getByText(/尚未发布，不生效/)
  assert.equal(ui.queryByRole('button',{name:'撤回'}),null)
})

test('退出前保护未提交要求，取消与 Esc 保留选材和展开，放弃只恢复普通咨询', async t => {
  const ref = {turn:'1'.repeat(36)+'-u',revision:'a'.repeat(64)}
  const history = {...thread,messages:[{...thread.messages[0],id:ref.turn,selectable:ref},reply]}
  const {ui,click,input,calls,enter} = await mount(t,dsh,employees,[thread],history)
  click(prompt)
  await flush()
  change(input(),'保留的普通咨询')
  click('选作拟稿依据')
  click('展开全文（第 1 轮）')
  const text = '请核对主管讨论稿。'.repeat(100)
  change(input(),text)
  enter({isComposing:true})
  enter({keyCode:229})
  const exit = ui.getByRole('button',{name:'退出拟稿'})
  exit.focus()
  for (const cancel of ['继续拟稿','Esc','关闭']) {
    fireEvent.click(exit)
    const dialog = ui.getByRole('dialog',{name:'退出拟稿？'})
    within(dialog).getByText(/未提交的要求和选材/)
    if (cancel === 'Esc') fireEvent(dialog,new win.Event('cancel',{cancelable:true}))
    else fireEvent.click(within(dialog).getByRole('button',{name:cancel}))
    assert.ok(!ui.queryByRole('dialog'))
    assert.ok(document.activeElement === exit)
    assert.equal(input().value,text)
    ui.getByRole('button',{name:'收起全文（第 1 轮）'})
  }
  click('退出拟稿')
  click('放弃并退出')
  assert.ok(document.activeElement === input())
  assert.equal(input().value,'保留的普通咨询')
  click('选作拟稿依据')
  assert.equal(input().value,'')
  change(input(),'  ')
  click('退出拟稿')
  assert.ok(!ui.queryByRole('dialog'))
  assert.equal(input().value,'保留的普通咨询')
  assert.equal(calls.length,4)
})

test('切换会话撤销退出确认，迟到的放弃操作不能清除原稿或覆盖新咨询', async t => {
  const ref = {turn:'1'.repeat(36)+'-u',revision:'a'.repeat(64)}
  const history = {...thread,messages:[{...thread.messages[0],id:ref.turn,selectable:ref},reply]}
  const {ui,click,input,calls} = await mount(t,dsh,employees,[thread],history)
  click(prompt)
  await flush()
  click('选作拟稿依据')
  change(input(),'仅用于原稿')
  click('退出拟稿')
  const late = ui.getByRole('button',{name:'放弃并退出'})
  // 模拟外部导航，原生模态框打开时用户无法点击背景。
  click('新建对话')
  assert.ok(!ui.queryByRole('dialog'))
  assert.equal(input().value,'')
  change(input(),'另一份咨询')
  fireEvent.click(late)
  assert.equal(input().value,'另一份咨询')
  click(prompt)
  assert.ok(!ui.queryByRole('dialog'))
  assert.equal(input().value,'仅用于原稿')
  assert.equal(calls.length,4)
})

test('本人拟稿只选当前原话，移除与输入法不提交，停止后保留整份意图，确认失败才换键', async t => {
  const ref = {turn:'1'.repeat(36)+'-u',revision:'a'.repeat(64)}
  const history = {...thread,messages:[{...thread.messages[0],id:ref.turn,selectable:ref},reply]}
  const {ui,click,calls,responses,input,enter} = await mount(t,dsh,employees,[thread],history)
  click(prompt)
  await flush()
  change(input(),'普通咨询保留')
  click('选作拟稿依据')
  click('回看原文')
  assert.equal(win.document.activeElement?.id,'origin-'+ref.turn)
  change(input(),'写给主管')
  enter({isComposing:true})
  enter()
  click('移除')
  click('用这些依据拟稿')
  assert.equal(calls.length,4)
  click('选作拟稿依据')
  const live = stream(delta('未确认片段'))
  responses.push(live.response,{state:'missing'},{state:'failed'},denied('DRAFT_CHANGED',409),thread)
  click('用这些依据拟稿')
  await flush()
  const original = calls.at(-1)!
  assert.deepEqual((original.data as {draft:unknown}).draft,{v:1,action:'create',sources:[ref]})
  click('停止生成')
  await flush()
  assert.equal(ui.queryByText('未确认片段'),null)
  for (let i=0;i<2;i++) {
    click('核对结果')
    await flush()
    assert.deepEqual(calls.at(-1),{...original,path:'/api/turns/receipt'})
  }
  assert.equal(input().value,'写给主管')
  enter()
  assert.equal(calls.length,7)
  click('用这些依据拟稿')
  await flush()
  assert.notEqual((calls[7].data as {requestId:string}).requestId,(original.data as {requestId:string}).requestId)
  assert.equal(ui.queryByRole('button',{name:'选作拟稿依据'}),null)
  assert.equal(ui.queryByRole('button',{name:'发送'}),null)
  click('退出拟稿')
  click('继续拟稿')
  assert.equal(input().value,'写给主管')
  click('退出拟稿')
  click('放弃并退出')
  assert.equal(input().value,'普通咨询保留')
  assert.equal(calls.filter(c=>c.path==='/api/turns/stream').length,2)
})

test('六条同前缀原话按轮独立展开，移除重选和退出不沿用展开状态', async t => {
  const texts = Array.from({length:6},(_,i) => '同一份材料'.repeat(50)+'\n结尾 '+(i+1))
  const messages = texts.flatMap((text,i) => {
    const id = String(i+1).repeat(36)
    const ref = {turn:id+'-u',revision:'a'.repeat(64)}
    return [{...thread.messages[0],id:ref.turn,text,selectable:ref},{...reply,id:id+'-a'}]
  })
  const {ui,click,calls} = await mount(t,dsh,employees,[thread],{...thread,messages})
  click(prompt)
  await flush()
  const choose = () => fireEvent.click(ui.getAllByRole('button',{name:'选作拟稿依据'})[0])
  for (const _ of texts) choose()
  const panel = ui.getByRole('region',{name:'拟稿依据'})
  const full = () => Array.from(panel.querySelectorAll('.writing-original'),node => node.textContent)
  assert.deepEqual(full(),[])
  click('展开全文（第 1 轮）')
  click('展开全文（第 6 轮）')
  assert.deepEqual(full(),[texts[0],texts[5]])
  click('收起全文（第 6 轮）')
  assert.deepEqual(full(),[texts[0]])
  fireEvent.click(within(panel).getAllByRole('button',{name:'移除'})[0])
  choose()
  assert.deepEqual(full(),[])
  click('展开全文（第 1 轮）')
  click('退出拟稿')
  choose()
  assert.equal(ui.getByRole('button',{name:'展开全文（第 1 轮）'}).getAttribute('aria-expanded'),'false')
  assert.equal(calls.length,4)
})

test('多轮回看只返回最后一次触发的选材或稿件控件，关闭与移除清除返回', async t => {
  const sources = ['1','2','3'].map(n => ({turn:n.repeat(36)+'-u',revision:'a'.repeat(64)}))
  const messages = sources.flatMap((ref,i) => [
    {...thread.messages[0],id:ref.turn,text:'同一份长材料'.repeat(60)+i,selectable:ref},
    {...reply,id:ref.turn.slice(0,-1)+'a'}])
  const id = '4'.repeat(36)
  const history = {...thread,messages:[...messages,{role:'user',id:id+'-u',text:'拟稿'},
    {...reply,id:id+'-a',draft:{draft:id,revision:id,sources}}]}
  const {ui,click,calls,input} = await mount(t,dsh,employees,[thread],history)
  click(prompt)
  await flush()
  click('继续改这份稿')
  change(input(),'保留原稿')
  click('展开全文（第 2 轮）')
  click('退出拟稿')
  click('继续拟稿')
  assert.equal(input().value,'保留原稿')
  const selected = ui.getAllByRole('button',{name:'回看原文'})
  const details = ui.getByText('查看依据（3）').closest('details')!
  fireEvent.click(details.querySelector('summary')!)
  const basis = within(details).getAllByRole('button')
  const back = () => ui.queryByRole('button',{name:/返回(拟稿|稿件)依据/})
  assert.ok(!back())
  for (const trigger of [selected[1],basis[1]]) {
    fireEvent.click(selected[0])
    fireEvent.click(trigger)
    assert.equal(document.activeElement?.id,'origin-'+sources[1].turn)
    assert.ok(back()?.closest('.draft-origin') === document.activeElement)
    click(trigger === basis[1] ? '返回稿件依据' : '返回拟稿依据')
    assert.ok(document.activeElement === trigger)
    assert.ok(!back())
    assert.ok(details.open)
    assert.equal(input().value,'保留原稿')
    ui.getByRole('button',{name:'收起全文（第 2 轮）'})
  }
  fireEvent.click(basis[2])
  fireEvent.click(details.querySelector('summary')!)
  await waitFor(() => assert.ok(!back()))
  fireEvent.click(selected[1])
  fireEvent.click(ui.getAllByRole('button',{name:'移除'})[1])
  assert.ok(!back())
  fireEvent.click(selected[0])
  click('退出拟稿')
  click('放弃并退出')
  assert.ok(!back())
  assert.equal(calls.length,4)
})

test('切回标签时重新读取本人稿，撤权后清除依据和派生稿，禁止把修改要求直接发成咨询', async t => {
  const ref = {turn:'1'.repeat(36)+'-u',revision:'a'.repeat(64)}
  const id = '2'.repeat(36)
  const history = {...thread,messages:[{...thread.messages[0],id:ref.turn,selectable:ref},reply,
    {role:'user',id:id+'-u',text:'拟稿'}, {...reply,id:id+'-a',text:'临时版本正文',draft:{draft:id,revision:id,sources:[ref]}}]}
  const {ui,click,calls,input,enter} = await mount(t,dsh,employees,[thread],history,thread)
  click(prompt)
  await flush()
  click('选作拟稿依据')
  click('展开全文（第 1 轮）')
  click('切换到这份稿')
  assert.equal(document.querySelector('.writing-original'),null)
  click('退出拟稿')
  click('继续改这份稿')
  click('展开全文（第 1 轮）')
  change(input(),'改成委婉的语气')
  click('回看原文')
  ui.getByRole('button',{name:'返回拟稿依据'})
  click('退出拟稿')
  const late = ui.getByRole('button',{name:'放弃并退出'})
  fireEvent(document,new win.Event('visibilitychange'))
  await flush()
  assert.ok(!ui.queryByRole('dialog'))
  fireEvent.click(late)
  assert.equal(input().value,'改成委婉的语气')
  assert.equal(ui.queryByText('临时版本正文'),null)
  assert.equal(ui.queryByRole('button',{name:'返回拟稿依据'}),null)
  assert.equal(document.querySelector('.writing-original'),null)
  assert.equal(ui.queryByRole('button',{name:'选作拟稿依据'}),null)
  assert.equal(ui.queryByRole('button',{name:'发送'}),null)
  enter()
  click('退出拟稿')
  click('放弃并退出')
  assert.equal(input().value,'')
  assert.equal(calls.filter(c=>c.method==='POST').length,0)
})

test('换版与旧稿隐藏只认 redacted，不展示服务端占位文案、旧正文、原文引用或导出入口', async t => {
  const hidden = {...thread,messages:['相关资料已撤回，回答已隐藏。','旧稿中的敏感原文'].flatMap((text,i) => [
    {...thread.messages[0],id:i+'-u'}, {...reply,id:i+'-a',redacted:true,text},
  ])}
  const {ui,click} = await mount(t,local,employees,[thread],hidden)
  click(prompt)
  await flush()
  const log = ui.getByRole('log')
  const notices = within(log).getAllByText(/不再展示/)
  assert.equal(notices.length,2)
  assert.equal(notices[0].textContent,notices[1].textContent)
  for (const text of ['相关资料已撤回，回答已隐藏。','旧稿中的敏感原文',source.title,source.content])
    assert.ok(!log.textContent?.includes(text))
  assert.equal(log.querySelector('.reply details, .reply button, .draft-result'),null)
})

test('T3E 选后仅展示服务端给出的原轮，原轮回答隐藏时提示人工核对', async t => {
  const ref = {turn:'3'.repeat(36)+'-u',revision:'b'.repeat(64)}
  const history = {...thread,messages:[
    {...thread.messages[0],text:'一组提交 8 份'}, {...reply,redacted:true},
    {...thread.messages[0],id:ref.turn,text:'更正，一组提交 7 份',selectable:ref,correction:{replaces:1}},
    {...reply,id:'b'}]}
  const {ui,click,calls} = await mount(t,dsh,employees,[thread],history)
  click(prompt)
  await flush()
  assert.equal(ui.queryByText(/人工核对/),null)
  click('选作拟稿依据')
  ui.getByText(/人工核对/)
  assert.equal(ui.queryByText(/替代第/),null)
  click('移除')
  assert.equal(ui.queryByText(/人工核对/),null)
  assert.equal(calls.length,4)
})

test('E4C 旧稿被拒后只读核对，保留本地改名和最新指令，确认前不重发', async t => {
  const old = {...employees[0], profileVersion: 'v1', welcome: '旧欢迎语', starters: ['旧问题']}
  const latest = {...old, profileVersion: 'v2', instructions: '甲更新的指令', welcome: '新欢迎语', starters: ['新问题']}
  const {ui, click, calls, responses} = await mount(t, local, [old], [])
  click('管理工作台')
  click('编辑ER 顾问')
  change(ui.getByLabelText('员工名称'), '乙的新名称')
  responses.push(denied('PROFILE_CHANGED', 409), [latest], [])
  click('保存')
  await flush()
  within(ui.getByRole('dialog')).getByText('甲更新的指令')
  ui.getByText('乙的新名称')
  click('按选择继续编辑')
  assert.equal(calls.filter(x => x.method === 'PATCH').length, 1)
  assert.deepEqual(calls[3].data, {profileVersion: 'v1', name: '乙的新名称', instructions: old.instructions})
  assert.equal((ui.getByLabelText('开场白') as HTMLTextAreaElement).value, latest.welcome)
  responses.push({...latest, name: '乙的新名称', profileVersion: 'v3'})
  click('确认保存')
  await flush()
  assert.deepEqual(calls.at(-1)?.data, {profileVersion: 'v2', name: '乙的新名称', instructions: latest.instructions})
})

test('E4C 团队轮询保留双方同字段修改，失权后清除选择和输入', async t => {
  const old = {...employees[0], profileVersion: 'v1'}
  const {ui, click, calls, responses, poll} = await mount(t, team, [old], [])
  click('管理工作台')
  click('编辑ER 顾问')
  change(ui.getByLabelText('角色指令'), '乙的私有草稿')
  responses.push({revision: '2'}, [{...old, instructions: '甲的新指令', profileVersion: 'v2'}], [])
  await poll()
  assert.ok((ui.getByRole('button', {name: '按选择继续编辑'}) as HTMLButtonElement).disabled)
  fireEvent.click(ui.getByLabelText('角色指令用我的输入'))
  click('按选择继续编辑')
  assert.equal((ui.getByLabelText('角色指令') as HTMLTextAreaElement).value, '乙的私有草稿')
  responses.push({revision: '3'}, [shared], [])
  await poll()
  assert.equal(ui.queryByRole('dialog'), null)
  assert.doesNotMatch(ui.container.textContent!, /乙的私有草稿|甲的新指令/)
  assert.equal(calls.filter(x => x.method === 'PATCH').length, 0)
})

test('E4C 保存请求迟到，撤权后另一员工的编辑框不受影响', async t => {
  const old = {...employees[0], profileVersion: 'v1'}
  const {ui, click, responses, poll} = await mount(t, team, [old, employees[1]], [])
  const late = Promise.withResolvers<Response>()
  responses.push(late.promise, {revision: '2'}, [employees[1]], [])
  click('管理工作台')
  click('编辑ER 顾问')
  change(ui.getByLabelText('角色指令'), '旧员工输入')
  click('保存')
  await poll()
  click('编辑IT 服务助手')
  change(ui.getByLabelText('角色指令'), '新员工输入')
  late.resolve(Response.json({...old, instructions: '旧员工输入', profileVersion: 'v2'}))
  await flush()
  assert.equal((ui.getByLabelText('角色指令') as HTMLTextAreaElement).value, '新员工输入')
  assert.doesNotMatch(ui.container.textContent!, /旧员工输入|ER 顾问/)
})

test('E4C 未固定模型的员工随组织默认切换，改名不固定旧模型，显式选择才绑定', async t => {
  const old = {...employees[0], profileVersion: 'v1'}
  const {ui, click, calls, responses, poll} = await mount(t, {...team, models, defaultModelId: 'general'}, [old], [])
  click('管理工作台')
  click('编辑ER 顾问')
  change(ui.getByLabelText('员工名称'), '乙改名')
  responses.push({revision: '2', models, defaultModelId: 'specialist'}, [old], [])
  await poll()
  responses.push({...old, name: '乙改名', profileVersion: 'v2'})
  const select = () => ui.getByRole('combobox', {name: '对话模型'}) as HTMLSelectElement
  const shown = select().selectedOptions[0].textContent
  click('保存')
  await flush()
  assert.deepEqual(calls.at(-1)?.data, {name: '乙改名', instructions: old.instructions, profileVersion: 'v1'})
  assert.equal(shown, '跟随组织默认 · 专业分析')
  click('编辑乙改名')
  change(select(), 'specialist')
  responses.push({...old, name: '乙改名', modelId: 'specialist', profileVersion: 'v3'})
  click('保存')
  await flush()
  assert.deepEqual(calls.at(-1)?.data, {name: '乙改名', instructions: old.instructions, profileVersion: 'v2', modelId: 'specialist'})
})

test('E4C 组织默认项被停用，不擅自为跟随默认的员工选择其他模型', async t => {
  const old = {...employees[0], profileVersion: 'v1'}
  const {ui, click, responses, poll} = await mount(t, {...team, models, defaultModelId: 'general'}, [old], [])
  click('管理工作台')
  click('编辑ER 顾问')
  responses.push({revision: '2', models: models.filter(item => item.id !== 'general')}, [old], [])
  await poll()
  assert.equal((ui.getByRole('combobox', {name: '对话模型'}) as HTMLSelectElement).value, '')
  assert.ok((ui.getByRole('button', {name: '保存'}) as HTMLButtonElement).disabled)
  assert.match(ui.getByRole('alert').textContent!, /组织默认模型不可用/)
})

test('E4C 冲突后读回原版本，保留输入并解除忙碌，仅本人再次保存才提交', async t => {
  const old = {...employees[0], profileVersion: 'v1'}
  const {ui, click, calls, responses} = await mount(t, local, [old], [])
  click('管理工作台')
  click('编辑ER 顾问')
  change(ui.getByLabelText('员工名称'), '乙的新名称')
  responses.push(denied('PROFILE_CHANGED', 409), [old], [])
  click('保存')
  await flush()
  await flush()
  const dialog = within(ui.getByRole('dialog'))
  for (const name of ['关闭', '取消', '保存']) {
    assert.equal(dialog.getByRole('button', {name}).matches(':disabled'), false, name)
  }
  assert.equal((dialog.getByLabelText('员工名称') as HTMLInputElement).value, '乙的新名称')
  dialog.getByText(/已恢复到编辑前的版本.*未保存/)
  assert.equal(calls.filter(x => x.method === 'PATCH').length, 1)
  responses.push({...old, name: '乙的新名称', profileVersion: 'v3'})
  click('保存')
  await flush()
  assert.equal(ui.queryByRole('dialog'), null)
  assert.deepEqual(calls.filter(x => x.method === 'PATCH').map(x => x.data), [calls[3].data, calls[3].data])
})

for (const revoked of [false, true]) test('E4C 冲突后等待读回期间隐藏草稿，' + (revoked ? '失权即清除' : '同版可取消'), async t => {
  const old = {...employees[0], profileVersion: 'v1'}
  const {ui, click, calls, responses} = await mount(t, local, [old], [])
  const pending = Promise.withResolvers<Response>()
  click('管理工作台')
  click('编辑ER 顾问')
  change(ui.getByLabelText('员工名称'), '乙的保密输入')
  responses.push(denied('PROFILE_CHANGED', 409), pending.promise, [])
  click('保存')
  await flush()
  assert.equal(ui.queryByRole('dialog'), null)
  assert.doesNotMatch(ui.container.innerHTML, /乙的保密输入/)
  pending.resolve(Response.json(revoked ? [] : [old]))
  await flush()
  if (!revoked) {
    within(ui.getByRole('dialog')).getByText(/已恢复到编辑前的版本.*未保存/)
    click('取消')
  }
  assert.equal(ui.queryByRole('dialog'), null)
  assert.doesNotMatch(ui.container.innerHTML, /乙的保密输入/)
  assert.equal(calls.filter(x => x.method === 'PATCH').length, 1)
})

test('E4C 重读中断只重试读取，恢复同版后再次冲突仍逐项核对', async t => {
  const old = {...employees[0], profileVersion: 'v1'}
  const {ui, click, calls, responses} = await mount(t, local, [old], [])
  click('管理工作台')
  click('编辑ER 顾问')
  change(ui.getByLabelText('员工名称'), '乙的新名称')
  responses.push(denied('PROFILE_CHANGED', 409), new Error('网络中断'), [])
  click('保存')
  await flush()
  assert.equal(ui.queryByRole('dialog'), null)
  assert.doesNotMatch(ui.container.innerHTML, /乙的新名称/)
  responses.push([old], [])
  click('重试')
  await flush()
  assert.equal(calls.filter(x => x.method === 'PATCH').length, 1)
  within(ui.getByRole('dialog')).getByText(/已恢复到编辑前的版本.*未保存/)
  responses.push(denied('PROFILE_CHANGED', 409), [{...old, profileVersion: 'v2', instructions: '甲再次修改'}], [])
  click('保存')
  await flush()
  const dialog = within(ui.getByRole('dialog'))
  dialog.getByText('甲再次修改')
  dialog.getByText('乙的新名称')
  assert.equal(dialog.queryByText(/已恢复到编辑前的版本/), null)
  assert.equal(calls.filter(x => x.method === 'PATCH').length, 2)
})

for (const stage of ['断线', '在途', '全部成功', '顺序变化', '知识库拒绝', '撤权', '切人', '切页', '登录失效']) {
  test('批量保存后核权遮屏 / ' + stage, async t => {
    const {ui, click, calls, poll, responses} = await mount(t, team, roster, [])
    responses.push([])
    click('管理工作台')
    click('员工知识库')
    await flush()
    click('导入文档')
    const files = ['甲', '乙', '丙'].map(name => new win.File([name], name + '.txt'))
    responses.push(...files.map(file => ({title: '私有标题' + file.name, sections: ['内部正文' + file.name]})))
    fireEvent.change(ui.getByLabelText('选择文件'), {target: {files}})
    await ui.findByRole('checkbox')
    for (const file of files) {
      fireEvent.click(ui.getByRole('button', {name: new RegExp(file.name)}))
      fireEvent.click(ui.getByRole('checkbox'))
    }
    const draft = (id: string) => ({state: 'draft', base: {id, generation: 0, revision: 1}})
    const pending = Promise.withResolvers<unknown>()
    const hold = Promise.withResolvers<unknown>()
    const complete = stage === '全部成功'
    responses.push(draft('a'), complete ? draft('b') : stage === '断线' ? new Error('断线') : pending.promise)
    if (complete) responses.push(draft('c'))
    click('保存已核对的 3 份草稿')
    await flush()
    const writes = () => calls.filter(c => c.path.endsWith('/import')).length
    assert.equal(writes(), complete ? 3 : 2)
    responses.push({revision: '2'}, hold.promise, [])
    await poll()
    ui.getByText('正在核对访问权限…')
    assert.equal(ui.queryByRole('dialog'), null)
    assert.doesNotMatch(ui.container.textContent!, /私有标题|内部正文|\.txt|已保存|未处理/)
    if (stage !== '登录失效') responses.push(stage === '知识库拒绝' ? denied('FORBIDDEN', 403) : [])
    hold.resolve(stage === '登录失效' ? denied('UNAUTHENTICATED') : stage === '撤权' ? [employees[0]] :
      stage === '顺序变化' ? employees : [employees[1], employees[0]])
    await flush()
    pending.resolve(draft('b'))
    await flush()
    assert.equal(writes(), complete ? 3 : 2)
    if (stage === '知识库拒绝') {
      responses.push([])
      click('重试')
      await flush()
      assert.equal(!!ui.queryByRole('dialog'), false)
      return
    }
    if (stage === '撤权' || stage === '登录失效') {
      assert.equal(ui.queryByRole('dialog'), null)
      if (stage === '撤权') {
        responses.push({revision: '3'}, roster, [], [])
        await poll()
      } else {
        responses.push({ok: true}, {...team, name: '新负责人', csrf: 'new-token'}, roster, [], [])
        change(ui.getByLabelText('组织标识'), 'example')
        change(ui.getByLabelText('账号'), 'new')
        change(ui.getByLabelText('密码'), 'example')
        click('登录')
        await flush()
        click('管理工作台')
        click('员工知识库')
        await flush()
      }
      assert.equal(ui.queryByRole('dialog'), null)
      return
    }
    if (stage === '切人' || stage === '切页') {
      responses.push([], [])
      if (stage === '切人') {
        change(ui.getByLabelText('选择数字员工'), 'er')
        await flush()
        change(ui.getByLabelText('选择数字员工'), 'it')
      } else {
        click('我的数字员工')
        click('员工知识库')
      }
      await flush()
      assert.equal(!!ui.queryByRole('dialog'), false)
      return
    }
    const dialog = ui.getByRole('dialog')
    assert.doesNotMatch(dialog.textContent!, /私有标题|内部正文|\.txt|选择文件/)
    const states = complete ? ['已保存', '已保存', '已保存'] : ['已保存', '结果待核实', '未处理']
    assert.deepEqual(within(dialog).getAllByRole('listitem').map(row => row.textContent),
      states.map((state, i) => '第 ' + (i + 1) + ' 份 · ' + state))
    click('返回知识库核对草稿')
    assert.equal((ui.getByLabelText('选择数字员工') as HTMLSelectElement).value, 'it')
    click('导入文档')
    ui.getByLabelText('选择文件')
    assert.equal(writes(), complete ? 3 : 2)
  })
}

// 真实 Application → Workspace → Admin，保留 watchAccess 锁屏卸载和重新挂载。
for (const scenario of ['直接成功', '只读成功', '主动移焦', '重挂缺证', '权限变化', '拒绝后恢复']) {
  test('B3E 工作台刷新后核对试跑 · ' + scenario, async t => {
    const now = Date.now()
    const keys = new Map<string, string>()
    const writes: string[] = []
    const checks: string[] = []
    const access = Promise.withResolvers<Response>()
    const panelReady = Promise.withResolvers<void>()
    let refreshing = false, deleted = false, checked = false, changed = false
    const result = {id:'runB', kind:'trial', state:'done', reason:null, chatId:'chatB', slot:now}
    const panel = () => ({now, tasks: (deleted ? ['B','D'] : ['A','B','D']).map(id => ({
      id, employeeId:'er', name:'合成任务' + id, prompt:'合成问题', repeat:'daily', time:'09:00',
      version:1, nextAt:null, runs: id === 'B' && checked && !(refreshing && scenario === '重挂缺证') ? [result] : [],
    }))})
    t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
      if (path === '/api/session') return Response.json(team)
      if (path === '/api/employees') return Response.json(changed ? [shared] : employees)
      if (path === '/api/conversations') return Response.json(checked
        ? [{id:'chatB', employeeId:'er', title:'新试跑私聊'}] : [])
      if (path === '/api/access') {
        if (refreshing) return Response.json({revision:'1'})
        refreshing = true
        return access.promise
      }
      if (path === '/api/schedules') {
        if (refreshing) await panelReady.promise
        return Response.json(panel())
      }
      const id = path.split('/')[3]
      if (init.method === 'POST') {
        writes.push(id)
        keys.set(id, JSON.parse(String(init.body)).requestId)
        if (id !== 'B' || scenario !== '直接成功') throw Error('合成断线')
      } else {
        checks.push(path)
        if (id === 'A') {
          deleted = true
          return Response.json(panel())
        }
      }
      checked = true
      return Response.json({...panel(),trialReceipt:{taskId:id,requestId:keys.get(id),runId:result.id}})
    })
    const ui = render(createElement(Application))
    t.after(() => cleanup())
    const click = (name: string) => fireEvent.click(ui.getByRole('button',{name}))
    await flush()
    click('管理工作台')
    click('定时任务')
    await ui.findByText('合成任务B')
    const card = (id: string) => within(ui.getByRole('article',{name:'合成任务' + id}))
    const trial = async (id: string) => {
      fireEvent.click(card(id).getByText('试跑一次'))
      click('立即试跑')
      await flush()
    }
    const warning = (id: string) => ui.queryAllByRole('alert').find(el => el.textContent!.includes(keys.get(id)!))
    const lookup = async (id: string) => {
      fireEvent.click(within(warning(id)!).getByText('只读核对试跑'))
      await flush()
    }
    await trial('D')
    await trial('A')
    await lookup('A')
    await trial('B')
    if (scenario !== '直接成功') await lookup('B')
    assert.ok(refreshing && !ui.queryByText('合成任务B'), '必须实际锁屏卸载')
    assert.ok(!document.body.textContent!.includes(keys.get('D')!))
    changed = scenario === '权限变化'
    access.resolve(scenario === '拒绝后恢复' ? denied('FORBIDDEN',403) : Response.json({revision:'1'}))
    await flush()
    if (scenario === '拒绝后恢复') {
      assert.ok(!document.body.textContent!.includes(keys.get('D')!))
      click('重试')
      await flush()
    }
    const refresh = await ui.findByRole('button',{name:'刷新'})
    if (scenario === '主动移焦') refresh.focus()
    panelReady.resolve()
    await ui.findByText('合成任务B')
    await flush()
    assert.deepEqual(writes,['D','A','B'])
    assert.deepEqual(checks,(scenario === '直接成功' ? ['A'] : ['A','B']).map(id =>
      '/api/schedules/' + id + '/trial-receipts/' + keys.get(id)))
    const status = ui.queryByText(/本次试跑回答已生成.*runB/)
    if (scenario === '重挂缺证') {
      assert.ok(!status && warning('B') && !card('B').queryByText('试跑一次'), '缺证后保留原号和防重')
      return
    }
    if (changed || scenario === '拒绝后恢复') {
      assert.ok(!status && !warning('D') && !warning('A'))
      return
    }
    assert.deepEqual({
      success: !!status, focus: document.activeElement === (scenario === '主动移焦' ? refresh : status),
      pending: !!warning('D'), protected: !card('D').queryByText('试跑一次'),
      anonymous: !!warning('A') && !document.body.textContent!.includes('合成任务A'),
    }, {success:true,focus:true,pending:true,protected:true,anonymous:true})
    click('返回对话')
    await ui.findByRole('button',{name:'新试跑私聊'})
    click('管理工作台')
    click('定时任务')
    await ui.findByText('合成任务B')
    assert.ok(!ui.queryByText(/本次试跑回答已生成/) && !warning('D') && !warning('A'))
  })
}
