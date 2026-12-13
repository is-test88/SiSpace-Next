import { PostgresState } from '../postgres/state.ts'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import test, {type TestContext} from 'node:test'
import { createElement } from 'react'
import { JSDOM } from 'jsdom'
import { createApp } from '../http.ts'
import { Directory } from '../identity/index.ts'
import { freshUrl } from './fresh.ts'
import { PgWorkspace } from '../postgres/index.ts'
import type { SchedulePanel, WorkCalendar } from '../schedules/calendar.ts'
import * as api from '../web/api.ts'
import { SchedulesPage } from '../web/schedules.tsx'

type RequestProbe = (path: string, init: RequestInit, send: () => Promise<Response>) => Promise<Response>

// 断言只接收布尔值，失败时避免递归格式化带 React 引用的 DOM。
function assertFocused(target: HTMLElement, label: string) {
  const active = target.ownerDocument.activeElement
  assert.ok(active === target, label + '未聚焦，当前焦点为 ' + (active?.tagName ?? '无'))
}

async function fixture(t: TestContext, start = '2026-12-11T08:59:00+08:00') {
  let now = Date.parse(start)
  let calls = 0
  const url = freshUrl()
  const dir = new Directory(new PostgresState(url), () => now)
  const db = new PgWorkspace(url, async ({text}) => {
    calls++
    if (text === '合成超时') throw new Error('上游错误正文不可回显')
    return {text: '已阅读 ' + text}
  })
  const owner = { tenantId: 'north', userId: 'user' }
  const password = await dir.provision(owner, '测试')
  await db.createEmployee(dir.subject(owner), { name: '顾问', instructions: '提供建议' })
  const app = createApp(db, 'offline', dir).listen(0, '127.0.0.1')
  await once(app, 'listening')
  const addr = app.address()
  assert.ok(addr && typeof addr === 'object')
  const origin = 'http://127.0.0.1:' + addr.port
  const {window} = new JSDOM('<!doctype html><body></body>', { url: origin, pretendToBeVisual: true })
  Object.assign(globalThis, {window, document: window.document, HTMLElement: window.HTMLElement, FormData: window.FormData})
  if (!window.HTMLDialogElement.prototype.showModal) {
    window.HTMLDialogElement.prototype.showModal = function () { this.open = true }
    window.HTMLDialogElement.prototype.close = function () { this.open = false }
  }
  const {render, fireEvent, within, cleanup, act, waitFor} = await import('@testing-library/react')
  t.after(async () => {
    cleanup()
    api.clearSession()
    window.close()
    await new Promise<void>(resolve => app.close(() => resolve()))
    dir.close()
    await db.close()
  })
  const http = globalThis.fetch
  const session = await http(origin + '/api/login', {
    method: 'POST', headers: {origin, 'content-type': 'application/json'},
    body: JSON.stringify({ organization: 'north', username: 'user', password }),
  })
  assert.equal(session.status, 200)
  const cookie = session.headers.get('set-cookie')!.split(';')[0]
  const denied = await http(origin + '/api/schedules', { headers: {cookie, origin} })
  assert.equal(denied.status, 403)
  let requestProbe: RequestProbe | undefined
  type Exchange = {path: string; method: string | undefined; response: Promise<Response>}
  let observed: Exchange[] | undefined
  t.mock.method(globalThis, 'fetch', (path: string, init: RequestInit) => {
    const signals = init.signal ? [init.signal] : []
    if (observed) signals.push(AbortSignal.timeout(app.requestTimeout))
    const send = () => http(origin + path, {...init, headers: {...init.headers, cookie, origin},
      signal: observed ? AbortSignal.any(signals) : init.signal})
    const response = requestProbe ? requestProbe(path, init, send) : send()
    observed?.push({path, method:init.method, response})
    return response
  })
  const data = await api.initialize()
  let opened = ''
  const ui = render(createElement(SchedulesPage, {data, refresh: () => {}, openThread: id => { opened = id }}))
  await ui.findByText(/还没有定时任务/)
  const click = (name: string) => fireEvent.click(ui.getByRole('button', {name}))
  // 分开等待请求发起、真实 HTTP 回执和 React 更新。DOM 查询不承担 PostgreSQL 事务的耗时。
  async function completeRequests(trigger: () => void, expected: [string, string, number?][]) {
    const requests: Exchange[] = []
    observed = requests
    try {
      trigger()
      for (const [index, [method, path, status = 200]] of expected.entries()) {
        await waitFor(() => assert.ok(requests[index], '未发起 ' + method + ' ' + path))
        const request = requests[index]
        assert.equal(request.method, method)
        assert.equal(request.path, path)
        await act(async () => { assert.equal((await request.response).status, status) })
      }
    } finally { observed = undefined }
  }
  return { click, completeRequests, db, dir, owner, ui, within, fireEvent, window, opened: () => opened, data, act, waitFor,
    monitor: (probe: RequestProbe) => { requestProbe = probe },
    postInOtherTab: async (path: string, body: object) => {
      // Tabs in the same browser share the session, but this fetch bypasses the first tab's fault injection.
      const response = await http(origin + '/api' + path, {
        method: 'POST', headers: {cookie, origin, 'X-CSRF-Token': data.session.csrf, 'content-type': 'application/json'},
        body: JSON.stringify(body),
      })
      assert.equal(response.status, 200)
      return await response.json() as SchedulePanel
    },
    calls: () => calls, at: (time: string) => { now = Date.parse(time + ':00+08:00') } }
}

test('任务中心 / React 表单和真实 HTTP，试跑只创建本人私聊，浏览记录可回读', async t => {
  const { click, completeRequests, db, dir, owner, ui, within, fireEvent, window, opened } = await fixture(t)
  click('新建任务')
  const modal = within(ui.getByRole('dialog'))
  fireEvent.change(modal.getByLabelText('任务名称'), {target: {value: '每周检查'}})
  fireEvent.change(modal.getByLabelText('要问的问题'), {target: {value: '如何沟通'}})
  fireEvent.change(modal.getByLabelText('重复周期'), {target: {value: 'fri'}})
  modal.getByText(/若现在启用/)
  click('保存任务')
  await ui.findByText('已暂停')
  assert.ok(ui.getByText('每周检查'))
  click('启用')
  fireEvent.click(within(ui.getByRole('dialog')).getByRole('button', {name: '启用'}))
  await ui.findByText(/下次执行/)
  click('暂停')
  fireEvent.click(within(ui.getByRole('dialog')).getByRole('button', {name: '暂停'}))
  await ui.findByText('已暂停')
  click('试跑一次')
  assert.equal((await db.conversations(dir.subject(owner))).length, 0)
  const [task] = (await api.request<SchedulePanel>('/schedules')).tasks
  await completeRequests(() => click('立即试跑'), [['POST','/api/schedules/' + task.id + '/trial']])
  fireEvent.click(await ui.findByText(/执行记录/))
  click('查看私聊')
  assert.equal((await api.thread(opened())).messages[1].text, '已阅读 如何沟通')
  assert.equal((await db.conversations(dir.subject(owner))).length, 1)
  assert.doesNotMatch(window.document.body.textContent!, /已阅读/)
})

test('任务中心 / 工作日历录入、校验、确认、预览与复用', async t => {
  const { click, ui, within, fireEvent, waitFor } = await fixture(t)
  click('新建任务')
  const modal = within(ui.getByRole('dialog'))
  const change = (label: string, value: string) => fireEvent.change(modal.getByLabelText(label),{target:{value}})
  change('任务名称','测试排班')
  change('要问的问题','今天有哪些核对项')
  change('重复周期','workdays')
  assert.ok(modal.getByText(/系统不自动同步节假日/))
  change('日历版本','合成班表')
  change('休息日期','2026-12-11，2026-12-14')
  change('补班日期','2026-12-11')
  assert.ok(modal.getByText(/同时被设置为休息和补班/))
  const save = modal.getByRole('button',{name:'保存为暂停任务'})
  assert.ok(save.hasAttribute('disabled'))
  change('补班日期','2026-12-12')
  const preview = within(modal.getByRole('list',{name:'预计触发时间'}))
  assert.equal(preview.getAllByRole('listitem').length,5)
  assert.equal(preview.getAllByRole('listitem')[0].textContent,'2026-12-12 09:00 周六补班')
  assert.ok(save.hasAttribute('disabled'))
  await waitFor(() => assert.ok(!(modal.getByRole('checkbox') as HTMLInputElement).disabled))
  fireEvent.click(modal.getByRole('checkbox'))
  assert.equal(save.hasAttribute('disabled'),false)
  change('休息日期','2026-12-11\n2026-12-14')
  assert.ok(save.hasAttribute('disabled'))
  fireEvent.click(modal.getByRole('checkbox'))
  fireEvent.click(save)
  await ui.findByText('已暂停')
  click('启用')
  fireEvent.click(within(ui.getByRole('dialog')).getByRole('button',{name:'启用'}))
  await ui.findByText(/下次执行.*2026-12-12 09:00/)
  click('新建任务')
  const reuse = within(ui.getByRole('dialog'))
  fireEvent.change(reuse.getByLabelText('重复周期'),{target:{value:'workdays'}})
  const choice = await reuse.findByRole('option',{name:'合成班表 · 测试排班'}) as HTMLOptionElement
  fireEvent.change(reuse.getByLabelText('复用本人任务的日历'),{target:{value:choice.value}})
  assert.equal((reuse.getByLabelText('日历版本') as HTMLInputElement).value,'合成班表')
  assert.equal((reuse.getByLabelText('补班日期') as HTMLTextAreaElement).value,'2026-12-12')
  assert.ok(reuse.getByRole('button',{name:'保存为暂停任务'}).hasAttribute('disabled'))
})

