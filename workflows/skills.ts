import {field, Problem} from '../platform/validation.ts'

export const skills = ['renewal', 'agreement', 'attendance', 'change', 'travel', 'custom'] as const
export type Skill = typeof skills[number]
const commonFields = ['subject', 'date', 'basis', 'facts'] as const
const skillFields = {
  renewal: ['exception'], agreement: ['partyA', 'partyB', 'terms'], custom: ['proposal'],
  attendance: ['rows'], change: ['rows'], travel: ['rows'],
} as const satisfies Record<Skill, readonly string[]>
export function formFields(key: Skill) {
  return [...commonFields, ...skillFields[key]]
}

export function downloadText(draft:string, id:string, reviewer:string) {
  return draft + '\n\n申请编号　' + id + '\n内部复核人　' + reviewer + '\n本次下载仅含草稿。'
}

export type Procedure = { title: string; steps: string; horizon?: number }
export type Input = Record<string, unknown>

export function invalid(message = '办理信息有误，请重新核对。'): never {
  throw new Problem(400, 'WORKFLOW_INPUT', message)
}

export function only(body: Input, ...keys: string[]) {
  if (Object.keys(body).some(key => !keys.includes(key))) invalid()
}

export function text(value: unknown, label: string, max: number) {
  const line = field(value, label, max)
  if (/[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(line)) invalid('请移除控制字符。')
  return line
}

export function integer(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) invalid()
  return value
}

export function skill(value: unknown): Skill {
  for (const code of skills) if (value === code) return code
  invalid()
}

export function procedure(key: Skill, body: Input): Procedure {
  const title = text(body.title, '流程名称', 60)
  if (title.includes('\n')) invalid()
  const checks = text(body.steps, '复核清单', 1000).split('\n').map(s => s.trim()).filter(Boolean)
  if (checks.length > 12 || checks.some(c => c.length > 180) || new Set(checks).size !== checks.length)
    invalid('每行一项，最多 12 项，每项不超过 180 字，请删除重复项。')
  const steps = checks.join('\n')
  if (key === 'renewal') return {title, steps, horizon: integer(body.horizon, 1, 365)}
  if (body.horizon !== undefined) invalid()
  return {title, steps}
}

const day = 86400000
function date(value: unknown) {
  if (typeof value !== 'string' || !/^(19|20)\d{2}-\d{2}-\d{2}$/.test(value)) invalid('请选择有效日期。')
  const stamp = Date.parse(value + 'T00:00:00Z')
  if (!Number.isFinite(stamp) || new Date(stamp).toISOString().slice(0, 10) !== value) invalid('请选择有效日期。')
  return value
}

export type ChangeLists = [batch:string, online:string, offline:string]
const marker = '@change/v1\n'
export function encodeChange(lists:ChangeLists) {
  return marker + JSON.stringify(lists)
}

export function decodeChange(rows:string): ChangeLists | undefined {
  // 旧单第一行必含两个分隔符，即使代号恰好是版本标记也保留。
  if (!rows.startsWith(marker)) return
  let data:unknown
  try { data = JSON.parse(rows.slice(marker.length)) } catch { invalid('清单格式损坏，请重新粘贴两份清单。') }
  if (!Array.isArray(data) || data.length !== 3 || !data.every(x => typeof x === 'string' && x.isWellFormed()))
    invalid('请提供目标批次和两份清单原文。')
  return [data[0],data[1],data[2]]
}

