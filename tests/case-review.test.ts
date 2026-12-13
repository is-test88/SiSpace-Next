import assert from 'node:assert/strict'
import test from 'node:test'
import { blueBox, changePermit, compare, preview, rehearsal, select, simulate } from '../workflows/case-review.ts'

const first = blueBox()
const once = select(first, 'I7', '一次十二')
const split = { ...first, receipt: 'R2' } as const
const twice = select(split, 'E7', '两批均分')

test('展开不入稿，案例条件和拟议文字分别核对', () => {
  assert.deepEqual(compare(first).rows.map(row => row.result), ['相符', '不适用，本次批次不同'])
  assert.equal(preview(first).draft, null)
  assert.equal(select(first, 'E7', '一次十二'), null)
  assert.equal(select(first, 'I7', '两批均分'), null)
  assert.equal(select(first, 'I7', '一次十五'), null)
  assert.equal(preview(split, once).draft, null)
})

test('主稿和附件用同一表头，按条只列本次依据和选用来源', () => {
  for (const [input, choice, text, receipt, citation, excluded] of [
    [first, once, '一次交接 12 枚', 'R1', '内部 · 蓝盒组 I7 v1 第 2 段', 'E7'],
    [split, twice, '两批交接，每批 6 枚', 'R2', '外部 · 纸星社 E7 v2 第 4 段', 'I7'],
  ] as const) {
    const { draft, selected } = preview(input, choice)
    assert.ok(draft)
    assert.equal(selected, 1)
    const header = '流程 v1 · 蓝盒演练 · 甲盒与乙盒 · 拟于 2031-04-08 交接 · 获准模板 T1'
    assert.equal(draft.main, header + '\n第 1 条　' + text)
    for (const field of [header, '第 1 条依据', 'M1 第 2 行', receipt + ' 第 1 行', 'S1 第 3 条', citation, '本次已确认'])
      assert.ok(draft.attachment.includes(field), field)
    assert.ok(!draft.attachment.includes(excluded))
    assert.doesNotMatch(JSON.stringify(draft), /同日一次交付|分两批均分交付|补问|请经办人/)
  }
})

test('缺交接单仍能算数量，不能照搬案例、跳过必答或沿用旧选择', () => {
  const missing = { ...first, receipt: null }
  const result = compare(missing)
  assert.equal(result.facts?.total, 12)
  assert.equal(result.facts?.batches, null)
  assert.deepEqual(result.questions, ['请经办人提供确认一次或分批的交接单'])
  assert.equal(select(missing, 'E7', '两批均分'), null)
  for (const input of [missing, { ...first, list: null }, { ...first, resolved: false }]) {
    assert.equal(select(input, 'I7', '一次十二'), null)
    assert.equal(preview(input, once).draft, null)
    assert.equal(simulate(input, once, '提交'), 0)
  }
  assert.equal(compare({ ...missing, list: null }).questions.length, 2)
})

test('M2 必须重新选用 15 枚条款，原稿不变', () => {
  const old = preview(first, once).draft
  const next = { ...first, list: 'M2' } as const
  assert.equal(preview(next, once).selected, 0)
  assert.equal(select(next, 'I7', '一次十二'), null)
  const draft = preview(next, select(next, 'I7', '一次十五')).draft
  assert.ok(draft && old)
  assert.match(draft.attachment, /M2 第 2 行 · 5 × 3 = 15 枚/)
  assert.doesNotMatch(JSON.stringify(draft), /12 枚/)
  assert.match(old.main, /一次交接 12 枚/)
})

test('逐项换版、撤回与重授，已选失效，未选变化不影响稿件', () => {
  for (const [input, choice, used, other, proposal] of [
    [first, once, 'I7', 'E7', '一次十二'], [split, twice, 'E7', 'I7', '两批均分'],
  ] as const) {
    for (const key of ['清单', '交接单', '制度', '模板', '流程', used] as const) {
      const revised = structuredClone(input)
      revised.records[key].version++
      assert.equal(preview(revised, choice).draft, null, key)
      const removed = changePermit(input, key, '撤回')
      const restored = changePermit(removed, key, '允许')
      assert.equal(simulate(removed, choice, '通过后下载'), 0)
      assert.equal(preview(restored, choice).draft, null)
      assert.equal(simulate(restored, choice, '提交'), 0)
      assert.ok(preview(restored, select(restored, used, proposal)).draft)
    }
    const unrelated = structuredClone(input)
    unrelated.records[other].version++
    assert.deepEqual(preview(unrelated, choice), preview(input, choice))
    assert.deepEqual(preview(changePermit(input, other, '撤回'), choice), preview(input, choice))
  }
})

