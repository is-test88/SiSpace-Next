import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { reconcile, syntheticReceipt, type Ride, type Window } from '../business/rides.ts'

const w: Window = { tenant:'A', source:'demo', account:'X', ledger:'L', grant:'G1', scan:'S1',
  snapshot:'D1', from:'2026-12-01T00:00:00+08:00', until:'2026-12-02T00:00:00+08:00',
  field:'用车时间', zone:'Asia/Shanghai', filter:'全部', order:'单号升序', countBy:'唯一原单' }
const a: Ride = { id:'a', at:w.from, period:'2026-12', version:1, cents:100 }
const b = {...a,id:'b',cents:200}, c = {...a,id:'c',cents:300}, d = {...a,id:'d',cents:400}
const receipt = (cursor:string,next:string|null,rows:Ride[],window=w) =>
  syntheticReceipt({window,cursor,next,rows})
const one = receipt('start','2',[a,b]), two = receipt('2','3',[b,c]), three = receipt('3',null,[d])
const all = [one,two,three]
const source = {window:w,count:4,cents:1000,items:[a,b,c,d]}

test('D3A 中断只认已提交页，续读、重放与从头复算一致', () => {
  const partial = reconcile(w,[one],source)
  assert.deepEqual([partial.complete, partial.raw, partial.next, partial.cents],[false,2,'2',300n])
  const replay = reconcile(w,[one,two,two,three,one],source)
  assert.deepEqual(replay,{...reconcile(w,all,source),replays:2})
  assert.deepEqual([replay.complete,replay.pages,replay.raw,replay.duplicates,replay.unique,replay.cents],
    [true,3,5,1,4,1000n])
})

test('授权、账号、组织、目的、快照、扫描和窗口必须与页及来源同时一致', () => {
  for (const change of [{grant:'G2'},{account:'Y'},{tenant:'B'},{ledger:'M'},{source:'other'},
    {snapshot:'D2'},{scan:'S2'},{until:'2026-12-03T00:00:00+08:00'}]) {
    const changed = {...w,...change}
    const blocked = reconcile(w,[one,receipt('2',null,[c,d],changed)],source)
    assert.equal(blocked.next,'2')
    assert.match(blocked.reason,/绑定/)
    assert.equal(reconcile(changed,all,source).raw,0)
    assert.equal(reconcile(w,all,{...source,window:changed}).complete,false)
  }
  for (const invalid of [{grant:''},{account:''},{snapshot:''},{until:w.from},{from:w.until},
    {from:'2026-02-30T00:00:00+08:00'}]) assert.match(reconcile({...w,...invalid},[]).reason,/窗口/)
})

test('同游标异内容或异后继、摘要破坏、循环、断链和末页后追加均停止', () => {
  for (const page of [receipt('2','3',[{...b,cents:201},c]),receipt('2',null,[b,c])]) {
    const blocked = reconcile(w,[one,two,page,three],source)
    assert.match(blocked.reason,/同游标异页/)
    assert.equal(blocked.next,'3')
  }
  const damaged = structuredClone(two)
  damaged.page.rows[1].cents++
  assert.match(reconcile(w,[one,damaged]).reason,/摘要/)
  for (const bad of [three,receipt('2','2',[c]),receipt('2','start',[c]),receipt('2','',[c])]) {
    const blocked = reconcile(w,[one,bad])
    assert.deepEqual([blocked.next,blocked.pages,blocked.raw],['2',1,2])
  }
  assert.match(reconcile(w,[...all,receipt('4',null,[])],source).reason,/断链/)
})

test('含左不含右，错行整页拒绝，单号和归期不能猜测', () => {
  for (const bad of [{at:w.until},{at:'2026-11-30T23:59:59+08:00'},{at:'2026-12-01T16:00:00Z'},
    {id:''},{id:' d'},{period:''},{period:'2026-13'},{version:0},{version:1.1},
    {cents:-1},{cents:0.01},{cents:Number.NaN},{cents:Number.MAX_SAFE_INTEGER+1}]) {
    const r = reconcile(w,[one,receipt('2',null,[c,{...d,...bad}])],source)
    assert.deepEqual([r.complete,r.next,r.raw,r.unique,r.cents],[false,'2',2,2,300n])
  }
  assert.match(reconcile(w,[receipt('start',null,[b,a])]).reason,/乱序/)
})

test('D3A 更正保留前序和独立归期，合计按最后有效版本只计一次', () => {
  const revised = {...b,version:2,cents:160}
  const pages = [one,receipt('2',null,[revised,revised,c,d])]
  const report = reconcile(w,pages,{...source,cents:960,items:[a,revised,c,d]})
  assert.deepEqual(report.corrections,[{id:'b',period:'2026-12',before:200,after:160,delta:-40n}])
  assert.deepEqual([report.complete,report.cents,report.unique,report.duplicates],[true,960n,4,1])
  const old = reconcile(w,pages,source)
  assert.deepEqual(old.comparison?.changed,['b'])
  assert.equal(old.comparison?.delta,-40n)
  assert.equal(old.complete,false)
  for (const rows of [[{...revised,period:'2026-11'}],[{...revised,at:'2026-12-01T01:00:00+08:00'}],
    [{...b,cents:201}],[revised,b],[{...revised,version:3}],[{...c,version:2}]]) {
    const blocked = reconcile(w,[one,receipt('2',null,rows)])
    assert.equal(blocked.next,'2')
    assert.deepEqual(blocked.corrections,[])
  }
})

test('总数只给净差，缺少来源、重复清单、总额或总数不符均不完成', () => {
  for (const count of [4,5]) {
    const r = reconcile(w,all,{window:w,count})
    assert.equal(r.comparison?.net,4-count)
    assert.equal(r.comparison?.missing,undefined)
    assert.equal(r.complete,false)
  }
  for (const evidence of [undefined,{...source,count:5},{...source,cents:999},
    {...source,cents:undefined},{...source,items:[a,a,c,d]},{...source,count:NaN}])
    assert.equal(reconcile(w,all,evidence).complete,false)
})

test('同数同额逐单核对，保留前导零和超出安全整数的累计金额', () => {
  const first = {...a,id:'001'}, second = {...a,id:'1'}
  const pages = [receipt('start',null,[first,second])]
  const evidence = {window:w,count:2,cents:200,items:[first,second]}
  assert.equal(reconcile(w,pages,evidence).complete,true)
  const r = reconcile(w,pages,{...evidence,items:[second,{...a,id:'01'}]})
  assert.deepEqual([r.complete,r.comparison?.missing,r.comparison?.extra,r.comparison?.delta],
    [false,['01'],['001'],0n])
  const max = Number.MAX_SAFE_INTEGER
  assert.equal(reconcile(w,[receipt('start',null,[{...a,cents:max},{...b,cents:2}])]).cents,BigInt(max)+2n)
})

test('命令只演示合成数据，拒绝额外参数', () => {
  const run = (...args:string[]) => spawnSync(process.execPath,['business/rides.ts',...args],{encoding:'utf8'})
  const demo = run()
  assert.equal(demo.status,0)
  for (const text of ['下一页 2','4 单 · 1000 分','缺单 e · 多单 d','差额 -40 分','4 单 · 960 分'])
    assert.ok(demo.stdout.includes(text))
  assert.doesNotMatch(demo.stdout,/已办理/)
  const refused = run('--file','example.csv')
  assert.equal(refused.status,2)
  assert.equal(refused.stdout,'')
})
