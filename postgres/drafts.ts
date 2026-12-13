import {createHash} from 'node:crypto'
import type {AnswerInput,DraftIntent,DraftSource,Message,Question} from '../contracts.ts'
import {canCarry,type PriorEvidence} from '../platform/evidence.ts'
import {effectiveDate} from '../knowledge/ontology.ts'
import {missing,Problem,type Actor} from '../platform/validation.ts'
import {claim,contradicts,prior,type Correction} from './corrections.ts'
import type {Session} from './database.ts'

// 由受信服务端返回账号、拟稿授权和模型路由的联合代次。撤权再授或切回不能复用。
export type DraftAccess = (actor:Actor, employee:string) => string | undefined
export function draftScope(access:DraftAccess|undefined,actor:Actor,employee:string,stamp:string) {
  const generation = access?.(actor,employee)
  if (typeof generation !== 'string' || !generation.trim()) return null
  return digest([actor.tenantId,actor.userId,employee,stamp,generation])
}
function digest(parts:string[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}
export function source(id:string,question:string,scope:string):DraftSource {
  return {turn:id+'-u',revision:digest([scope,id,question])}
}
// 每次回读只跟踪当前连续可见区间。失去选择资格的原轮仍可供本人核对。
export function correctionReview() {
  const latest = new Map<string,number>()
  let previous: PriorEvidence | undefined
  return (row:PriorEvidence & {draft_id:string|null;sources:unknown[]},round:number,visible:boolean):Message['correction'] => {
    const at = Date.parse(row.asked)
    const date = Number.isFinite(at) ? effectiveDate(row.question,at) : undefined
    // 前缀本身不能证明条件生效。逐轮核实证据，稿件也不能跨过失配点。
    const verified = visible && date && row.direct.length === row.sources.length &&
      canCarry(row.question,date,row.direct,row.guarded,row)
    if (!verified || !previous || date !== effectiveDate(previous.question,Date.parse(previous.asked)) ||
        !canCarry(row.question,date,row.direct,row.guarded,previous)) latest.clear()
    previous = verified ? row : undefined
    if (!visible || row.draft_id) return
    const item = claim(row.question)
    if (!item) {
      if (/^(?:【(?:日期|范围|地区|主体|人员|实体)[:：][^【】]+】\s*)*更正/u.test(row.question)) return {manual:true}
      return
    }
    const key = item.subject+':'+item.unit
    const replaces = latest.get(key)
    if (verified) latest.set(key,round)
    if (item.corrected) return replaces ? {replaces} : {manual:true}
  }
}
export function changedDraft():never {
  throw new Problem(409,'DRAFT_CHANGED','稿件或依据已变化，请回看原话，重新确认完整选材。')
}
function invalid():never {
  throw new Problem(400,'INVALID_REQUEST','请检查拟稿操作、稿件版本和本人原话引用。')
}
function exact(value:unknown,keys:string[]): asserts value is Record<string,unknown> {
  if (!value || typeof value!=='object' || Array.isArray(value) ||
    Object.keys(value).length!==keys.length || !keys.every(k=>Object.hasOwn(value,k))) invalid()
}
function references(items:unknown) {
  if (!Array.isArray(items) || !items.length) invalid()
  const refs=new Map<string,DraftSource>()
  for (const item of items) {
    exact(item,['turn','revision'])
    const {turn,revision}=item
    if (typeof turn!=='string' || !/^[0-9a-f-]{36}-u$/.test(turn) ||
      typeof revision!=='string' || !/^[0-9a-f]{64}$/.test(revision)) invalid()
    if (refs.has(turn) && refs.get(turn)!.revision!==revision) invalid()
    refs.set(turn,{turn,revision})
  }
  return Array.from(refs.values()).sort((a,b)=>a.turn<b.turn ? -1 : 1)
}
export function intent(q:Question,enabled:boolean):DraftIntent {
  if (!enabled) throw new Problem(403,'DRAFT_DISABLED','当前未开放本人私聊拟稿。')
  const d=q.draft
  if (!q.conversationId || !q.requestId.startsWith('web:') || d?.v!==1) invalid()
  if (d.action==='create') {
    exact(d,['v','action','sources'])
    return {v:1,action:'create',sources:references(d.sources)}
  }
  const {action,draft,revision}=d
  if (!['revise','replace'].includes(action) || typeof draft!=='string' || typeof revision!=='string' ||
      !/^[0-9a-f-]{36}$/.test(draft) || !/^[0-9a-f-]{36}$/.test(revision)) invalid()
  exact(d,['v','action','draft','revision',...(action==='replace'?['sources']:[])])
  return action==='revise' ? {v:1,action,draft,revision} :
    {v:1,action,draft,revision,sources:references(d.sources)}
}

export function storedSource(entry:string):DraftSource {
  const [turn,revision]=entry.split(':')
  return {turn,revision}
}

export type DraftPlan = {id:string; parent?:string; sources:DraftSource[]}
async function target(db:Session,chat:string,d:DraftIntent,token:string,scope:string):Promise<DraftPlan> {
  if (d.action==='create') return {id:token,sources:d.sources}
  const head=(await db.query(`SELECT id,draft_scope,draft_sources FROM turns
    WHERE chat=$1 AND draft_id=$2 ORDER BY serial_no DESC LIMIT 1`,[chat,d.draft])).rows[0]
  if (!head || head.draft_scope!==scope) missing()
  if (head.id!==d.revision) changedDraft()
  return {id:d.draft,parent:head.id,sources:d.action==='replace' ? d.sources :
    head.draft_sources.map(storedSource)}
}

// 只对完整的本人拒签陈述区分肯定、否定。复合句、转述或指代不清的否认仍需重核。
function refusal(text:string) {
  const match=/^(?:更正\s*[,，:：]\s*)?(?:他|她|本人|(?:该|这位)?员工|当事人)?\s*(没有|没|并未|未)?\s*拒签(?:了)?[。.]?$/u.exec(text)
  if (match) return match[1] ? 'denied' : 'affirmed'
}

// 回读与生成共用倒序判断。同一条原话包含收悉和拒签时不能截取半句复用。
class Objections {
  #unclear=false
  #denied=false
  #affirmed=false

  add(text:string) {
    const state=refusal(text)
    if (state==='denied') this.#denied=true
    else if (state==='affirmed') this.#affirmed=true
    else if (/否认|没|并未|未拒签|不再|撤回|有误|作废/u.test(text)) this.#unclear=true
  }

  conflicts(original:string) {
    if (this.#unclear) return true
    const state=refusal(original)
    if (state==='denied') return this.#affirmed
    return this.#denied && /签|拒|不肯|不愿/u.test(original)
  }
}

// 旧回执也按当前可见的本人更正复核。一次倒序扫描，不能因后续又改回原数而恢复旧稿。
export function superseded(rows:{id:string;draft_id:string|null;question:string}[]) {
  const invalid=new Set<string>()
  const amounts=new Map<string,string|null>()
  const objections=new Objections()
  for (let i=rows.length-1;i>=0;i--) {
    const row=rows[i]
    if (row.draft_id) continue
    const item=claim(row.question)
    if (item) {
      const key=item.subject+':'+item.unit
      if (amounts.has(key) && amounts.get(key)!==item.value) {
        invalid.add(row.id)
        amounts.set(key,null)
      } else amounts.set(key,item.value)
    }
    if (objections.conflicts(row.question)) invalid.add(row.id)
    objections.add(row.question)
  }
  return invalid
}

function overflow():never {
  throw new Problem(409,'DRAFT_LIMIT','无法完整放入所选原话与稿件，请精简选材。')
}

// 不猜测其他陈述与当前稿件是否相关。有新原话时须显式替换整组，绝不拼接最近问答。
export async function selected(db:Session,d:DraftIntent,scope:string,token:string,chat:string,employee:string,
  text:string,date:string,direct:string[],dependencies:Set<string>) {
  const draft=await target(db,chat,d,token,scope)
  const edit=d.action==='revise' ? draft.parent : undefined
  if (draft.sources.length>6) overflow()
  // 先区分未获准的轮次与当前材料冲突，不能通过无关中间证据推测其他私聊。
  const allowed=await db.query(`SELECT id FROM turns WHERE chat=$1 AND draft_id IS NULL
    AND draft_scope=$2 AND id=ANY($3::text[])`,[chat,scope,draft.sources.map(s=>s.turn.slice(0,-2))])
  if (allowed.rowCount!==draft.sources.length) missing()
  const wanted=new Map(draft.sources.map(r=>[r.turn,r.revision]))
  const history:AnswerInput['history']=[]
  const previousIds:string[]=[]
  let body:string|undefined
  let remaining=24_000
  const later:string[]=[text]
  const objections=new Objections()
  objections.add(text)
  const corrections=new Map<string,{fact:Correction;index:number}>()
  const amounts:Correction[]=[]
  for await (const {pair,round} of prior(db,chat,employee,direct,true,{edit})) {
    if (pair.body===null || !canCarry(text,date,direct,pair.current_guarded,pair)) changedDraft()
    previousIds.push(pair.id)
    for (const id of pair.dependencies) dependencies.add(id)
    if (pair.id===edit) body=pair.body
    if (pair.draft_id) continue
    if (edit && body===undefined) changedDraft()
    const ref=source(pair.id,pair.question,scope)
    const item=claim(pair.question)
    const key=item && item.subject+':'+item.unit
    const correction=key && corrections.get(key)
    if (correction && item && key) {
      correction.fact.oldValue=item.value
      const entry=history[correction.index]
      entry.text=entry.text.replace('轮更正】','轮更正，替代第'+round+'轮同项数量】')
      corrections.delete(key)
    }
    if (wanted.has(ref.turn)) {
      if (pair.draft_scope!==scope) missing()
      if (wanted.get(ref.turn)!==ref.revision) changedDraft()
      if (objections.conflicts(pair.question)) changedDraft()
      if (item && key) {
        const fact={...item,round,original:pair.question}
        if (later.some(s=>contradicts(s,fact))) changedDraft()
        amounts.push(fact)
        if (item.corrected) corrections.set(key,{fact,index:history.length})
      }
      history.push({role:'user',text:'【本人第'+round+(item?.corrected?'轮更正':'轮原话')+'】'+pair.question})
      wanted.delete(ref.turn)
    }
    if (!wanted.size && !corrections.size && (!edit || body!==undefined)) break
    objections.add(pair.question)
    later.push(pair.question)
  }
  if (wanted.size) missing()
  if (edit && !body) changedDraft()
  // 旧稿即使只复述被替代的数量、未写对象，也不能再进入编辑上下文。
  if (amounts.some(f=>contradicts(text,f) || (body && contradicts(body,f)))) changedDraft()
  history.reverse()
  if (body) history.push({role:'assistant',text:'【仅作编辑对象，事实以本人所选原话为准】'+body})
  for (const entry of history) remaining-=entry.text.length
  if (remaining<0) overflow()
  return {history,previousIds,draft}
}