function jsonFile(name: string, value: WorkCalendar | string) {
  const bytes = new TextEncoder().encode(typeof value === 'string' ? value : JSON.stringify(value))
  return {name, size:bytes.byteLength, arrayBuffer: async () => bytes.buffer as ArrayBuffer}
}

test('任务中心 / 同名日历按实际日期对照，落库后丢回执与另一标签启用，仅刷新列表', async t => {
  const {click, db, dir, owner, ui, within, fireEvent, data, calls, act, at, window, monitor, postInOtherTab} =
    await fixture(t, '2027-01-08T08:58:00+08:00')
  const draft = {version:'同名班表',start:'2027-01-04',end:'2027-01-18',rest:[],extra:[]}
  const previous = {...draft, rest:['2027-01-08'], extra:['2027-01-09']}
  const {tasks:[created]} = await api.request<SchedulePanel>('/schedules','POST',{
    name:'原任务',employeeId:data.employees[0].id,prompt:'原问题',repeat:'workdays',time:'09:00',
    confirmed:true,calendar:previous,requestId:crypto.randomUUID(),
  })
  const {tasks:[original]} = await api.request<SchedulePanel>('/schedules/' + created.id + '/enable','POST',{version:created.version})
  click('刷新')
  await ui.findByRole('article',{name:'原任务'})

  const writes: {path: string; body: Record<string, unknown>}[] = []
  let failSave = true
  monitor(async (path, init, send) => {
    if (init.method === 'POST') {
      writes.push({path,body:JSON.parse(String(init.body))})
      if (failSave) {
        const committed = await send()
        assert.equal(committed.status, 200)
        await committed.json()
        throw new TypeError('模拟任务落库后丢失回执')
      }
    }
    return send()
  })
  click('核对调休日历')
  const modal = within(ui.getByRole('dialog'))
  assert.equal((modal.getByLabelText('重复周期') as HTMLSelectElement).value,'workdays')
  const upload = modal.getByLabelText('导入新日历')
  const selectFile = (...files: ReturnType<typeof jsonFile>[]) => fireEvent.change(upload, {target:{files}})
  const slow = Promise.withResolvers<ArrayBuffer>()
  selectFile({...jsonFile('先选待完成.json',previous),arrayBuffer:() => slow.promise})
  await modal.findByText('正在读取日历…')
  selectFile(jsonFile('新草稿文件.json',draft))
  await modal.findByText(/已加入草稿 · 新草稿文件/)
  await act(async () => slow.resolve(await jsonFile('旧版.json',previous).arrayBuffer()))
  assert.equal((modal.getByLabelText('休息日期') as HTMLTextAreaElement).value,'')
  selectFile()
  modal.getByText(/已加入草稿 · 新草稿文件/)
  fireEvent.change(modal.getByLabelText('选择原计划'),{target:{value:original.id}})
  const comparison = within(await modal.findByRole('region',{name:'新旧日历执行对照'}))
  const rows = comparison.getAllByRole('row')
  assert.equal(rows.length,7)
  assert.deepEqual(within(rows[1]).getAllByRole('cell').map(cell => cell.textContent), ['无执行','2027-01-08 09:00'])
  assert.deepEqual(within(rows[2]).getAllByRole('cell').map(cell => cell.textContent), ['2027-01-09 09:00','无执行'])
  assert.match(rows[3].textContent!,/不变.*2027-01-11 09:00.*2027-01-11 09:00/)
  comparison.getByText(/新增出勤 1 天，改为休息 1 天/)
  assert.match(comparison.getByText('新增出勤').parentElement!.textContent!,/2027-01-08/)
  assert.match(comparison.getByText('改为休息').parentElement!.textContent!,/2027-01-09/)
  const change = (label: string, value: string) => fireEvent.change(modal.getByLabelText(label),{target:{value}})
  change('任务名称','新草稿')
  change('要问的问题','哪些事项需要核对？')
  selectFile(jsonFile('坏日历.json','{'))
  await modal.findByText(/有效的 JSON.*已保留草稿/)
  assert.equal((modal.getByLabelText('任务名称') as HTMLInputElement).value,'新草稿')
  comparison.getByText('新增执行')
  assert.equal(writes.length,0)
  assert.deepEqual((await api.request<SchedulePanel>('/schedules')).tasks,[original])

  const save = modal.getByRole('button',{name:'保存为暂停任务'})
  assert.ok(save.hasAttribute('disabled'))
  fireEvent.click(modal.getByRole('checkbox'))
  fireEvent.click(save)
  await modal.findByText(/暂时无法确认是否保存/)
  assert.equal((modal.getByLabelText('要问的问题') as HTMLTextAreaElement).value,'哪些事项需要核对？')
  comparison.getByText('减少执行')
  const {tasks:[pendingReceipt, prior]} = await api.request<SchedulePanel>('/schedules')
  assert.equal(pendingReceipt.name,'新草稿')
  assert.equal(pendingReceipt.nextAt,null)
  assert.deepEqual(prior,original)
  const {tasks:[enabled]} = await postInOtherTab('/schedules/' + pendingReceipt.id + '/enable',
    {version:pendingReceipt.version})
  assert.equal(enabled.id,pendingReceipt.id)
  assert.equal(enabled.nextAt,Date.parse('2027-01-08T09:00:00+08:00'))

  failSave = false
  at('2027-01-08T08:59')
  fireEvent(window.document, new window.Event('visibilitychange'))
  click('刷新任务列表')
  await comparison.findByText(/基准 2027-01-08 08:59/)
  modal.getByText(/暂时无法确认是否保存/)
  assert.match(modal.getByRole('list',{name:'当前任务列表'}).textContent!,/新草稿.*已启用/)
  assert.ok(modal.queryByRole('button',{name:'保存为暂停任务'}) === null)
  fireEvent.submit(modal.getByLabelText('任务名称').closest('form')!)
  assert.ok(ui.queryByText(/已保存为暂停任务|保存请求已处理/) === null)
  assert.equal(writes.length,1)
  assert.equal(writes[0].path,'/api/schedules')
  assert.deepEqual(Object.keys(writes[0].body).sort(),['calendar','confirmed','employeeId','name','prompt','repeat','requestId','time'])
  assert.deepEqual(writes[0].body.calendar,draft)
  const {tasks} = await api.request<SchedulePanel>('/schedules')
  assert.deepEqual(tasks,[enabled,original])
  assert.deepEqual(enabled.runs,[])
  assert.equal(calls(),0)
  assert.deepEqual(await db.conversations(dir.subject(owner)),[])
})

