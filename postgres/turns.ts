import type { Retrieval } from '../platform/retrieval.ts'
import { createHash, randomUUID } from 'node:crypto'
import type { Answer, AnswerControl, AnswerInput, Message, Question, Thread, TurnReceipt } from '../contracts.ts'
import { Generation, timedOut } from '../platform/generation.ts'
import { retrieve } from './graph.ts'
import {changedDraft,correctionReview,draftScope,intent,selected,source,storedSource,superseded,type DraftAccess,type DraftPlan} from './drafts.ts'
import { context } from './corrections.ts'
import { effectiveDate } from '../knowledge/ontology.ts'
import { modelBinding, modelChanged, modelRef } from '../platform/models.ts'
import { ConsultationDateChanged, field, missing, principal, Problem, resourceId, type Actor } from '../platform/validation.ts'
import type { Database, Session } from './database.ts'

export function consultationAccessVersion(actor: Actor, employeeId: string, memberGrant: string) {
  return createHash('sha256')
    .update(JSON.stringify(['sispace:web-consultation-access:v1', actor.tenantId, actor.userId, employeeId, memberGrant]))
    .digest('hex')
}

// 将排程固定到当次咨询授权与模型路由。绑定仅在服务端传递，不接收客户端提供的指纹。
function scheduleKey(actor: Actor, employeeId: string, grant: string | null, route: string | null) {
  return createHash('sha256').update(JSON.stringify([actor.tenantId, actor.userId, employeeId, grant, route])).digest('hex')
}

type Plan = {
  pool?: AnswerInput['sources']
  contextDependencies?: string[]
  scope: string | null
  draft?: DraftPlan
  date: string
  input: AnswerInput
  modelBinding: string | null
  binding: string
  stamp: string
  token: string
  direct: string[]
  dependencies: string[]
  previousIds: string[]
  asked: string
  deadline: number
}

export async function history(db: Session, chat: string, actor:Actor, access?:DraftAccess, through?:string): Promise<Thread> {
  const conversation = (await db.query(`SELECT c.id,employee AS "employeeId",title,updated AS "updatedAt",e.stamp
    FROM chats c JOIN employees e ON e.id=c.employee WHERE c.id=$1`, [resourceId(chat)])).rows[0]
  if (!conversation) missing()
  const {stamp,...summary}=conversation
  const pairs = await db.query(`SELECT t.id,question,asked,answered,body,draft_scope,draft_id,draft_sources,a.direct,
    CASE WHEN $2 THEN (SELECT k.graph #>> '{facts,0,scope}' FROM knowledge k
      WHERE k.tenant=t.tenant AND k.employee=$3 AND k.id=a.direct[1]) END scope,
    CASE WHEN $2 THEN EXISTS (SELECT FROM knowledge k
      WHERE k.tenant=t.tenant AND k.employee=$3 AND k.id=ANY(a.direct)
        AND (k.restricted OR k.graph @? '$.facts[*] ? (exists(@.policy) || exists(@.subjectId) || exists(@.objectId))')) END guarded,
    bool_or(draft_parent IS NOT NULL AND draft_sources IS DISTINCT FROM
      (SELECT p.draft_sources FROM turns p WHERE p.chat=t.chat AND p.id=t.draft_parent))
      OVER (PARTITION BY draft_id ORDER BY serial_no DESC ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) replaced,
    ARRAY(SELECT json_build_object('id',k.id,'title',k.title,'content',k.content)
      FROM knowledge k WHERE k.id=ANY(a.direct) ORDER BY array_position(a.direct,k.id)) sources
    FROM turns t LEFT JOIN answers a USING(tenant,uid,chat,id)
    WHERE chat=$1 ORDER BY serial_no`, [chat,!!access,conversation.employeeId])
  const scope=draftScope(access,actor,conversation.employeeId,stamp)
  const review=scope && correctionReview()
  const excluded=scope ? superseded(pairs.rows) : undefined
  const refs=new Map<string,string>()
  const messages: Message[] = []
  for (const row of pairs.rows) {
    const available=scope && row.draft_scope===scope && row.body!==null
    const selectable=available && !row.draft_id && !excluded?.has(row.id) ? source(row.id,row.question,scope) : undefined
    if (selectable) refs.set(selectable.turn,selectable.revision)
    const sources=row.draft_sources?.map(storedSource)
    const hidden=row.draft_id && (!available || row.replaced ||
      sources.some((r:{turn:string;revision:string})=>refs.get(r.turn)!==r.revision))
    if (hidden) { row.body=null; row.sources=[] }
    const correction=review && review(row,messages.length/2+1,!!available && !hidden)
    messages.push(
      { id: row.id + '-u', role: 'user', createdAt: row.asked, text: row.question, sources: [], ...(selectable && {selectable}), ...(selectable && correction && {correction}) },
      { id: row.id + '-a', role: 'assistant', createdAt: row.answered,
        text: row.body ?? '相关资料已撤回，回答已隐藏。', sources: row.sources,
        ...(row.draft_id && !hidden && {draft:{draft:row.draft_id,revision:row.id,sources}}),
        ...(row.body === null && { redacted: true }) })
    if (row.id===through) {
      if (hidden || !row.draft_id) changedDraft()
      return {...summary,updatedAt:row.answered,messages}
    }
  }
  if (through) missing()
  return { ...summary, messages }
}

