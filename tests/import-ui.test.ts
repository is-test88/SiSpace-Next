import assert from 'node:assert/strict'
import { after, test, type TestContext } from 'node:test'
import { JSDOM } from 'jsdom'
import { createElement, useRef } from 'react'
import { parseDocument } from '../knowledge/import.ts'

const { window } = new JSDOM('<!doctype html><html lang="zh-CN"><body></body></html>', { pretendToBeVisual: true })
Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement })
if (!window.HTMLDialogElement.prototype.showModal) {
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true }
  window.HTMLDialogElement.prototype.close = function () { this.open = false }
}
const { act, cleanup, fireEvent, render, waitFor } = await import('@testing-library/react')
const { ImportDocument } = await import('../web/import.tsx')
const { Materials } = await import('../web/materials.tsx')
const { Chat } = await import('../web/chat.tsx')
const { useConversations } = await import('../web/conversations.ts')
const { initialize, clearSession } = await import('../web/api.ts')
after(() => window.close())

const employee = { id: 'employee', name: '制度咨询', instructions: '按制度作答' }
const preview = { title: '入职', sections: ['<img src=x>', '第二部分'] }
const path = '/api/employees/employee/knowledge/'

async function open(t: TestContext, ...responses: Array<Response | Promise<Response>>) {
  let done = 0
  let closed = 0
  const calls: { url: string; data: unknown }[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url === '/api/session') return Response.json({ name: '负责人', mode: 'offline', csrf: 'csrf' })
    if (url === '/api/employees' || url === '/api/conversations') return Response.json([])
    calls.push({ url, data: JSON.parse(String(init.body)) })
    assert.equal(init.method, 'POST')
    assert.equal(new Headers(init.headers).get('x-csrf-token'), 'csrf')
    return responses.shift()
  })
  const expired = t.mock.fn()
  await initialize(expired)
  const ui = render(createElement(ImportDocument, {
    employee, done: () => { done++ }, close: () => { closed++ },
  }))
  t.after(() => { cleanup(); clearSession() })
  function file(name: string, text: string) {
    fireEvent.change(ui.getByLabelText('选择文件'), { target: { files: [new window.File([text], name)] } })
  }
  const click = (name: string) => fireEvent.click(ui.getByRole('button', { name }))
  return { ui, file, calls, click, expired, done: () => done, closed: () => closed }
}

test('导入前只预览原文，按段核对，标题可修改，确认失败后保留输入供重试', async t => {
  const denied = Response.json({ error: { message: '保存失败', code: 'INVALID_DOCUMENT' } }, { status: 400 })
  const { ui, file, calls, click, done } = await open(t, Response.json(preview), denied, receipt())
  file('入职.txt', '内容')
  const title = await ui.findByLabelText('资料标题') as HTMLInputElement
  assert.equal(title.value, '入职')
  assert.equal(ui.getByRole('region').textContent, '<img src=x>')
  assert.equal(ui.container.querySelector('img'), null)
  click('下一段')
  assert.equal(ui.getByRole('region').textContent, '第二部分')
  const data = { filename: '入职.txt', base64: Buffer.from('内容').toString('base64') }
  assert.deepEqual(calls, [{ url: path + 'preview', data }])
  fireEvent.change(title, { target: { value: ' ' } })
  click('保存导入草稿')
  assert.equal(calls.length, 1)
  fireEvent.change(title, { target: { value: ' 入职须知 ' } })
  click('保存导入草稿')
  await ui.findByText('保存失败')
  assert.equal(done(), 0)
  click('重试导入')
  await waitFor(() => assert.equal(done(), 1))
  assert.deepEqual(calls[1], { url: path + 'import', data: { ...data, title: '入职须知',intent:'draft' } })
  assert.deepEqual(calls[2], calls[1])
})

for (const sections of [[], [''], [' '], ['有效', null]]) {
  test('单份预览拒绝损坏段落 ' + JSON.stringify(sections), async t => {
    const {ui, file, calls, click} = await open(t, Response.json({title: '资料', sections}))
    file('文件.txt', '内容')
    await waitFor(() => assert.ok(ui.queryByRole('alert') || ui.queryByRole('region')))
    click('保存导入草稿')
    assert.deepEqual(calls.map(c => c.url), [path + 'preview'])
    ui.getByRole('alert')
  })
}

