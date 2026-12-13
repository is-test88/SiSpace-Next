import {isDeepStrictEqual} from 'node:util'
import {impactComparison, procedureImpact, type ImpactSnapshot, type Spec, decodeSpec, inspect, parseSpec, trial} from './procedure.ts'
import { createHash, randomUUID } from 'node:crypto'
import type { PostgresState } from '../postgres/state.ts'
import { field, missing, principal, Problem, type Actor } from '../platform/validation.ts'
import type { FeatureContext } from '../features.ts'
import { downloadText, formFields, integer, invalid, only, prepare, procedure, skill, skills, text, type Input, type Procedure, type Skill } from './skills.ts'

type Row = { revision: number; active: number | null; draft: string | null }
type Version = { version: number; spec: string; publisher: string; published: number; restored: number | null }
type Summary = {
  id: string; title: string; kind: Skill; version: number; creator: string; reviewer: string; subject: string
  created: number; state: 'pending' | 'working' | 'approved' | 'rejected' | 'withdrawn'
}
type ListSummary = Summary & {followup?: 'reassign' | 'revise'; needsReviewer?: boolean}
type Case = Summary & { draft: string; grantId: string }
type Event = { member: string; action: string; at: number; note: string }
type Person = { userId: string; name: string }
type Reviewer = Person & { grantId: string }
export type WorkflowPreview = {id?:string; version:number; reviewer:Person; draft:string; digest:string}
export type SyntheticImpact = {
  synthetic:true
  read(tenant:string, actor:string, id:string, revision:number, saved:Spec, action:ImpactSnapshot['action']):ImpactSnapshot
}
export type WorkflowPanel = {
  impactPreview?:true
  admin: boolean; userId: string; reviewers: Reviewer[]; people: Person[]; cases: ListSummary[]; changes: Event[]
  programs: Array<{ key: Skill; revision: number; inProgress: number; draft: Procedure | null
    active: (Procedure & {version: number}) | null; versions: Array<Omit<Version, 'spec'> & Procedure> }>
}
type Relation = {id: string; reason: 'reassign' | 'revise'}
type FormField = ReturnType<typeof formFields>[number]
type Comparison = {
  previous: Pick<Summary, 'id' | 'version' | 'state'>
  changes: Array<{ field: FormField; before: string | null; after: string | null }>
}
export type WorkflowDetail = Summary & {
  draft: string; live: boolean; steps: string[]; events: Event[]
  form?: Record<string,string>; previous?: Relation; next?: Relation; comparison?: Comparison
}
const decode = (s: string) => JSON.parse(s) as Procedure

function conflict(message = '内容或处理状态已有变化，请刷新后核对。'): never {
  throw new Problem(409, 'WORKFLOW_CHANGED', message)
}
function denied(): never {
  throw new Problem(403, 'WORKFLOW_DENIED', '当前账号无权进行该操作。')
}
function fingerprint(body: Input) {
  const normalized = JSON.stringify(body, (_, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]])) : value)
  return createHash('sha256').update(normalized).digest('hex')
}

export class Workflows {
  #db: PostgresState
  #clock: () => number

  #impact?:SyntheticImpact
  // Fixed payload per entry: UUID (36 ASCII), SHA-256 (64 hex), expiry (8 bytes).
  #reviews=new Map<string,{digest:string;expires:number}>()

  constructor(db: PostgresState, clock: () => number = Date.now, impact?:SyntheticImpact) {
    if(impact?.synthetic===true && typeof impact.read==='function') this.#impact=impact
    this.#db = db
    this.#clock = clock
  }