test('任务中心 / 执行对照相同保留确认，跨触发时间需重新确认，保存时也查最新预览', async t => {
  const {click, completeRequests, ui, within, fireEvent, data, at, window, monitor} = await fixture(t, '2027-01-08T08:57:00+08:00')
  const draft = {version:'草稿班表',start:'2027-01-04',end:'2027-01-22',rest:[],extra:[]}
  const {tasks:[original]} = await api.request<SchedulePanel>('/schedules','POST',{
    name:'周六补班版', employeeId:data.employees[0].id, prompt:'原问题', repeat:'workdays', time:'09:00',
    confirmed:true, calendar:{...draft,rest:['2027-01-08'],extra:['2027-01-09']}, requestId:crypto.randomUUID(),
  })
  let writes = 0
  monitor(async (path, init, send) => {
    if (path === '/api/schedules' && init.method === 'POST') writes++
    return send()
  })

  click('刷新')
  await ui.findByRole('article',{name:original.name})
  click('核对调休日历')
  const modal = within(ui.getByRole('dialog'))
  const change = (label: string, value: string) => fireEvent.change(modal.getByLabelText(label),{target:{value}})
  change('任务名称','跨时点草稿')
  change('要问的问题','哪些日期调整了？')
  fireEvent.change(modal.getByLabelText('导入新日历'),{target:{files:[jsonFile('新日历.json',draft)]}})
  change('选择原计划',original.id)
  const comparison = within(await modal.findByRole('region',{name:'新旧日历执行对照'}))
  assert.match(comparison.getAllByRole('row')[1].textContent!,/新增执行.*2027-01-08 09:00/)
  const confirm = modal.getByRole('checkbox') as HTMLInputElement
  const save = modal.getByRole('button',{name:'保存为暂停任务'}) as HTMLButtonElement
  fireEvent.click(confirm)
  assert.ok(confirm.checked && !save.disabled)

  const refresh = () => fireEvent(window.document, new window.Event('visibilitychange'))
  at('2027-01-08T08:59')
  refresh()
  await comparison.findByText(/基准 2027-01-08 08:59/)
  assert.ok(confirm.checked && !save.disabled)
  at('2027-01-08T09:01')
  refresh()
  await comparison.findByText(/基准 2027-01-08 09:01/)
  assert.match(comparison.getAllByRole('row')[1].textContent!,/减少执行.*2027-01-09 09:00/)
  assert.ok(!confirm.checked && save.disabled)

  // The server clock can advance before the next browser refresh.
  change('北京时间','09:05')
  fireEvent.click(confirm)
  assert.ok(confirm.checked && !save.disabled)
  at('2027-01-08T09:06')
  fireEvent.click(save)
  await comparison.findByText(/基准 2027-01-08 09:06/)
  assert.ok(!confirm.checked && save.disabled)
  assert.equal(writes,0)
  assert.equal((modal.getByLabelText('选择原计划') as HTMLSelectElement).value,original.id)
  assert.equal((modal.getByLabelText('任务名称') as HTMLInputElement).value,'跨时点草稿')
  assert.equal((modal.getByLabelText('要问的问题') as HTMLTextAreaElement).value,'哪些日期调整了？')
  modal.getByText(/已加入草稿 · 新日历/)
  fireEvent.click(confirm)
  await completeRequests(() => fireEvent.click(save), [['GET','/api/schedules'],['POST','/api/schedules']])
  await ui.findByText(/保存请求已处理/)
  assert.equal(writes,1)
})

test('任务中心 / 保存前读取断线，预览恢复后重新确认才写入一次', async t => {
  const {click, ui, within, fireEvent, data, calls, db, dir, owner, monitor} =
    await fixture(t, '2027-01-08T08:59:00+08:00')
  const draft = {version:'恢复测试版',start:'2027-01-04',end:'2027-01-18',rest:[],extra:[]}
  const {tasks:[original]} = await api.request<SchedulePanel>('/schedules','POST',{
    name:'原计划', employeeId:data.employees[0].id, prompt:'原问题', repeat:'workdays', time:'09:00',
    confirmed:true, calendar:{...draft,rest:['2027-01-08'],extra:['2027-01-09']}, requestId:crypto.randomUUID(),
  })
  let failRead = false
  let failedReads = 0
  let writes = 0
  monitor((path, init, send) => {
    if (path === '/api/schedules' && init.method === 'POST') writes++
    if (path === '/api/schedules' && init.method === 'GET' && failRead) {
      failedReads++
      return Promise.reject(new TypeError('模拟保存前读取断线'))
    }
    return send()
  })

  click('刷新')
  await ui.findByRole('article',{name:original.name})
  click('核对调休日历')
  const modal = within(ui.getByRole('dialog'))
  const name = modal.getByLabelText('任务名称') as HTMLInputElement
  const prompt = modal.getByLabelText('要问的问题') as HTMLTextAreaElement
  const prior = modal.getByLabelText('选择原计划') as HTMLSelectElement
  fireEvent.change(name,{target:{value:'断线后保存'}})
  fireEvent.change(prompt,{target:{value:'恢复后有哪些执行变化？'}})
  fireEvent.change(modal.getByLabelText('导入新日历'),{target:{files:[jsonFile('恢复.json',draft)]}})
  fireEvent.change(prior,{target:{value:original.id}})
  await modal.findByRole('region',{name:'新旧日历执行对照'})
  const confirm = modal.getByRole('checkbox') as HTMLInputElement
  const save = modal.getByRole('button',{name:'保存为暂停任务'}) as HTMLButtonElement
  fireEvent.click(confirm)
  assert.ok(!save.disabled)

  failRead = true
  fireEvent.click(save)
  await modal.findByText(/暂时无法核对执行预览/)
  assert.equal(failedReads,1)
  assert.ok(!confirm.checked && confirm.disabled && save.disabled)
  assert.equal(writes,0)

  failRead = false
  click('重新核对预览')
  await modal.findByRole('region',{name:'新旧日历执行对照'})
  modal.getByText('请再次核对执行预览后保存。')
  assert.ok(modal.queryByText(/暂时无法核对执行预览/) === null)
  assert.ok(!modal.queryByText(/无法连接服务/),'已恢复的预览仍显示上次网络错误')
  assert.equal(name.value,'断线后保存')
  assert.equal(prompt.value,'恢复后有哪些执行变化？')
  assert.equal(prior.value,original.id)
  assert.ok(!confirm.checked && !confirm.disabled && save.disabled)
  fireEvent.click(save)
  assert.equal(writes,0)
  assert.deepEqual((await api.request<SchedulePanel>('/schedules')).tasks,[original])

  fireEvent.click(confirm)
  fireEvent.click(save)
  await ui.findByText(/保存请求已处理/)
  const {tasks} = await api.request<SchedulePanel>('/schedules')
  assert.equal(writes,1)
  assert.equal(tasks.length,2)
  assert.equal(tasks[0].name,'断线后保存')
  assert.equal(tasks[0].nextAt,null)
  assert.deepEqual(tasks[0].runs,[])
  assert.deepEqual(tasks[1],original)
  assert.equal(calls(),0)
  assert.deepEqual(await db.conversations(dir.subject(owner)),[])
})

test('任务中心 / 回执无法唯一定位时给出核对入口，刷新只读', async t => {
  const {click, ui, within, fireEvent, data, monitor} = await fixture(t)
  const {tasks:[first]} = await api.request<SchedulePanel>('/schedules','POST',{
    name:'同名同内容', employeeId:data.employees[0].id, prompt:'测试问题', repeat:'daily', time:'09:00',
    requestId:crypto.randomUUID(),
  })
  await api.request('/schedules/' + first.id + '/enable','POST',{version:first.version})
  let writes = 0
  let refreshRead: PromiseWithResolvers<void> | undefined
  monitor(async (path, init, send) => {
    if (path === '/api/schedules' && init.method === 'POST') writes++
    const response = await send()
    if (path === '/api/schedules' && init.method === 'GET') refreshRead?.resolve()
    return response
  })
  click('新建任务')
  const modal = within(ui.getByRole('dialog'))
  fireEvent.change(modal.getByLabelText('任务名称'),{target:{value:'同名同内容'}})
  fireEvent.change(modal.getByLabelText('要问的问题'),{target:{value:'测试问题'}})
  click('保存任务')
  await ui.findByText(/保存请求已处理，请核对任务列表/)
  assert.ok(ui.queryByText(/已保存为暂停任务|任务已保存，当前状态/) === null)
  refreshRead = Promise.withResolvers<void>()
  click('刷新任务列表')
  await refreshRead.promise
  const {tasks} = await api.request<SchedulePanel>('/schedules')
  assert.equal(writes,1)
  assert.equal(tasks.length,2)
  assert.equal(tasks.find(task => task.id === first.id)?.nextAt,Date.parse('2026-12-11T09:00:00+08:00'))
})