for (const phase of ['预览', '保存']) {
  test('单份' + phase + '拒绝后清除预览与提交入口', async t => {
    const denied = Response.json({error: {code: 'FORBIDDEN', message: '敏感错误'}}, {status: 403})
    const {ui, file, calls, click, done} = await open(t, ...(phase === '保存' ? [Response.json(preview)] : []), denied)
    file('文件.txt', '内容')
    if (phase === '保存') {
      await ui.findByLabelText('资料标题')
      click('保存导入草稿')
    }
    await ui.findByRole('alert')
    assert.doesNotMatch(ui.container.textContent!, /敏感错误|入职|选择文件|保存导入草稿|重试/)
    assert.equal(done(), 0)
    assert.equal(calls.length, phase === '保存' ? 2 : 1)
  })

  test('单份' + phase + '超时后迟到不能推进', async t => {
    const late = Promise.withResolvers<Response>()
    const saving = phase === '保存'
    const {ui, file, calls, click, done} = await open(t, ...(saving ? [Response.json(preview)] : []), late.promise)
    let expire: (() => void) | undefined
    const schedule = window.setTimeout.bind(window)
    t.mock.method(window, 'setTimeout', (fn: () => void, ms: number) => {
      if (ms !== 30000) return schedule(fn, ms)
      expire = fn
      return 0
    })
    file('文件.txt', '内容')
    if (saving) {
      await ui.findByLabelText('资料标题')
      click('保存导入草稿')
    }
    await waitFor(() => assert.equal(calls.length, saving ? 2 : 1))
    await act(async () => expire!())
    await act(async () => late.resolve(saving ? receipt() : Response.json(preview)))
    ui.getByRole('alert')
    assert.equal(ui.queryByLabelText('资料标题'), null)
    assert.equal(done(), 0)
    assert.equal(calls.length, saving ? 2 : 1)
  })
}

test('更换文件会忽略迟到的预览，不允许误导入，取消不会写入', async t => {
  const delayed = Promise.withResolvers<Response>()
  const { ui, file, calls, click, closed } = await open(t, delayed.promise, Response.json(preview))
  file('无内容.md', '')
  ui.getByRole('alert')
  file('过大.txt', 'x'.repeat(2 ** 21 + 1))
  ui.getByRole('alert')
  assert.equal(calls.length, 0)
  file('旧版.txt', '旧内容')
  await waitFor(() => assert.equal(calls.length, 1))
  click('保存导入草稿')
  assert.equal(calls.length, 1)
  file('新版.txt', '新内容')
  await ui.findByLabelText('资料标题')
  await act(async () => delayed.resolve(Response.json({ title: '旧版', sections: ['旧内容'] })))
  assert.equal((ui.getByLabelText('资料标题') as HTMLInputElement).value, '入职')
  assert.equal(ui.queryByText('旧内容'), null)
  click('取消')
  assert.equal(calls.length, 2)
  assert.equal(closed(), 1)
})

test('预览失败可重试，重试时仍只请求预览', async t => {
  const error = Response.json({ error: { code: 'INVALID_DOCUMENT', message: '读取失败' } }, { status: 400 })
  const { ui, file, calls, click } = await open(t, error, Response.json(preview))
  file('入职.csv', '内容')
  await ui.findByText('读取失败')
  click('重试')
  await ui.findByLabelText('资料标题')
  assert.deepEqual(calls.map(x => x.url), [path + 'preview', path + 'preview'])
})

async function openAttachment(t: TestContext, ...responses: Array<() => Response | Promise<Response>>) {
  const calls: { url: string; method: string | undefined; data?: unknown }[] = []
  const added: string[] = []
  const expired = t.mock.fn()
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url === '/api/session') return Response.json({ name: '负责人', mode: 'offline', csrf: 'csrf' })
    if (url === '/api/employees' || url === '/api/conversations') return Response.json([])
    calls.push({ url, method: init.method, data: init.body ? JSON.parse(String(init.body)) : undefined })
    if (url === '/api/personal' && init.method === 'GET') return Response.json({ notes: [], events: [] })
    assert.equal(url, '/api/attachments')
    assert.equal(init.method, 'POST')
    assert.equal(new Headers(init.headers).get('x-csrf-token'), 'csrf')
    const next = responses.shift()
    assert.ok(next)
    return next()
  })
  await initialize(expired)
  const close = t.mock.fn(() => ui.unmount())
  const props = { employeeId: employee.id, draft: '现在的问题', team: true, close,
    useText: (text: string) => { added.push(text) } }
  const ui = render(createElement(Materials, props))
  t.after(() => { cleanup(); clearSession() })
  function file(name: string, content: BlobPart = '合成内容') {
    fireEvent.change(ui.getByLabelText(/选择文件|更换文件/), { target: { files: [new window.File([content], name)] } })
  }
  return { ui, file, calls, added, close, expired,
    button: (name: string) => ui.getByRole('button', { name }) as HTMLButtonElement,
    edit: (text: string) => fireEvent.change(ui.getByLabelText('待加入草稿的摘录'), { target: { value: text } }),
    update: (change: Partial<typeof props>) => ui.rerender(createElement(Materials, { ...props, ...change })),
  }
}

