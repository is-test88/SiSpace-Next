import { freshUrl, fixtureOwner } from './fresh.ts'
import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { randomUUID } from 'node:crypto'
import { PostgresState } from '../postgres/state.ts'
import { Directory } from '../identity/index.ts'
import type { Actor } from '../platform/validation.ts'
import { PgWorkspace } from '../postgres/index.ts'
import type { Answer } from '../contracts.ts'
import {
  beijing, calendarFileLimit, compareWorkCalendars, nextAfter, preview, readWorkCalendar, recentRunLimit,
  upcomingCalendarCutoff, workCalendar, type Calendar,
} from '../schedules/calendar.ts'
import { testUrl } from './pg-env.ts'

const owner = { tenantId: 'org', userId: 'owner' }
const member = { tenantId: 'org', userId: 'lin' }
const other = { tenantId: 'other', userId: member.userId }
const start = Date.parse('2026-12-11T08:59:00+08:00')
const minute = 60_000
const company = {
  version: '合成日历第一版', start: '2026-12-11', end: '2026-12-14',
  rest: ['2026-12-11'], extra: ['2026-12-12'],
}

async function setup(t: TestContext, answer: Answer) {
  const url = freshUrl()
  let now = start
  const connect = () => {
    const directory = new Directory(new PostgresState(url), () => now)
    t.after(() => directory.close())
    return directory
  }
  const directory = connect()
  for (const a of [owner, member, other])
    directory.provisionFederated(a, a.userId, 'https://issuer.example', a.tenantId + '-' + a.userId)
  const signal = new AbortController().signal
  const workspace = new PgWorkspace(url, answer)
  t.after(() => workspace.close())
  function call(path = '', body?: Record<string, unknown>, actor: Actor = member, d = directory) {
    return d.schedules.handle({ method: body ? 'POST' : 'GET', path, body: body ?? {}, actor,
      user: d.subject(actor), workspace, directory: d, verify: () => {}, authorized: () => d.enabled(actor), signal })
  }
  const privateOwner = directory.subject(owner)
  const user = directory.subject(member)
  const employee = await workspace.createEmployee(privateOwner, { name: '顾问', instructions: '只回答咨询' })
  await workspace.shareEmployee(privateOwner, employee.id, user)
  const create = { name: '每日核对', employeeId: employee.id, prompt: '如何记录？',
    repeat: 'daily', time: '09:00', requestId: 'create' }
  const task = (await call('', create)).tasks[0]
  const path = '/' + task.id + '/'
  return { workspace, call, connect, directory, signal, privateOwner, user, employee, create, path, task,
    url,
    enable: () => call(path + 'enable', { version: task.version }),
    advance: (minutes: number) => { now += minutes * minute },
    tick: (d = directory) => d.schedules.tick(d, workspace, signal) }
}

test('北京时间的单次、隔周末、跨午夜和同刻预览，拒绝无效日期', () => {
  const daily = { repeat: 'daily', time: '09:00' } as const
  const once = { ...daily, repeat: 'once' } as const
  assert.equal(nextAfter(daily, start), start + minute)
  assert.equal(nextAfter(daily, start + minute), start + 1441 * minute)
  assert.equal(nextAfter({ ...once, date: '2026-12-11' }, start + minute), null)
  assert.equal(nextAfter({ ...once, date: '2027-02-29' }, start), null)
  assert.equal(nextAfter({ ...once, date: '2028-02-29' }, start), Date.parse('2028-02-29T01:00Z'))
  assert.equal(nextAfter({ ...daily, time: '24:00' }, start), null)
  assert.equal(beijing(nextAfter({ time: '00:10', repeat: 'weekdays' }, start)!), '2026-12-14 00:10')
  assert.equal(beijing(nextAfter({ time: '08:59', repeat: 'fri' }, start)!), '2026-12-18 08:59')
})

