import assert from 'node:assert/strict'
import test from 'node:test'
import { inspectHistory, inspectTimeline, previewChange, type Timeline } from '../knowledge/validity.ts'

const midnight = Date.parse('2028-02-28T16:00:00Z')
const at = midnight - 1
const base = (until: string | null = null): Timeline => ({
  highestEdition:1,windows:[{edition:1,from:'2028-01-01',until,cutover:null}]
})
const publish = {kind:'publish',edition:2,from:'2028-02-29',until:'2028-03-01'} as const
const cancel = {kind:'cancelSchedule',edition:2} as const
const plan = previewChange(base(),publish,at)
const query = (day: string) => '【日期：' + day + '】制度'

test('闰日矩阵仅核文档，事实仍需另验。到期后不回落', () => {
  const dates = ['2028-02-28','2028-02-29','2028-03-01','2028-03-02']
  const matrix = dates.map(d => dates.map(q =>
    inspectTimeline(plan.timeline,Date.parse(d+'T00:00+08:00'),query(q)).eligible))
  assert.deepEqual(matrix,[[1,null,null,null],[null,2,2,null],[null,2,2,null],[null,null,null,null]])
  assert.deepEqual(inspectTimeline(plan.timeline,at),{
    day:dates[0],queryDay:dates[0],current:1,scheduled:2,eligible:1
  })
  assert.equal(inspectTimeline(plan.timeline,midnight).eligible,2)
  assert.equal(inspectTimeline(plan.timeline,midnight + 2*86400000 - 1).eligible,2)
})

test('默认查询日随模拟日变化，指定查询日保持不变', () => {
  assert.deepEqual(plan.comparisons.map(c => [c.before.eligible,c.after.eligible]),[[1,1],[1,2]])
  const fixed = previewChange(base(),publish,at,query('2028-02-28'))
  assert.deepEqual(fixed.comparisons.map(c => [c.after.queryDay,c.after.eligible]),
    [['2028-02-28',1],['2028-02-28',null]])
  assert.equal(plan.previous?.until,'2028-02-28')
  assert.equal(plan.timeline.windows[0].until,null)
  assert.equal(plan.gap,null)
})

test('跨年空档含两端。取消不能顺延已到期的原制度', () => {
  const now = Date.parse('2028-12-31T15:59:59Z')
  const gap = previewChange(base('2028-12-30'),{...publish,from:'2029-01-02',until:''},now)
  assert.deepEqual(gap.gap,{from:'2028-12-31',until:'2029-01-01'})
  assert.equal(gap.previous?.until,'2028-12-30')
  const removed = previewChange(gap.timeline,cancel,now+1000)
  assert.equal(removed.extension,null)
  assert.equal(removed.comparisons[1].after.eligible,null)
  const next = previewChange(base(),{...publish,from:'2029-01-01',until:''},now)
  assert.equal(next.previous?.until,'2028-12-31')
  assert.equal(inspectTimeline(next.timeline,now+1000).current,2)
})

test('取消只恢复被截断区间，保留原截止和已用版号', () => {
  for (const until of [null,'2028-02-29','2028-02-28','2028-02-27']) {
    const {timeline} = previewChange(base(until),publish,at)
    const result = previewChange(timeline,cancel,at)
    assert.deepEqual(result.extension,!until || until >= publish.from ? {edition:1,from:publish.from,until} : null)
    assert.deepEqual(result.timeline,{...base(until),highestEdition:2})
    assert.equal(inspectTimeline(result.timeline,at,query('2028-03-01')).eligible,until ? null : 1)
    assert.throws(() => previewChange(result.timeline,publish,at),/新版本号/)
  }
})

test('只有一份未来版。零点、目标不符或已失效均不可取消', () => {
  assert.throws(() => previewChange(plan.timeline,{...publish,edition:3,from:''},at),/先取消/)
  assert.throws(() => previewChange(plan.timeline,{...cancel,edition:1},at),/未生效/)
  for (const now of [midnight,midnight+3*86400000])
    assert.throws(() => previewChange(plan.timeline,cancel,now),/未生效/)
  const first = previewChange({highestEdition:0,windows:[]},publish,at)
  assert.equal(first.comparisons[0].after.current,null)
  assert.deepEqual(previewChange(first.timeline,cancel,at).timeline.windows,[])
})

test('同日生效同日截止，再次立即替换不留下倒置窗口', () => {
  const immediate = previewChange(base(),{...publish,from:'',until:'2028-02-28'},at)
  assert.equal(immediate.comparisons.length,1)
  assert.equal(immediate.comparisons[0].after.eligible,2)
  assert.equal(inspectTimeline(immediate.timeline,midnight).eligible,null)
  const again = previewChange(immediate.timeline,{...publish,edition:3,from:'2028-02-28'},at)
  assert.equal(again.previous?.empty,true)
  assert.deepEqual(again.timeline.windows.map(w => w.edition),[3])
})

