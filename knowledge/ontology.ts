import {domainRelations, domainIntent} from './domains.ts'
import {canonical, dimensions, effectiveDate, entity, identifier, parseQuery, record, validatePolicy,
  type Choice, type Policy} from './policy.ts'
export {canonical, effectiveDate, queryText, questionScope, withChoice, withScope, type Choice, type Policy} from './policy.ts'

// 事实只为检索原文提供线索。类型、方向与关系含义由服务端的本体版本决定。
export const relations: Record<string, {from: string; to: string; label: string}> = {
  governedBy: {from:'事项', to:'制度', label:'依据制度'},
  appliesTo: {from:'制度', to:'适用对象', label:'适用于'},
  requires: {from:'制度', to:'材料', label:'要求材料'},
  excepts: {from:'制度', to:'例外情形', label:'列明例外'},
  follows: {from:'制度', to:'流程', label:'办理流程'},
  hasStep: {from:'流程', to:'步骤', label:'包含步骤'},
  handledBy: {from:'流程', to:'责任角色', label:'负责角色'},
  ...domainRelations,
}
export type Fact = {subject: string; relation: string; object: string; quote: string; aliases: string[]; scope?: string;
  subjectId?: string; objectId?: string; policy?: Policy}
export type Graph = {version: 1; facts: Fact[]}
type Source = {id: string; graph?: Graph}
type Match = {sourceId: string; fact: Fact}

const subjectKinds = new Set(Object.values(relations).map(r=>r.from))
const intent: Record<string,RegExp> = {
  ...domainIntent,
  governedBy: /依据|根据|参照|遵照|遵循|按哪|哪[项个份些种条部]?(制度|规定|政策|办法)/,
  appliesTo: /适用对象|适用范围|适用[于谁]|适用哪些|面向谁|谁(能|可以|有权|适用)|哪些人|人群|覆盖范围/,
  requires: /材料|凭证|资料|证明|附件|提交什么|准备什么|提供什么|带什么|需要什么|单据|凭据|要交啥|交什么|备齐什么|要带啥/,
  excepts: /例外|除外|不适用|不包括|豁免|特殊情形|特殊情况/,
  follows: /办理流程|办理程序|什么流程|怎么(办|申请|操作|走)|如何(办|申请|操作)|流程(有哪些|是什么|怎么走)?$|手续/,
  hasStep: /步骤|环节|顺序|先做|下一步|分几步/,
  handledBy: /责任角色|负责角色|责任人|负责人|归谁管|找哪个岗|联系谁|找谁|由谁|哪个部门|经办人|谁来|谁(负责|处理|审批|受理|办理)/,
}