test('任务中心 / 覆盖不重叠、到期、旧任务删除以及重新选择', async t => {
  const {click, ui, within, fireEvent, data, at, window, monitor} = await fixture(t, '2027-01-08T23:58:00+08:00')
  const old = {version:'1 月日历',start:'2027-01-04',end:'2027-01-08',rest:[],extra:[]}
  const draft = {...old,version:'2 月日历',start:'2027-02-01',end:'2027-02-19'}
  const create = async (name: string, calendar: WorkCalendar) => {
    const {tasks} = await api.request<SchedulePanel>('/schedules','POST',{
      name,employeeId:data.employees[0].id,prompt:'测试问题',repeat:'workdays',time:'23:59',
      confirmed:true,calendar,requestId:crypto.randomUUID(),
    })
    return tasks[0]
  }
  const deleted = await create('将删除的任务', old)
  const remaining = await create('可重新选择的任务', {...draft, rest:['2027-02-01']})
  click('刷新')
  await ui.findByRole('article',{name:deleted.name})
  click('核对调休日历')
  const modal = within(ui.getByRole('dialog'))
  fireEvent.change(modal.getByLabelText('北京时间'),{target:{value:'23:59'}})
  fireEvent.change(modal.getByLabelText('选择原计划'),{target:{value:deleted.id}})
  fireEvent.change(modal.getByLabelText('导入新日历'),{target:{files:[jsonFile('新日历.json',draft)]}})
  const compare = within(await modal.findByRole('region',{name:'新旧日历执行对照'}))
  compare.getByText(/有效期无重叠，无法比较/)
  compare.getByText(/有效期内仅 1 次/)
  assert.ok(compare.queryByText('减少执行') === null)
  const confirm = modal.getByRole('checkbox') as HTMLInputElement
  const save = modal.getByRole('button',{name:'保存为暂停任务'}) as HTMLButtonElement
  fireEvent.click(confirm)
  assert.ok(confirm.checked && !save.disabled)
  let failed = true
  monitor(async (path, init, send) => {
    if (failed && path === '/api/schedules' && init.method === 'GET') throw new TypeError('读取失败')
    return send()
  })
  const refresh = () => fireEvent(window.document, new window.Event('visibilitychange'))
  refresh()
  await modal.findByText(/暂时无法核对执行预览/)
  assert.ok(modal.queryByRole('region',{name:'新旧日历执行对照'}) === null)
  modal.getByRole('region',{name:'新草稿执行预览'})
  assert.ok(!confirm.checked && confirm.disabled && save.disabled)
  failed = false
  click('重新核对预览')
  await modal.findByRole('region',{name:'新旧日历执行对照'})
  assert.ok(!confirm.checked && !confirm.disabled && save.disabled)
  fireEvent.click(confirm)
  at('2027-01-09T00:00')
  assert.equal((await api.request<SchedulePanel>('/schedules')).now,Date.parse('2027-01-09T00:00:00+08:00'))
  refresh()
  await modal.findByText(/日历已到期/)
  assert.ok(!confirm.checked && save.disabled)
  fireEvent.click(confirm)
  await api.request('/schedules/' + deleted.id + '/remove','POST',{version:deleted.version})
  refresh()
  await modal.findByText(/原任务日历已不可用/)
  assert.ok(!confirm.checked && save.disabled)
  assert.ok(modal.queryByRole('region',{name:'新旧日历执行对照'}) === null)
  assert.ok(modal.queryByRole('option',{name:/将删除的任务/}) === null)
  modal.getByRole('region',{name:'新草稿执行预览'})
  click('仅核对新草稿')
  assert.ok(!confirm.checked && !confirm.disabled && save.disabled)
  fireEvent.change(modal.getByLabelText('选择原计划'),{target:{value:remaining.id}})
  const selected = within(await modal.findByRole('region',{name:'新旧日历执行对照'}))
  selected.getByText('新增执行')
  selected.getByText('移出前五次')
  assert.ok(selected.queryByText('减少执行') === null)
  click('取消')
  assert.ok(ui.queryByRole('dialog') === null)
  assert.deepEqual((await api.request<SchedulePanel>('/schedules')).tasks,[remaining])
})

test('任务中心 / 汇总待核对、错过执行和日历截止，核对防双击及旧刷新覆盖', async t => {
  const {monitor, click, db, dir, owner, data, ui, within, fireEvent, calls, at, act, completeRequests, waitFor} = await fixture(t, '2026-12-11T23:56:00+08:00')
  const create = async (name: string, extra: object = {}) => {
    const {tasks} = await api.request<SchedulePanel>('/schedules', 'POST', {
      name, employeeId: data.employees[0].id, prompt: '合成问题', time: '09:00', repeat: 'daily',
      requestId: crypto.randomUUID(), ...extra,
    })
    return tasks[0]
  }
  const review = await create('需查回执', {prompt: '合成超时'})
  const missed = await create('错过的安排', {time: '23:57'})
  const calendar = {version: '合成班表', start: '2026-12-11', end: '2026-12-19', rest: [], extra: ['2026-12-12']}
  await create('即将到期', {repeat: 'workdays', confirmed: true, calendar})
  await create('窗口之外', {repeat: 'workdays', confirmed: true, calendar: {...calendar, end: '2026-12-20'}})
  await api.request('/schedules/' + missed.id + '/enable', 'POST', {version: missed.version})
  await api.request('/schedules/' + review.id + '/trial', 'POST', {requestId: 'trial'})
  at('2026-12-11T23:59')
  await dir.schedules.tick(dir, db, new AbortController().signal)
  click('刷新')
  const summary = within(await ui.findByRole('region', {name: '执行关注'}))
  assert.match((await summary.findByText('错过的安排')).parentElement!.textContent!, /2026-12-11 23:57.*未补跑/)
  assert.ok(summary.getByText(/每项任务最近 20 条/))
  assert.ok(summary.getByText('需查回执'))
  assert.ok(summary.getByText(/没有可打开的私聊/))
  assert.doesNotMatch(summary.getByRole('list', {name: '待核对'}).textContent!, /上游错误正文/)
  assert.ok(summary.queryByText('即将到期') === null)

  at('2026-12-12T00:00')
  click('刷新')
  const expiring = await summary.findByText('即将到期')
  assert.match(expiring.parentElement!.textContent!, /2026-12-20 00:00 失效.*有效至 2026-12-19/)
  assert.ok(summary.queryByText('窗口之外') === null)
  fireEvent.click(within(summary.getByRole('list', {name: '错过执行'})).getByRole('button', {name: '查看执行记录'}))
  assert.match(ui.getByRole('article', {name: '错过的安排'}).querySelector('details[open]')!.textContent!, /已跳过/)

  fireEvent.click(summary.getByRole('button', {name: '复制日历新建'}))
  const renewal = within(ui.getByRole('dialog'))
  assert.equal((renewal.getByLabelText('补班日期') as HTMLTextAreaElement).value, '2026-12-12')
  assert.ok(renewal.getByRole('button', {name: '保存为暂停任务'}).hasAttribute('disabled'))
  fireEvent.change(renewal.getByLabelText('任务名称'), {target: {value: '续期样例'}})
  fireEvent.change(renewal.getByLabelText('日历版本'), {target: {value: '合成班表续期'}})
  fireEvent.change(renewal.getByLabelText('截止日期'), {target: {value: '2026-12-25'}})
  await renewal.findByRole('region',{name:'新旧日历执行对照'})
  fireEvent.click(renewal.getByRole('checkbox'))
  fireEvent.click(renewal.getByRole('button', {name: '保存为暂停任务'}))
  assert.match((await ui.findByRole('article', {name: '续期样例'})).textContent!, /已暂停/)
  assert.equal((await api.request<SchedulePanel>('/schedules')).tasks.find(task => task.name === '即将到期')?.calendar?.end, '2026-12-19')

  const old = Promise.withResolvers<void>()
  const captured = Promise.withResolvers<void>()
  const read = Promise.withResolvers<void>()
  let hold = true
  let offline = false
  let posts = 0
  monitor(async (path, init, send) => {
    if (offline) throw new TypeError('模拟断线')
    const response = await send()
    if (path.endsWith('/review') && init.method === 'POST') posts++
    if (path === '/api/schedules' && init.method === 'GET' && hold) {
      hold = false
      captured.resolve()
      await old.promise
      const json = response.json.bind(response)
      response.json = async () => {
        const body = await json()
        read.resolve()
        return body
      }
    }
    return response
  })
  try {
    click('刷新')
    await captured.promise
    fireEvent.click(summary.getByRole('button', {name: '核对结果'}))
    const confirm = within(ui.getByRole('dialog')).getByRole('button', {name: '确认已核对'})
    await completeRequests(() => {
      fireEvent.click(confirm)
      fireEvent.click(confirm)
    }, [['POST', '/api/schedules/' + review.id + '/review']])
    const status = await ui.findByRole('status')
    assert.match(status.textContent!, /已核对/)
    await waitFor(() => assertFocused(status, '核对回执'))
    await act(async () => {
      old.resolve()
      await read.promise
    })
  } finally {
    old.resolve()
  }
  await ui.findByText('当前没有待核对记录。')
  assert.ok(summary.queryByText('需查回执') === null)
  assert.equal(posts, 1)
  assert.equal(calls(), 1)
  assert.equal((await db.conversations(dir.subject(owner))).length, 0)

  offline = true
  click('刷新')
  await ui.findByText(/无法连接服务/)
  assert.ok(ui.queryByRole('region', {name: '执行关注'}) === null)
  offline = false
  click('刷新')
  await ui.findByText('当前没有待核对记录。')
  assert.equal(calls(), 1)
})