const attachment = ['第一段 <img src=x>', '第二段 🧪']
const sections = (values = attachment) => Response.json({ sections: [values.join('\n\n')] })

test('附件第二段可编辑，原文可核对，双击只把摘录加入原草稿一次', async t => {
  const { ui, file, calls, added, button, edit } = await openAttachment(t, () => sections())
  file('演练.txt')
  await ui.findByRole('region', { name: '第 1 段原文' })
  assert.match(ui.getByText(/演练\.txt · 共 2 段/).textContent!, /演练\.txt/)
  assert.equal(ui.container.querySelector('img'), null)
  const select = ui.getByLabelText('选择段落')
  edit('临时编辑')
  ui.getByText(/尚未加入的编辑/)
  fireEvent.change(select, { target: { value: '1' } })
  const original = ui.getByRole('region', { name: '第 2 段原文' })
  const editor = ui.getByLabelText('待加入草稿的摘录') as HTMLTextAreaElement
  assert.equal(editor.value, attachment[1])
  edit('改写后的第二段 🧪')
  assert.equal(original.textContent, attachment[1])
  fireEvent.click(button('还原为原文'))
  assert.equal(editor.value, attachment[1])
  fireEvent.click(button('清空摘录'))
  assert.equal(button('加入草稿').disabled, true)
  edit('   ')
  assert.equal(button('加入草稿').disabled, true)
  edit('改写后的第二段 🧪')
  assert.deepEqual(added, [])
  fireEvent.click(button('加入草稿'))
  fireEvent.click(button('加入草稿'))
  assert.deepEqual(added, ['现在的问题\n\n改写后的第二段 🧪'])
  assert.deepEqual(calls, [{ url: '/api/attachments', method: 'POST', data: {
    employeeId: employee.id, filename: '演练.txt', base64: Buffer.from('合成内容').toString('base64'),
  } }])
})

for (const [name, first, breaks, chunks] of [
  ['短文', '第一段：预算暂不公开。', '\r\n \r\n', 1],
  ['跨块长文', '甲'.repeat(11999) + '😀' + '乙'.repeat(2600), '\n\n', 2],
  ['空行跨块', '甲'.repeat(11999), '\n\n', 2],
] as const) {
  test(`对话从真实解析的${name}选入第二自然段，保留草稿且等待主动发送`, async t => {
    const second = '第二段：周五见 🧪。'
    const draft = '现在的问题'
    const expected = draft + '\n\n' + second
    const calls: { url: string; text?: string }[] = []
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      if (url === '/api/session') return Response.json({ name: '负责人', mode: 'offline', csrf: 'csrf' })
      if (url === '/api/employees') return Response.json([employee])
      if (url === '/api/conversations') return Response.json([])
      const body = JSON.parse(String(init.body))
      assert.equal(init.method, 'POST')
      calls.push({ url, text: body.text })
      if (url === '/api/attachments') {
        const parsed = parseDocument(body.filename, body.base64)
        assert.equal(parsed.sections.length, chunks)
        return Response.json(parsed)
      }
      assert.equal(url, '/api/turns')
      return Response.json({ id: 'test-thread', title: draft, messages: [] })
    })
    const data = await initialize()
    function Conversation() {
      const input = useRef<HTMLTextAreaElement>(null)
      const chat = useConversations(data, () => {})
      return createElement(Chat, { chat, data, input, start: chat.start, manage: () => {}, configure: () => {} })
    }
    const ui = render(createElement(Conversation))
    t.after(() => { cleanup(); clearSession() })
    const composer = ui.getByRole('textbox', { name: '输入消息' }) as HTMLTextAreaElement
    fireEvent.change(composer, { target: { value: draft } })
    fireEvent.click(ui.getByRole('button', { name: '添加对话资料' }))
    const file = new window.File([first + breaks + second], name + '.txt')
    fireEvent.change(ui.getByLabelText('选择文件'), { target: { files: [file] } })
    const picker = await ui.findByRole('combobox', { name: '选择段落' })
    assert.equal(ui.getByRole('region', { name: '第 1 段原文' }).textContent, first)
    fireEvent.change(picker, { target: { value: '1' } })
    assert.equal(ui.getByRole('region', { name: '第 2 段原文' }).textContent, second)
    const editor = ui.getByRole('textbox', { name: '待加入草稿的摘录' }) as HTMLTextAreaElement
    assert.equal(editor.value, second)
    fireEvent.click(ui.getByRole('button', { name: '加入草稿' }))
    await waitFor(() => assert.ok(document.activeElement === composer, '加入后焦点应回到输入框'))
    assert.equal(ui.queryByRole('dialog'), null)
    assert.equal(composer.value, expected)
    assert.equal(fireEvent.keyDown(composer, { key: 'Enter', repeat: true }), false)
    fireEvent.keyUp(composer, { key: 'Enter' })
    assert.equal(fireEvent.keyDown(composer, { key: 'Enter', isComposing: true }), true)
    assert.equal(fireEvent.keyDown(composer, { key: 'Enter', keyCode: 229 }), true)
    assert.equal(fireEvent.keyDown(composer, { key: 'Enter', shiftKey: true }), true)
    assert.deepEqual(calls, [{ url: '/api/attachments', text: undefined }])
    await act(async () => { fireEvent.keyDown(composer, { key: 'Enter' }) })
    assert.deepEqual(calls, [{ url: '/api/attachments', text: undefined }, { url: '/api/turns', text: expected }])
  })
}

