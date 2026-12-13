import assert from 'node:assert/strict'
import test from 'node:test'
import { exerciseTimeline, reconcile, type Exercise } from '../identity/reconciliation.ts'

const sample = () => exerciseTimeline().get('00:10')!
function report(x: Exercise) {
  const r = reconcile(x)
  assert.ok('trace' in r)
  assert.match(r.notice,/无放行效力/)
  return r
}

test('跨日仍查原账，越缺口终止，拒绝启用，补洞只推进连续末位', () => {
  const runs = [...exerciseTimeline().values()].map(report)
  assert.deepEqual(runs.slice(0,7).map(({ trace }) => {
    const { rev, account, duty, closed } = trace.terms[0]
    return [trace.continuous,rev,account,duty,closed]
  }), [
    [41,11,8,4,false], [41,13,9,5,true], [41,13,9,5,true], [41,13,9,5,true],
    [41,14,9,5,true], [44,14,9,5,true], [44,14,9,5,true]
  ])
  assert.deepEqual(runs[1].trace.missing,[[42,42]])
  assert.match(runs[3].trace.next,/中断/)
  assert.match(runs[4].trace.declined[0],/拒绝/)
  assert.match(runs[7].trace.declined[0],/最终清单已核/)
  assert.equal(runs[6].trace.keys,4)
  assert.equal(runs[6].trace.duplicates,2)
  assert.deepEqual(runs.slice(7).map(r => r.coverage),['2/4','3/4'])
  assert.match(runs[7].rows[2].reasons.join(),/未登记/)
  assert.match(runs[8].rows[3].reasons.join(),/勿删除/)
})

test('开关、版本与限制分开核对，未知或历史终止不能算一致', () => {
  const x = sample()
  x.pages[0].rows[0].state = '在用'
  assert.equal(report(x).coverage,'1/4')
  x.local[0].state = '在用'
  assert.match(report(x).rows[0].reasons.join(),/历史/)
  x.local[1].state = x.pages[0].rows[1].state = '未知'
  x.local[1].rev++
  for (const restriction of ['未知','未执行'] as const) {
    x.local[1].restriction = restriction
    const r = report(x)
    assert.equal(r.numerator,0)
    assert.equal(r.rows[1].reasons.length,3)
  }
})

test('缺页不认定仅本地，重复页、总量、过期或缺摘要均不报分母', () => {
  const x = sample()
  x.pages.shift()
  assert.deepEqual(report(x).missingPages,[[1,1]])
  assert.doesNotMatch(JSON.stringify(report(x).rows),/仅本地/)
  for (const change of [
    (v: Exercise) => v.pages.push(v.pages[0]),
    (v: Exercise) => v.manifest.total++,
    (v: Exercise) => v.localComplete = false,
    (v: Exercise) => v.current = false,
    (v: Exercise) => v.manifest.verified = false
  ]) {
    const v = sample()
    change(v)
    assert.equal(report(v).denominator,null)
    assert.equal(report(v).numerator,0)
  }
})

test('空范围无应核项，缺段不按已收最大值截断', () => {
  const x = sample()
  x.events = x.receipts = x.local = x.pages = x.checkpoint.baseline = []
  x.manifest.total = x.manifest.pages = 0
  x.checkpoint.start = x.high
  assert.equal(report(x).coverage,'无应核项')
  x.high = x.manifest.at = 1_000_000_000
  assert.deepEqual(report(x).trace.missing,[[45,1_000_000_000]])
})

test('未关联两侧各占一位，同人不同任职分开，同一任职冲突不任选', () => {
  const x = sample()
  x.local[0].linked = x.pages[0].rows[0].linked = false
  assert.equal(report(x).coverage,'1/5')
  x.local.push({ ...x.local[1] })
  assert.equal(report(x).coverage,'1/5')
  x.local.at(-1)!.rev++
  assert.equal(report(x).coverage,'0/5')
  x.local.at(-1)!.term++
  assert.equal(report(x).coverage,'1/6')
})

test('错组织、换源、换代、截止不符和撤权只返回停止原因', () => {
  for (const change of [
    (x: Exercise) => x.local[0].org++,
    (x: Exercise) => x.pages[0].rows[0].org++,
    (x: Exercise) => x.receipts[0].source++,
    (x: Exercise) => x.checkpoint.epoch++,
    (x: Exercise) => x.pages[1].at--,
    (x: Exercise) => x.readable = false
  ]) {
    const x = sample()
    change(x)
    assert.deepEqual(Object.keys(reconcile(x)),['notice','reason'])
  }
})

test('同键异文、同位异事、同修订异义、回执冲突都停止推进，输入顺序不影响结论', () => {
  for (const change of [
    (x: Exercise) => x.events.push({ ...x.events[0], rev: 20 }),
    (x: Exercise) => x.events.push({ ...x.events[0], key: 9 }),
    (x: Exercise) => x.events.push({ ...x.events[0], key: 9, seq: 42, kind: '终止' }),
    (x: Exercise) => x.receipts.push({ ...x.receipts[0], result: '未知' }),
    (x: Exercise) => x.receipts.shift(),
    (x: Exercise) => x.receipts[0].result = '仅登记'
  ]) {
    const x = sample()
    change(x)
    const r = report(x)
    assert.equal(r.trace.continuous,40)
    assert.ok(r.trace.issues.length)
    assert.equal(r.numerator,0)
    x.events.reverse()
    x.receipts.reverse()
    assert.deepEqual(report(x),r)
  }
})

test('重复复算不写输入，重排清单、事件与回执结果相同', () => {
  const x = sample()
  const original = structuredClone(x)
  const r = report(x)
  assert.deepEqual(report(x),r)
  assert.deepEqual(x,original)
  x.events.reverse()
  x.receipts.reverse()
  x.pages.reverse().forEach(p => p.rows.reverse())
  x.local.reverse()
  assert.deepEqual(report(x),r)
})

for (const field of ['account','duty'] as const) {
  for (const remaining of [0,1]) {
    test(`${field} 第${remaining+1}次增长越界时停止整份报告`, () => {
      const x = exerciseTimeline().get('00:20')!
      x.checkpoint.baseline[0][field] = Number.MAX_SAFE_INTEGER - remaining
      const r = reconcile(x)
      assert.deepEqual(Object.keys(r), ['notice','reason'])
      assert.ok('reason' in r)
      assert.match(r.reason, /安全整数/)
    })
  }

  test(`${field} 两次增长恰到上限或已终止无增长时仍可复算`, () => {
    for (const closed of [false,true]) {
      const x = exerciseTimeline().get('00:20')!
      const base = x.checkpoint.baseline[0]
      base.closed = closed
      base[field] = Number.MAX_SAFE_INTEGER - (closed ? 0 : 2)
      const r = report(x)
      assert.equal(r.trace.terms[0][field], Number.MAX_SAFE_INTEGER)
      assert.equal(r.coverage, '3/4')
    }
  })
}