test('工作日历 / 跨年和长假后按北京时间补班，有效期结束不回退为普通工作日', () => {
  const rule: Calendar = {
    repeat: 'workdays', time: '00:05', calendar: {
      version: '跨年样例', start:'2026-12-29', end:'2027-01-19',
      rest: ['2026-12-29','2026-12-30','2026-12-31','2027-01-01','2027-01-04','2027-01-05',
        '2027-01-06','2027-01-07','2027-01-08'],
      extra: ['2027-01-10'],
    },
  }
  const from = Date.parse('2026-12-28T15:59:59Z')
  assert.deepEqual(preview(rule,from).map(beijing), [
    '2027-01-10 00:05','2027-01-11 00:05','2027-01-12 00:05','2027-01-13 00:05','2027-01-14 00:05',
  ])
  assert.equal(nextAfter(rule,Date.parse('2027-01-18T16:05:00Z')),null)
  assert.equal(nextAfter({...rule,calendar:undefined},start),null)
  assert.equal(nextAfter({...rule,calendar:{...company, rest:['2026-12-11','2026-12-14'], extra:[]}},start),null)
  const leap = {...company, start:'2028-02-29',end:'2028-02-29',rest:[],extra:[]}
  assert.deepEqual(preview({...rule,calendar:leap},start).map(beijing),['2028-02-29 00:05'])
})

test('工作日历 / 同名日历按实际出勤比较，覆盖差异跨年，空交集单列', () => {
  const old = {version:'同名日历', start:'2026-12-29', end:'2027-01-10',
    rest:['2027-01-10','2027-01-08'], extra:['2027-01-09','2026-12-31']}
  const draft = {...old, start:'2027-01-01', end:'2027-01-12', rest:[], extra:[]}
  assert.deepEqual(compareWorkCalendars(old, draft), {
    overlap:{start:'2027-01-01',end:'2027-01-10'},
    addedWork:['2027-01-08'], addedRest:['2027-01-09'],
    addedCoverage:[{start:'2027-01-11',end:'2027-01-12'}],
    removedCoverage:[{start:'2026-12-29',end:'2026-12-31'}],
  })
  const disjoint = {...draft, start:'2027-02-01',end:'2027-02-02'}
  assert.deepEqual(compareWorkCalendars(old, disjoint), {
    overlap:null, addedWork:[], addedRest:[],
    addedCoverage:[{start:disjoint.start,end:disjoint.end}], removedCoverage:[{start:old.start,end:old.end}],
  })
  const contained = compareWorkCalendars(draft, {...old, start:'2027-01-04', end:'2027-01-10', extra:['2027-01-09']})
  assert.deepEqual(contained.removedCoverage,[{start:'2027-01-01',end:'2027-01-03'},{start:'2027-01-11',end:'2027-01-12'}])
})

test('工作日历 / 文件大小先于读取，严格 UTF-8 和 JSON，日期错误可定位', async () => {
  const read = (json: string) => {
    const bytes = new TextEncoder().encode(json)
    return readWorkCalendar({size:bytes.length, arrayBuffer:async () => bytes.buffer as ArrayBuffer})
  }
  const calendar = {...company, rest:['2026-12-14','2026-12-11']}
  const json = JSON.stringify(calendar)
  const bytes = new TextEncoder().encode(json).length
  assert.deepEqual(await read(json + ' '.repeat(calendarFileLimit - bytes)),
    {...calendar, rest:['2026-12-11','2026-12-14']})
  assert.match(String(await readWorkCalendar({size:calendarFileLimit + 1, arrayBuffer:async () =>
    assert.fail('超限文件不能读取')})), /128 KiB/)
  assert.match(String(await readWorkCalendar({size:2, arrayBuffer:async () => new Uint8Array([0xc0,0x80]).buffer})), /UTF-8/)
  assert.match(String(await readWorkCalendar({size:2, arrayBuffer:async () => {throw Error('磁盘失败')}})), /无法读取/)
  assert.match(String(await read('{')), /有效的 JSON/)
  for (const [changes, message] of [
    [{start:'2027-02-29'}, /生效日期/],
    [{end:'2026-11-31'}, /截止日期/],
    [{rest:['2026-12-11','2026-12-32']}, /休息日期第 2 项/],
    [{extra:['2026-12-15']}, /2026-12-15 不在日历有效期/],
    [{rest:['2026-12-11','2026-12-11']}, /2026-12-11 重复/],
    [{extra:['2026-12-11']}, /2026-12-11 同时被设置为休息和补班/],
    [{unknown:42}, /未知字段 "unknown"/],
  ] as const) assert.match(String(await read(JSON.stringify({...company,...changes}))), message)
})