test('整份撤回清空排期和现行。重新核准只能新建，后续取消不恢复旧版', () => {
  for (const now of [at,midnight]) {
    const removed = previewChange(plan.timeline,{kind:'withdraw'},now).timeline
    assert.deepEqual(removed,{highestEdition:2,windows:[]})
    for (const edition of [1,2]) assert.throws(() => previewChange(removed,{...publish,edition},now))
    const next = previewChange(removed,{...publish,edition:3,from:'2028-03-01'},now)
    assert.equal(next.comparisons[0].after.eligible,null)
    assert.deepEqual(previewChange(next.timeline,{...cancel,edition:3},now).timeline.windows,[])
  }
  const third = previewChange(plan.timeline,{...publish,edition:3,from:'2028-03-01'},midnight)
  assert.deepEqual(previewChange(third.timeline,{...cancel,edition:3},midnight).timeline.windows.map(w => w.edition),[2])
})

test('拒绝回填、无效日期、错位和重复条件', () => {
  for (const from of ['2028-02-27','2029-02-29','2028-03-02','2028-2-29'])
    assert.throws(() => previewChange(base(),{...publish,from},at))
  assert.throws(() => previewChange(base(),{...publish,until:'2028-02-30'},at))
  for (const q of [query('2027-02-29'),'制度'+query(publish.from),'【日期：2028-02-29】'+query(publish.from)])
    assert.throws(() => inspectTimeline(base(),at,q))
  assert.throws(() => inspectTimeline(base(),NaN))
})

test('拒绝缺失或错误截断、同日起始、重复版号和非法窗口', () => {
  const [a,b] = plan.timeline.windows
  for (const patch of [{cutover:null},{cutover:'2028-03-01'},{from:b.from},{edition:2},
    {from:'2027-02-29'},{until:'2027-12-31'},{from:'2028-02-28',until:'2028-02-30'}])
    assert.throws(() => inspectTimeline({highestEdition:2,windows:[{...a,...patch},b]},at))
  assert.throws(() => inspectTimeline(plan.timeline,Date.parse('2027-12-30')))
})

test('倒序冻结输入可核对，旧无界窗口不推断授权', () => {
  const [a,b] = plan.timeline.windows
  const t = Object.freeze({highestEdition:2,windows:Object.freeze([Object.freeze(b),Object.freeze({...a,from:null})])})
  const snapshot = structuredClone(t)
  assert.equal(inspectTimeline(t,at,query('2000-01-01')).eligible,1)
  assert.equal(previewChange(t,Object.freeze(cancel),at).timeline.windows[0].cutover,null)
  previewChange(t,{kind:'withdraw'},at)
  assert.deepEqual(t,snapshot)
})

test('取消展示恢复后的实际末日，撤回不沿用原排期末日', () => {
  const t = previewChange(base('2028-03-01'),publish,at).timeline
  assert.equal(previewChange(t,cancel,at).previous?.until,'2028-03-01')
  assert.equal(previewChange(t,{kind:'withdraw'},at).previous?.until,'2028-02-27')
})

const binding = {org:'甲',employee:'会务',owner:'本人',chat:'原会话',epoch:'连续代次1'}
const ref = {document:'会议制度',edition:1,segment:'a1',snapshot:'核准1'}
const material = {org:'甲',employee:'会务',document:ref.document,timeline:base(),
  uninterrupted:false,segments:[{...ref,retained:true}]}
const answer = {id:'答',binding,conditionsVerified:true,conditions:'条件甲',legacy:false,queryDay:'2028-02-28' as string|null,
  direct:[ref],parents:[] as string[],dependencies:['a1']}
const history = {binding,answers:[answer],materials:[material]}
const follow = (queryDay:string, hits = [ref]) => ({queryDay,conditions:'条件甲',hits})
const check = (answers = [answer], materials = [material], now = at, next = '2028-02-28') =>
  inspectHistory({...history,answers,materials},'答',now,follow(next,materials.flatMap(m => m.segments)))
const legacy = {...answer,legacy:true,queryDay:null}
const migrated = {...material,uninterrupted:true,migrationHighest:1,timeline:{highestEdition:1,
  windows:[{edition:1,from:null,until:null,cutover:null}]} as Timeline}

test('同段逐答核迁移，取消排期只恢复有可信日期的新答', () => {
  const scheduled = {...migrated,uninterrupted:false,timeline:previewChange(migrated.timeline,publish,at).timeline}
  const restored = {...scheduled,timeline:previewChange(scheduled.timeline,cancel,at).timeline}
  for (const [m,old,fresh] of [[migrated,'仅原位可读','可用于续问'],
    [scheduled,'必须隐藏','必须隐藏'],[restored,'必须隐藏','可用于续问']] as const) {
    const rows = [legacy,{...answer,id:'漏写',queryDay:null},{...answer,id:'新',queryDay:'2028-03-01'}]
    assert.deepEqual(rows.map(r => inspectHistory({...history,answers:rows,materials:[m]},r.id,at,follow('2028-03-01'))),
      [old,'必须隐藏',fresh])
    assert.equal(check([{...legacy,queryDay:answer.queryDay}],[m]),'必须隐藏')
  }
  assert.equal(check([legacy],[{...material,uninterrupted:true}]),'必须隐藏')
  assert.equal(check([legacy],[{...migrated,uninterrupted:false}]),'必须隐藏')
})

