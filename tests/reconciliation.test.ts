import assert from 'node:assert/strict'
import test from 'node:test'
import { example, reconcile, type Step } from '../gateway/reconciliation.ts'

const scope = { organization: '甲', period: '2026-12', currency: 'CNY' }
const a = { ...scope, kind: 'reserve', call: 'A', input: '对话', model: 'X', amount: 40 } as const
const bill = { ...scope, kind: 'charge', call: 'A', amount: 30, event: '1', line: 'A1', complete: true } as const
const refund = { ...scope, kind: 'refund', call: 'A', original: 'A1', amount: 5, event: '3', line: 'R1', complete: true } as const
const next = { ...a, call: '另一笔', amount: 1 } as const
const last = (...steps: Step[]) => reconcile(steps).at(-1)!

test('F2A 十四行独立期望，未知包含在占用中，组织和模型分别核算', () => {
  const steps = example()
  const rows = reconcile(steps)
  assert.deepEqual(rows, reconcile(steps))
  assert.deepEqual(rows.map(r => [r.held, r.unknown, r.gross, r.refunded, r.available, r.X.available, r.Y.available]), [
    [40,0,0,0,60,30,60], [0,0,30,0,70,40,60], [40,0,30,0,30,40,20], [40,40,30,0,30,40,20],
    [70,40,30,0,0,10,20], [70,40,30,0,0,10,20], [40,40,30,0,30,40,20], [60,40,30,0,10,40,0],
    [60,60,30,0,10,40,0], [60,60,30,0,10,40,0], [20,20,50,0,30,40,20], [20,20,50,0,30,40,20],
    [20,20,50,5,35,45,20], [20,20,50,5,35,45,20]
  ])
  assert.ok(rows.every(r => !r.disputes.length))
  assert.match(rows[9].reason, /不重发/)
  assert.equal(rows[13].Y.unknown, 20)
})

test('最后额度两种先后顺序只接纳一笔，拒绝后不排队', () => {
  const steps = example()
  const prefix = steps.slice(0, 4)
  const [, , , , c, d, cancel] = steps
  for (const [first, second, expected] of [[c,d,0], [d,c,10]] as const) {
    const row = last(...prefix, first, second)
    assert.equal(row.available, expected)
    assert.match(row.reason, /组织额度不足/)
  }
  const row = last(...prefix, c, d, cancel, d)
  assert.equal(row.available, 30)
  assert.match(row.reason, /拒绝/)
})

test('同键核对输入、模型和上界，取消与结算后不能复用原预留', () => {
  for (const change of [{ input: '新' }, { model: 'Y' }, { amount: 1 }] as const) {
    const row = last(a, { ...a, ...change })
    assert.match(row.reason, /拒绝/)
    assert.equal(row.held, 40)
  }
  const cancel = { ...scope, call: 'A', kind: 'unsent' } as const
  assert.equal(last(a, cancel, cancel, a).available, 100)
  assert.equal(last(a, bill, a).available, 70)
  assert.ok(last(a, cancel, bill).disputes.length)
})

test('模型、单笔及缺上界都在预留前拒绝', () => {
  assert.match(last(a, { ...a, call: 'B' }).reason, /模型额度不足/)
  assert.match(last({ ...a, amount: 41 }).reason, /单笔/)
  assert.match(last({ ...a, amount: 0 }).reason, /上界/)
})

test('可能已发不能靠取消释放，D2 迟到完整零账单才释放', () => {
  const cancel = { ...scope, call: 'D2', kind: 'unsent' } as const
  const zero = { ...bill, call: 'D2', event: '4', line: 'D21', amount: 0 }
  assert.equal(last(...example(), cancel).held, 20)
  assert.equal(last(...example(), { ...zero, complete: false }).held, 20)
  const row = last(...example(), cancel, zero)
  assert.deepEqual([row.available, row.unknown, row.gross, row.refunded], [55,0,50,5])
})

test('重复事件与换号重送同一行均去重，新事件号也绑定原内容', () => {
  const rows = reconcile([a, bill, bill, { ...bill, event: '别名' }, refund, refund, { ...refund, event: '另一个' }])
  for (const i of [2,3,5,6]) assert.match(rows[i].reason, /重复/)
  assert.equal(rows[6].available, 75)
  assert.ok(last(a, bill, { ...bill, event: '别名' }, { ...refund, event: '别名' }).disputes.length)
})

test('先到退款只在原扣款确认后计入，重复与累计超退均不增加可用', () => {
  const excess = { ...refund, event: '4', line: 'R2', amount: 26 }
  const pending = last(a, refund, refund)
  assert.deepEqual([pending.unknown, pending.refunded, pending.available], [40,0,60])
  for (const sequence of [[bill, refund, excess], [refund, refund, excess, bill]]) {
    const row = last(a, ...sequence, next)
    assert.equal(row.available, 75)
    assert.match(row.disputes.join(), /超退/)
    assert.match(row.reason, /拒绝/)
  }
  assert.equal(last(a, refund, bill, refund).available, 75)
})

