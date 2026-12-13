// E2B 仅演算单个虚构分区。编号为合成短号，不接收身份声明。
type Scope = { org: number, source: number, epoch: number }
type Term = Scope & { person: number, term: number, rev: number }
type Fact = Term & { state: '在用' | '终止' | '未知', linked: boolean }
type Local = Fact & { restriction: '已核' | '未执行' | '未知' }
type Event = Term & { key: number, seq: number, kind: '调岗' | '终止' | '启用' }
type Receipt = Event & { result: '已执行' | '拒绝' | '仅登记' | '未知' }
export type Exercise = {
  scope: Scope
  readable: boolean
  checkpoint: Scope & { start: number, baseline: (Term & { account: number, duty: number, closed: boolean })[] }
  high: number
  current: boolean
  events: Event[]
  receipts: Receipt[]
  manifest: Scope & { at: number, pages: number, total: number, verified: boolean }
  pages: (Scope & { at: number, page: number, rows: Fact[] })[]
  localComplete: boolean
  local: Local[]
}

const notice = '仅合成演练，无放行效力。会话撤销和职责交接均未核验。'
const natural = (n: number) => Number.isSafeInteger(n) && n >= 0
const positive = (n: number) => natural(n) && n > 0
const ref = (t: Term) => `人员${t.person}·任职${t.term}`
const payload = (e: Event) => JSON.stringify([e.key, e.seq, e.person, e.term, e.rev, e.kind])

function gaps(start: number, end: number, positions: Set<number>) {
  const ranges: number[][] = []
  let next = start + 1
  for (const n of [...positions].sort((a,b) => a-b)) {
    if (n > next) ranges.push([next, n-1])
    next = n + 1
  }
  if (next <= end) ranges.push([next, end])
  return ranges
}

function sequence(x: Exercise) {
  const events = new Map(x.events.map(e => [payload(e), e]))
  const accepted = new Set<number>()
  const pending = new Set<string>()
  const notes = new Set<string>()
  const declined = new Map<string, string>()
  const changes = new Map<string, Event>()
  const byKey = Map.groupBy([...events.values(), ...x.receipts], e => e.key)
  const bySlot = Map.groupBy([...events.values(), ...x.receipts], e => e.seq)
  const byRevision = Map.groupBy([...events.values(), ...x.receipts], e => [e.person,e.rev].join('/'))
  const receipts = Map.groupBy(x.receipts, payload)
  const baseline = new Map(x.checkpoint.baseline.map(b => [ref(b), b]))
  for (const [id,e] of events) {
    const results = new Set(receipts.get(id)?.map(r => r.result))
    const [result] = results
    const base = baseline.get(ref(e))
    let reason = ''
    if (byKey.get(e.key)!.some(other => payload(other) !== id)) reason = '同键异文'
    else if (bySlot.get(e.seq)!.some(other => other.key !== e.key)) reason = '同位异事'
    else if (byRevision.get([e.person,e.rev].join('/'))!.some(other =>
      other.term !== e.term || other.kind !== e.kind)) reason = '同修订异义'
    else if (!base || e.rev <= base.rev) reason = '缺少任职起点或历史凭据'
    else if (results.size > 1) reason = '回执冲突'
    else if (e.kind === '启用' ? result !== '拒绝' && result !== '仅登记' : result !== '已执行')
      reason = result === '拒绝' || result === '仅登记' ? '限制未执行' : '回执未知或不适用'
    if (reason) {
      pending.add(ref(e))
      notes.add(`${ref(e)} 序号${e.seq} 键${e.key} ${reason}，隔离并查原账`)
      continue
    }
    if (result === '拒绝') declined.set(`${ref(e)} 键${e.key} 修订${e.rev} 启用已拒绝`, ref(e))
    accepted.add(e.seq)
    changes.set([e.person,e.rev].join('/'), e)
  }
  for (const r of x.receipts) if (!events.has(payload(r))) {
    pending.add(ref(r))
    notes.add(`${ref(r)} 键${r.key} 缺原事件，查原账`)
  }
  // 按修订重建限制历史，迟到的限制不能被更高修订的启用覆盖。
  const history = Map.groupBy([...changes.values()].sort((a,b) => a.rev-b.rev), ref)
  const projections = new Map<string, {
    name: string, rev: number, account: number, duty: number, closed: boolean
  }>()
  for (const [name,b] of [...baseline].sort(([a],[b]) => a.localeCompare(b))) {
    let { rev, account, duty, closed } = b
    for (const e of history.get(name) ?? []) {
      rev = e.rev
      if (e.kind === '启用' || closed) continue
      account++
      duty++
      if (!Number.isSafeInteger(account) || !Number.isSafeInteger(duty)) return null
      closed = e.kind === '终止'
    }
    projections.set(name, { name, rev, account, duty, closed })
  }
  const missing = gaps(x.checkpoint.start, x.high, accepted)
  return { pending, projections, declined, trace: {
    high: x.high, continuous: missing.length ? missing[0][0]-1 : x.high, missing,
    keys: new Set(x.events.map(e => e.key)).size, duplicates: x.events.length-events.size,
    issues: [...notes].sort(), terms: [...projections.values()],
    next: !x.current ? '来源中断或过期，截止仅供回查，恢复后重核' :
      missing.length ? '按缺段查原键并补核，禁止重发' : '核对清单及限制回执'
  } }
}