test('附件容量按最新草稿、分隔符和 UTF-16 码元核对，超长可编辑到刚好 4,000', async t => {
  const long = '🧪'.repeat(2000)
  const { ui, file, update, edit, button, added } = await openAttachment(t, () => sections([long]))
  file('临界.txt')
  const editor = await ui.findByLabelText('待加入草稿的摘录') as HTMLTextAreaElement
  assert.equal(editor.value, long)
  assert.equal(button('加入草稿').disabled, true)
  update({ draft: '原' })
  ui.getByText('超出草稿上限 3 个字符，请精简摘录。')
  edit('🧪'.repeat(1998) + '中')
  ui.getByText('加入后还可输入 0 个字符。')
  fireEvent.click(button('加入草稿'))
  assert.deepEqual(added, ['原\n\n' + editor.value])
  assert.equal(added[0].length, 4000)
})

test('更换文件或离开附件页时，乱序的预览不会串到新文件或备忘录', async t => {
  const old = Promise.withResolvers<Response>()
  const late = Promise.withResolvers<Response>()
  const { ui, file, calls, button, added } = await openAttachment(t, () => old.promise, () => sections(), () => late.promise)
  file('旧版.txt')
  await waitFor(() => assert.equal(calls.length, 1))
  file('新版.txt')
  await ui.findByRole('region', { name: '第 1 段原文' })
  await act(async () => old.resolve(sections(['旧文件正文'])))
  assert.equal((ui.getByLabelText('待加入草稿的摘录') as HTMLTextAreaElement).value, attachment[0])
  file('另一个旧版.txt')
  await waitFor(() => assert.equal(calls.length, 3))
  fireEvent.click(button('个人备忘'))
  const memo = await ui.findByLabelText('备忘内容') as HTMLTextAreaElement
  fireEvent.change(memo, { target: { value: '我正在编辑的备忘' } })
  await act(async () => late.resolve(sections(['迟到的旧文件正文'])))
  assert.equal(memo.value, '我正在编辑的备忘')
  fireEvent.click(button('文件摘录'))
  assert.equal(ui.queryByLabelText('待加入草稿的摘录'), null)
  assert.deepEqual(added, [])
  assert.deepEqual(calls.map(call => call.method), ['POST', 'POST', 'POST', 'GET'])
})