test('工作日历 / 拒绝缺失版本、越界、歧义和冲突，拒绝无确认或跨规则提交', async t => {
  const f = await setup(t,async () => assert.fail('无效日历不能执行'))
  const request = {...f.create,repeat:'workdays',requestId:'calendar',confirmed:true}
  for (const bad of [
    {}, {version: ' '}, {start:'2026-02-29'}, {start:'2026-12-16'}, {end:'2029-01-01'},
    {rest:['2026-12-10']},{extra:['2026-12-15']},{extra:['2026-12-11']},
    {extra:['2026-12-13','2026-12-13']},{rest:'2026-12-11'}, {tenantId:'other'},
    {rest:[null]}, {extra:Array(733).fill('2026-12-13')},
  ]) {
    const calendar = Object.keys(bad).length ? {...company,...bad} : undefined
    assert.equal(typeof workCalendar(calendar),'string')
    await assert.rejects(f.call('',{...request,calendar}),{status:400})
  }
  for (const changes of [{confirmed:false}, {confirmed:'true'}, {repeat:'weekdays'}, {date:company.start}])
    await assert.rejects(f.call('',{...request,calendar:company,...changes}),{status:400})
  assert.deepEqual((await f.call()).tasks,[f.task])
})

test('工作日历 / 重连后保留原计划，重复提交同一日历按内容判定，快照丢失不能回退执行', async t => {
  let count = 0
  const f = await setup(t,async () => { count++; return {text:'测试'} })
  const raw = await fixtureOwner(f.url)
  t.after(() => raw.end())
  const peer = f.connect()
  assert.deepEqual((await f.call('',undefined,member,peer)).tasks,[f.task])
  const create = {...f.create, repeat:'workdays', requestId:'new', confirmed:true}
  const calendar = {...company, rest:['2026-12-14','2026-12-11']}
  const saved = (await f.call('',{...create,calendar})).tasks[0]
  const same = (await f.call('',{...create,calendar:{...calendar,rest:calendar.rest.toReversed()}})).tasks[0]
  assert.deepEqual(saved,same)
  const path = '/'+saved.id+'/'
  await f.call(path+'enable',{version:saved.version})
  await raw.query('DELETE FROM schedule_calendars WHERE task=$1', [saved.id])
  f.advance(1441)
  await f.tick(peer)
  const blocked = (await f.call()).tasks[0]
  assert.equal(blocked.nextAt,null)
  assert.equal(blocked.runs[0].state,'missed')
  assert.match(blocked.runs[0].reason!,/日历/)
  await assert.rejects(f.call(path+'trial',{requestId:'manual'}),{status:409})
  await assert.rejects(f.call(path+'enable',{version:blocked.version}),{status:400})
  assert.equal(count,0)
})

const run = (name: string, fn: (t: TestContext) => Promise<void>) =>
  test('PostgreSQL / 定时任务 / ' + name, fn)
