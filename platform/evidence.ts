import {parseQuery} from '../knowledge/policy.ts'
import { canonical, effectiveDate, graphResult, scopeChoiceLimit, type Choice } from '../knowledge/ontology.ts'
import { Problem } from './validation.ts'
import type { Source } from '../contracts.ts'

const words = new Intl.Segmenter('zh', { granularity: 'word' })
const common = new Set('什么 如何 怎么 怎么样 为什么 这个 那个 可以 请问 请帮 告诉 我想 需要 是否 哪些 还有 继续 the a an and my to of for how can what where when is are do you'.split(' '))

function normalize(value: string) {
  // 为连续拉丁字母和数字保留词界，避免短名称 IT 命中 submit。
  return value.normalize('NFKC').toLowerCase().replace(/[\p{Script=Latin}\p{N}_]+/gu, ' $& ')
}

export const governed = (source: Source) => source.graph?.facts.some(f=>f.policy || f.subjectId || f.objectId)

// 过往版本只识别范围。仅有文字前缀不能证明当时已应用条件。
// 受治理的历史只能在本轮重新命中相同直接证据、同一天和同一组条件时复用。
export type PriorEvidence = {question: string; scope: string | null; guarded: boolean; direct: string[]; asked: string}
export function canCarry(text: string, date: string, direct: string[], guarded: boolean, previous: PriorEvidence) {
  const current = parseQuery(text).filters
  const prior = parseQuery(previous.question)
  if (prior.invalid || current.范围 !== prior.filters.范围 ||
      current.范围 && (!previous.scope || canonical(previous.scope) !== current.范围)) return false
  if (!guarded && !previous.guarded) return [current,prior.filters].every(f=>Object.keys(f).every(k=>k==='范围'))
  return guarded && previous.guarded && date === effectiveDate(previous.question,Date.parse(previous.asked)) &&
    Object.keys(current).length === Object.keys(prior.filters).length &&
    Object.entries(current).every(([k,v])=>prior.filters[k as keyof typeof current] === v) &&
    direct.length === previous.direct.length && direct.every(id=>previous.direct.includes(id))
}

// 在取正文前就判断路径能否完整呈现。所有数据库和管理端共用相同的图谱规则。
export class ScopeChoice extends Problem {
  readonly scopes?: string[]
  readonly choice?: Choice
  constructor(scopes?: string[], choice?: Choice, reason?: string) {
    super(409, 'KNOWLEDGE_AMBIGUOUS', reason ?? (choice
      ? choice.values.length > scopeChoiceLimit
        ? '候选较多，请在问题开头写明【' + choice.field + '：具体名称】。'
        : '请确认' + choice.field + '，选择后核对问题再发送。'
      : !scopes?.length
      ? '未找到该范围的完整依据。请核对问题和适用范围，或请负责人补充标注。'
      : scopes.length > scopeChoiceLimit
        ? '匹配的适用范围较多。请补充具体事项，或在问题开头写明【范围：完整范围名】。'
        : '请确认适用范围。选择后可修改问题，再发送。'))
    if (choice && choice.values.length <= scopeChoiceLimit) this.choice = choice
    if (scopes) this.scopes = scopes.length > scopeChoiceLimit ? [] : scopes
  }
}

export function graphEvidence(text: string, sources: Pick<Source,'id'|'graph'>[], track?: (id: string)=>void, at?: number): string[] {
  const {steps, ambiguous, scopes, choice, reason, dependencies} = graphResult(text, sources,at)
  if (scopes || choice || reason) throw new ScopeChoice(scopes,choice,reason)
  if (ambiguous) throw new Problem(409, 'KNOWLEDGE_AMBIGUOUS', '匹配到多条制度依据，请补充具体事项或制度名称后再提问。')
  if (track) dependencies?.forEach(track)
  return [...new Set(steps.map(step => step.sourceId))]
}

export const lexicalEligible = (source: Source & {restricted?:boolean}) =>
  !source.restricted && !governed(source) && !source.graph?.facts.some(f => f.scope)

export function relevant(text: string, sources: (Source & {restricted?:boolean})[], track?: (id: string)=>void): Source[] {
  const ids = graphEvidence(text,sources,track)
  // 运行器、历史和咨询成员只收到原文，不能接触管理端的图谱字段。
  const pool = ids.length ? sources : sources.filter(lexicalEligible)
  const evidence = pool.map(({id,title,content}) => ({id,title,content}))
  if (!ids.length) return lexical(text, evidence)
  const byId = new Map(evidence.map(source => [source.id,source]))
  return ids.map(id => byId.get(id)!)
}