test('附件在编码、预览、切换员工或会话失效时丢弃旧内容，Esc 可关闭', async t => {
  const changed = Promise.withResolvers<Response>()
  const revoked = Promise.withResolvers<Response>()
  const closing = Promise.withResolvers<Response>()
  const { ui, file, calls, added, update, button, close, expired } = await openAttachment(t,
    () => changed.promise, () => revoked.promise, () => closing.promise)
  file('待读取.txt')
  fireEvent.click(button('取消预览'))
  await act(async () => new Promise(resolve => setImmediate(resolve)))
  assert.equal(calls.length, 0)
  file('甲员工.txt')
  await waitFor(() => assert.equal(calls.length, 1))
  update({ employeeId: '另一员工' })
  await act(async () => changed.resolve(sections()))
  assert.equal(ui.queryByLabelText('待加入草稿的摘录'), null)
  file('授权过期.txt')
  await waitFor(() => assert.equal(calls.length, 2))
  assert.equal((calls[1].data as {employeeId:string}).employeeId, '另一员工')
  await act(async () => revoked.resolve(Response.json({ error: { message: '会话已失效' } }, { status: 401 })))
  assert.equal(expired.mock.callCount(), 1)
  assert.equal(ui.queryByLabelText('待加入草稿的摘录'), null)
  await initialize(expired)
  file('关闭前.txt')
  await waitFor(() => assert.equal(calls.length, 3))
  assert.equal(button('关闭').matches(':disabled'), false)
  fireEvent(ui.getByRole('dialog'), new window.Event('cancel', { cancelable: true }))
  await act(async () => closing.resolve(sections()))
  assert.equal(close.mock.callCount(), 1)
  assert.equal(ui.queryByRole('dialog'), null)
  assert.deepEqual(added, [])
})

test('附件断网可重试，编码无效或权限被拒时可重新选择，原草稿只在确认后变化', async t => {
  const invalid = () => Response.json({ error: { message: '文本需使用 UTF-8 编码' } }, { status: 400 })
  const denied = () => Response.json({ error: { message: '无权查看该附件' } }, { status: 403 })
  const { ui, file, button, calls, added } = await openAttachment(t, invalid, denied,
    () => { throw Error('offline') }, () => sections())
  file('空文档.txt', '')
  ui.getByRole('alert')
  assert.equal(calls.length, 0)
  file('坏编码.txt', new Uint8Array([255, 254]))
  await ui.findByText('文本需使用 UTF-8 编码')
  assert.equal(ui.queryByRole('button', { name: '重试' }), null)
  file('另一个文件.txt')
  await ui.findByText('无权查看该附件')
  assert.equal(ui.queryByRole('button', { name: '加入草稿' }), null)
  file('断网.txt')
  await ui.findByText('无法连接服务，请检查网络后重试')
  fireEvent.click(button('重试'))
  await ui.findByLabelText('待加入草稿的摘录')
  assert.deepEqual(calls[2], calls[3])
  assert.deepEqual(added, [])
})

function batch(ui: Awaited<ReturnType<typeof open>>['ui'], names: string[], size = 4) {
  const files = names.map(name => new window.File(['a'.repeat(size)], name))
  fireEvent.change(ui.getByLabelText('选择文件'), {target: {files}})
}

const receipt = () => Response.json({state: 'draft', base: {id: 'material', generation: 0, revision: 1}})
const parsed = (title: string) => Response.json({...preview, title})

test('多选先限制数量和总量，未发送任何预览', async t => {
  const {ui, calls} = await open(t)
  batch(ui, Array(11).fill('资料.txt'))
  ui.getByRole('alert')
  batch(ui, Array(5).fill('资料.txt'), 2 ** 21)
  ui.getByRole('alert')
  assert.equal(calls.length, 0)
})

test('完整预览、同名和改题重核，只写已选文件，双击不重复，逐份报告失败', async t => {
  const duplicate = Response.json({error: {code: 'KNOWLEDGE_EXISTS', message: '已有相同文档'}}, {status: 409})
  const pending = Promise.withResolvers<Response>()
  const {ui, calls, click, done} = await open(t, parsed('入职'), parsed('入职'), parsed('未选'), pending.promise, receipt())
  batch(ui, ['甲.txt', '乙.md', '丙.csv', '错误.pdf'])
  await ui.findByRole('checkbox')
  assert.equal(ui.getByRole('region').textContent, preview.sections.join(''))
  assert.equal(ui.container.querySelector('img'), null)
  ui.getByText(/本批或知识库中已有同名/)
  fireEvent.click(ui.getByRole('checkbox'))
  fireEvent.click(ui.getByRole('button', {name: /乙.md/}))
  assert.equal((ui.getByRole('checkbox') as HTMLInputElement).disabled, true)
  fireEvent.change(ui.getByLabelText('资料标题'), {target: {value: '新版'}})
  fireEvent.click(ui.getByRole('checkbox'))
  fireEvent.change(ui.getByLabelText('资料标题'), {target: {value: '最终版'}})
  assert.equal((ui.getByRole('checkbox') as HTMLInputElement).checked, false)
  fireEvent.click(ui.getByRole('checkbox'))
  const submit = ui.getByRole('button', {name: '保存已核对的 2 份草稿'})
  fireEvent.click(submit)
  fireEvent.click(submit)
  assert.equal(calls.length, 4)
  await act(async () => pending.resolve(duplicate))
  await ui.findByText('导入结果')
  for (const state of ['保存失败', '已保存', '未选择', '预览失败']) ui.getByText(state)
  assert.deepEqual(calls.slice(3).map(c => c.data), ['甲.txt', '乙.md'].map((filename, i) => ({
    filename, base64: Buffer.from('aaaa').toString('base64'), title: i ? '最终版' : '入职', intent: 'draft',
  })))
  click('返回知识库')
  assert.equal(done(), 1)
})