// 输入是一份文档的全部事实，按实际段号拆开，每条都必须能回指同一段的连续原文。
export function validateGraph(input: unknown, parts: {content: string}[]): (Graph | undefined)[] {
  const body = record(input, ['version','confirmed','facts'], '图谱')
  if (body.version !== 1) throw new Error('不支持该本体版本，请重新读取。')
  if (body.confirmed !== true) throw new Error('请核对每条关系与原文后确认。')
  if (!Array.isArray(body.facts) || body.facts.length > 24) throw new Error('每份资料最多维护 24 条事实。')
  const graphs = Array.from<Graph | undefined>({length: parts.length})
  const seen = new Set<string>()
  for (const [i, raw] of body.facts.entries()) {
    const label = '第 ' + (i+1) + ' 条事实'
    const fields = record(raw, ['part','subject','relation','object','quote','aliases'], label, ['scope','subjectId','objectId','policy'])
    const {part,subject,relation,object,quote,aliases} = fields
    if (typeof part !== 'number' || !Number.isInteger(part) || part < 1 || part > parts.length)
      throw new Error(label + '的段号无效，请重新核对原文。')
    if (typeof relation !== 'string' || !Object.hasOwn(relations,relation))
      throw new Error(label + '的关系不在本体定义中。')
    const from = entity(subject,label + '的主体')
    const to = entity(object,label + '的客体')
    const scope = Object.hasOwn(fields,'scope') ? entity(fields.scope,label + '的适用范围',2,40) : undefined
    if (scope && (!parts[part-1].content.includes(scope) || /[【】]/u.test(scope)))
      throw new Error(label + '的适用范围须逐字出现在本段原文中，不能包含【】。')
    if (typeof quote !== 'string' || !quote.isWellFormed() || !quote.trim() || quote.length > 500 ||
        !quote.includes(from) || !quote.includes(to) || !parts[part-1].content.includes(quote))
      throw new Error(label + '须逐字引用所选段落的连续原文，同时包含主体和客体，最多 500 个字符。')
    if (!Array.isArray(aliases) || aliases.length > 5) throw new Error(label + '最多填写 5 个主体别名。')
    const names = Array.from(aliases, alias => entity(alias,label + '的别名',2,40))
    if (new Set([from, ...names].map(canonical)).size !== names.length+1)
      throw new Error(label + '的别名不能重复或与主体相同。')
    const subjectId = Object.hasOwn(fields,'subjectId') ? identifier(fields.subjectId,'主体标识') : undefined
    const objectId = Object.hasOwn(fields,'objectId') ? identifier(fields.objectId,'客体标识') : undefined
    const policy = Object.hasOwn(fields,'policy') ? validatePolicy(fields.policy,parts[part-1].content,label + '的条件') : undefined
    const key = JSON.stringify([part,nodeKey(relations[relation].from,from,subjectId),relation,nodeKey(relations[relation].to,to,objectId)])
    if (seen.has(key)) throw new Error(label + '与同段已填写的关系重复。')
    seen.add(key)
    const graph = graphs[part-1] ??= {version:1, facts:[]}
    // 引用和撤回的最小单位是整段。不同范围必须分段，否则模型仍会读到其他范围的要求。
    if (graph.facts.length && graph.facts[0].scope !== scope)
      throw new Error(label + '的适用范围与同段其他事实不一致。请拆分段落后再标注。')
    if (graph.facts.length && JSON.stringify(graph.facts[0].policy) !== JSON.stringify(policy))
      throw Error('同一段落的日期、适用条件和互斥规则须一致，请分段后再标注。')
    graph.facts.push({subject:from, relation, object:to, quote, aliases:names, ...(scope && {scope}),
      ...(subjectId && {subjectId}), ...(objectId && {objectId}), ...(policy && {policy})})
  }
  return graphs
}

function mentions(text: string, entity: string) {
  const name = canonical(entity)
  if (!name) return false
  // 拉丁缩写和数字需要完整词界，IT 不应命中 submit。
  const token = /[\p{Script=Latin}\p{N}_]/u
  for (let start = text.indexOf(name); start !== -1; start = text.indexOf(name,start+1)) {
    if (token.test(name[0]) && start && token.test(text[start-1])) continue
    if (token.test(name.at(-1)!) && start + name.length < text.length && token.test(text[start+name.length])) continue
    return true
  }
  return false
}

export const nodeKey = (kind: string, name: string, id?: string) => kind + '\0' + (id ? '\0' + id : canonical(name))
export const scopeChoiceLimit = 12
const origin = (f: Fact) => nodeKey(relations[f.relation].from,f.subject,f.subjectId)
const destination = (f: Fact) => nodeKey(relations[f.relation].to,f.object,f.objectId)

export function entryPoints(text: string, fact: Fact) {
  return {
    subject: [fact.subject,...fact.aliases].some(value => mentions(text,value)),
    object: mentions(text,fact.object),
  }
}

type Result = {steps: Match[]; dependencies?: string[]; ambiguous: boolean; scopes?: string[]; choice?: Choice; reason?: string}
type Filters = ReturnType<typeof parseQuery>['filters']
const unavailable: Result = {steps:[],ambiguous:true,scopes:[]}
const unresolved = (reason: string): Result => ({steps:[],ambiguous:true,reason})
const ask = (field: Choice['field'], values: string[]): Result => ({
  steps:[],ambiguous:true,choice:{field,values:[...new Map(values.map(v=>[canonical(v),v])).values()].sort()},
})
const applies = (p: Policy | undefined, date: string, filters: Filters) =>
  (!p?.from || date >= p.from) && (!p?.until || date <= p.until) && dimensions.every(([field,key]) =>
    !p?.[key] || !filters[field] || canonical(p[key]) === filters[field])