run('任务绑定独立日历，重启后周五休息、周六补班，试跑不改计划，末次后自动停止', async t => {
  let calls = 0
  const f = await setup(t, async () => { calls++; return {text:'已完成'} })
  const request = {...f.create,requestId:'calendar',repeat:'workdays',calendar:company,confirmed:true}
  const task = (await f.call('',request)).tasks[0]
  assert.deepEqual(task.calendar,company)
  assert.equal(task.nextAt,null)
  assert.deepEqual((await f.call('',request)).tasks,[task,f.task])
  await assert.rejects(f.call('',{...request, calendar:{...company,extra:[]}}),{status:409})
  assert.deepEqual((await f.call('',undefined,owner)).tasks,[])
  assert.deepEqual((await f.call('',undefined,other)).tasks,[])
  const path = '/'+task.id+'/'
  const on = (await f.call(path+'enable',{version:task.version})).tasks[0]
  assert.equal(beijing(on.nextAt!), '2026-12-12 09:00')
  const trial = (await f.call(path+'trial',{requestId:'probe'})).tasks[0]
  assert.equal(trial.nextAt,on.nextAt)
  assert.equal(trial.runs[0].kind,'trial')
  f.advance(1)
  await f.tick()
  assert.equal(calls,1)
  const peer = f.connect()
  f.advance(1440)
  await Promise.all([f.tick(peer),f.tick()])
  assert.equal(calls,2)
  const saturday = (await f.call('',undefined,member,peer)).tasks[0]
  assert.equal(beijing(saturday.nextAt!),'2026-12-14 09:00')
  assert.deepEqual(saturday.calendar,company)
  f.advance(2880)
  await f.tick(peer)
  assert.equal(calls,3)
  f.advance(1440)
  await f.tick()
  const end = (await f.call()).tasks[0]
  assert.equal(end.nextAt,null)
  assert.equal(calls,3)
  assert.deepEqual(end.runs.map(r=>[beijing(r.slot),r.kind,r.state]),[
    ['2026-12-14 09:00','auto','done'],['2026-12-12 09:00','auto','done'],['2026-12-11 08:59','trial','done'],
  ])
  await assert.rejects(f.call(path+'enable',{version:end.version}),{status:400})
  assert.deepEqual((await f.call(path+'remove',{version:end.version})).tasks,[f.task])
})
run('创建幂等，默认暂停，复用私聊权限，同分钟跨连接只执行一次', async t => {
  let calls = 0
  const f = await setup(t, async (input, control) => {
    calls++
    assert.deepEqual(input.history, [])
    await control?.beforeSend?.()
    return { text: '仅限本人查阅' }
  })
  assert.equal(f.task.nextAt, null)
  assert.deepEqual((await f.call('', f.create)).tasks, [f.task])
  await assert.rejects(f.call('', { ...f.create, name: '覆盖' }), { status: 409 })
  await assert.rejects(f.call('', { ...f.create, tenantId: 'other' }), { status: 400 })
  await assert.rejects(f.call('', { ...f.create, repeat: 'once', date: '2026-02-29', requestId: 'bad' }), { status: 400 })
  for (const actor of [other, owner]) {
    assert.deepEqual((await f.call('', undefined, actor)).tasks, [])
    await assert.rejects(f.call(f.path + 'trial', { requestId: 'probe' }, actor), { status: 404 })
  }
  const v2 = (await f.enable()).tasks[0]
  assert.equal(v2.nextAt, start + minute)
  await assert.rejects(f.enable(), { status: 409 })
  f.advance(1)
  const d = f.connect()
  await Promise.all([f.call(f.path + 'trial', { requestId: 'now' }), f.tick(), f.tick(d)])
  const result = (await f.call('', undefined, member, d)).tasks[0]
  assert.equal(result.runs.length, 1)
  assert.equal(result.runs[0].state, 'done')
  const id = result.runs[0].chatId!
  assert.equal((await f.workspace.history(f.user, id)).messages.at(-1)?.text, '仅限本人查阅')
  await assert.rejects(async () => f.workspace.history(f.privateOwner, id), { status: 404 })
  assert.doesNotMatch(JSON.stringify(result), /仅限本人查阅/)
  f.advance(1)
  await f.call(f.path + 'trial', { requestId: 'now' })
  assert.equal(calls, 1)
  await f.call(f.path + 'pause', { version: result.version })
  f.advance(1440)
  await f.tick()
  assert.equal(calls, 1)
  await f.workspace.unshareEmployee(f.privateOwner, f.employee.id, f.user)
  for (const regrant of [false, true]) {
    if (regrant) await f.workspace.shareEmployee(f.privateOwner, f.employee.id, f.user)
    await assert.rejects(async () => f.workspace.history(f.user, id), { status: 404 })
    const run = (await f.call()).tasks[0].runs[0]
    assert.equal(run.chatId, null)
    assert.equal(run.state, 'done')
  }
  assert.equal(calls, 1)
})

run('撤权后重新邀请、实际模型地址变化，均不能自动转发旧计划', async t => {
  let calls = 0
  let model = 'one'
  const answer: Answer = async () => { calls++; return { text: '错误' } }
  answer.binding = () => model
  const f = await setup(t, answer)
  await f.enable()
  await f.workspace.unshareEmployee(f.privateOwner, f.employee.id, f.user)
  await f.workspace.shareEmployee(f.privateOwner, f.employee.id, f.user)
  const task = (await f.call('', { ...f.create, requestId: 'new' })).tasks[0]
  await f.call('/' + task.id + '/enable', { version: task.version })
  f.advance(1)
  await f.tick()
  assert.equal(calls, 1)
  const changed = (await f.call()).tasks[1]
  assert.equal(changed.runs[0].state, 'review')
  assert.equal(changed.nextAt, null)
  model = 'two'
  f.advance(1440)
  await f.tick()
  assert.equal(calls, 1)
  const current = (await f.call()).tasks[0]
  assert.equal(current.runs[0].state, 'review')
  assert.equal(current.nextAt, null)
  await assert.rejects(f.call(f.path + 'trial', { requestId: 'other' }), { status: 409 })
  const checked = (await f.call(f.path + 'review', { version: changed.version })).tasks[1]
  assert.equal(checked.runs[0].state, 'checked')
  await assert.rejects(f.call(f.path + 'enable', { version: checked.version }), { status: 409 })
  await f.call(f.path + 'remove', { version: checked.version })
  assert.equal((await f.call()).tasks.length, 1)
})