// 有限的业务概念词表只扩展无条件的原文检索。概念相近不能产生图谱边、身份或政策结论。
const concepts = [
  ['差旅','出差','因公外出'], ['报销','费用报支','费用报账'], ['凭据','凭证','单据'],
  ['调休','补休'], ['考勤打卡','出勤打卡','打卡记录'], ['培训','研修'],
  ['续约','续签'], ['离司','离职'], ['入职','报到手续'], ['出勤异常','考勤异常'],
]

// 以疑问代词为中心，只移除相连的责任者描述。事项与问法之间用空格隔开，
// 避免两侧拼成新词。没有询问责任者时，“审批”“办理”等仍是正常检索词。
const actor = /谁|哪一?(?:(?:位|名)(?:同事|员工|人员)?|个(?:部门|团队|岗位|岗|人))/
const role = /负责人|责任人|经办人|负责角色|责任角色|负责部门|主管部门/
const action = /负责|处理|审批|受理|办理|经办|跟进|管(?!理)/
const duty = `(?:${role.source}|${action.source})`
// “审批由谁负责”保留前置事项，“负责的是谁”移除倒装的职责。
const beforeActor = `(?:由|归|找|联系|${role.source}|(?:${duty}\\s*)+的?(?:是|为))`
const handlerQuestion = new RegExp(
  `(?:请问)?(?:${beforeActor}\\s*)?(?:${actor.source})(?:\\s*(?:是|为|来|在|的|${duty}))*`, 'g')

// 仅识别有明确角色标记或“由…办理”结构的短称谓。保留称谓外的原文，
// 同一个词在事项中另有出现时仍可计分。直接问完整称谓也保留。
const handlerName = /[\p{Script=Han}]{1,16}?(?:窗口|中心|专员|团队|部门|小组|办公室|服务台|经理|主管|岗位)/u
const namedHandler = new RegExp(
  `(?:${role.source})\\s*[为是:]?\\s*(${handlerName.source})|由\\s*(${handlerName.source})`, 'gu')
const clauseActions = new RegExp(action.source, 'gu')

function subjectContent(content: string, query: string, item: string) {
  return content.replace(/[^，,。.!！?？;；\r\n]+/gu, clause => {
    // 动作只用于判断“由…”是否指派经办方。每个分句只查一次末个动作，
    // 不把动作前的修饰语、事项或其他正文并入称谓。
    let lastAction = -1
    if (clause.includes('由')) {
      for (const hit of clause.matchAll(clauseActions)) lastAction = hit.index
    }
    return clause.replace(namedHandler, (match, labeled, assigned, offset) => {
      if (assigned && lastAction < offset + match.length) return match
      const name = labeled ?? assigned
      if (query.includes(name) || (item && name.includes(item))) return match
      return match.slice(0, -name.length) + ' '
    })
  })
}

export function lexical(text: string, sources: Source[], limit = 3): Source[] {
  const original = normalize(text)
  const query = original.replace(handlerQuestion, ' ')
  const item = query.replace(/^[\s\p{P}]+|[\s\p{P}]+$/gu, '')
  const terms = new Set<string>()
  let previous = ''
  for (const { isWordLike, segment } of words.segment(query)) {
    // 分词器可能把专有词切成连续单字。只对连续汉字补相邻双字词。
    const single = /^\p{Script=Han}$/u.test(segment)
    if (single && previous) terms.add(previous + segment)
    previous = single ? segment : ''
    if (isWordLike && segment.length > 1 && !common.has(segment)) terms.add(normalize(segment))
    if (terms.size >= 48) break
  }
  const hits = sources.map(source => {
    const title = normalize(source.title)
    const body = normalize(source.content)
    const content = query === original ? body : subjectContent(body, query, item)
    return { source, title, content, score: original.trim() === title.trim() || query.includes(title) ? 8 : 0 }
  })
  for (const term of terms) {
    const matches = hits.filter(h => h.title.includes(term) || h.content.includes(term))
    // BM25 的逆文档频率。多条资料共有的词贡献较低，同一词在标题和正文中只计一次。
    const weight = Math.log((hits.length + 1) / (matches.length + 0.5))
    for (const hit of matches) hit.score += weight * (hit.title.includes(term) ? 3 : 1)
  }
  for (const group of concepts) {
    const expanded = group.filter(word=>!query.includes(word))
    if (expanded.length === group.length) continue
    const matches = hits.filter(h=>expanded.some(word=>h.title.includes(word) || h.content.includes(word)))
    const weight = 0.65 * Math.log((hits.length + 1) / (matches.length + 0.5))
    for (const hit of matches) hit.score += weight * (expanded.some(word=>hit.title.includes(word)) ? 3 : 1)
  }
  hits.sort((a, b) => b.score - a.score)
  const best = hits[0]?.score
  if (!best) return []
  // 默认最多三条，弱匹配不补位。正文完整等于查询词的简短条目保留。
  return hits.filter(h => h.score >= best * 0.55 || terms.has(h.content))
    .slice(0, limit).map(h => h.source)
}