const columns = ['批次','稳定项号','人员代号','原组织','新组织']
type Entry = {side:string; position:string; line:string; plan:string; fields:string[]; incomplete:boolean}
type ChangeItem = {rows:Entry[]; reasons:string[]}
function reconcile([batch,online,offline]:ChangeLists) {
  if (!batch.trim() || batch.length > 100 || /[\t\n|]/u.test(batch)) invalid('目标批次须为单行，最多 100 字，不含分隔符。')
  const target = batch.trim()
  const items = new Map<string,ChangeItem>()
  const sources:string[] = []
  const exceptions:{message:string; line:string}[] = []
  for (const [name,raw] of [['目标批次',batch],['线上',online],['线下',offline]]) {
    if (/[\x00-\x08\x0b-\x1f\x7f\u0085\u2028\u2029\u202a-\u202e\u2066-\u2069]/u.test(raw))
      invalid(name + '含控制字符或特殊换行，请清理后重新粘贴。')
    if (name === '目标批次') continue
    const lines = raw.replace(/\n$/, '').split('\n')
    if (!raw.trim()) invalid('请粘贴' + name + '清单。')
    if (sources.length + lines.length > 100) invalid('两份清单合计最多 100 行，请核对粘贴范围。')
    lines.forEach((line,i) => {
      const position = name + '第' + (i+1) + '行'
      const cells = line.split(line.includes('\t') ? '\t' : '|').map(x=>x.trim())
      if (cells.some(x=>x.length > 100)) invalid(position + '有单元格超过 100 字，请核对分列。')
      if (i === 0 && columns.every((x,j)=>cells[j]===x) && cells.length===5) {
        sources.push(position + '（表头）│ ' + line)
        return
      }
      sources.push(position + '│ ' + line)
      const issues:string[] = []
      if (cells.length !== 5) issues.push('应为五列')
      const missing = columns.filter((_,j)=>!cells[j])
      if (missing.length) issues.push('缺少' + missing.join('、'))
      const [actual,id,...plan] = cells
      if (actual && actual !== target) issues.push('批次不符')
      if (!id || !actual) issues.push('无映射')
      if (issues.length) exceptions.push({message:position + '　' + issues.join('，'),line})
      if (!id || actual !== target) return
      const group = items.get(id) ?? {rows:[],reasons:[]}
      group.rows.push({side:name, position, line, plan:JSON.stringify(plan), fields:plan, incomplete:!!issues.length})
      items.set(id,group)
    })
  }
  if (!items.size && !exceptions.length) invalid('两份清单只有表头，请粘贴数据行。')
  for (const {rows:group,reasons} of items.values()) {
    for (const side of ['线上','线下']) {
      const count = group.filter(row=>row.side===side).length
      if (!count) reasons.push(side + '缺项')
      if (count > 1) reasons.push(side + '重复')
    }
    if (group.some(row=>row.incomplete)) reasons.push('资料不完整')
    if (new Set(group.filter(row=>!row.incomplete).map(row=>row.plan)).size > 1) reasons.push('同项异方案')
  }
  return {target,items,exceptions,sources}
}

// 按项号收集完整原行。不同去向必须涉及不同项号，同号内部冲突仍由逐项核对处理。
function personChecks(items:Map<string,ChangeItem>) {
  const people = new Map<string,Map<string,Entry[]>>()
  for (const [id,item] of items) for (const row of item.rows) {
    if (row.incomplete) continue
    const [person] = row.fields
    const ids = people.get(person) ?? new Map<string,Entry[]>()
    const rows = ids.get(id) ?? []
    rows.push(row)
    ids.set(id,rows)
    people.set(person,ids)
  }
  const lines:string[] = []
  let count = 0
  for (const [person,ids] of people) {
    if (ids.size < 2) continue
    count++
    const plans = new Map<string,string>()
    const origins = new Map<string,{ids:Set<string>; destinations:Set<string>}>()
    let repeated = false
    for (const [id,rows] of ids) for (const row of rows) {
      const [,from,to] = row.fields
      if (plans.has(row.plan) && plans.get(row.plan) !== id) repeated = true
      plans.set(row.plan,id)
      const group = origins.get(from) ?? {ids:new Set<string>(),destinations:new Set<string>()}
      group.ids.add(id)
      group.destinations.add(to)
      origins.set(from,group)
    }
    const labels = []
    if (repeated) labels.push('相同调动方案跨号')
    if (Array.from(origins.values()).some(x=>x.ids.size > 1 && x.destinations.size > 1)) labels.push('同原组织不同去向')
    if (origins.size > 1) labels.push('其他多项')
    lines.push('人员代号│ ' + person + '　' + labels.join('、'))
    for (const [id,rows] of ids) lines.push('项号│ ' + id + '　' + rows.map(row=>row.position).join('、'))
  }
  return count ? ['跨项人工核对 ' + count + ' 人（仅统计本批完整行，不计入逐项待核数）。请核对各项是否均需保留及先后安排。',...lines] : []
}

function changeDraft(lists:ChangeLists) {
  const {target,items,exceptions,sources} = reconcile(lists)
  let matched = 0
  const results:string[] = []
  for (const [id,{rows:group,reasons}] of items) {
    if (!reasons.length) matched++
    results.push((reasons.join('，') || '一致') + '　' + group.map(row=>row.position).join('、') + '　项号│ ' + id)
  }
  return ['双清单内部预审 · 未核验批准状态，不代表已批准或已回写。','目标批次│ ' + target,
    '批次内去重 ' + items.size + ' 项，一致 ' + matched + ' 项，待核对 ' + (items.size-matched) + ' 项',
    ...personChecks(items),
    '原行异常 ' + exceptions.length + ' 行（异批及无映射不计入本批项数）。请按行号核对原表，必要时退回。',
    ...exceptions.map(x=>x.message),...results,'原始依据 · ' + columns.join(' / '),...sources]
}