function busy(): never {
  throw new Problem(409, 'IN_PROGRESS', '正在生成回答，请稍后查看会话。')
}

export async function scheduleBinding(db: Session, answer: Answer, actor: Actor, employeeId: string) {
  const employee = (await db.query('SELECT model_id,binding(employee) AS grant FROM guides WHERE employee=$1',
    [employeeId])).rows[0]
  if (!employee?.grant) missing()
  return scheduleKey(actor, employeeId, employee.grant, modelBinding(answer, actor.tenantId, employee.model_id ?? undefined))
}

function normalizeQuestion(input: Question, enabled:boolean) {
  const q: Question = {
    employeeId: resourceId(input?.employeeId),
    conversationId: input.conversationId === undefined || input.conversationId === ''
      ? undefined : resourceId(input.conversationId),
    text: field(input.text, '问题', 4000), requestId: field(input.requestId, '请求标识', 128),
  }
  if (Object.hasOwn(input, 'expectedAccessVersion')) {
    const version = input.expectedAccessVersion
    if (typeof version !== 'string' || version.length !== 64 || /[^0-9a-f]/.test(version)) {
      throw new Problem(400, 'INVALID_REQUEST', '咨询授权版本格式无效。')
    }
    q.expectedAccessVersion = version
  }
  if (Object.hasOwn(input,'draft')) q.draft=intent({...q,draft:input.draft},enabled)
  return q
}

function questionFingerprint({employeeId, conversationId, text, draft}: Question) {
  return createHash('sha256').update(JSON.stringify([employeeId,conversationId,text,...(draft?[draft]:[])])).digest('hex')
}

// 仅供团队目录用服务端生成的分项键核对。当前授权和路由由调用方复验，
// 此处另核对首轮实际使用的绑定。缺证返回 undefined，已撤回的回答返回 null。
export async function teamFirstTurn(db: Session, actor: Actor, runId: string, position: number,
  employeeId: string, binding: string) {
  const requestId = 'collaboration:' + runId + ':' + position
  const row = (await db.query(`SELECT r.fingerprint,r.binding,c.model_binding,t.question,a.body,
    ARRAY(SELECT k.title FROM knowledge k WHERE k.id=ANY(a.direct) ORDER BY array_position(a.direct,k.id)) sources
    FROM requests r JOIN chats c ON c.tenant=r.tenant AND c.uid=r.uid AND c.id=r.chat
      AND c.employee=r.employee AND c.binding=r.binding
    JOIN turns t ON t.tenant=c.tenant AND t.uid=c.uid AND t.chat=c.id AND t.id=r.token::text
    LEFT JOIN answers a ON a.tenant=t.tenant AND a.uid=t.uid AND a.chat=t.chat AND a.id=t.id
    WHERE r.request_id=$1 AND r.employee=$2 AND r.state='completed'
      AND t.draft_scope IS NULL AND t.draft_id IS NULL AND t.draft_parent IS NULL AND t.draft_sources IS NULL
      AND NOT EXISTS (SELECT FROM turns p WHERE p.tenant=t.tenant AND p.uid=t.uid
        AND p.chat=t.chat AND p.serial_no<t.serial_no)`, [requestId, employeeId])).rows[0]
  if (!row || scheduleKey(actor, employeeId, row.binding, row.model_binding) !== binding ||
      row.fingerprint !== questionFingerprint({employeeId, requestId, text:row.question})) return
  if (row.body === null) return null
  return {question:row.question as string, text:row.body as string, sources:row.sources as string[]}
}