for (const [label, patch] of Object.entries({
  空白标识: {id: '  '}, 布尔标识: {id: true}, 负版本: {generation: -1},
  已发布版本: {generation: 1}, 零修订: {revision: 0}, 非首次修订: {revision: 2},
  重复标识: {id: 'material'}, 正常: {},
})) {
  test('批量新增逐份核对第二份回执 / ' + label, async t => {
    const draft = (id: string, changes = {}) =>
      Response.json({state: 'draft', base: {id, generation: 0, revision: 1, ...changes}})
    const {ui, calls, click} = await open(t, parsed('甲'), parsed('乙'), parsed('丙'),
      receipt(), draft('second', patch), draft('third'))
    batch(ui, ['甲.txt', '乙.txt', '丙.txt'])
    await ui.findByRole('checkbox')
    for (const name of ['甲', '乙', '丙']) {
      fireEvent.click(ui.getByRole('button', {name: new RegExp(name)}))
      fireEvent.click(ui.getByRole('checkbox'))
    }
    click('保存已核对的 3 份草稿')
    await ui.findByText('导入结果')
    const valid = label === '正常'
    assert.equal(calls.filter(c => c.url === path + 'import').length, valid ? 3 : 2)
    const states = valid ? ['已保存', '已保存', '已保存'] : ['已保存', '结果待核实', '未处理']
    states.forEach((state, i) => ui.getByRole('button', {name: new RegExp(['甲', '乙', '丙'][i] + '.*' + state)}))
  })
}

for (const outcome of ['撤权', '无效回执', '切换员工']) {
  test('批量写入中止且不重发 / ' + outcome, async t => {
    const pending = Promise.withResolvers<Response>()
    const {ui, calls, click, done} = await open(t, parsed('甲'), parsed('乙'), pending.promise)
    batch(ui, ['甲.txt', '乙.txt'])
    fireEvent.click(await ui.findByRole('checkbox'))
    fireEvent.click(ui.getByRole('button', {name: /乙.txt/}))
    fireEvent.click(ui.getByRole('checkbox'))
    click('保存已核对的 2 份草稿')
    if (outcome === '切换员工') {
      ui.rerender(createElement(ImportDocument, {employee: {...employee, id: 'other'},
        close: () => assert.fail(), done: () => assert.fail()}))
    }
    await act(async () => pending.resolve(outcome === '撤权'
      ? Response.json({error: {code: 'NOT_FOUND', message: '无权访问'}}, {status: 404})
      : outcome === '切换员工' ? receipt() : Response.json({state: 'draft'})))
    if (outcome !== '切换员工') {
      await ui.findByText(outcome === '撤权' ? '保存失败' : '结果待核实')
      ui.getByText('未处理')
      ui.getByText('刷新页面核对')
    } else ui.getByLabelText('选择文件')
    assert.equal(ui.queryByRole('region'), null)
    assert.equal(done(), 0)
    assert.deepEqual(calls.map(c => c.url), [path + 'preview', path + 'preview', path + 'import'])
  })
}

test('预览失权停止读取余下文件，之前正文隐藏', async t => {
  const {ui, calls} = await open(t, parsed('服务端敏感标题'),
    Response.json({error: {code: 'FORBIDDEN', message: '服务端敏感错误'}}, {status: 403}))
  batch(ui, ['甲.txt', '乙.txt', '丙.txt'])
  await ui.findByText(/恢复权限后/)
  fireEvent.click(ui.getByRole('button', {name: /第 1 份/}))
  assert.doesNotMatch(ui.container.textContent!, /服务端敏感|制度咨询|甲.txt|第二部分/)
  assert.equal(ui.queryByRole('region'), null)
  assert.equal(ui.queryByRole('checkbox'), null)
  assert.equal(calls.length, 2)
})

