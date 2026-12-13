import type {Source} from '../contracts.ts'
import {nodeKey, relations, type Fact} from './ontology.ts'
import {canonical, dimensions, effectiveDate} from './policy.ts'

type Reference = {sourceId: string; fact: Fact}
type Finding = {row: Reference; other?: Reference}
type Rule = {
  row: Reference; target: string; from: string; until: string
  index: string[]; query: string[]
}

// 每个维度允许明确相同或任一侧留空。索引的 null 表示留空，true 匹配任意非空值。
// 三个维度最多组合成八个键，避免同一组内枚举所有规则对。
function keys(fact: Fact, lookup: boolean) {
  let parts: (string | null | true)[][] = [[]]
  for (const [,key] of dimensions) {
    const value = canonical(fact.policy?.[key] ?? '')
    const choices: (string | null | true)[] = lookup ? [null, value || true] : value ? [value,true] : [null]
    parts = parts.flatMap(part => choices.map(choice => [...part,choice]))
  }
  return parts.map(values => JSON.stringify(values))
}

function conflicts(group: Rule[], findings: Finding[]) {
  group.sort((a,b) => a.from < b.from ? -1 : a.from > b.from ? 1 : 0)
  const marked = new Set<Rule>()
  // 正序找此前截止日最迟的异客体，逆序找此后生效日最早的异客体。
  // 每个键仅保留两个不同客体。每条冲突事实至少出现一次，不列举全部组合。
  for (const reverse of [false,true]) {
    const index = new Map<string,Rule[]>()
    const better = (a: Rule,b: Rule) => reverse ? a.from < b.from : a.until > b.until
    for (const rule of reverse ? group.toReversed() : group) {
      if (!marked.has(rule)) for (const key of rule.query) {
        const prior = index.get(key)?.find(r => r.target !== rule.target)
        if (!prior || prior.until < rule.from || rule.until < prior.from) continue
        findings.push({row:rule.row, other:prior.row})
        marked.add(rule)
        marked.add(prior)
        break
      }
      for (const key of rule.index) {
        const top = index.get(key) ?? []
        const same = top.findIndex(r => r.target === rule.target)
        if (same >= 0) {
          if (!better(rule,top[same])) continue
          top.splice(same,1)
        }
        if (!top.length || better(rule,top[0])) top.unshift(rule)
        else if (top.length < 2 || better(rule,top[1])) top[1] = rule
        if (top.length > 2) top.pop()
        index.set(key,top)
      }
    }
  }
}

// 仅对管理端已加载的单个员工资料做只读检查，不查询其他员工或调用模型。
export function inspectKnowledge(sources: Pick<Source,'id'|'graph'>[], date = effectiveDate('')) {
  const issues: Record<'conflict'|'unlinked'|'expired'|'future',Finding[]> = {
    conflict:[], unlinked:[], expired:[], future:[],
  }
  const kinds = new Set(Object.values(relations).map(r => r.from))
  const origins = new Set<string>()
  const bridges: {key: string; row: Reference}[] = []
  const groups = new Map<string,Rule[]>()
  for (const source of sources) for (const fact of source.graph?.facts ?? []) {
    const row = {sourceId:source.id, fact}
    const {from,to} = relations[fact.relation]
    const scope = canonical(fact.scope ?? '')
    const subject = nodeKey(from,fact.subject,fact.subjectId)
    const target = nodeKey(to,fact.object,fact.objectId)
    if (fact.subjectId) origins.add(JSON.stringify([scope,subject]))
    if (fact.objectId && kinds.has(to)) bridges.push({key:JSON.stringify([scope,target]),row})
    const policy = fact.policy
    if (policy?.from && date < policy.from) issues.future.push({row})
    if (policy?.until && date > policy.until) issues.expired.push({row})
    if (!policy?.slot) continue
    const key = JSON.stringify([scope,subject,fact.relation,policy.slot,policy.priority ?? 0])
    const group = groups.get(key) ?? []
    group.push({row,target,from:policy.from ?? '',until:policy.until ?? '9999-12-31',
      index:keys(fact,false),query:keys(fact,true)})
    groups.set(key,group)
  }
  for (const {row,key} of bridges) if (!origins.has(key)) issues.unlinked.push({row})
  for (const group of groups.values()) if (group.length > 1) conflicts(group,issues.conflict)
  return issues
}