// 在 history 范围内只读。租户共享锁覆盖查账与回读，RLS 只允许当前授权下本人的请求和会话。
export async function reconcile(db: Session, actor: Actor, input: Question, grant?:DraftAccess): Promise<TurnReceipt> {
  const q = normalizeQuestion(input, !!grant)
  const {employeeId, conversationId, expectedAccessVersion} = q
  const access = (await db.query(`SELECT owner_id=actor() AS owner, binding(id) AS grant,stamp FROM employees
    WHERE id=$1 AND ($2::text IS NULL OR EXISTS (SELECT FROM chats WHERE id=$2 AND employee=$1))`,
    [employeeId, conversationId])).rows[0]
  if (!access?.grant || (access.owner ? expectedAccessVersion !== undefined :
    expectedAccessVersion !== consultationAccessVersion(actor, employeeId, access.grant))) missing()
  if (q.draft && !draftScope(grant,actor,employeeId,access.stamp)) missing()
  const row = (await db.query(`SELECT fingerprint, chat, token, state, expires<=clock_timestamp() AS expired
    FROM requests WHERE request_id=$1`, [q.requestId])).rows[0]
  if (!row) return {state: 'missing'}
  if (row.fingerprint !== questionFingerprint(q)) throw new Problem(409, 'REQUEST_CONFLICT', '请求标识已用于其他问题。')
  if (row.state === 'running' && !row.expired) return {state: 'running'}
  if (row.state !== 'completed') return {state: 'failed'}
  const thread = await history(db, row.chat, actor, grant, q.draft && row.token)
  if (thread.employeeId !== employeeId || (conversationId && thread.id !== conversationId)) missing()
  return {state: 'completed', thread}
}

async function prepare(db: Session, q: Question, answer: Answer, actor: Actor, binding?: string, access?:DraftAccess, expand=false): Promise<Plan | {chat:string;through?:string}> {
  const { tenantId } = actor
  const { employeeId, requestId, text, conversationId } = q
  const employee = (await db.query(`SELECT id,name,instructions,model_id,binding(id) AS grant,stamp,e.owner_id=actor() AS owner
    FROM employees e JOIN guides g ON e.id=g.employee WHERE e.id=$1`, [employeeId])).rows[0]
  if (!employee?.grant) missing()
  // 轮次锁内核对草稿的原授权。旧版本不能借用新授权生成或回读原键。
  if (q.expectedAccessVersion !== undefined &&
      (employee.owner || q.expectedAccessVersion !== consultationAccessVersion(actor, employeeId, employee.grant))) missing()
  const scope=q.requestId.startsWith('web:') && binding===undefined ? draftScope(access,actor,employeeId,employee.stamp) : null
  if (q.draft && (!scope || (!employee.owner && !q.expectedAccessVersion))) missing()
  const chat = conversationId && (await db.query('SELECT model_binding FROM chats WHERE id=$1 AND employee=$2',
    [conversationId, employeeId])).rows[0]
  if (conversationId && !chat) missing()
  await db.query("UPDATE requests SET state='failed' WHERE state='running' AND expires<=clock_timestamp()")
  const fingerprint = questionFingerprint(q)
  const prior = (await db.query('SELECT * FROM requests WHERE request_id=$1', [requestId])).rows[0]
  if (prior) {
    if (prior.fingerprint !== fingerprint) throw new Problem(409, 'REQUEST_CONFLICT', '请求标识已用于其他问题。')
    if (prior.state === 'running') busy()
    if (prior.state !== 'completed') throw new Problem(409, 'REQUEST_FAILED', '该请求已失败，请重新提问。')
    return {chat:prior.chat,through:q.draft && prior.token}
  }
  const model = modelRef(employee.model_id ?? undefined)
  const route = modelBinding(answer, tenantId, model.modelId)
  if (binding !== undefined && binding !== scheduleKey(actor, employeeId, employee.grant, route)) modelChanged()
  if (chat && chat.model_binding !== route) modelChanged()
  if (conversationId && (await db.query("SELECT FROM requests WHERE chat=$1 AND state='running'",
    [conversationId])).rowCount) busy()

  const date = effectiveDate(text)
  const dependencies = new Set<string>()
  const pool: AnswerInput['sources'] | undefined = expand ? [] : undefined
  const sources = await retrieve(db, employeeId, text, id=>dependencies.add(id),undefined,undefined,pool)
  const direct = sources.map(s => s.id)
  const token = randomUUID()
  // 协作已在登记前按共同问题校验。独立首轮没有历史，不能把追加的角色和分工当作本人更正。
  const collaboration = binding !== undefined && !conversationId && !q.draft &&
    /^collaboration:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}:[0-3]$/.test(requestId)
  const prepared: Pick<Plan,'draft'|'previousIds'> & Pick<AnswerInput,'history'> = q.draft
    ? await selected(db,q.draft,scope!,token,conversationId!,employeeId,text,date,direct,dependencies)
    : collaboration ? {history:[], previousIds:[]} : await context(db,conversationId,employeeId,text,date,direct,dependencies)
  const {history,previousIds}=prepared
  const contextDependencies = pool?.length ? [...dependencies] : undefined
  for (const id of direct) dependencies.add(id)
  const inserted = await db.query(`INSERT INTO requests
    VALUES(org(),actor(),$1,$2,$3,$4,$5,$6,clock_timestamp()+interval '120 seconds','running')
    ON CONFLICT DO NOTHING`, [requestId, employeeId, employee.grant, fingerprint, conversationId, token])
  if (!inserted.rowCount) missing() // 旧授权下的同名请求不可重放
  const { id, name, instructions, stamp } = employee
  return { pool, contextDependencies, token, scope, draft:prepared.draft, stamp, date, previousIds, binding: employee.grant, direct, dependencies: [...dependencies],
    modelBinding: route, input: { employee: { id, name, instructions, ...model }, history, text, sources },
    asked: new Date().toISOString(), deadline: Date.now() + 120_000 }
}

