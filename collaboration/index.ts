import { createHash, randomUUID } from 'node:crypto'
import type { PostgresState } from '../postgres/state.ts'
import type { FeatureContext } from '../features.ts'
import { claim } from '../postgres/corrections.ts'
import { ScopeChoice } from '../platform/evidence.ts'
import { field, missing, Problem } from '../platform/validation.ts'

type Fields = Record<string, unknown>
type Listing = { id: string; employeeId: string; owner: string; name: string; note: string }
type Access = { id: string; applicant: string; employeeId: string; name: string; state: 'pending' | 'review' }
type Summary = { id: string; createdAt: number }
export type Plaza = {
  listings: (Listing & { available: boolean; requested?: string })[]
  requests: Access[]
  runs: Summary[]
}
const notices = ['waiting', 'review', 'failed', 'hidden'] as const
type Notice = typeof notices[number]
type ItemStatus = Exclude<Notice, 'hidden'> | 'ready'
type Answer = { status: 'ready'; employeeId: string; lead: boolean; question: string; text: string; sources: string[] }
type Progress = { status: Exclude<Notice, 'hidden'>; employeeId: string; lead: boolean }
export type Result = { id: string; answers: (Answer | Progress | { status: Notice })[] }

type Slot = {employeeId:string; focus:string; slot:string; binding:string}
type StoredTeam = {id:string; version:number; name:string; config:string}
export type TeamSummary = Pick<StoredTeam,'id'|'name'|'version'>
export type SavedTeam = TeamSummary & {members: {employeeId:string; focus:string}[]; unavailable:number; lostLead:boolean}
export type OperationReceipt = {requestId:string;id:string;version:number;currentVersion:number} &
  ({dissolved:true} | {dissolved:false;currentName:string})
export type Preview = {preview:string; expires:number; previous:string}
const hash = (value:unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const slots = (team:StoredTeam):Slot[] => JSON.parse(team.config)

const reviewAfter = 150_000

function bad(): never {
  throw new Problem(400, 'INVALID_INPUT', '请核对操作、员工及协作内容。')
}
function only(body: Fields, ...allowed: string[]) {
  if (Object.keys(body).some(key => !allowed.includes(key))) bad()
}
function key(value: unknown) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(value)) bad()
  return value
}
function conflict(): never {
  throw new Problem(409, 'COLLABORATION_CHANGED', '状态已变化，请刷新后核对。')
}

// 只在登记前返回此错误，页面据此允许直接修改，未知结果仍按原键核对。
function validateCorrection(text: string) {
  try { claim(text, true) }
  catch (error) {
    if (!(error instanceof ScopeChoice)) throw error
    throw new Problem(400, 'COLLABORATION_CORRECTION', error.message)
  }
}

function plan(body: Fields) {
  only(body, 'requestId', 'text', 'members')
  const requestId = key(body.requestId)
  const text = field(body.text, '协作问题', 3200)
  if (!Array.isArray(body.members) || body.members.length < 2 || body.members.length > 4) bad()
  const members = body.members.map((item: unknown) => {
    if (!item || Array.isArray(item) || typeof item !== 'object') bad()
    const entry = item as Fields
    only(entry, 'employeeId', 'focus')
    return { employeeId: key(entry.employeeId),
      focus: entry.focus === undefined || entry.focus === '' ? '' : field(entry.focus, '分工', 300) }
  })
  if (new Set(members.map(m => m.employeeId)).size !== members.length) bad()
  const digest = createHash('sha256').update(JSON.stringify({ text, members })).digest('hex')
  return { requestId, text, members, digest }
}

// 广场只存显式发布的快照。审批与目录共库，咨询权限和每条回答始终以工作区为准。
export class Collaboration {
  #db: PostgresState
  #clock: () => number

  constructor(db: PostgresState, clock: () => number = Date.now) {
    this.#db = db
    this.#clock = clock
  }