for (const scenario of ['未送达','删除','重复','回执残缺','超界时间','无效周期','服务异常','错误状态','错误代码']) {
  test('任务中心 / 待核只读、刷新失败恢复、确认丢弃 · ' + scenario, async t => {
    const {click, ui, within, fireEvent, window, monitor, postInOtherTab, db, dir, owner, calls} = await fixture(t)
    const writes: Record<string, unknown>[] = []
    let reads = 0
    let offline = false
    let committed: SchedulePanel | undefined
    monitor(async (path, init, send) => {
      assert.equal(path,'/api/schedules')
      if (init.method === 'GET') {
        reads++
        if (offline) throw new TypeError('列表断线')
        return send()
      }
      writes.push(JSON.parse(String(init.body)))
      if (scenario !== '未送达') committed = await (await send()).json() as SchedulePanel
      if (scenario === '回执残缺') return Response.json({now:committed!.now, tasks:[{}]})
      if (scenario === '超界时间') return Response.json({...committed,now:Number.MAX_SAFE_INTEGER})
      if (scenario === '无效周期') return Response.json({...committed,tasks:[{...committed!.tasks[0],repeat:'unknown'}]})
      if (scenario === '错误状态') return Response.json({error:{code:'INVALID_SCHEDULE',message:'错误的回应'}},{status:500})
      if (scenario === '错误代码') return Response.json({error:{code:'INVALID_INPUT',message:'错误的回应'}},{status:409})
      if (scenario === '服务异常') return Response.json({error:{code:'INTERNAL',message:'服务异常'}},{status:500})
      throw new TypeError('断线')
    })
    click('新建任务')
    const dialog = ui.getByRole('dialog')
    const modal = within(dialog)
    const name = modal.getByLabelText('任务名称') as HTMLInputElement
    fireEvent.change(name,{target:{value:'同一任务'}})
    fireEvent.change(modal.getByLabelText('要问的问题'),{target:{value:'核对'}})
    // 在提示首次聚焦时同步模拟切回标签，覆盖浏览器绘制前的监听清理窗口。
    let focusReads: number | undefined
    dialog.addEventListener('focusin', event => {
      if (focusReads !== undefined || event.target !== dialog.querySelector('[role="alert"]')) return
      const start = reads
      window.dispatchEvent(new window.Event('focus'))
      window.document.dispatchEvent(new window.Event('visibilitychange'))
      focusReads = reads - start
    })
    click('保存任务')
    fireEvent.submit(name.form!)
    const warning = await modal.findByText(/暂时无法确认是否保存/)
    assert.equal(focusReads,0)
    assertFocused(warning, '待核提示')
    assert.ok(name.matches(':disabled'))
    assert.equal(name.value,'同一任务')
    const task = committed?.tasks[0]
    if (scenario === '删除') await postInOtherTab('/schedules/' + task!.id + '/remove',{version:task!.version})
    if (scenario === '重复') await postInOtherTab('/schedules',{...writes[0],requestId:crypto.randomUUID()})
    const before = reads
    window.dispatchEvent(new window.Event('focus'))
    fireEvent(window.document,new window.Event('visibilitychange'))
    fireEvent.compositionStart(name)
    fireEvent.keyDown(name,{key:'Enter',isComposing:true})
    fireEvent.compositionEnd(name)
    fireEvent.submit(name.form!)
    assert.equal(reads,before)
    offline = true
    click('刷新任务列表')
    await modal.findByText(/暂时无法读取列表/)
    offline = false
    const count = scenario === '重复' ? 2 : scenario === '删除' || scenario === '未送达' ? 0 : 1
    for (let i = 0; i < 2; i++) {
      click('刷新任务列表')
      await modal.findByText(new RegExp('当前列表共 ' + count + ' 项'))
      assert.ok(warning.isConnected)
      assert.ok(modal.queryByRole('button',{name:'保存任务'}) === null)
      fireEvent.submit(name.form!)
    }
    assert.equal(reads,before + 3)
    fireEvent(dialog,new window.Event('cancel',{cancelable:true}))
    modal.getByText(/关闭不会撤销.*可能造成重复/)
    assertFocused(modal.getByRole('button',{name:'保留草稿'}), '保留草稿')
    click('保留草稿')
    click('关闭')
    click('保留草稿')
    click('关闭并丢弃草稿')
    click('确认丢弃草稿')
    assert.ok(ui.queryByRole('dialog') === null)
    click('新建任务')
    assert.equal((ui.getByLabelText('任务名称') as HTMLInputElement).value,'')
    click('取消')
    assert.equal(writes.length,1)
    const {tasks} = await api.request<SchedulePanel>('/schedules')
    assert.equal(tasks.length,count)
    assert.ok(tasks.every(t => t.nextAt === null && !t.calendar && !t.runs.length))
    assert.equal(calls(),0)
    assert.deepEqual(await db.conversations(dir.subject(owner)),[])
  })
}

test('任务中心 / 明确拒绝后本人修正再保存，唯一相似也不推断归属', async t => {
  const {click, ui, fireEvent, monitor, completeRequests, waitFor} = await fixture(t)
  const keys: string[] = []
  monitor(async (_, init, send) => {
    if (init.method === 'POST') keys.push(JSON.parse(String(init.body)).requestId)
    return send()
  })
  click('新建任务')
  const name = ui.getByLabelText('任务名称')
  fireEvent.change(name,{target:{value:'  '}})
  fireEvent.change(ui.getByLabelText('要问的问题'),{target:{value:'合成问题'}})
  await completeRequests(() => click('保存任务'), [['POST', '/api/schedules', 400]])
  await ui.findByText(/任务名称不能为空/)
  assert.deepEqual((await api.request<SchedulePanel>('/schedules')).tasks,[])
  fireEvent.change(name,{target:{value:'已核对'}})
  await completeRequests(() => click('保存任务'), [['POST', '/api/schedules']])
  const notice = await ui.findByText(/保存请求已处理/)
  await waitFor(() => assertFocused(notice, '保存回执'))
  assert.ok(ui.queryByText(/已保存为暂停任务|任务已保存，当前状态/) === null)
  assert.equal(keys.length,2)
  assert.equal(new Set(keys).size,1)
})

test('任务中心 / 待核刷新发现授权失效时清除草稿', async t => {
  const {click, ui, fireEvent, monitor} = await fixture(t)
  let revoked = false
  monitor(async (_, init, send) => {
    if (init.method === 'POST') throw new TypeError('未送达')
    if (revoked) return Response.json({error:{code:'FORBIDDEN',message:'拒绝'}},{status:403})
    return send()
  })
  click('新建任务')
  fireEvent.change(ui.getByLabelText('任务名称'),{target:{value:'旧草稿'}})
  fireEvent.change(ui.getByLabelText('要问的问题'),{target:{value:'旧问题'}})
  click('保存任务')
  await ui.findByText(/暂时无法确认是否保存/)
  revoked = true
  click('刷新任务列表')
  await ui.findByText(/请核对权限后重新进入/)
  assert.ok(ui.queryByRole('dialog') === null)
  assert.ok(ui.queryByDisplayValue('旧问题') === null)
})

test('任务中心 / 切换组织、账号或撤权隔离迟到的创建响应', async t => {
  const {click, ui, fireEvent, monitor, data, act} = await fixture(t)
  for (const next of [{...data,employees:data.employees.map(e => ({...e,accessVersion:'renewed'}))},
    {...data,session:{...data.session,organization:'other'}},
    {...data,session:{...data.session,userId:'other'}},{...data,employees:[]}]) {
    const started = Promise.withResolvers<void>()
    const late = Promise.withResolvers<Response>()
    monitor(async (_,init) => {
      if (init.method === 'POST') {
        started.resolve()
        return late.promise
      }
      return Response.json({now:Date.now(),tasks:[]})
    })
    await ui.findByText(/还没有定时任务/)
    click('新建任务')
    fireEvent.change(ui.getByLabelText('任务名称'),{target:{value:'旧草稿'}})
    fireEvent.change(ui.getByLabelText('要问的问题'),{target:{value:'旧问题'}})
    click('保存任务')
    await started.promise
    ui.rerender(createElement(SchedulesPage,{data:next,refresh:()=>{},openThread:()=>{}}))
    await act(async () => late.resolve(Response.json({now:Date.now(),tasks:[]})))
    assert.ok(ui.queryByRole('dialog') === null)
    assert.ok(ui.queryByText(/保存请求已处理|暂时无法确认/) === null)
    ui.getByText(/请核对权限后重新进入/)
  }
})

test('任务中心 / 待核刷新返回前丢弃并重开，迟到的结果不得覆盖新草稿', async t => {
  const {click, ui, fireEvent, monitor, act} = await fixture(t)
  const late = Promise.withResolvers<Response>()
  let hold = false
  let attempts = 0
  monitor(async (_, init, send) => {
    if (init.method === 'POST') {
      attempts++
      throw new TypeError('断线')
    }
    return hold ? late.promise : send()
  })
  click('新建任务')
  fireEvent.change(ui.getByLabelText('任务名称'),{target:{value:'旧草稿'}})
  fireEvent.change(ui.getByLabelText('要问的问题'),{target:{value:'旧问题'}})
  click('保存任务')
  await ui.findByText(/暂时无法确认是否保存/)
  hold = true
  click('刷新任务列表')
  await ui.findByText(/正在刷新任务列表/)
  hold = false
  click('关闭并丢弃草稿')
  click('确认丢弃草稿')
  click('新建任务')
  fireEvent.change(ui.getByLabelText('任务名称'),{target:{value:'新草稿'}})
  await act(async () => late.resolve(Response.json({error:{code:'FORBIDDEN'}},{status:403})))
  ui.getByDisplayValue('新草稿')
  assert.ok(ui.queryByText(/暂时无法确认|请核对权限后重新进入/) === null)
  assert.equal(attempts,1)
})