export function reconcile(x: Exercise) {
  const stop = (reason: string) => ({ notice, reason } as const)
  if (x.readable !== true) return stop('无只读权限，清空结果')
  const { scope, checkpoint, manifest } = x
  const source = x.pages.flatMap(p => p.rows)
  const terms = [...checkpoint.baseline, ...x.events, ...x.receipts, ...source, ...x.local]
  const inputs = [checkpoint, manifest, ...x.pages, ...terms]
  if (![scope.org,scope.source,scope.epoch].every(positive) || inputs.some(t => t.org !== scope.org))
    return stop('组织范围不符，重新核对委托')
  if (inputs.some(t => t.source !== scope.source || t.epoch !== scope.epoch))
    return stop('来源或代次不符，重新全量核对')
  if (!natural(checkpoint.start) || !natural(x.high) || checkpoint.start > x.high ||
      terms.some(t => ![t.person,t.term,t.rev].every(positive)) ||
      checkpoint.baseline.some(b => !positive(b.account) || !positive(b.duty) || typeof b.closed !== 'boolean') ||
      new Set(checkpoint.baseline.map(ref)).size !== checkpoint.baseline.length ||
      [...x.events,...x.receipts].some(e => !positive(e.key) || !positive(e.seq) ||
        e.seq <= checkpoint.start || e.seq > x.high || !['调岗','终止','启用'].includes(e.kind)))
    return stop('起点、截止或合成编号无效，重核本批')
  const result = sequence(x)
  if (!result) return stop('账号版本或职责代次超出安全整数范围，核对起点与变更记录')
  const { pending, projections, declined, trace } = result
  if (manifest.at !== x.high || !natural(manifest.pages) || !natural(manifest.total) ||
      x.pages.some(p => p.at !== x.high || !positive(p.page) || p.page > manifest.pages))
    return stop('清单截止或页码不符，取同一截止完整清单')
  const pages = new Set(x.pages.map(p => p.page))
  const missingPages = gaps(0, manifest.pages, pages)
  const incomplete = []
  if (x.localComplete !== true) incomplete.push('补齐本地应管绑定')
  if (missingPages.length) incomplete.push('补齐缺页')
  if (pages.size !== x.pages.length) incomplete.push('核对重复页')
  if (source.length !== manifest.total) incomplete.push('核对清单总量')
  if (manifest.verified !== true || x.current !== true) incomplete.push('重核摘要、时效与来源')
  const left = Map.groupBy(source.filter(t => t.linked === true), ref)
  const right = Map.groupBy(x.local.filter(t => t.linked === true), ref)
  const rows = [...new Set([...left.keys(), ...right.keys()])].sort().map(name => {
    const a = left.get(name) ?? []
    const b = right.get(name) ?? []
    const evidence = projections.get(name)
    const reasons: string[] = []
    if (!a.length) reasons.push(incomplete.length ? '清单待补' : '仅本地，隔离查证，勿删除')
    if (!b.length) reasons.push(x.localComplete === true ? '未登记，另核预登记' : '本地投影待补')
    if (pending.has(name)) reasons.push('事件待核，查原键')
    if (new Set(a.map(t => [t.rev,t.state].join('/'))).size > 1 ||
        new Set(b.map(t => [t.rev,t.state,t.restriction].join('/'))).size > 1)
      reasons.push('记录冲突，逐条核对')
    else if (a.length && b.length) {
      if (!['在用','终止'].includes(a[0].state) || a[0].state !== b[0].state)
        reasons.push('状态不符或未知，核对终止记录')
      if (a[0].rev !== b[0].rev) reasons.push('修订不符，核对版本')
      if (b[0].restriction !== '已核') reasons.push(b[0].restriction === '未执行' ?
        '限制未执行，转人工' : '限制未知，查原回执')
      if (evidence && (evidence.rev !== b[0].rev || evidence.closed !== (b[0].state === '终止')))
        reasons.push('与历史投影不符，复核限制')
    }
    if (trace.missing.length) reasons.push('序列缺段，补核限制历史')
    if (incomplete.length) reasons.push('范围待核，补全后复算')
    return { name, reasons }
  })
  for (const [side, list] of [['清单',source],['本地',x.local]] as const)
    for (const name of list.filter(t => t.linked !== true).map(ref).sort())
      rows.push({ name: side + name, reasons: ['未关联，分别核实任职凭据'] })
  const denominator = incomplete.length ? null : rows.length
  const numerator = rows.filter(r => !r.reasons.length).length
  const coverage = denominator === null ? '分母待核' : denominator ? `${numerator}/${denominator}` : '无应核项'
  const matched = new Set(rows.filter(r => !r.reasons.length).map(r => r.name))
  const decisions = [...declined].map(([message,name]) =>
    message + (matched.has(name) ? '，最终清单已核' : '，待核最终清单')).sort()
  return { notice, trace: { ...trace, declined: decisions }, missingPages, incomplete, rows, numerator, denominator, coverage }
}