run('跨连接共享 8 个名额，慢任务未结束时下一轮可以补位', async t => {
  const slow = Promise.withResolvers<void>()
  const fast = Promise.withResolvers<void>()
  let calls = 0
  const f = await setup(t, async () => {
    const order = ++calls
    if (order === 1) await slow.promise
    else if (order <= 8) await fast.promise
    return { text: '模拟答复' }
  })
  for (let i = 0; i < 9; i++) {
    const task = (await f.call('', { ...f.create, requestId: 'batch-' + i })).tasks[0]
    await f.call('/' + task.id + '/enable', { version: task.version })
  }
  const peer = f.connect()
  f.advance(1)
  const first = f.tick()
  try {
    await t.waitFor(() => assert.equal(calls, 8), { timeout: 5000 })
    await f.tick(peer)
    await assert.rejects(f.call(f.path + 'trial', { requestId: 'held' }, member, peer), { status: 409 })
    assert.equal(calls, 8)
    fast.resolve()
    await t.waitFor(async () => {
      const done = (await f.call()).tasks.filter(task => task.runs[0]?.state === 'done')
      assert.equal(done.length, 7)
    }, { timeout: 5000 })
    await f.tick()
    assert.equal(calls, 9)
    const runs = (await f.call()).tasks.flatMap(task => task.runs)
    assert.equal(runs.filter(run => run.state === 'running').length, 1)
    assert.equal(runs.filter(run => run.state === 'done').length, 8)
  } finally {
    fast.resolve()
    slow.resolve()
    await first
  }
  assert.equal((await f.call()).tasks.flatMap(task => task.runs).filter(run => run.state === 'done').length, 9)
})

test('定时任务 / 过期积压不挤占当前分钟，关停中止未完成轮次且不重发', async t => {
  const stop = new AbortController()
  let calls = 0
  const f = await setup(t, async () => {
    calls++
    return new Promise<never>(() => {})
  })
  for (let i = 0; i < 10; i++) {
    const time = i < 8 ? '09:00' : i === 8 ? '09:01' : '09:02'
    const task = (await f.call('', { ...f.create, requestId: 'next-' + i, time })).tasks[0]
    await f.call('/' + task.id + '/enable', { version: task.version })
  }
  f.advance(2)
  const tick = () => f.directory.schedules.tick(f.directory, f.workspace, stop.signal)
  const first = tick()
  f.advance(1)
  const second = tick()
  try {
    await t.waitFor(() => assert.equal(calls, 2))
  } finally {
    stop.abort()
    await Promise.all([first, second])
  }
  await f.tick(f.connect())
  const runs = (await f.call()).tasks.flatMap(task => task.runs)
  assert.equal(runs.filter(run => run.state === 'missed').length, 8)
  assert.equal(runs.filter(run => run.state === 'review').length, 2)
  assert.equal(calls, 2)
  assert.deepEqual(await f.workspace.conversations(f.user), [])
})

test('执行关注 / 当天截止仍可见，零点已失效的快照移出汇总', () => {
  const until = Date.parse('2026-12-15T00:00:00+08:00')
  assert.equal(upcomingCalendarCutoff(company, until - 1), until)
  assert.equal(upcomingCalendarCutoff(company, until), null)
})

test('执行关注 / 每项任务仅回读最新 20 条，遗漏的周期不会被合成成功记录', async t => {
  const f = await setup(t, async () => assert.fail('错过的执行不得补跑'))
  await f.enable()
  for (let i = 0; i <= recentRunLimit; i++) {
    f.advance(3 * 1440)
    await f.tick()
  }
  const [task] = (await f.call()).tasks
  assert.equal(task.runs.length, recentRunLimit)
  assert.ok(task.runs.every(run => run.state === 'missed' && run.chatId === null))
  assert.equal(task.runs.at(-1)?.slot, start + (3 * 1440 + 1) * minute)
  assert.deepEqual(await f.workspace.conversations(f.user), [])
})

test('定时任务 / 跳过过期窗口、暂停后不补跑、账号停用不发送', async t => {
  const f = await setup(t, async () => assert.fail('不得执行'))
  await f.enable()
  f.advance(6)
  const fresh = f.connect()
  await f.tick(fresh)
  const skipped = (await f.call()).tasks[0]
  assert.equal(skipped.runs[0].state, 'missed')
  assert.equal(skipped.nextAt, start + 1441 * minute)
  fresh.disable(member)
  f.advance(1435)
  await f.tick(fresh)
  const stopped = (await f.call()).tasks[0]
  assert.equal(stopped.nextAt, null)
  assert.equal(stopped.runs[0].state, 'review')
  assert.deepEqual(await f.workspace.conversations(f.user), [])
})

