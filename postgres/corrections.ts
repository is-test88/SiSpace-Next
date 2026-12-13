import type { AnswerInput } from '../contracts.ts'
import { canCarry, ScopeChoice, type PriorEvidence } from '../platform/evidence.ts'
import type { Session } from './database.ts'

type Pair = PriorEvidence & {
  draft_id: string | null; draft_scope: string | null
  id: string; serial_no: string; body: string | null; dependencies: string[]; current_guarded: boolean
}
type Claim = { subject: string; value: string; unit: string; corrected: boolean }
export type Correction = Claim & { round: number; original: string; replaces?: number; oldValue?: string }

const key = (item: Claim) => item.subject + ':' + item.unit
const capacity = 6
const budget = 24_000
const clarify = () => new ScopeChoice(undefined, undefined,
  '请说明要更正哪一项，例如“更正，一组提交 3 份”。一次只改一项。')
const overflow = () => new ScopeChoice(undefined, undefined,
  '本次无法完整保留所有更正。请缩短这条更正，或新建会话只提供本次需要的事实。')

// 只认完整的本人单句陈述。范围等前缀另由 canCarry 核验，原文始终保留。
export function claim(question: string, current = false): Claim | undefined {
  const statement = question.replace(/^(?:【(?:日期|范围|地区|主体|人员|实体)[:：][^【】]+】\s*)+/u, '')
  const text = statement.replace(/^更正\s*[,，:：]\s*/u, '')
  const corrected = text !== statement
  if (/[？?“”‘’「」"'《》]|假设|如果|假如|是否|可能|据说|听说|转述|表示|称|说|认为|预计|大约|也许|例如|比如|不是|左右|以上|以下|待核|上下|大概|至少|至多|吗|呢|吧/u.test(text)) return
  const match = /^([\p{L}]+)\s*([0-9]+(?:\.[0-9]+)?)\s*([\p{L}%％]+)[。.]?$/u.exec(text)
  if (!match || /^(?:改成|改为|应该是|应为|是|为|数量|实际|换成|变成|只有|其实是|修正为|调整为)$/u.test(match[1])) {
    if (current && corrected && /[0-9]/u.test(text)) throw clarify()
    return
  }
  return { subject: match[1].replace(/(?:改为|改成|变为|为|是)$/u, ''), value: match[2], unit: match[3], corrected }
}

// 逐项比较陈述，不按子串匹配对象或单位。省略对象的复述只能根据已被替代的数值判断。
export function contradicts(text: string, fact: Correction) {
  for (const part of text.split(/[，,。；;：:\n！？]/u)) {
    const clause = part.trim().replace(/^[A-Za-z]*[0-9]+[.、)]?\s+(?=\p{L}+[0-9\s])/u,'')
    const amount = /(?<![0-9.])([0-9]+(?:\.[0-9]+)?)\s*([\p{L}%％]+)/u.exec(clause)
    if (!amount || amount[1] === fact.value) continue
    const unit = amount[2].replace(/(?:拟稿|起草|处理|办理|计算|为准|来写|写入|执行|不变).*$/u,'')
    if (unit !== fact.unit) continue
    const subject = clause.slice(0,amount.index).trim()
      .replace(/^(?:按照|按|仍按|沿用|保留|此前说的|之前说的|原先的|原来的|原本的|之前的|此前的|原数|当时的)+/u,'')
      .replace(/(?:数量|数目)?(?:改为|改成|变为|为|是|共|了)?$/u,'').trim()
    if (subject === fact.subject || (!subject && amount[1] === fact.oldValue)) return true
  }
  return false
}

// 无更正只取最近六对。有更正时沿同一会话的索引向前分批核验，较早轮次不读取答复正文。
export async function* prior(db: Session, chat: string, employee: string, direct: string[], correcting: boolean, draft?: {edit?:string}) {
  const { rows: [stats] } = await db.query<{total:number; marker:string|null}>(`SELECT count(*)::int total,
      min(serial_no) FILTER (WHERE question LIKE '更正%' OR question LIKE '【%】%更正%') marker
    FROM turns WHERE chat=$1`, [chat])
  let round: number = stats.total
  let cursor: string | null = null
  while (round > 0) {
    const recent: boolean = cursor === null
    const result = await db.query<Pair>(`SELECT t.id,t.draft_id,t.draft_scope,t.serial_no,t.question,t.asked,
      CASE WHEN a.id IS NULL THEN NULL WHEN ($5 AND t.draft_id IS NULL) OR t.id=$7 THEN a.body ELSE '' END body,a.dependencies,a.direct,
      (SELECT k.graph #>> '{facts,0,scope}' FROM knowledge k
        WHERE k.tenant=t.tenant AND k.employee=$2 AND k.id=a.direct[1]) AS scope,
      EXISTS (SELECT FROM knowledge k WHERE k.tenant=t.tenant AND k.employee=$2 AND k.id=ANY(a.direct)
        AND (k.restricted OR k.graph @? '$.facts[*] ? (exists(@.policy) || exists(@.subjectId) || exists(@.objectId))')) AS guarded,
      EXISTS (SELECT FROM knowledge k WHERE k.tenant=org() AND k.employee=$2 AND k.id=ANY($3::text[])
        AND (k.restricted OR k.graph @? '$.facts[*] ? (exists(@.policy) || exists(@.subjectId) || exists(@.objectId))')) AS current_guarded
    FROM turns t LEFT JOIN answers a USING(tenant,uid,chat,id)
    WHERE t.chat=$1 AND ($4::bigint IS NULL OR t.serial_no<$4)
    ORDER BY t.serial_no DESC LIMIT $6`, [chat,employee,direct,cursor,recent && !draft,recent ? capacity : 32,draft?.edit])
    const rows: Pair[] = result.rows
    if (!rows.length) return
    for (const pair of rows) {
      yield { pair, round: round--, recent, total: stats.total,
        pastMarker: !stats.marker || BigInt(pair.serial_no) <= BigInt(stats.marker) }
      cursor = pair.serial_no
    }
    if (!stats.marker && !correcting) return
  }
}

export async function context(db: Session, chat: string | undefined, employee: string, text: string,
  date: string, direct: string[], dependencies: Set<string>) {
  const current = claim(text, true)
  const history: AnswerInput['history'] = []
  const previousIds: string[] = []
  if (!chat) return { history, previousIds }

  const facts = new Map<string, Correction>()
  if (current?.corrected) facts.set(key(current), { ...current, round: 0, original: text })
  const recent: (Pair & {body: string})[] = []
  const bridges: Pick<Pair,'id'|'dependencies'>[] = []
  let depth = 0
  let nextRound = 1
  for await (const row of prior(db, chat, employee, direct, !!current?.corrected)) {
    const {pair,round} = row
    nextRound = row.total + 1
    if (pair.body === null || !canCarry(text,date,direct,pair.current_guarded,pair)) break
    bridges.push({id:pair.id, dependencies:pair.dependencies})
    if (pair.draft_id) continue
    if (row.recent) recent.push({...pair, body:pair.body})
    const item = claim(pair.question)
    if (item) {
      const later = facts.get(key(item))
      if (later && !later.replaces) {
        later.replaces = round
        later.oldValue = item.value
        depth = bridges.length
      } else if (!later && item.corrected) {
        facts.set(key(item), {...item, round, original:pair.question})
        depth = bridges.length
        if (facts.size > capacity) throw overflow()
      }
    }
    // 已收齐普通窗口、更正及其前值，停止读取无关的早期轮次。
    if (row.pastMarker && recent.length === capacity && Array.from(facts.values()).every(f=>f.replaces)) break
  }

  // 先为更正原文及可核对的出处留位。当前问题独立传入，不再复制到历史。
  let remaining = budget
  for (const fact of facts.values()) {
    if (current && !current.corrected && key(current) === key(fact) && current.value !== fact.value) throw clarify()
    const source = '【本人第' + (fact.round || nextRound) + '轮更正' +
      (fact.replaces ? '，替代第' + fact.replaces + '轮同项数量' : '') + '】'
    const entry = source + fact.original
    remaining -= entry.length
    if (remaining < 0) throw overflow()
    if (fact.round) history.unshift({role:'user', text:entry})
  }

  let slots = capacity - facts.size
  for (const [index, pair] of recent.entries()) {
    if (!slots) break
    const item = claim(pair.question)
    if (item && facts.has(key(item))) continue
    if (Array.from(facts.values()).some(f => (!item && contradicts(pair.question,f)) || contradicts(pair.body,f))) continue
    remaining -= pair.question.length + pair.body.length
    if (remaining < 0) break
    history.unshift({role:'user',text:pair.question}, {role:'assistant',text:pair.body})
    depth = Math.max(depth, index + 1)
    slots--
  }
  for (const pair of bridges.slice(0,depth)) {
    previousIds.push(pair.id)
    for (const id of pair.dependencies) dependencies.add(id)
  }
  return {history,previousIds}
}