test('无明确许可或未核实的材料停止使用，受限案例隐藏', () => {
  for (const key of ['清单', '交接单', '制度', '流程', '模板', 'I7'] as const) {
    for (const patch of [{ use: '未知' }, { use: '过期' }, { checked: false }, { grant: 0 }] as const) {
      const input = blueBox()
      Object.assign(input.records[key], patch)
      assert.equal(select(input, 'I7', '一次十二'), null)
      assert.equal(preview(input, once).draft, null)
      assert.doesNotMatch(JSON.stringify(compare(input)), /I7|同日一次交付/)
    }
  }
})

test('本人预览、复核人查阅、本人下载分别核算', () => {
  assert.equal(simulate(first, once, '提交'), 1)
  assert.equal(simulate(first, once, '通过后下载'), 1)
  const input = blueBox()
  input.records.I7.reviewer = '未知'
  assert.ok(preview(input, once).draft)
  assert.equal(simulate(input, once, '提交'), 0)
  input.records.I7.download = '撤回'
  assert.equal(simulate(input, once, '通过后下载'), 0)
  assert.equal(simulate(changePermit(first, 'I7', '撤回'), once, '通过后下载'), 0)
})

test('中文演练可复算，明确存量副本和模拟边界', () => {
  const report = rehearsal()
  assert.equal(report, rehearsal())
  for (const value of ['固定虚构预演', '候选 2、选入 1、待补 0', '12 ÷ 2 = 6 枚', '批次未知',
    '待补 1', '模拟提交 0 份', '新增下载 0 份', '此前已保存的 1 份仍在终端', '重授后复查旧选择'])
    assert.ok(report.includes(value), value)
})

const conflict = 'M2 的 15 枚无法按 R2 要求整枚均分为两批，请经办人核对清单数量或交接单的批次安排'

for (const [list, receipt, pending, expected] of [
  ['M1', 'R1', 0, '一次交接 12 枚'],
  ['M1', 'R2', 0, '两批交接，每批 6 枚'],
  ['M1', null, 1, null],
  ['M2', 'R1', 0, '一次交接 15 枚'],
  ['M2', 'R2', 1, null],
  ['M2', null, 1, null],
  [null, 'R1', 1, null],
  [null, 'R2', 1, null],
  [null, null, 2, null],
] as const) {
  test(`逐项核对 ${list ?? '缺清单'} 和 ${receipt ?? '缺交接单'}`, () => {
    const input = { ...first, list, receipt }
    const { rows, questions } = compare(input)
    assert.equal(questions.length, pending)
    const choices = [select(input, 'I7', '一次十二'), select(input, 'I7', '一次十五'),
      select(input, 'E7', '两批均分')].filter(choice => choice !== null)
    if (expected) {
      assert.equal(choices.length, 1)
      assert.ok(preview(input, choices[0]).draft?.main.endsWith(expected))
    } else {
      assert.ok(rows.every(row => row.result !== '相符'))
      assert.deepEqual(choices, [])
      assert.equal(preview(input, twice).draft, null)
    }
  })
}

test('M2 和 R2 在选择前提示整枚均分矛盾，不能沿用旧选择或推测分配', () => {
  const input = { ...split, list: 'M2' } as const
  const { rows, questions } = compare(input)
  assert.equal(rows.find(row => row.id === 'E7')?.result, '待补问')
  assert.deepEqual(questions, [conflict])
  assert.deepEqual(preview(input), { selected: 0, reason: conflict, draft: null })
  assert.equal(simulate(input, twice, '提交'), 0)
  assert.equal(simulate(input, twice, '通过后下载'), 0)
  const scene = rehearsal().split('\n\n').find(section => section.includes(conflict))
  assert.ok(scene)
  assert.match(scene, /E7 .*→ 待补问/)
  assert.match(scene, /选入 0、待补 1/)
  assert.doesNotMatch(scene, /讨论稿|附件清单|7\.5 枚|[78] 枚/)
})