// 片段与最终提交共用同一核验。answers 的行级策略会排除任何已失效的历史依赖。
async function verifyContext(db: Session, q: Question, plan: Plan, actor:Actor, access?:DraftAccess) {
  const current = (await db.query(`
    SELECT e.stamp,
      (SELECT count(*) FROM knowledge WHERE employee=e.id AND id=ANY($3::text[]))
        = cardinality($3::text[]) AS sources,
      (SELECT count(*) FROM answers WHERE chat=$4 AND id=ANY($5::text[]))
        = cardinality($5::text[]) AS history,
      EXISTS (SELECT FROM requests WHERE request_id=$6 AND token=$7
        AND state='running' AND expires>clock_timestamp()) AS active
    FROM employees e WHERE e.id=$1 AND binding(e.id)=$2
      AND ($4::text IS NULL OR EXISTS (SELECT FROM chats WHERE id=$4 AND employee=e.id))`,
    [q.employeeId, plan.binding, plan.dependencies, q.conversationId ?? null, plan.previousIds,
      q.requestId, plan.token])).rows[0]
  if (!current) missing()
  if (plan.draft && draftScope(access,actor,q.employeeId,current.stamp)!==plan.scope) changedDraft()
  if (!current.active) throw timedOut()
  if (current.stamp !== plan.stamp || !current.sources || !current.history) {
    throw new Problem(409, 'CONTEXT_CHANGED', '员工配置或相关资料已变更，请重新提问。')
  }
  const date = effectiveDate(q.text)
  if (date !== plan.date) throw new ConsultationDateChanged(plan.date, date)
}