test('跨日独立日期集合对照，三轮不同 Q，续问超界仅原位读', () => {
  const days = ['2028-02-27','2028-02-28','2028-02-29','2028-03-01']
  const valid = new Set(days.slice(1,3))
  const m = {...material,timeline:{highestEdition:1,windows:[
    {edition:1,from:days[1],until:days[2],cutover:null}]}}
  for (const d of days) for (const first of days) for (const middle of days)
    for (const last of days) for (const next of days) {
      const rows = [{...answer,id:'一',queryDay:first},{...answer,id:'二',parents:['一'],queryDay:middle},
        {...answer,parents:['二'],queryDay:last}]
      const expected = ![d,first,middle,last].every(day => valid.has(day)) ? '必须隐藏'
        : [first,middle,last].every(q => q === next) ? '可用于续问' : '仅原位可读'
      assert.equal(check(rows,[m],Date.parse(d+'T00:00+08:00'),next),expected)
    }
  assert.equal(check([answer],[{...material,timeline:plan.timeline}],at),'可用于续问')
  assert.equal(check([answer],[{...material,timeline:plan.timeline}],midnight),'必须隐藏')
})

test('间接桥段断链、循环、混用、撤权再授、撤回及快照不符均隐藏', () => {
  const bridge = {...ref,document:'桥',segment:'b1'}
  const b = {...material,document:'桥',segments:[{...bridge,retained:true}]}
  const parent = {...answer,id:'桥答',direct:[bridge],dependencies:['b1']}
  const root = {...answer,parents:['桥答'],dependencies:['a1','b1']}
  const run = (p = parent,r = root,m = b) => check([p,r],[material,m])
  assert.equal(run(),'可用于续问')
  assert.equal(check([root],[material,b]),'必须隐藏')
  assert.equal(run(parent,{...root,dependencies:['a1']}),'必须隐藏')
  assert.equal(run({...parent,parents:['答'],dependencies:root.dependencies}),'必须隐藏')
  for (const field of Object.keys(binding))
    assert.equal(run({...parent,binding:{...binding,[field]:'其他'}}),'必须隐藏')
  for (const change of [{retained:false},{edition:2},{snapshot:'重审'},{segment:'复制'}])
    assert.equal(run(parent,root,{...b,segments:[{...b.segments[0],...change}]}),'必须隐藏')
  assert.equal(run(parent,root,{...b,timeline:previewChange(base(),{kind:'withdraw'},at).timeline}),'必须隐藏')
  assert.equal(run({...parent,conditionsVerified:false}),'必须隐藏')
  assert.equal(check([{...legacy,id:'旧'},{...answer,parents:['旧']}],[migrated]),'必须隐藏')
})

test('同日、同条件、重新命中相同证据缺一不可，原位阅读不受续问失败影响', () => {
  for (const next of [follow('2028-02-29'),follow('2028-02-28',[]),
    {...follow('2028-02-28'),conditions:'条件乙'},follow('2028-02-28',[{...ref,snapshot:'另版'}]),
    follow('2028-02-28',[ref,{...ref,segment:'额外'}]),null])
    assert.equal(inspectHistory(history,'答',at,next),'仅原位可读')
  const restored = previewChange(previewChange(migrated.timeline,publish,at).timeline,cancel,at).timeline
  assert.equal(check([legacy],[{...migrated,timeline:restored}]),'必须隐藏')
  assert.equal(check([{...answer,queryDay:'2028-02-30'}]),'必须隐藏')
  assert.equal(check([{...answer,id:'一'},{...answer,id:'二',parents:['一']},
    {...answer,direct:[],parents:['一','二']}]),'可用于续问')
})

test('三份资料逐级依赖，独立枚举每一层的撤回、失权与原日越界', () => {
  const refs = ['一','二','答'].map(id => ({...ref,document:id,segment:id}))
  const docs = refs.map(r => ({...material,document:r.document,segments:[{...r,retained:true}]}))
  const rows = refs.map((r,i) => ({...answer,id:r.segment,direct:[r],
    parents:i ? [refs[i-1].segment] : [],dependencies:refs.slice(0,i+1).map(x => x.segment)}))
  for (let code = 0; code < 64; code++) {
    const state = refs.map((_,i) => (code >> (2*i)) & 3)
    const evidence = docs.map((m,i) => state[i] === 1 ? {...m,segments:[]} : m)
    const chain = rows.map((r,i) => ({...r,
      binding:state[i] === 2 ? {...binding,epoch:'旧代次'} : binding,
      queryDay:state[i] === 3 ? '2027-12-31' : answer.queryDay}))
    assert.equal(check(chain,evidence),code === 0 ? '可用于续问' : '必须隐藏')
  }
  assert.equal(check([{...rows[0],conditions:'条件乙'},...rows.slice(1)],docs),'仅原位可读')
  assert.equal(check(rows,[...docs,docs[0]]),'必须隐藏')
  assert.equal(check([...rows,rows[0]],docs),'必须隐藏')
})