// 先按授权、范围切开图。无关节点不能给本轮增加筛选条件，也不能造成冲突。
export function graphResult(query: string, sources: Source[], at?:number): Result {
  const {filters,text,invalid} = parseQuery(query)
  const scope = filters.范围
  if (invalid) return /【(日期|地区|主体|人员|实体)[:：]/u.test(query)
    ? unresolved('请核对问题开头的日期和条件。使用真实日期，每项只填一次，并保留具体问题。') : unavailable
  if (!text) return {steps:[], ambiguous:false}
  const groups = new Map<string, Match[]>()
  for (const {id,graph} of sources) {
    if (graph?.version !== 1) continue
    for (const fact of graph.facts) {
      if (!Object.hasOwn(relations, fact.relation)) continue
      const key = canonical(fact.scope ?? '')
      if (scope !== undefined && key !== scope) continue
      let group = groups.get(key)
      if (!group) groups.set(key,group = [])
      group.push({sourceId:id,fact})
    }
  }
  const wanted = new Set(Object.keys(intent).filter(r => intent[r].test(text)))
  const date = effectiveDate(query,at)
  function resolve(hits: Match[], scoped: boolean) {
    return select(text, wanted, hits, scoped, filters, date)
  }
  if (scope !== undefined) {
    const result = resolve(groups.get(scope) ?? [],true)
    return result.ambiguous || result.steps.length ? result : unavailable
  }
  const scopes: string[] = []
  let incomplete = false
  for (const [key,hits] of groups) {
    if (!key) continue
    const entry = hits.find(({fact}) => {
      const hit = entryPoints(text,fact)
      return hit.subject || hit.object
    })
    if (!entry) continue
    const match = resolve(hits,true)
    if (match.steps.length || match.ambiguous) scopes.push(entry.fact.scope!)
    else incomplete = true
  }
  if (scopes.length || incomplete) return {...unavailable,scopes:scopes.sort()}
  return resolve(groups.get('') ?? [],false)
}

const groupKey = (f: Fact) => JSON.stringify([origin(f),f.relation,f.policy?.slot])

// 条件未填时暂不裁决这条规则，但已有明确适用的高优先级规则可以排除所有更低级分支。
function prune(hits: Match[], filters: Filters) {
  const priority = new Map<string,number>()
  for (const {fact} of hits) {
    const rule = fact.policy
    if (!rule?.slot || dimensions.some(([field,key])=>rule[key] && !filters[field])) continue
    const key = groupKey(fact)
    priority.set(key,Math.max(priority.get(key) ?? 0,rule.priority ?? 0))
  }
  return hits.filter(({fact:f})=>!f.policy?.slot || (f.policy.priority ?? 0) >= (priority.get(groupKey(f)) ?? 0))
}