for (const repeat of ['daily','cron']) test(repeat + ' / 正在执行时暂停或租约到期，迟到请求不会提交，不自动重试', async t => {
  for (const pause of [true, false]) {
    const started = Promise.withResolvers<void>()
    const reply = Promise.withResolvers<{ text: string }>()
    let count = 0
    const f = await setup(t, async () => { count++; started.resolve(); return reply.promise })
    const taskToRun = repeat === 'daily' ? f.task :
      (await f.call('', {...f.create,requestId:'cron',repeat,time:'* * * * *',confirmed:true})).tasks[0]
    const path = '/' + taskToRun.id + '/'
    await f.call(path+'enable',{version:taskToRun.version})
    f.advance(1)
    const running = f.tick()
    await started.promise
    const peer = f.connect()
    if (pause) {
      const current = (await f.call()).tasks[0]
      await f.call(path + 'pause', { version: current.version }, member, peer)
    }
    f.advance(3)
    await f.tick(peer)
    const recovered = (await f.call('', undefined, member, peer)).tasks[0]
    assert.equal(recovered.runs[0].state, pause ? 'cancelled' : 'review')
    if (!pause) {
      const results = await Promise.allSettled([
        f.call(path + 'review', { version: recovered.version }),
        f.call(path + 'review', { version: recovered.version }, member, peer),
      ])
      assert.equal(results.filter(result => result.status === 'fulfilled').length, 1)
      assert.equal(results.filter(result => result.status === 'rejected' && result.reason.status === 409).length, 1)
    }
    reply.resolve({ text: '迟到' })
    await running
    assert.deepEqual(await f.workspace.conversations(f.user), [])
    const task = (await f.call()).tasks[0]
    assert.equal(task.runs[0].state, pause ? 'cancelled' : 'checked')
    assert.equal(task.nextAt, null)
    f.advance(1440)
    await f.tick(peer)
    assert.equal(count, 1)
  }
})

test('统一 PostgreSQL / 任务日历跨连接回读、触发与级联清理，禁改快照', async t => {
  const actor = { tenantId: randomUUID(), userId:'calendar' }
  const db = new PostgresState(testUrl('CALENDAR'))
  let clock = Date.parse('2020-12-11T08:59:00+08:00')
  const directory = new Directory(db, () => clock)
  const peer = new Directory(new PostgresState(testUrl('CALENDAR')), () => clock)
  const workspace = new PgWorkspace(testUrl('CALENDAR'), async () => ({ text:'示例已核对' }))
  t.after(async () => { directory.close(); peer.close(); await workspace.close() })
  directory.provisionFederated(actor, '排程', 'https://example.org', actor.tenantId)
  const user = directory.subject(actor)
  const employee = await workspace.createEmployee(user, {name:'顾问', instructions:'仅供合成数据测试'})
  const signal = new AbortController().signal
  const call = (path = '', body?:Record<string, unknown>, d = directory) => d.schedules.handle({
    path, method:body ? 'POST' : 'GET', body:body ?? {}, actor, user, workspace, directory:d, signal,
    authorized:() => true, verify:() => {},
  })
  // 独立历史时间窗口，避免触发其他集成测试创建的当期计划。
  const calendar = {version:'示例', start:'2020-12-11', end:'2020-12-12', rest:['2020-12-11'], extra:['2020-12-12']}
  const task = (await call('', {name:'排程', prompt:'核对', repeat:'workdays', time:'09:00', requestId:'first',
    employeeId:employee.id, calendar, confirmed:true})).tasks[0]
  const path = '/'+task.id+'/'
  assert.deepEqual((await call('', undefined, peer)).tasks[0].calendar, calendar)
  assert.throws(() => db.prepare('UPDATE schedule_calendars SET snapshot=snapshot WHERE task=$1').run(task.id))
  const enabled = (await call(path+'enable',{version:task.version})).tasks[0]
  assert.equal(beijing(enabled.nextAt!), '2020-12-12 09:00')
  clock = enabled.nextAt!
  await peer.schedules.tick(peer, workspace, signal)
  const done = (await call()).tasks[0]
  assert.equal(done.runs[0].state, 'done')
  assert.equal(done.nextAt, null)
  await call(path+'remove', {version:done.version})
  assert.equal(db.prepare('SELECT task FROM schedule_calendars WHERE task=$1').get(task.id), undefined)
})

