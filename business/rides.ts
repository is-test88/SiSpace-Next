// V6A 只处理合成证据。凭据摘要用于发现内容变化，不证明来源身份。
import { createHash } from 'node:crypto'
import { isDeepStrictEqual as same } from 'node:util'

export interface Window {
  tenant: string
  source: string
  account: string
  ledger: string
  grant: string
  scan: string
  snapshot: string
  from: string
  until: string
  field: '用车时间'
  zone: 'Asia/Shanghai'
  filter: '全部'
  order: '单号升序'
  countBy: '唯一原单'
}

export interface Ride {
  id: string
  at: string
  period: string
  version: number
  cents: number
}

export interface Page {
  window: Window
  cursor: string
  next: string | null
  rows: Ride[]
}

export interface Receipt {
  page: Page
  digest: string
}

export interface Statement {
  window: Window
  count: number
  cents?: number
  items?: Ride[]
}

function digest(page: Page) {
  const { window: w, cursor, next, rows } = page
  const fields = [w.tenant,w.source,w.account,w.ledger,w.grant,w.scan,w.snapshot,
    w.from,w.until,w.field,w.zone,w.filter,w.order,w.countBy]
  return createHash('sha256').update(JSON.stringify(['V6A/1', fields, cursor, next,
    rows.map(r => [r.id,r.at,r.period,r.version,r.cents])])).digest('hex')
}

export function syntheticReceipt(page: Page): Receipt {
  return { page: structuredClone(page), digest: digest(page) }
}

function identifier(value: string) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]+$/.test(value)
}

// 演练限定北京时间整秒，拒绝不存在的日期及隐式时区转换。
function beijing(value: string) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+08:00$/.test(value)) return false
  const local = Date.parse(value.slice(0,19) + 'Z')
  return Number.isFinite(local) && new Date(local).toISOString().slice(0,19) === value.slice(0,19)
}

function validWindow(w: Window) {
  return [w.tenant,w.source,w.account,w.ledger,w.grant,w.scan,w.snapshot].every(identifier)
    && beijing(w.from) && beijing(w.until) && w.from < w.until
    && w.field === '用车时间' && w.zone === 'Asia/Shanghai' && w.filter === '全部'
    && w.order === '单号升序' && w.countBy === '唯一原单'
}

function validRide(w: Window, r: Ride) {
  return identifier(r.id) && beijing(r.at) && w.from <= r.at && r.at < w.until
    && typeof r.period === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(r.period)
    && Number.isSafeInteger(r.version) && r.version > 0 && Number.isSafeInteger(r.cents) && r.cents >= 0
}

function total(rows: Iterable<Ride>) {
  let sum = 0n
  for (const row of rows) sum += BigInt(row.cents)
  return sum
}

function compare(w: Window, orders: Map<string,Ride>, source?: Statement) {
  if (!source || !same(w, source.window) || !Number.isSafeInteger(source.count) || source.count < 0)
    return { reason: '来源口径或总数无效' }
  const net = orders.size - source.count
  if (!source.items) return { net, reason: '只有汇总，无法定位缺多单' }
  const expected = new Map<string,Ride>()
  for (const item of source.items) {
    if (!validRide(w,item) || expected.has(item.id)) return { net, reason: '来源明细无效或重复' }
    expected.set(item.id,item)
  }
  if (expected.size !== source.count || !Number.isSafeInteger(source.cents)
      || total(expected.values()) !== BigInt(source.cents!))
    return { net, reason: '来源明细与总数或总额不符' }
  const missing = [...expected.keys()].filter(id => !orders.has(id))
  const extra = [...orders.keys()].filter(id => !expected.has(id))
  const changed = [...orders.keys()].filter(id => expected.has(id) && !same(expected.get(id), orders.get(id)))
  const delta = total(orders.values()) - BigInt(source.cents!)
  return { net, missing, extra, changed, delta,
    reason: missing.length || extra.length || changed.length || delta !== 0n ? '逐单有差异，请人工核对' : '' }
}

