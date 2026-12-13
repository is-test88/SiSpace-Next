// K7B 离线演算。所有证据均为合成输入，不能据此授权、发布或判断可咨询性。
type Identity = { org: string; employee: string; document: string }
type Text = {
  title: string
  // key 表示已核实的段对应关系，跨版本稳定。新增段也须有独立键。
  paragraphs: { key: string; text: string }[]
}
type Snapshot = Identity & Text & { version: number; readable: boolean }
type Target = Snapshot & { kind: 'published' | 'draft'; adopted: number; grant: number; baseline?: Snapshot }
type Binding = {
  source: Identity; target: Identity
  sourceAccess: number; targetAccess: number; grant: number
  upstream: number; published: number | null; revision: number | null
}
export type Comparison = {
  preview: Binding; current: Binding
  now: number; expires: number
  maintainBoth: boolean; reuse: boolean; withdrawn: boolean
  source: Snapshot; published?: Target; draft?: Target
}

const validId = (value: string) => typeof value === 'string' && value.trim().length > 0
const generation = (n: number) => Number.isSafeInteger(n) && n > 0
function same(a: Identity, b: Identity) {
  return a && b && validId(a.org) && validId(a.employee) && validId(a.document)
    && a.org === b.org && a.employee === b.employee && a.document === b.document
}

function complete(text: Text) {
  return validId(text.title) && Array.isArray(text.paragraphs) && text.paragraphs.length > 0
    && text.paragraphs.every(p => p && validId(p.key) && validId(p.text))
    && new Set(text.paragraphs.map(p => p.key)).size === text.paragraphs.length
}

function difference(before: Text, after: Text) {
  const index = (text: Text) => new Map(text.paragraphs.map(p => [p.key, p.text]))
  const a = index(before), b = index(after)
  const kept = [...a.keys()].filter(key => b.has(key))
  const order = [...b.keys()].filter(key => a.has(key))
  const added = [...b.keys()].filter(key => !a.has(key))
  const removed = [...a.keys()].filter(key => !b.has(key))
  const edited = kept.filter(key => a.get(key) !== b.get(key))
  const reordered = kept.some((key, i) => key !== order[i])
  const title = before.title !== after.title
  return {
    changed: title || reordered || added.length + removed.length + edited.length > 0,
    title, added, removed, edited, reordered,
  }
}

const stop = (reason: string, next = '需人工核对，补齐证据后重新预览') =>
  ({ status: '停止', reason, next } as const)

export function compareBranch(input: Comparison) {
  const { current: c, preview: p, source, published, draft } = input
  if (input.maintainBoth !== true || !c || !p || !same(c.source, p.source) || !same(c.target, p.target)
    || c.source.org !== c.target.org || c.source.employee === c.target.employee
    || !generation(c.sourceAccess) || !generation(c.targetAccess)
    || c.sourceAccess !== p.sourceAccess || c.targetAccess !== p.targetAccess) {
    return stop('对象或维护权限无法核实', '重新选择获准对象并预览')
  }
  if (input.reuse !== true || input.withdrawn !== false || !generation(c.grant) || c.grant !== p.grant) {
    return stop('设计假设：来源撤回或转用许可无法核实', '隔离旧版本，重新选定获准来源并核准')
  }
  if (!Number.isFinite(input.now) || !Number.isFinite(input.expires) || input.now >= input.expires
    || !generation(c.upstream) || c.upstream !== p.upstream
    || c.published !== p.published || c.revision !== p.revision) {
    return stop('预览已失效', '刷新后重新核对，保留已有草稿')
  }
  if (!same(c.source, source) || source.version !== c.upstream || source.readable !== true
    || (!published && !draft)) return stop('缺少可读取的版本证据')

  // 两份目标均须通过，任何一侧缺证时都不返回局部差异。
  for (const [item, expected, kind] of [[published, c.published, 'published'], [draft, c.revision, 'draft']] as const) {
    if (expected === null && item === undefined) continue
    if (!item || item.kind !== kind || !same(c.target, item) || !generation(item.version) || item.version !== expected
      || item.readable !== true) return stop('目标版本或修订无法核实')
    if (item.grant !== c.grant) return stop('设计假设：旧许可不随重授恢复', '隔离旧版本，重新核准')
    const base = item.baseline
    if (!base || !same(c.source, base) || base.readable !== true || !generation(item.adopted)
      || item.adopted > source.version || base.version !== item.adopted) return stop('采纳版证据不足')
    if (![source, base, item].every(complete)) return stop('整文不完整或段落对应关系不明确')
    if (base.version === source.version && difference(base, source).changed) return stop('同代来源证据矛盾')
  }
  if (published && draft && draft.adopted < published.adopted) return stop('草稿采纳版早于现行基线')
  if (published && draft && published.adopted === draft.adopted
    && difference(published.baseline!, draft.baseline!).changed) return stop('同代采纳证据矛盾')

  function report(item: Target) {
    const base = item.baseline!
    return {
      version: item.version, adopted: item.adopted, upstreamChanged: source.version !== item.adopted,
      upstream: difference(base, source), local: difference(base, item),
    }
  }
  const live = published && report(published)
  const pending = draft && report(draft)
  const next = pending
    ? pending.upstreamChanged ? '来源已换版，先重新核对草稿，禁止覆盖' : '先继续核对或明确放弃草稿，保留现行状态'
    : !live?.upstreamChanged ? '保留本地'
    : live.local.changed ? '双方均改，保留本地或人工整理整文' : '仅上游换版，可预览整文后决定是否存稿'
  return {
    status: '离线对照' as const, target: c.target.employee, upstream: source.version,
    published: live, draft: pending, edits: published && draft ? difference(published, draft) : undefined, next,
  }
}

export function example(employee: '乙' | '丙'): Comparison {
  const source = { org: '合成组织', employee: '甲', document: 'D7' }
  const target = { org: source.org, employee, document: employee + '独立资料' }
  const current = { source, target, sourceAccess: 1, targetAccess: 1, grant: 1, upstream: 2, published: 1, revision: null }
  const baseline = { ...source, version: 1, readable: true, title: '报销',
    paragraphs: [{ key: '天数', text: '5' }, { key: '限额', text: '100' }] }
  return {
    current, preview: structuredClone(current), now: 1, expires: 2,
    maintainBoth: true, reuse: true, withdrawn: false,
    source: { ...baseline, version: 2, paragraphs: [{ key: '天数', text: '7' }, { key: '限额', text: '100' }] },
    published: { ...structuredClone(baseline), ...target, kind: 'published', adopted: 1, grant: 1, baseline,
      paragraphs: [{ key: '天数', text: '5' }, { key: '限额', text: employee === '乙' ? '80' : '100' }] },
  }
}

if (import.meta.main) {
  console.log('K7A 第三步 · 合成演算。转用和撤回仅为设计假设，不判定放行。')
  for (const employee of ['乙', '丙'] as const) {
    const result = compareBranch(example(employee))
    if (result.status === '停止') console.log(result.reason, result.next)
    else {
      const live = result.published!
      console.log(`${employee}现行 v${live.version} 采纳 B${live.adopted}，来源 v${result.upstream}。上游修改：${live.upstream.edited.join('、')}。本地修改：${live.local.edited.join('、') || '无'}。${result.next}。`)
    }
  }
}