export function exerciseTimeline() {
  const scope = { org: 1, source: 1, epoch: 2 }
  const term = { ...scope, person: 1, term: 1 }
  const x: Exercise = {
    scope, readable: true, current: true, high: 40,
    checkpoint: { ...scope, start: 40, baseline: [{ ...term, rev: 10, account: 7, duty: 3, closed: false }] },
    events: [], receipts: [], manifest: { ...scope, at: 40, pages: 2, total: 3, verified: false },
    pages: [], localComplete: true, local: []
  }
  const timeline = new Map<string, Exercise>()
  function record(time: string, high: number, key?: number, kind?: Event['kind']) {
    x.high = x.manifest.at = high
    x.current = time !== '23:59' && time !== '00:02'
    if (key && kind) {
      const e = { ...term, key, kind, seq: 40+key, rev: 10+key }
      x.events.push(e)
      if (!x.receipts.some(r => r.key === key))
        x.receipts.push({ ...e, result: key === 2 ? '仅登记' : key === 4 ? '拒绝' : '已执行' })
    }
    timeline.set(time, structuredClone(x))
  }
  record('23:55',41,1,'调岗')
  record('23:57',43,3,'终止')
  record('23:59',43)
  record('00:02',43,3,'终止')
  record('00:06',44,4,'启用')
  record('00:07',44,2,'启用')
  record('00:08',44,2,'启用')
  const fact = (person: number, rev: number): Fact =>
    ({ ...term, person, rev, state: person === 1 ? '终止' : '在用', linked: true })
  const local = (f: Fact): Local => ({ ...f, restriction: '已核' })
  const p = fact(1,14), q = fact(2,6), r = fact(3,1)
  x.manifest.verified = true
  x.pages = [[p,q],[r]].map((rows,i) => ({ ...scope, at: 44, page: i+1, rows }))
  x.local = [p,q,fact(4,2)].map(local)
  record('00:10',44)
  x.local.push(local(r))
  record('00:20',44)
  return timeline
}

if (import.meta.main) {
  const describe = (ranges: number[][]) =>
    ranges.map(([a,b]) => a === b ? String(a) : `${a} 至 ${b}`).join('、') || '无'
  console.log(notice)
  for (const [time,x] of exerciseTimeline()) {
    const report = reconcile(x)
    if (!('trace' in report)) throw Error(report.reason)
    const { trace, coverage, rows, incomplete, missingPages } = report
    const t = trace.terms[0]
    const oldGrants = Number(t.duty === 3 && !t.closed)
    console.log(time, `连续至${trace.continuous}，截止${trace.high}，缺段${describe(trace.missing)}，原键${trace.keys}，重复${trace.duplicates}，修订${t.rev}，账号版本${t.account}，职责代次${t.duty}，原代次可用授权${oldGrants}，${t.closed?'终止':'在用'}。${trace.next}`)
    console.log(`人员覆盖 ${coverage}，缺页${describe(missingPages)}。${incomplete.join('、')}`)
    for (const note of [...trace.issues,...trace.declined]) console.log(note)
    for (const row of rows) console.log(row.name, row.reasons.join('，') || '凭据一致')
  }
}