// 已提交页按提交顺序输入。中断页不在凭据内，恢复时从首张凭据重新验证整条链。
export function reconcile(w: Window, receipts: readonly Receipt[], source?: Statement) {
  const pages = new Map<string,Page>()
  const orders = new Map<string,Ride>()
  const corrections: { id:string, period:string, before:number, after:number, delta:bigint }[] = []
  let next: string | null = 'start'
  let raw = 0, duplicates = 0, replays = 0, last = ''
  function result(reason: string, comparison?: ReturnType<typeof compare>) {
    return { reason, complete: reason === '', pages: pages.size, next, raw, duplicates, replays,
      unique: orders.size, cents: total(orders.values()), corrections, comparison }
  }
  if (!validWindow(w)) return result('窗口或绑定不明')
  for (const receipt of receipts) {
    const page = receipt.page
    if (!same(page.window,w)) return result('账号、授权、扫描或窗口绑定变化')
    if (receipt.digest !== digest(page)) return result('页凭据摘要不符')
    const old = pages.get(page.cursor)
    if (old) {
      if (!same(old,page)) return result('同游标异页')
      replays++
      continue
    }
    if (next === null || page.cursor !== next) return result('游标断链')
    if (page.next !== null && (!identifier(page.next) || page.next === page.cursor || pages.has(page.next)))
      return result('后继游标无效或循环')

    // 整页校验通过后才累计，前半页不能影响失败时的恢复位置。
    const pending = new Map<string,Ride>()
    const changes: typeof corrections = []
    let repeated = 0, previous = ''
    for (const row of page.rows) {
      if (!validRide(w,row)) return result('单号、时间窗口、归期、版本或金额无效')
      if (row.id < previous) return result('页内单号乱序')
      previous = row.id
      const prior = pending.get(row.id) ?? orders.get(row.id)
      if (prior && same(prior,row)) {
        repeated++
        continue
      }
      if (row.id < last) return result('重叠区出现乱序变动')
      if (prior) {
        if (prior.period !== row.period || prior.at !== row.at) return result('原单归期或时间冲突')
        if (row.version !== prior.version + 1) return result('版本冲突、倒退或缺少前序')
        changes.push({ id:row.id, period:row.period, before:prior.cents, after:row.cents,
          delta:BigInt(row.cents) - BigInt(prior.cents) })
      } else if (row.version !== 1) return result('缺少原单前序')
      pending.set(row.id,row)
    }
    for (const [id,row] of pending) orders.set(id,row)
    corrections.push(...changes)
    raw += page.rows.length
    duplicates += repeated
    if (previous > last) last = previous
    pages.set(page.cursor,page)
    next = page.next
  }
  if (next !== null) return result('尚未读到末页')
  const comparison = compare(w,orders,source)
  return result(comparison.reason,comparison)
}

function demo() {
  const w: Window = { tenant:'A', source:'demo', account:'X', ledger:'L', grant:'G1', scan:'S1',
    snapshot:'D1', from:'2026-12-01T00:00:00+08:00', until:'2026-12-02T00:00:00+08:00',
    field:'用车时间', zone:'Asia/Shanghai', filter:'全部', order:'单号升序', countBy:'唯一原单' }
  const ride = (id:string, cents:number, version=1): Ride => ({ id, at:w.from, period:'2026-12', version, cents })
  const a = ride('a',100), b = ride('b',200), c = ride('c',300), d = ride('d',400)
  const page = (cursor:string,next:string|null,...rows:Ride[]) => syntheticReceipt({ window:w,cursor,next,rows })
  const one = page('start','2',a,b), two = page('2','3',b,c), three = page('3',null,d)
  const all = [one,two,two,three]
  const source = { window:w,count:4,cents:1000,items:[a,b,c,d] }
  console.log('用车对账 · 内建合成演练，仅核对，不办理')
  console.log('甲组织 A · 来源 demo · 账号 X · 账套 L · 授权 G1 · 扫描 S1 · 快照 D1')
  console.log(`北京时间 · 用车时间 [${w.from}, ${w.until}) · 全部 · 单号升序 · 按唯一原单计数`)
  function show(label:string, report:ReturnType<typeof reconcile>) {
    const r = report, diff = r.comparison
    console.log(`\n${label} ｜ ${r.pages} 页 · 下一页 ${r.next ?? '无'} · 重放 ${r.replays} 页 · 原始 ${r.raw} 行 · 重复 ${r.duplicates} 行 · ${r.unique} 单 · ${r.cents} 分`)
    for (const change of r.corrections)
      console.log(`更正 ${change.id}（${change.period}）${change.before} → ${change.after} 分，差额 ${change.delta} 分`)
    if (diff?.net !== undefined) console.log(`净差（扫描减来源）${diff.net} 单`)
    if (diff?.missing) console.log(`缺单 ${diff.missing.join('、') || '无'} · 多单 ${diff.extra.join('、') || '无'} · 内容不符 ${diff.changed.join('、') || '无'} · 金额差 ${diff.delta} 分`)
    console.log(r.complete ? '核对完成' : '未完成核对 · ' + r.reason)
  }
  show('第 2 页中断，保留第 1 页',reconcile(w,[one]))
  show('续读并重放第 2 页',reconcile(w,all,source))
  show('来源仅报 5 单',reconcile(w,all,{window:w,count:5}))
  show('同数同额，单号不同',reconcile(w,all,{...source,items:[a,b,c,ride('e',400)]}))
  const updated = ride('b',160,2)
  const revised = {...w,snapshot:'D2',scan:'S2'}
  show('新快照 D2 独立复算更正（扫描 S2）',reconcile(revised,
    [syntheticReceipt({window:revised,cursor:'start',next:null,rows:[a,b,updated,c,d]})],
    { window:revised,count:4,cents:960,items:[a,updated,c,d] }))
}

if (import.meta.main) {
  if (process.argv.length !== 2) {
    console.error('仅支持内建合成样例，请运行 node business/rides.ts')
    process.exitCode = 2
  } else demo()
}