test('争议保留已核实账目并冻结新增支出，缺证不能通过取消清零', () => {
  for (const conflict of [
    { ...bill, line: '其他' }, { ...bill, amount: 29, event: '其他' },
    { ...bill, event: '其他', line: '第二笔' }, { ...refund, original: '其他' },
    { ...refund, call: '孤单' }
  ]) {
    const row = last(a, bill, conflict, next)
    assert.equal(row.available, 70)
    assert.ok(row.disputes.length)
    assert.match(row.reason, /争议/)
  }
  assert.ok(last(a, { ...refund, original: '其他' }, bill).disputes.length)
  const row = last(a, { ...bill, complete: false }, { ...scope, kind: 'unsent', call: 'A' }, next)
  assert.deepEqual([row.held, row.unknown, row.gross], [40,40,0])
  assert.match(row.disputes.join(), /停止新增支出/)
  assert.equal(last(a, { ...bill, complete: false }, bill).held, 40)
})

test('可信实扣超上界照录，负余额不截断，仍有余额也冻结', () => {
  for (const amount of [41, 110]) {
    const row = last(a, { ...bill, amount }, next)
    assert.deepEqual([row.gross, row.available, row.X.available], [amount,100-amount,70-amount])
    assert.match(row.disputes.join(), /超过预留/)
    assert.match(row.reason, /拒绝/)
  }
})

test('拒绝小数、负数、非有限数、不安全整数及合计溢出', () => {
  for (const amount of [0.1, -1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    for (const step of [a, bill, refund]) assert.throws(() => reconcile([a, { ...step, amount }]), RangeError)
  }
  assert.throws(() => reconcile([a, next, { ...bill, amount: Number.MAX_SAFE_INTEGER },
    { ...bill, call: next.call, amount: 1, event: '新', line: '新' }]), RangeError)
})

test('同调用号跨组织、跨期或异币种均停止整次预演', () => {
  for (const change of [{ organization: '乙' }, { period: '2027-01' }, { currency: 'USD' }]) {
    for (const step of [a, bill, refund]) assert.throws(() => reconcile([a, { ...step, ...change }]), /停止预演/)
  }
})

const late = { ...refund, event: '后续', line: 'R3' }
const over = { ...refund, event: '超退', line: 'R2', amount: 31 }
const wrong = { ...refund, event: '错单', line: 'R4', original: '另一原单' }
for (const [name, charge, refunds, accepted, first] of [
  ['超退后仍有小额退款', bill, [over, late], 0, /超退/],
  ['已有核实前缀，超退后又错单', bill, [refund, over, wrong, late], 5, /超退/],
  ['错单后又超退', bill, [wrong, over, late], 0, /原单不符/],
  ['超上界先冻结', { ...bill, amount: 41 }, [wrong, late], 0, /超过预留/]
] as const) {
  test('扣款先到和后到均在首次争议停止配对 · ' + name, () => {
    for (const steps of [[...refunds, charge], [charge, ...refunds]]) {
      const row = last(a, ...steps)
      assert.deepEqual([row.gross, row.refunded, row.available], [charge.amount, accepted, 100 - charge.amount + accepted])
      assert.equal(row.disputes.length, 1)
      assert.match(row.disputes[0], first)
    }
  })
}

const b = { ...a, call: 'B', model: 'Y' } as const
for (const unresolved of [{ ...bill, call: '孤单' }, { ...bill, call: 'B', complete: false }]) {
  test('未决凭证不能换调用重归属 · ' + unresolved.call, () => {
    for (const replay of [bill, { ...bill, line: '新行' }, { ...bill, event: '新号' }]) {
      const row = last(a, b, next, unresolved, replay, { ...bill, call: next.call, event: '独立', line: '独立', amount: 1 })
      assert.deepEqual([row.held, row.gross, row.available, row.X.unknown], [80,1,19,40])
      assert.ok(row.disputes.some(d => d.startsWith('A ')))
    }
  })
}

test('仅剩一个有效标识、冻结后收到新凭证或冲突携带新行时，仍保留归属', () => {
  for (const steps of [
    [{ ...bill, call: 'B', line: '' }],
    [{ ...bill, call: 'B', event: '' }],
    [{ ...bill, call: 'B', event: '旧', line: '旧', complete: false }, { ...bill, call: 'B' }],
    [{ ...bill, call: '孤单', event: '其他', line: '旧' }, { ...bill, call: 'B', event: '其他' }]
  ]) {
    const row = last(a, b, ...steps, bill)
    assert.deepEqual([row.held, row.gross], [80,0])
  }
})