test('Cron / 修正无解规则、跨分钟重新核对、只存暂停、启用与试跑独立确认', async t => {
  const {click,ui,within,fireEvent,waitFor,calls,at,monitor} = await fixture(t)
  const posts: string[] = []
  monitor(async (path, init, send) => {
    if (init.method === 'POST') posts.push(path)
    return send()
  })
  click('新建任务')
  const modal = within(ui.getByRole('dialog'))
  const change = (label: string, value: string) => fireEvent.change(modal.getByLabelText(label),{target:{value}})
  change('任务名称','每分钟检查')
  change('要问的问题','如何记录？')
  change('重复周期','cron')
  const label = 'Cron 表达式（北京时间）'
  change(label,'0 0 30 2 *')
  modal.getByText(/没有符合条件的日期/)
  assert.ok(modal.queryByRole('checkbox') === null)
  for (const time of ['0 9 */1 * 1', '0 9 1 * */1']) {
    change(label,time)
    modal.getByText(/所选月份每天都会执行/)
    modal.getByText(/每月 · 每天 · 每个匹配日 1 次/)
    assert.match(modal.getAllByRole('listitem')[1].textContent!,/2026-12-12 09:00 周六/)
  }
  change(label,'0 9 * * 1')
  modal.getByText(/每月 · 周一 · 每个匹配日 1 次/)
  assert.match(modal.getAllByRole('listitem')[0].textContent!,/2026-12-14 09:00 周一/)
  change(label,'* * * * *')
  modal.getByText(/每个匹配日 1440 次/)
  modal.getByText(/每次咨询都可能产生费用/)
  assert.equal(modal.getAllByRole('listitem').length,5)
  const box = () => modal.getByRole('checkbox') as HTMLInputElement
  await waitFor(() => assert.ok(!box().disabled))
  fireEvent.click(box())
  change(label,'*/15 9 1 * 1')
  modal.getByText(/1 日或周一/)
  assert.ok(!box().checked)
  change(label,'* * * * *')
  fireEvent.click(box())
  at('2026-12-11T09:00')
  click('保存为暂停任务')
  await modal.findByText(/请再次核对/)
  assert.ok(!box().checked)
  assert.deepEqual(posts,[])
  fireEvent.click(box())
  click('保存为暂停任务')
  await ui.findByText('已暂停')
  assert.deepEqual(posts,['/api/schedules'])
  click('启用')
  within(ui.getByRole('dialog')).getByText(/每个匹配日 1440 次/)
  click('取消')
  click('试跑一次')
  assert.equal(calls(),0)
  click('取消')
  assert.equal(posts.length,1)
})

test('任务中心 / 同一任务只列一次，未知优先，逐次定位不写入，失权后撤下入口', async t => {
  const {click, ui, within, fireEvent, monitor, data, calls} = await fixture(t)
  const now = Date.parse('2026-12-11T08:59:00+08:00')
  const name = '合成诊断'.repeat(15)
  const task: SchedulePanel['tasks'][number] = {
    id: 'mixed', name, prompt: '不带入查账的提问', time: '09:00', repeat: 'workdays',
    calendar: {version: '临期版本', start: '2026-12-01', end: '2026-12-16', rest: [], extra: []},
    employeeId: data.employees[0].id, nextAt: null, version: 3,
    runs: Array.from({length: 20}, (_, i) => ({
      id: 'record-' + i, slot: now - i * 60000, kind: 'auto', chatId: null,
      state: i === 19 ? 'review' : i === 18 ? 'cancelled' : 'missed',
      reason: i === 0 ? '上次执行尚未完成，本次跳过。' : '不可回显的上游信息',
    })),
  }
  const other = {...task, id: 'other', name: '另一个任务', employeeId: 'unavailable', runs: []}
  const writes: string[] = []
  monitor(async (path, init, send) => {
    if (init.method !== 'GET') writes.push(path)
    if (path === '/api/schedules') return Response.json({now, tasks: [other, task]})
    return send()
  })
  click('刷新')
  const region = within(await ui.findByRole('region', {name: '执行关注'}))
  assert.equal(region.getAllByText(name).length, 1)
  const group = within(region.getByRole('list', {name: '待核对'}))
  assert.ok(group.getByText('可能已调用 2 次 · 已跳过 18 次'))
  assert.ok(group.getByText(/临期版本有效至/))
  assert.ok(group.getByText(/已要求停止/))
  assert.ok(group.getByText(/上次执行尚未完成/))
  assert.equal(group.getAllByText(/^执行编号 /).length, 20)
  assert.doesNotMatch(region.getByRole('list', {name: '待核对'}).textContent!, /不可回显|不带入查账/)
  assert.ok(within(region.getByRole('list', {name: '当前不可咨询'})).getByText('另一个任务'))
  fireEvent.click(group.getByText('其余 19 条异常'))
  const row = group.getByText('执行编号 record-19').parentElement!
  fireEvent.click(within(row).getByRole('button', {name: '查看执行记录'}))
  assert.equal(document.activeElement?.id, 'schedule-run-record-19')
  assert.match(document.activeElement!.textContent!, /08:40.*待核对/)
  fireEvent.click(group.getByRole('button', {name: '核对结果'}))
  assert.match(ui.getByRole('dialog').textContent!, /全部待核对记录/)
  fireEvent.click(within(ui.getByRole('dialog')).getByRole('button', {name: '取消'}))
  task.employeeId = 'unavailable'
  task.runs[19].state = 'checked'
  task.runs[18].chatId = 'hidden'
  click('刷新')
  await group.findByText('可能已调用 1 次 · 已跳过 18 次')
  assert.doesNotMatch(ui.container.textContent!, /不可回显的上游信息/)
  assert.ok(group.queryByRole('button', {name: '核对结果'}) === null)
  assert.ok(region.queryByRole('button', {name: '查看私聊'}) === null)
  assert.ok(region.queryByRole('button', {name: '复制日历新建'}) === null)
  assert.deepEqual(writes, [])
  assert.equal(calls(), 0)
})

test('任务中心 / 同名同分钟按执行编号选择、返回、刷新与失权，不触发额外请求', async t => {
  const {click, ui, within, fireEvent, monitor, data, calls, opened, completeRequests} = await fixture(t)
  const now = Date.parse('2026-12-11T08:59:00+08:00')
  const tasks: SchedulePanel['tasks'] = ['甲', '乙'].map((id, index) => ({
    id, name: '同名任务', prompt: '问题', time: '09:00', repeat: 'daily',
    employeeId: data.employees[0].id, nextAt: null, version: 1,
    runs: [{id: 'shared-' + index, slot: now, kind: index ? 'trial' : 'auto',
      chatId: 'chat', state: 'done', reason: null}],
  }))
  const requests: string[] = []
  let denied = false
  monitor(async (path, init) => {
    requests.push(init.method + ' ' + path)
    return denied ? Response.json({error: {code: 'FORBIDDEN', message: '失权'}}, {status: 403})
      : Response.json({now, tasks})
  })
  const refresh = () => completeRequests(() => click('刷新'), [['GET', '/api/schedules', denied ? 403 : 200]])
  await refresh()
  const input = ui.getByRole('searchbox', {name: '查找执行编号'})
  const search = (value: string) => fireEvent.change(input, {target: {value}})
  search('   ')
  assert.equal(ui.queryByRole('list', {name: '匹配的执行记录'}), null)
  search(' shared ')
  const results = within(ui.getByRole('list', {name: '匹配的执行记录'}))
  const choices = results.getAllByRole('button')
  assert.equal(choices.length, 2)
  assert.match(choices[0].textContent!, /同名任务.*甲.*08:59.*定时.*shared-0/)
  assert.match(choices[1].textContent!, /同名任务.*乙.*08:59.*试跑.*shared-1/)
  assert.equal(ui.container.querySelector('details[open]'), null)
  fireEvent.click(choices[1])
  const original = document.getElementById('schedule-run-shared-1')!
  assert.ok(original.closest('details')?.open)
  assertFocused(original, '原记录')
  click('返回查找结果')
  assertFocused(choices[1], '本人所选结果')
  search('shared-1')
  assert.equal(results.getAllByRole('button').length, 1)
  assert.deepEqual(requests, ['GET /api/schedules'])
  tasks.pop()
  await refresh()
  assert.ok(ui.getByText(/未找到.*最近 20 条/))
  assert.doesNotMatch(ui.container.textContent!, /shared-1|从未执行/)
  search('shared')
  denied = true
  await refresh()
  assert.equal(ui.queryByRole('searchbox'), null)
  assert.doesNotMatch(ui.container.textContent!, /shared/)
  assert.equal(opened(), '')
  assert.equal(calls(), 0)
  assert.deepEqual(requests, Array(3).fill('GET /api/schedules'))
})

