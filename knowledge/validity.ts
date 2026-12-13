import { effectiveDate, isDate, parseQuery } from './policy.ts'

// One material only. The caller supplies the trusted instant and separately verifies access.
// A null start is reserved for a migrated, originally unbounded edition.
export type EditionWindow = Readonly<{
  edition: number
  from: string | null
  until: string | null
  cutover: string | null
}>
export type Timeline = Readonly<{ highestEdition: number, windows: readonly EditionWindow[] }>
export type Change =
  | { kind: 'publish', edition: number, from: string, until: string }
  | { kind: 'cancelSchedule', edition: number }
  | { kind: 'withdraw' }

function adjacent(day: string, offset: 1 | -1) {
  const result = new Date(Date.parse(day) + offset * 86_400_000).toISOString().slice(0,10)
  if (!isDate(result)) throw Error('相邻日期超出支持范围。')
  return result
}

function lastDay(w: EditionWindow) {
  return w.cutover && (!w.until || w.until >= w.cutover) ? adjacent(w.cutover,-1) : w.until
}

function ordered(t: Timeline, day: string) {
  if (!Number.isSafeInteger(t.highestEdition) || t.highestEdition < 0 || t.windows.length > 2)
    throw Error('请核对已用版号和窗口数量。')
  const rows = [...t.windows].sort((a,b) => a.edition - b.edition)
  for (const [i,w] of rows.entries()) {
    if (!Number.isSafeInteger(w.edition) || w.edition < 1 || w.edition > t.highestEdition ||
        rows[i-1]?.edition === w.edition) throw Error('请核对版号。')
    if (![w.from,w.until,w.cutover].every(d => d === null || isDate(d)) ||
        (w.from === null && w.until !== null) || (w.from && w.until && w.until < w.from))
      throw Error('请核对生效日期和截止日期。')
    const next = rows[i+1]
    if (next && (!next.from || (w.from && (w.from >= next.from || w.from > day))) ||
        w.cutover !== (next?.from ?? null))
      throw Error('窗口重叠、截断不一致或存在多个未来版，请核对排期。')
  }
  return rows
}

function select(rows: EditionWindow[], day: string, queryDay: string) {
  const covers = (w: EditionWindow, d: string) =>
    (!w.from || w.from <= d) && (!w.until || d <= w.until) && (!w.cutover || d < w.cutover)
  const current = rows.find(w => covers(w,day))
  return {
    day, queryDay, current: current?.edition ?? null,
    scheduled: rows.find(w => w.from && w.from > day)?.edition ?? null,
    eligible: current && covers(current,queryDay) ? current.edition : null
  }
}

export function inspectTimeline(t: Timeline, at: number, question = '') {
  if (!Number.isSafeInteger(at) || Math.abs(at) > 8.64e15 - 28_800_000) throw Error('请核对业务时刻。')
  const day = effectiveDate('',at)
  if (!isDate(day) || parseQuery(question).invalid) throw Error('请核对业务日和问题开头的查询条件。')
  return select(ordered(t,day),day,effectiveDate(question,at))
}

export function previewChange(t: Timeline, action: Change, at: number, question = '') {
  const before = inspectTimeline(t,at,question)
  const {day} = before
  const rows = ordered(t,day)
  const last = rows.at(-1)
  let highestEdition = t.highestEdition
  let windows: EditionWindow[]
  let switchDay = day
  let previous = last
  let extension: {edition: number, from: string, until: string | null} | null = null

  switch (action.kind) {
    case 'publish': {
      if (before.scheduled !== null) throw Error('请先取消已有排期。')
      if (!Number.isSafeInteger(action.edition) || action.edition <= highestEdition)
        throw Error('必须使用未用过的新版本号。')
      const from = action.from === '' ? day : action.from
      const until = action.until === '' ? null : action.until
      if (!isDate(from) || from < day || typeof action.until !== 'string' ||
          (until !== null && (!isDate(until) || until < from))) throw Error('请核对生效日期和截止日期，不能回填过去。')
      switchDay = from
      highestEdition = action.edition
      windows = [{edition: highestEdition,from,until,cutover:null}]
      // Immediate publication retires the previous edition even on its first day.
      if (last && from > day) windows.unshift({...last,cutover:from})
      break
    }
    case 'cancelSchedule': {
      if (!last?.from || last.from <= day || last.edition !== action.edition)
        throw Error('只能取消指定的未生效版本。')
      switchDay = last.from
      previous = rows.at(-2)
      windows = previous ? [{...previous,cutover:null}] : []
      if (previous && (!previous.until || previous.until >= switchDay))
        extension = {edition:previous.edition,from:switchDay,until:previous.until}
      break
    }
    case 'withdraw':
      if (!rows.length) throw Error('没有可撤回的版本。')
      previous = rows.find(w => w.edition === before.current)
      windows = []
      break
    default: throw Error('未知变更。')
  }

  const timeline = {highestEdition,windows}
  const after = ordered(timeline,day)
  const explicit = parseQuery(question).filters.日期
  const comparisons = [...new Set([day,switchDay])].map(d => ({
    before: select(rows,d,explicit ?? d), after: select(after,d,explicit ?? d)
  }))
  // Report the predecessor's resulting calendar limit, never an inverted interval.
  const old = previous && {...previous,cutover:action.kind === 'cancelSchedule' ? null : switchDay}
  const empty = !!old && (old.cutover === old.from && old.from !== null || old.cutover === '0001-01-01')
  const oldUntil = old && !empty ? lastDay(old) : null
  const gapFrom = oldUntil && oldUntil < switchDay ? adjacent(oldUntil,1) : day
  const gap = action.kind === 'publish' && gapFrom < switchDay
    ? {from:gapFrom,until:adjacent(switchDay,-1)} : null
  return {timeline,comparisons,extension,gap,previous: old ? {edition:old.edition,until:oldUntil,empty} : null}
}