  async #plaza(ctx: FeatureContext): Promise<Plaza> {
    const { user, actor, workspace, directory } = ctx
    const mine = new Map((await workspace.employees(user)).map(e => [e.id, e]))
    ctx.verify()
    const listings = this.#db.prepare(`SELECT p.*, r.id AS requested FROM plaza p
      LEFT JOIN plaza_requests r ON r.listingId=p.id AND r.applicant=$1
      WHERE p.tenant=$2 ORDER BY p.rowid DESC`).all(user.userId, user.tenantId) as (Listing & {requested: string | null})[]
    const requests = this.#db.prepare(`SELECT r.id,r.applicant,r.state,p.employeeId,p.name FROM plaza_requests r
      JOIN plaza p ON p.id=r.listingId WHERE p.tenant=$1 AND p.owner=$2 ORDER BY r.rowid`)
      .all(user.tenantId, user.userId) as Access[]
    const runs = this.#db.prepare(`SELECT id,createdAt FROM consultations
      WHERE tenant=$1 AND creator=$2 AND NOT EXISTS (SELECT FROM team_runs t WHERE t.runId=consultations.id) ORDER BY createdAt DESC,rowid DESC LIMIT 30`)
      .all(user.tenantId, user.userId) as Summary[]
    const enabled = (userId: string) => directory.enabled({ tenantId: actor.tenantId, userId })
    return {
      listings: listings.filter(p => enabled(p.owner)).map(({ id, owner, employeeId, name, note, requested }) => ({
        id, owner, employeeId, name, note, available: mine.has(employeeId), ...(requested && { requested }),
      })),
      requests: requests.filter(r => enabled(r.applicant) && mine.has(r.employeeId) && !mine.get(r.employeeId)?.access),
      runs,
    }
  }

  async #publish(ctx: FeatureContext) {
    const { user, body, workspace } = ctx
    only(body, 'employeeId', 'note')
    const id = key(body.employeeId)
    const note = field(body.note, '公开简介', 180)
    const employee = (await workspace.employees(user)).find(e => e.id === id && !e.access)
    if (!employee) missing()
    ctx.verify()
    const listingId = randomUUID()
    const result = this.#db.prepare(`INSERT INTO plaza(id,tenant,owner,employeeId,name,note)
      VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT(tenant,employeeId) DO NOTHING`)
      .run(listingId, user.tenantId, user.userId, id, employee.name, note)
    if (!result.changes) conflict()
    return { id: listingId }
  }

  async #listing(ctx: FeatureContext) {
    const { user, actor, body, workspace, directory } = ctx
    only(body, 'listingId')
    const id = key(body.listingId)
    const listing = this.#db.prepare('SELECT owner,employeeId FROM plaza WHERE tenant=$1 AND id=$2')
      .get(user.tenantId, id) as Pick<Listing, 'owner' | 'employeeId'> | undefined
    if (!listing) missing()
    if (ctx.path === '/withdraw') {
      if (user.userId !== listing.owner) missing()
      await workspace.verifyOwner(user, listing.employeeId)
      ctx.verify()
      if (!this.#db.prepare('DELETE FROM plaza WHERE tenant=$1 AND id=$2 AND owner=$3')
        .run(user.tenantId, id, user.userId).changes) conflict()
    } else {
      const mine = await workspace.employees(user)
      ctx.verify()
      if (!directory.enabled({ tenantId: actor.tenantId, userId: listing.owner })) missing()
      if (mine.some(e => e.id === listing.employeeId)) conflict()
      const inserted = this.#db.prepare(`INSERT INTO plaza_requests(id,listingId,applicant,state)
        SELECT $1,id,$2,'pending' FROM plaza WHERE tenant=$3 AND id=$4
        ON CONFLICT(listingId,applicant) DO NOTHING`).run(randomUUID(), user.userId, user.tenantId, id)
      if (!inserted.changes) conflict()
    }
    return { ok: true }
  }

  async #review(ctx: FeatureContext) {
    const { user, body, workspace } = ctx
    only(body, 'requestId')
    const id = key(body.requestId)
    const item = this.#db.prepare(`SELECT p.id AS listingId,p.employeeId,p.owner,r.applicant,r.state FROM plaza_requests r
      JOIN plaza p ON p.id=r.listingId WHERE p.tenant=$1 AND r.id=$2`)
      .get(user.tenantId, id) as (Access & { owner: string; listingId: string }) | undefined
    if (!item) missing()
    if (ctx.path === '/cancel') {
      if (item.applicant !== user.userId) missing()
      if (!this.#db.prepare("DELETE FROM plaza_requests WHERE id=$1 AND state='pending'").run(id).changes) conflict()
      return { ok: true }
    }
    if (item.owner !== user.userId) missing()
    const authority = ctx.path === '/approve' ? ctx.sharingAuthority?.(item.applicant) : undefined
    await workspace.verifyOwner(user, item.employeeId)
    ctx.verify()
    if (ctx.path === '/reject') {
      if (!this.#db.prepare('DELETE FROM plaza_requests WHERE id=$1 AND state=$2').run(id, item.state).changes) conflict()
      return { ok: true }
    }
    if (!authority) missing()
    // 先单次认领。进程中止或结果不明时留下待核对状态，禁止旧审批重新发放已撤销的授权。
    if (!this.#db.prepare("UPDATE plaza_requests SET state='review' WHERE id=$1 AND state='pending'").run(id).changes)
      conflict()
    await workspace.changeSharing(user, item.employeeId, true, authority, { listingId: item.listingId, requestId: id })
    return { ok: true }
  }

  #team(ctx: FeatureContext, id:string) {
    const {user} = ctx
    const team = this.#db.prepare('SELECT id,version,name,config FROM teams WHERE tenant=$1 AND creator=$2 AND id=$3')
      .get(user.tenantId,user.userId,id) as StoredTeam | undefined
    if (!team) missing()
    return team
  }

  #receipt(ctx:FeatureContext, requestId:string) {
    const {user} = ctx
    return this.#db.prepare('SELECT id,version,digest FROM team_operations WHERE tenant=$1 AND creator=$2 AND requestId=$3')
      .get(user.tenantId,user.userId,requestId) as {id:string;version:number;digest:string} | undefined
  }

  #operationReceipt(ctx:FeatureContext,key:string):OperationReceipt {
    const {user}=ctx
    const row=this.#db.prepare(`SELECT o.requestId,o.id,o.version,t.version AS "currentVersion",t.name
      FROM team_operations o JOIN teams t USING(tenant,creator,id)
      WHERE o.tenant=$1 AND o.creator=$2 AND o.requestId=$3`)
      .get(user.tenantId,user.userId,key) as (TeamSummary & {requestId:string;currentVersion:number}) | undefined
    ctx.verify()
    if(!row)missing()
    const {requestId,id,version,currentVersion,name}=row
    if(requestId!==key || !Number.isSafeInteger(version) || version<1 ||
      !Number.isSafeInteger(currentVersion) || currentVersion<version ||
      (name==='' ? currentVersion<2 : !name.trim() || name.length>60))conflict()
    return {requestId,id,version,currentVersion,...name ? {dissolved:false,currentName:name} : {dissolved:true}}
  }

  async #bindings(ctx:FeatureContext, ids:string[], partial=false) {
    const {workspace,user} = ctx
    const revision = await workspace.revision(user)
    const policy = () => ctx.directory.models.view(user.tenantId, []).version
    const before = policy()
    const bindings = await Promise.all(ids.map(id => workspace.scheduleBinding(user,id).catch(error => {
      if (partial && error instanceof Problem) return ''
      throw error
    })))
    if (revision !== await workspace.revision(user) || policy() !== before) conflict()
    ctx.verify()
    return bindings
  }

  async #select(ctx:FeatureContext,id:string): Promise<SavedTeam> {
    const team = this.#team(ctx,id)
    if (!team.name) missing()
    const all = slots(team)
    const bindings = await this.#bindings(ctx,all.map(m=>m.employeeId),true)
    if (team.version !== this.#team(ctx,id).version) conflict()
    const members = all.filter((m,i)=>m.binding===bindings[i]).map(({employeeId,focus})=>({employeeId,focus}))
    return {id,name:team.name,version:team.version,members,unavailable:all.length-members.length,
      lostLead:all[0].binding!==bindings[0]}
  }

  async #save(ctx:FeatureContext) {
    const {user,body} = ctx
    const dissolve = ctx.path==='/dissolve'
    only(body,'requestId','id','version',...dissolve ? [] : ['name','members'])
    const requestId = key(body.requestId)
    const create = body.id===undefined
    if (create && (dissolve || body.version!==undefined)) bad()
    const id = create ? randomUUID() : key(body.id)
    const name = dissolve ? '' : field(body.name,'团队名称',60)
    const members = dissolve ? [] : plan({requestId,text:name,members:body.members}).members
    const digest = hash([ctx.path,body.id,body.version,name,members])
    const replay = () => {
      const receipt = this.#receipt(ctx,requestId)
      if (receipt && receipt.digest!==digest) conflict()
      if (receipt) return {id:receipt.id,version:receipt.version}
    }
    const prior = replay()
    if (prior) return prior
    const bindings = dissolve ? [] : await this.#bindings(ctx,members.map(m=>m.employeeId))
    return this.#db.write(()=>{
      ctx.verify()
      const existing = replay()
      if (existing) return existing
      const old = create ? undefined : this.#team(ctx,id)
      if (old && (!old.name || old.version!==body.version)) conflict()
      const previous = old ? slots(old) : []
      const config = JSON.stringify(members.map((m,i)=>{
        const binding = bindings[i]
        const slot = previous.find(p=>p.employeeId===m.employeeId && p.binding===binding)?.slot ?? randomUUID()
        return {...m,binding,slot}
      }))
      const version = (old?.version ?? 0)+1
      if (old) {
        if (!this.#db.prepare(`UPDATE teams SET version=$4,name=$5,config=$6
          WHERE tenant=$1 AND creator=$2 AND id=$3 AND version=$7`)
          .run(user.tenantId,user.userId,id,version,name,config,old.version).changes) conflict()
      } else this.#db.prepare('INSERT INTO teams VALUES($1,$2,$3,$4,$5,$6)')
        .run(user.tenantId,user.userId,id,version,name,config)
      this.#db.prepare('INSERT INTO team_operations VALUES($1,$2,$3,$4,$5,$6)')
        .run(user.tenantId,user.userId,id,requestId,digest,version)
      return {id,version}
    })
  }

  #previous(ctx:FeatureContext,id:string) {
    const {user} = ctx
    const row = this.#db.prepare(`SELECT c.id FROM consultations c JOIN team_runs t
      ON t.runId=c.id AND t.tenant=c.tenant AND t.creator=c.creator
      WHERE t.tenant=$1 AND t.creator=$2 AND t.id=$3 ORDER BY c.rowid DESC LIMIT 1`)
      .get(user.tenantId,user.userId,id) as {id:string} | undefined
    return row?.id ?? ''
  }

  #preview(ctx:FeatureContext, input:ReturnType<typeof plan>, bindings:string[], sending:boolean) {
    const {body} = ctx
    const team = this.#team(ctx,key(body.id))
    const all = slots(team)
    if (!team.name || team.version!==body.version || all.length!==input.members.length ||
      all.some((m,i)=>m.employeeId!==input.members[i].employeeId || m.focus!==input.members[i].focus ||
        m.binding!==bindings[i])) conflict()
    const previous = this.#previous(ctx,team.id)
    const now = this.#clock()
    const expires = sending ? body.expires : now+120000
    if (typeof expires!=='number' || expires<=now || expires>now+120000) conflict()
    const preview = hash([team,input.digest,previous,expires])
    if (sending && (body.previous!==previous || body.preview!==preview)) conflict()
    return {team,receipt:{preview,expires,previous}}
  }

  async #read(ctx: FeatureContext, key: string, byRequest = false, saved = false): Promise<Result> {
    return (await this.#readReceipt(ctx,key,byRequest,saved)).result
  }

  async #readReceipt(ctx: FeatureContext, key: string, byRequest: boolean, saved: boolean) {
    const { user, workspace } = ctx
    const run = this.#db.prepare(`SELECT id,requestId,createdAt,count FROM consultations WHERE tenant=$1 AND creator=$2
      AND ${byRequest ? 'requestId' : 'id'}=$3`).get(user.tenantId, user.userId, key) as (Summary & {count: number; requestId:string}) | undefined
    if (!run) missing()
    const link = this.#db.prepare('SELECT tenant,creator,id,slots FROM team_runs WHERE runId=$1')
      .get(run.id) as {tenant:string;creator:string;id:string;slots:string} | undefined
    if (!!link!==saved || (link && (link.tenant!==user.tenantId || link.creator!==user.userId))) missing()
    const revision = await workspace.revision(user)
    const rows = this.#db.prepare(`SELECT position,employeeId,status,thread,binding FROM consultation_items
      WHERE runId=$1 ORDER BY position`).all(run.id) as {position: number; employeeId: string; status: ItemStatus; thread: string | null; binding: string | null}[]
    // 目录缺行时不能把剩余的两三份首轮误判为一支完整队伍。
    const incomplete = rows.length !== run.count || rows.some((row, index) => row.position !== index)
      || new Set(rows.map(row => row.employeeId)).size !== rows.length
    const expired = this.#clock() - run.createdAt >= reviewAfter
    const items = await Promise.all(rows.map(async ({ employeeId, position, status, thread }): Promise<Answer | Notice> => {
      if (!thread) return status === 'ready' || (status === 'waiting' && expired) ? 'review' : status
      if (status !== 'ready') return 'hidden'
      try {
        const history = await workspace.history(user, thread)
        // 每个任务都是独立首轮。即使成员随后在私聊继续提问，汇总也不能出现后续私聊内容。
        const [question, reply] = history.messages
        if (history.employeeId !== employeeId || question?.role !== 'user' ||
            reply?.role !== 'assistant' || reply.redacted) return 'hidden'
        return { employeeId, lead: position === 0, status: 'ready', question: question.text, text: reply.text,
          sources: reply.sources.map(s => s.title) }
      } catch (e) {
        if (e instanceof Problem && e.status === 404) return 'hidden'
        throw e
      }
    }))
    // 先读完旧首轮，再核对无回执项。目录只能确认当前可见性，不能替代原授权。
    const pending = rows.filter(row => !row.thread && row.binding)
    const visible: (Answer | Progress | Notice)[] = [...items]
    // 运行中可切换默认模型。固定空目录，只比较组织配置代次，实际路由仍逐人核验。
    const policy = () => ctx.directory.models.view(user.tenantId, []).version
    const before = !incomplete && pending.length ? policy() : undefined
    if (before) {
      const employees = await workspace.employees(user).catch(() => [])
      await Promise.all(pending.map(async ({position, employeeId, binding}) => {
        const status = items[position]
        if (typeof status !== 'string' || status === 'hidden' || !employees.some(e => e.id === employeeId)) return
        const current = await workspace.scheduleBinding(user, employeeId).catch(() => null)
        if (!binding || current !== binding) return
        const identity = {employeeId, lead: position === 0}
        visible[position] = {...identity, status}
        if (!link || status === 'failed') return
        const pair = await workspace.teamFirstTurn(user, run.id, position, employeeId, binding)
        if (pair === null) visible[position] = 'hidden'
        else if (pair) visible[position] = {...identity, status:'ready', ...pair}
      }))
    }
    if (revision !== await workspace.revision(user)) conflict()
    if (before && before !== policy()) {
      for (const {position} of pending) visible[position] = items[position]
    }
    if (link) {
      // 最后一次异步读之后核对当前槽位。移除再加回、解散均不恢复旧分项。
      const current = slots(this.#team(ctx,link.id))
      const original:string[] = JSON.parse(link.slots)
      for (const [i,row] of rows.entries()) {
        if (incomplete || !current.some(m=>m.slot===original[i] && m.employeeId===row.employeeId))
          visible[i]='hidden'
      }
    }
    if (incomplete) visible.push('hidden')
    ctx.verify()
    const result:Result = { id: run.id, answers: [
      ...visible.filter(item => typeof item !== 'string'),
      ...notices.filter(status => visible.includes(status)).map(status => ({status})),
    ] }
    return {requestId:run.requestId,result}
  }

  async #run(ctx: FeatureContext) {
    const { user, workspace } = ctx
    const {body} = ctx
    const saved = ctx.path!=='/run'
    const previewing = ctx.path==='/preview'
    if (saved) only(body,'id','version','text','members',...previewing ? [] : ['requestId','preview','previous','expires'])
    const input = plan(saved ? {text:body.text,members:body.members,requestId:previewing ? 'preview' : body.requestId} : body)
    const {requestId,text,members} = input
    const digest = saved ? hash([input.digest,body.id,body.version,body.preview,body.previous,body.expires]) : input.digest
    if (previewing) {
      const bindings = await this.#bindings(ctx,members.map(m=>m.employeeId))
      const {receipt} = this.#preview(ctx,input,bindings,false)
      validateCorrection(text)
      return receipt
    }
    const priorQuery = this.#db.prepare('SELECT id,digest FROM consultations WHERE tenant=$1 AND creator=$2 AND requestId=$3')
    const lookup = () => priorQuery.get(user.tenantId, user.userId, requestId) as {id: string; digest: string} | undefined
    const replay = lookup()
    if (replay) {
      if (replay.digest !== digest) conflict()
      return this.#read(ctx, replay.id,false,saved)
    }
    // 先核实全部收件人的授权与模型路由。发起每个独立首轮时再核验同一份授权。
    const bindings = await this.#bindings(ctx,members.map(m=>m.employeeId))
    ctx.verify()
    // 仅在认领时持有目录锁，模型调用在事务外；同键重试只回读。
    const id = randomUUID()
    let selected:StoredTeam | undefined
    const existing = this.#db.write(() => {
      const prior = lookup()
      if (prior) {
        if (prior.digest !== digest) conflict()
        return prior.id
      }
      if (this.#db.prepare(`SELECT 1 FROM consultations c JOIN consultation_items i ON i.runId=c.id
        WHERE c.tenant=$1 AND c.creator=$2 AND c.createdAt>$3 AND i.status='waiting' LIMIT 1`)
        .get(user.tenantId, user.userId, this.#clock() - reviewAfter)) {
        throw new Problem(409, 'IN_PROGRESS', '尚有协作正在进行，请稍后核对。')
      }
      const checked = saved ? this.#preview(ctx,input,bindings,true) : undefined
      validateCorrection(text)
      this.#db.prepare('INSERT INTO consultations VALUES($1,$2,$3,$4,$5,$6,$7)')
        .run(id, user.tenantId, user.userId, requestId, digest, this.#clock(), members.length)
      if (checked) {
        selected = checked.team
        this.#db.prepare('INSERT INTO team_runs VALUES($1,$2,$3,$4,$5,$6,$7)')
          .run(user.tenantId,user.userId,selected.id,id,selected.version,
            JSON.stringify(slots(selected).map(m=>m.slot)),checked.receipt.preview)
      }
      for (const [position, {employeeId}] of members.entries()) {
        this.#db.prepare(`INSERT INTO consultation_items(runId,position,employeeId,status,thread,binding)
          VALUES($1,$2,$3,'waiting',NULL,$4)`).run(id, position, employeeId, bindings[position])
      }
    })
    if (existing) return this.#read(ctx, existing,false,saved)
    const authorized = () => ctx.authorized() && (!selected || this.#team(ctx,selected.id).version===selected.version)
    await Promise.all(members.map(async ({ employeeId, focus }, position) => {
      const role = position ? '协作意见' : '牵头建议，请独立给出主要判断和下一步'
      const question = text + '\n\n' + role + (focus ? '。本次分工为' + focus : '')
      let thread: string | null = null
      let status = 'review'
      try {
        ctx.verify()
        const result = await workspace.turn(user, {
          employeeId, requestId: 'collaboration:' + id + ':' + position, text: question,
        }, authorized, { signal: ctx.signal }, bindings[position])
        thread = result.id
        status = 'ready'
      } catch (error) {
        if (error instanceof Problem && error.status < 500) status = 'failed'
      }
      this.#db.prepare("UPDATE consultation_items SET status=$1,thread=$2 WHERE runId=$3 AND position=$4 AND status='waiting'")
        .run(status, thread, id, position)
    }))
    return this.#read(ctx, id,false,saved)
  }

  async handle(ctx: FeatureContext): Promise<unknown> {
    ctx.verify()
    if (ctx.method === 'GET') {
      const {user,path} = ctx
      if (path==='/teams') return this.#db.prepare(`SELECT id,name,version FROM teams
        WHERE tenant=$1 AND creator=$2 AND name<>'' ORDER BY name,id`).all(user.tenantId,user.userId)
      if (path==='/team-runs') return this.#db.prepare(`SELECT c.id,c.createdAt FROM consultations c JOIN team_runs t
        ON c.id=t.runId AND c.creator=t.creator AND c.tenant=t.tenant
        WHERE c.tenant=$1 AND c.creator=$2 ORDER BY c.rowid DESC`).all(user.tenantId,user.userId)
      const team = /^\/(teams|team-runs|team-requests|team-receipts|operation-receipts|operations)\/([a-zA-Z0-9_-]{1,80})$/.exec(path)
      if (team) {
        if (team[1]==='team-receipts') return this.#readReceipt(ctx,team[2],true,true)
        if (team[1]==='teams') return this.#select(ctx,team[2])
        if (team[1]==='operation-receipts') return this.#operationReceipt(ctx,team[2])
        if (team[1]==='operations') {
          const receipt = this.#receipt(ctx,team[2])
          if (!receipt) missing()
          return {id:receipt.id,version:receipt.version}
        }
        return this.#read(ctx,team[2],team[1]==='team-requests',true)
      }
      if (ctx.path === '') return this.#plaza(ctx)
      const run = /^\/runs\/([a-f0-9-]+)$/.exec(ctx.path)
      if (run) return this.#read(ctx, run[1])
      const request = /^\/requests\/([a-zA-Z0-9_-]{1,80})$/.exec(ctx.path)
      if (request) return this.#read(ctx, request[1], true)
    } else if (ctx.method === 'POST') {
      if (ctx.path === '/publish') return this.#publish(ctx)
      if (ctx.path === '/withdraw' || ctx.path === '/apply') return this.#listing(ctx)
      if (['/approve', '/reject', '/cancel'].includes(ctx.path)) return this.#review(ctx)
      if (ctx.path==='/save' || ctx.path==='/dissolve') return this.#save(ctx)
      if (ctx.path==='/preview' || ctx.path==='/team-run') return this.#run(ctx)
      if (ctx.path === '/run') return this.#run(ctx)
    }
    missing()
  }
}