// 同一侧按方案多重集比较。先抵消相同的行，剩余成对的是改方案，差额是增删。
function sideChanges(side:string, before:Entry[], after:Entry[]) {
  const plans = (rows:Entry[]) => rows.filter(row=>row.side===side).map(row=>row.plan)
  const old = plans(before), current = plans(after)
  if (!old.length && !current.length) return []
  if (!old.length || !current.length) return [side + (old.length ? '移除' : '新增')]
  const unmatched = [...current]
  let removed = 0
  for (const plan of old) {
    const index = unmatched.indexOf(plan)
    if (index < 0) removed++
    else unmatched.splice(index,1)
  }
  const changes:string[] = []
  if (removed && unmatched.length) changes.push(side + '改方案')
  const delta = current.length-old.length
  if (delta) changes.push(side + (delta > 0 ? '新增 ' : '移除 ') + Math.abs(delta) + ' 行')
  return changes
}

export function compareChange(original:ChangeLists, current:ChangeLists) {
  const before = reconcile(original), after = reconcile(current)
  function compare(batch:string,id:string,old?:ChangeItem,next?:ChangeItem) {
    const prior = old?.reasons ?? [], now = next?.reasons ?? []
    const changes = ['线上','线下'].flatMap(side=>sideChanges(side,old?.rows ?? [],next?.rows ?? []))
    return {batch,id,old,next,changes,kind:!old ? '新增' : !next ? '移除' : changes.length ? '变更' : '未改动',
      resolved:next ? prior.filter(x=>!now.includes(x)) : [],
      added:now.filter(x=>!prior.includes(x)), remaining:now.filter(x=>prior.includes(x))}
  }
  const sameBatch = before.target === after.target
  const items = Array.from(before.items,([id,old])=>compare(before.target,id,old,sameBatch ? after.items.get(id) : undefined))
  for (const [id,next] of after.items) {
    if (!sameBatch || !before.items.has(id)) items.push(compare(after.target,id,undefined,next))
  }
  const evidence = (list:typeof before) => ({target:list.target,items:list.items,
    exceptions:list.exceptions.map(x=>x.message + '│ ' + x.line)})
  return {before:evidence(before),after:evidence(after),items,sameBatch}
}

// 单行字段也可能包含 Unicode 换行符。引用标记只用于展示，修订仍使用原表单。
const quote = (value: string) => '│ ' + value.replace(/[\n\u0085\u2028\u2029]/gu, '\n│ ')