  #account({tenantId, userId}: Actor) {
    return this.#db.prepare('SELECT enabled FROM accounts WHERE tenantId=$1 AND userId=$2').get(tenantId, userId)
  }

  #audit(actor: Actor, target: string, action: string, note = '') {
    this.#db.prepare('INSERT INTO workflow_events(org,target,member,action,at,note) VALUES($1,$2,$3,$4,$5,$6)')
      .run(actor.tenantId, target, actor.userId, action, this.#clock(), note)
  }

  setAdmin(actor: Actor, grant: boolean) {
    const {tenantId, userId} = principal(actor)
    this.#db.write(() => {
      const account = this.#account(actor)
      if (!account || (grant && !account.enabled)) throw Error('账号不存在或已停用。')
      const sql = grant ? 'INSERT INTO workflow_admins VALUES ($1,$2) ON CONFLICT DO NOTHING'
        : 'DELETE FROM workflow_admins WHERE org=$1 AND member=$2'
      if (this.#db.prepare(sql).run(tenantId, userId).changes) {
        this.#db.prepare('UPDATE accounts SET version=version+1 WHERE tenantId=$1 AND userId=$2').run(tenantId, userId)
        this.#audit({tenantId, userId: 'system/cli'}, 'settings', grant ? 'admin-granted' : 'admin-revoked', userId)
      }
    })
  }

  #reviewer(org: string, grantId: string) {
    return this.#db.prepare(`SELECT r.member AS userId,a.name FROM workflow_reviewers r JOIN accounts a
      ON a.tenantId=r.org AND a.userId=r.member WHERE r.org=$1 AND r.grantId=$2 AND a.enabled=1`)
      .get(org, grantId) as Person | undefined
  }

  #authorize(actor: Actor, body: Input, grant: boolean) {
    const org = actor.tenantId
    const userId = field(body.userId, '复核人', 48)
    if (grant) {
      only(body, 'action', 'userId')
      if (!this.#account({tenantId: org, userId})?.enabled) missing()
      if (!this.#db.prepare('INSERT INTO workflow_reviewers VALUES ($1,$2,$3) ON CONFLICT DO NOTHING')
        .run(org, userId, randomUUID()).changes) conflict()
    } else {
      only(body, 'action', 'userId', 'grantId')
      if (!this.#db.prepare('DELETE FROM workflow_reviewers WHERE org=$1 AND member=$2 AND grantId=$3')
        .run(org, userId, field(body.grantId, '授权', 36)).changes) conflict()
    }
    this.#audit(actor, 'settings', grant ? 'grant' : 'revoke', userId)
    return {ok: true}
  }

  #row(org: string, key: Skill) {
    return this.#db.prepare('SELECT revision,active,draft FROM workflow_programs WHERE org=$1 AND kind=$2')
      .get(org, key) as Row | undefined
  }

  #spec(org: string, key: Skill, version: number) {
    const row = this.#db.prepare('SELECT spec FROM workflow_versions WHERE org=$1 AND kind=$2 AND version=$3')
      .get(org, key, version)
    if (!row) missing()
    return decode(String(row.spec))
  }

  #inProgress(org: string, key: Skill) {
    return Number(this.#db.prepare(`SELECT COUNT(*) AS n FROM workflow_cases
        WHERE org=$1 AND kind=$2 AND state IN ('pending','working')`).get(org, key)!.n)
  }

  #edit(actor: Actor, body: Input) {
    const {tenantId: org, userId} = actor
    const key = skill(body.key)
    const row = this.#row(org, key)
    const current = row?.revision ?? 0
    if (current !== integer(body.revision)) conflict()
    const revision = current + 1
    const base = ['action', 'key', 'revision']
    if (body.action === 'publish' || body.action === 'restore' || body.action === 'pause') {
      base.push('expectedInProgress')
      if (body.expectedInProgress !== undefined && integer(body.expectedInProgress) !== this.#inProgress(org, key))
        conflict('在办数量已变化，请重新核对影响。')
    }
    let version = row?.active ?? null
    let draft: string | null = row?.draft ?? null
    if (body.action === 'save') {
      only(body, ...base, 'title', 'steps', 'horizon')
      draft = JSON.stringify(procedure(key, body))
    } else if (body.action === 'pause') {
      only(body, ...base)
      if (!version) conflict()
      version = null
    } else {
      const restore = body.action === 'restore'
      only(body, ...base, ...(restore ? ['version'] : []))
      const restored = restore ? integer(body.version, 1) : null
      if (restored !== null) {
        if (version === restored) conflict()
        if (draft) conflict('请先发布或放弃草稿，再回退。')
        draft = JSON.stringify(this.#spec(org, key, restored))
      } else if (body.action === 'discard') {
        if (!draft) conflict()
        draft = null
      } else if (body.action !== 'publish' || !draft) conflict()
      if (draft) {
        version = Number(this.#db.prepare('SELECT COALESCE(MAX(version),0)+1 AS seq FROM workflow_versions WHERE org=$1 AND kind=$2')
          .get(org, key)!.seq)
        this.#db.prepare('INSERT INTO workflow_versions VALUES ($1,$2,$3,$4,$5,$6,$7)')
          .run(org, key, version, draft, userId, this.#clock(), restored)
        draft = null
      }
    }
    this.#db.prepare(`INSERT INTO workflow_programs VALUES ($1,$2,$3,$4,$5) ON CONFLICT(org,kind)
      DO UPDATE SET revision=excluded.revision,active=excluded.active,draft=excluded.draft`)
      .run(org, key, revision, version, draft)
    this.#audit(actor, 'settings', String(body.action), key + ' / r' + revision + (version ? ' / v' + version : ''))
    return {revision, version}
  }

  #panel(actor: Actor, admin: boolean): WorkflowPanel {
    const {tenantId: org, userId} = actor
    const reviewers = this.#db.prepare(`SELECT member AS userId,name,grantId FROM workflow_reviewers r JOIN accounts a
      ON a.tenantId=r.org AND a.userId=r.member WHERE org=$1 AND a.enabled=1 ORDER BY member`).all(org) as Reviewer[]
    const people = admin ? this.#db.prepare('SELECT userId,name FROM accounts WHERE tenantId=$1 AND enabled=1 ORDER BY userId')
      .all(org) as Person[] : []
    const programs = skills.map(key => {
      const row = this.#row(org, key)
      const active = row?.active ? {version: row.active, ...this.#spec(org, key, row.active)} : null
      const versions = admin ? this.#db.prepare(`SELECT version,spec,publisher,published,restored FROM workflow_versions
        WHERE org=$1 AND kind=$2 ORDER BY version DESC`).all(org, key) as Version[] : []
      const inProgress = admin ? this.#inProgress(org, key) : 0
      return {key, active, revision: admin ? row?.revision ?? 0 : 0, inProgress,
        draft: admin && row?.draft ? decode(row.draft) : null,
        versions: versions.map(({spec, ...rest}) => ({...rest, ...decode(spec)}))}
    }).filter(p => admin || p.active)
    const rows = this.#db.prepare(`SELECT c.id,c.title,c.kind,c.version,c.creator,c.reviewer,c.subject,c.created,c.state,
      f.reason AS linked,
      c.state IN ('pending','working') AND NOT EXISTS(
        SELECT 1 FROM workflow_reviewers r JOIN accounts a ON a.tenantId=r.org AND a.userId=r.member
        WHERE r.org=c.org AND r.member=c.reviewer AND r.grantId=c.grantId AND a.enabled=1) AS inactive
      FROM workflow_cases c LEFT JOIN workflow_forms f ON f.previous=c.id
      WHERE c.org=$1 AND (c.creator=$2 OR (c.reviewer=$3 AND c.state<>'withdrawn'
        AND EXISTS(SELECT 1 FROM accounts a WHERE a.tenantId=c.org AND a.userId=c.creator AND a.enabled=1)
        AND EXISTS(SELECT 1 FROM workflow_reviewers r WHERE r.org=c.org AND r.member=c.reviewer
          AND r.grantId=c.grantId))) ORDER BY c.created DESC,c.rowid DESC`)
      .all(org, userId, userId) as (Summary & {linked: Relation['reason'] | null; inactive: number | boolean})[]
    const cases = rows.map(({linked,inactive,...row}) => ({...row,
      ...(userId === row.creator && linked && {followup:linked}),
      ...(userId === row.creator && inactive && {needsReviewer:true})}))
    const changes = admin ? this.#db.prepare(`SELECT member,action,at,note FROM workflow_events
      WHERE org=$1 AND target='settings' ORDER BY seq DESC LIMIT 30`).all(org) as Event[] : []
    return {admin, userId, programs, reviewers, people, cases, changes,...(admin && this.#impact ? {impactPreview:true as const} : {})}
  }

  #submit(actor: Actor, body: Input) {
    const action = body.action
    const revisionPreview = action === 'preview' && Object.hasOwn(body,'id')
    const base = ['action','grantId','requestId']
    if (action === 'reassign') only(body, ...base, 'id','state','confirm')
    else if (action === 'revise') only(body, ...base, 'id','version','input','confirm','previewDigest')
    else if (action === 'preview') only(body, 'action','grantId',revisionPreview ? 'id' : 'key','version','input')
    else only(body, ...base, 'key','version','input','previewDigest')
    if (action !== 'submit' && action !== 'preview' && body.confirm !== true) invalid('请确认本次复核人和提交内容。')
    const {tenantId: org, userId} = actor
    const grantId = field(body.grantId, '复核人授权', 36)
    const requestId = action === 'preview' ? null : field(body.requestId, '申请标识', 80)
    const row = requestId && this.#db.prepare('SELECT id,fingerprint FROM workflow_cases WHERE org=$1 AND creator=$2 AND requestId=$3')
      .get(org, userId, requestId)
    const signature = fingerprint(body)
    if (row) {
      if (row.fingerprint !== signature) conflict('相同申请标识已用于其他内容。')
      return {id: row.id}
    }
    const previous = action === 'submit' || (action === 'preview' && !revisionPreview) ? undefined : this.#case(actor, field(body.id, '原申请', 36))
    if (previous && previous.creator !== userId) denied()
    if (previous && this.#db.prepare('SELECT 1 FROM workflow_forms WHERE previous=$1').get(previous.id))
      conflict('原申请已另行提交，请打开后续申请核对。')
    const person = this.#reviewer(org, grantId)
    if (!person || userId === person.userId) denied()
    const reviewer = person.userId
    const now = this.#clock()
    const key = previous?.kind ?? skill(body.key)
    let version: number
    let title: string, subject: string, draft: string, payload: string | null
    if (action === 'reassign' && previous) {
      if (!['pending','working'].includes(previous.state) || previous.state !== body.state) conflict()
      if (previous.grantId === grantId) invalid('请更换复核人。')
      // 同一不可变草稿仍按原清单办理。关闭旧编号后，迟到的接手或审批请求无法命中新派单。
      version = previous.version
      title = previous.title
      subject = previous.subject
      draft = previous.draft
      payload = this.#input(previous.id)
      this.#db.prepare("UPDATE workflow_cases SET state='withdrawn' WHERE org=$1 AND id=$2").run(org, previous.id)
    } else {
      if (previous && (previous.state !== 'rejected' || !this.#savedForm(previous.id)))
        conflict('仅支持修订保留原始表单的退回申请。')
      version = integer(body.version, 1)
      if (this.#row(org, key)?.active !== version) conflict('流程已更新或暂停，请重新核对。')
      const spec = this.#spec(org, key, version)
      const prepared = prepare(key, spec, version, body.input, now)
      title = spec.title
      subject = prepared.subject
      draft = prepared.draft
      // 正文包含北京时间整理日期。原始输入也参与校验，避免规范化掩盖修改。
      if (action === 'preview' || Object.hasOwn(body, 'previewDigest')) {
        const digest = fingerprint({org, userId, key, version, grantId, person, input:body.input, draft,
          ...(previous && {purpose:'revise', id:previous.id})})
        if (action === 'preview') return {...(previous && {id:previous.id}), version, reviewer:person, draft, digest} satisfies WorkflowPreview
        if (digest !== body.previewDigest) conflict('日期、材料或复核人已变化，请重新预览。')
      }
      payload = JSON.stringify(prepared.form)
    }
    const id = randomUUID()
    this.#db.prepare(`INSERT INTO workflow_cases VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'pending')`)
      .run(id, org, key, version, title, userId, reviewer, grantId, subject, draft, requestId, signature, now)
    this.#db.prepare('INSERT INTO workflow_forms(caseId,previous,reason,payload) VALUES($1,$2,$3,$4)')
      .run(id,previous?.id ?? null,previous ? String(action) : null,payload)
    if (previous) this.#audit(actor,previous.id,String(action),previous.reviewer + ' → ' + reviewer)
    this.#audit(actor, id, 'submit')
    return {id}
  }

  #input(id: string) {
    const row = this.#db.prepare('SELECT payload FROM workflow_forms WHERE caseId=$1').get(id)
    return typeof row?.payload === 'string' ? row.payload : null
  }

  #savedForm(id: string): Record<string,string> | undefined {
    const payload = this.#input(id)
    if (payload === null) return
    try {
      const form = JSON.parse(payload)
      if (form && typeof form === 'object' && !Array.isArray(form) &&
          Object.values(form).every(value => typeof value === 'string')) return form
    } catch {
      // 有问题的旧表单不参与比较。仍可按详情权限读取独立草稿。
    }
  }

  #comparison(row: Summary, previous: Summary): Comparison | undefined {
    if (previous.kind !== row.kind || previous.state !== 'rejected') return
    const before = this.#savedForm(previous.id)
    const after = this.#savedForm(row.id)
    if (!before || !after) return
    const changes: Comparison['changes'] = []
    for (const field of formFields(row.kind)) {
      const oldValue = before[field] ?? null
      const newValue = after[field] ?? null
      if (oldValue !== newValue) changes.push({field, before:oldValue, after:newValue})
    }
    return {previous:{id:previous.id, version:previous.version, state:previous.state}, changes}
  }

  #visibleCase(actor: Actor, id: string) {
    const row = this.#db.prepare(`SELECT id,title,kind,version,creator,reviewer,subject,created,state,draft,grantId
      FROM workflow_cases WHERE org=$1 AND id=$2`).get(actor.tenantId, id) as Case | undefined
    if (!row) return
    const live = this.#reviewer(actor.tenantId, row.grantId)?.userId === row.reviewer
    if (row.creator !== actor.userId && (!this.#account({tenantId: actor.tenantId, userId: row.creator})?.enabled ||
        row.reviewer !== actor.userId || !live || row.state === 'withdrawn')) return
    return {...row, live}
  }

  #case(actor: Actor, id: string) {
    return this.#visibleCase(actor, id) ?? missing()
  }

  #details(actor: Actor, id: string): WorkflowDetail {
    const {grantId, ...row} = this.#case(actor, id)
    const owner = actor.userId === row.creator
    const events = this.#db.prepare(`SELECT member,action,at,note FROM workflow_events
      WHERE org=$1 AND target=$2 AND ($3=1 OR action NOT IN ('reassign','revise')) ORDER BY seq`)
      .all(actor.tenantId, id, Number(owner)) as Event[]
    const steps = this.#spec(actor.tenantId, row.kind, row.version).steps.split('\n')
    const detail: WorkflowDetail = {...row, steps, events}
    // 原始表单、两份申请之间的关系和派单变更仅限发起人查看。
    if (owner) {
      const previous = this.#db.prepare('SELECT previous AS id,reason FROM workflow_forms WHERE caseId=$1 AND previous IS NOT NULL')
        .get(id) as Relation | undefined
      const next = this.#db.prepare('SELECT caseId AS id,reason FROM workflow_forms WHERE previous=$1')
        .get(id) as Relation | undefined
      if (previous) {
        const prior = this.#visibleCase(actor, previous.id)
        if (prior?.creator === actor.userId) {
          detail.previous = previous
          if (previous.reason === 'revise') {
            const comparison = this.#comparison(row, prior)
            if (comparison) detail.comparison = comparison
          }
        }
      }
      if (next) detail.next = next
      if (!next && row.state === 'rejected') {
        const form = this.#savedForm(id)
        if (form) detail.form = form
      }
    }
    return detail
  }

  #act(actor: Actor, body: Input) {
    const id = field(body.id, '申请', 36)
    const row = this.#case(actor, id)
    const {tenantId: org, userId} = actor
    const creator = userId === row.creator
    const base = ['action', 'id']
    const action = body.action
    let next: Summary['state']
    let note = ''
    if (action === 'download') {
      only(body, ...base)
      if (!creator || row.state !== 'approved') denied()
      this.#audit(actor, id, 'download')
      return {text: downloadText(row.draft, id, row.reviewer)}
    }
    if (action === 'withdraw') {
      only(body, ...base)
      if (!creator) denied()
      if (!['pending','working'].includes(row.state)) conflict()
      next = 'withdrawn'
    } else {
      if (creator || !row.live || !this.#account({tenantId: org, userId: row.creator})?.enabled) denied()
      if (action === 'claim') {
        only(body, ...base)
        if (row.state !== 'pending') conflict()
        next = 'working'
      } else {
        if (action !== 'approve' && action !== 'reject') invalid()
        if (row.state !== 'working') conflict('请先接手待复核事项。')
        note = text(body.opinion, '复核意见', 400)
        if (action === 'approve') {
          only(body, ...base, 'opinion', 'checks')
          const count = this.#spec(org, row.kind, row.version).steps.split('\n').length
          const checks = body.checks
          if (!Array.isArray(checks) || checks.length !== count || checks.some((n,i) => n !== i))
            invalid('通过前请完成全部核对项。')
          next = 'approved'
        } else {
          only(body, ...base, 'opinion')
          next = 'rejected'
        }
      }
    }
    this.#db.prepare('UPDATE workflow_cases SET state=$1 WHERE org=$2 AND id=$3').run(next, org, id)
    this.#audit(actor, id, action, note)
    return {id}
  }


  #procedure(actor:Actor, body:Input) {
    const {tenantId:org,userId:member} = actor
    if (body.action === 'listProcedures') {
      only(body,'action','after')
      const after = body.after === undefined ? '' : field(body.after,'上次位置',80)
      return this.#db.prepare(`SELECT id,title,revision FROM workflow_procedures
        WHERE org=$1 AND id>$2 ORDER BY id LIMIT 31`).all(org,after)
    }
    const id = field(body.id,'草稿编号',80)
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) invalid()
    const current = () => this.#db.prepare('SELECT revision,spec FROM workflow_procedures WHERE org=$1 AND id=$2')
      .get(org,id) as {revision:number;spec:string}|undefined
    if (body.action === 'openProcedure' || body.action === 'trialProcedure') {
      const run = body.action === 'trialProcedure'
      only(body,'action','id',...(run ? ['revision','sample'] : []))
      const row = current()
      if (!row) missing()
      const spec = parseSpec(JSON.parse(row.spec))
      if (!run) return {id,revision:row.revision,spec,issues:inspect(spec)}
      if (row.revision !== integer(body.revision,1)) conflict()
      const index = integer(body.sample,0,spec.cases.length-1)
      const sample = spec.cases[index]
      return {id,revision:row.revision,sample:index,digest:fingerprint({sample,input:spec.input}),...trial(spec,sample)}
    }
    const lookup = body.action === 'procedureReceipt'
    only(body,'action','id','revision','requestId','spec')
    const revision = integer(body.revision,0,2147483646)
    const requestId = field(body.requestId,'保存标识',80)
    const spec = decodeSpec(body.spec)
    const digest = fingerprint({id,revision,spec})
    const receipt = this.#db.prepare(`SELECT id,revision,digest FROM workflow_procedure_receipts
      WHERE org=$1 AND member=$2 AND requestId=$3`).get(org,member,requestId)
    if (receipt) {
      if (receipt.digest !== digest || receipt.id !== id || receipt.revision !== revision+1)
        conflict('保存标识与原内容不一致，请核对原稿。')
      return {id,revision:receipt.revision,issues:inspect(spec)}
    }
    if (lookup) return {id,revision:null}
    const row = current()
    if (!row && revision) missing()
    if ((row?.revision ?? 0) !== revision) conflict('他人已保存新版。请保留本地修改并对照最新稿。')
    const args = [org,id,revision+1,spec.title,JSON.stringify(spec),member,this.#clock()] as const
    if (row) this.#db.prepare(`UPDATE workflow_procedures SET revision=$3,title=$4,spec=$5,member=$6,updated=$7
      WHERE org=$1 AND id=$2`).run(...args)
    else this.#db.prepare(`INSERT INTO workflow_procedures(org,id,revision,title,spec,member,updated)
      VALUES($1,$2,$3,$4,$5,$6,$7)`).run(...args)
    this.#db.prepare(`INSERT INTO workflow_procedure_receipts(org,member,requestId,digest,id,revision)
      VALUES($1,$2,$3,$4,$5,$6)`).run(org,member,requestId,digest,id,revision+1)
    return {id,revision:revision+1,issues:inspect(spec)}
  }

  #previewImpact(ctx:FeatureContext, actor:Actor) {
    const {tenantId:tenant,userId:member}=actor
    const {body}=ctx
    const source=this.#impact
    if(!source) missing()
    const {kind,reviewId}=body
    only(body,'action','id','revision','kind','reviewId',...(kind==='rollback'?['version']:[]))
    if(kind!=='publish' && kind!=='pause' && kind!=='rollback') invalid()
    if(reviewId!==undefined && (typeof reviewId!=='string'||!/^[0-9a-f-]{36}$/.test(reviewId))) invalid()
    const action:ImpactSnapshot['action']=kind==='rollback'
      ? {kind,version:integer(body.version,1),keepDraft:true} : {kind}
    const id=field(body.id,'草稿编号',80)
    if(!/^[a-zA-Z0-9_-]+$/.test(id)) invalid()
    const revision=integer(body.revision,1)
    function check(db:PostgresState) {
      ctx.verify()
      const account=db.prepare(`SELECT a.version FROM accounts a JOIN workflow_admins w
        ON w.org=a.tenantId AND w.member=a.userId WHERE a.tenantId=$1 AND a.userId=$2 AND a.enabled=1`).get(tenant,member)
      if(!account) denied()
      const row=db.prepare('SELECT revision,spec FROM workflow_procedures WHERE org=$1 AND id=$2').get(tenant,id)
      if(!row) missing()
      if(row.revision!==revision) conflict()
      return {generation:account.version,spec:row.spec as string}
    }
    const {saved,snapshot}=this.#db.read(()=>{
      const saved=check(this.#db)
      try {
        const snapshot=structuredClone(source.read(tenant,member,id,revision,
          parseSpec(JSON.parse(saved.spec)),structuredClone(action)))
        return {saved,snapshot}
      } catch { return {saved,snapshot:null} }
    })
    const evaluate=()=>{
      const unavailable={status:'unavailable'} as const
      if(!snapshot || snapshot.tenant!==tenant || snapshot.actor!==member || snapshot.procedure!==id
        || snapshot.draft?.revision!==revision || !isDeepStrictEqual(snapshot.draft.spec,JSON.parse(saved.spec))
        || !isDeepStrictEqual(snapshot.action,action)) return unavailable
      const result=procedureImpact(snapshot)
      if(result.status!=='ready') return result
      let digest:string
      try {
        // Retain no source material, actor names, object identifiers or credentials.
        digest=fingerprint({generation:saved.generation,comparison:impactComparison(snapshot)})
      } catch { return unavailable }
      const now=this.#clock()
      for(const [key,row] of this.#reviews) if(row.expires<=now) this.#reviews.delete(key)
      if(reviewId!==undefined && this.#reviews.get(reviewId)?.digest!==digest) return {status:'changed'}
      const key=randomUUID()
      if(this.#reviews.size>=128) this.#reviews.delete(this.#reviews.keys().next().value!)
      this.#reviews.set(key,{digest,expires:now+120000})
      return {...result,id,revision,...(action.kind==='rollback'?{sourceVersion:action.version}:{}),reviewId:key,versions:snapshot.history.map(h=>h.version)
        .filter(version=>version!==snapshot.current).sort((a,b)=>b-a)}
    }
    const result=evaluate()
    // Leave the original repeatable-read snapshot before verifying delivery.
    this.#db.read(()=>{
      const latest=check(this.#db)
      if(latest.generation!==saved.generation) denied()
      if(latest.spec!==saved.spec) conflict()
    })
    return result
  }

  async handle(ctx: FeatureContext): Promise<unknown> {
    const actor = principal(ctx.actor)
    const {method, path, body} = ctx
    if(method==='POST' && !path && body.action==='procedureImpact') return this.#previewImpact(ctx,actor)
    const handle = () => {
      ctx.verify()
      if (!this.#account(actor)?.enabled) denied()
      const admin = !!this.#db.prepare('SELECT 1 FROM workflow_admins WHERE org=$1 AND member=$2')
        .get(actor.tenantId, actor.userId)
      if (method === 'GET') {
        if (!path) return this.#panel(actor, admin)
        if (/^\/[a-f0-9-]{36}$/.test(path)) return this.#details(actor, path.slice(1))
      }
      if (method !== 'POST' || path) missing()
      switch (body.action) {
        case 'listProcedures': case 'openProcedure': case 'trialProcedure': case 'saveProcedure': case 'procedureReceipt':
          if (!admin) denied()
          return this.#procedure(actor,body)
        case 'grant': case 'revoke':
          if (!admin) denied()
          return this.#authorize(actor, body, body.action === 'grant')
        case 'save': case 'discard': case 'publish': case 'restore': case 'pause':
          if (!admin) denied()
          return this.#edit(actor, body)
        case 'receipt': {
          only(body, 'action', 'requestId')
          const row = this.#db.prepare('SELECT id FROM workflow_cases WHERE org=$1 AND creator=$2 AND requestId=$3')
            .get(actor.tenantId, actor.userId, field(body.requestId, '申请标识', 80))
          return {id: row?.id ?? null}
        }
        case 'preview': case 'submit': case 'revise': case 'reassign': return this.#submit(actor, body)
        case 'claim': case 'withdraw': case 'reject': case 'approve': case 'download':
          return this.#act(actor, body)
        default: invalid()
      }
    }
    return method === 'POST' && !(typeof body.action === 'string' && ['preview','receipt','listProcedures','openProcedure','trialProcedure','procedureReceipt'].includes(body.action)) ? this.#db.write(handle) : this.#db.read(handle)
  }
}