// Synthetic walkthrough only. No clock, storage, account or production query.
if (import.meta.main) {
  const at = Date.parse('2028-02-27T16:00Z')
  const publish = {kind:'publish',edition:2,from:'2028-02-29',until:'2028-03-01'} as const
  const version = (id: number | null) => id === null ? '无' : '第' + id + '版'
  console.log('合成排期核对（北京时间，仅核对文档日期，不代表已获授权）')
  for (const until of [null,'2028-02-27']) {
    const plan = previewChange({highestEdition:1,windows:[
      {edition:1,from:'2028-01-01',until,cutover:null}
    ]},publish,at)
    console.log('\n第1版原截止 ' + (until ?? '不限') + '，实际末日 ' + plan.previous?.until)
    console.log('第2版生效 ' + publish.from + '，末日 ' + publish.until + '（含当天）')
    console.log(plan.gap ? '空档 ' + plan.gap.from + ' 至 ' + plan.gap.until + '，期间不可引用' : '无空档')
    for (const {before,after} of plan.comparisons)
      console.log('实际日 ' + after.day + '，查询日 ' + after.queryDay + '，排期前后可引用版 ' +
        version(before.eligible) + ' → ' + version(after.eligible))
    for (const instant of [at,Date.parse('2028-03-01T16:00Z')]) {
      const r = inspectTimeline(plan.timeline,instant,'【日期：2028-02-29】制度')
      console.log('实际日 ' + r.day + '，查询日 ' + r.queryDay + '，可引用版 ' + version(r.eligible))
    }
    console.log('2028-03-02 零点到期后，默认查询可引用版 ' +
      version(inspectTimeline(plan.timeline,Date.parse('2028-03-01T16:00Z')).eligible))
    const {extension} = previewChange(plan.timeline,{kind:'cancelSchedule',edition:2},at)
    console.log(extension ? '若今天取消，第1版恢复覆盖 ' + extension.from + (extension.until ? ' 至 ' + extension.until : ' 起，无固定截止') +
      '。直接或间接依赖它的历史回答可能对原提问人重新可见，须另验授权及完整依赖。' : '若今天取消，第1版无延长。')
  }
}

// Offline evidence only. The epoch represents continuous account, employee and chat access.
// Each direct list includes bridge passages. dependencies is the recorded transitive set.
type Binding = {org:string, employee:string, owner:string, chat:string, epoch:string}
type Passage = {document:string, edition:number, segment:string, snapshot:string}
type HistoryAnswer = {
  id:string, binding:Binding, conditionsVerified:boolean, conditions:string, legacy:boolean, queryDay:string|null
  direct:readonly Passage[], parents:readonly string[], dependencies:readonly string[]
}
type Material = {
  org:string, employee:string, document:string, timeline:Timeline, uninterrupted:boolean, migrationHighest?:number
  segments:readonly (Passage & {retained:boolean})[]
}
type History = {binding:Binding, answers:readonly HistoryAnswer[], materials:readonly Material[]}

function named(value:unknown) {
  return typeof value === 'string' && value.trim().length > 0
}

function uniqueIndex<T>(rows:readonly T[], key:(row:T) => string) {
  const result = new Map<string,T>()
  for (const row of rows) {
    const id = key(row)
    if (!named(id) || result.has(id)) throw Error('标识缺失或重复。')
    result.set(id,row)
  }
  return result
}

type FollowUp = {queryDay:string, conditions:string, hits:readonly Passage[]}