for (const conflict of ['任务编号重复', '跨任务执行编号重复', '同任务执行编号重复']) {
  test('任务中心 / 编号冲突拒绝整份列表，刷新恢复后按编号定位 · ' + conflict, async t => {
    const {window} = new JSDOM('<!doctype html><body></body>', {pretendToBeVisual: true})
    Object.assign(globalThis, {window, document: window.document, HTMLElement: window.HTMLElement})
    const {render, fireEvent, cleanup, act, within} = await import('@testing-library/react')
    t.after(() => { cleanup(); api.clearSession(); window.close() })
    const now = Date.parse('2026-12-11T08:59:00+08:00')
    const [a, b]: SchedulePanel['tasks'] = ['A', 'B'].map(id => ({
      id, name: '同名任务', prompt: '合成问题', time: '09:00', repeat: 'daily',
      employeeId: 'adviser', nextAt: null, version: 1,
      runs: [{id: 'run' + id, slot: now, kind: 'auto', chatId: null, state: 'done', reason: null}],
    }))
    let tasks = [a, b]
    const requests: string[] = []
    t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
      if (path === '/api/session') return Response.json({name: '本人', mode: 'offline', csrf: 'test'})
      if (path === '/api/employees') return Response.json([{id: 'adviser', name: '顾问'}])
      if (path === '/api/conversations') return Response.json([])
      requests.push(init.method + ' ' + path)
      return Response.json({now, tasks})
    })
    const data = await api.initialize()
    const ui = render(createElement(SchedulesPage, {data, refresh: () => {}, openThread: () => assert.fail('不应打开私聊')}))
    const refresh = async () => act(async () => { fireEvent.click(ui.getByRole('button', {name: '刷新'})) })
    const search = () => fireEvent.change(ui.getByRole('searchbox'), {target: {value: 'run'}})
    const chooseSecond = () => fireEvent.click(within(ui.getByRole('list', {name: '匹配的执行记录'})).getAllByRole('button')[1])
    await ui.findByRole('searchbox')
    search()
    chooseSecond()
    tasks = conflict === '任务编号重复' ? [{...b, id: a.id}, a]
      : conflict === '跨任务执行编号重复' ? [{...b, runs: a.runs}, a]
        : [b, {...a, runs: [...a.runs, ...a.runs]}]
    await refresh()
    assert.ok(ui.getByText('任务列表不完整，请重新刷新。'))
    assert.equal(ui.queryByRole('searchbox'), null)
    assert.equal(ui.queryByRole('article'), null)
    assert.equal(ui.queryByText('返回查找结果'), null)
    tasks = [a, b]
    await refresh()
    assert.equal((ui.getByRole('searchbox') as HTMLInputElement).value, '')
    search()
    tasks = [b, a]
    await refresh()
    chooseSecond()
    assert.equal(document.activeElement?.id, 'schedule-run-runA')
    assert.equal(document.activeElement?.closest('details')?.id, 'schedule-records-A')
    assert.equal(ui.getAllByText('返回查找结果').length, 1)
    tasks = [b]
    await refresh()
    assert.equal(ui.queryByText('返回查找结果'), null)
    assert.doesNotMatch(ui.container.textContent!, /runA/)
    assert.deepEqual(requests, Array(5).fill('GET /api/schedules'))
  })
}

async function trialFixture(t: TestContext, mode: 'review' | 'timeout' | 'disconnect' | 'multi' | 'contradiction' | 'manual') {
  const {window} = new JSDOM('<!doctype html><body></body>', {pretendToBeVisual: true})
  Object.assign(globalThis, {window, document: window.document, HTMLElement: window.HTMLElement})
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true }
  window.HTMLDialogElement.prototype.close = function () { this.open = false }
  const {render, fireEvent, cleanup, act} = await import('@testing-library/react')
  t.after(() => { cleanup(); api.clearSession(); window.close() })
  const now = Date.now()
  const task: SchedulePanel['tasks'][number] = {
    id: 'A', name: '每日核对', prompt: '合成问题', time: '09:00', repeat: 'daily',
    employeeId: 'adviser', nextAt: null, version: 1, runs: [],
  }
  const second = {...task, id: 'B', name: '另一项', prompt: '乙问题'}
  let tasks = mode === 'multi' ? [task, second] : [task]
  const keys = new Map<string, string>()
  const requests: string[] = []
  let refreshed = 0
  const late: ((response: Response) => void)[] = []
  const deadlines: number[] = []
  let expire: () => void
  const original = window.setTimeout.bind(window)
  t.mock.method(window, 'setTimeout', (fn: () => void, ms: number, ...args: unknown[]) => {
    if (ms === 150_000 || ms === 10_000) {
      deadlines.push(ms)
      expire = fn
      if (mode === 'timeout' && deadlines.length <= 2) queueMicrotask(fn)
      return 0
    }
    return original(fn, ms, ...args)
  })
  let reply = 'valid'
  let requestId = mode === 'manual' ? crypto.randomUUID() : ''
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    if (path === '/api/session') return Response.json({name: '本人', mode: 'offline', csrf: 'test'})
    if (path === '/api/employees') return Response.json([{id: 'adviser', name: '顾问'}])
    if (path === '/api/conversations') return Response.json([])
    if (path === '/api/schedules') return Response.json({now, tasks})
    requests.push(init.method + ' ' + path)
    const id = path.split('/')[3]
    if (init.method === 'POST') {
      requestId = JSON.parse(String(init.body)).requestId
      keys.set(id, requestId)
      if (mode === 'multi') throw new Error('断线')
    }
    if (id === 'trial-receipts') {
      if (reply === 'held') return new Promise<Response>(resolve => late.push(resolve))
      if (reply === 'late') {
        queueMicrotask(() => expire())
        return new Promise<Response>(resolve => late.push(resolve))
      }
      if (reply === '404') return Response.json({error: {code: 'NOT_FOUND'}}, {status: 404})
    } else if (mode === 'multi') {
      tasks = [second]
      if (reply === '404') return Response.json({error: {code: 'NOT_FOUND'}}, {status: 404})
      if (id === 'A') return Response.json({now, tasks})
      second.runs = [{id: 'runB', slot: now, kind: 'trial', chatId: null, state: 'done', reason: null}]
      return Response.json({now, tasks, trialReceipt: {taskId: id, requestId: keys.get(id), runId: 'runB'}})
    }
    if (mode === 'disconnect' && init.method === 'POST') throw new Error('断线')
    task.runs = [
      {id: 'newer', slot: now, kind: 'auto', chatId: 'chat', state: 'done', reason: null},
      {id: 'mine', slot: now - 60000, kind: 'trial', chatId: null, state: 'review', reason: null},
    ]
    if (mode === 'timeout' && requests.length <= 2) return new Promise<Response>(resolve => late.push(resolve))
    if (reply === 'expired') return Response.json({error: {code: 'UNAUTHENTICATED'}}, {status: 401})
    if (reply === 'denied') return Response.json({error: {code: 'FORBIDDEN'}}, {status: 403})
    if (reply === 'empty') return new Response(null, {status: 204})
    if (mode !== 'review') task.runs[1].state = reply === 'running' ? 'running' : 'done'
    if (mode === 'review') task.runs[1].reason = '结果未确认'
    if (reply === 'failure' || mode === 'contradiction' && init.method === 'POST') task.runs[1].reason = '执行失败'
    if (reply === 'overflow') task.runs.push(...Array.from({length: 19}, (_, i) =>
      ({...task.runs[0], id: 'extra-' + i, slot: now - (i + 2) * 60000})))
    if (reply === 'visible') task.runs[1].chatId = 'private'
    if (reply === 'review') Object.assign(task.runs[1], {state: 'review', reason: '结果未知'})
    if (reply === 'duplicate') task.runs.push(task.runs[1])
    if (reply === 'old') task.runs = task.runs.slice(0, 1)
    if (reply === 'changed') task.runs[1].id = 'other'
    const trialReceipt = reply === 'missing' ? undefined : {
      taskId: reply === 'task' ? 'B' : 'A', requestId: reply === 'request' ? 'another' : requestId,
      runId: reply === 'auto' ? 'newer' : task.runs[1]?.id ?? 'mine',
    }
    return Response.json({now, tasks: mode === 'manual' ? [{...second, name: task.name}, task] : [task], trialReceipt})
  })
  const data = await api.initialize()
  const opened: string[] = []
  const ui = render(createElement(SchedulesPage, {data, refresh: () => refreshed++, openThread: id => opened.push(id)}))
  const click = (name: string) => act(async () => { fireEvent.click(ui.getByRole('button', {name})) })
  const buttons = await ui.findAllByText('试跑一次')
  if (mode !== 'manual') {
    fireEvent.click(buttons[0])
    await click('立即试跑')
  }
  if (mode === 'multi') {
    await click('试跑一次')
    await click('立即试跑')
  }
  return {ui, requests, requestId, keys, deadlines, opened,
    enter: (value: string) => fireEvent.change(ui.getByLabelText('试跑请求编号'), {target: {value}}),
    manual: (value: string) => { reply = value; return click('按请求编号核对') },
    refreshed: () => refreshed,
    changeScope: () => act(async () => {
      ui.rerender(createElement(SchedulesPage, {data: {...data, session: {...data.session, revision: 'next'}},
        refresh: () => refreshed++, openThread: () => assert.fail()}))
    }),
    lookup: (id: string, value: string) => act(async () => {
      reply = value
      const alert = ui.getAllByRole('alert').find(item => item.textContent!.includes(keys.get(id)!))
      fireEvent.click(alert!.querySelector('button')!)
    }),
    check: (value: string) => { reply = value; return click('只读核对试跑') },
    finish: () => act(async () => {
      for (const resolve of late) resolve(Response.json({now, tasks: [task],
        trialReceipt: {taskId: 'A', requestId, runId: 'mine'}}))
    }),
  }
}