// 仅处理显式输入的事实。发布的清单为复核说明，永不解释为代码或调用指令。
export function prepare(key: Skill, spec: Procedure, version: number, data: unknown, now: number) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) invalid()
  const body = data as Input
  const today = new Date(now + 8 * 3600000).toISOString().slice(0, 10)
  const subject = text(body.subject, '事项代号', 60)
  const basis = text(body.basis, '材料与版本', 240)
  const facts = text(body.facts, '已核实事实', 1200)
  const when = date(body.date)
  if ([subject, basis].some(s => s.includes('\n'))) invalid()
  only(body, ...formFields(key))
  // 仅保留逐项校验后的表单字段。退回修订不从展示文字或任意请求字段重建表单。
  const form: Record<string,string> = {subject, basis, facts, date:when}
  const parts = ['内部草稿 · 「│」后为引用的表单或流程配置内容', '流程名称　' + quote(spec.title),
    '流程版本 v' + version, '整理日期　' + today + '（北京时间）', '事项代号　' + quote(subject)]
  if (key === 'renewal') {
    const left = (Date.parse(when) - Date.parse(today)) / day
    const timing = left < 0 ? '记录日期已过，请先复核当前合同状态'
      : left <= spec.horizon! ? '进入预检窗口，距记录到期日 ' + left + ' 天'
      : '尚未进入预检窗口，距记录到期日 ' + left + ' 天'
    const exception = text(body.exception, '异常或待核事项', 400)
    form.exception = exception
    parts.push('记录到期日　' + when, '预检范围　到期前 ' + spec.horizon + ' 个自然日内',
      '时间核对　' + timing, '异常或待核事项　' + quote(exception),
      '核对结果只反映输入记录，不判断实际到期日或续签决定。')
  } else if (key === 'agreement') {
    const a = text(body.partyA, '甲方代号', 80)
    const b = text(body.partyB, '乙方代号', 80)
    if (a === b || a.includes('\n') || b.includes('\n')) invalid('请核对双方代号。')
    const terms = text(body.terms, '拟议条款', 1600)
    Object.assign(form, {partyA:a, partyB:b, terms})
    const identity = ['流程版本 v' + version, '事项代号　' + quote(subject),
      '甲方代号　' + quote(a), '乙方代号　' + quote(b), '拟议日期　' + when]
    const draft = [
      '协议书拟稿 · 仅供内部核对', '流程名称　' + quote(spec.title), '整理日期　' + today + '（北京时间）',
      '未签署，未向外发送，未写入业务系统。以下带「│」的内容为引用。',
      '', '【内部讨论主稿】', ...identity, '', '提交人拟议的条款', quote(terms),
      '', '【内部核对附件】', ...identity, '', '材料与版本　' + quote(basis),
      '提交人提供的事实', quote(facts), '', '人工复核清单', quote(spec.steps),
      '', '金额、日期、权限或条款尚未确认，须退回补充。内部复核通过后仍未签署、未发送。',
    ].join('\n')
    return {subject, draft, form}
  } else if (key === 'custom') {
    form.proposal = text(body.proposal, '待审方案', 1600)
    parts.push('业务日期　' + when, '待审方案', quote(form.proposal))
  } else if (key === 'change' && typeof body.rows === 'string' && body.rows.startsWith(marker)) {
    if (body.rows.length > 8192) invalid('两份清单编码后超过 8192 字，请核对粘贴范围。')
    const lists = decodeChange(body.rows)!
    form.rows = body.rows
    const draft = ['组织调整 · 内部草稿','流程版本 v' + version,'整理日期　' + today + '（北京时间）',
      '流程名称　' + quote(spec.title),'事项代号　' + quote(subject),'业务日期　' + when,
      ...changeDraft(lists),'','材料与版本　' + quote(basis),'提交人提供的事实',quote(facts),
      '人工复核清单',quote(spec.steps),'仅供内部复核，未向外发送，未写入业务系统。'].join('\n')
    return {subject,draft,form}
  } else {
    const lines = text(body.rows, '核对清单', 8192).split('\n')
    if (lines.length > 100) invalid('单次限核对 100 行。')
    const map = new Map<string,string>()
    for (const row of lines) {
      const cols = row.split('|').map(x => x.trim())
      if (cols.length !== 3 || cols.some(x => !x || x.length > 100)) invalid('每行应有三列，用 | 分隔，每列 1 到 100 字。')
      const [id, prior, next] = cols
      if (map.has(id)) invalid('同一批次出现重复代号，请先核对。')
      const comparison = quote(id + '　' + prior + ' → ' + next)
      if (key === 'change') {
        map.set(id, prior === next ? '' : '变更　' + comparison)
      } else {
        const count = key === 'attendance'
        const pattern = count ? /^(0|[1-9]\d{0,3})$/ : /^(0|[1-9]\d{0,7})(\.\d{1,2})?$/
        if (![prior, next].every(n => pattern.test(n))) invalid(count ? '工时需填写整数分钟。' : '金额须为非负数，最多两位小数。')
        const units = (x: string) => Math.round(Number(x) * (count ? 1 : 100))
        const diff = units(next) - units(prior)
        map.set(id, diff ? '差额 ' + (diff > 0 ? '+' : '') +
          (count ? diff + ' 分钟' : (diff / 100).toFixed(2) + ' 元') + '　' + comparison : '')
      }
    }
    const mismatches = [...map.values()].filter(Boolean)
    form.rows = lines.join('\n')
    parts.push('业务日期　' + when,
      key === 'change' ? '变更前 → 变更后' : key === 'attendance' ? '应计 → 实际（分钟）' : '业务记录 → 对账单（元）',
      '共 ' + map.size + ' 条，差异 ' + mismatches.length + ' 条', ...mismatches,
      '以下为提交时的原始对照表，差异需人工核实。', quote(form.rows))
  }
  parts.push('', '材料与版本　' + quote(basis), '提交人提供的事实', quote(facts), '', '人工复核清单', quote(spec.steps),
    '', '仅供内部复核，未向外发送，未写入业务系统。')
  return {subject, draft: parts.join('\n'), form}
}