export function inspectHistory(history:History, id:string, at:number, next:FollowUp|null) {
  try {
    const {binding} = history
    const keys = ['org','employee','owner','chat','epoch'] as const
    const answers = uniqueIndex(history.answers,a => a.id)
    const materials = uniqueIndex(history.materials,m => m.document)
    const segments = uniqueIndex(history.materials.flatMap(m => m.segments.map(s => ({m,s}))),p => p.s.segment)
    const root = answers.get(id)
    if (!root || typeof root.legacy !== 'boolean') return '必须隐藏'
    const legacy = root.legacy
    let reusable = !legacy && next !== null
    const checked = new Map<string,Set<string>>()
    const active = new Set<string>()

    function verify(a:HistoryAnswer):Set<string> {
      const done = checked.get(a.id)
      if (done) return done
      if (active.has(a.id) || a.conditionsVerified !== true ||
          keys.some(k => !named(binding[k]) || a.binding[k] !== binding[k]) ||
          !named(a.conditions) || a.legacy !== legacy || (a.legacy ? a.queryDay !== null : !isDate(a.queryDay)))
        throw Error('原答或连续授权不可核。')
      if (a.queryDay !== next?.queryDay || a.conditions !== next?.conditions) reusable = false
      active.add(a.id)
      const used = new Set<string>()
      for (const ref of a.direct) {
        const match = segments.get(ref.segment)
        const m = materials.get(ref.document)
        if (!match || !m || match.m !== m || m.org !== binding.org || m.employee !== binding.employee ||
            match.s.retained !== true || match.s.document !== ref.document || match.s.edition !== ref.edition ||
            !named(ref.snapshot) || match.s.snapshot !== ref.snapshot || used.has(ref.segment))
          throw Error('原段不可核。')
        const {day} = inspectTimeline(m.timeline,at)
        const rows = ordered(m.timeline,day)
        const window = rows.find(w => w.edition === ref.edition)
        if (!window || (a.legacy && (m.uninterrupted !== true ||
            m.migrationHighest !== m.timeline.highestEdition || window.from !== null ||
            window.until !== null || window.cutover !== null)) ||
            select(rows,day,a.queryDay ?? day).eligible !== ref.edition)
          throw Error('原版已失效。')
        used.add(ref.segment)
      }
      for (const parent of a.parents) {
        const source = answers.get(parent)
        if (!source) throw Error('缺少原轮次。')
        for (const segment of verify(source)) used.add(segment)
      }
      if (!used.size || used.size !== a.dependencies.length || new Set(a.dependencies).size !== used.size ||
          a.dependencies.some(segment => !used.has(segment))) throw Error('依赖不一致。')
      active.delete(a.id)
      checked.set(a.id,used)
      return used
    }

    const used = verify(root)
    if (!reusable || !next || !Array.isArray(next.hits) || next.hits.length !== used.size)
      return '仅原位可读'
    const remaining = new Set(used)
    for (const hit of next.hits) {
      const original = segments.get(hit?.segment)?.s
      if (!original || !remaining.delete(hit.segment) || original.document !== hit.document ||
          original.edition !== hit.edition || original.snapshot !== hit.snapshot) return '仅原位可读'
    }
    return '可用于续问'
  } catch {
    // Fail closed without exposing the rejected source or the reason to the reader.
    return '必须隐藏'
  }
}

if (import.meta.main) {
  const at = Date.parse('2028-02-28T12:00+08:00')
  const binding = {org:'甲',employee:'会务助手',owner:'提问人',chat:'原会话',epoch:'连续授权1'}
  const ref = {document:'会议制度',edition:1,segment:'甲段',snapshot:'原快照'}
  const material = {org:binding.org,employee:binding.employee,document:ref.document,uninterrupted:true,migrationHighest:1,
    segments:[{...ref,retained:true}],timeline:{highestEdition:1,windows:[
      {edition:1,from:null,until:null,cutover:null}]} as Timeline}
  const answer = {binding,conditions:'条件甲',direct:[ref],parents:[],dependencies:[ref.segment],conditionsVerified:true}
  const answers = [{...answer,id:'迁移旧答',legacy:true,queryDay:null},
    {...answer,id:'普通回答',legacy:false,queryDay:'2028-02-29'},
    {...answer,id:'漏记日期的新答',legacy:false,queryDay:null}]
  const plan = previewChange(material.timeline,{kind:'publish',edition:2,from:'2028-02-29',until:''},at)
  const scheduled = {...material,timeline:plan.timeline,uninterrupted:false}
  const cancelled = {...scheduled,timeline:previewChange(plan.timeline,{kind:'cancelSchedule',edition:2},at).timeline}
  console.log('\n本人历史核对（合成证据，2月28日阅读，续问2月29日）')
  for (const [label,m] of [['排期前',material],['排期后',scheduled],['取消后',cancelled]] as const)
    console.log(label,answers.map(a => a.id + ' ' +
      inspectHistory({binding,answers,materials:[m]},a.id,at,{queryDay:'2028-02-29',conditions:'条件甲',hits:[ref]})).join('，'))
}