for (const status of [401, 403, 404]) {
  test('批量保存失权清除整批敏感内容并停止，写后 401 不得声称失败 / ' + status, async t => {
    const {ui, calls, click, expired, done} = await open(t,
      parsed('内部甲'), parsed('内部乙'), parsed('内部丙'), receipt(),
      Response.json({error: {code: status === 401 ? 'UNAUTHENTICATED' : 'FORBIDDEN',
        message: '敏感错误详情'}}, {status}))
    batch(ui, ['甲.txt', '乙.txt', '丙.txt'])
    await ui.findByRole('checkbox')
    for (const name of ['甲.txt', '乙.txt', '丙.txt']) {
      fireEvent.click(ui.getByRole('button', {name: new RegExp(name)}))
      fireEvent.click(ui.getByRole('checkbox'))
    }
    click('保存已核对的 3 份草稿')
    await ui.findByText(/恢复权限后/)
    ui.getByText('已保存')
    ui.getByText('未处理')
    if (status === 401) {
      ui.getByText('结果待核实')
      assert.equal(ui.queryByText('保存失败'), null)
    }
    for (const n of [1, 2, 3]) {
      fireEvent.click(ui.getByRole('button', {name: new RegExp('第 ' + n + ' 份')}))
      assert.doesNotMatch(ui.container.textContent!, /内部|制度咨询|敏感错误|第二部分|\.txt/)
      assert.equal(ui.container.querySelector('input, .document-section'), null)
    }
    assert.equal(expired.mock.callCount(), status === 401 ? 1 : 0)
    assert.equal(done(), 0)
    assert.deepEqual(calls.map(c => c.url), ['preview', 'preview', 'preview', 'import', 'import'].map(s => path + s))
  })
}

const note = {id:'n', version:'v1', revised:1, title:'会务', text:'北京🧪'}
const notebook = (...notes: typeof note[]) => Response.json({notes,events:[]})

async function openMemo(t:TestContext, ...responses: Array<Response | Promise<Response> | Error>) {
  const calls:string[] = []
  const added:string[] = []
  const expired = t.mock.fn()
  t.mock.method(globalThis,'fetch',async (url:string, init:RequestInit)=>{
    if (url==='/api/session') return Response.json({name:'本人',auth:'team',csrf:'bound'})
    if (url==='/api/employees' || url==='/api/conversations') return Response.json([])
    calls.push(init.method+' '+url)
    assert.equal(new Headers(init.headers).get('x-csrf-token'),'bound')
    if (init.method==='GET') assert.equal(init.body,undefined)
    const response = responses.shift()
    if (response instanceof Error) throw response
    return response
  })
  await initialize(expired)
  const props = {employeeId:'a',team:true,draft:'原稿',close:()=>ui.unmount(),useText:(value:string)=>added.push(value)}
  const ui = render(createElement(Materials,props))
  t.after(()=>{cleanup(); clearSession()})
  const button = (name:string)=>ui.getByRole('button',{name}) as HTMLButtonElement
  const click = (name:string)=>fireEvent.click(button(name))
  const select = async ()=>fireEvent.change(await ui.findByLabelText(/我的备忘/),{target:{value:note.id}})
  const edit = (value:string)=>fireEvent.change(ui.getByLabelText('备忘内容'),{target:{value}})
  click('个人备忘')
  await select()
  return {ui,button,click,select,edit,added,calls,expired,
    update:(patch:Partial<typeof props>)=>ui.rerender(createElement(Materials,{...props,...patch}))}
}

test('本人备忘须逐项一致，改删和同名替换后不自动选用，重新选择后只追加一次',async t=>{
  const changed = [{...note,version:'v2'},{...note,text:'变更'},{...note,title:'更名'}]
  const {ui,click,select,calls,added} = await openMemo(t,notebook(note),
    ...changed.flatMap(n=>[notebook(n),notebook(note)]),notebook({...note,id:'other'}),notebook(note),notebook(),notebook(note),notebook(note))
  for (let i=0;i<5;i++) {
    click('放入输入框')
    await ui.findByRole('alert')
    assert.equal((ui.getByLabelText('备忘内容') as HTMLTextAreaElement).value,'')
    assert.deepEqual(added,[])
    click('文件摘录')
    click('个人备忘')
    await select()
  }
  click('放入输入框')
  click('放入输入框')
  await waitFor(()=>assert.deepEqual(added,['原稿\n\n北京🧪']))
  assert.deepEqual(calls,Array(12).fill('GET /api/personal'))
})

