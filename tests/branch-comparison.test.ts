import assert from 'node:assert/strict'
import test from 'node:test'
import { compareBranch, example, type Comparison } from '../knowledge/branch-comparison.ts'

function refresh(x: Comparison) {
  x.current.upstream = x.source.version
  x.current.published = x.published?.version ?? null
  x.current.revision = x.draft?.version ?? null
  x.preview = structuredClone(x.current)
  return x
}

function checked(x: Comparison) {
  const before = structuredClone(x)
  const result = compareBranch(x)
  assert.deepEqual(x, before)
  assert.equal(result.status, '离线对照')
  return result
}

function stopped(x: Comparison) {
  const result = compareBranch(x)
  assert.equal(result.status, '停止')
  assert.deepEqual(Object.keys(result).sort(), ['next', 'reason', 'status'])
  assert.doesNotMatch(JSON.stringify(result), /报销|天数|限额|D7|D8|乙|丙|机密/)
}

function withDraft() {
  const x = example('乙')
  x.draft = { ...structuredClone(x.published!), kind: 'draft', adopted: 2, baseline: structuredClone(x.source) }
  x.draft.paragraphs[0].text = '7'
  return refresh(x)
}

test('K7A 七步，按员工编号复算，草稿与现行各用自己的采纳版', () => {
  const a = example('乙'), b = example('丙')
  for (const x of [a, b]) {
    const initial = structuredClone(x)
    initial.source = structuredClone(x.published!.baseline!)
    initial.draft = { ...initial.published!, kind: 'draft', paragraphs: structuredClone(initial.source.paragraphs) }
    delete initial.published
    const first = checked(refresh(initial))
    assert.equal(first.published, undefined)
    assert.equal(first.draft?.local.changed, false)
    assert.deepEqual(checked(initial), first)
    const second = checked(refresh({ ...structuredClone(x), source: initial.source }))
    assert.equal(second.published?.upstreamChanged, false)
    assert.equal(second.next, '保留本地')
  }
  const results = (xs: Comparison[]) => Object.fromEntries(xs.map(x => [x.current.target.employee, checked(x)]))
  const third = results([a, b])
  assert.deepEqual(third, results([b, a]))
  for (const r of Object.values(third)) assert.deepEqual(r.published?.upstream.edited, ['天数'])
  assert.deepEqual(third.乙.published?.local.edited, ['限额'])
  assert.deepEqual(third.丙.published?.local.edited, [])
  assert.match(third.乙.next, /人工整理/)
  assert.match(third.丙.next, /仅上游/)
  const pending = withDraft()
  const fourth = checked(pending)
  assert.deepEqual(fourth.published, third.乙.published)
  assert.equal(fourth.draft?.adopted, 2)
  assert.deepEqual(fourth.edits?.edited, ['天数'])
  assert.match(fourth.next, /草稿/)
  b.published = { ...b.published!, version: 2, adopted: 2, baseline: structuredClone(b.source),
    paragraphs: structuredClone(b.source.paragraphs) }
  const unchanged = checked(refresh(b))
  assert.equal(unchanged.published?.local.changed, false)
  pending.draft!.paragraphs[1].text = '70'
  pending.current.revision = pending.draft!.version = 2
  stopped(pending)
  assert.deepEqual(checked(refresh(pending)).edits?.edited, ['天数', '限额'])
  a.published = { ...pending.draft!, kind: 'published', version: 2 }
  assert.deepEqual(checked(refresh(a)).published?.local.edited, ['限额'])
  assert.deepEqual(checked(b), unchanged)
  for (const x of [a, b]) {
    x.withdrawn = true
    stopped(x)
    x.withdrawn = false
    x.source.version = 3
    x.current.grant++
    stopped(refresh(x))
  }
  a.published = { ...a.published!, version: 3, adopted: 3, grant: 2, baseline: structuredClone(a.source) }
  assert.equal(checked(refresh(a)).published?.adopted, 3)
  stopped(b)
})

test('同文换代仍复核，标题、增删、重排分开计算，重复正文按键核对', () => {
  const x = example('丙')
  x.source.paragraphs = structuredClone(x.published!.paragraphs)
  const live = checked(x).published!
  assert.equal(live.upstreamChanged, true)
  assert.equal(live.upstream.changed, false)
  x.source.title = '新题'
  x.published!.title = '另题'
  x.source.paragraphs.reverse()
  x.published!.paragraphs.unshift({ key: '新增', text: '5' })
  const changes = checked(x).published!
  assert.ok(changes.upstream.title && changes.local.title && changes.upstream.reordered)
  assert.deepEqual(changes.local.added, ['新增'])
  assert.equal(changes.local.reordered, false)
  x.published!.paragraphs.splice(1, 1)
  assert.deepEqual(checked(x).published?.local.removed, ['天数'])
})

const cases: Record<string, (x: Comparison) => void> = {
  同题同版异资料: x => { x.source.document = 'D8' },
  同版异目标: x => { x.published!.employee = '丙' },
  草稿异资料: x => { x.draft!.document = '机密' },
  同号草稿冒充现行: x => { x.published = x.draft },
  预览被替换: x => { x.preview.source.document = 'D8' },
  跨组织: x => { x.current.target.org = x.preview.target.org = '其他' },
  同一员工: x => { x.current.target.employee = x.preview.target.employee = '甲' },
  失权: x => { x.maintainBoth = false },
  来源重授: x => { x.current.sourceAccess++ },
  目标重授: x => { x.current.targetAccess++ },
  转用撤销: x => { x.reuse = false },
  转用重授: x => { x.current.grant++ },
  旧草稿许可: x => { x.draft!.grant++ },
  缺采纳版: x => { delete x.published!.baseline },
  草稿基线错绑: x => { x.draft!.baseline!.document = 'D8' },
  基线代次错绑: x => { x.published!.adopted++ },
  同版异文: x => { x.draft!.baseline!.title = '机密' },
  基线不可读: x => { x.published!.baseline!.readable = false },
  现行不可读: x => { x.published!.readable = false },
  来源不可读: x => { x.source.readable = false },
  草稿不可读: x => { x.draft!.readable = false },
  过期: x => { x.now = x.expires },
  来源换版: x => { x.current.upstream++ },
  目标换版: x => { x.current.published = 2 },
  草稿丢失: x => { delete x.draft },
  空段键: x => { x.source.paragraphs[0].key = '' },
  重复段键: x => { x.draft!.paragraphs[1].key = '天数' },
  空正文: x => { x.source.paragraphs = [] },
}
for (const [name, change] of Object.entries(cases)) {
  test(name + '时停止，不披露任一侧内容', () => {
    const x = withDraft()
    change(x)
    stopped(x)
  })
}

test('同代基线矛盾、草稿倒退均停止，来源后来换版须重新核稿', () => {
  const x = withDraft()
  x.source.version++
  assert.match(checked(refresh(x)).next, /重新核对草稿/)
  x.published!.adopted = 2
  x.published!.baseline = structuredClone(x.draft!.baseline!)
  x.published!.baseline!.title = '机密'
  stopped(x)
  x.draft!.adopted = 1
  x.draft!.baseline = example('乙').published!.baseline
  stopped(x)
})

test('不同键的同文段不自动配对，缺少对应证据时不按位置补齐', () => {
  const x = example('丙')
  x.source.paragraphs[1].key = '另一段'
  const live = checked(x).published!
  assert.deepEqual(live.upstream.added, ['另一段'])
  assert.deepEqual(live.upstream.removed, ['限额'])
  x.source.paragraphs[1].key = ' '
  stopped(x)
})