test('Cron / 五段、并集、月末、世纪闰年、周日别名和严格跨分钟', () => {
  const slots = (time: string, now = start) => preview({repeat:'cron', time}, now).map(beijing)
  for (const bad of ['* * * *', '0 * * * * *', '@daily', '0 9 ? * MON', '0 9 L * *', '0 9 * * 1#2',
    '60 0 * * *', '0 24 * * *', '0 0 0 * *', '0 0 31 2,4 *', '0 0 * 13 *', '0 0 * * 8', '0 0 * * 5-1',
    '*/0 * * * *', '1-5/61 * * * *', '*,1 * * * *', '1,,3 * * * *', '0 9 * * *\n', ' '.repeat(512)+'0 0 * * *'])
    assert.deepEqual(slots(bad), [], bad)
  assert.deepEqual(slots('0,30 9-10/1 * * 0,7'), slots('*/30 9,10 * * 7'))
  assert.deepEqual(slots('0 0 31 * *').map(s => s.slice(0,10)),
    ['2026-12-31','2027-01-31','2027-03-31','2027-05-31','2027-07-31'])
  assert.equal(slots('0 0 29 2 *', Date.parse('2096-02-29T00:00+08:00'))[0], '2104-02-29 00:00')
  assert.deepEqual(slots('0 0 13 12 1').slice(0,3), ['2026-12-13 00:00','2026-12-14 00:00','2026-12-21 00:00'])
  assert.deepEqual(slots('*/15 * * * *', Date.parse('2026-12-31T23:45+08:00')).slice(0,2),
    ['2027-01-01 00:00','2027-01-01 00:15'])
})

run('Cron / 明确确认、规范重放、重启后与试跑互斥，错过不补跑，撤权再授仍停止', async t => {
  let calls = 0
  const f = await setup(t, async () => { calls++; return {text:'本人私聊'} })
  const create = {...f.create, requestId:'cron', repeat:'cron', time:' 00  09 * * 5,7,0 ', confirmed:true}
  for (const bad of [{confirmed:false},{confirmed:'true'},{date:''},{calendar:company},{time:'0 9 30 2 *'}])
    await assert.rejects(f.call('', {...create,...bad}), {status:400})
  const task = (await f.call('', create)).tasks[0]
  assert.equal(task.nextAt, null)
  assert.equal(task.time, '0 9 * * 0,5')
  assert.deepEqual((await f.call('', {...create,time:task.time})).tasks, [task,f.task])
  await assert.rejects(f.call('', {...create,time:'1 9 * * *'}), {status:409})
  const path = '/' + task.id + '/'
  for (const actor of [owner,other]) await assert.rejects(f.call(path+'trial',{requestId:'foreign'},actor), {status:404})
  await f.call(path+'enable',{version:task.version})
  const peer = f.connect()
  f.advance(1)
  await Promise.all([f.call(path+'trial',{requestId:'same'}),f.tick(peer)])
  assert.equal(calls,1)
  assert.equal((await f.call()).tasks[0].runs.length,1)
  f.advance(2881)
  await f.tick(peer)
  assert.equal((await f.call()).tasks[0].runs[0].state,'missed')
  await f.workspace.unshareEmployee(f.privateOwner,f.employee.id,f.user)
  await f.workspace.shareEmployee(f.privateOwner,f.employee.id,f.user)
  f.advance(7199)
  await f.tick()
  const stopped = (await f.call()).tasks[0]
  assert.equal(stopped.nextAt,null)
  assert.equal(stopped.runs[0].state,'review')
  await assert.rejects(f.call(path+'trial',{requestId:'retry'}),{status:409})
  assert.equal(calls,1)
})

run('Cron / 损坏、未知周期或到期时间不匹配时阻止试跑和调度', async t => {
  let calls = 0
  const f = await setup(t, async () => { calls++; return {text:'不得执行'} })
  const db = await fixtureOwner(f.url)
  t.after(() => db.end())
  f.advance(1)
  for (const [repeat,time] of [['cron','bad'],['cron','1 9 * * *'],['future','09:00']]) {
    const task = (await f.call('', {...f.create,requestId:randomUUID()})).tasks[0]
    await db.query('UPDATE schedules SET repeat=$1,time=$2,nextAt=$3 WHERE id=$4',[repeat,time,start+minute,task.id])
    await assert.rejects(f.call('/'+task.id+'/trial',{requestId:'probe'}),{status:409})
    await f.tick()
    assert.equal((await f.call()).tasks[0].nextAt,null)
  }
  assert.equal(calls,0)
})