test('备忘核对期间修改草稿、编辑、离页乱序、切员工和关闭均使旧响应失效',async t=>{
  const pending = Array.from({length:5},()=>Promise.withResolvers<Response>())
  const {ui,click,update,edit,select,added} = await openMemo(t,notebook(note),pending[0].promise,pending[1].promise,
    pending[2].promise,notebook(note),pending[3].promise,notebook(note),pending[4].promise)
  click('放入输入框')
  update({draft:'新问题'})
  ui.getByText(/当前问题已变化/)
  click('放入输入框')
  edit('新编辑')
  await act(async()=>pending[1].resolve(notebook(note)))
  assert.equal((ui.getByLabelText('备忘内容') as HTMLTextAreaElement).value,'新编辑')
  click('放弃修改')
  click('放入输入框')
  click('文件摘录')
  click('个人备忘')
  await select()
  click('放入输入框')
  update({employeeId:'b'})
  assert.equal(ui.queryByLabelText('备忘内容'),null)
  click('个人备忘')
  await select()
  click('放入输入框')
  fireEvent(ui.getByRole('dialog'),new window.Event('cancel',{cancelable:true}))
  await act(async()=>{for (const deferred of pending.reverse()) deferred.resolve(notebook(note))})
  assert.deepEqual(added,[])
  assert.equal(ui.queryByRole('dialog'),null)
})

test('备忘改动先保存再核对，新写文字可临时加入，保留换行和表情容量',async t=>{
  const saved = {...note,text:'已更正',version:'v2'}
  const {ui,click,edit,button,update,added,calls} = await openMemo(t,notebook(note),notebook(saved),notebook(saved))
  edit(saved.text)
  assert.ok(button('放入输入框').disabled)
  click('保存备忘')
  await waitFor(()=>assert.ok(!button('放入输入框').disabled))
  click('放入输入框')
  await waitFor(()=>assert.deepEqual(added,['原稿\n\n已更正']))
  assert.deepEqual(calls,['GET /api/personal','POST /api/personal','GET /api/personal'])
  update({employeeId:'b'})
  assert.equal(ui.queryByLabelText('备忘内容'),null)
})

test('新建文字不自动保存，超过上限一个码元时可原地精简',async t=>{
  const {ui,click,edit,button,update,added,calls} = await openMemo(t,notebook(note))
  fireEvent.change(ui.getByLabelText(/我的备忘/),{target:{value:''}})
  const draft = '问'.repeat(3996)
  update({draft})
  edit('🧪字')
  assert.ok(button('放入输入框').disabled)
  ui.getByText(/超出草稿上限 1 个字符/)
  edit('🧪')
  click('放入输入框')
  assert.deepEqual(added,[draft+'\n\n🧪'])
  assert.deepEqual(calls,['GET /api/personal'])
})

test('核对断网后可手动重试，拒绝访问后清除旧内容，切组织后迟到结果无效',async t=>{
  const pending = Promise.withResolvers<Response>()
  const {ui,click,select,added,calls} = await openMemo(t,notebook(note),new Error('断网'),
    Response.json({error:{message:'拒绝访问'}},{status:403}),notebook(note),pending.promise)
  click('放入输入框')
  await ui.findByText(/无法连接/)
  click('放入输入框')
  await ui.findByText(/拒绝访问/)
  assert.equal(ui.queryByLabelText('备忘内容'),null)
  click('重新读取')
  await select()
  click('放入输入框')
  clearSession()
  await act(async()=>pending.resolve(notebook(note)))
  assert.deepEqual(added,[])
  assert.deepEqual(calls,Array(5).fill('GET /api/personal'))
})

test('核对遇到重复标识或过期会话不得插入，401 通知重新登录',async t=>{
  const {ui,click,expired,added} = await openMemo(t,notebook(note),notebook(note,note),
    Response.json({error:{message:'请重新登录'}},{status:401}))
  click('放入输入框')
  await ui.findByText(/未收到完整列表/)
  click('放入输入框')
  await ui.findByText(/请重新登录/)
  assert.equal(expired.mock.callCount(),1)
  assert.equal(ui.queryByLabelText('备忘内容'),null)
  assert.deepEqual(added,[])
})