function select(text: string, wanted: Set<string>, hits: Match[], scoped: boolean, filters: Filters, date: string): Result {
  const roots = new Set<string>()
  const nodes = new Set<string>()
  const direct = new Set<Match>()
  const selectedId = filters.实体
  const missing = unresolved('在所选日期和条件下没有完整的有效依据。请核对适用日期、实体和条件，或联系负责人补充。')
  for (const hit of hits) {
    const f = hit.fact
    const entry = entryPoints(text,f)
    if (!entry.subject && !entry.object) continue
    direct.add(hit)
    nodes.add(origin(f))
    if (entry.subject) roots.add(origin(f))
    if (entry.object && f.objectId) roots.add(destination(f))
    if (entry.object && relations[f.relation].to === '制度') nodes.add(destination(f))
  }
  for (const key of roots) nodes.add(key)
  for (const h of hits) if (roots.has(origin(h.fact)) && (direct.has(h) || h.fact.subjectId))
    nodes.add(destination(h.fact))
  const near = hits.filter(h=>nodes.has(origin(h.fact)))
  const controlled = near.some(({fact:f})=>f.policy || f.subjectId || f.objectId)
  if (!controlled) {
    if (selectedId || dimensions.some(([field])=>filters[field])) return missing
    const match = trace(text,wanted,near,scoped)
    return filters.日期 && !match.steps.length && !match.ambiguous ? missing : match
  }

  // 仅限制本次要查的关系与必要的桥接。材料的地区不应拦截对办理人的查询。
  const targets = new Set([...wanted].map(r=>relations[r].from))
  const participates = (f: Fact) => !wanted.size || wanted.has(f.relation) ||
    roots.has(origin(f)) && targets.has(relations[f.relation].to) ||
    (f.relation === 'excepts' && !!f.policy || (f.relation === 'excepts' || f.relation === 'appliesTo') &&
      entryPoints(text,f).object)
  let eligible = prune(near.filter(({fact})=>participates(fact) && applies(fact.policy,date,filters)),filters)
  const reachable = new Set(roots)
  for (const h of eligible) if (roots.has(origin(h.fact)) && (direct.has(h) || h.fact.subjectId))
    reachable.add(destination(h.fact))
  eligible = eligible.filter(h=>direct.has(h) || reachable.has(origin(h.fact)) ||
    !roots.size && nodes.has(origin(h.fact)))
  for (const [field,key] of dimensions) if (!filters[field]) {
    const values = eligible.flatMap(({fact:f})=>f.policy?.slot && f.policy[key] ? [f.policy[key]] : [])
    if (values.length) return ask(field,values)
  }
  // 优先级筛选完毕后同组剩余的规则必须相容，不能按录入顺序裁决。
  const slots = new Map<string,string>()
  for (const {fact:f} of eligible) {
    if (!f.policy?.slot || dimensions.some(([field,key])=>f.policy?.[key] && !filters[field])) continue
    const key = groupKey(f)
    if (slots.has(key) && slots.get(key) !== destination(f))
      return unresolved('同一互斥组存在同优先级的有效规则冲突。请负责人核对原文、生效时间和优先级后再咨询。')
    slots.set(key,destination(f))
  }
  // 同一类型的同名入口或中间节点不得被默认拼在一起。
  const labels = new Map<string,Set<string>>()
  function remember(kind: string, name: string, id?: string) {
    const key = nodeKey(kind,name)
    const ids = labels.get(key) ?? new Set<string>()
    ids.add(id ?? '')
    labels.set(key,ids)
  }
  const origins = new Set(eligible.map(h=>origin(h.fact)))
  // 命中旧名、别名或客体名时，映射来源和实际要查的出边可能在不同文档。
  // 即使映射本身不参与本轮裁决，也必须检查同名节点。
  const mappings = [...direct].filter(({fact:f})=>dimensions.every(([field,key])=>
    !f.policy?.[key] || !filters[field] || canonical(f.policy[key]) === filters[field]))
  for (const {fact:f} of mappings) {
    const {from,to} = relations[f.relation]
    if (origins.has(origin(f))) for (const name of [f.subject,...f.aliases])
      if (mentions(text,name)) remember(from,name,f.subjectId)
    if (origins.has(destination(f)) && mentions(text,f.object)) remember(to,f.object,f.objectId)
  }
  for (const {fact:f} of eligible) {
    const {to} = relations[f.relation]
    if (mentions(text,f.object) || roots.has(origin(f)) && subjectKinds.has(to))
      remember(to,f.object,f.objectId)
  }
  for (const [key,ids] of labels) if (ids.size > 1) {
    const values = [...ids].filter(Boolean)
    if (!selectedId) return ask('实体',values)
    if (!ids.has(selectedId)) return missing
    const kind = key.split('\0')[0]
    eligible = eligible.filter(({fact:f}) => {
      const {from,to} = relations[f.relation]
      return (from !== kind || !ids.has(f.subjectId ?? '') || f.subjectId === selectedId) &&
        (to !== kind || !ids.has(f.objectId ?? '') || f.objectId === selectedId)
    })
  }
  for (const [field,key] of dimensions) {
    if (filters[field]) continue
    const values = eligible.flatMap(({fact})=> fact.policy?.[key] ? [fact.policy[key]] : [])
    if (values.length) return ask(field,values)
  }

  // 名称只用于定位节点。不得把已过期、被覆盖或不在本次适用范围的原文送给模型。
  const anchors = new Map<string,Match[]>()
  function anchor(key: string, row: Match) {
    const group = anchors.get(key) ?? []
    group.push(row)
    anchors.set(key,group)
  }
  for (const h of mappings) {
    const f = h.fact
    const entry = entryPoints(text,f)
    if (entry.subject && f.subjectId && (!selectedId || selectedId === f.subjectId)) anchor(origin(f),h)
    if (entry.object && f.objectId && (!selectedId || selectedId === f.objectId)) anchor(destination(f),h)
  }
  const match = trace(text,wanted,eligible,true,new Set(anchors.keys()))
  if (match.ambiguous) return match
  const facts = match.steps.map(h=>h.fact)
  if (!facts.length || selectedId && !facts.some(f=>f.subjectId === selectedId || f.objectId === selectedId)) return missing

  // 只在当前路径确实依靠旧称时检查映射的业务条件。旧称不传递原规则的有效期或优先级。
  // 例如旧名仅曾在北京使用，改名后全国通用。按旧名查询仍要核对北京，新名没有这一限制。
  const cited = new Set(match.steps.map(h=>h.sourceId))
  const dependencies = new Set<string>()
  const context = [...facts]
  for (const key of new Set(facts.map(origin))) {
    const mappings = anchors.get(key)
    if (!mappings || facts.some(other=>destination(other) === key ||
        origin(other) === key && entryPoints(text,other).subject)) continue
    const mapping = mappings.find(({fact})=>dimensions.every(([field,k])=>!fact.policy?.[k] || filters[field]))
    if (!mapping) {
      for (const [field,k] of dimensions) if (!filters[field]) {
        const values = mappings.flatMap(({fact})=>fact.policy?.[k] ? [fact.policy[k]] : [])
        if (values.length) return ask(field,values)
      }
      return missing
    }
    context.push(mapping.fact)
    if (!cited.has(mapping.sourceId)) dependencies.add(mapping.sourceId)
  }
  if (dimensions.some(([field,key])=>filters[field] && !context.some(f=>f.policy?.[key]))) return missing
  if (dependencies.size) match.dependencies = [...dependencies]
  return match
}