run('试跑回执只认本人本任务的原号，历史截断和撤权不扩大可见范围', async t => {
  let calls = 0
  const f = await setup(t, async () => { calls++; return {text: '合成回答'} })
  const path = f.path + 'trial-receipts/original'
  const globalPath = '/trial-receipts/original'
  const first = await f.call(f.path + 'trial', {requestId: 'original'})
  const receipt = {taskId: f.task.id, requestId: 'original', runId: first.tasks[0].runs[0].id}
  assert.deepEqual(first.trialReceipt, receipt)
  assert.ok(first.tasks[0].runs[0].chatId)
  assert.equal((await f.call()).trialReceipt, undefined)
  for (const actor of [owner, other]) {
    const own = await f.call('', undefined, actor)
    assert.deepEqual(await f.call(globalPath, undefined, actor), own)
    assert.deepEqual(await f.call(path, undefined, actor), own)
    assert.deepEqual(await f.call('/' + randomUUID() + '/trial-receipts/original', undefined, actor), own)
  }
  assert.deepEqual(await f.call('/' + randomUUID() + '/trial-receipts/original'), await f.call())
  await assert.rejects(f.call(path, {}), {status: 404})
  await assert.rejects(f.call(path + '_'), {status: 400})
  assert.equal((await f.call(path + '-other')).trialReceipt, undefined)
  const second = (await f.call('', {...f.create, requestId: 'second'})).tasks[0]
  assert.equal((await f.call('/' + second.id + '/trial-receipts/original')).trialReceipt, undefined)
  f.advance(1)
  const newer = await f.call(f.path + 'trial', {requestId: 'newer'})
  const old = await f.call(path, undefined, member, f.connect())
  assert.deepEqual(old.tasks, newer.tasks)
  assert.deepEqual(old.trialReceipt, receipt)
  assert.deepEqual((await f.call(f.path + 'trial', {requestId: 'original'})).trialReceipt, receipt)
  assert.equal(calls, 2)
  for (let i = 2; i <= recentRunLimit; i++) {
    f.advance(1)
    await f.call(f.path + 'trial', {requestId: 'more-' + i})
  }
  assert.equal((await f.call(globalPath)).trialReceipt, undefined)
  const duplicate = await f.call('/' + second.id + '/trial', {requestId: 'original'})
  assert.equal(duplicate.trialReceipt?.taskId, second.id)
  assert.equal((await f.call(globalPath)).trialReceipt, undefined)
  assert.deepEqual((await f.call('/' + second.id + globalPath)).trialReceipt, duplicate.trialReceipt)
  const outside = await f.call(path)
  assert.equal(outside.trialReceipt, undefined)
  assert.equal(outside.tasks.find(item => item.id === f.task.id)!.runs.length, recentRunLimit)
  await f.workspace.unshareEmployee(f.privateOwner, f.employee.id, f.user)
  const filtered = await f.call(f.path + 'trial-receipts/newer')
  assert.deepEqual(await f.call('/trial-receipts/newer'), filtered)
  assert.deepEqual(filtered.trialReceipt, newer.trialReceipt)
  assert.ok(filtered.tasks.every(item => item.runs.every(row => row.chatId === null)))
  assert.equal(calls, recentRunLimit + 2)
})

run('B3F / 本人重登精确核对，跨任务同号拒绝确认，删除后不再显示', async t => {
  let calls = 0
  const f = await setup(t, async () => { calls++; return {text: '合成回答'} })
  const path = '/trial-receipts/Original'
  const first = await f.call(f.path + 'trial', {requestId: 'Original'})
  assert.deepEqual(await f.call(path, undefined, member, f.connect()), first)
  for (const wrong of [path.toLowerCase(), path.slice(0, -1), '/trial-receipts/' + first.trialReceipt!.runId])
    assert.deepEqual(await f.call(wrong), await f.call())
  await assert.rejects(f.call(path, {}), {status: 404})
  await assert.rejects(f.call(path + '_'), {status: 400})
  const second = (await f.call('', {...f.create, requestId: 'another'})).tasks[0]
  const both = await f.call('/' + second.id + '/trial', {requestId: 'Original'})
  assert.deepEqual(await f.call(path), await f.call())
  assert.deepEqual((await f.call('/' + f.task.id + path)).trialReceipt, first.trialReceipt)
  for (const task of both.tasks) await f.call('/' + task.id + '/remove', {version: task.version})
  assert.deepEqual(await f.call(path), await f.call())
  assert.equal(calls, 2)
})