export async function execute(store: Database, answer: Answer, signal: AbortSignal,
  actor: Actor, input: Question, stillAuthorized?: () => boolean, control?: AnswerControl, binding?: string, access?:DraftAccess, retrieval?:Retrieval): Promise<Thread> {
  const user = principal(actor)
  const generation = new Generation(signal, user.tenantId, stillAuthorized, control)
  generation.check()
  const q = normalizeQuestion(input, !!access && binding===undefined)
  const rank = retrieval?.tenantId===user.tenantId && !q.draft && binding===undefined &&
    q.requestId.startsWith('web:') && stillAuthorized ? retrieval.rank : undefined
  const plan = await store.run(user, 'turn', db => prepare(db, q, answer, user, binding, access, !!rank))
  if ('chat' in plan) {
    const prior = await store.run(user, 'history', db => history(db, plan.chat, user, access, plan.through))
    generation.check()
    return prior
  }
  try {
    const check = () => store.run(user, 'history', db => verifyContext(db, q, plan, user, access))
    const pool = plan.pool
    if (rank && pool?.length) {
      // 用相同的图谱和关键词规则复算。资料换版、重分类或出现新的权威依据时停止。
      const authorize = async () => {
        generation.check()
        await store.run(user,'turn',async db=>{
          await verifyContext(db,q,plan,user,access)
          const current: AnswerInput['sources'] = []
          await retrieve(db,q.employeeId,q.text,undefined,undefined,undefined,current)
          if (JSON.stringify(current)!==JSON.stringify(pool))
            throw new Problem(409,'CONTEXT_CHANGED','相关资料已变更，请重新提问。')
        })
        generation.check()
        if (Date.now()>=plan.deadline) throw timedOut()
        if (modelBinding(answer,user.tenantId,plan.input.employee.modelId)!==plan.modelBinding) modelChanged()
      }
      const ranked = await rank(q.text,pool,authorize,control ? AbortSignal.any([signal,control.signal]) : signal)
      await authorize()
      if (ranked) {
        plan.input.sources = ranked
        plan.direct = ranked.map(s=>s.id)
        plan.dependencies = [...new Set([...(plan.contextDependencies ?? []),...plan.direct])]
      }
    }
    if (plan.draft) await check()
    const body = await generation.run(answer, plan, check)
    return await store.run(user, 'turn', async db => {
      generation.check()
      await verifyContext(db, q, plan, user, access)
      if (plan.draft && modelBinding(answer,user.tenantId,plan.input.employee.modelId)!==plan.modelBinding) modelChanged()
      const chat = q.conversationId ?? randomUUID()
      const result = await db.query(`UPDATE requests SET state='completed',chat=$3 WHERE
        request_id=$1 AND token=$2 AND state='running' AND expires>clock_timestamp()`, [q.requestId,plan.token,chat])
      if (!result.rowCount) throw timedOut()
      const now = new Date().toISOString()
      if (q.conversationId) {
        await db.query('UPDATE chats SET updated=$2 WHERE id=$1', [chat,now])
      } else {
        const title = Array.from(q.text.replace(/\s+/gu,' ')).slice(0,40).join('')
        await db.query(`INSERT INTO chats(tenant,uid,id,employee,binding,title,updated,model_binding)
          VALUES(org(),actor(),$1,$2,$3,$4,$5,$6)`, [chat,q.employeeId,plan.binding,title,now,plan.modelBinding])
      }
      const draft=plan.draft
      await db.query(`INSERT INTO turns(tenant,uid,chat,id,question,asked,answered,draft_scope,draft_id,draft_parent,draft_sources)
        VALUES(org(),actor(),$1,$2,$3,$4,$5,$6,$7,$8,$9)`, [chat,plan.token,q.text,plan.asked,now,
          plan.scope,draft?.id,draft?.parent,draft?.sources.map(r=>r.turn+':'+r.revision)])
      await db.query('INSERT INTO answers VALUES(org(),actor(),$1,$2,$3,$4,$5)',
        [chat,plan.token,body,plan.direct,plan.dependencies])
      const resultThread = await history(db, chat, user, access, draft && plan.token)
      if (draft && draftScope(access,user,q.employeeId,plan.stamp)!==plan.scope) changedDraft()
      generation.check()
      return resultThread
    })
  } catch (error) {
    await store.run(user, 'turn', async db => {
      await db.query(`UPDATE requests SET state='failed'
        WHERE request_id=$1 AND token=$2 AND state='running'`, [q.requestId,plan.token])
    })
    if (error instanceof ConsultationDateChanged) {
      // 流式复验在路由校验之前。日期错误不能掩盖同一轮的撤权、超时或路由切换。
      generation.check()
      if (Date.now() >= plan.deadline) throw timedOut()
      if (modelBinding(answer, user.tenantId, plan.input.employee.modelId) !== plan.modelBinding) modelChanged()
    }
    throw error
  }
}