function trace(text: string, wanted: Set<string>, hits: Match[], scoped: boolean, ids = new Set<string>()): Result {
  const outgoing = new Map<string, Match[]>()
  const roots = new Set<Match>()
  const named = new Set<Match>()
  for (const hit of hits) {
    const {fact} = hit
    const key = origin(fact)
    const edges = outgoing.get(key) ?? []
    edges.push(hit)
    outgoing.set(key,edges)
    const entry = entryPoints(text,fact)
    if (entry.subject || ids.has(key)) roots.add(hit)
    if (entry.object) named.add(hit)
  }

  // 聚合相同中间节点的前置依据，避免热门制度的入边与出边两两组合。
  const bridges = new Map<string, Match[]>()
  for (const hit of roots) {
    const key = destination(hit.fact)
    const edges = bridges.get(key) ?? []
    edges.push(hit)
    bridges.set(key,edges)
  }
  let best = 0
  const selected = new Set<Match>()
  const parents = new Set<string>()
  function consider(hit: Match, parent?: string) {
    const explicit = named.has(hit)
    const target = wanted.has(hit.fact.relation)
    // “按某办法要什么材料”不能在材料撤回后仅凭制度名作为完整路径。
    if (scoped && wanted.size && !target) return
    if (!explicit && !target && (parent || wanted.size)) return
    const score = 1 + (target ? 4 : 0) + (explicit ? 2 : 0) + (parent && roots.has(hit) ? 1 : 0)
    if (score < best) return
    if (score > best) {
      best = score
      selected.clear()
      parents.clear()
    }
    if (parent) parents.add(parent)
    selected.add(hit)
  }
  for (const hit of roots) consider(hit)
  for (const [key] of bridges)
    for (const hit of outgoing.get(key) ?? []) consider(hit,key)
  if (!selected.size && (!scoped || !roots.size)) for (const hit of named) consider(hit)

  // 同等匹配的制度不按录入先后裁决，不能只截取路径末端。
  const first = [...parents].flatMap(key => bridges.get(key)!)
  // 问题点名适用对象或例外时，不能只取同一制度的通用要求，遗漏明确的限定。
  // 这里仅保留相关原文，是否符合条件仍需核对，不能推导出自动豁免。
  const policies = new Set<string>()
  for (const {fact} of selected) {
    const {from,to} = relations[fact.relation]
    if (from === '制度') policies.add(origin(fact))
    if (to === '制度') policies.add(destination(fact))
  }
  const conditions: Match[] = []
  for (const key of policies) {
    for (const hit of outgoing.get(key) ?? []) {
      const field = hit.fact.relation
      if ((field === 'appliesTo' || field === 'excepts') && (named.has(hit) || wanted.has(field) || field === 'excepts' && !!hit.fact.policy)) conditions.push(hit)
    }
  }
  const evidence = [...new Set([...first,...selected,...conditions])]
  const ambiguous = new Set(evidence.map(hit => hit.sourceId)).size > 3
  return {steps: ambiguous ? [] : evidence, ambiguous}
}

export function matchGraph(query: string, sources: Source[]): Match[] {
  return graphResult(query,sources).steps
}