test('试跑回执 / 最新定时成功不能覆盖本次待核对', async t => {
  const {ui, refreshed, requests} = await trialFixture(t, 'review')
  assert.equal(refreshed(), 0)
  assert.match(ui.getByRole('status').textContent!, /待核对.*mine/)
  assert.deepEqual(requests, ['POST /api/schedules/A/trial'])
})

test('试跑回执 / 提交与只读核对超时，拒绝错号、空响应、缺证和迟到覆盖', async t => {
  const f = await trialFixture(t, 'timeout')
  const warning = () => {
    const item = f.ui.getByText(/本次试跑结果未确认/)
    assert.match(item.textContent!, /可能已计费，请勿重发/)
    assert.ok(item.textContent!.includes(f.requestId))
    assertFocused(item, '试跑待核')
    assert.equal(f.ui.queryByText('试跑一次'), null)
    assert.equal(f.refreshed(), 0)
  }
  warning()
  for (const reply of ['timeout','empty','missing','task','request','auto','duplicate','old','running','changed']) {
    await f.check(reply)
    warning()
  }
  await f.check('valid')
  assert.deepEqual(f.deadlines, [150_000, ...Array(11).fill(10_000)])
  assert.deepEqual(f.requests, ['POST /api/schedules/A/trial', ...Array(11).fill('GET /api/schedules/A/trial-receipts/' + f.requestId)])
  await f.finish()
  assert.equal(f.refreshed(), 1)
  const result = f.ui.getByRole('status')
  assert.match(result.textContent!, /本次试跑回答已生成.*mine/)
  assertFocused(result, '试跑核对结果')
})

test('试跑回执 / 断线后原号只读核对，撤权清除待核和旧列表', async t => {
  const f = await trialFixture(t, 'disconnect')
  await f.check('denied')
  assert.ok(f.ui.getByText(/请核对权限后重新进入/))
  assert.equal(f.ui.queryByRole('article'), null)
  assert.ok(!document.body.textContent!.includes(f.requestId))
  assert.deepEqual(f.requests, ['POST /api/schedules/A/trial', 'GET /api/schedules/A/trial-receipts/' + f.requestId])
})

for (const response of ['404', '本人面板']) {
  test('试跑回执 / A 不可见后匿名保留原号，B 仍防重且可只读核对 · ' + response, async t => {
    const f = await trialFixture(t, 'multi')
    await f.lookup('A', response)
    const body = document.body.textContent!
    assert.ok(body.includes(f.keys.get('B')!), 'B 原号丢失')
    assert.ok(body.includes(f.keys.get('A')!), 'A 原号丢失')
    assert.doesNotMatch(body, /每日核对|合成问题/)
    assert.equal(f.ui.queryByText('试跑一次'), null)
    assert.equal(f.ui.getAllByText(/可能已计费，请勿重发/).length, 2)
    await f.lookup('B', 'valid')
    assert.match(f.ui.getByRole('status').textContent!, /回答已生成.*runB/)
    assert.equal(f.refreshed(), 1)
    assert.deepEqual(f.requests, ['POST /api/schedules/A/trial', 'POST /api/schedules/B/trial',
      'GET /api/schedules/A/trial-receipts/' + f.keys.get('A'), 'GET /api/schedules/B/trial-receipts/' + f.keys.get('B')])
  })
}

test('试跑回执 / done 含失败原因不能报成功，合法空私聊可恢复', async t => {
  const f = await trialFixture(t, 'contradiction')
  assert.equal(f.refreshed(), 0)
  assert.doesNotMatch(f.ui.queryByRole('status')?.textContent ?? '', /回答已生成/)
  assert.ok(f.ui.getByText(/本次试跑结果未确认/).textContent!.includes(f.requestId))
  await f.check('failure')
  assert.equal(f.refreshed(), 0)
  assert.doesNotMatch(f.ui.queryByRole('status')?.textContent ?? '', /回答已生成/)
  await f.check('valid')
  assert.match(f.ui.getByRole('status').textContent!, /回答已生成.*mine/)
  assert.equal(f.refreshed(), 1)
})

for (const change of ['401', '账号代次']) {
  test('试跑回执 / 清除旧请求号 · ' + change, async t => {
    const f = await trialFixture(t, 'disconnect')
    if (change === '401') await f.check('expired')
    else await f.changeScope()
    assert.ok(f.ui.getByText(/请核对权限后重新进入/))
    assert.ok(!document.body.textContent!.includes(f.requestId))
    assert.equal(f.ui.queryByText('只读核对试跑'), null)
    assert.equal(f.refreshed(), 0)
  })
}

test('B3F / 主动按请求编号核对，同名任务定位、私聊、风险与换号清除', async t => {
  const f = await trialFixture(t, 'manual')
  const result = () => f.ui.getByLabelText('试跑核对结果')
  f.enter('错误/编号')
  await f.manual('valid')
  f.enter(f.requestId)
  assert.deepEqual(f.requests, [])
  await f.manual('visible')
  assert.deepEqual(f.requests, ['GET /api/schedules/trial-receipts/' + f.requestId])
  assert.deepEqual(f.deadlines, [10000])
  assert.match(result().textContent!, /每日核对.*任务编号 A.*回答已生成.*执行编号 mine/)
  result().querySelector('button')!.click()
  assert.deepEqual(f.opened, ['private'])
  assert.equal(f.requests.length, 1)
  f.ui.getByText('定位执行记录').click()
  assert.equal(document.activeElement?.id, 'schedule-run-mine')
  f.enter('other')
  assert.doesNotMatch(result().textContent!, /每日核对|mine/)
  f.enter(f.requestId)
  await f.manual('running')
  assert.match(result().textContent!, /执行中.*可能已计费.*勿重发/)
  await f.manual('review')
  assert.match(result().textContent!, /待核对.*可能已计费.*勿重发/)
  await f.manual('valid')
  assert.match(result().textContent!, /当前无权查看原私聊/)
  await f.changeScope()
  assert.equal((f.ui.getByLabelText('试跑请求编号') as HTMLInputElement).value, '')
  assert.equal(f.requests.length, 4)
  assert.equal(f.refreshed(), 0)
})

test('B3F / 错号、矛盾、超时迟到和撤权不能显示旧结果', async t => {
  const f = await trialFixture(t, 'manual')
  f.enter(f.requestId)
  for (const reply of ['request','task','auto','missing','failure','duplicate','old','changed','overflow','late']) {
    await f.manual('valid')
    await f.manual(reply)
    await f.finish()
    const result = f.ui.getByLabelText('试跑核对结果').textContent!
    assert.match(result, /未确认.*可能已计费.*勿重发/, reply)
    assert.doesNotMatch(result, /mine|已生成/)
  }
  await f.manual('denied')
  assert.ok(!f.ui.queryByLabelText('试跑请求编号'))
  assert.ok(!f.ui.queryByText('每日核对'))
})

test('B3F / 查询失败仍保留两项待核原号和防重', async t => {
  const f = await trialFixture(t, 'multi')
  f.enter('another')
  await f.manual('404')
  for (const key of f.keys.values()) assert.ok(f.ui.container.textContent!.includes(key))
  assert.ok(!f.ui.queryByText('试跑一次'))
  assert.equal(f.requests.length, 3)
  f.enter(f.requestId)
  await f.manual('valid')
  assert.match(f.ui.getByLabelText('试跑核对结果').textContent!, /未确认/)
  for (const key of f.keys.values()) assert.ok(f.ui.container.textContent!.includes(key))
  assert.ok(!f.ui.queryByText('试跑一次'))
})

test('B3F / 等待中换号再改回也不接受旧响应，普通刷新不发起核对', async t => {
  const f = await trialFixture(t, 'manual')
  f.enter(f.requestId)
  await f.manual('valid')
  await f.manual('held')
  f.enter('other')
  f.enter(f.requestId)
  await f.finish()
  assert.equal(f.ui.getByLabelText('试跑核对结果').textContent, '')
  const {fireEvent, act} = await import('@testing-library/react')
  await act(async () => { fireEvent.click(f.ui.getByText('刷新')) })
  assert.deepEqual(f.requests, Array(2).fill('GET /api/schedules/trial-receipts/' + f.requestId))
})
